// Panel → Estado del sistema (permiso "monitor") y Panel → Agenda (permiso "calendar").
const express = require("express");
const monitor = require("../monitor");
const calendar = require("../monitor/calendar");
const { makeGuard } = require("../auth/middleware");
const { roleCan } = require("../auth/roles");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};

function monitorRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const view = async () => ({ ...(await monitor.status(db)), domains: monitor.domains(cfg) });

  r.get("/api/monitor", requirePerm("monitor", "view"), wrap(async (_req, res) => { res.json(await view()); }));
  r.put("/api/monitor", requirePerm("monitor", "update"), wrap(async (req, res) => {
    try { await monitor.saveSettings(db, req.body || {}); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "monitor_settings", "monitor");
    res.json(await view());
  }));
  r.post("/api/monitor/run", requirePerm("monitor", "view"), wrap(async (_req, res) => {
    await monitor.run(db, cfg, { fetchImpl });
    res.json(await view());
  }));
  r.post("/api/monitor/mute", requirePerm("monitor", "update"), wrap(async (req, res) => {
    const key = String((req.body || {}).key || "");
    if (!key || key.length > 200) return res.status(400).json({ error: "key requerido" });
    await monitor.setMuted(db, key, (req.body || {}).muted === true);
    await audit(db, req, "monitor_mute", key, { muted: (req.body || {}).muted === true });
    res.json(await view());
  }));
  r.post("/api/monitor/test", requirePerm("monitor", "update"), wrap(async (req, res) => {
    const ids = await monitor.sendAlerts(db, cfg, [{ key: "test", text: "🧪 Prueba de alertas: si te llegó, los avisos del sistema funcionan por este canal." }]);
    await audit(db, req, "monitor_test", "monitor");
    res.json({ queued: ids.length });
  }));

  // ---- Agenda ----  (cada usuario ve sus eventos privados, los de su rol y los compartidos)
  const me = (req) => ({ id: req.user.id, role: req.user.role });
  const manage = (req) => roleCan(db, req.user.role, "roles", "update");
  const decorate = async (req, events) => {
    const users = new Map((await db.collection("users").find({}).toArray()).map((u) => [u.id, u.name || u.email]));
    const admin = await manage(req);
    return events.map((e) => ({ ...e, owner_name: e.owner === "sistema" ? "sistema" : users.get(e.owner) || "", mine: e.owner === req.user.id, can_share: admin || e.owner === req.user.id }));
  };
  r.get("/api/calendar", requirePerm("calendar", "view"), wrap(async (req, res) => {
    const roles = (await db.collection("roles").find({}).toArray()).map((x) => ({ name: x.name, label: x.label || x.name }));
    res.json({ events: await decorate(req, await calendar.list(db, me(req))), today: calendar.today(), categories: calendar.CATEGORIES, roles });
  }));
  r.post("/api/calendar", requirePerm("calendar", "create"), wrap(async (req, res) => {
    let e; try { e = await calendar.create(db, req.body || {}, { by: req.user && req.user.id }); } catch (x) { if (fail(res, x)) return; throw x; }
    await audit(db, req, "calendar_create", e.id, { title: e.title, visibility: e.visibility });
    res.status(201).json({ event: e });
  }));
  r.put("/api/calendar/:id", requirePerm("calendar", "update"), wrap(async (req, res) => {
    let e; try { e = await calendar.update(db, req.params.id, req.body || {}, { user: me(req), manage: await manage(req) }); } catch (x) { if (fail(res, x)) return; throw x; }
    await audit(db, req, "calendar_update", e.id, { title: e.title, done: e.done, visibility: e.visibility });
    res.json({ event: e });
  }));
  r.delete("/api/calendar/:id", requirePerm("calendar", "delete"), wrap(async (req, res) => {
    try { await calendar.remove(db, req.params.id, { user: me(req) }); } catch (x) { if (fail(res, x)) return; throw x; }
    await audit(db, req, "calendar_delete", req.params.id);
    res.json({ ok: true });
  }));
  return r;
}

module.exports = { monitorRouter };
