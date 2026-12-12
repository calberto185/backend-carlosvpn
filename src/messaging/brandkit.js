// Diseño y firma de los mensajes (panel → Mensajes → Diseño y firma): lo que llevan TODOS los correos y los avisos
// de Telegram/WhatsApp: logo y color de la Marca, despedida («Equipo Carlos VPN»), enlaces (soporte, bot, mi cuenta…)
// y pie legal. Los colores y el logo se toman de Marca y del tema de la Tienda; aquí solo lo propio de los mensajes.
const { normalize } = require("../i18n");

const ID = "msg_brand";
const LANGS = ["es", "en", "ru", "zh", "ar", "hi", "bn"];
const HEX = /^#[0-9a-f]{6}$/i;
const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const SIGN = { es: "Equipo {brand}", en: "The {brand} team", ru: "Команда {brand}", zh: "{brand} 团队", ar: "فريق {brand}", hi: "{brand} टीम", bn: "{brand} টিম" };
const FOOT = { es: "Recibes este mensaje porque tienes una cuenta en {brand}.", en: "You're receiving this because you have an account with {brand}.", ru: "Вы получили это письмо, потому что у вас есть аккаунт в {brand}.",
  zh: "您收到此邮件是因为您在 {brand} 拥有账户。", ar: "تصلك هذه الرسالة لأن لديك حسابًا في {brand}.", hi: "आपको यह संदेश इसलिए मिला क्योंकि {brand} पर आपका खाता है।", bn: "{brand}-এ আপনার অ্যাকাউন্ট থাকায় এই বার্তা পেয়েছেন।" };
const LINK_LABELS = { support: { es: "Soporte", en: "Support", ru: "Поддержка", zh: "客服", ar: "الدعم", hi: "सहायता", bn: "সাপোর্ট" },
  account: { es: "Mi cuenta", en: "My account", ru: "Мой аккаунт", zh: "我的账户", ar: "حسابي", hi: "मेरा खाता", bn: "আমার অ্যাকাউন্ট" } };

const DEFAULTS = () => ({ sign_off: {}, footer: {}, links: null, color: "", show_logo: true, chat_signature: true, chat_image: true });

async function get(db) {
  const s = (await db.collection("settings").findOne({ id: ID })) || {};
  const d = DEFAULTS();
  return { sign_off: { ...(s.sign_off || {}) }, footer: { ...(s.footer || {}) }, links: Array.isArray(s.links) ? s.links : d.links, color: s.color || "", show_logo: s.show_logo ?? d.show_logo,
    chat_signature: s.chat_signature ?? d.chat_signature, chat_image: s.chat_image ?? d.chat_image };
}
const perLang = (o, max, name) => {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (!LANGS.includes(k)) continue;
    const t = String(v ?? "").trim();
    if (t.length > max) throw err(`${name} (${k}): máx. ${max} caracteres`);
    if (t) out[k] = t;
  }
  return out;
};
// Valida lo que llega del panel y devuelve el diseño resultante (sin guardar).
function merge(cur, b = {}) {
  const next = { ...cur };
  if (b.sign_off !== undefined) next.sign_off = perLang(b.sign_off, 120, "Despedida");
  if (b.footer !== undefined) next.footer = perLang(b.footer, 400, "Pie");
  if (b.links !== undefined) {
    if (b.links === null) next.links = null; // vuelve a los enlaces automáticos
    else {
      if (!Array.isArray(b.links) || b.links.length > 6) throw err("Enlaces: máximo 6");
      next.links = b.links.map((l, i) => {
        const label = String((l && l.label) || "").trim(), url = String((l && l.url) || "").trim();
        if (!label || label.length > 40) throw err(`Enlace ${i + 1}: nombre de 1 a 40 caracteres`);
        if (!/^(https?:\/\/|mailto:|tg:\/\/)/i.test(url) || url.length > 300) throw err(`Enlace ${i + 1}: dirección no válida (https://…)`);
        return { label, url };
      });
    }
  }
  if (b.color !== undefined) { const c = String(b.color || "").trim(); if (c && !HEX.test(c)) throw err("Color: usa #RRGGBB"); next.color = c.toLowerCase(); }
  for (const k of ["show_logo", "chat_signature", "chat_image"]) if (b[k] !== undefined) next[k] = !!b[k];
  return next;
}
async function save(db, b = {}) {
  const next = merge(await get(db), b);
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: { ...next, updatedAt: new Date() } }); else await col.insertOne({ id: ID, ...next, updatedAt: new Date() });
  return next;
}

// Todo lo que necesita la plantilla para un idioma: marca, logo, colores, firma, enlaces y pie (ya rellenados).
async function context(db, cfg, lang) {
  const l = normalize(lang) || normalize(cfg.defaultLocale) || "es";
  const s = await get(db);
  const brandSvc = require("../admin/brand");
  const brand = brandSvc.nameFor(cfg, l);
  let theme = {};
  try { theme = (await require("../admin/shopSettings").get(db)).theme || {}; } catch { /* sin tienda: colores por defecto */ }
  const logo = s.show_logo ? await brandSvc.getAsset(db, "logo").catch(() => null) : null;
  const pick = (m, def) => String(m[l] || m.es || def[l] || def.en).split("{brand}").join(brand);
  const base = (u) => String(u || "").replace(/\/+$/, "");
  const links = s.links || [
    cfg.supportUrl && { label: LINK_LABELS.support[l] || LINK_LABELS.support.en, url: cfg.supportUrl },
    cfg.botUrl && { label: "Telegram", url: base(cfg.botUrl) },
    cfg.portalUrl && { label: LINK_LABELS.account[l] || LINK_LABELS.account.en, url: base(cfg.portalUrl) },
  ].filter(Boolean);
  return {
    lang: l, brand, rtl: l === "ar",
    color: s.color || theme.hero_from || theme.primary || "#2a2060",
    accent: theme.primary || "#5a4bb0",
    logo: logo && logo.data && logo.data.length ? { data: logo.data, mime: logo.mime || "image/png" } : null,
    sign_off: pick(s.sign_off, SIGN), footer: pick(s.footer, FOOT), links,
    chat_signature: s.chat_signature, chat_image: s.chat_image,
    publicBase: base(cfg.publicBaseUrl || cfg.portalUrl),
  };
}

module.exports = { get, save, merge, context, ID, LANGS };
