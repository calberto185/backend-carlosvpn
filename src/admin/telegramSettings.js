// Bot de Telegram: ajustes que se editan desde el panel (colección "settings", documento id "telegram").
// Token de @BotFather (cifrado con ENCRYPTION_KEY, nunca vuelve al panel), IDs de los admins y enlace público del bot.
// Lo vacío usa el .env (TELEGRAM_BOT_TOKEN, ADMIN_TELEGRAM_ID, TELEGRAM_BOT_URL), así nada se rompe al migrar.
// El estado del bot (conectado como @usuario, token inválido…) lo informa el proceso del bot y vive en memoria.
const { encrypt, decrypt } = require("../lib/crypto");
const { emit } = require("../lib/events");
const general = require("./settings");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const ID = "telegram";
const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const EMPTY = { token: "", admins: [], bot_url: "", username: "" };

async function raw(db) { const d = await db.collection("settings").findOne({ id: ID }); return { ...EMPTY, ...(d || {}) }; }
const open = (cfg, v) => { if (!v) return ""; try { return decrypt(v, cfg.encryptionKey); } catch { return ""; } };
const envOf = (cfg) => cfg._envTelegram || { admins: [...(cfg.adminTelegramIds || [])], botUrl: cfg.botUrl || "" };

async function adminView(db, cfg) {
  const s = await raw(db), env = envOf(cfg);
  return { has_token: !!s.token, admins: s.admins, bot_url: s.bot_url, username: s.username || "", env_admins: env.admins, env_bot_url: env.botUrl, effective_bot_url: cfg.botUrl || "", updatedAt: s.updatedAt || null };
}
// Para el proceso del bot (clave de servicio): token descifrado (vacío = usa su TELEGRAM_BOT_TOKEN), admins y soporte.
async function botView(db, cfg) {
  const s = await raw(db);
  let support = cfg.supportUrl || "";
  try { support = general.effective(cfg, await general.getGeneral(db)).supportUrl || support; } catch { /* el del .env */ }
  return { brand: { name: cfg.brandName || "", name_ru: cfg.brandNameRu || "" }, token: open(cfg, s.token), admins: cfg.adminTelegramIds || [], support_url: support, terms_url: `${String(cfg.shopUrl || "").replace(/\/+$/, "")}/legal/terms` };
}

function applyTo(cfg, s) {
  if (!cfg._envTelegram) cfg._envTelegram = { admins: [...(cfg.adminTelegramIds || [])], botUrl: cfg.botUrl || "" };
  const env = cfg._envTelegram;
  cfg.adminTelegramIds = [...new Set([...env.admins, ...(s.admins || [])])];
  cfg.botUrl = s.bot_url || env.botUrl || (s.username ? `https://t.me/${s.username}` : "");
}
async function apply(db, cfg) { applyTo(cfg, await raw(db)); }

async function write(db, set, now = Date.now()) {
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: { ...set, updatedAt: new Date(now) } });
  else await col.insertOne({ id: ID, ...EMPTY, ...set, createdAt: new Date(now), updatedAt: new Date(now) });
}

// Guardar. token vacío = se deja el que había; clear_token: true = se borra (vuelve a usar el del .env).
async function save(db, cfg, b = {}, { by = null } = {}) {
  if (!b || typeof b !== "object") throw err("Datos inválidos");
  const cur = await raw(db), set = { updatedBy: by };
  if (b.clear_token === true) { set.token = ""; set.username = ""; }
  const tok = String(b.token || "").trim();
  if (tok) {
    if (!TOKEN_RE.test(tok)) throw err("Token inválido: es el que da @BotFather, con la forma 123456789:AA…");
    set.token = encrypt(tok, cfg.encryptionKey); set.username = "";
  }
  if (b.admins !== undefined) {
    const list = (Array.isArray(b.admins) ? b.admins : String(b.admins).split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
    for (const n of list) if (!/^[1-9]\d{4,15}$/.test(n)) throw err(`ID de Telegram inválido: ${n} (solo números; el bot te lo dice con /id)`);
    if (list.length > 20) throw err("Máximo 20 administradores");
    set.admins = [...new Set(list)];
  }
  if (b.bot_url !== undefined) {
    const u = String(b.bot_url || "").trim();
    if (u && !/^https:\/\/t\.me\/[A-Za-z0-9_]{4,64}$/.test(u)) throw err("Enlace del bot: https://t.me/nombre_del_bot");
    set.bot_url = u;
  }
  await write(db, set);
  applyTo(cfg, { ...cur, ...set });
  emit("tg_config", {});
  return adminView(db, cfg);
}

// ---- Estado (lo informa el proceso del bot) ----
const STATUSES = ["off", "starting", "connected", "error"];
let state = { status: "off", me: null, error: "", source: "", at: 0 };
async function setState(db, cfg, b = {}) {
  const st = STATUSES.includes(b.status) ? b.status : "error";
  const me = b.me && typeof b.me === "object" ? { id: String(b.me.id || "").replace(/\D/g, "").slice(0, 20), username: String(b.me.username || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 64), name: String(b.me.name || "").slice(0, 80) } : null;
  const next = { status: st, me, error: String(b.error || "").slice(0, 300), source: ["panel", "env"].includes(b.source) ? b.source : "", at: Date.now() };
  const changed = next.status !== state.status || next.error !== state.error || JSON.stringify(next.me) !== JSON.stringify(state.me);
  state = next;
  // El @usuario sirve de enlace del bot (botones «Abrir el bot» de la web) si no se puso uno a mano.
  if (me && me.username) { const s = await raw(db); if (s.username !== me.username) { await write(db, { username: me.username }); applyTo(cfg, { ...s, username: me.username }); } }
  if (changed) emit("tg_state", { status: st });
  return state;
}
const OFFLINE_MS = 3 * 60e3;
function getState(now = Date.now()) { return state.at && now - state.at < OFFLINE_MS ? state : { ...state, status: "offline" }; }
function resetState() { state = { status: "off", me: null, error: "", source: "", at: 0 }; }

module.exports = { adminView, botView, save, apply, applyTo, setState, getState, resetState, TOKEN_RE };
