// Área de clientes (mivpn): acceso con usuario y contraseña, separado del panel de administración.
//  - La contraseña se crea o cambia SOLO con un enlace de un solo uso que da el bot de Telegram (30 min).
//  - Se entra con el correo, el @usuario de Telegram o el ID de Telegram + la contraseña.
//  - Desde un dispositivo nuevo, además, un código de 6 dígitos que llega por el bot (10 min, 5 intentos).
//  - 5 contraseñas fallidas seguidas bloquean el acceso 15 minutos. Todo intento queda en la bitácora.
//  - Sesiones opacas (en la base solo su hash): caducan a las 2 h sin uso y a los 7 días como máximo.
const crypto = require("crypto");
const { hashPassword, verifyPassword, verifyDummy, MIN_PASSWORD } = require("../lib/password");
const { emit } = require("../lib/events");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");

const SETUP_TTL_MS = 30 * 60e3;
const CODE_TTL_MS = 10 * 60e3;
const CODE_ATTEMPTS = 5;
const CODE_RESEND_MS = 60e3;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60e3;
const SESSION_IDLE_MS = 2 * 3600e3;
const SESSION_MAX_MS = 7 * 24 * 3600e3;
const DEVICE_TTL_MS = 90 * 24 * 3600e3;
const MAX_DEVICES = 10;
const MAX_PASSWORD = 200;

// Claves con las que el cliente puede entrar (en minúsculas).
function loginKeys(c) {
  return [c.email && String(c.email).toLowerCase(), c.telegram_username && String(c.telegram_username).replace(/^@/, "").toLowerCase(), c.telegram_id && String(c.telegram_id)].filter(Boolean);
}
const keyOf = (login) => {
  const s = String(login || "").trim().toLowerCase();
  return s.includes("@") && s.indexOf("@") > 0 ? s : s.replace(/^@/, "");
};

function checkPassword(pw) {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD) throw err(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres`);
  if (pw.length > MAX_PASSWORD) throw err("La contraseña es demasiado larga");
  if (/^(.)\1+$/.test(pw) || /^(0123456789|1234567890|qwertyuiop|password)/i.test(pw)) throw err("Esa contraseña es demasiado fácil de adivinar");
}

// ---- Enlace para crear / cambiar la contraseña (lo pide el bot) ----
async function createSetupLink(db, client, { now = Date.now() } = {}) {
  if (!client.telegram_id) throw err("El cliente no tiene Telegram");
  const token = rand(32);
  await db.collection("portal_tokens").deleteMany({ client_id: client.id }); // solo vale el último enlace
  await db.collection("portal_tokens").insertOne({ hash: sha256(token), client_id: client.id, purpose: "setup", expires_at: new Date(now + SETUP_TTL_MS), createdAt: new Date(now) });
  return { token, expires_at: new Date(now + SETUP_TTL_MS) };
}
async function setupInfo(db, token, { now = Date.now() } = {}) {
  const t = typeof token === "string" && token.length >= 20 && token.length <= 100 ? await db.collection("portal_tokens").findOne({ hash: sha256(token) }) : null;
  if (!t || new Date(t.expires_at).getTime() <= now) return null;
  const c = await db.collection("clients").findOne({ id: t.client_id });
  return c ? { client: c, tokenDoc: t } : null;
}
// Fija la contraseña. Cierra todas las sesiones y olvida los dispositivos de confianza (por si alguien más tenía acceso).
async function completeSetup(db, token, password, { now = Date.now() } = {}) {
  const info = await setupInfo(db, token, { now });
  if (!info) throw err("El enlace no es válido o ya caducó. Pide uno nuevo en el bot.", "INVALID_TOKEN");
  checkPassword(password);
  const c = info.client;
  await db.collection("portal_tokens").deleteMany({ client_id: c.id });
  const portal = { password_hash: await hashPassword(password), set_at: new Date(now), failed: 0, locked_until: null, devices: [] };
  await db.collection("clients").updateOne({ id: c.id }, { $set: { portal, portal_keys: loginKeys(c) } });
  await db.collection("portal_sessions").deleteMany({ client_id: c.id });
  return { client: c, logins: loginKeys(c) };
}

// ---- Inicio de sesión ----
async function findByLogin(db, login) {
  const k = keyOf(login);
  if (!k || k.length > 254) return null;
  const c = await db.collection("clients").findOne({ portal_keys: k });
  return c && c.portal && c.portal.password_hash ? c : null;
}

/**
 * Paso 1: usuario + contraseña. Devuelve { client, trusted } si es correcta, o lanza:
 *  INVALID (credenciales), LOCKED (bloqueado por intentos), BLOCKED (cliente bloqueado en el CRM).
 */
async function checkCredentials(db, login, password, { now = Date.now() } = {}) {
  const c = await findByLogin(db, login);
  if (!c) { await verifyDummy(String(password || "")); throw err("invalid", "INVALID"); }
  const p = c.portal;
  if (p.locked_until && new Date(p.locked_until).getTime() > now) throw Object.assign(err("locked", "LOCKED"), { until: p.locked_until });
  const ok = typeof password === "string" && password.length <= MAX_PASSWORD && await verifyPassword(password, p.password_hash);
  if (!ok) {
    const failed = (p.failed || 0) + 1;
    const set = failed >= MAX_FAILS ? { "portal.failed": 0, "portal.locked_until": new Date(now + LOCK_MS) } : { "portal.failed": failed };
    await setPortal(db, c, set);
    if (failed >= MAX_FAILS) throw Object.assign(err("locked", "LOCKED"), { until: new Date(now + LOCK_MS), justLocked: true, client: c });
    throw Object.assign(err("invalid", "INVALID"), { client: c });
  }
  if (c.state === "bloqueado") throw err("blocked", "BLOCKED");
  if (p.failed || p.locked_until) await setPortal(db, c, { "portal.failed": 0, "portal.locked_until": null });
  return c;
}
// Actualiza campos "portal.x" sin depender de que la base entienda rutas con punto.
async function setPortal(db, c, set) {
  const portal = { ...(c.portal || {}) };
  for (const [k, v] of Object.entries(set)) portal[k.replace(/^portal\./, "")] = v;
  c.portal = portal;
  await db.collection("clients").updateOne({ id: c.id }, { $set: { portal } });
}

function trustedDevice(c, deviceToken, now = Date.now()) {
  if (typeof deviceToken !== "string" || deviceToken.length < 20 || deviceToken.length > 100) return null;
  const h = sha256(deviceToken);
  return ((c.portal && c.portal.devices) || []).find((d) => d.hash === h && now - new Date(d.created_at).getTime() < DEVICE_TTL_MS) || null;
}

// Paso 2 (dispositivo nuevo): código por Telegram. No se manda más de uno por minuto.
async function createChallenge(db, cfg, c, { ip = "", ua = "", now = Date.now() } = {}) {
  const recent = (await db.collection("portal_challenges").find({ client_id: c.id }).toArray()).filter((x) => now - new Date(x.createdAt).getTime() < CODE_RESEND_MS);
  if (recent.length) return { id: recent[0].id, resent: false };
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  const id = rand(18);
  await db.collection("portal_challenges").insertOne({ id, client_id: c.id, code_hash: sha256(`${id}:${code}`), attempts: 0, expires_at: new Date(now + CODE_TTL_MS), ip, ua: String(ua).slice(0, 200), createdAt: new Date(now) });
  await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `pcode|${id}`, kind: "portal_code", k: 0, channel: "telegram", to: String(c.telegram_id), lang: c.lang || cfg.defaultLocale,
    subject: "", text: code, meta: { device: deviceLabel(ua), challenge: id }, sub_id: null, client_id: c.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) });
  emit("outbox", { channel: "telegram" });
  return { id, resent: true };
}
// Comprueba el código. Si es correcto, el dispositivo queda de confianza 90 días y se borra el código de la cola.
async function verifyChallenge(db, id, code, { ua = "", now = Date.now() } = {}) {
  const ch = typeof id === "string" && id.length <= 60 ? await db.collection("portal_challenges").findOne({ id }) : null;
  if (!ch || new Date(ch.expires_at).getTime() <= now || ch.attempts >= CODE_ATTEMPTS) throw err("expired", "CODE_EXPIRED");
  const ok = /^\d{6}$/.test(String(code || "")) && sha256(`${id}:${code}`) === ch.code_hash;
  if (!ok) {
    const tries = ch.attempts + 1;
    await db.collection("portal_challenges").updateOne({ id }, { $set: { attempts: tries } });
    throw Object.assign(err("bad_code", tries >= CODE_ATTEMPTS ? "CODE_EXPIRED" : "BAD_CODE"), { left: CODE_ATTEMPTS - tries });
  }
  await db.collection("portal_challenges").deleteMany({ client_id: ch.client_id });
  for (const o of await db.collection("outbox").find({ key: `pcode|${id}` }).toArray()) await db.collection("outbox").updateOne({ id: o.id }, { $set: { text: "" } }); // el código no queda guardado
  const c = await db.collection("clients").findOne({ id: ch.client_id });
  if (!c || !c.portal) throw err("expired", "CODE_EXPIRED");
  const device = rand(32);
  const entry = { hash: sha256(device), id: rand(9), label: deviceLabel(ua), created_at: new Date(now), last_used: new Date(now) };
  const devices = [...(c.portal.devices || []).filter((d) => now - new Date(d.created_at).getTime() < DEVICE_TTL_MS), entry].slice(-MAX_DEVICES);
  await setPortal(db, c, { devices });
  return { client: c, device, device_id: entry.id };
}

// Nombre legible del dispositivo a partir del navegador (para el aviso y la lista de dispositivos).
function deviceLabel(ua) {
  const s = String(ua || "");
  const os = /iPhone|iPad/.test(s) ? "iPhone/iPad" : /Android/.test(s) ? "Android" : /Windows/.test(s) ? "Windows" : /Mac OS X|Macintosh/.test(s) ? "Mac" : /Linux/.test(s) ? "Linux" : "";
  const br = /YaBrowser/.test(s) ? "Yandex" : /Edg\//.test(s) ? "Edge" : /OPR\//.test(s) ? "Opera" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : "";
  return [br, os].filter(Boolean).join(" · ") || "Navegador";
}

// ---- Sesiones ----
async function createSession(db, c, { ip = "", ua = "", device_id = null, now = Date.now() } = {}) {
  const token = rand(32);
  await db.collection("portal_sessions").insertOne({ token_hash: sha256(token), client_id: c.id, device_id, ip, ua: String(ua).slice(0, 200), createdAt: new Date(now), last_seen: new Date(now), expires_at: new Date(now + SESSION_MAX_MS) });
  return { token, max_age: Math.round(SESSION_MAX_MS / 1000) };
}
// touch:false = solo comprobar (el WebSocket no debe mantener viva una sesión que nadie usa).
async function clientFromSession(db, token, { now = Date.now(), touch = true } = {}) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const s = await db.collection("portal_sessions").findOne({ token_hash: sha256(token) });
  if (!s) return null;
  if (new Date(s.expires_at).getTime() <= now || now - new Date(s.last_seen).getTime() > SESSION_IDLE_MS) { await db.collection("portal_sessions").deleteOne({ token_hash: s.token_hash }); return null; }
  const c = await db.collection("clients").findOne({ id: s.client_id });
  if (!c || !c.portal || !c.portal.password_hash || c.state === "bloqueado") return null;
  if (touch && now - new Date(s.last_seen).getTime() > 60e3) await db.collection("portal_sessions").updateOne({ token_hash: s.token_hash }, { $set: { last_seen: new Date(now) } });
  return { client: c, session: s };
}
const revoke = (db, token) => db.collection("portal_sessions").deleteOne({ token_hash: sha256(String(token)) });
// Cerrar todo: sesiones y dispositivos de confianza (la próxima vez pedirá código).
async function revokeAll(db, c) {
  await db.collection("portal_sessions").deleteMany({ client_id: c.id });
  await setPortal(db, c, { devices: [] });
}

async function changePassword(db, c, current, next) {
  if (!(typeof current === "string" && current.length <= MAX_PASSWORD && await verifyPassword(current, c.portal.password_hash))) throw err("La contraseña actual no es correcta", "INVALID");
  checkPassword(next);
  if (current === next) throw err("La contraseña nueva debe ser distinta");
  await setPortal(db, c, { password_hash: await hashPassword(next), set_at: new Date() });
}

module.exports = {
  loginKeys, createSetupLink, setupInfo, completeSetup, checkCredentials, trustedDevice, createChallenge, verifyChallenge,
  createSession, clientFromSession, revoke, revokeAll, changePassword, deviceLabel, setPortal, sha256,
  SETUP_TTL_MS, CODE_TTL_MS, SESSION_IDLE_MS, SESSION_MAX_MS, DEVICE_TTL_MS, MAX_FAILS, LOCK_MS,
};
