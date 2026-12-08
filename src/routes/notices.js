// Panel → Avisos (mantenimiento, incidencias, novedades). Usa el permiso de Campañas.
const express = require("express");
const notices = require("../notices");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function noticesRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const can = makeGuard(db);
  const who = (req) => (req.user ? req.user.name || req.user.email : "");
  const fail = (res, e) => {
    if (e.code === "VALIDATION") return res.status(400).json({ error: e.message });
    if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" });
    throw e;
  };
  const one = async (id) => ({ notice: notices.view(await notices.get(db, id)), delivery: await notices.delivery(db, id) });

  r.get("/api/notices", can("campaigns", "view"), wrap(async (_req, res) => res.json({ notices: await notices.list(db) })));
  r.get("/api/notices/:id", can("campaigns", "view"), wrap(async (req, res) => { try { res.json(await one(req.params.id)); } catch (e) { fail(res, e); } }));
  r.post("/api/notices", can("campaigns", "create"), wrap(async (req, res) => {
    try { const n = await notices.create(db, req.body || {}, { by: who(req) }); await audit(db, req, "notice_create", n.id, { kind: n.kind }); res.status(201).json(await one(n.id)); } catch (e) { fail(res, e); }
  }));
  r.patch("/api/notices/:id", can("campaigns", "update"), wrap(async (req, res) => { try { await notices.update(db, req.params.id, req.body || {}); res.json(await one(req.params.id)); } catch (e) { fail(res, e); } }));
  r.delete("/api/notices/:id", can("campaigns", "delete"), wrap(async (req, res) => { try { await notices.remove(db, req.params.id); res.json({ ok: true }); } catch (e) { fail(res, e); } }));
  r.get("/api/notices/:id/preview", can("campaigns", "view"), wrap(async (req, res) => { try { res.json(await notices.preview(db, cfg, req.params.id)); } catch (e) { fail(res, e); } }));
  r.post("/api/notices/:id/send", can("campaigns", "update"), wrap(async (req, res) => {
    try {
      const b = req.body || {};
      if (b.send_at) await notices.schedule(db, req.params.id, b.send_at); else await notices.send(db, cfg, req.params.id, { fetchImpl });
      await audit(db, req, b.send_at ? "notice_schedule" : "notice_send", req.params.id, {});
      res.json(await one(req.params.id));
    } catch (e) { fail(res, e); }
  }));
  r.post("/api/notices/:id/cancel", can("campaigns", "update"), wrap(async (req, res) => { try { await notices.cancel(db, req.params.id); await audit(db, req, "notice_cancel", req.params.id, {}); res.json(await one(req.params.id)); } catch (e) { fail(res, e); } }));
  r.post("/api/notices/:id/resolve", can("campaigns", "update"), wrap(async (req, res) => {
    try { const f = await notices.resolve(db, cfg, req.params.id, req.body || {}, { by: who(req), fetchImpl }); await audit(db, req, "notice_resolve", req.params.id, { follow: f.id }); res.json({ ...(await one(req.params.id)), follow: notices.view(f) }); } catch (e) { fail(res, e); }
  }));
  return r;
}

module.exports = { noticesRouter };
