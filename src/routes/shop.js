// Tienda pública (vpnshop.carlosvm.me): catálogo de planes por país, sin sesión y sin datos de nadie.
// La compra se hace en el área de clientes (mivpn), con su cuenta: aquí solo se muestra y se elige.
// Todo lo que se ve (tema, logo, textos, idiomas, metadatos, planes) se ajusta en el panel → Tienda.
const express = require("express");
const catalog = require("../payments/catalog");
const settings = require("../admin/settings");
const shopSettings = require("../admin/shopSettings");
const plansSvc = require("../admin/plans");
const { createRateLimiter } = require("../lib/rateLimit");
const { normalize } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Área de clientes del mismo dominio que la tienda: vpnshop.carlosvm.xyz → mivpn.carlosvm.xyz (respaldo incluido).
// El Host es de fiar: Caddy solo deja pasar los dominios configurados.
function portalFor(cfg, host) {
  const base = new URL(cfg.portalUrl);
  const h = String(host || "").split(",")[0].trim().toLowerCase().replace(/:\d+$/, "");
  const parts = h.split(".");
  if (parts.length < 3 || !/^[a-z0-9.-]+$/.test(h)) return cfg.portalUrl;
  return `${base.protocol}//${base.hostname.split(".")[0]}.${parts.slice(1).join(".")}`;
}
const hostOf = (req) => String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim();

// Planes como se ven en la tienda: sin los ocultos, con su etiqueta y en el orden elegido en el panel.
function shape(out, s, lang) {
  const conf = s.plans || {};
  out.plans = out.plans.filter((p) => !(conf[p.id] && conf[p.id].hidden))
    .map((p) => ({ ...p, badge: (conf[p.id] && conf[p.id].badge && conf[p.id].badge[lang]) || "" }))
    .sort((a, b) => ((conf[a.id] && conf[a.id].order) ?? a.sort ?? 0) - ((conf[b.id] && conf[b.id].order) ?? b.sort ?? 0) || a.duration_days - b.duration_days);
  return out;
}

function shopRouter({ db, cfg, fetchImpl = fetch }) {
  const r = express.Router();
  const allow = createRateLimiter({ perMinute: 240 });
  r.use("/api/shop", (req, res, next) => {
    if (!allow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    if (req.method !== "GET" && req.method !== "HEAD") return res.status(405).json({ error: "method_not_allowed" });
    res.set("Cache-Control", "public, max-age=60");
    next();
  });

  // Todo lo que la tienda necesita para pintarse en un idioma: marca, tema, fuente, logo, textos, idiomas y enlaces.
  async function config(req) {
    const s = await shopSettings.get(db);
    const eff = settings.effective(cfg, await settings.getGeneral(db));
    const lang = shopSettings.langFor(s, normalize(req.query.lang), req.get("accept-language"));
    const geo = String(req.get("cf-ipcountry") || "").toUpperCase(); // con Cloudflare: país de la visita como sugerencia
    return {
      lang, languages: s.languages,
      brand: s.brand || settings.brandFor(eff.subTitle || cfg.brandName, lang) || cfg.brandName,
      theme: s.theme, font: s.font, font_stack: shopSettings.FONTS[s.font] || shopSettings.FONTS.system, font_url: s.font === "custom" ? shopSettings.assetUrl(s, "font") : null,
      logo_url: shopSettings.assetUrl(s, "logo"), favicon_url: shopSettings.assetUrl(s, "favicon"),
      sections: s.sections, strings: shopSettings.stringsFor(s, lang),
      meta: { title: s.meta.title[lang] || "", description: s.meta.description[lang] || "" },
      support_url: eff.supportUrl || "", bot_url: s.contact.telegram ? cfg.botUrl || "" : "", wa_url: s.contact.whatsapp ? await require("../admin/whatsappSettings").waLink(db, lang) : null,
      contact_email: s.contact.email || "", portal_url: portalFor(cfg, hostOf(req)),
      country_hint: /^[A-Z]{2}$/.test(geo) && geo !== "XX" ? geo : null,
    };
  }
  r.get("/api/shop/config", wrap(async (req, res) => { res.set("Cache-Control", "private, max-age=30"); res.json(await config(req)); }));
  // Compatibilidad (versión anterior de la tienda).
  r.get("/api/shop/info", wrap(async (req, res) => {
    const c = await config(req);
    res.set("Cache-Control", "private, max-age=60");
    res.json({ brand: c.brand, support_url: c.support_url, bot_url: c.bot_url, portal_url: c.portal_url, country_hint: c.country_hint });
  }));
  r.get("/api/shop/countries", wrap(async (_req, res) => {
    res.json({ countries: (await catalog.sellableCountries(db, cfg)).map(({ code, name, native, currency }) => ({ code, name, native, currency })) });
  }));
  r.get("/api/shop/catalog", wrap(async (req, res) => {
    const s = await shopSettings.get(db);
    const lang = shopSettings.langFor(s, normalize(req.query.lang), req.get("accept-language"));
    const out = await catalog.catalogFor(db, cfg, req.query.country, lang, { details: false });
    if (!out) return res.status(404).json({ error: "country_unavailable" });
    res.json(shape(out, s, lang));
  }));
  // Logo, favicon, imagen para compartir y fuente propia (la URL lleva ?v=<versión>: se cachea mucho tiempo).
  r.get("/api/shop/assets/:kind", wrap(async (req, res) => {
    const a = await shopSettings.getAsset(db, req.params.kind);
    if (!a) return res.status(404).json({ error: "not_found" });
    res.set({ "Content-Type": a.mime, "Content-Length": String(a.data.length), "X-Content-Type-Options": "nosniff", "Cache-Control": req.query.v === a.v ? "public, max-age=31536000, immutable" : "public, max-age=300", "Content-Security-Policy": "default-src 'none'; sandbox" });
    res.end(a.data);
  }));

  // Página de la tienda con su título, descripción, idioma e imagen para compartir ya puestos (Google, Telegram,
  // WhatsApp… leen esto sin ejecutar la app). Caddy manda aquí toda página que no sea un archivo ni /api.
  let shell = { html: "", at: 0 };
  async function indexHtml() {
    if (shell.html && Date.now() - shell.at < 5000) return shell.html;
    try {
      const r2 = await fetchImpl(cfg.shopIndexUrl, { signal: AbortSignal.timeout(4000) });
      if (r2.ok) shell = { html: await r2.text(), at: Date.now() };
    } catch (e) { if (!shell.html) throw e; } // si falla, se sirve la última buena
    return shell.html;
  }
  r.get("/api/shop/html", wrap(async (req, res) => {
    let html;
    try { html = await indexHtml(); } catch { return res.status(503).type("text/plain").send("Tienda no disponible, inténtalo en unos segundos."); }
    const s = await shopSettings.get(db);
    const c = await config(req);
    const host = hostOf(req);
    const path = String(req.query.p || "/").slice(0, 200);
    const t = c.strings;
    let title = c.meta.title || `${t["meta.title"]} · ${c.brand}`;
    let desc = c.meta.description || t["hero.subtitle"];
    const m = /^\/plan\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(path);
    if (m) { const p = await plansSvc.getPlan(db, m[1]); if (p && p.active && p.visible) { title = `${p.names[c.lang] || p.names.en || p.names.es || p.id} · ${c.brand}`; desc = (p.descriptions || {})[c.lang] || desc; } }
    const url = `https://${host}${path}`;
    const og = shopSettings.assetUrl(s, "og") || shopSettings.assetUrl(s, "logo");
    const head = [
      `<title>${esc(title)}</title>`, `<meta name="description" content="${esc(desc)}">`,
      s.meta.keywords[c.lang] ? `<meta name="keywords" content="${esc(s.meta.keywords[c.lang])}">` : "",
      `<meta name="robots" content="${s.meta.index ? "index, follow" : "noindex, nofollow"}">`,
      `<meta name="theme-color" content="${esc(s.theme.hero_from)}">`, `<link rel="canonical" href="${esc(url)}">`,
      c.favicon_url ? `<link rel="icon" href="${esc(c.favicon_url)}">` : "",
      `<meta property="og:type" content="website">`, `<meta property="og:site_name" content="${esc(c.brand)}">`, `<meta property="og:title" content="${esc(title)}">`,
      `<meta property="og:description" content="${esc(desc)}">`, `<meta property="og:url" content="${esc(url)}">`, `<meta property="og:locale" content="${esc(c.lang)}">`,
      og ? `<meta property="og:image" content="${esc(`https://${host}${og}`)}">` : "", `<meta name="twitter:card" content="${og ? "summary_large_image" : "summary"}">`,
      ...c.languages.enabled.map((l) => `<link rel="alternate" hreflang="${l}" href="${esc(`https://${host}${path}?lang=${l}`)}">`),
    ].filter(Boolean).join("\n  ");
    html = html.replace(/<title>[\s\S]*?<\/title>/i, "").replace(/<meta name="(description|theme-color|robots)"[^>]*>/gi, "")
      .replace(/<html lang="[^"]*"/i, `<html lang="${c.lang}" dir="${c.lang === "ar" ? "rtl" : "ltr"}"`).replace(/<\/head>/i, `  ${head}\n</head>`);
    res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", Vary: "Accept-Language" });
    res.send(html);
  }));
  return r;
}

module.exports = { shopRouter, portalFor, shape };
