// Panel → Uso de clientes (permiso "usage"): consumo, conexión, dispositivos y banderas.
const express = require("express");
const usage = require("../usage");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((e) => (e.code === "VALIDATION" ? res.status(400).json({ error: e.message }) : next(e)));

function usageRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const can = makeGuard(db);
  const days = (q) => Math.min(Math.max(Number(q.days) || 30, 1), 365);
  r.get("/api/usage", can("usage", "view"), wrap(async (req, res) => res.json(await usage.overview(db, cfg, { days: days(req.query) }))));
  r.get("/api/usage/clients/:id", can("usage", "view"), wrap(async (req, res) => res.json(await usage.clientUsage(db, req.params.id, { days: days(req.query) }))));
  r.post("/api/usage/refresh", can("usage", "update"), wrap(async (req, res) => { const out = await usage.collect(db, cfg, { fetchImpl }); res.json({ ok: true, ...out }); }));
  r.put("/api/usage/settings", can("usage", "update"), wrap(async (req, res) => { const s = await usage.saveSettings(db, req.body || {}); await audit(db, req, "usage_settings", "usage"); res.json(s); }));
  return r;
}

module.exports = { usageRouter };
