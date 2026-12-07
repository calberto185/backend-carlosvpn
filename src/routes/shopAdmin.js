// Panel → Tienda: ajustes de la tienda pública (vpnshop). Permiso "settings/shop".
const express = require("express");
const shopSettings = require("../admin/shopSettings");
const brandSvc = require("../admin/brand");
const plansSvc = require("../admin/plans");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { LOCALES } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function shopAdminRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const fail = (res, e) => {
    if (e.code === "NOT_FOUND") return res.status(404).json({ error: e.message });
    if (e.code === "VALIDATION") return res.status(400).json({ error: e.message });
    throw e;
  };
  // Lo que edita la página Tienda, con los textos de fábrica (para mostrarlos de guía) y los planes.
  // La marca (panel → Marca) solo para las vistas previas de esta página.
  const brandInfo = async () => {
    const b = await brandSvc.get(db);
    return { name: cfg.brandName, name_ru: cfg.brandNameRu, slogan: b.slogan, description: b.description, meta: b.meta, logo_url: brandSvc.assetUrl(b, "logo"), og_url: brandSvc.assetUrl(b, "og") };
  };
  const view = async () => {
    const s = await shopSettings.get(db, { fresh: true });
    const plans = (await plansSvc.listPlans(db)).map((p) => ({ id: p.id, names: p.names, active: !!p.active, visible: !!p.visible, main: !!p.main, sort: p.sort || 0, duration_days: p.duration_days, price: p.price, country_prices: (p.country_prices || []).length }));
    return { settings: s, defaults: shopSettings.DEFAULT_STRINGS, fonts: Object.keys(shopSettings.FONTS), radii: shopSettings.RADII, locales: LOCALES,
      assets: Object.fromEntries(Object.entries(shopSettings.ASSETS).map(([k, v]) => [k, { max_kb: Math.round(v.max / 1024), types: v.types, url: shopSettings.assetUrl(s, k) }])),
      plans, shop_url: cfg.shopUrl, brand: await brandInfo() };
  };
  r.get("/api/shop-admin", requirePerm("settings/shop", "view"), wrap(async (_req, res) => { res.json(await view()); }));
  r.put("/api/shop-admin", requirePerm("settings/shop", "update"), wrap(async (req, res) => {
    try { await shopSettings.save(db, req.body, { by: req.user && req.user.id }); } catch (e) { return fail(res, e); }
    await audit(db, req, "shop_settings", "shop", { parts: Object.keys(req.body || {}) });
    res.json(await view());
  }));
  r.post("/api/shop-admin/assets/:kind", requirePerm("settings/shop", "update"), express.raw({ type: () => true, limit: "1100kb" }), wrap(async (req, res) => {
    try { await shopSettings.putAsset(db, req.params.kind, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: req.user && req.user.id }); } catch (e) { return fail(res, e); }
    await audit(db, req, "shop_asset", req.params.kind);
    res.json(await view());
  }));
  r.delete("/api/shop-admin/assets/:kind", requirePerm("settings/shop", "update"), wrap(async (req, res) => {
    try { await shopSettings.delAsset(db, req.params.kind); } catch (e) { return fail(res, e); }
    await audit(db, req, "shop_asset_delete", req.params.kind);
    res.json(await view());
  }));
  return r;
}

module.exports = { shopAdminRouter };
