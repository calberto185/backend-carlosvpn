// Tienda pública (vpnshop.carlosvm.me): catálogo de planes por país, sin sesión y sin datos de nadie.
// La compra se hace en el área de clientes (mivpn), con su cuenta: aquí solo se muestra y se elige.
const express = require("express");
const catalog = require("../payments/catalog");
const settings = require("../admin/settings");
const { createRateLimiter } = require("../lib/rateLimit");
const { normalize } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// Área de clientes del mismo dominio que la tienda: vpnshop.carlosvm.xyz → mivpn.carlosvm.xyz (respaldo incluido).
// El Host es de fiar: Caddy solo deja pasar los dominios configurados.
function portalFor(cfg, host) {
  const base = new URL(cfg.portalUrl);
  const h = String(host || "").split(",")[0].trim().toLowerCase().replace(/:\d+$/, "");
  const parts = h.split(".");
  if (parts.length < 3 || !/^[a-z0-9.-]+$/.test(h)) return cfg.portalUrl;
  return `${base.protocol}//${base.hostname.split(".")[0]}.${parts.slice(1).join(".")}`;
}

function shopRouter({ db, cfg }) {
  const r = express.Router();
  const allow = createRateLimiter({ perMinute: 120 });
  r.use("/api/shop", (req, res, next) => {
    if (!allow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    if (req.method !== "GET") return res.status(405).json({ error: "method_not_allowed" });
    res.set("Cache-Control", "public, max-age=60");
    next();
  });
  const lang = (req) => normalize(req.query.lang) || cfg.defaultLocale;

  r.get("/api/shop/info", wrap(async (req, res) => {
    const eff = settings.effective(cfg, await settings.getGeneral(db));
    // Si Cloudflare u otro proxy indica el país de la visita, se usa como sugerencia; si no, el navegador lo deduce.
    const geo = String(req.get("cf-ipcountry") || "").toUpperCase();
    res.set("Cache-Control", "private, max-age=60");
    res.json({
      brand: settings.brandFor(eff.subTitle || cfg.brandName, lang(req)) || cfg.brandName, support_url: eff.supportUrl || "", bot_url: cfg.botUrl || "",
      portal_url: portalFor(cfg, req.get("x-forwarded-host") || req.get("host")), country_hint: /^[A-Z]{2}$/.test(geo) && geo !== "XX" ? geo : null, apps: eff.apps || {},
    });
  }));
  r.get("/api/shop/countries", wrap(async (_req, res) => {
    res.json({ countries: (await catalog.sellableCountries(db, cfg)).map(({ code, name, native, currency }) => ({ code, name, native, currency })) });
  }));
  r.get("/api/shop/catalog", wrap(async (req, res) => {
    const out = await catalog.catalogFor(db, cfg, req.query.country, lang(req), { details: false });
    if (!out) return res.status(404).json({ error: "country_unavailable" });
    res.json(out);
  }));
  return r;
}

module.exports = { shopRouter, portalFor };
