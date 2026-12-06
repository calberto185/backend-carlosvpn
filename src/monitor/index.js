// Vigilancia del sistema: revisa cada pocos minutos lo que puede fallar sin que nadie se entere y avisa a los admins
// (Telegram, WhatsApp y correo) cuando algo se cae, cada pocas horas mientras siga caído, y cuando se recupera.
//  - Paneles Remnawave y sus nodos          - Bots de Telegram y WhatsApp (el proceso informa cada minuto)
//  - Correo (envíos que fallan o se atascan) - Avisos en cola que no salen
//  - Copias de seguridad (backup.sh avisa)   - Disco del servidor   - Certificados HTTPS (vía Caddy)
// Si se cae el servidor entero no puede avisar de sí mismo: para eso, un vigilante externo (ver panel → Estado).
const fs = require("fs");
const tls = require("tls");
const crypto = require("crypto");
const remna = require("../admin/remna");
const tgs = require("../admin/telegramSettings");
const was = require("../admin/whatsappSettings");
const { smtpReady } = require("../notify/email");
const adminNotify = require("../notify/admin");
const calendar = require("./calendar");
const { emit } = require("../lib/events");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const DEFAULTS = { enabled: true, interval_min: 5, realert_hours: 6, disk_pct: 85, cert_days: 14, backup_hours: 26, muted: [] };
const STARTED = Date.now();
const WARMUP_MS = 3 * 60e3; // al arrancar, los bots aún no informaron: no se alerta por ellos

async function getSettings(db) { const d = await db.collection("settings").findOne({ id: "monitor" }); return { ...DEFAULTS, ...(d || {}) }; }
async function saveSettings(db, b = {}) {
  const cur = await getSettings(db), set = {};
  if (b.enabled !== undefined) set.enabled = b.enabled === true;
  const int = (k, min, max, label) => { if (b[k] === undefined) return; const v = Number(b[k]); if (!Number.isInteger(v) || v < min || v > max) throw err(`${label}: entre ${min} y ${max}`); set[k] = v; };
  int("interval_min", 1, 60, "Cada cuántos minutos"); int("realert_hours", 1, 72, "Repetir aviso cada (horas)"); int("disk_pct", 50, 99, "Disco (%)"); int("cert_days", 1, 60, "Certificados (días)"); int("backup_hours", 6, 168, "Copia de seguridad (horas)");
  const col = db.collection("settings");
  if (await col.findOne({ id: "monitor" })) await col.updateOne({ id: "monitor" }, { $set: { ...set, updatedAt: new Date() } });
  else await col.insertOne({ id: "monitor", ...DEFAULTS, ...set, updatedAt: new Date() });
  return { ...cur, ...set };
}
async function setMuted(db, key, muted) {
  const s = await getSettings(db);
  const list = new Set(s.muted || []); if (muted) list.add(key); else list.delete(key);
  await saveSettings(db, {}); // crea el documento si falta
  await db.collection("settings").updateOne({ id: "monitor" }, { $set: { muted: [...list].slice(0, 200) } });
}

// Latido de procesos de fuera del backend (hoy: backup.sh). name = "backup".
async function beat(db, { name, ok, detail = "" }, now = Date.now()) {
  if (!/^[a-z0-9_-]{2,30}$/.test(String(name || ""))) throw err("name inválido");
  const doc = { id: String(name), ok: ok !== false, detail: String(detail || "").slice(0, 300), at: new Date(now) };
  const c = db.collection("monitor_beats");
  if (await c.findOne({ id: doc.id })) await c.updateOne({ id: doc.id }, { $set: doc }); else await c.insertOne(doc);
  return doc;
}

// ---- Comprobaciones: cada una devuelve [{ key, group, title, ok, detail }] (ok: true | false | null = sin datos) ----
async function checkPanels(db, cfg, { fetchImpl } = {}) {
  const out = [];
  for (const p of await db.collection("panels").find({}).toArray()) {
    if (p.provider !== "remnawave" || !p.api_url || !p.api_token) continue;
    const key = `panel:${p.id}`, title = `Panel ${p.name || p.id}`;
    let rw;
    try { ({ rw } = await remna.clientFor(db, cfg, p.id, { fetchImpl })); await rw.health(); }
    catch (e) { out.push({ key, group: "panels", title, ok: false, detail: `No responde: ${String(e.message || e).slice(0, 150)}` }); continue; }
    let nodes = [];
    try { nodes = (await rw.nodes()) || []; } catch (e) { out.push({ key, group: "panels", title, ok: false, detail: `No da la lista de nodos: ${String(e.message || e).slice(0, 150)}` }); continue; }
    out.push({ key, group: "panels", title, ok: true, detail: `${nodes.length} nodos` });
    for (const n of nodes) {
      if (n.isDisabled) continue;
      out.push({ key: `node:${p.id}:${n.uuid}`, group: "nodes", title: `Nodo ${n.name || n.uuid}`, ok: !!n.isConnected, detail: n.isConnected ? `${n.address || ""}`.trim() : `Desconectado del panel ${p.name || p.id}${n.lastStatusMessage ? `: ${String(n.lastStatusMessage).slice(0, 120)}` : ""}` });
    }
  }
  return out;
}
function checkBots(cfg, now = Date.now()) {
  const warm = now - STARTED < WARMUP_MS, out = [];
  const tg = tgs.getState(now);
  if (tg.status === "off") out.push({ key: "bot:telegram", group: "bots", title: "Bot de Telegram", ok: null, detail: "Sin token configurado" });
  else out.push({ key: "bot:telegram", group: "bots", title: "Bot de Telegram", ok: warm ? null : tg.status === "connected",
    detail: tg.status === "connected" ? `@${(tg.me && tg.me.username) || "?"}` : tg.status === "offline" ? "El proceso bot-telegram no responde" : tg.error || tg.status });
  if (cfg.waBotEnabled) {
    const wa = was.getState(now);
    const ok = wa.status === "connected";
    out.push({ key: "bot:whatsapp", group: "bots", title: "Bot de WhatsApp", ok: warm ? null : ok,
      detail: ok ? `+${(wa.me && wa.me.id) || "?"}` : wa.status === "offline" ? "El proceso bot-whatsapp no responde" : wa.status === "qr" ? "Esperando que se escanee el QR (sesión cerrada)" : wa.error || wa.status });
  }
  return out;
}
async function checkQueues(db, cfg, now = Date.now()) {
  const out = [], old = new Date(now - 30 * 60e3);
  const pending = await db.collection("outbox").find({ state: "pending" }).toArray();
  const stuck = (ch) => pending.filter((d) => d.channel === ch && new Date(d.createdAt) < old).length;
  if (smtpReady(cfg)) {
    const since = new Date(now - 6 * 3600e3);
    const failed = (await db.collection("outbox").find({ channel: "email", state: "failed" }).toArray()).filter((d) => new Date(d.updatedAt) > since);
    const n = stuck("email");
    out.push({ key: "email", group: "channels", title: "Correo (SMTP)", ok: !failed.length && !n,
      detail: failed.length ? `${failed.length} correos fallaron en 6 h: ${String(failed[failed.length - 1].error || "").slice(0, 150)}` : n ? `${n} correos esperando más de 30 min` : "Envíos al día" });
  }
  if (tgs.getState(now).status === "connected") { const n = stuck("telegram"); out.push({ key: "queue:telegram", group: "channels", title: "Avisos por Telegram", ok: !n, detail: n ? `${n} avisos esperando más de 30 min` : "Al día" }); }
  if (cfg.waBotEnabled && was.getState(now).status === "connected") { const n = stuck("whatsapp"); out.push({ key: "queue:whatsapp", group: "channels", title: "Avisos por WhatsApp", ok: !n, detail: n ? `${n} avisos esperando más de 30 min` : "Al día" }); }
  return out;
}
async function checkBackup(db, s, now = Date.now()) {
  const b = await db.collection("monitor_beats").findOne({ id: "backup" });
  if (!b) return [{ key: "backup", group: "system", title: "Copia de seguridad", ok: null, detail: "Aún no hay registro (backup.sh avisa al terminar)" }];
  const hours = (now - new Date(b.at).getTime()) / 3600e3;
  if (!b.ok) return [{ key: "backup", group: "system", title: "Copia de seguridad", ok: false, detail: `Falló: ${b.detail || "sin detalle"}` }];
  if (hours > s.backup_hours) return [{ key: "backup", group: "system", title: "Copia de seguridad", ok: false, detail: `La última copia correcta fue hace ${Math.round(hours)} h` }];
  return [{ key: "backup", group: "system", title: "Copia de seguridad", ok: true, detail: `${b.detail || "OK"} · hace ${Math.max(0, Math.round(hours))} h` }];
}
function checkDisk(s, { statfs = fs.statfsSync } = {}) {
  try {
    const st = statfs("/");
    const total = st.blocks * st.bsize, free = st.bavail * st.bsize;
    const pct = total ? Math.round(((total - free) / total) * 100) : 0;
    return [{ key: "disk", group: "system", title: "Disco del servidor", ok: pct < s.disk_pct, detail: `${pct}% usado · ${(free / 1024 ** 3).toFixed(1)} GB libres` }];
  } catch (e) { return [{ key: "disk", group: "system", title: "Disco del servidor", ok: null, detail: e.message }]; }
}
// Certificados: se pregunta a Caddy por la red interna (con el nombre de cada dominio), no por Internet.
function certDays(host, { connectHost = "caddy", timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: connectHost, port: 443, servername: host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const c = sock.getPeerCertificate(); sock.end();
      if (!c || !c.valid_to) return reject(new Error("sin certificado"));
      const names = String(c.subjectaltname || "").split(/,\s*/).map((x) => x.replace(/^DNS:/, "").toLowerCase());
      if (!names.includes(host) && !names.some((n) => n.startsWith("*.") && host.endsWith(n.slice(1)))) return reject(new Error("el certificado no es de este dominio"));
      resolve(Math.floor((new Date(c.valid_to).getTime() - Date.now()) / 86400e3));
    });
    sock.on("timeout", () => { sock.destroy(); reject(new Error("tiempo agotado")); });
    sock.on("error", reject);
  });
}
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
function domains(cfg) {
  const list = [cfg.publicBaseUrl, cfg.portalUrl, cfg.shopUrl, cfg.panelUrl, cfg.fallbackSubBaseUrl].map(hostOf);
  for (const d of cfg.fallbackSubDomains || []) list.push(d);
  for (const d of String(process.env.MONITOR_DOMAINS || "").split(/[\s,]+/)) list.push(d.trim().toLowerCase());
  return [...new Set(list.filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)))];
}
async function checkCerts(cfg, s, { certDaysImpl = certDays } = {}) {
  const out = [];
  for (const d of domains(cfg)) {
    try { const n = await certDaysImpl(d); out.push({ key: `cert:${d}`, group: "certs", title: `HTTPS ${d}`, ok: n >= s.cert_days, detail: `El certificado vence en ${n} días` }); }
    catch (e) { out.push({ key: `cert:${d}`, group: "certs", title: `HTTPS ${d}`, ok: false, detail: `Caddy no da un certificado válido: ${String(e.message || e).slice(0, 120)}` }); }
  }
  return out;
}

// ---- Una vuelta: comprueba todo, guarda el estado y avisa de los cambios ----
async function run(db, cfg, opts = {}) {
  const now = opts.now || Date.now();
  const s = await getSettings(db);
  const results = [];
  const safe = async (fn) => { try { results.push(...(await fn())); } catch (e) { console.error("[monitor]", e.message); } };
  await safe(() => checkPanels(db, cfg, opts));
  await safe(() => checkBots(cfg, now));
  await safe(() => checkQueues(db, cfg, now));
  await safe(() => checkBackup(db, s, now));
  await safe(() => checkDisk(s, opts));
  if (!opts.skipCerts) await safe(() => checkCerts(cfg, s, opts));

  const col = db.collection("monitor");
  const prev = new Map((await col.find({}).toArray()).map((d) => [d.id, d]));
  const muted = new Set(s.muted || []);
  const alerts = [];
  for (const r of results) {
    const p = prev.get(r.key);
    const doc = { id: r.key, group: r.group, title: r.title, ok: r.ok, detail: r.detail, checked_at: new Date(now), since: p && p.ok === r.ok ? p.since : new Date(now), last_alert_at: p ? p.last_alert_at || null : null };
    if (!muted.has(r.key)) {
      if (r.ok === false) {
        const lastAlert = doc.last_alert_at ? new Date(doc.last_alert_at).getTime() : 0;
        const fresh = !p || p.ok !== false;
        if (fresh || now - lastAlert >= s.realert_hours * 3600e3) { alerts.push({ key: r.key, text: `${fresh ? "🔴" : "⏰ Sigue fallando"} ${r.title}: ${r.detail}${fresh ? "" : ` (desde ${new Date(doc.since).toISOString().slice(0, 16).replace("T", " ")} UTC)`}` }); doc.last_alert_at = new Date(now); }
      } else if (r.ok === true && p && p.ok === false && p.last_alert_at) {
        alerts.push({ key: r.key, text: `✅ Resuelto: ${r.title} (${r.detail})` }); doc.last_alert_at = null;
      }
    }
    if (p) await col.updateOne({ id: r.key }, { $set: doc }); else await col.insertOne(doc);
    prev.delete(r.key);
  }
  for (const k of prev.keys()) await col.deleteOne({ id: k }); // ya no existe (nodo o panel borrado)

  // Agenda: avisos de los eventos que se acercan.
  for (const { event, days } of await calendar.due(db, { now })) {
    alerts.push({ key: `cal:${event.id}`, text: `📅 ${days === 0 ? "Hoy" : days === 1 ? "Mañana" : `En ${days} días (${event.date})`}: ${event.title}${event.notes ? `\n${event.notes.slice(0, 600)}` : ""}` });
  }
  if (alerts.length && s.enabled) await sendAlerts(db, cfg, alerts, now);
  await db.collection("settings").updateOne({ id: "monitor" }, { $set: { last_run: new Date(now) } }).catch(() => {});
  emit("monitor", {});
  return { results, alerts: s.enabled ? alerts : [] };
}

// Alertas a los admins: un mensaje por canal con todas las novedades de esta vuelta.
async function sendAlerts(db, cfg, alerts, now = Date.now()) {
  const text = [`🛡 ${cfg.brandName || "Carlos VPN"} · Estado del sistema`, "", ...alerts.map((a) => a.text), "", `${cfg.panelUrl || ""}/monitor`].join("\n").slice(0, 3800);
  const stamp = crypto.createHash("sha1").update(alerts.map((a) => a.key).join(",") + now).digest("hex").slice(0, 12);
  return adminNotify.enqueueAlert(db, cfg, { key: `alert|${stamp}`, text, subject: `${alerts.some((a) => a.text.startsWith("🔴") || a.text.startsWith("⏰")) ? "⚠️ Alerta" : "ℹ️ Aviso"}: ${alerts[0].text.replace(/^\S+\s/, "").slice(0, 80)}` }, { now });
}

async function status(db) {
  const s = await getSettings(db);
  const muted = new Set(s.muted || []);
  const rows = (await db.collection("monitor").find({}).toArray()).map((d) => ({ key: d.id, group: d.group, title: d.title, ok: d.ok, detail: d.detail, since: d.since, checked_at: d.checked_at, muted: muted.has(d.id) }));
  const order = ["system", "bots", "channels", "panels", "nodes", "certs"];
  rows.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || String(a.title).localeCompare(String(b.title)));
  const { muted: _m, _id, id, ...settings } = s;
  return { settings, checks: rows, beats: await db.collection("monitor_beats").find({}).toArray().then((x) => x.map(({ _id: _i, ...b }) => b)) };
}

// Bucle: primera vuelta a los 2 minutos de arrancar y luego cada interval_min.
function startMonitor(db, cfg, opts = {}) {
  let timer = null, stopped = false;
  const loop = async () => {
    let s = DEFAULTS;
    try { s = await getSettings(db); if (s.enabled) await run(db, cfg, opts); } catch (e) { console.error("[monitor]", e.message); }
    if (!stopped) { timer = setTimeout(loop, Math.max(1, s.interval_min) * 60e3); timer.unref && timer.unref(); }
  };
  timer = setTimeout(loop, opts.firstDelayMs ?? 2 * 60e3); timer.unref && timer.unref();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { run, status, startMonitor, getSettings, saveSettings, setMuted, beat, sendAlerts, certDays, domains, checkDisk, DEFAULTS };
