// Bot de WhatsApp: ajustes que se editan desde el panel (colección "settings", documento id "whatsapp").
// Dos modos: "qr" (WhatsApp vinculado escaneando un QR, como WhatsApp Web) y "cloud" (API oficial de Meta).
// Las claves de Meta (token de acceso y app secret) se guardan cifradas con ENCRYPTION_KEY y nunca vuelven al panel:
// el panel solo ve si están puestas. El estado del bot (conectado, QR para escanear…) vive en memoria del backend.
const crypto = require("crypto");
const { encrypt, decrypt } = require("../lib/crypto");
const { emit } = require("../lib/events");
const general = require("./settings");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const ID = "whatsapp";
const PROVIDERS = ["qr", "cloud"];
const DEFAULT_API = "v25.0"; // Graph API (disponible hasta julio de 2028); se cambia desde el panel
const SECRETS = ["access_token", "app_secret"];
const digits = (v) => String(v || "").replace(/\D/g, "");
const EMPTY = { enabled: false, provider: "qr", admins: [], greeting: {}, cloud: { phone_number_id: "", waba_id: "", verify_token: "", template_name: "", template_lang: "es", api_version: DEFAULT_API, access_token: "", app_secret: "" } };

async function raw(db) {
  const d = await db.collection("settings").findOne({ id: ID });
  return { ...EMPTY, ...(d || {}), cloud: { ...EMPTY.cloud, ...((d && d.cloud) || {}) } };
}
const open = (cfg, v) => { if (!v) return ""; try { return decrypt(v, cfg.encryptionKey); } catch { return ""; } };

// Vista para el panel: sin secretos (solo si están puestos).
async function adminView(db) {
  const s = await raw(db);
  const { access_token, app_secret, ...cloud } = s.cloud;
  return { enabled: !!s.enabled, provider: s.provider, admins: s.admins, greeting: s.greeting || {}, greeting_defaults: GREETING, cloud: { ...cloud, has_access_token: !!access_token, has_app_secret: !!app_secret }, updatedAt: s.updatedAt || null };
}
// Vista para el proceso del bot (clave de servicio): con el token descifrado.
async function botView(db, cfg) {
  const s = await raw(db);
  const admins = [...new Set([...(s.admins || []), ...(cfg._envAdminWhatsapp || cfg.adminWhatsapp || []).map(digits)])].filter(Boolean); // los del panel y los del .env
  let support_url = cfg.supportUrl || "";
  try { support_url = general.effective(cfg, await general.getGeneral(db)).supportUrl || support_url; } catch { /* el del .env */ }
  const greetings = [...new Set([...Object.values(GREETING), ...Object.values(s.greeting || {})])];
  return { brand: { name: cfg.brandName || "", name_ru: cfg.brandNameRu || "" }, greetings, enabled: !!s.enabled, provider: s.provider, admins, support_url, terms_url: `${String(cfg.shopUrl || "").replace(/\/+$/, "")}/legal/terms`,
    cloud: { phone_number_id: s.cloud.phone_number_id, access_token: open(cfg, s.cloud.access_token), template_name: s.cloud.template_name, template_lang: s.cloud.template_lang, api_version: s.cloud.api_version || DEFAULT_API } };
}
// Para el webhook de Meta.
async function webhookSecrets(db, cfg) {
  const s = await raw(db);
  return { active: !!s.enabled && s.provider === "cloud", verify_token: s.cloud.verify_token, app_secret: open(cfg, s.cloud.app_secret), phone_number_id: s.cloud.phone_number_id };
}

// Copia en cfg lo que usan los avisos: números de los admins (los del .env ADMIN_WHATSAPP + los del panel) y si el bot está activo.
function applyTo(cfg, s) {
  if (!cfg._envAdminWhatsapp) cfg._envAdminWhatsapp = [...(cfg.adminWhatsapp || [])];
  cfg.adminWhatsapp = [...new Set([...cfg._envAdminWhatsapp, ...(s.admins || []).map((x) => `+${x}`)])];
  cfg.waBotEnabled = !!s.enabled;
}
async function apply(db, cfg) { applyTo(cfg, await raw(db)); }

// Primer mensaje del enlace wa.me (tienda, panel, invitaciones). El bot lo reconoce y responde con el menú.
const GREETING = {"es": "Hola, quiero información sobre el servicio VPN", "en": "Hello, I'd like information about the VPN service", "ru": "Здравствуйте, хочу узнать о VPN-сервисе", "zh": "您好，我想了解 VPN 服务", "ar": "مرحبًا، أريد معلومات عن خدمة VPN", "hi": "नमस्ते, मुझे VPN सेवा के बारे में जानकारी चाहिए", "bn": "হ্যালো, আমি VPN সেবা সম্পর্কে জানতে চাই"};
const greetingFor = (s, lang) => ((s && s.greeting) || {})[lang] || GREETING[lang] || GREETING.es;
function clean(cur, b) {
  const out = { ...cur, cloud: { ...cur.cloud } };
  if (b.greeting !== undefined) {
    const g = {};
    for (const [l, v] of Object.entries(b.greeting || {})) {
      if (!Object.keys(GREETING).includes(l)) continue;
      const t = String(v || "").trim().replace(/\s+/g, " ");
      if (t.length > 120) throw err("Mensaje inicial: máximo 120 caracteres");
      if (t && t !== GREETING[l]) g[l] = t;
    }
    out.greeting = g;
  }
  if (b.enabled !== undefined) out.enabled = b.enabled === true;
  if (b.provider !== undefined) { if (!PROVIDERS.includes(b.provider)) throw err("provider debe ser qr o cloud"); out.provider = b.provider; }
  if (b.admins !== undefined) {
    const list = (Array.isArray(b.admins) ? b.admins : String(b.admins).split(/[\s,;]+/)).map(digits).filter(Boolean);
    for (const n of list) if (n.length < 7 || n.length > 15) throw err(`Número de admin inválido: ${n} (con código de país, ej. 51987654321)`);
    if (list.length > 10) throw err("Máximo 10 números de admin");
    out.admins = [...new Set(list)];
  }
  const c = b.cloud || {};
  if (c.phone_number_id !== undefined) { const v = digits(c.phone_number_id); if (c.phone_number_id && !/^\d{5,25}$/.test(v)) throw err("Phone number ID: solo números"); out.cloud.phone_number_id = v; }
  if (c.waba_id !== undefined) { const v = digits(c.waba_id); if (c.waba_id && !/^\d{5,25}$/.test(v)) throw err("WhatsApp Business Account ID: solo números"); out.cloud.waba_id = v; }
  if (c.verify_token !== undefined) { const v = String(c.verify_token).trim(); if (v && !/^[A-Za-z0-9_-]{16,80}$/.test(v)) throw err("Token de verificación: 16 a 80 letras, números, - o _"); out.cloud.verify_token = v; }
  if (c.template_name !== undefined) { const v = String(c.template_name).trim(); if (v && !/^[a-z0-9_]{1,512}$/.test(v)) throw err("Plantilla: nombre en minúsculas, números y _"); out.cloud.template_name = v; }
  if (c.template_lang !== undefined) { const v = String(c.template_lang).trim() || "es"; if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(v)) throw err("Idioma de la plantilla: ej. es, es_PE, ru, en_US"); out.cloud.template_lang = v; }
  if (c.api_version !== undefined) { const v = String(c.api_version).trim() || DEFAULT_API; if (!/^v\d{2}\.\d$/.test(v)) throw err("Versión de la API: ej. v25.0"); out.cloud.api_version = v; }
  return out;
}

// Guardar. Los secretos: vacío = se deja el que había; clear_<campo>: true = se borra.
async function save(db, cfg, b = {}, { by = null, now = Date.now() } = {}) {
  if (!b || typeof b !== "object") throw err("Datos inválidos");
  const cur = await raw(db);
  const out = clean(cur, b);
  const c = b.cloud || {};
  for (const k of SECRETS) {
    if (c[`clear_${k}`] === true) out.cloud[k] = "";
    const v = c[k] === undefined ? "" : String(c[k]).trim();
    if (!v) continue;
    if (v.length > 1000 || /\s/.test(v)) throw err(`${k === "access_token" ? "Token de acceso" : "App secret"}: valor inválido`);
    if (k === "app_secret" && !/^[a-f0-9]{32}$/i.test(v)) throw err("App secret: son 32 caracteres hexadecimales (Meta → Configuración de la app → Básica)");
    out.cloud[k] = encrypt(v, cfg.encryptionKey);
  }
  if (!out.cloud.verify_token) out.cloud.verify_token = crypto.randomBytes(18).toString("base64url"); // para pegarlo en Meta
  if (out.enabled && out.provider === "cloud" && (!out.cloud.phone_number_id || !out.cloud.access_token)) throw err("Para la API oficial faltan el Phone number ID y el token de acceso");
  const { _id, id, ...doc } = out;
  const col = db.collection("settings"), set = { ...doc, updatedAt: new Date(now), updatedBy: by };
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: set });
  else await col.insertOne({ id: ID, ...set, createdAt: new Date(now) });
  applyTo(cfg, out);
  emit("wa_config", {});
  return adminView(db);
}

// ---- Estado del bot (lo informa el proceso del bot; el panel lo ve en vivo) ----
const STATUSES = ["off", "starting", "qr", "connecting", "connected", "error", "logged_out"];
let state = { status: "off", provider: "", qr: "", me: null, error: "", at: 0 };
function setState(b = {}) {
  const st = STATUSES.includes(b.status) ? b.status : "error";
  const next = { status: st, provider: PROVIDERS.includes(b.provider) ? b.provider : "", qr: st === "qr" ? String(b.qr || "").slice(0, 2000) : "",
    me: b.me && typeof b.me === "object" ? { id: digits(b.me.id).slice(0, 20), name: String(b.me.name || "").slice(0, 80) } : null, error: String(b.error || "").slice(0, 300), at: Date.now() };
  const changed = ["status", "qr", "error", "provider"].some((k) => next[k] !== state[k]) || JSON.stringify(next.me) !== JSON.stringify(state.me);
  state = next;
  if (changed) emit("wa_state", { status: st });
  return state;
}
const OFFLINE_MS = 3 * 60e3; // el bot informa cada minuto: sin noticias en 3 min = el proceso no está corriendo
function getState(now = Date.now()) { return state.at && now - state.at < OFFLINE_MS ? state : { ...state, status: "offline", qr: "" }; }
function resetState() { state = { status: "off", provider: "", qr: "", me: null, error: "", at: 0 }; }

// Número público del bot (para enlaces wa.me): se guarda cuando el bot informa con qué número está conectado.
async function rememberNumber(db, me) {
  const n = me && digits(me.id); if (!n) return;
  const cur = await db.collection("settings").findOne({ id: ID });
  if (cur && cur.public_number !== n) await db.collection("settings").updateOne({ id: ID }, { $set: { public_number: n } });
}
// Enlace para que un cliente abra el chat con el bot con el mensaje inicial ya escrito (el bot responde con el menú).
// ref: código de invitación (va al final; el bot lo reconoce). null si el bot está apagado.
async function waLink(db, lang = "es", { ref } = {}) {
  const s = await db.collection("settings").findOne({ id: ID });
  if (!s || !s.enabled) return null;
  const n = (state.me && state.me.id) || s.public_number || "";
  const text = greetingFor(s, lang) + (ref ? ` (ref_${ref})` : "");
  return n ? `https://wa.me/${n}?text=${encodeURIComponent(text)}` : null;
}

module.exports = { GREETING, greetingFor, rememberNumber, waLink, adminView, botView, webhookSecrets, save, apply, applyTo, setState, getState, resetState, PROVIDERS, DEFAULT_API, ID };
