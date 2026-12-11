// Ajustes generales que se editan desde el panel (colección "settings", documento id "general").
// Hoy: cómo se presenta la suscripción en las apps de los clientes (nombre, enlaces de los botones y mensaje).
// Un campo vacío usa el valor del entorno (.env), así que el panel nunca deja la suscripción sin datos.
const { LOCALES, t } = require("../i18n");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });

const ID = "general";
const TTL_MS = 30 * 1000; // el agregador lee los ajustes en cada petición: caché corta, se invalida al guardar
const MAX_TITLE = 60;
const MAX_ANNOUNCE = 200; // límite de Happ para el anuncio
const CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_BUT_NL = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const HTTP_URL = /^https?:\/\/[^\s<>"']+$/;

const TITLE_MODES = ["name", "brand"]; // name: «Marca · Nombre del cliente» (por defecto) · brand: solo la marca
const EMPTY = { sub_title: "", sub_title_mode: "name", support_url: "", profile_web_url: "", announce: {}, happ_theme_mode: "none", happ_theme: null, happ_list: "user", apps: {} };
// Enlaces de descarga de la app que van en el mensaje de acceso al cliente (Happ). Las tiendas cambian a menudo
// (en Rusia Apple retira y vuelve a publicar Happ con otro nombre), por eso se editan desde Ajustes; vacío = el de abajo.
// Fuente: sitio oficial de Happ (happ.su / happ.info), diciembre de 2026.
const APP_KEYS = ["ios", "ios_global", "android", "android_apk", "windows", "macos"];
const DEFAULT_APPS = {
  ios: "https://apps.apple.com/ru/app/happ-lite/id6799917773",
  ios_global: "https://apps.apple.com/us/app/happ-proxy-utility/id6504287215",
  android: "https://play.google.com/store/apps/details?id=com.happproxy",
  android_apk: "https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk",
  windows: "https://github.com/Happ-proxy/happ-desktop/releases/latest/download/setup-Happ.x64.exe",
  macos: "https://github.com/Happ-proxy/happ-desktop/releases/latest/download/Happ.macOS.universal.dmg",
};
const THEME_MODES = ["none", "custom", "reset"]; // none = no enviar; custom = tema exportado de Happ; reset = colores por defecto
const MAX_THEME = 8000;
// Lista de servidores en Happ: user = el cliente decide; expanded = se despliega en cada actualización (puede plegarla);
// locked = siempre desplegada, sin opción de plegar.
const LIST_MODES = ["user", "expanded", "locked"];
const cache = new WeakMap(); // db -> { at, value }

function cleanTitle(v) {
  const s = String(v ?? "").trim();
  if (CONTROL.test(s)) throw err("El nombre no puede tener saltos de línea ni caracteres de control");
  if ([...s].length > MAX_TITLE) throw err(`El nombre admite como máximo ${MAX_TITLE} caracteres`);
  return s;
}
function cleanUrl(v, label) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (s.length > 300 || !HTTP_URL.test(s)) throw err(`${label}: debe ser un enlace que empiece por https:// (por ejemplo https://t.me/tu_usuario)`);
  return s;
}

// Mensaje por idioma ({ es: "...", ru: "..." }). Admite saltos de línea; un idioma vacío usa el texto por defecto.
function cleanAnnounce(v) {
  if (v === null || v === "") return {};
  if (typeof v !== "object" || Array.isArray(v)) throw err("El mensaje debe ser un texto por idioma");
  const out = {};
  for (const [lang, raw] of Object.entries(v)) {
    if (!LOCALES.includes(lang)) throw err(`Idioma desconocido "${lang}" (válidos: ${LOCALES.join(", ")})`);
    const s = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
    if (!s) continue;
    if (CONTROL_BUT_NL.test(s)) throw err("El mensaje no puede tener caracteres de control");
    if ([...s].length > MAX_ANNOUNCE) throw err(`El mensaje (${lang}) admite como máximo ${MAX_ANNOUNCE} caracteres`);
    out[lang] = s;
  }
  return out;
}

// Enlaces de descarga por plataforma ({ ios: "https://...", ... }). Vacío = enlace por defecto; "-" = no mostrar esa línea.
function cleanApps(v) {
  if (v === null || v === "") return {};
  if (typeof v !== "object" || Array.isArray(v)) throw err("Los enlaces de descarga deben ser un objeto por plataforma");
  const out = {};
  for (const [k, raw] of Object.entries(v)) {
    if (!APP_KEYS.includes(k)) throw err(`Plataforma desconocida "${k}" (válidas: ${APP_KEYS.join(", ")})`);
    const x = String(raw ?? "").trim();
    if (!x) continue;
    out[k] = x === "-" ? "-" : cleanUrl(x, `Descarga (${k})`);
  }
  return out;
}

// Nombre corto para frases ("Gracias por elegir SVION"): de "SVION | СВИОН" toma la parte rusa en ruso y la primera en el resto.
function brandFor(title, lang) {
  const parts = String(title || "").split("|").map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return "";
  return lang === "ru" && parts[1] ? parts[1] : parts[0];
}

// Tema de colores de Happ (iOS): el JSON que exporta el editor de temas de Happ. Su formato lo define Happ,
// así que solo se exige un objeto plano con colores, números y listas de colores (sin código ni objetos anidados).
function cleanTheme(v) {
  if (v === null || v === "") return null;
  let o = v;
  if (typeof v === "string") { try { o = JSON.parse(v); } catch { throw err("El tema no es un JSON válido: pégalo tal como lo exporta Happ"); } }
  if (!o || typeof o !== "object" || Array.isArray(o)) throw err("El tema debe ser un objeto JSON { ... }");
  const keys = Object.keys(o);
  if (!keys.length || keys.length > 80) throw err("El tema está vacío o tiene demasiados campos");
  const okStr = (s) => typeof s === "string" && s.length <= 64 && !CONTROL.test(s);
  for (const k of keys) {
    const x = o[k];
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(k)) throw err(`Campo de tema no válido: "${k}"`);
    const ok = okStr(x) || (typeof x === "number" && Number.isFinite(x)) || typeof x === "boolean"
      || (Array.isArray(x) && x.length <= 16 && x.every((y) => okStr(y) || (typeof y === "number" && Number.isFinite(y))));
    if (!ok) throw err(`Valor no válido en el tema: "${k}"`);
  }
  if (JSON.stringify(o).length > MAX_THEME) throw err("El tema es demasiado grande");
  return o;
}

function present(doc) {
  if (!doc) return { ...EMPTY, updatedAt: null, updatedBy: null };
  return { sub_title: doc.sub_title || "", sub_title_mode: TITLE_MODES.includes(doc.sub_title_mode) ? doc.sub_title_mode : "name", support_url: doc.support_url || "", profile_web_url: doc.profile_web_url || "", announce: { ...(doc.announce || {}) }, happ_theme_mode: THEME_MODES.includes(doc.happ_theme_mode) ? doc.happ_theme_mode : "none", happ_theme: doc.happ_theme || null, happ_list: LIST_MODES.includes(doc.happ_list) ? doc.happ_list : "user", apps: { ...(doc.apps || {}) }, updatedAt: doc.updatedAt || null, updatedBy: doc.updatedBy || null };
}

async function getGeneral(db, { fresh = false } = {}) {
  const c = cache.get(db);
  if (!fresh && c && Date.now() - c.at < TTL_MS) return c.value;
  const value = present(await db.collection("settings").findOne({ id: ID }));
  cache.set(db, { at: Date.now(), value });
  return value;
}

// Solo cambia los campos que vienen en `patch`. Cadena vacía = volver al valor del entorno.
async function updateGeneral(db, patch = {}, by = null) {
  const set = {};
  if (patch.sub_title !== undefined) set.sub_title = cleanTitle(patch.sub_title);
  if (patch.sub_title_mode !== undefined) { if (!TITLE_MODES.includes(patch.sub_title_mode)) throw err(`Modo del título no válido (válidos: ${TITLE_MODES.join(", ")})`); set.sub_title_mode = patch.sub_title_mode; }
  if (patch.support_url !== undefined) set.support_url = cleanUrl(patch.support_url, "Enlace de soporte");
  if (patch.profile_web_url !== undefined) set.profile_web_url = cleanUrl(patch.profile_web_url, "Enlace del botón ⓘ");
  if (patch.announce !== undefined) set.announce = cleanAnnounce(patch.announce);
  if (patch.happ_theme !== undefined) set.happ_theme = cleanTheme(patch.happ_theme);
  if (patch.apps !== undefined) set.apps = cleanApps(patch.apps);
  if (patch.happ_list !== undefined) {
    if (!LIST_MODES.includes(patch.happ_list)) throw err(`Modo de lista no válido (válidos: ${LIST_MODES.join(", ")})`);
    set.happ_list = patch.happ_list;
  }
  if (patch.happ_theme_mode !== undefined) {
    if (!THEME_MODES.includes(patch.happ_theme_mode)) throw err(`Modo de tema no válido (válidos: ${THEME_MODES.join(", ")})`);
    set.happ_theme_mode = patch.happ_theme_mode;
  }
  if (!Object.keys(set).length) throw err("Nada que guardar");
  Object.assign(set, { updatedAt: new Date(), updatedBy: by });
  const col = db.collection("settings");
  const cur = present(await col.findOne({ id: ID }));
  if ((set.happ_theme_mode || cur.happ_theme_mode) === "custom" && !(set.happ_theme !== undefined ? set.happ_theme : cur.happ_theme)) throw err("Pega el tema exportado de Happ para usar colores propios");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: set });
  else await col.insertOne({ id: ID, ...EMPTY, ...set, createdAt: new Date() });
  cache.delete(db);
  return getGeneral(db, { fresh: true });
}

// Valores que se usan cuando un campo está vacío (los muestra el panel como referencia).
// El mensaje por defecto lleva el nombre de la suscripción: el guardado en Ajustes o, si no hay, el del entorno.
function defaults(cfg, s = null) {
  const sub_title = cfg.subTitle || `${cfg.brandName} | ${cfg.brandNameRu}`;
  const title = (s && s.sub_title) || sub_title;
  return {
    sub_title,
    support_url: cfg.supportUrl || "",
    profile_web_url: cfg.profileWebUrl || "",
    announce: Object.fromEntries(LOCALES.map((l) => [l, t(l, "sub.announce", { brand: brandFor(title, l) })])),
    apps: { ...DEFAULT_APPS },
  };
}

// Enlaces de descarga efectivos: lo guardado manda, vacío = por defecto, "-" = se omite.
function appsOf(s) {
  const saved = (s && s.apps) || {};
  return Object.fromEntries(APP_KEYS.map((k) => [k, saved[k] === "-" ? "" : saved[k] || DEFAULT_APPS[k]]));
}

// Valor de la cabecera color-profile de Happ, o "" si no se envía.
function themeHeader(s) {
  if (s.happ_theme_mode === "reset") return "resetcolors";
  if (s.happ_theme_mode === "custom" && s.happ_theme) return JSON.stringify(s.happ_theme);
  return "";
}

// Cabeceras de Happ para la lista de servidores (requieren Provider ID).
function listHeaders(mode) {
  if (mode === "expanded") return { "subscriptions-expand-now": "true" };
  if (mode === "locked") return { "subscriptions-expand-now": "true", "subscriptions-collapse": "false" };
  return {};
}

// Configuración que usa el agregador: lo guardado en el panel manda; lo vacío cae al entorno.
function effective(cfg, s) {
  if (!s) return { ...cfg, apps: appsOf(null) };
  const d = defaults(cfg);
  return { ...cfg, subTitle: s.sub_title || d.sub_title, subTitleMode: s.sub_title_mode || "name", supportUrl: s.support_url || d.support_url, profileWebUrl: s.profile_web_url || d.profile_web_url, announceByLang: { ...(s.announce || {}) }, happTheme: themeHeader(s), happList: listHeaders(s.happ_list), apps: appsOf(s) };
}

module.exports = { TITLE_MODES, getGeneral, updateGeneral, defaults, effective, brandFor, appsOf, APP_KEYS, DEFAULT_APPS, MAX_TITLE, MAX_ANNOUNCE, THEME_MODES, LIST_MODES };
