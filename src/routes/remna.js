// Administración de Remnawave desde el panel. Pantalla "remnawave" para infraestructura;
// "subscriptions" para lo que afecta a un cliente concreto.
const express = require("express");
const remna = require("../admin/remna");
const ops = require("../admin/ops");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const clients = require("../admin/clients");
const access = require("../admin/access");
const autoPool = require("../admin/autoPool");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const NODE_ACTIONS = ["enable", "disable", "restart"];
// Errores del panel remoto → 502 con mensaje útil; el resto sigue su camino normal.
const rwFail = (res, e) => res.status(e && e.name === "RwError" ? 502 : 500).json({ error: "panel_error", message: e.message, status: e.status || 0 });
const guarded = (fn) => wrap(async (req, res) => { try { await fn(req, res); } catch (e) { if (e && (e.name === "RwError")) return rwFail(res, e); throw e; } });

function remnaRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const opts = { fetchImpl };
  const adminOnlyHere = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden", message: "Solo un administrador" }));
  const panelOf = (req) => { const id = String(req.query.panel || ""); if (!id) throw Object.assign(new Error("falta ?panel=<id>"), { code: "VALIDATION" }); return id; };
  const sub = async (req, res) => { const s = await ops.getSubscriptionById(db, req.params.id); if (!s) { res.status(404).json({ error: "not_found" }); return null; } return s; };

  r.get("/api/remna/check", requirePerm("remnawave", "view"), guarded(async (req, res) => {
    res.json(await remna.checkPanel(db, cfg, panelOf(req), opts));
  }));
  r.get("/api/remna/nodes", requirePerm("remnawave", "view"), guarded(async (req, res) => {
    const { rw } = await remna.clientFor(db, cfg, panelOf(req), opts);
    res.json({ nodes: await rw.nodes() });
  }));
  r.get("/api/remna/hosts", requirePerm("remnawave", "view"), guarded(async (req, res) => {
    const { rw } = await remna.clientFor(db, cfg, panelOf(req), opts);
    res.json({ hosts: await rw.hosts() });
  }));
  r.get("/api/remna/squads", requirePerm("remnawave", "view"), guarded(async (req, res) => {
    const { rw } = await remna.clientFor(db, cfg, panelOf(req), opts);
    res.json({ squads: await rw.squads() });
  }));
  r.get("/api/remna/stats", requirePerm("remnawave", "view"), guarded(async (req, res) => {
    const { rw } = await remna.clientFor(db, cfg, panelOf(req), opts);
    res.json({ stats: await rw.stats() });
  }));
  r.post("/api/remna/nodes/:uuid/:action", requirePerm("remnawave", "update"), guarded(async (req, res) => {
    if (!NODE_ACTIONS.includes(req.params.action)) return res.status(400).json({ error: "validation", message: `acción debe ser: ${NODE_ACTIONS.join(", ")}` });
    const { rw } = await remna.clientFor(db, cfg, panelOf(req), opts);
    await rw.nodeAction(req.params.uuid, req.params.action);
    await audit(db, req, `node_${req.params.action}`, req.params.uuid, { panel: req.query.panel });
    res.json({ ok: true });
  }));

  // ⚡ Auto (Happ/INCY): estado, pool de hosts y aplicar (plantilla + host Auto) en un panel.
  r.get("/api/remna/auto", requirePerm("remnawave", "view"), guarded(async (req, res) => {
    res.json(await autoPool.status(db, cfg, panelOf(req), opts));
  }));
  r.post("/api/remna/auto/pool", requirePerm("remnawave", "update"), guarded(async (req, res) => {
    const b = req.body || {}; const panel = panelOf(req);
    const out = await autoPool.setPool(db, cfg, panel, String(b.host || ""), !!b.on, opts);
    await audit(db, req, b.on ? "auto_pool_add" : "auto_pool_remove", String(b.host || ""), { panel });
    res.json(out);
  }));
  r.post("/api/remna/auto/apply", requirePerm("remnawave", "update"), guarded(async (req, res) => {
    const panel = panelOf(req);
    const out = await autoPool.apply(db, cfg, panel, opts);
    await audit(db, req, "auto_apply", panel, { steps: out.steps });
    res.json(out);
  }));

  // Alta manual a partir de un plan: crea el usuario en cada panel del plan y la suscripción. Siempre con motivo:
  //  sale = venta (enlazada a un pago confirmado que no tenga suscripción) · trial = prueba · courtesy = cortesía ·
  //  compensation = compensación · replacement = reposición. Las ventas nuevas se registran en Pagos (crean la suscripción,
  //  el ingreso y el comprobante). Quien no es admin: pruebas hasta TRIAL_MAX días, y las cortesías/compensaciones avisan al admin.
  const REASONS = ["sale", "trial", "courtesy", "compensation", "replacement"];
  const TRIAL_MAX = () => Number(cfg.trialMaxDays) || 7;
  const bad = (res, message) => res.status(400).json({ error: "validation", message });
  r.get("/api/linkable-payments", requirePerm("subscriptions", "create"), wrap(async (req, res) => {
    const cid = String(req.query.client_id || "");
    const list = (await db.collection("payments").find({ state: "paid" }).toArray()).filter((p) => (!cid || p.client_id === cid) && !p.subscription_id && p.fulfillment !== "done")
      .map((p) => ({ id: p.id, client_id: p.client_id, amount: p.amount, currency: p.currency, plan_id: p.plan_id, paid_at: p.paid_at }));
    res.json({ payments: list });
  }));
  r.post("/api/subscriptions/provision", requirePerm("subscriptions", "create"), guarded(async (req, res) => {
    const b = req.body || {};
    const isAdmin = req.user && req.user.role === "admin";
    if (!REASONS.includes(b.reason)) return bad(res, "Elige el motivo de la suscripción");
    const note = String(b.note || "").trim().slice(0, 500);
    let clientId = b.client_id || null, payment = null;
    if (b.reason === "sale") {
      payment = b.payment_id ? await db.collection("payments").findOne({ id: String(b.payment_id) }) : null;
      if (!payment) return bad(res, "Para una venta elige el pago confirmado (o regístralo en Pagos → Registrar pago, que crea la suscripción sola)");
      if (payment.state !== "paid") return bad(res, "Ese pago no está confirmado");
      if (payment.subscription_id || payment.fulfillment === "done") return bad(res, "Ese pago ya tiene su suscripción");
      if (clientId && payment.client_id && payment.client_id !== clientId) return bad(res, "Ese pago es de otro cliente");
      clientId = clientId || payment.client_id || null;
    }
    if (["courtesy", "compensation", "replacement"].includes(b.reason) && note.length < 3) return bad(res, "Escribe en la nota por qué se da esta suscripción");
    const client = clientId ? await clients.getClient(db, clientId) : null;
    if (clientId && !client) return bad(res, "No existe ese cliente");
    const plan = await db.collection("plans").findOne({ id: b.plan_id });
    const days = b.days == null || b.days === "" ? plan && plan.duration_days : Number(b.days);
    if (!isAdmin && b.reason === "trial" && days > TRIAL_MAX()) return res.status(403).json({ error: "forbidden", message: `Una prueba puede durar hasta ${TRIAL_MAX()} días (más, solo un administrador)` });
    // «Sin vencimiento» (solo admin y solo cortesía): fecha lejana que se renueva sola, sin avisos (ver admin/courtesy.js).
    const noExpiry = b.no_expiry === true;
    if (noExpiry && b.reason !== "courtesy") return bad(res, "«Sin vencimiento» es solo para cortesías");
    if (noExpiry && !isAdmin) return res.status(403).json({ error: "forbidden", message: "Solo un administrador puede dar acceso sin vencimiento" });
    if (noExpiry) b.days = require("../admin/courtesy").FAR_DAYS;
    const overrides = { days: b.days ?? null, hwid_limit: b.hwid_limit ?? null, traffic_gb: b.traffic_gb ?? null };
    const meta = { reason: b.reason, note, payment_id: payment ? payment.id : null, by: req.user.email || req.user.id, at: new Date(), overrides };
    const out = await remna.provisionFromPlan(db, cfg, { plan_id: b.plan_id, label: b.label, name_hint: (client && client.name) || b.label, language: b.language, email: b.email || (client && client.email) || undefined,
      telegram_id: b.telegram_id || (client && client.telegram_id) || undefined, days: b.days, hwid_limit: b.hwid_limit, traffic_gb: b.traffic_gb, meta }, { fetchImpl, publicBaseUrl: cfg.publicBaseUrl });
    if (clientId) await clients.linkSubscription(db, clientId, out.doc.id);
    require("../admin/panelLabels").soon(db, cfg, { subId: out.doc.id, fetchImpl });
    if (noExpiry) { await db.collection("subscriptions").updateOne({ id: out.doc.id }, { $set: { no_expiry: true } }); out.doc.no_expiry = true; }
    if (payment) await db.collection("payments").updateOne({ id: payment.id }, { $set: { subscription_id: out.doc.id, fulfillment: "done", fulfilled_at: new Date(), fulfillment_error: "", fulfilled_by: "manual" } });
    await audit(db, req, "subscription_provision", out.doc.id, { plan_id: b.plan_id, client_id: clientId, reason: b.reason, payment_id: meta.payment_id, overrides });
    // Regalos dados por el equipo: el admin se entera.
    if (!isAdmin && ["courtesy", "compensation", "replacement", "trial"].includes(b.reason)) {
      const R = { trial: "🧪 Prueba", courtesy: "🎁 Cortesía", compensation: "🩹 Compensación", replacement: "♻️ Reposición" }[b.reason];
      try { await require("../notify/admin").enqueueAlert(db, cfg, { key: `subgift|${out.doc.id}`, subject: `${R}: ${client ? client.name : "sin cliente"}`,
        text: `${R} creada por ${meta.by}\nCliente: ${client ? client.name : "—"}\nPlan: ${b.plan_id} · ${days} días\n${note ? `Nota: ${note}\n` : ""}${cfg.panelUrl || ""}/subscriptions` }); } catch (e) { console.error("[aviso] suscripción:", e.message); }
    }
    res.status(201).json({ subscription: ops.presentSubscription(out.doc, { publicBaseUrl: cfg.publicBaseUrl, full: true, cfg }) });
  }));

  r.post("/api/subscriptions/:id/no-expiry", requirePerm("subscriptions", "update"), adminOnlyHere, wrap(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    const on = (req.body || {}).on === true;
    if (on && !require("../admin/courtesy").isCourtesy(s)) return bad(res, "«Sin vencimiento» es solo para cortesías");
    try { const next = await require("../admin/courtesy").setNoExpiry(db, cfg, s.id, on, opts); await audit(db, req, "subscription_no_expiry", s.id, { on }); res.json({ subscription: ops.presentSubscription(next, { publicBaseUrl: cfg.publicBaseUrl, full: true, cfg }) }); }
    catch (e) { if (e.code === "VALIDATION") return bad(res, e.message); throw e; }
  }));
  // ---- Cambiar de plan conservando la suscripción (mismo enlace y dispositivos registrados; ver admin/planChange.js) ----
  const pc = require("../admin/planChange");
  const pcFail = (res, e) => (e.code === "VALIDATION" ? bad(res, e.message) : e.code === "NOT_FOUND" ? res.status(404).json({ error: "not_found" }) : null);
  r.get("/api/subscriptions/:id/plan-quote", requirePerm("subscriptions", "view"), wrap(async (req, res) => {
    try { res.json(await pc.quote(db, cfg, req.params.id, String(req.query.plan_id || ""))); } catch (e) { if (!pcFail(res, e)) throw e; }
  }));
  // mode: "charge" (subir: orden por la diferencia) · "renewal" (al renovar) · "free" (ahora, sin cobro: solo admin)
  r.post("/api/subscriptions/:id/change-plan", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const b = req.body || {};
    const s = await sub(req, res); if (!s) return;
    const by = (req.user && (req.user.name || req.user.email)) || "";
    try {
      if (b.mode === "free") {
        if (!(req.user && req.user.role === "admin")) return res.status(403).json({ error: "forbidden", message: "Cambiar el plan sin cobro es solo para el administrador" });
        const out = await pc.apply(db, cfg, s.id, b.plan_id, { by, reason: "free", notify: b.notify !== false, fetchImpl });
        await audit(db, req, "subscription_plan_change", s.id, { to: b.plan_id, mode: "free", panel_failed: out.panel_failed });
        return res.json({ subscription: ops.presentSubscription(out.subscription, { publicBaseUrl: cfg.publicBaseUrl, full: true, cfg }), panel_failed: out.panel_failed, devices: out.devices, over: out.over });
      }
      if (b.mode === "renewal") {
        const out = await pc.schedule(db, cfg, s.id, b.plan_id, { by, notify: b.notify !== false });
        await audit(db, req, "subscription_plan_schedule", s.id, { to: b.plan_id });
        return res.json({ subscription: ops.presentSubscription(out.subscription, { publicBaseUrl: cfg.publicBaseUrl, full: true, cfg }) });
      }
      if (b.mode === "charge") {
        if (!(await require("../auth/roles").roleCan(db, req.user.role, "payments", "create"))) return res.status(403).json({ error: "forbidden", message: "Tu rol no puede crear cobros" });
        const client = s.client_id ? await db.collection("clients").findOne({ id: s.client_id }) : null;
        if (!client) return bad(res, "La suscripción no tiene cliente: no se puede cobrar");
        const amount = b.amount === undefined || b.amount === null || b.amount === "" ? null : Math.round(Number(b.amount) * 100) / 100;
        if (amount != null && !(amount > 0 && amount < 1e6)) return bad(res, "Monto inválido");
        const order = await require("../payments/service").createOrder(db, cfg, { plan_id: b.plan_id, country: b.country || client.country, method_id: b.method_id, client_id: client.id,
          subscription_id: s.id, renew_mode: "upgrade", lang: client.lang }, { actor: by, source: "admin", fetchImpl, ...(amount ? { manual: { amount, currency: String(b.currency || "").toUpperCase() || undefined } } : {}) });
        await audit(db, req, "subscription_plan_charge", s.id, { to: b.plan_id, payment: order.id, amount: order.amount });
        // Al cliente: cuánto pagar y dónde (su pedido en mivpn).
        if (b.notify !== false) {
          const portal = String(cfg.portalUrl || "").replace(/\/+$/, "");
          const to = await require("../admin/plans").getPlan(db, b.plan_id);
          await require("../notify/subChange").notifySubChange(db, cfg, s, "planDue", { to: (to.names && (to.names.es || to.names.en)) || to.id, devices: to.hwid_limit, n: order.upgrade.days_left,
            amount: `${order.amount} ${order.currency}`, url: portal ? `${portal}/pedido/${order.id}` : "" }).catch(() => null);
        }
        return res.status(201).json({ payment: require("../payments/service").present(order) });
      }
      return bad(res, "mode: charge | renewal | free");
    } catch (e) { if (!pcFail(res, e)) throw e; }
  }));
  r.delete("/api/subscriptions/:id/pending-plan", requirePerm("subscriptions", "update"), wrap(async (req, res) => {
    try { const s = await pc.cancelScheduled(db, req.params.id); await audit(db, req, "subscription_plan_unschedule", s.id); res.json({ subscription: ops.presentSubscription(s, { publicBaseUrl: cfg.publicBaseUrl, full: true, cfg }) }); }
    catch (e) { if (!pcFail(res, e)) throw e; }
  }));
  // Corrige el vencimiento en los paneles para que coincida con el del sistema (+ días de gracia).
  r.post("/api/subscriptions/:id/sync-expiry", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    if (s.status === "revoked") return bad(res, "Esta suscripción está revocada");
    const out = await remna.syncExpiry(db, cfg, s, opts);
    await audit(db, req, "subscription_sync_expiry", s.id, { panel_sync: out.results });
    res.json({ panel_sync: out.results, failed: out.failed.length });
  }));
  r.post("/api/subscriptions/:id/reset-traffic", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    const panel_sync = await remna.propagate(db, cfg, s, "reset_traffic", {}, opts);
    await audit(db, req, "subscription_reset_traffic", s.id, { panel_sync });
    if ((req.body || {}).notify === true && !panel_sync.some((x) => !x.ok && !x.skipped)) {
      const plan = s.plan_id ? await db.collection("plans").findOne({ id: s.plan_id }) : null;
      const gb = remna.customLimits(s).traffic_gb ?? (plan && plan.traffic && plan.traffic.mode === "quota" ? plan.traffic.gb : 0);
      await require("../notify/subChange").notifySubChange(db, cfg, s, "reset", { gb }).catch((e) => console.error("[aviso] tráfico:", e.message));
    }
    res.json({ panel_sync });
  }));
  // Editar: nombre, dispositivos, tráfico (se aplican en el panel VPN y se mantienen al renovar) y nota interna.
  r.patch("/api/subscriptions/:id/edit", requirePerm("subscriptions", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    let out;
    try { out = await require("../admin/subEdit").editSubscription(db, cfg, req.params.id, b, { by: (req.user && (req.user.name || req.user.email)) || "", fetchImpl }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" }); if (e.code === "UPSTREAM") return res.status(502).json({ error: e.message }); throw e; }
    await audit(db, req, "subscription_edit", req.params.id, { changes: out.changes });
    if (out.changes.length) require("../admin/panelLabels").soon(db, cfg, { subId: req.params.id, fetchImpl });
    let notified = 0;
    if (b.notify !== false && out.changes.length) notified = (await require("../notify/subChange").notifySubChange(db, cfg, out.subscription, "edit", { changes: out.changes }).catch(() => [])).length;
    res.json({ subscription: ops.presentSubscription(out.subscription, { publicBaseUrl: cfg.publicBaseUrl, full: false, cfg }), changes: out.changes, panel_sync: out.panel_sync, notified });
  }));
  r.post("/api/subscriptions/:id/revoke", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    const panel_sync = await remna.revokeAccounts(db, cfg, s, opts);
    await audit(db, req, "subscription_revoke", s.id, { panel_sync });
    res.json({ panel_sync });
  }));
  // Acceso del cliente: enlace, QR y mensaje con los pasos, más los canales por los que se puede enviar.
  r.get("/api/subscriptions/:id/access", requirePerm("subscriptions", "view"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    await audit(db, req, "subscription_view_link", s.id);
    res.json(await access.accessInfo(db, cfg, s.id, { lang: req.query.lang }));
  }));
  // Regenerar el enlace (p. ej. si se filtró): nuevo enlace público y nuevas credenciales en cada panel.
  r.post("/api/subscriptions/:id/regenerate", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    const out = await access.regenerate(db, cfg, s.id, opts);
    await audit(db, req, "subscription_regenerate", s.id, { panel_sync: out.panel_sync });
    res.json({ subscription: ops.presentSubscription(out.subscription, { publicBaseUrl: cfg.publicBaseUrl, full: true, cfg }), panel_sync: out.panel_sync });
  }));
  // Enviar el acceso al cliente: telegram | email (se encola) | whatsapp (devuelve wa.me con el mensaje listo).
  r.post("/api/subscriptions/:id/send", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    const b = req.body || {};
    const out = await access.sendAccess(db, cfg, s.id, { channel: b.channel, lang: b.lang });
    await audit(db, req, "subscription_send_access", s.id, { channel: out.channel, lang: out.lang });
    res.json(out);
  }));
  r.get("/api/subscriptions/:id/hwid", requirePerm("subscriptions", "view"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    res.json({ panels: await remna.listHwid(db, cfg, s, opts) });
  }));
  r.delete("/api/subscriptions/:id/hwid/:panel/:hwid", requirePerm("subscriptions", "update"), guarded(async (req, res) => {
    const s = await sub(req, res); if (!s) return;
    await remna.removeHwid(db, cfg, s, req.params.panel, req.params.hwid, opts);
    await audit(db, req, "subscription_hwid_remove", s.id, { panel: req.params.panel });
    res.json({ ok: true });
  }));
  return r;
}
module.exports = { remnaRouter };
