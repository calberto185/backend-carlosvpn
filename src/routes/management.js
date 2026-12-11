const express = require("express");
const ops = require("../admin/ops");
const plans = require("../admin/plans");
const { createUser, listUsers } = require("../auth/service");
const { generatePassword } = require("../lib/password");
const { makeGuard } = require("../auth/middleware");
const roles = require("../auth/roles");
const { audit } = require("../lib/audit");
const remna = require("../admin/remna");
const clients = require("../admin/clients");

// Operaciones que otorgan poder (crear usuarios del panel, editar roles): solo el rol admin, aunque otro rol tenga el permiso marcado.
const adminOnly = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden", message: "Solo un administrador puede hacer esto" }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function managementRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const pres = (s, full) => ops.presentSubscription(s, { publicBaseUrl: cfg.publicBaseUrl, full, cfg });

  // --- Planes ---
  // ?country=PE añade display_price: el precio de ese país, o el base si no hay uno específico.
  r.get("/api/plans", requirePerm("settings/plans", "view"), wrap(async (req, res) => {
    const list = await plans.listPlans(db);
    const c = req.query.country;
    res.json({ plans: (c ? list.map((p) => ({ ...p, display_price: plans.priceFor(p, c) })) : list).map(({ _id, ...p }) => p) });
  }));
  r.post("/api/plans", requirePerm("settings/plans", "create"), wrap(async (req, res) => {
    const p = await plans.createPlan(db, req.body || {});
    await audit(db, req, "plan_create", p.id);
    res.status(201).json({ plan: p });
  }));
  r.patch("/api/plans/:id", requirePerm("settings/plans", "update"), wrap(async (req, res) => {
    const p = await plans.updatePlan(db, req.params.id, req.body || {});
    await audit(db, req, "plan_update", p.id, { fields: Object.keys(req.body || {}) });
    res.json({ plan: p });
  }));

  // Prueba gratis automática (bot y mivpn): ajustes y resultados.
  r.get("/api/trial-settings", requirePerm("settings/plans", "view"), wrap(async (_req, res) => { const tr = require("../trial"); res.json({ settings: await tr.settings(db), stats: await tr.stats(db) }); }));
  r.put("/api/trial-settings", requirePerm("settings/plans", "update"), wrap(async (req, res) => {
    try { const s = await require("../trial").save(db, req.body || {}); await audit(db, req, "trial_settings", "trial", s); res.json({ settings: s }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
  }));
  r.get("/api/plans/:id/usage", requirePerm("settings/plans", "view"), wrap(async (req, res) => res.json(await plans.planUsage(db, req.params.id))));
  r.delete("/api/plans/:id", requirePerm("settings/plans", "delete"), wrap(async (req, res) => {
    try {
      const u = await plans.deletePlan(db, req.params.id);
      await audit(db, req, "plan_delete", req.params.id, { paid_payments: u.paid_payments });
      res.json({ ok: true });
    } catch (e) {
      if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" });
      if (e.code === "IN_USE") return res.status(409).json({ error: "in_use", message: e.message, usage: e.usage });
      throw e;
    }
  }));

  // --- Paneles (servidores). Alta/edición solo admin: manejan secretos que dan control sobre los paneles VPN. ---
  r.get("/api/panels", requirePerm("settings/servers", "view"), wrap(async (_req, res) => {
    res.json({ panels: (await ops.listPanels(db)).map(remna.publicPanel), providers: remna.PROVIDERS_META });
  }));
  const rwErr = (e, res, next) => (e && e.name === "RwError" ? res.status(502).json({ error: "panel_error", message: e.message, status: e.status || 0 }) : next(e));
  // Probar credenciales sin guardarlas. Nunca devuelve el token.
  r.post("/api/panels/test", requirePerm("settings/servers", "create"), adminOnly, (req, res, next) => Promise.resolve((async () => {
    const b = req.body || {};
    const out = await remna.probePanel(db, cfg, { panel_id: b.panel_id, api_url: b.api_url, api_token: b.api_token, caddy_key: b.caddy_key }, { fetchImpl });
    await audit(db, req, "panel_test", b.panel_id || String(b.api_url || "").slice(0, 120), { ok: out.ok });
    res.json(out);
  })()).catch((e) => rwErr(e, res, next)));
  r.post("/api/panels", requirePerm("settings/servers", "create"), adminOnly, (req, res, next) => Promise.resolve((async () => {
    const b = req.body || {};
    const p = await remna.createPanel(db, cfg, b, { fetchImpl });
    await audit(db, req, "panel_create", p.id, { provider: p.provider, api_url: p.api_url, squads: (p.squad_uuids || []).length, verified: !b.skip_check }); // sin secretos
    res.status(201).json({ panel: p });
  })()).catch((e) => (e && e.checks ? res.status(400).json({ error: "validation", message: e.message, checks: e.checks }) : rwErr(e, res, next))));
  r.patch("/api/panels/:id", requirePerm("settings/servers", "update"), adminOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const before = await db.collection("panels").findOne({ id: req.params.id });
    const oldSquads = [...((before && before.squad_uuids) || [])]; // copia antes de actualizar
    const p = await remna.updatePanel(db, cfg, req.params.id, b);
    await audit(db, req, "panel_update", p.id, { fields: Object.keys(b).filter((k) => !["api_token", "caddy_key"].includes(k)), token_replaced: !!b.api_token, caddy_replaced: !!b.caddy_key });
    // Squads cambiados: también a los clientes que ya existen (los añadidos se agregan, los quitados se retiran).
    let squad_sync = null;
    if (b.squad_uuids !== undefined) {
      const now = ((await db.collection("panels").findOne({ id: p.id })) || {}).squad_uuids || [];
      const added = now.filter((x) => !oldSquads.includes(x)), removed = oldSquads.filter((x) => !now.includes(x));
      if (added.length || removed.length) {
        try { squad_sync = await require("../admin/squadSync").syncSquads(db, cfg, p.id, { added, removed, fetchImpl }); }
        catch (e) { squad_sync = { error: e.message }; }
        await audit(db, req, "panel_squads_sync", p.id, { added: added.length, removed: removed.length, ...(squad_sync.error ? { error: squad_sync.error } : { updated: squad_sync.updated, failed: squad_sync.failed }) });
      }
    }
    res.json({ panel: p, squad_sync });
  }));
  // Aplicar los squads del servidor a todos sus clientes ya existentes (no quita squads puestos a mano).
  r.post("/api/panels/:id/sync-squads", requirePerm("settings/servers", "update"), adminOnly, wrap(async (req, res) => {
    try {
      const out = await require("../admin/squadSync").syncSquads(db, cfg, req.params.id, { fetchImpl });
      await audit(db, req, "panel_squads_sync", req.params.id, { full: true, updated: out.updated, failed: out.failed });
      res.json(out);
    } catch (e) { if (e.code === "NOT_FOUND") return res.status(404).json({ error: e.message }); if (e.name === "RwError") return res.status(502).json({ error: e.message }); throw e; }
  }));
  r.delete("/api/panels/:id", requirePerm("settings/servers", "delete"), adminOnly, wrap(async (req, res) => {
    await remna.deletePanel(db, req.params.id);
    await audit(db, req, "panel_delete", req.params.id);
    res.json({ ok: true });
  }));

  // --- Suscripciones ---
  // Lista con el cliente y el plan de cada suscripción (lo que ya está en nuestra base; los datos de los paneles van en /live).
  r.get("/api/subscriptions", requirePerm("subscriptions", "view"), wrap(async (_req, res) => {
    const [subs, cl, pl] = await Promise.all([ops.listSubscriptions(db), db.collection("clients").find({}).toArray(), db.collection("plans").find({}).toArray()]);
    const cById = Object.fromEntries(cl.map((c) => [c.id, c])); const pById = Object.fromEntries(pl.map((p) => [p.id, p]));
    const list = subs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).map((s) => {
      const c = s.client_id && cById[s.client_id]; const p = s.plan_id && pById[s.plan_id];
      return { ...pres(s, false),
        client: c ? { id: c.id, name: c.name, telegram_username: c.telegram_username || "", telegram_id: c.telegram_id || null, whatsapp: c.whatsapp || "", email: c.email || "", country: c.country || "" } : null,
        plan: p ? { id: p.id, names: p.names || {} } : null };
    });
    res.json({ subscriptions: list });
  }));
  // Datos en vivo de los paneles (tráfico, conexión, app, estado en el panel). La pantalla lo consulta cada pocos segundos.
  r.get("/api/subscriptions/live", requirePerm("subscriptions", "view"), wrap(async (req, res) => {
    res.json(await remna.liveSubscriptions(db, cfg, { fetchImpl, fresh: req.query.fresh === "1" }));
  }));
  r.get("/api/subscriptions/:id", requirePerm("subscriptions", "view"), wrap(async (req, res) => {
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!s) return res.status(404).json({ error: "not_found" });
    await audit(db, req, "subscription_view_link", s.id); // ver el enlace completo queda registrado
    res.json({ subscription: pres(s, true) });
  }));
  r.post("/api/subscriptions", requirePerm("subscriptions", "create"), wrap(async (req, res) => {
    const b = req.body || {};
    const out = await ops.addSubscription(db, { panel_id: b.panel_id, short_uuid: b.short_uuid, days: b.days, language: b.language, label: b.label, plan_id: b.plan_id }, { publicBaseUrl: cfg.publicBaseUrl });
    await audit(db, req, "subscription_create", out.doc.id);
    res.status(201).json({ subscription: pres(out.doc, true) });
  }));
  // Primero se aplica aquí (el agregador deja de servir al instante) y luego se propaga al panel.
  for (const [path, status, action] of [["suspend", "suspended", "subscription_suspend"], ["resume", "active", "subscription_resume"]]) {
    r.post(`/api/subscriptions/:id/${path}`, requirePerm("subscriptions", "update"), wrap(async (req, res) => {
      const s = await ops.setStatusById(db, req.params.id, status);
      const panel_sync = await remna.propagate(db, cfg, s, path, {}, { fetchImpl });
      await audit(db, req, action, s.id, { panel_sync });
      if ((req.body || {}).notify === true) await require("../notify/subChange").notifySubChange(db, cfg, s, path, {}).catch((e) => console.error("[aviso]", e.message));
      res.json({ subscription: pres(s, false), panel_sync });
    }));
  }
  // Eliminar del todo: primero los usuarios en los paneles; si algún panel falla, no se borra nada aquí salvo ?force=1.
  r.delete("/api/subscriptions/:id", requirePerm("subscriptions", "delete"), wrap(async (req, res) => {
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!s) return res.status(404).json({ error: "not_found" });
    const force = req.query.force === "1";
    const panel_sync = await remna.deleteAccounts(db, cfg, s, { fetchImpl });
    const failed = panel_sync.filter((x) => !x.ok);
    if (failed.length && !force) {
      return res.status(409).json({ error: "panel_failed", message: "No se pudo borrar en algún panel; no se eliminó nada de nuestra base", panel_sync });
    }
    await db.collection("subscriptions").deleteOne({ id: s.id });
    await db.collection("outbox").deleteMany({ sub_id: s.id, state: "pending" }); // avisos pendientes de esta suscripción
    await audit(db, req, "subscription_delete", s.id, { label: s.label || "", client_id: s.client_id || null, plan_id: s.plan_id || null,
      accounts: (s.accounts || []).map((a) => ({ panel_id: a.panel_id, rw_username: a.rw_username || null })), forced: !!(failed.length && force), panel_sync });
    res.json({ ok: true, panel_sync, forced: !!(failed.length && force) });
  }));
  r.post("/api/subscriptions/:id/extend", requirePerm("subscriptions", "update"), wrap(async (req, res) => {
    const s = await ops.extendSubscription(db, req.params.id, (req.body || {}).days);
    const sync = await remna.syncExpiry(db, cfg, s, { reactivated: s.reactivated, fetchImpl });
    const panel_sync = sync.results;
    await audit(db, req, "subscription_extend", s.id, { days: Number(req.body.days), reactivated: !!s.reactivated, panel_sync });
    if ((req.body || {}).notify === true) await require("../notify/subChange").notifySubChange(db, cfg, s, "extend", { n: Number(req.body.days) }).catch((e) => console.error("[aviso]", e.message));
    res.json({ subscription: pres(s, false), panel_sync });
  }));

  // Días «a cuenta»: el cliente sigue conectado sin haber pagado; se descuentan de su próximo pago (y se le avisa).
  r.post("/api/subscriptions/:id/credit", requirePerm("subscriptions", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    let out;
    try { out = await require("../admin/credit").giveCredit(db, cfg, req.params.id, { days: b.days, note: b.note, by: (req.user && (req.user.name || req.user.email)) || "" }, { fetchImpl }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" }); throw e; }
    await audit(db, req, "subscription_credit", out.subscription.id, { days: Number(b.days), note: String(b.note || "").slice(0, 300), panel_sync: out.panel_sync });
    res.json({ subscription: pres(out.subscription, false), panel_sync: out.panel_sync, notified: out.notified });
  }));

  // --- Usuarios (solo admin). La contraseña se genera y se muestra una única vez. ---
  r.get("/api/users", requirePerm("users", "view"), wrap(async (_req, res) => res.json({ users: await listUsers(db) })));
  r.post("/api/users", requirePerm("users", "create"), adminOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const password = generatePassword();
    const user = await createUser(db, { email: b.email, password, role: b.role, language: b.language, name: b.name });
    await audit(db, req, "user_create", user.id, { role: user.role });
    res.status(201).json({ user, temporary_password: password });
  }));

  // Quitar la verificación en dos pasos de otro usuario (perdió el teléfono y los códigos). Solo admin.
  r.post("/api/users/:id/mfa-reset", requirePerm("users", "update"), adminOnly, wrap(async (req, res) => {
    const u = await db.collection("users").findOne({ id: req.params.id });
    if (!u) return res.status(404).json({ error: "No existe ese usuario" });
    await require("../auth/mfa").disable(db, "user", u);
    await db.collection("sessions").deleteMany({ user_id: u.id });
    await audit(db, req, "user_mfa_reset", u.id);
    res.json({ ok: true });
  }));

  // --- Clientes (CRM). Nunca tienen acceso al panel. ---
  const cid = (req) => req.user && req.user.id;
  r.get("/api/clients", requirePerm("clients", "view"), wrap(async (req, res) => {
    const { stage, tag, state, q, erased } = req.query;
    const svc = await clients.serviceSummary(db, cfg);
    const none = { total: 0, live: 0, service: "none", next_expiry: null, plan: null, courtesy: false };
    let rows = (await clients.listClients(db, { stage, tag, state, q, erased })).map((c) => ({ ...clients.present(c), svc: svc[c.id] || none }));
    // ?service=active|grace|expired|suspended|none|with (con servicio vigente: activa o en gracia)
    const f = String(req.query.service || "");
    if (f === "with") rows = rows.filter((c) => c.svc.live > 0); else if (f) rows = rows.filter((c) => c.svc.service === f);
    res.json({ clients: rows });
  }));
  r.get("/api/clients/:id", requirePerm("clients", "view"), wrap(async (req, res) => {
    const c = await clients.getClient(db, req.params.id);
    if (!c) return res.status(404).json({ error: "not_found" });
    res.json({ client: clients.present(c), subscriptions: (await clients.clientSubscriptions(db, c.id)).map((s) => pres(s, false)) });
  }));
  r.post("/api/clients", requirePerm("clients", "create"), wrap(async (req, res) => {
    const c = await clients.createClient(db, req.body || {}, cid(req));
    await audit(db, req, "client_create", c.id);
    res.status(201).json({ client: clients.present(c) });
  }));
  r.patch("/api/clients/:id", requirePerm("clients", "update"), wrap(async (req, res) => {
    const before = await clients.getClient(db, req.params.id);
    const prevState = before ? before.state : null; // se copia antes de actualizar
    const c = await clients.updateClient(db, req.params.id, req.body || {});
    // Bloquear / suspender / reactivar: efecto inmediato en su VPN y en sus sesiones de mivpn.
    let effect = null;
    if (prevState && prevState !== c.state) {
      effect = await require("../admin/clientSessions").applyState(db, cfg, c.id, prevState, c.state, { fetchImpl });
      await audit(db, req, "client_state", c.id, { from: prevState, to: c.state, suspended: effect.suspended.length, resumed: effect.resumed.length, sessions: effect.sessions });
    }
    await audit(db, req, "client_update", c.id, { fields: Object.keys(req.body || {}) });
    require("../admin/panelLabels").soon(db, cfg, { clientId: c.id, fetchImpl }); // nombre o contacto nuevo → también en el panel
    res.json({ client: clients.present(c), effect });
  }));
  r.post("/api/panel-labels/sync", requirePerm("settings/servers", "update"), wrap(async (req, res) => {
    const out = await require("../admin/panelLabels").sync(db, cfg, { force: !!(req.body || {}).force, fetchImpl, limit: 2000 });
    await audit(db, req, "panel_labels_sync", null, out);
    res.json(out);
  }));
  const CONFLICT = ["HAS_HISTORY", "HAS_ACTIVE", "HAS_VERIFYING", "ALREADY"];
  // Borrar: «eliminar» solo fichas vacías; con historial, «borrar datos personales» (ver admin/clientErase.js).
  r.get("/api/clients/:id/usage", requirePerm("clients", "delete"), wrap(async (req, res) => res.json(await require("../admin/clientErase").usage(db, req.params.id))));
  r.delete("/api/clients/:id", requirePerm("clients", "delete"), wrap(async (req, res) => {
    let u;
    try { u = await require("../admin/clientErase").remove(db, req.params.id); } catch (e) { if (CONFLICT.includes(e.code)) return res.status(409).json({ error: e.code, message: e.message, usage: e.usage || null }); throw e; }
    await audit(db, req, "client_delete", req.params.id, { messages: u.messages });
    res.json({ ok: true });
  }));
  r.post("/api/clients/bulk-delete", requirePerm("clients", "delete"), wrap(async (req, res) => {
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 500).map(String) : [];
    const done = [], skipped = [];
    for (const id of ids) {
      try { await require("../admin/clientErase").remove(db, id); done.push(id); } catch (e) { skipped.push({ id, reason: e.code || "error" }); }
    }
    if (done.length) await audit(db, req, "client_bulk_delete", null, { count: done.length, ids: done });
    res.json({ deleted: done.length, skipped });
  }));
  r.post("/api/clients/:id/erase", requirePerm("clients", "delete"), wrap(async (req, res) => {
    const b = req.body || {};
    const c = await clients.getClient(db, req.params.id);
    if (!c) return res.status(404).json({ error: "not_found" });
    if (String(b.confirm || "").trim().toLowerCase() !== String(c.name || "").trim().toLowerCase()) return res.status(400).json({ error: "Escribe el nombre exacto del cliente para confirmar" });
    let out;
    try { out = await require("../admin/clientErase").erase(db, cfg, c.id, { revokeActive: !!b.revoke_active, by: cid(req), fetchImpl }); }
    catch (e) { if (CONFLICT.includes(e.code)) return res.status(409).json({ error: e.code, message: e.message, usage: e.usage || null }); throw e; }
    await audit(db, req, "client_erase", c.id, { subscriptions: out.subscriptions, payments: out.payments, panel_failed: out.panel_failed });
    res.json(out);
  }));
  r.post("/api/clients/:id/notes", requirePerm("clients", "update"), wrap(async (req, res) => {
    const c = await clients.addNote(db, req.params.id, (req.body || {}).text, cid(req));
    await audit(db, req, "client_note", c.id); // el texto de la nota no se copia a la bitácora
    res.status(201).json({ client: clients.present(c) });
  }));
  r.post("/api/clients/:id/subscriptions/:subId", requirePerm("clients", "update"), wrap(async (req, res) => {
    await clients.linkSubscription(db, req.params.id, req.params.subId);
    require("../admin/panelLabels").soon(db, cfg, { subId: req.params.subId, fetchImpl });
    await audit(db, req, "client_link_subscription", req.params.id, { subscription: req.params.subId });
    res.json({ ok: true });
  }));

  // --- Bitácora ---
  r.get("/api/audit", requirePerm("activity", "view"), wrap(async (_req, res) => {
    res.json({ entries: (await db.collection("audit_log").find({}).sort({ at: -1 }).limit(100).toArray()).map(({ _id, ...e }) => e) });
  }));

  // --- Roles y permisos por pantalla y acción ---
  r.get("/api/roles", requirePerm("roles", "view"), wrap(async (_req, res) => res.json({ roles: await roles.listRoles(db) })));
  r.get("/api/roles/:name", requirePerm(), wrap(async (req, res) => {
    const role = await roles.getRole(db, req.params.name);
    if (!role) return res.status(404).json({ error: "not_found" });
    res.json({ role });
  }));
  r.post("/api/roles", requirePerm("roles", "create"), adminOnly, wrap(async (req, res) => {
    const { _id, ...role } = await roles.createRole(db, req.body || {});
    await audit(db, req, "role_create", role.name);
    res.status(201).json({ role });
  }));
  r.post("/api/roles/sync-routes", requirePerm("roles", "update"), adminOnly, wrap(async (req, res) => {
    const updated = await roles.syncRoutes(db);
    await audit(db, req, "role_sync_routes", "", { updated });
    res.json({ updated });
  }));
  r.patch("/api/roles/:id", requirePerm("roles", "update"), adminOnly, wrap(async (req, res) => {
    const role = await roles.updateRole(db, req.params.id, req.body || {});
    await audit(db, req, "role_update", role.name, { fields: Object.keys(req.body || {}) });
    res.json({ role });
  }));
  r.delete("/api/roles/:id", requirePerm("roles", "delete"), adminOnly, wrap(async (req, res) => {
    await roles.deleteRole(db, req.params.id);
    await audit(db, req, "role_delete", req.params.id);
    res.json({ ok: true });
  }));
  return r;
}
module.exports = { managementRouter };
