// Identidad del proyecto (panel → 🎨 Marca): nombre (y su versión en ruso), eslogan y descripción por idioma, logo,
// ícono web, imagen para compartir y metadatos (título, descripción, palabras clave por idioma).
// Es la fuente única para todo: bots, correos y avisos, tienda, área de clientes, panel y el nombre de la suscripción
// en las apps. Un nombre vacío usa el del .env (BRAND_NAME / BRAND_NAME_RU), así nunca queda sin marca.
const crypto = require("crypto");
const { LOCALES } = require("../i18n");

const ID = "brand";
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const CONTROL = /[\u0000-\u001f\u007f]/;
// Sin SVG (podría llevar código). El tipo se comprueba por el contenido, no por el nombre.
const ASSETS = {
  logo: { max: 512 * 1024, types: ["png", "jpg", "webp"] },
  favicon: { max: 128 * 1024, types: ["png", "ico"] },
  og: { max: 1024 * 1024, types: ["png", "jpg"] },
};
const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", ico: "image/x-icon" };
const DEFAULTS = () => ({ name: "", name_ru: "", slogan: {}, description: {}, meta: { title: {}, description: {}, keywords: {} }, assets: {} });

function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return "ico";
  return null;
}
const str = (v, max, name) => {
  const s = String(v == null ? "" : v).replace(/\r\n?/g, "\n").trim();
  if ([...s].length > max) throw err(`${name}: máximo ${max} caracteres`);
  return s;
};
const oneLine = (v, max, name) => { const s = str(v, max, name); if (CONTROL.test(s)) throw err(`${name}: sin saltos de línea`); return s; };
const perLang = (obj, max, name, line = true) => {
  if (obj == null || obj === "") return {};
  if (typeof obj !== "object" || Array.isArray(obj)) throw err(`${name}: debe ser un texto por idioma`);
  const out = {};
  for (const [l, v] of Object.entries(obj)) {
    if (!LOCALES.includes(l)) throw err(`${name}: idioma desconocido "${l}"`);
    const s = line ? oneLine(v, max, `${name} (${l})`) : str(v, max, `${name} (${l})`);
    if (s) out[l] = s;
  }
  return out;
};

const cache = new WeakMap();
async function get(db, { fresh = false } = {}) {
  const c = cache.get(db);
  if (!fresh && c && Date.now() - c.at < 5000) return c.value;
  let doc = await db.collection("settings").findOne({ id: ID });
  if (!doc) doc = await migrate(db);
  const d = DEFAULTS();
  const value = { ...d, ...Object.fromEntries(Object.keys(d).filter((k) => doc[k] !== undefined).map((k) => [k, doc[k]])), meta: { ...d.meta, ...(doc.meta || {}) } };
  cache.set(db, { at: Date.now(), value });
  return value;
}
// Primera vez: lo que ya estaba en Tienda (logo, ícono, imagen para compartir y metadatos) pasa a la Marca.
async function migrate(db) {
  const shop = (await db.collection("settings").findOne({ id: "shop" })) || {};
  const doc = { id: ID, ...DEFAULTS(), createdAt: new Date() };
  if (shop.meta) doc.meta = { title: shop.meta.title || {}, description: shop.meta.description || {}, keywords: shop.meta.keywords || {} };
  for (const kind of Object.keys(ASSETS)) {
    const a = await db.collection("shop_assets").findOne({ kind });
    if (!a) continue;
    const data = Buffer.isBuffer(a.data) ? a.data : a.data && a.data.buffer ? Buffer.from(a.data.buffer) : Buffer.from(a.data || []);
    await db.collection("brand_assets").insertOne({ kind, ext: a.ext, mime: a.mime, size: data.length, v: a.v, data, by: a.by || null, createdAt: new Date() });
    doc.assets[kind] = { v: a.v, mime: a.mime, size: data.length };
  }
  try { await db.collection("settings").insertOne(doc); } catch (e) { if (!(e && e.code === 11000)) throw e; return (await db.collection("settings").findOne({ id: ID })) || doc; }
  return doc;
}

async function rawSet(db, set) {
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: set });
  else await col.insertOne({ id: ID, ...DEFAULTS(), ...set, createdAt: new Date() });
  cache.delete(db);
}

// Guarda lo que venga (lo que no venga queda igual) y aplica el nombre al resto del sistema al momento.
async function save(db, cfg, input, { by = null } = {}) {
  const b = input || {};
  await get(db, { fresh: true });
  const set = {};
  if (b.name !== undefined) set.name = oneLine(b.name, 40, "Nombre");
  if (b.name_ru !== undefined) set.name_ru = oneLine(b.name_ru, 40, "Nombre en ruso");
  if (b.slogan !== undefined) set.slogan = perLang(b.slogan, 120, "Eslogan");
  if (b.description !== undefined) set.description = perLang(b.description, 500, "Descripción", false);
  if (b.meta !== undefined) {
    const m = b.meta || {};
    set.meta = { title: perLang(m.title, 70, "Título"), description: perLang(m.description, 300, "Descripción para buscadores"), keywords: perLang(m.keywords, 200, "Palabras clave") };
  }
  set.updatedAt = new Date(); set.updatedBy = by;
  await rawSet(db, set);
  const out = await get(db, { fresh: true });
  if (cfg) applyTo(cfg, out);
  if (b.name !== undefined || b.name_ru !== undefined) { try { const { emit } = require("../lib/events"); emit("tg_config", {}); emit("wa_config", {}); } catch { /* los bots lo recogen en ≤ 5 min */ } }
  return out;
}

async function putAsset(db, kind, buf, { by = null } = {}) {
  const spec = ASSETS[kind];
  if (!spec) throw err("Archivo desconocido", "NOT_FOUND");
  if (!Buffer.isBuffer(buf) || !buf.length) throw err("Archivo vacío");
  if (buf.length > spec.max) throw err(`Demasiado grande (máx. ${Math.round(spec.max / 1024)} KB)`);
  const ext = sniff(buf);
  if (!spec.types.includes(ext)) throw err(`Formato no admitido: usa ${spec.types.join(", ").toUpperCase()}`);
  const v = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  await db.collection("brand_assets").deleteMany({ kind });
  await db.collection("brand_assets").insertOne({ kind, ext, mime: MIME[ext], size: buf.length, v, data: buf, by, createdAt: new Date() });
  const cur = await get(db, { fresh: true });
  await rawSet(db, { assets: { ...cur.assets, [kind]: { v, mime: MIME[ext], size: buf.length } } });
  return { kind, v, mime: MIME[ext], size: buf.length };
}
async function delAsset(db, kind) {
  if (!ASSETS[kind]) throw err("Archivo desconocido", "NOT_FOUND");
  await db.collection("brand_assets").deleteMany({ kind });
  const cur = await get(db, { fresh: true });
  const assets = { ...cur.assets }; delete assets[kind];
  await rawSet(db, { assets });
}
async function getAsset(db, kind) {
  if (!ASSETS[kind]) return null;
  const a = await db.collection("brand_assets").findOne({ kind });
  if (!a) return null;
  const data = Buffer.isBuffer(a.data) ? a.data : a.data && a.data.buffer ? Buffer.from(a.data.buffer) : Buffer.from(a.data || []);
  return { ...a, data };
}
// URL pública de un archivo. `base` cambia según el dominio: /api/brand (panel), /api/portal/brand, /api/shop/brand.
const assetUrl = (b, kind, base = "/api/brand") => (b.assets && b.assets[kind] ? `${base}/assets/${kind}?v=${b.assets[kind].v}` : null);

// El nombre manda en todo el backend (cfg.brandName / brandNameRu, y el nombre de la suscripción si el .env no fija otro).
function applyTo(cfg, b) {
  if (!cfg._envBrand) cfg._envBrand = { name: cfg.brandName || "Carlos VPN", name_ru: cfg.brandNameRu || "", sub_title_env: !!String(process.env.SUB_TITLE || "").trim() };
  const env = cfg._envBrand;
  cfg.brandName = (b && b.name) || env.name;
  cfg.brandNameRu = (b && b.name_ru) || (b && b.name) || env.name_ru || cfg.brandName;
  if (!env.sub_title_env) cfg.subTitle = cfg.brandNameRu && cfg.brandNameRu !== cfg.brandName ? `${cfg.brandName} | ${cfg.brandNameRu}` : cfg.brandName;
}
async function apply(db, cfg) { applyTo(cfg, await get(db, { fresh: true })); }

const nameFor = (cfg, lang) => (lang === "ru" ? cfg.brandNameRu : cfg.brandName) || cfg.brandName || "VPN";
// Lo que cualquiera puede ver (sin datos de nadie), en un idioma. `base` = ruta de los archivos en ese dominio.
function publicView(cfg, b, lang, base) {
  const pickL = (o) => (o && (o[lang] || o.en || o.es)) || "";
  return {
    name: nameFor(cfg, lang), slogan: pickL(b.slogan), description: pickL(b.description),
    logo_url: assetUrl(b, "logo", base), favicon_url: assetUrl(b, "favicon", base), og_url: assetUrl(b, "og", base),
    meta: { title: (b.meta.title || {})[lang] || "", description: (b.meta.description || {})[lang] || "", keywords: (b.meta.keywords || {})[lang] || "" },
  };
}
// Para el panel (edición): todo, más los límites de cada archivo y lo que dice el .env.
function adminView(cfg, b) {
  const env = cfg._envBrand || { name: cfg.brandName, name_ru: cfg.brandNameRu };
  return {
    settings: { name: b.name, name_ru: b.name_ru, slogan: b.slogan, description: b.description, meta: b.meta },
    effective: { name: cfg.brandName, name_ru: cfg.brandNameRu, sub_title: cfg.subTitle },
    env: { name: env.name, name_ru: env.name_ru },
    assets: Object.fromEntries(Object.entries(ASSETS).map(([k, s]) => [k, { url: assetUrl(b, k), types: s.types, max_kb: Math.round(s.max / 1024) }])),
    locales: LOCALES,
  };
}

module.exports = { get, save, putAsset, delAsset, getAsset, assetUrl, apply, applyTo, nameFor, publicView, adminView, sniff, ASSETS };
