// Ajustes de la tienda pública (vpnshop), editables desde el panel (Tienda):
// marca, tema (colores, modo, bordes), fuente, logo / favicon / imagen para compartir, idiomas (cuáles y el de
// por defecto), textos (cualquier texto de la tienda, por idioma), metadatos (SEO y vista previa al compartir)
// y cómo se muestra cada plan (oculto, etiqueta, orden). Los textos del plan (nombre, descripción, características)
// se editan en Planes, por idioma.
const crypto = require("crypto");
const DEFAULT_STRINGS = require("../shop/strings");
const { LOCALES } = require("../i18n");

const ID = "shop";
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const HEX = /^#[0-9a-fA-F]{6}$/;
const RADII = ["none", "sm", "md", "lg", "xl"];
const FONTS = {
  system: 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans Arabic", "Noto Sans Devanagari", "Noto Sans Bengali", "Noto Sans SC", sans-serif',
  modern: 'Inter, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
  rounded: 'ui-rounded, "SF Pro Rounded", Nunito, "Varela Round", system-ui, sans-serif',
  serif: 'ui-serif, Georgia, Cambria, "Times New Roman", "Noto Serif", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
};
const TEXT_KEYS = new Set(Object.keys(DEFAULT_STRINGS.es));
// Archivos: tipo real por contenido, tamaño máximo. Sin SVG (podría llevar código).
const ASSETS = {
  logo: { max: 512 * 1024, types: ["png", "jpg", "webp"] },
  favicon: { max: 128 * 1024, types: ["png", "ico"] },
  og: { max: 1024 * 1024, types: ["png", "jpg"] },
  font: { max: 600 * 1024, types: ["woff2"] },
};
const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", ico: "image/x-icon", woff2: "font/woff2" };

const DEFAULTS = () => ({
  brand: "",
  theme: { mode: "dark", primary: "#5a4bb0", accent: "#f59e0b", hero_from: "#2a2060", hero_to: "#5a4bb0", radius: "lg" },
  font: "system",
  languages: { enabled: [...LOCALES], default: "ru" },
  texts: {},
  meta: { title: {}, description: {}, keywords: {}, index: true },
  sections: { features: true, how: true, methods: true },
  contact: { whatsapp: true, telegram: true, email: "" },
  plans: {},
  assets: {},
});

const cache = new WeakMap();
async function get(db, { fresh = false } = {}) {
  const c = cache.get(db);
  if (!fresh && c && Date.now() - c.at < 5000) return c.value;
  const doc = await db.collection("settings").findOne({ id: ID });
  const d = DEFAULTS();
  const value = doc ? {
    ...d, ...pick(doc, Object.keys(d)), theme: { ...d.theme, ...(doc.theme || {}) }, languages: { ...d.languages, ...(doc.languages || {}) },
    meta: { ...d.meta, ...(doc.meta || {}) }, sections: { ...d.sections, ...(doc.sections || {}) }, contact: { ...d.contact, ...(doc.contact || {}) },
  } : d;
  cache.set(db, { at: Date.now(), value });
  return value;
}
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const str = (v, max, name) => { const s = String(v == null ? "" : v).trim(); if (s.length > max) throw err(`${name}: máximo ${max} caracteres`); return s; };
const perLang = (obj, max, name) => {
  const out = {};
  for (const [l, v] of Object.entries(obj || {})) { if (!LOCALES.includes(l)) throw err(`${name}: idioma desconocido "${l}"`); const s = str(v, max, `${name} (${l})`); if (s) out[l] = s; }
  return out;
};

// Valida y guarda lo que venga (lo que no venga se deja como está).
async function save(db, input, { by = null } = {}) {
  const b = input || {};
  const cur = await get(db, { fresh: true });
  const set = {};
  if (b.brand !== undefined) set.brand = str(b.brand, 60, "Marca");
  if (b.theme !== undefined) {
    const t = { ...cur.theme, ...(b.theme || {}) };
    if (!["dark", "light"].includes(t.mode)) throw err("Tema: modo claro u oscuro");
    for (const k of ["primary", "accent", "hero_from", "hero_to"]) if (!HEX.test(t[k])) throw err(`Tema: color no válido (${k}); usa #RRGGBB`);
    if (!RADII.includes(t.radius)) throw err(`Tema: bordes ${RADII.join(" | ")}`);
    set.theme = { mode: t.mode, primary: t.primary.toLowerCase(), accent: t.accent.toLowerCase(), hero_from: t.hero_from.toLowerCase(), hero_to: t.hero_to.toLowerCase(), radius: t.radius };
  }
  if (b.font !== undefined) {
    if (!(b.font in FONTS) && b.font !== "custom") throw err(`Fuente: ${[...Object.keys(FONTS), "custom"].join(" | ")}`);
    if (b.font === "custom" && !(cur.assets && cur.assets.font)) throw err("Sube primero el archivo de la fuente (.woff2)");
    set.font = b.font;
  }
  if (b.languages !== undefined) {
    const en = [...new Set((b.languages && b.languages.enabled) || [])].filter((l) => LOCALES.includes(l));
    if (!en.length) throw err("Idiomas: deja al menos uno activo");
    const def = (b.languages && b.languages.default) || en[0];
    if (!en.includes(def)) throw err("Idiomas: el idioma por defecto debe estar activo");
    set.languages = { enabled: LOCALES.filter((l) => en.includes(l)), default: def };
  }
  if (b.texts !== undefined) {
    const out = {};
    for (const [l, map] of Object.entries(b.texts || {})) {
      if (!LOCALES.includes(l)) throw err(`Textos: idioma desconocido "${l}"`);
      for (const [k, v] of Object.entries(map || {})) {
        if (!TEXT_KEYS.has(k)) throw err(`Textos: clave desconocida "${k}"`);
        const s = str(v, 500, `Texto ${k} (${l})`);
        if (s && s !== DEFAULT_STRINGS[l][k]) (out[l] ||= {})[k] = s; // igual al de fábrica = sin cambio
      }
    }
    set.texts = out;
  }
  if (b.meta !== undefined) {
    const m = b.meta || {};
    set.meta = { title: perLang(m.title, 70, "Título"), description: perLang(m.description, 300, "Descripción"), keywords: perLang(m.keywords, 200, "Palabras clave"), index: m.index !== false };
  }
  if (b.contact !== undefined) {
    const c = b.contact || {}, email = str(c.email, 120, "Correo de contacto").toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw err("Correo de contacto inválido");
    set.contact = { whatsapp: c.whatsapp !== false, telegram: c.telegram !== false, email };
  }
  if (b.sections !== undefined) set.sections = { features: b.sections.features !== false, how: b.sections.how !== false, methods: b.sections.methods !== false };
  if (b.plans !== undefined) {
    const out = {};
    for (const [id, p] of Object.entries(b.plans || {})) {
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) throw err(`Plan no válido: ${id}`);
      const order = p.order === null || p.order === "" || p.order === undefined ? null : Number(p.order);
      if (order !== null && (!Number.isInteger(order) || Math.abs(order) > 999)) throw err(`Orden no válido en ${id}`);
      out[id] = { hidden: p.hidden === true, badge: perLang(p.badge, 24, `Etiqueta de ${id}`), order };
    }
    set.plans = out;
  }
  const col = db.collection("settings");
  set.updatedAt = new Date(); set.updatedBy = by;
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: set });
  else await col.insertOne({ id: ID, ...set, createdAt: new Date() });
  cache.delete(db);
  return get(db, { fresh: true });
}

// ---- Archivos (logo, favicon, imagen para compartir, fuente) ----
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return "ico";
  if (buf.subarray(0, 4).toString("ascii") === "wOF2") return "woff2";
  return null;
}
async function putAsset(db, kind, buf, { by = null } = {}) {
  const spec = ASSETS[kind];
  if (!spec) throw err("Archivo desconocido", "NOT_FOUND");
  if (!Buffer.isBuffer(buf) || !buf.length) throw err("Archivo vacío");
  if (buf.length > spec.max) throw err(`Demasiado grande (máx. ${Math.round(spec.max / 1024)} KB)`);
  const ext = sniff(buf);
  if (!spec.types.includes(ext)) throw err(`Formato no admitido: usa ${spec.types.join(", ").toUpperCase()}`);
  const v = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  await db.collection("shop_assets").deleteMany({ kind });
  await db.collection("shop_assets").insertOne({ kind, ext, mime: MIME[ext], size: buf.length, v, data: buf, by, createdAt: new Date() });
  const cur = await get(db, { fresh: true });
  await rawSet(db, { assets: { ...cur.assets, [kind]: { v, mime: MIME[ext], size: buf.length } } });
  return { kind, v, mime: MIME[ext], size: buf.length };
}
async function delAsset(db, kind) {
  if (!ASSETS[kind]) throw err("Archivo desconocido", "NOT_FOUND");
  await db.collection("shop_assets").deleteMany({ kind });
  const cur = await get(db, { fresh: true });
  const assets = { ...cur.assets }; delete assets[kind];
  await rawSet(db, { assets, ...(kind === "font" && cur.font === "custom" ? { font: "system" } : {}) });
}
async function rawSet(db, set) {
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: set });
  else await col.insertOne({ id: ID, ...set, createdAt: new Date() });
  cache.delete(db);
}
async function getAsset(db, kind) {
  const a = await db.collection("shop_assets").findOne({ kind });
  if (!a) return null;
  const data = Buffer.isBuffer(a.data) ? a.data : a.data && a.data.buffer ? Buffer.from(a.data.buffer) : Buffer.from(a.data || []);
  return { ...a, data };
}
const assetUrl = (s, kind) => (s.assets && s.assets[kind] ? `/api/shop/assets/${kind}?v=${s.assets[kind].v}` : null);

// Idioma para una visita: el pedido (si está activo) > el del navegador (Accept-Language) > el de por defecto.
function langFor(s, wanted, acceptLanguage) {
  const en = s.languages.enabled;
  if (wanted && en.includes(wanted)) return wanted;
  for (const part of String(acceptLanguage || "").split(",")) { const l = part.trim().slice(0, 2).toLowerCase(); if (en.includes(l)) return l; }
  return s.languages.default;
}
// Textos de la tienda en un idioma: los de fábrica con los cambios del admin encima.
const stringsFor = (s, lang) => ({ ...(DEFAULT_STRINGS[lang] || DEFAULT_STRINGS.en), ...((s.texts || {})[lang] || {}) });

module.exports = { get, save, putAsset, delAsset, getAsset, assetUrl, langFor, stringsFor, FONTS, RADII, ASSETS, DEFAULT_STRINGS, TEXT_KEYS };
