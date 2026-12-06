// Panel → Resumen. GET devuelve los bloques del rol de quien entra; la configuración (qué bloques ve cada rol)
// solo la cambia quien puede editar roles (el admin).
const express = require("express");
const dash = require("../dashboard");
const { makeGuard } = require("../auth/middleware");
const { roleCan } = require("../auth/roles");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((e) => (e.code === "VALIDATION" ? res.status(400).json({ error: e.message }) : next(e)));

function dashboardRouter({ db, cfg }) {
  const r = express.Router();
  const can = makeGuard(db);
  r.get("/api/dashboard", can("dashboard", "view"), wrap(async (req, res) => {
    const out = await dash.build(db, cfg, req.user.role, { lang: req.user.language || req.locale || "es", user: { id: req.user.id, role: req.user.role } });
    res.json({ ...out, can_config: await roleCan(db, req.user.role, "roles", "update") });
  }));
  r.get("/api/dashboard/config", can("roles", "update"), wrap(async (req, res) => res.json(await dash.configView(db))));
  r.put("/api/dashboard/config/:role", can("roles", "update"), wrap(async (req, res) => {
    const w = (req.body || {}).widgets;
    await dash.setRole(db, String(req.params.role), w === null ? null : w);
    await audit(db, req, "dashboard_config", req.params.role);
    res.json(await dash.configView(db));
  }));
  return r;
}

module.exports = { dashboardRouter };
