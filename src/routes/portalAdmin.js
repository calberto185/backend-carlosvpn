// Panel → acceso web de un cliente: /api/clients/:id/portal*. Permiso "clients" (ver / editar).
const express = require("express");
const pa = require("../admin/portalAccess");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function portalAdminRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const fail = (res, e) => {
    if (e.code === "NOT_FOUND") return res.status(404).json({ error: e.message });
    if (e.code === "VALIDATION") return res.status(400).json({ error: e.message });
    throw e;
  };

  r.get("/api/clients/:id/portal", requirePerm("clients", "view"), wrap(async (req, res) => {
    try { res.json(await pa.info(db, cfg, req.params.id)); } catch (e) { fail(res, e); }
  }));
  // Crear / renovar el acceso y enviarlo. La respuesta trae la clave una sola vez.
  r.post("/api/clients/:id/portal", requirePerm("clients", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    let out;
    try { out = await pa.grant(db, cfg, req.params.id, { mode: b.mode, password: typeof b.password === "string" ? b.password : "", channels: b.channels, lang: b.lang }); }
    catch (e) { return fail(res, e); }
    await audit(db, req, out.mode === "password" ? "portal_admin_password" : "portal_admin_link", req.params.id, { channels: Object.keys(out.sent), custom: !!b.password });
    res.set("Cache-Control", "no-store");
    res.status(201).json(out);
  }));
  r.get("/api/clients/:id/portal/deliveries", requirePerm("clients", "view"), wrap(async (req, res) => {
    res.json({ deliveries: await pa.deliveries(db, req.params.id, String(req.query.ids || "").split(",").filter(Boolean).slice(0, 10)) });
  }));
  r.post("/api/clients/:id/portal/logout-all", requirePerm("clients", "update"), wrap(async (req, res) => {
    try { await require("../admin/clientSessions").closeClient(db, req.params.id); } catch (e) { return fail(res, e); }
    await audit(db, req, "portal_admin_logout_all", req.params.id);
    res.json({ ok: true });
  }));
  // Qué datos de contacto se exigen en mivpn (correo, Telegram, WhatsApp).
  r.get("/api/portal-contacts-settings", requirePerm("clients", "view"), wrap(async (_req, res) => res.json({ settings: await require("../portal/contacts").settings(db),
    available: { email: true, telegram: !!cfg.botUrl, whatsapp: true } })));
  r.put("/api/portal-contacts-settings", requirePerm("clients", "update"), wrap(async (req, res) => {
    const s = await require("../portal/contacts").save(db, req.body || {});
    await audit(db, req, "portal_contacts_settings", null, s);
    res.json({ settings: s });
  }));
  // Sesiones de mivpn: quién está dentro, cerrar una, las de un cliente o las de todos (con efecto inmediato).
  const cs = require("../admin/clientSessions");
  r.get("/api/client-sessions", requirePerm("clients", "view"), wrap(async (_req, res) => res.json({ clients: await cs.overview(db) })));
  r.post("/api/client-sessions/close-all", requirePerm("clients", "update"), wrap(async (req, res) => {
    if (String((req.body || {}).confirm || "") !== "CERRAR") return res.status(400).json({ error: "Escribe CERRAR para confirmar" });
    const out = await cs.closeAll(db);
    await audit(db, req, "portal_admin_logout_everyone", null, out);
    res.json(out);
  }));
  r.get("/api/clients/:id/sessions", requirePerm("clients", "view"), wrap(async (req, res) => res.json({ sessions: await cs.sessions(db, req.params.id) })));
  r.delete("/api/clients/:id/sessions/:sid", requirePerm("clients", "update"), wrap(async (req, res) => {
    try { await cs.closeOne(db, req.params.id, req.params.sid); } catch (e) { return fail(res, e); }
    await audit(db, req, "portal_admin_logout_one", req.params.id);
    res.json({ ok: true });
  }));
  r.post("/api/clients/:id/sessions/close", requirePerm("clients", "update"), wrap(async (req, res) => {
    let n; try { n = await cs.closeClient(db, req.params.id); } catch (e) { return fail(res, e); }
    await audit(db, req, "portal_admin_logout_all", req.params.id, { sessions: n });
    res.json({ closed: n });
  }));
  r.post("/api/clients/:id/portal/unlock", requirePerm("clients", "update"), wrap(async (req, res) => {
    try { await pa.unlock(db, cfg, req.params.id); } catch (e) { return fail(res, e); }
    await audit(db, req, "portal_admin_unlock", req.params.id);
    res.json({ ok: true });
  }));
  // El cliente perdió el teléfono y sus códigos de recuperación: se le quita la verificación en dos pasos.
  r.delete("/api/clients/:id/portal/mfa", requirePerm("clients", "update"), wrap(async (req, res) => {
    const c = await db.collection("clients").findOne({ id: req.params.id });
    if (!c) return res.status(404).json({ error: "No existe ese cliente" });
    await require("../auth/mfa").disable(db, "client", c);
    await audit(db, req, "portal_admin_mfa_reset", c.id);
    res.json({ ok: true });
  }));
  r.delete("/api/clients/:id/portal", requirePerm("clients", "update"), wrap(async (req, res) => {
    try { await pa.disable(db, cfg, req.params.id); } catch (e) { return fail(res, e); }
    await audit(db, req, "portal_admin_disable", req.params.id);
    res.json({ ok: true });
  }));
  return r;
}

module.exports = { portalAdminRouter };
