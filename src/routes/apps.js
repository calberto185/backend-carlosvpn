// Panel → 📲 Apps (permiso "settings/apps") y la lista pública para mivpn…/apps (sin sesión).
const express = require("express");
const apps = require("../admin/apps");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { normalize } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function appsRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const fail = (res, e) => {
    if (e.code === "NOT_FOUND") return res.status(404).json({ error: e.message });
    if (e.code === "VALIDATION") return res.status(400).json({ error: "validation", message: e.message });
    throw e;
  };
  const icon = wrap(async (req, res) => {
    const a = await apps.getIcon(db, req.params.id);
    if (!a) return res.status(404).json({ error: "not_found" });
    res.set({ "Content-Type": a.mime, "Content-Length": String(a.data.length), "X-Content-Type-Options": "nosniff", "Cache-Control": req.query.v === a.v ? "public, max-age=31536000, immutable" : "public, max-age=300", "Content-Security-Policy": "default-src 'none'; sandbox" });
    res.end(a.data);
  });

  // Pública: apps activas en el idioma de la visita + la base de los enlaces de suscripción (para importar con un clic).
  r.get("/api/portal/apps", wrap(async (req, res) => {
    const lang = normalize(req.query.lang) || normalize(String(req.get("accept-language") || "").slice(0, 2)) || cfg.defaultLocale || "es";
    res.set("Cache-Control", "public, max-age=60");
    const only = /^[a-z0-9][a-z0-9-]{1,39}$/.test(String(req.query.app || "")) ? String(req.query.app) : undefined; // enlace directo a una app (también oculta)
    res.json({ apps: await apps.publicList(db, lang, { only }), platforms: apps.PLATFORMS, sub_base: `${cfg.publicBaseUrl}/s/` });
  }));
  r.get("/api/portal/apps/:id/icon", icon);

  r.get("/api/apps-admin", requirePerm("settings/apps", "view"), wrap(async (_req, res) => { res.json({ apps: await apps.list(db), platforms: apps.PLATFORMS, page_url: `${cfg.portalUrl}/apps`, icon: { max_kb: apps.ICON.max / 1024 } }); }));
  r.get("/api/apps-admin/:id/icon", requirePerm("settings/apps", "view"), icon);
  r.post("/api/apps-admin", requirePerm("settings/apps", "create"), wrap(async (req, res) => {
    let a; try { a = await apps.create(db, req.body || {}); } catch (e) { return fail(res, e); }
    await audit(db, req, "app_create", a.id); res.status(201).json(a);
  }));
  r.put("/api/apps-admin/:id", requirePerm("settings/apps", "update"), wrap(async (req, res) => {
    let a; try { a = await apps.update(db, req.params.id, req.body || {}); } catch (e) { return fail(res, e); }
    await audit(db, req, "app_update", a.id, { parts: Object.keys(req.body || {}) }); res.json(a);
  }));
  r.delete("/api/apps-admin/:id", requirePerm("settings/apps", "delete"), wrap(async (req, res) => {
    try { await apps.remove(db, req.params.id); } catch (e) { return fail(res, e); }
    await audit(db, req, "app_delete", req.params.id); res.json({ ok: true });
  }));
  r.post("/api/apps-admin/:id/icon", requirePerm("settings/apps", "update"), express.raw({ type: () => true, limit: "250kb" }), wrap(async (req, res) => {
    let a; try { a = await apps.putIcon(db, req.params.id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)); } catch (e) { return fail(res, e); }
    await audit(db, req, "app_icon", req.params.id); res.json(a);
  }));
  r.delete("/api/apps-admin/:id/icon", requirePerm("settings/apps", "update"), wrap(async (req, res) => {
    await apps.delIcon(db, req.params.id); res.json({ ok: true });
  }));
  return r;
}

module.exports = { appsRouter };
