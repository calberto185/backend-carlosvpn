// Textos legales (Términos, Privacidad, Reembolsos): se editan en el panel → Legal, por idioma, en Markdown sencillo.
// Lo que no se escribe usa el texto de ejemplo (defaults.js); un idioma sin texto propio usa el inglés.
const DEFAULTS = require("./defaults");
const { LOCALES } = require("../i18n");
const general = require("../admin/settings");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const DOCS = ["terms", "privacy", "refunds"];
const ID = "legal";
const MAX = 30000;

async function raw(db) { const d = await db.collection("settings").findOne({ id: ID }); return { docs: {}, updated: {}, ...(d || {}) }; }

async function adminView(db, cfg = {}) {
  const s = await raw(db);
  return { docs: s.docs, updated: s.updated, defaults: DEFAULTS, locales: LOCALES, kinds: DOCS, shop_url: cfg.shopUrl || "" };
}
async function save(db, b = {}, { by = null, now = Date.now(), cfg = {} } = {}) {
  const cur = await raw(db), docs = { ...cur.docs }, updated = { ...cur.updated };
  const input = (b && b.docs) || {};
  for (const [k, langs] of Object.entries(input)) {
    if (!DOCS.includes(k)) throw err(`Documento desconocido: ${k}`);
    if (!langs || typeof langs !== "object") throw err("Formato inválido");
    const next = { ...(docs[k] || {}) };
    for (const [l, txt] of Object.entries(langs)) {
      if (!LOCALES.includes(l)) throw err(`Idioma desconocido: ${l}`);
      const v = String(txt || "").replace(/\r\n?/g, "\n").trim();
      if (v.length > MAX) throw err(`Texto demasiado largo (${k}/${l}): máx. ${MAX} caracteres`);
      if (/<\s*script/i.test(v)) throw err("El texto no puede llevar HTML de scripts");
      if (v) next[l] = v; else delete next[l];
    }
    if (JSON.stringify(next) !== JSON.stringify(docs[k] || {})) updated[k] = new Date(now);
    docs[k] = next;
  }
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: { docs, updated, updatedBy: by, updatedAt: new Date(now) } });
  else await col.insertOne({ id: ID, docs, updated, updatedBy: by, createdAt: new Date(now), updatedAt: new Date(now) });
  return adminView(db, cfg);
}

// Documento listo para mostrar: idioma pedido → inglés → español, con las variables puestas.
async function render(db, cfg, kind, lang) {
  if (!DOCS.includes(kind)) throw err("Documento desconocido", "NOT_FOUND");
  const s = await raw(db);
  const own = s.docs[kind] || {}, def = DEFAULTS[kind];
  const l = LOCALES.includes(lang) ? lang : "en";
  const pick = (x) => x[l] || null;
  const body = pick(own) || pick(def) || own.en || def.en || own.es || def.es;
  const usedLang = pick(own) || pick(def) ? l : own.en || def.en ? "en" : "es";
  let eff = cfg; try { eff = general.effective(cfg, await general.getGeneral(db)); } catch { /* .env */ }
  const date = (s.updated[kind] ? new Date(s.updated[kind]) : new Date("2026-12-06")).toISOString().slice(0, 10);
  const vars = { brand: eff.brandName || cfg.brandName || "Carlos VPN", support: eff.supportUrl || cfg.portalUrl || "", grace: String(cfg.graceDays ?? 3), date };
  return { kind, lang: usedLang, updated: date, body: body.replace(/\{(brand|support|grace|date)\}/g, (_, k) => vars[k]) };
}

module.exports = { adminView, save, render, DOCS };
