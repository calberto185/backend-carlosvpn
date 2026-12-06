// Textos legales: lectura pública (tienda y área de clientes) y edición en el panel (permiso "settings/legal").
const express = require("express");
const legal = require("../legal");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { normalize } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function legalRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const pub = wrap(async (req, res) => {
    try { res.set("Cache-Control", "public, max-age=300"); res.json(await legal.render(db, cfg, req.params.kind, normalize(req.query.lang) || cfg.defaultLocale || "es")); }
    catch (e) { if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" }); throw e; }
  });
  r.get("/api/shop/legal/:kind", pub);
  r.get("/api/portal/legal/:kind", pub);
  r.get("/api/legal-admin", requirePerm("settings/legal", "view"), wrap(async (_req, res) => { res.json(await legal.adminView(db, cfg)); }));
  r.put("/api/legal-admin", requirePerm("settings/legal", "update"), wrap(async (req, res) => {
    let out;
    try { out = await legal.save(db, req.body || {}, { by: req.user && req.user.id, cfg }); } catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
    await audit(db, req, "legal_settings", "legal", { docs: Object.keys((req.body || {}).docs || {}) });
    res.json(out);
  }));
  return r;
}

module.exports = { legalRouter };
