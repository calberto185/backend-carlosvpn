// Apps recomendadas para conectarse (panel → 📲 Apps). Se muestran en la página pública mivpn…/apps según la plataforma
// del cliente, y el mensaje de acceso solo lleva el enlace a esa página. Cada app:
//   { id, name, emoji, icon?, description: {es,en,…}, links: [{ platform, url, label, recommended }], deeplink, enabled, hidden, sort }
// - enabled: false → deshabilitada: no aparece en ningún lado (se guarda para reactivarla).
// - hidden: true → oculta: no sale en la lista pública, pero se abre con su enlace directo (…/apps?app=<id>), p. ej. una app en pruebas.
// deeplink = enlace para importar la suscripción con un clic: {url} = enlace tal cual, {url_enc} = codificado.
// guide = tutorial por idioma (un paso por línea); video_url = video opcional (YouTube…). Los de fábrica: data/app-guides.json.
const crypto = require("crypto");
const { LOCALES } = require("../i18n");
const { sniff } = require("./brand");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const PLATFORMS = ["ios", "android", "windows", "macos", "linux", "androidtv", "appletv"];
const ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const HTTPS = /^https:\/\/[^\s<>"']{4,500}$/;
const DEEPLINK = /^[a-z][a-z0-9+.-]{1,30}:\/\/[^\s<>"']{0,300}$/i;
const ICON = { max: 200 * 1024, types: ["png", "jpg", "webp"] };
const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
const col = (db) => db.collection("apps");
const GUIDES = require("../data/app-guides.json");

// Apps por defecto (enlaces oficiales; fuente: docs.rw/clients y las webs de cada app, diciembre de 2026). El admin las edita.
const L = (platform, url, label = "", recommended = false) => ({ platform, url, label, recommended });
const GH = (repo) => `https://github.com/${repo}/releases/latest`;
const DEFAULTS = [
  { id: "happ", name: "Happ", emoji: "🛡️", deeplink: "happ://add/{url}", enabled: true, sort: 1,
    description: { es: "La más sencilla: importa tu enlace con un toque. Recomendada.", en: "The simplest: import your link with one tap. Recommended.", ru: "Самое простое: ссылка импортируется одним касанием. Рекомендуем." },
    links: [L("ios", "https://apps.apple.com/ru/app/happ-lite/id6799917773", "App Store (Россия)", true), L("ios", "https://apps.apple.com/us/app/happ-proxy-utility/id6504287215", "App Store", true),
      L("android", "https://play.google.com/store/apps/details?id=com.happproxy", "Google Play", true), L("android", "https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk", "APK"),
      L("windows", "https://github.com/Happ-proxy/happ-desktop/releases/latest/download/setup-Happ.x64.exe", "Windows (.exe)", true),
      L("macos", "https://github.com/Happ-proxy/happ-desktop/releases/latest/download/Happ.macOS.universal.dmg", "macOS (.dmg)", true), L("macos", "https://apps.apple.com/us/app/happ-proxy-utility/id6504287215", "App Store"),
      L("linux", "https://github.com/Happ-proxy/happ-desktop/releases/latest", "GitHub")] },
  { id: "flclashx", name: "FlClashX", emoji: "🐱", deeplink: "flclashx://install-config?url={url_enc}", enabled: true, sort: 2,
    description: { es: "Cliente Clash/Mihomo moderno, con modo TUN para todo el equipo.", en: "Modern Clash/Mihomo client with TUN mode for the whole device.", ru: "Современный клиент Clash/Mihomo с режимом TUN для всего устройства." },
    links: [L("android", GH("flclashx/FlClashX"), "GitHub (APK)", true), L("windows", GH("flclashx/FlClashX"), "GitHub", true), L("macos", GH("flclashx/FlClashX"), "GitHub", true), L("linux", GH("flclashx/FlClashX"), "GitHub", true)] },
  { id: "v2rayng", name: "v2rayNG", emoji: "🟦", deeplink: "v2rayng://install-config?url={url_enc}", enabled: true, sort: 3,
    description: { es: "Clásico de Android, ligero y estable.", en: "Classic Android client, light and stable.", ru: "Классический клиент для Android, лёгкий и стабильный." },
    links: [L("android", GH("2dust/v2rayNG"), "GitHub (APK)"), L("androidtv", GH("2dust/v2rayNG"), "GitHub (APK)", true)] },
  { id: "v2raytun", name: "V2rayTun", emoji: "🌀", deeplink: "v2raytun://import/{url}", enabled: true, sort: 4,
    description: { es: "Sencilla y disponible en tiendas oficiales.", en: "Simple and available in the official stores.", ru: "Простой, есть в официальных магазинах." },
    links: [L("ios", "https://apps.apple.com/app/v2raytun/id6476628951", "App Store"), L("android", "https://play.google.com/store/apps/details?id=com.v2raytun.android", "Google Play"),
      L("windows", "https://v2raytun.com/", "v2raytun.com"), L("macos", "https://apps.apple.com/app/v2raytun/id6476628951", "App Store")] },
  { id: "streisand", name: "Streisand", emoji: "🎵", deeplink: "streisand://import/{url}", enabled: true, sort: 5,
    description: { es: "Para iPhone, iPad y Mac.", en: "For iPhone, iPad and Mac.", ru: "Для iPhone, iPad и Mac." },
    links: [L("ios", "https://apps.apple.com/us/app/streisand/id6450534064", "App Store"), L("macos", "https://apps.apple.com/us/app/streisand/id6450534064", "App Store")] },
  { id: "karing", name: "Karing", emoji: "🧭", deeplink: "karing://install-config?url={url_enc}", enabled: true, sort: 6,
    description: { es: "Multiplataforma, con reglas avanzadas.", en: "Cross-platform, with advanced rules.", ru: "Кроссплатформенный, с продвинутыми правилами." },
    links: [L("ios", "https://apps.apple.com/us/app/karing/id6472431552", "App Store"), L("android", GH("KaringX/karing"), "GitHub"), L("windows", GH("KaringX/karing"), "GitHub"),
      L("macos", GH("KaringX/karing"), "GitHub"), L("linux", GH("KaringX/karing"), "GitHub")] },
  { id: "clash-verge", name: "Clash Verge Rev", emoji: "🐈", deeplink: "clash://install-config?url={url_enc}", enabled: true, sort: 7,
    description: { es: "Para computadoras: Windows, macOS y Linux.", en: "For computers: Windows, macOS and Linux.", ru: "Для компьютеров: Windows, macOS и Linux." },
    links: [L("windows", GH("clash-verge-rev/clash-verge-rev"), "GitHub"), L("macos", GH("clash-verge-rev/clash-verge-rev"), "GitHub"), L("linux", GH("clash-verge-rev/clash-verge-rev"), "GitHub")] },
  { id: "hiddify", name: "Hiddify", emoji: "🦋", deeplink: "hiddify://import/{url}", enabled: false, sort: 8,
    description: { es: "Multiplataforma (sin actualizaciones desde 2024).", en: "Cross-platform (no updates since 2024).", ru: "Кроссплатформенный (без обновлений с 2024 года)." },
    links: [L("ios", "https://apps.apple.com/us/app/hiddify-proxy-vpn/id6596777532", "App Store"), L("android", "https://play.google.com/store/apps/details?id=app.hiddify.com", "Google Play")] },
  { id: "v2box", name: "V2Box", emoji: "📦", deeplink: "", enabled: false, sort: 9,
    description: { es: "Alternativa para iPhone y Android.", en: "Alternative for iPhone and Android.", ru: "Альтернатива для iPhone и Android." },
    links: [L("ios", "https://apps.apple.com/app/v2box-v2ray-client/id6446814690", "App Store"), L("android", "https://play.google.com/store/apps/details?id=dev.hexasoftware.v2box", "Google Play")] },
  { id: "incy", name: "INCY", emoji: "🔷", deeplink: "", enabled: false, sort: 10,
    description: { es: "Multiplataforma.", en: "Cross-platform.", ru: "Кроссплатформенный." },
    links: [L("ios", "https://apps.apple.com/us/app/incy/id6756943388", "App Store"), L("android", "https://play.google.com/store/apps/details?id=llc.itdev.incy", "Google Play"),
      L("windows", GH("INCY-DEV/incy-platforms"), "GitHub"), L("linux", GH("INCY-DEV/incy-platforms"), "GitHub")] },
];

// La primera vez carga las apps por defecto (una sola vez: si el admin las borra, no vuelven).
async function seed(db) {
  const s = db.collection("settings");
  if (await s.findOne({ id: "apps_seeded" })) return 0;
  let n = 0;
  for (const a of DEFAULTS) if (!(await col(db).findOne({ id: a.id }))) { await col(db).insertOne({ ...a, guide: GUIDES[a.id] || {}, video_url: "", icon: null, createdAt: new Date(), updatedAt: new Date() }); n++; }
  await s.insertOne({ id: "apps_seeded", at: new Date() });
  await s.insertOne({ id: "apps_guides_seeded", at: new Date() });
  return n;
}
// Una sola vez: las apps de fábrica que ya estaban cargadas sin tutorial reciben el suyo (las editadas a mano no se tocan).
async function seedGuides(db) {
  const s = db.collection("settings");
  if (await s.findOne({ id: "apps_guides_seeded" })) return 0;
  let n = 0;
  for (const a of await col(db).find({}).toArray()) {
    const g = a.guide && Object.keys(a.guide).length ? null : GUIDES[a.id];
    if (g) { await col(db).updateOne({ id: a.id }, { $set: { guide: g, updatedAt: new Date() } }); n++; }
  }
  await s.insertOne({ id: "apps_guides_seeded", at: new Date() });
  return n;
}

const str = (v, max, name) => { const s = String(v == null ? "" : v).trim(); if (s.length > max) throw err(`${name}: máximo ${max} caracteres`); return s; };
function clean(b, { partial = false } = {}) {
  const out = {};
  if (!partial || b.name !== undefined) { out.name = str(b.name, 40, "Nombre"); if (!out.name) throw err("Ponle un nombre a la app"); }
  if (!partial || b.emoji !== undefined) out.emoji = str(b.emoji, 8, "Emoji");
  if (!partial || b.description !== undefined) {
    out.description = {};
    for (const [l, v] of Object.entries(b.description || {})) { if (!LOCALES.includes(l)) throw err(`Idioma desconocido "${l}"`); const s = str(v, 300, `Descripción (${l})`); if (s) out.description[l] = s; }
  }
  if (!partial || b.guide !== undefined) {
    out.guide = {};
    for (const [l, v] of Object.entries(b.guide || {})) {
      if (!LOCALES.includes(l)) throw err(`Idioma desconocido "${l}"`);
      const s = String(v == null ? "" : v).replace(/\r\n?/g, "\n").split("\n").map((x) => x.trim()).filter(Boolean).join("\n");
      if (s.length > 3000) throw err(`Tutorial (${l}): máximo 3000 caracteres`);
      if (s.split("\n").length > 15) throw err(`Tutorial (${l}): máximo 15 pasos`);
      if (s) out.guide[l] = s;
    }
  }
  if (!partial || b.video_url !== undefined) {
    out.video_url = str(b.video_url, 300, "Video");
    if (out.video_url && !HTTPS.test(out.video_url)) throw err("Video: debe ser un enlace https://");
  }
  if (!partial || b.links !== undefined) {
    if (!Array.isArray(b.links) || b.links.length > 30) throw err("Enlaces: lista de hasta 30");
    out.links = b.links.map((x, i) => {
      if (!PLATFORMS.includes(x && x.platform)) throw err(`Enlace ${i + 1}: plataforma ${PLATFORMS.join(" | ")}`);
      const url = str(x.url, 500, `Enlace ${i + 1}`);
      if (!HTTPS.test(url)) throw err(`Enlace ${i + 1}: debe empezar por https://`);
      return { platform: x.platform, url, label: str(x.label, 40, `Etiqueta ${i + 1}`), recommended: x.recommended === true };
    });
  }
  if (!partial || b.deeplink !== undefined) {
    out.deeplink = str(b.deeplink, 300, "Enlace para importar");
    if (out.deeplink && (!DEEPLINK.test(out.deeplink) || !/\{url(_enc)?\}/.test(out.deeplink) || /^(javascript|data|file|vbscript):/i.test(out.deeplink))) throw err("Enlace para importar: ej. happ://add/{url} o app://install-config?url={url_enc}");
  }
  if (!partial || b.enabled !== undefined) out.enabled = b.enabled !== false;
  if (!partial || b.hidden !== undefined) out.hidden = b.hidden === true;
  if (!partial || b.sort !== undefined) { const n = Number(b.sort ?? 0); if (!Number.isInteger(n) || Math.abs(n) > 999) throw err("Orden: número entero"); out.sort = n; }
  return out;
}

const present = ({ _id, icon, ...a }, base = "/api/apps-admin") => ({ ...a, icon_url: icon ? `${base}/${a.id}/icon?v=${icon.v}` : null });
async function list(db) { return (await col(db).find({}).toArray()).sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.name.localeCompare(b.name)).map((a) => present(a)); }
async function create(db, b) {
  const id = String(b.id || b.name || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!ID_RE.test(id)) throw err("Identificador inválido (letras, números y guiones)");
  if (await col(db).findOne({ id })) throw err("Ya existe una app con ese nombre");
  const doc = { id, ...clean(b), icon: null, createdAt: new Date(), updatedAt: new Date() };
  await col(db).insertOne(doc);
  return present(doc);
}
async function update(db, id, b) {
  const cur = await col(db).findOne({ id });
  if (!cur) throw err("No existe esa app", "NOT_FOUND");
  const set = { ...clean(b, { partial: true }), updatedAt: new Date() };
  await col(db).updateOne({ id }, { $set: set });
  return present({ ...cur, ...set });
}
async function remove(db, id) {
  if (!(await col(db).findOne({ id }))) throw err("No existe esa app", "NOT_FOUND");
  await col(db).deleteOne({ id });
  await db.collection("app_icons").deleteMany({ app_id: id });
}
async function putIcon(db, id, buf) {
  const cur = await col(db).findOne({ id });
  if (!cur) throw err("No existe esa app", "NOT_FOUND");
  if (!Buffer.isBuffer(buf) || !buf.length) throw err("Archivo vacío");
  if (buf.length > ICON.max) throw err(`Demasiado grande (máx. ${ICON.max / 1024} KB)`);
  const ext = sniff(buf);
  if (!ICON.types.includes(ext)) throw err("Formato no admitido: usa PNG, JPG o WEBP");
  const v = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  await db.collection("app_icons").deleteMany({ app_id: id });
  await db.collection("app_icons").insertOne({ app_id: id, mime: MIME[ext], v, data: buf, createdAt: new Date() });
  await col(db).updateOne({ id }, { $set: { icon: { v, mime: MIME[ext] }, updatedAt: new Date() } });
  return present({ ...cur, icon: { v } });
}
async function delIcon(db, id) {
  await db.collection("app_icons").deleteMany({ app_id: id });
  await col(db).updateOne({ id }, { $set: { icon: null, updatedAt: new Date() } });
}
async function getIcon(db, id) {
  const a = await db.collection("app_icons").findOne({ app_id: String(id) });
  if (!a) return null;
  const data = Buffer.isBuffer(a.data) ? a.data : a.data && a.data.buffer ? Buffer.from(a.data.buffer) : Buffer.from(a.data || []);
  return { ...a, data };
}

// Para la página pública: solo las activas y no ocultas (una oculta, solo si se pide por su id), la descripción en el
// idioma pedido y los íconos en la ruta del portal.
async function publicList(db, lang, { only } = {}) {
  return (await col(db).find({ enabled: true }).toArray())
    .filter((a) => (only ? a.id === only : !a.hidden))
    .sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.name.localeCompare(b.name))
    .filter((a) => (a.links || []).length)
    .map((a) => ({ id: a.id, name: a.name, emoji: a.emoji || "", description: (a.description || {})[lang] || (a.description || {}).en || (a.description || {}).es || "",
      guide: String((a.guide || {})[lang] || (a.guide || {}).en || (a.guide || {}).es || "").split("\n").filter(Boolean), video_url: a.video_url || "",
      links: a.links, deeplink: a.deeplink || "", icon_url: a.icon ? `/api/portal/apps/${a.id}/icon?v=${a.icon.v}` : null }));
}

module.exports = { seed, seedGuides, list, create, update, remove, putIcon, delIcon, getIcon, publicList, PLATFORMS, DEFAULTS, ICON };
