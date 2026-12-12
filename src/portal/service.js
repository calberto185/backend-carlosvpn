// Área de clientes (mivpn): acceso con usuario y contraseña, separado del panel de administración.
//  - La contraseña la crea el cliente con un enlace de un solo uso (bot: 30 min; enviado por el admin: 24 h),
//    o el admin le da una clave temporal que el cliente DEBE cambiar al entrar (must_change).
//  - Se entra con el correo, el teléfono (+…), el @usuario de Telegram o el ID de Telegram + la contraseña.
//  - Desde un dispositivo nuevo, además, un código de 6 dígitos: por el bot de Telegram o, si no tiene Telegram, por correo
//    (10 min, 5 intentos). Sin Telegram ni correo no hay segundo paso (solo contraseña).
//  - 5 contraseñas fallidas seguidas bloquean el acceso 15 minutos. Todo intento queda en la bitácora.
//  - Sesiones opacas (en la base solo su hash): caducan a las 2 h sin uso y a los 7 días como máximo.
const crypto = require("crypto");
const { hashPassword, verifyPassword, verifyDummy, MIN_PASSWORD } = require("../lib/password");
const { emit } = require("../lib/events");
const { smtpReady } = require("../notify/email");
const msgs = require("./messages");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");

const SETUP_TTL_MS = 30 * 60e3;
const ADMIN_LINK_TTL_MS = 24 * 3600e3; // enlace enviado por el admin (correo / WhatsApp pueden leerse tarde)
const CODE_TTL_MS = 10 * 60e3;
const CODE_ATTEMPTS = 5;
const CODE_RESEND_MS = 60e3;
const CODE_MAX_SENDS = 4, CODE_SENDS_WINDOW_MS = 15 * 60e3; // «Reenviar código»: el primer envío + 3 reenvíos cada 15 min
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60e3;
const SESSION_IDLE_MS = 2 * 3600e3;
const SESSION_MAX_MS = 7 * 24 * 3600e3;
const DEVICE_TTL_MS = 90 * 24 * 3600e3;
const MAX_DEVICES = 10;
const MAX_PASSWORD = 200;

// Claves con las que el cliente puede entrar (en minúsculas). El teléfono va con "+" para no confundirse con un ID de Telegram.
const phoneKey = (w) => { const d = String(w || "").replace(/\D/g, ""); return d.length >= 7 && d.length <= 15 ? `+${d}` : ""; };
function loginKeys(c) {
  return [c.email && String(c.email).toLowerCase(), phoneKey(c.whatsapp || c.phone), c.telegram_username && String(c.telegram_username).replace(/^@/, "").toLowerCase(), c.telegram_id && String(c.telegram_id)].filter(Boolean);
}
const keyOf = (login) => {
  const s = String(login || "").trim().toLowerCase();
  if (s.includes("@") && s.indexOf("@") > 0) return s;
  if (s.startsWith("+")) return phoneKey(s);
  return s.replace(/^@/, "");
};
// Mantiene al día las claves de acceso cuando cambian el correo, el teléfono o el @usuario del cliente.
async function syncKeys(db, c) {
  if (!c || !c.portal || !c.portal.password_hash) return;
  const keys = loginKeys(c);
  if (JSON.stringify(keys) !== JSON.stringify(c.portal_keys || [])) await db.collection("clients").updateOne({ id: c.id }, { $set: { portal_keys: keys } });
}

function checkPassword(pw) {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD) throw err(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres`);
  if (pw.length > MAX_PASSWORD) throw err("La contraseña es demasiado larga");
  if (/^(.)\1+$/.test(pw) || /^(0123456789|1234567890|qwertyuiop|password)/i.test(pw)) throw err("Esa contraseña es demasiado fácil de adivinar");
}

// ---- Enlace para crear / cambiar la contraseña (lo pide el bot) ----
async function createSetupLink(db, client, { now = Date.now(), ttlMs = SETUP_TTL_MS } = {}) {
  if (!loginKeys(client).length) throw err("El cliente no tiene correo, teléfono ni Telegram con los que entrar");
  const token = rand(32);
  await db.collection("portal_tokens").deleteMany({ client_id: client.id }); // solo vale el último enlace
  await db.collection("portal_tokens").insertOne({ hash: sha256(token), client_id: client.id, purpose: "setup", expires_at: new Date(now + ttlMs), createdAt: new Date(now) });
  return { token, expires_at: new Date(now + ttlMs) };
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
  const portal = { password_hash: await hashPassword(password), set_at: new Date(now), failed: 0, locked_until: null, devices: [], must_change: false, ...keepMfa(c) };
  await db.collection("clients").updateOne({ id: c.id }, { $set: { portal, portal_keys: loginKeys(c) } });
  await db.collection("portal_sessions").deleteMany({ client_id: c.id });
  return { client: c, logins: loginKeys(c) };
}

// ---- Acceso creado por el admin ----
// Clave temporal legible (sin 0/O, 1/l/I): 3 grupos de 4, ~71 bits. El cliente debe cambiarla al entrar.
const ALPHA = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function genPassword() {
  for (;;) {
    const p = Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join("")).join("-");
    if (/[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p)) return p;
  }
}
// Fija una clave elegida o generada por el admin. Cierra sesiones, olvida dispositivos y anula enlaces pendientes.
async function adminSetPassword(db, c, password, { now = Date.now() } = {}) {
  if (!loginKeys(c).length) throw err("El cliente no tiene correo, teléfono ni Telegram con los que entrar");
  checkPassword(password);
  const portal = { password_hash: await hashPassword(password), set_at: new Date(now), failed: 0, locked_until: null, devices: [], must_change: true, by_admin: true, ...keepMfa(c) };
  await db.collection("clients").updateOne({ id: c.id }, { $set: { portal, portal_keys: loginKeys(c) } });
  await db.collection("portal_sessions").deleteMany({ client_id: c.id });
  await db.collection("portal_tokens").deleteMany({ client_id: c.id });
  c.portal = portal; c.portal_keys = loginKeys(c);
  return c;
}
// Quita el acceso web: borra la clave, las sesiones y los enlaces (el cliente puede volver a pedirlo en el bot).
async function disable(db, c) {
  await db.collection("clients").updateOne({ id: c.id }, { $set: { portal: null, portal_keys: [] } });
  await db.collection("portal_sessions").deleteMany({ client_id: c.id });
  await db.collection("portal_tokens").deleteMany({ client_id: c.id });
}
// Estado del acceso web para el panel (nunca el hash).
function summary(c, now = Date.now()) {
  const p = (c && c.portal) || null;
  return {
    enabled: !!(p && p.password_hash), set_at: (p && p.set_at) || null, must_change: !!(p && p.must_change), by_admin: !!(p && p.by_admin),
    locked_until: p && p.locked_until && new Date(p.locked_until).getTime() > now ? p.locked_until : null,
    devices: ((p && p.devices) || []).map((d) => ({ id: d.id, label: d.label, created_at: d.created_at, last_used: d.last_used })),
    logins: loginKeys(c || {}),
  };
}
const unlock = (db, c) => setPortal(db, c, { failed: 0, locked_until: null });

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
// Cambia solo los campos indicados (así no pisa la verificación en dos pasos si `c` es de antes).
async function setPortal(db, c, set) {
  const had = !!c.portal;
  const portal = { ...(c.portal || {}) };
  const fields = {};
  for (const [k, v] of Object.entries(set)) { const f = k.replace(/^portal\./, ""); portal[f] = v; fields[`portal.${f}`] = v; }
  c.portal = portal;
  await db.collection("clients").updateOne({ id: c.id }, { $set: had ? fields : { portal } });
}
// Una clave nueva (por el bot o puesta por el admin) no quita la verificación en dos pasos.
const keepMfa = (c) => (c && c.portal && c.portal.mfa ? { mfa: c.portal.mfa } : {});

function trustedDevice(c, deviceToken, now = Date.now()) {
  if (typeof deviceToken !== "string" || deviceToken.length < 20 || deviceToken.length > 100) return null;
  const h = sha256(deviceToken);
  return ((c.portal && c.portal.devices) || []).find((d) => d.hash === h && now - new Date(d.created_at).getTime() < DEVICE_TTL_MS) || null;
}

// Por dónde llega el código de un dispositivo nuevo: Telegram, si no correo (con SMTP), si no ninguno.
// Por dónde puede recibir el código: todos los canales que tenga (Telegram, WhatsApp y correo), así le llega
// aunque no tenga uno a mano. El primero es el principal (se mantiene por compatibilidad).
function codeChannels(cfg, c) {
  const out = [];
  if (c.telegram_id) out.push({ channel: "telegram", to: String(c.telegram_id) });
  const wa = String(c.whatsapp || "").replace(/\D/g, "");
  if (cfg.waBotEnabled && wa.length >= 7) out.push({ channel: "whatsapp", to: wa });
  if (c.email && smtpReady(cfg)) out.push({ channel: "email", to: String(c.email) });
  return out;
}
const codeChannel = (cfg, c) => codeChannels(cfg, c)[0] || null;
// Paso 2 (dispositivo nuevo): código por Telegram o correo. No se manda más de uno por minuto.
async function createChallenge(db, cfg, c, { ip = "", ua = "", now = Date.now() } = {}) {
  const vias = codeChannels(cfg, c);
  if (!vias.length) throw err("Sin canal para el código", "NO_CHANNEL");
  const channels = vias.map((v) => v.channel);
  const recent = (await db.collection("portal_challenges").find({ client_id: c.id }).toArray()).filter((x) => now - new Date(x.createdAt).getTime() < CODE_RESEND_MS);
  if (recent.length) return { id: recent[0].id, resent: false, channel: channels[0], channels };
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  const id = rand(18);
  await db.collection("portal_challenges").insertOne({ id, client_id: c.id, code_hash: sha256(`${id}:${code}`), attempts: 0, sends: 1, first_at: new Date(now), expires_at: new Date(now + CODE_TTL_MS), ip, ua: String(ua).slice(0, 200), createdAt: new Date(now) });
  await sendChallengeCode(db, cfg, c, vias, id, code, ua, now, 1);
  return { id, resent: true, channel: channels[0], channels };
}
// El mismo código por cada canal. Bots (Telegram y WhatsApp): arman el texto en su idioma (text = solo el código).
// Correo: el texto completo va aquí.
async function sendChallengeCode(db, cfg, c, vias, id, code, ua, now, n) {
  const lang = c.lang || cfg.defaultLocale;
  for (const via of vias) {
    const mail = via.channel === "email" ? msgs.codeEmail(cfg, lang, { code, device: deviceLabel(ua) }) : { subject: "", text: code };
    await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `pcode|${id}|${via.channel}${n > 1 ? `|${n}` : ""}`, kind: "portal_code", k: 0, channel: via.channel, to: via.to, lang,
      subject: mail.subject, text: mail.text, meta: { device: deviceLabel(ua), challenge: id }, sub_id: null, client_id: c.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) });
    emit("outbox", { channel: via.channel });
  }
}
// «Reenviar código»: código NUEVO (el anterior deja de valer) por los mismos canales. Como mínimo 60 s entre envíos
// y como mucho 4 envíos cada 15 min (RESEND_WAIT / TOO_MANY llevan wait_s: los segundos que faltan).
async function resendChallenge(db, cfg, id, { now = Date.now() } = {}) {
  const ch = typeof id === "string" && id.length <= 60 ? await db.collection("portal_challenges").findOne({ id }) : null;
  if (!ch || ch.attempts >= CODE_ATTEMPTS) throw err("expired", "CODE_EXPIRED");
  const c = await db.collection("clients").findOne({ id: ch.client_id });
  if (!c || !c.portal || c.state === "bloqueado") throw err("expired", "CODE_EXPIRED");
  const since = now - new Date(ch.createdAt).getTime();
  if (since < CODE_RESEND_MS) throw Object.assign(err("wait", "RESEND_WAIT"), { wait_s: Math.ceil((CODE_RESEND_MS - since) / 1000) });
  const first = new Date(ch.first_at || ch.createdAt).getTime();
  const fresh = now - first >= CODE_SENDS_WINDOW_MS;
  const sends = fresh ? 1 : (ch.sends || 1) + 1;
  if (sends > CODE_MAX_SENDS) throw Object.assign(err("too_many", "TOO_MANY"), { wait_s: Math.ceil((first + CODE_SENDS_WINDOW_MS - now) / 1000) });
  const vias = codeChannels(cfg, c);
  if (!vias.length) throw err("Sin canal para el código", "NO_CHANNEL");
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  for (const o of await db.collection("outbox").find({ kind: "portal_code", "meta.challenge": id }).toArray()) await db.collection("outbox").updateOne({ id: o.id }, { $set: { text: "" } }); // el código viejo no queda guardado
  await db.collection("portal_challenges").updateOne({ id }, { $set: { code_hash: sha256(`${id}:${code}`), attempts: 0, sends, first_at: new Date(fresh ? now : first), expires_at: new Date(now + CODE_TTL_MS), createdAt: new Date(now) } });
  await sendChallengeCode(db, cfg, c, vias, id, code, ch.ua || "", now, (ch.n || 1) + 1);
  await db.collection("portal_challenges").updateOne({ id }, { $set: { n: (ch.n || 1) + 1 } });
  return { id, channels: vias.map((v) => v.channel), wait_s: CODE_RESEND_MS / 1000, left: CODE_MAX_SENDS - sends };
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
  for (const o of await db.collection("outbox").find({ kind: "portal_code", "meta.challenge": id }).toArray()) await db.collection("outbox").updateOne({ id: o.id }, { $set: { text: "" } }); // el código no queda guardado (en ningún canal)
  const c = await db.collection("clients").findOne({ id: ch.client_id });
  if (!c || !c.portal) throw err("expired", "CODE_EXPIRED");
  return { client: c, ...(await trustDevice(db, c, { ua, now })) };
}
// Recuerda este navegador 90 días (cookie con un secreto; en la base solo su hash).
async function trustDevice(db, c, { ua = "", now = Date.now() } = {}) {
  const device = rand(32);
  const entry = { hash: sha256(device), id: rand(9), label: deviceLabel(ua), created_at: new Date(now), last_used: new Date(now) };
  const devices = [...((c.portal && c.portal.devices) || []).filter((d) => now - new Date(d.created_at).getTime() < DEVICE_TTL_MS), entry].slice(-MAX_DEVICES);
  await setPortal(db, c, { devices });
  return { device, device_id: entry.id };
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
  await setPortal(db, c, { password_hash: await hashPassword(next), set_at: new Date(), must_change: false, by_admin: false });
}

module.exports = {
  loginKeys, keyOf, phoneKey, trustDevice, rand, syncKeys, genPassword, adminSetPassword, disable, summary, unlock, codeChannel, codeChannels, checkPassword, createSetupLink, setupInfo, completeSetup, checkCredentials, trustedDevice, createChallenge, resendChallenge, verifyChallenge,
  createSession, clientFromSession, revoke, revokeAll, changePassword, deviceLabel, setPortal, sha256,
  SETUP_TTL_MS, ADMIN_LINK_TTL_MS, CODE_TTL_MS, SESSION_IDLE_MS, SESSION_MAX_MS, DEVICE_TTL_MS, MAX_FAILS, LOCK_MS,
};
