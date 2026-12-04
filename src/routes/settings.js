const express = require("express");
const settings = require("../admin/settings");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// Ajustes generales del panel: nombre de la suscripción en las apps, enlaces de sus botones y mensaje.
function settingsRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const out = async (s) => ({ settings: s || (await settings.getGeneral(db, { fresh: true })), defaults: settings.defaults(cfg, s || (await settings.getGeneral(db))), app_keys: settings.APP_KEYS, limits: { sub_title: settings.MAX_TITLE, announce: settings.MAX_ANNOUNCE }, happ_provider: Boolean(cfg.happProvider) });

  r.get("/api/settings/general", requirePerm("settings/general", "view"), wrap(async (_req, res) => {
    res.json(await out());
  }));
  r.patch("/api/settings/general", requirePerm("settings/general", "update"), wrap(async (req, res) => {
    const body = req.body || {};
    const s = await settings.updateGeneral(db, body, req.user ? (req.user.email || req.user.id || null) : null);
    await audit(db, req, "settings_update", "general", { fields: Object.keys(body).filter((k) => ["sub_title", "support_url", "profile_web_url", "announce", "happ_theme", "happ_theme_mode", "happ_list", "apps"].includes(k)) });
    res.json(await out(s));
  }));
  return r;
}
module.exports = { settingsRouter };
