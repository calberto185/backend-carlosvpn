// Panel → 🎨 Marca (permiso "settings/brand") y datos públicos de la marca para el panel y la página de entrada.
// Los archivos (logo, ícono, imagen para compartir) se sirven en cada dominio bajo su propia ruta de API:
// /api/brand (panel), /api/portal/brand (área de clientes) y /api/shop/brand (tienda).
const express = require("express");
const brand = require("../admin/brand");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { normalize } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// Responde un archivo de la marca (la URL lleva ?v=<versión>: con la versión correcta se cachea un año).
function assetHandler(db) {
  return wrap(async (req, res) => {
    const a = await brand.getAsset(db, req.params.kind);
    if (!a) return res.status(404).json({ error: "not_found" });
    res.set({ "Content-Type": a.mime, "Content-Length": String(a.data.length), "X-Content-Type-Options": "nosniff", "Cache-Control": req.query.v === a.v ? "public, max-age=31536000, immutable" : "public, max-age=300", "Content-Security-Policy": "default-src 'none'; sandbox" });
    res.end(a.data);
  });
}
const langOf = (req, cfg) => normalize(req.query.lang) || normalize(String(req.get("accept-language") || "").slice(0, 2)) || cfg.defaultLocale || "es";

function brandRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const fail = (res, e) => {
    if (e.code === "NOT_FOUND") return res.status(404).json({ error: e.message });
    if (e.code === "VALIDATION") return res.status(400).json({ error: e.message });
    throw e;
  };
  // Público: nombre, eslogan, logo e ícono (el panel los usa antes de iniciar sesión).
  r.get("/api/brand", wrap(async (req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json(brand.publicView(cfg, await brand.get(db), langOf(req, cfg), "/api/brand"));
  }));
  r.get("/api/brand/assets/:kind", assetHandler(db));

  const view = async () => brand.adminView(cfg, await brand.get(db, { fresh: true }));
  r.get("/api/brand-admin", requirePerm("settings/brand", "view"), wrap(async (_req, res) => { res.json(await view()); }));
  r.put("/api/brand-admin", requirePerm("settings/brand", "update"), wrap(async (req, res) => {
    try { await brand.save(db, cfg, req.body, { by: req.user && req.user.id }); } catch (e) { return fail(res, e); }
    await audit(db, req, "brand_settings", "brand", { parts: Object.keys(req.body || {}) });
    res.json(await view());
  }));
  r.post("/api/brand-admin/assets/:kind", requirePerm("settings/brand", "update"), express.raw({ type: () => true, limit: "1100kb" }), wrap(async (req, res) => {
    try { await brand.putAsset(db, req.params.kind, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: req.user && req.user.id }); } catch (e) { return fail(res, e); }
    await audit(db, req, "brand_asset", req.params.kind);
    res.json(await view());
  }));
  r.delete("/api/brand-admin/assets/:kind", requirePerm("settings/brand", "update"), wrap(async (req, res) => {
    try { await brand.delAsset(db, req.params.kind); } catch (e) { return fail(res, e); }
    await audit(db, req, "brand_asset_delete", req.params.kind);
    res.json(await view());
  }));
  return r;
}

module.exports = { brandRouter, assetHandler };
