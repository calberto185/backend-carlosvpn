// Perfil de los bots (panel → ✉️ Mensajes → Perfil de los bots): lo que ve el cliente al abrir el bot.
// - Telegram: nombre, descripción («¿Qué puede hacer este bot?») y descripción corta (perfil) en cada idioma + foto.
//   Lo vacío usa los textos de siempre (bots/telegram/menu.js). El @usuario no se puede cambiar (es otro bot).
// - WhatsApp: nombre, «info» (estado) y foto. Con la API oficial de Meta el nombre lo aprueba Meta (aquí no se cambia).
// El backend guarda lo pedido (con una versión) y avisa a los bots (evento bot_profile); cada bot lo aplica con su propio
// token o sesión y devuelve el resultado (applied), que el panel muestra.
const { emit } = require("../lib/events");

const ID = "bot_profile";
const LANGS = ["es", "en", "ru", "zh", "ar", "hi", "bn"];
const LIMITS = { tg_name: 64, tg_about: 512, tg_short: 120, wa_name: 25, wa_about: 139 };
const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const ASSET = /^[A-Za-z0-9_-]{6,40}$/;
const EMPTY = () => ({ telegram: { name: {}, about: {}, short: {}, photo: "" }, whatsapp: { name: "", about: "", photo: "" }, version: 0, applied: {} });

async function get(db) {
  const s = (await db.collection("settings").findOne({ id: ID })) || {};
  const e = EMPTY();
  return { telegram: { ...e.telegram, ...(s.telegram || {}) }, whatsapp: { ...e.whatsapp, ...(s.whatsapp || {}) }, version: s.version || 0, applied: s.applied || {}, updatedAt: s.updatedAt || null };
}
const map = (o, max, name) => {
  const out = {};
  for (const [l, v] of Object.entries(o || {})) {
    if (!LANGS.includes(l)) continue;
    const t = String(v ?? "").replace(/\r\n?/g, "\n").trim();
    if (t.length > max) throw err(`${name} (${l}): máx. ${max} caracteres`);
    if (t) out[l] = t;
  }
  return out;
};
const one = (v, max, name, { line = true } = {}) => {
  const t = String(v ?? "").trim();
  if (t.length > max) throw err(`${name}: máx. ${max} caracteres`);
  if (line && /[\r\n]/.test(t)) throw err(`${name}: en una sola línea`);
  return t;
};
const photo = (v) => { const p = String(v || ""); if (p && !ASSET.test(p)) throw err("Foto no válida"); return p; };

async function save(db, b = {}) {
  const cur = await get(db);
  const t = b.telegram || {}, w = b.whatsapp || {};
  const next = {
    telegram: { name: t.name !== undefined ? map(t.name, LIMITS.tg_name, "Nombre") : cur.telegram.name, about: t.about !== undefined ? map(t.about, LIMITS.tg_about, "Descripción") : cur.telegram.about,
      short: t.short !== undefined ? map(t.short, LIMITS.tg_short, "Descripción corta") : cur.telegram.short, photo: t.photo !== undefined ? photo(t.photo) : cur.telegram.photo },
    whatsapp: { name: w.name !== undefined ? one(w.name, LIMITS.wa_name, "Nombre de WhatsApp") : cur.whatsapp.name, about: w.about !== undefined ? one(w.about, LIMITS.wa_about, "Info de WhatsApp") : cur.whatsapp.about,
      photo: w.photo !== undefined ? photo(w.photo) : cur.whatsapp.photo },
  };
  for (const [k, v] of Object.entries(next.telegram.name)) if (/[\r\n]/.test(v)) throw err(`Nombre (${k}): en una sola línea`);
  for (const [k, v] of Object.entries(next.telegram.short)) if (/[\r\n]/.test(v)) throw err(`Descripción corta (${k}): en una sola línea`);
  const doc = { ...next, version: cur.version + 1, applied: cur.applied, updatedAt: new Date() };
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: doc }); else await col.insertOne({ id: ID, ...doc });
  try { emit("bot_profile", {}); } catch { /* los bots lo aplican al reiniciar */ }
  return get(db);
}

// Para el bot: lo de su canal y qué versión aplicó la última vez (con qué cuenta).
async function forBot(db, channel) {
  const s = await get(db);
  const ch = channel === "whatsapp" ? "whatsapp" : "telegram";
  return { channel: ch, version: s.version, profile: s[ch], applied: s.applied[ch] || null, photo_url: s[ch].photo ? `/api/msg-assets/${s[ch].photo}` : null };
}
async function markApplied(db, channel, b = {}) {
  const ch = channel === "whatsapp" ? "whatsapp" : "telegram";
  const s = await get(db);
  const applied = { ...s.applied, [ch]: { version: Number(b.version) || 0, account: String(b.account || "").slice(0, 80), photo: String(b.photo || "").slice(0, 40), names: String(b.names || "").slice(0, 3000), ok: !!b.ok, errors: (Array.isArray(b.errors) ? b.errors : []).map((x) => String(x).slice(0, 200)).slice(0, 20), at: new Date() } };
  await db.collection("settings").updateOne({ id: ID }, { $set: { applied } });
  return applied[ch];
}

module.exports = { get, save, forBot, markApplied, LIMITS, LANGS, ID };
