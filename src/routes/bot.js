// API para los bots (Telegram, WhatsApp) y la web de ventas: catálogo, crear orden, avisar pago y consultar estado.
// Se autentica con la clave de servicio (cabecera X-Service-Key = BOT_API_KEY), no con sesión de usuario.
// Sin BOT_API_KEY configurada (mín. 32 caracteres) estas rutas no existen.
const crypto = require("crypto");
const express = require("express");
const plans = require("../admin/plans");
const countries = require("../admin/countries");
const ops = require("../admin/ops");
const clients = require("../admin/clients");
const methods = require("../payments/methods");
const payments = require("../payments/service");
const { normalize } = require("../i18n");
const { audit } = require("../lib/audit");
const notify = require("../notify/service");
const { phase } = require("../lib/lifecycle");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function botRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const enabled = cfg.serviceKey && cfg.serviceKey.length >= 32;
  r.use("/api/bot", (req, res, next) => {
    if (!enabled) return res.status(404).json({ error: "not_found" });
    const key = req.get("x-service-key") || "";
    if (!key || !same(key, cfg.serviceKey)) return res.status(401).json({ error: "unauthorized" });
    next();
  });
  const langOf = (req) => normalize(req.query.lang || (req.body && req.body.lang)) || cfg.defaultLocale;

  const methodView = (m, lang) => ({
    id: m.id, type: m.type, automatic: methods.isGateway(m.type), name: payments.pick(m.names, lang), instructions: payments.pick(m.instructions, lang),
    details: m.details || {},
  });
  // Lo que ve un bot de una orden. El enlace de suscripción solo aparece cuando ya se entregó.
  const orderView = async (p, lang) => {
    const out = {
      id: p.id, state: p.state, state_effective: payments.effectiveState(p), fulfillment: p.fulfillment, amount: p.amount, currency: p.currency, plan_id: p.plan_id,
      method: { id: p.method_id, type: p.method_type, name: payments.pick(p.method_snapshot.names, lang), instructions: payments.pick(p.method_snapshot.instructions, lang), details: p.method_snapshot.details },
      automatic: methods.isGateway(p.method_type), payment_url: p.gateway ? p.gateway.url : null, expires_at: p.expires_at, reference: p.reference || "",
      reject_reason: p.reject_reason || "", subscription_url: null, subscription_id: p.subscription_id || null,
      renew_mode: p.renew_mode || (p.subscription_id ? "keep" : "new"), replaces_subscription_id: p.replaces_subscription_id || null, carryover_days: p.carryover_days || 0,
    };
    if (p.fulfillment === "done" && p.subscription_id) {
      const s = await ops.getSubscriptionById(db, p.subscription_id);
      if (s) out.subscription_url = `${cfg.publicBaseUrl}/s/${s.sub_token}`;
    }
    return out;
  };

  // Avisos pendientes para un canal: el bot los reclama, los envía y confirma. Si no confirma, se reintentan solos.
  r.post("/api/bot/outbox/claim", wrap(async (req, res) => {
    const b = req.body || {};
    res.json({ items: await notify.claim(db, { channel: b.channel, limit: b.limit }) });
  }));
  r.post("/api/bot/outbox/:id/ack", wrap(async (req, res) => {
    const b = req.body || {};
    const d = await notify.ack(db, req.params.id, { ok: b.ok === true, error: b.error, permanent: b.permanent === true });
    res.json({ id: d.id, state: d.state });
  }));

  // Países donde se vende (activos y visibles), para que el bot los ofrezca.
  // Países donde se puede vender de verdad (activos, visibles y con algún método de pago aplicable). Los que el admin configuró
  // a propósito (precio o método propio del país) salen primero; el resto se alcanza escribiendo el código.
  r.get("/api/bot/countries", wrap(async (_req, res) => {
    const list = (await countries.listCountries(db, { activeOnly: true })).filter((c) => c.visible !== false);
    const ms = (await methods.listMethods(db)).filter((m) => m.active && m.visible !== false && methods.gatewayReady(cfg, m.type));
    const ps = (await plans.listPlans(db, { activeOnly: true })).filter((p) => p.visible);
    const out = [];
    for (const c of list) {
      const mine = ms.filter((m) => methods.appliesTo(m, c.code));
      if (!mine.length || !ps.some((p) => plans.priceFor(p, c.code).amount > 0)) continue;
      const special = mine.some((m) => (m.countries || []).includes(c.code)) || ps.some((p) => (p.country_prices || []).some((x) => x.country === c.code));
      out.push({ code: c.code, name: c.name, native: c.native, currency: c.currency, special });
    }
    out.sort((a, b) => Number(b.special) - Number(a.special));
    res.json({ countries: out });
  }));

  // Enlace de una suscripción del propio cliente (se verifica que el telegram_id/whatsapp/email sea de su dueño).
  r.get("/api/bot/subscriptions/:id/link", wrap(async (req, res) => {
    const q = req.query;
    const found = await payments.findClient(db, { client: { telegram_id: q.telegram_id, whatsapp: q.whatsapp, email: q.email } });
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!found.client || !s || s.client_id !== found.client.id || s.status === "revoked") return res.status(404).json({ error: "not_found" });
    res.json({ url: `${cfg.publicBaseUrl}/s/${s.sub_token}`, expires_at: s.expires_at });
  }));

  // Suscripciones de un cliente (por su contacto), para que el bot ofrezca "mantener" o "nueva". Nunca incluye el enlace.
  r.get("/api/bot/subscriptions", wrap(async (req, res) => {
    const q = req.query;
    const found = await payments.findClient(db, { client: { telegram_id: q.telegram_id, whatsapp: q.whatsapp, email: q.email } });
    if (!found.client) return res.json({ client: null, subscriptions: [] });
    const lang = langOf(req);
    const names = new Map((await plans.listPlans(db)).map((p) => [p.id, p.names]));
    const subs = (await clients.clientSubscriptions(db, found.client.id)).filter((s) => s.status !== "revoked")
      .sort((a, b) => new Date(b.expires_at) - new Date(a.expires_at))
      .map((s) => ({ id: s.id, label: s.label || "", status: s.status, expires_at: s.expires_at, phase: phase(cfg, s), plan_id: s.plan_id || null, plan_name: s.plan_id ? payments.pick(names.get(s.plan_id), lang) : "" }));
    res.json({ client: { id: found.client.id, name: found.client.name, country: found.client.country || "", lang: found.client.lang || "" }, subscriptions: subs });
  }));

  // Catálogo para un país: planes con su precio local y los métodos que se pueden usar ahí.
  r.get("/api/bot/catalog", wrap(async (req, res) => {
    const country = String(req.query.country || "").toUpperCase();
    if (!countries.CODE_RE.test(country)) return res.status(400).json({ error: "validation", message: "country debe ser un código de 2 letras" });
    const c = await countries.getCountry(db, country);
    if (!c || !c.active) return res.status(404).json({ error: "country_unavailable" });
    const lang = langOf(req);
    const list = (await plans.listPlans(db, { activeOnly: true })).filter((p) => p.visible);
    const out = list.map((p) => {
      const price = plans.priceFor(p, country);
      let price_usd = null; try { price_usd = payments.usdPrice(p, country); } catch { /* sin precio USD */ }
      return {
        id: p.id, name: payments.pick(p.names, lang), description: payments.pick(p.descriptions, lang), features: (p.features && (p.features[lang] || p.features.en || p.features.es)) || [],
        duration_days: p.duration_days, hwid_limit: p.hwid_limit, traffic: p.traffic, main: !!p.main, price, price_usd,
      };
    }).filter((p) => p.price.amount > 0);
    const ms = (await methods.methodsFor(db, cfg, country)).map((m) => methodView(m, lang));
    res.json({ country: { code: c.code, name: c.name, currency: c.currency }, plans: out, methods: ms });
  }));

  r.post("/api/bot/orders", wrap(async (req, res) => {
    const b = req.body || {};
    const src = ["telegram", "whatsapp", "web"].includes(b.source) ? b.source : "directo";
    const p = await payments.createOrder(db, cfg, {
      plan_id: b.plan_id, country: b.country, method_id: b.method_id, client_id: b.client_id, client: b.client, subscription_id: b.subscription_id, renew_mode: b.renew_mode, lang: b.lang, note: b.note,
    }, { source: src, fetchImpl });
    await audit(db, req, "payment_create", p.id, { source: src, method: p.method_id, plan: p.plan_id });
    res.status(201).json({ order: await orderView(p, langOf(req)) });
  }));

  r.get("/api/bot/orders/:id", wrap(async (req, res) => {
    const p = await payments.getPayment(db, req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    res.json({ order: await orderView(p, langOf(req)) });
  }));

  r.post("/api/bot/orders/:id/report", wrap(async (req, res) => {
    const b = req.body || {};
    const p = await payments.reportPayment(db, req.params.id, { reference: b.reference, evidence_url: b.evidence_url }, { clientId: b.client_id });
    await audit(db, req, "payment_report", p.id, { source: "bot" });
    res.json({ order: await orderView(p, langOf(req)) });
  }));

  return r;
}
module.exports = { botRouter };
