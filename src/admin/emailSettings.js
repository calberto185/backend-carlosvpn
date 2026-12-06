// Correo saliente (SMTP): ajustes que se editan desde el panel (colección "settings", documento id "email").
// Cada campo vacío usa el del .env (SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM, ADMIN_EMAIL).
// La contraseña SMTP se guarda cifrada con ENCRYPTION_KEY y nunca vuelve al panel.
const { encrypt, decrypt } = require("../lib/crypto");
const { emit } = require("../lib/events");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const ID = "email";
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;
const EMPTY = { host: "", port: null, secure: null, user: "", pass: "", from: "", admins: [] };

async function raw(db) { const d = await db.collection("settings").findOne({ id: ID }); return { ...EMPTY, ...(d || {}) }; }
const open = (cfg, v) => { if (!v) return ""; try { return decrypt(v, cfg.encryptionKey); } catch { return ""; } };
const envOf = (cfg) => cfg._envEmail || { smtp: { ...(cfg.smtp || {}) }, admins: [...(cfg.adminEmails || [])] };

async function adminView(db, cfg) {
  const s = await raw(db), env = envOf(cfg);
  const { pass, ...envSmtp } = env.smtp; // la contraseña del .env tampoco se muestra
  return { host: s.host, port: s.port, secure: s.secure, user: s.user, from: s.from, admins: s.admins, has_pass: !!s.pass,
    env: { ...envSmtp, has_pass: !!pass, admins: env.admins }, ready: !!(cfg.smtp && cfg.smtp.host && cfg.smtp.from), updatedAt: s.updatedAt || null };
}

function applyTo(cfg, s, passPlain) {
  if (!cfg._envEmail) cfg._envEmail = { smtp: { ...(cfg.smtp || {}) }, admins: [...(cfg.adminEmails || [])] };
  const e = cfg._envEmail.smtp;
  cfg.smtp = { host: s.host || e.host || "", port: s.port || e.port || 587, secure: s.secure === null || s.secure === undefined ? !!e.secure : !!s.secure,
    user: s.user || e.user || "", pass: passPlain || e.pass || "", from: s.from || e.from || "" };
  cfg.adminEmails = [...new Set([...cfg._envEmail.admins, ...(s.admins || [])])];
}
async function apply(db, cfg) { const s = await raw(db); applyTo(cfg, s, open(cfg, s.pass)); }

// Guardar. pass vacía = se deja la que había; clear_pass: true = se borra (vuelve a la del .env).
async function save(db, cfg, b = {}, { by = null, now = Date.now() } = {}) {
  if (!b || typeof b !== "object") throw err("Datos inválidos");
  const cur = await raw(db), set = { updatedBy: by };
  if (b.host !== undefined) { const v = String(b.host || "").trim().toLowerCase(); if (v && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(v)) throw err("Servidor SMTP inválido (ej. smtp-relay.brevo.com)"); set.host = v; }
  if (b.port !== undefined) { const v = b.port === "" || b.port === null ? null : Number(b.port); if (v !== null && ![25, 465, 587, 2525].includes(v) && !(Number.isInteger(v) && v > 0 && v < 65536)) throw err("Puerto inválido"); set.port = v; }
  if (b.secure !== undefined) set.secure = b.secure === null || b.secure === "" ? null : b.secure === true || b.secure === "1";
  if (b.user !== undefined) { const v = String(b.user || "").trim(); if (v.length > 200 || /\s/.test(v)) throw err("Usuario SMTP inválido"); set.user = v; }
  if (b.from !== undefined) {
    const v = String(b.from || "").trim();
    const m = /^(?:"?([^"<>\r\n]{1,80})"?\s*)?<([^<>\s]+)>$/.exec(v);
    if (v && !(EMAIL.test(v) || (m && EMAIL.test(m[2])))) throw err("Remitente inválido: no-reply@tudominio.com o «Carlos VPN <no-reply@tudominio.com>»");
    set.from = v;
  }
  if (b.admins !== undefined) {
    const list = (Array.isArray(b.admins) ? b.admins : String(b.admins).split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    for (const x of list) if (!EMAIL.test(x)) throw err(`Correo inválido: ${x}`);
    if (list.length > 10) throw err("Máximo 10 correos de admin");
    set.admins = [...new Set(list)];
  }
  if (b.clear_pass === true) set.pass = "";
  const pw = String(b.pass || "");
  if (pw) { if (pw.length > 500 || /[\r\n]/.test(pw)) throw err("Contraseña SMTP inválida"); set.pass = encrypt(pw, cfg.encryptionKey); }
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: { ...set, updatedAt: new Date(now) } });
  else await col.insertOne({ id: ID, ...EMPTY, ...set, createdAt: new Date(now), updatedAt: new Date(now) });
  const next = { ...cur, ...set };
  applyTo(cfg, next, open(cfg, next.pass));
  emit("outbox", { channel: "email" }); // si había correos esperando, salen ya con la configuración nueva
  return adminView(db, cfg);
}

module.exports = { adminView, save, apply, applyTo };
