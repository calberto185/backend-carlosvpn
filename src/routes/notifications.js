// Avisos de vencimiento (panel de administración): ver la cola, reintentar y ejecutar el ciclo ahora.
const express = require("express");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const svc = require("../notify/service");
const { tick } = require("../notify/runner");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function notificationsRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  r.get("/api/notifications", requirePerm("notifications", "view"), wrap(async (req, res) => {
    const { state, channel, limit } = req.query;
    res.json({ notifications: await svc.list(db, { state, channel, limit }), config: { grace_days: cfg.graceDays, notify_days: cfg.notifyDays, email_configured: !!(cfg.smtp && cfg.smtp.host && cfg.smtp.from) } });
  }));
  r.post("/api/notifications/:id/retry", requirePerm("notifications", "update"), wrap(async (req, res) => {
    const n = await svc.retry(db, req.params.id);
    await audit(db, req, "notification_retry", n.id);
    res.json({ notification: n });
  }));
  // Ejecuta ahora el ciclo (suspender vencidas, encolar avisos, enviar correos). Es seguro repetirlo.
  r.post("/api/notifications/run", requirePerm("notifications", "update"), wrap(async (req, res) => {
    const out = await tick(db, cfg, { fetchImpl });
    await audit(db, req, "lifecycle_run", "", { suspended: out.suspended.length, queued: out.queued.length });
    res.json({ suspended: out.suspended.length, queued: out.queued.length, expired: out.expired, email: out.email, errors: out.errors });
  }));
  return r;
}
module.exports = { notificationsRouter };
