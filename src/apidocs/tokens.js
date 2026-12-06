// Tokens de API: para que otro sistema (o un cliente de confianza) use la API del panel sin usuario ni contraseña.
// Cada token tiene un rol (los mismos permisos que ese rol en el panel), caducidad, IPs permitidas y límite por minuto.
// Se muestra UNA vez al crearlo; se guarda solo su huella (sha256). Formato: cvpn_<43 caracteres>.
const crypto = require("crypto");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const PREFIX = "cvpn_";
const col = (db) => db.collection("api_tokens");
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const IP = /^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-f:]+(\/\d{1,3})?)$/i;
const isToken = (t) => typeof t === "string" && t.startsWith(PREFIX) && t.length >= 40 && t.length <= 80;

const view = (t) => ({ id: t.id, name: t.name, prefix: t.prefix, role: t.role, expires_at: t.expires_at || null, ip_allow: t.ip_allow || [], rate_per_min: t.rate_per_min,
  created_at: t.created_at, created_by: t.created_by || null, last_used_at: t.last_used_at || null, last_ip: t.last_ip || "", uses: t.uses || 0, revoked_at: t.revoked_at || null,
  state: t.revoked_at ? "revoked" : t.expires_at && new Date(t.expires_at) < new Date() ? "expired" : "active" });

async function list(db) { return (await col(db).find({}).toArray()).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).map(view); }

async function create(db, b = {}, { by = null, now = Date.now() } = {}) {
  const name = String(b.name || "").trim();
  if (!name || name.length > 60) throw err("Nombre obligatorio (máx. 60)");
  const role = String(b.role || "");
  if (!role || !(await db.collection("roles").findOne({ name: role }))) throw err("Elige un rol existente");
  const days = b.expires_days === "" || b.expires_days == null ? null : Number(b.expires_days);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw err("Caducidad: de 1 a 3650 días, o vacío para que no caduque");
  const ips = (Array.isArray(b.ip_allow) ? b.ip_allow : String(b.ip_allow || "").split(/[\s,;]+/)).map((x) => x.trim()).filter(Boolean);
  if (ips.some((x) => !IP.test(x)) || ips.length > 20) throw err("IPs permitidas: direcciones o rangos (ej. 203.0.113.10 o 10.0.0.0/8), máx. 20");
  const rate = b.rate_per_min === "" || b.rate_per_min == null ? 120 : Number(b.rate_per_min);
  if (!Number.isInteger(rate) || rate < 1 || rate > 6000) throw err("Límite por minuto: de 1 a 6000");
  const secret = PREFIX + crypto.randomBytes(32).toString("base64url");
  const doc = { id: crypto.randomUUID(), name, role, hash: sha(secret), prefix: secret.slice(0, PREFIX.length + 6), expires_at: days ? new Date(now + days * 86400e3) : null,
    ip_allow: ips, rate_per_min: rate, created_at: new Date(now), created_by: by, uses: 0 };
  await col(db).insertOne(doc);
  return { token: secret, ...view(doc) };
}
async function revoke(db, id, { now = Date.now() } = {}) {
  const t = await col(db).findOne({ id }); if (!t) throw err("No existe ese token", "NOT_FOUND");
  await col(db).updateOne({ id }, { $set: { revoked_at: new Date(now) } });
  return view({ ...t, revoked_at: new Date(now) });
}
async function remove(db, id) {
  if (!(await col(db).findOne({ id }))) throw err("No existe ese token", "NOT_FOUND");
  await col(db).deleteOne({ id });
}

// IPv4 dentro de un rango CIDR (o igual); IPv6 solo coincidencia exacta.
function ipOk(ip, list) {
  if (!list || !list.length) return true;
  const v4 = String(ip || "").replace(/^::ffff:/, "");
  const num = (a) => a.split(".").reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;
  return list.some((r) => {
    if (!r.includes(".")) return r.toLowerCase() === String(ip).toLowerCase();
    const [base, bits = "32"] = r.split("/");
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return false;
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return (num(v4) & mask) === (num(base) & mask);
  });
}

const hits = new Map(); // token -> marcas de tiempo del último minuto
const unsaved = new Map(); // token -> llamadas aún no sumadas en la base
// Valida un token del encabezado Authorization. Devuelve { user } o { error, status }.
async function authenticate(db, secret, ip, { now = Date.now() } = {}) {
  if (!isToken(secret)) return { error: "invalid_token", status: 401 };
  const t = await col(db).findOne({ hash: sha(secret) });
  if (!t || t.revoked_at) return { error: "invalid_token", status: 401 };
  if (t.expires_at && new Date(t.expires_at).getTime() < now) return { error: "token_expired", status: 401 };
  if (!ipOk(ip, t.ip_allow)) return { error: "ip_not_allowed", status: 403 };
  const arr = (hits.get(t.id) || []).filter((x) => now - x < 60e3);
  if (arr.length >= (t.rate_per_min || 120)) { hits.set(t.id, arr); return { error: "rate_limited", status: 429 }; }
  arr.push(now); hits.set(t.id, arr);
  unsaved.set(t.id, (unsaved.get(t.id) || 0) + 1);
  // Uso: se guarda como mucho una vez por minuto por token (no escribe en cada llamada).
  if (!t.last_used_at || now - new Date(t.last_used_at).getTime() > 60e3 || t.last_ip !== ip) {
    const n = unsaved.get(t.id) || 0; unsaved.delete(t.id);
    await col(db).updateOne({ id: t.id }, { $set: { last_used_at: new Date(now), last_ip: String(ip || "").slice(0, 60), uses: (t.uses || 0) + n } });
  }
  return { user: { id: `apikey:${t.id}`, email: `token:${t.name}`, name: t.name, role: t.role, status: "active", language: null, apiToken: { id: t.id, name: t.name } } };
}

module.exports = { list, create, revoke, remove, authenticate, isToken, ipOk, PREFIX };
