// Agentes de nodo: cada nodo (servidor VPN) tiene un script (infra/nodos/rotar-ip.sh) que rota sus IPs flotantes de UpCloud.
// El backend solo hace dos cosas, con una clave propia por nodo:
//   - recibir sus eventos (IP de salida rotada, entrada bloqueada desde Rusia, entrada cambiada, fallos) y avisar al admin;
//   - cambiar el DNS de SU subdominio (p. ej. srv-finland-16.carlosvm.me) cuando cambia la IP de entrada.
// Así el token de GoDaddy (que controla todo el dominio) nunca sale del backend: si alguien entra a un nodo,
// como mucho puede cambiar el registro de ese nodo.
const crypto = require("crypto");
const { encrypt, decrypt } = require("../lib/crypto");
const adminNotify = require("../notify/admin");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const col = (db) => db.collection("node_agents");
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const EVENTS = { exit_rotated: "🔁 IP de salida rotada", exit_failed: "⚠️ No se pudo rotar la IP de salida", entry_blocked: "🚫 IP de entrada BLOQUEADA desde Rusia",
  entry_rotated: "✅ IP de entrada cambiada", entry_failed: "❌ No se pudo cambiar la IP de entrada", entry_ok: "✅ IP de entrada responde desde Rusia",
  same_range: "⚠️ Entrada y salida en el mismo rango de IPs", info: "ℹ️ Nodo" };

const view = ({ _id, key_hash, ...a }) => a;
async function list(db) { return (await col(db).find({}).toArray()).sort((a, b) => String(a.name).localeCompare(String(b.name))).map(view); }
async function create(db, b = {}, { by = "" } = {}) {
  const name = String(b.name || "").trim().slice(0, 60);
  if (!name) throw err("Nombre del nodo obligatorio (p. ej. Finland-16)");
  const domain = String(b.domain || "").trim().toLowerCase();
  const record = String(b.record || "").trim().toLowerCase();
  if (record && !/^[a-z0-9-]{1,63}$/.test(record)) throw err("Subdominio inválido (solo letras, números y guiones, p. ej. srv-finland-16)");
  if (domain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw err("Dominio inválido (p. ej. carlosvm.me)");
  if (record && (await col(db).findOne({ record, domain }))) throw err("Ese subdominio ya es de otro nodo");
  const key = `cvn_${crypto.randomBytes(24).toString("base64url")}`;
  const doc = { id: crypto.randomUUID(), name, domain, record, key_hash: sha(key), createdAt: new Date(), createdBy: by, last_seen: null, last_event: null, exit_ip: null, entry_ip: null, history: [] };
  await col(db).insertOne(doc);
  return { agent: view(doc), key }; // la clave se muestra una sola vez
}
async function rotateKey(db, id) {
  const a = await col(db).findOne({ id }); if (!a) throw err("No existe ese nodo", "NOT_FOUND");
  const key = `cvn_${crypto.randomBytes(24).toString("base64url")}`;
  await col(db).updateOne({ id }, { $set: { key_hash: sha(key) } });
  return { key };
}
async function remove(db, id) { await col(db).deleteOne({ id }); }
async function byKey(db, key) { return key && String(key).startsWith("cvn_") ? col(db).findOne({ key_hash: sha(key) }) : null; }

// Token de GoDaddy (solo el backend lo tiene; cifrado).
async function setDnsToken(db, cfg, token) {
  const t = String(token || "").trim();
  if (t && t.length < 20) throw err("El token parece incompleto");
  const doc = { id: "dns_godaddy", token_enc: t ? encrypt(t, cfg.encryptionKey) : null, updatedAt: new Date() };
  if (await db.collection("settings").findOne({ id: "dns_godaddy" })) await db.collection("settings").updateOne({ id: "dns_godaddy" }, { $set: doc }); else await db.collection("settings").insertOne(doc);
  return { configured: !!t };
}
async function dnsToken(db, cfg) { const s = await db.collection("settings").findOne({ id: "dns_godaddy" }); return s && s.token_enc ? decrypt(s.token_enc, cfg.encryptionKey) : ""; }
async function dnsStatus(db) { const s = await db.collection("settings").findOne({ id: "dns_godaddy" }); return { configured: !!(s && s.token_enc) }; }

// Cambia el registro A del subdominio del nodo y comprueba que GoDaddy lo guardó.
async function setDns(db, cfg, agent, ip, { fetchImpl = fetch } = {}) {
  if (!IPV4.test(String(ip))) throw err("IP inválida");
  if (!agent.record || !agent.domain) throw err("Este nodo no tiene subdominio configurado en el panel");
  const token = await dnsToken(db, cfg);
  if (!token) throw err("Falta el token de GoDaddy en el panel (Rotación de IPs → DNS)");
  const url = `https://api.godaddy.com/v1/domains/${encodeURIComponent(agent.domain)}/records/A/${encodeURIComponent(agent.record)}`;
  // Token personal (Bearer) o la pareja clásica «CLAVE:SECRETO» de developer.godaddy.com/keys (sso-key).
  const auth = /^[^\s:]+:[^\s:]+$/.test(token) ? `sso-key ${token}` : `Bearer ${token}`;
  const h = { Authorization: auth, "Content-Type": "application/json", Accept: "application/json" };
  const r = await fetchImpl(url, { method: "PUT", headers: h, body: JSON.stringify([{ data: ip, ttl: 600 }]), signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw err(`GoDaddy respondió ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`, "UPSTREAM");
  const g = await fetchImpl(url, { headers: h, signal: AbortSignal.timeout(20000) });
  const rows = g.ok ? await g.json().catch(() => []) : [];
  if (!rows.some((x) => x.data === ip)) throw err("GoDaddy no confirmó el cambio", "UPSTREAM");
  return { ok: true, fqdn: `${agent.record}.${agent.domain}`, ip };
}

// Evento enviado por el nodo: queda en su historial y avisa al admin (las rotaciones de rutina, solo si fallan o cada tanto).
async function event(db, cfg, agent, b = {}, { now = Date.now() } = {}) {
  const type = EVENTS[b.type] ? b.type : "info";
  const detail = String(b.detail || "").slice(0, 500);
  const set = { last_seen: new Date(now), last_event: { type, detail, at: new Date(now) } };
  if (IPV4.test(String(b.exit_ip || ""))) set.exit_ip = b.exit_ip;
  if (IPV4.test(String(b.entry_ip || ""))) set.entry_ip = b.entry_ip;
  if (type === "entry_blocked") set.entry_blocked_at = new Date(now);
  if (type === "entry_rotated" || type === "entry_ok") set.entry_blocked_at = null;
  const hist = [{ type, detail, at: new Date(now), exit_ip: set.exit_ip || null, entry_ip: set.entry_ip || null }, ...(agent.history || [])].slice(0, 50);
  await col(db).updateOne({ id: agent.id }, { $set: { ...set, history: hist } });
  if (type !== "exit_rotated" && type !== "info") {
    const text = [`${EVENTS[type]} — ${agent.name}${agent.record ? ` (${agent.record}.${agent.domain})` : ""}`, detail, set.entry_ip ? `Entrada: ${set.entry_ip}` : "", set.exit_ip ? `Salida: ${set.exit_ip}` : ""].filter(Boolean).join("\n");
    await adminNotify.enqueueAlert(db, cfg, { key: `node|${agent.id}|${type}|${Math.floor(now / 3600e3)}`, text, subject: `${EVENTS[type]}: ${agent.name}` }, { now }).catch((e) => console.error("[nodos] aviso:", e.message));
  }
  return { ok: true };
}
async function touch(db, agent) { await col(db).updateOne({ id: agent.id }, { $set: { last_seen: new Date() } }); }

module.exports = { list, create, rotateKey, remove, byKey, setDnsToken, dnsStatus, setDns, event, touch, EVENTS };
