// Administración de pagos: órdenes, métodos de pago y países. Cada pantalla tiene su propio permiso.
const express = require("express");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const countries = require("../admin/countries");
const methods = require("../payments/methods");
const payments = require("../payments/service");
const proof = require("../payments/proof");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function paymentsRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const actor = (req) => (req.user ? req.user.email || req.user.id : null);

  // --- Países ---
  r.get("/api/countries", requirePerm("settings/countries", "view"), wrap(async (req, res) => {
    res.json({ countries: await countries.listCountries(db, { activeOnly: req.query.active === "true", q: req.query.q }), currencies: countries.CURRENCIES });
  }));
  r.patch("/api/countries/:code", requirePerm("settings/countries", "update"), wrap(async (req, res) => {
    const c = await countries.updateCountry(db, req.params.code, req.body || {});
    await audit(db, req, "country_update", c.code, { fields: Object.keys(req.body || {}) });
    res.json({ country: c });
  }));

  // --- Métodos de pago ---
  r.get("/api/payment-methods", requirePerm("settings/payment-methods", "view"), wrap(async (_req, res) => {
    res.json({
      methods: (await methods.listMethods(db)).map((m) => ({ ...methods.present(m), ready: methods.gatewayReady(cfg, m.type) })),
      types: { manual: methods.MANUAL_TYPES, gateway: methods.GATEWAY_TYPES },
      gateways: Object.fromEntries(methods.GATEWAY_TYPES.map((t) => [t, methods.gatewayReady(cfg, t)])), // ¿están sus claves en el entorno?
    });
  }));
  r.post("/api/payment-methods", requirePerm("settings/payment-methods", "create"), wrap(async (req, res) => {
    const m = await methods.createMethod(db, req.body || {});
    await audit(db, req, "payment_method_create", m.id, { type: m.type });
    res.status(201).json({ method: methods.present(m) });
  }));
  r.patch("/api/payment-methods/:id", requirePerm("settings/payment-methods", "update"), wrap(async (req, res) => {
    const m = await methods.updateMethod(db, req.params.id, req.body || {});
    await audit(db, req, "payment_method_update", m.id, { fields: Object.keys(req.body || {}) });
    res.json({ method: methods.present(m) });
  }));
  r.delete("/api/payment-methods/:id", requirePerm("settings/payment-methods", "delete"), wrap(async (req, res) => {
    await methods.deleteMethod(db, req.params.id);
    await audit(db, req, "payment_method_delete", req.params.id);
    res.json({ ok: true });
  }));

  // --- Órdenes de pago ---
  // Con quién es cada orden (nombre, @usuario, contacto) para atender sin abrir cada una.
  const withClient = async (list) => {
    const ids = [...new Set(list.map((p) => p.client_id).filter(Boolean))];
    const cs = new Map((await Promise.all(ids.map((id) => db.collection("clients").findOne({ id })))).filter(Boolean).map((c) => [c.id, c]));
    return list.map((p) => { const c = cs.get(p.client_id); return { ...p, client: c ? { id: c.id, name: c.name, telegram_id: c.telegram_id || null, telegram_username: c.telegram_username || "", email: c.email || "", whatsapp: c.whatsapp || "", country: c.country || "", proof_rejections: Number(c.proof_rejections || 0) } : null }; });
  };
  r.get("/api/payments", requirePerm("payments", "view"), wrap(async (req, res) => {
    const { state, client_id, q, limit } = req.query;
    const rows = await withClient((await payments.listPayments(db, { state, client_id, q, limit })).map(payments.present));
    // Órdenes abiertas: qué periodo cubriría el pago si se confirma ahora (para revisar antes de confirmar).
    const period = require("../payments/period");
    for (const p of rows) if ((p.state === "pending" || p.state === "verifying") && !p.period) { try { p.coverage = await period.preview(db, cfg, p); } catch { /* sin vista previa */ } }
    res.json({ payments: rows });
  }));
  // Contador para el menú: cuántos pagos esperan revisión y desde hace cuánto el más antiguo.
  r.get("/api/payments/summary", requirePerm("payments", "view"), wrap(async (_req, res) => {
    const rows = await payments.listPayments(db, { state: "verifying", limit: 500 });
    const oldest = rows.length ? Math.max(...rows.map((p) => Date.now() - new Date(p.updatedAt).getTime())) : 0;
    res.json({ attention: rows.length, oldest_minutes: Math.round(oldest / 60e3) });
  }));
  // Política de comprobantes: acceso provisional mientras se revisa y controles antifraude.
  r.get("/api/proof-policy", requirePerm("payments", "view"), wrap(async (_req, res) => { res.json({ policy: await require("../payments/review").policy(db) }); }));
  r.put("/api/proof-policy", requirePerm("settings/payment-methods", "update"), wrap(async (req, res) => {
    try { const pol = await require("../payments/review").savePolicy(db, req.body || {}, { by: actor(req) }); await audit(db, req, "proof_policy_update", "proof_policy", pol); res.json({ policy: pol }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
  }));
  r.get("/api/payments/:id", requirePerm("payments", "view"), wrap(async (req, res) => {
    const p = await payments.getPayment(db, req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    res.json({ payment: (await withClient([payments.present(p)]))[0] });
  }));
  // Comprobante (imagen o PDF) que el cliente subió desde la web.
  r.get("/api/payments/:id/proof", requirePerm("payments", "view"), wrap(async (req, res) => {
    const f = await proof.latest(db, req.params.id);
    if (!f) return res.status(404).json({ error: "not_found" });
    await audit(db, req, "payment_proof_view", req.params.id);
    proof.send(res, f, `comprobante-${req.params.id.slice(0, 8)}`);
  }));
  // El admin adjunta el comprobante de un pago recibido por él (foto del voucher, captura o PDF). Mismos controles antifraude.
  const who = (req) => (req.user ? req.user.name || req.user.email || req.user.id : "admin");
  const openOrder = async (req, res) => {
    const p = await payments.getPayment(db, req.params.id);
    if (!p) { res.status(404).json({ error: "not_found" }); return null; }
    if (!["pending", "verifying"].includes(p.state)) { res.status(409).json({ error: "order_closed", message: `La orden ya está ${p.state}` }); return null; }
    return p;
  };
  const recheck = async (id) => {
    const rv = require("../payments/review");
    const p = await payments.getPayment(db, id);
    const alerts = await rv.check(db, p, await rv.policy(db));
    await db.collection("payments").updateOne({ id }, { $set: { review: { alerts, checked_at: new Date() } } });
    return payments.getPayment(db, id);
  };
  r.post("/api/payments/:id/proof", requirePerm("payments", "update"), express.raw({ type: () => true, limit: proof.MAX_BYTES + 1024 }), wrap(async (req, res) => {
    const p = await openOrder(req, res); if (!p) return;
    let file;
    try { file = await proof.save(db, p, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: who(req) }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
    const ref = String(req.query.reference || "").trim().slice(0, 200);
    await db.collection("payments").updateOne({ id: p.id }, { $set: { evidence_file: file, evidence_by: who(req), ...(ref ? { reference: ref } : {}), updatedAt: new Date() } });
    const out = await recheck(p.id);
    await audit(db, req, "payment_proof_admin", p.id, { file: file.mime, size: file.size });
    res.json({ payment: (await withClient([payments.present(out)]))[0] });
  }));
  // Pago en efectivo, en mano: queda quién lo recibió, cuándo y una nota (va en el comprobante firmado).
  r.post("/api/payments/:id/cash", requirePerm("payments", "update"), wrap(async (req, res) => {
    const p = await openOrder(req, res); if (!p) return;
    const b = req.body || {}, ref = String(b.reference || "").trim().slice(0, 200);
    await db.collection("payments").updateOne({ id: p.id }, { $set: { received: { how: "cash", by: who(req), at: new Date(), note: String(b.note || "").trim().slice(0, 300) }, ...(ref ? { reference: ref } : {}), updatedAt: new Date() } });
    const out = await recheck(p.id);
    await audit(db, req, "payment_cash", p.id, { note: String(b.note || "").slice(0, 300) });
    res.json({ payment: (await withClient([payments.present(out)]))[0] });
  }));
  // El admin registra una orden en nombre de un cliente. Con already_paid:true se confirma al instante (pago recibido fuera del sistema).
  r.post("/api/payments", requirePerm("payments", "create"), wrap(async (req, res) => {
    const b = req.body || {};
    // Precio y ajustes acordados (plan personalizado): opcionales, solo desde el panel.
    let manual = null;
    const has = (v) => v !== undefined && v !== null && v !== "";
    if (has(b.amount) || has(b.days) || has(b.hwid_limit) || has(b.traffic_gb)) {
      const n = (v, lo, hi, name, int = true) => { const x = Number(v); if (!Number.isFinite(x) || x < lo || x > hi || (int && !Number.isInteger(x))) throw Object.assign(new Error(`${name}: de ${lo} a ${hi}`), { code: "VALIDATION" }); return x; };
      const cur = String(b.currency || "").toUpperCase();
      try {
        manual = { amount: has(b.amount) ? Math.round(n(b.amount, 0.01, 1e6, "Precio", false) * 100) / 100 : null, currency: has(b.amount) ? (require("../admin/plans").CURRENCIES.includes(cur) ? cur : (() => { throw Object.assign(new Error("Moneda inválida"), { code: "VALIDATION" }); })()) : null,
          days: has(b.days) ? n(b.days, 1, 3650, "Días") : null, hwid_limit: has(b.hwid_limit) ? n(b.hwid_limit, 0, 100, "Dispositivos") : null, traffic_gb: has(b.traffic_gb) ? n(b.traffic_gb, 0, 100000, "GB", false) : null };
      } catch (e) { return res.status(400).json({ error: "validation", message: e.message }); }
    }
    const p = await payments.createOrder(db, cfg, { plan_id: b.plan_id, country: b.country, method_id: b.method_id, client_id: b.client_id, client: b.client, subscription_id: b.subscription_id, renew_mode: b.renew_mode, lang: b.lang, note: b.note }, { source: "directo", actor: actor(req), fetchImpl, manual });
    await audit(db, req, "payment_create", p.id, { method: p.method_id, plan: p.plan_id });
    let out = { payment: p };
    if (b.already_paid === true) {
      if (b.reference) await payments.reportPayment(db, p.id, { reference: b.reference });
      out = await payments.confirmPayment(db, cfg, p.id, { by: actor(req), via: "admin", fetchImpl });
      await audit(db, req, "payment_confirm", p.id, { via: "admin", fulfillment: out.fulfillment.ok });
    }
    res.status(201).json({ payment: payments.present(out.payment), fulfillment: out.fulfillment || null });
  }));
  r.post("/api/payments/:id/confirm", requirePerm("payments", "update"), wrap(async (req, res) => {
    const out = await payments.confirmPayment(db, cfg, req.params.id, { by: actor(req), via: "admin", fetchImpl });
    await audit(db, req, "payment_confirm", req.params.id, { via: "admin", fulfillment: out.fulfillment.ok, first: out.first });
    res.json({ payment: payments.present(out.payment), fulfillment: out.fulfillment });
  }));
  r.post("/api/payments/:id/reject", requirePerm("payments", "update"), wrap(async (req, res) => {
    const p = await payments.rejectPayment(db, req.params.id, { by: actor(req), reason: (req.body || {}).reason, cfg });
    await audit(db, req, "payment_reject", p.id, { reason: p.reject_reason });
    res.json({ payment: payments.present(p) });
  }));
  // Reintenta la entrega de un pago ya confirmado cuya entrega falló (por ejemplo, el panel VPN estaba caído).
  r.post("/api/payments/:id/retry", requirePerm("payments", "update"), wrap(async (req, res) => {
    const p = await payments.getPayment(db, req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    if (p.state !== "paid") return res.status(400).json({ error: "validation", message: "Solo se reintenta la entrega de órdenes ya pagadas" });
    const fulfillment = await payments.fulfill(db, cfg, p.id, { fetchImpl });
    await audit(db, req, "payment_retry", p.id, { ok: fulfillment.ok });
    res.json({ payment: payments.present(await payments.getPayment(db, p.id)), fulfillment });
  }));
  return r;
}
module.exports = { paymentsRouter };
