// Webhooks de las pasarelas. Se montan ANTES del parser JSON global porque CryptoBot firma el cuerpo exacto recibido.
// Sin clave configurada o con firma inválida no se confirma nada. Para evitar reintentos infinitos,
// las órdenes desconocidas o ya procesadas responden 200 sin hacer nada.
const express = require("express");
const gateways = require("../payments/gateways");
const payments = require("../payments/service");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const parse = (buf) => { try { return JSON.parse(buf.toString("utf8")); } catch { return null; } };
const closeTo = (got, want) => Number.isFinite(Number(got)) && Number(got) + 0.005 >= want; // nunca confirmar menos de lo cobrado

function webhooksRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const raw = express.raw({ type: () => true, limit: "100kb" });
  const ctx = (req) => ({ user: null, ip: req.ip });

  r.post("/api/webhooks/nowpayments", raw, wrap(async (req, res) => {
    const secret = cfg.nowpayments && cfg.nowpayments.ipnSecret;
    if (!secret) return res.status(503).json({ error: "not_configured" });
    const body = parse(req.body);
    if (!gateways.verifyNowPayments(secret, body, req.get("x-nowpayments-sig"))) return res.status(401).json({ error: "bad_signature" });
    // Solo "finished" es pago completo. partially_paid, confirming, etc. NO entregan el servicio.
    if (body.payment_status !== "finished") return res.json({ ok: true, ignored: body.payment_status });
    const p = await payments.getPayment(db, String(body.order_id || ""));
    if (!p || p.method_type !== "nowpayments") return res.json({ ok: true, ignored: "unknown_order" });
    if (String(body.price_currency || "").toLowerCase() !== "usd" || !closeTo(body.price_amount, p.amount)) {
      await audit(db, ctx(req), "payment_webhook_mismatch", p.id, { provider: "nowpayments", got: body.price_amount, want: p.amount });
      return res.json({ ok: true, ignored: "amount_mismatch" });
    }
    const out = await payments.confirmPayment(db, cfg, p.id, { by: "nowpayments", via: "nowpayments", gateway_ref: body.payment_id, fetchImpl });
    if (out.first) await audit(db, ctx(req), "payment_confirm", p.id, { via: "nowpayments", fulfillment: out.fulfillment.ok });
    res.json({ ok: true });
  }));

  r.post("/api/webhooks/cryptobot", raw, wrap(async (req, res) => {
    const token = cfg.cryptobot && cfg.cryptobot.token;
    if (!token) return res.status(503).json({ error: "not_configured" });
    if (!gateways.verifyCryptoBot(token, req.body, req.get("crypto-pay-api-signature"))) return res.status(401).json({ error: "bad_signature" });
    const body = parse(req.body);
    if (!body || body.update_type !== "invoice_paid") return res.json({ ok: true, ignored: true });
    const inv = body.payload || {};
    if (inv.status && inv.status !== "paid") return res.json({ ok: true, ignored: inv.status });
    const p = (await payments.getByGatewayRef(db, inv.invoice_id)) || null;
    if (!p || p.method_type !== "cryptobot" || String(inv.payload || "") !== p.id) return res.json({ ok: true, ignored: "unknown_order" });
    if (inv.fiat && (String(inv.fiat).toUpperCase() !== "USD" || !closeTo(inv.amount, p.amount))) {
      await audit(db, ctx(req), "payment_webhook_mismatch", p.id, { provider: "cryptobot", got: inv.amount, want: p.amount });
      return res.json({ ok: true, ignored: "amount_mismatch" });
    }
    const out = await payments.confirmPayment(db, cfg, p.id, { by: "cryptobot", via: "cryptobot", fetchImpl });
    if (out.first) await audit(db, ctx(req), "payment_confirm", p.id, { via: "cryptobot", fulfillment: out.fulfillment.ok });
    res.json({ ok: true });
  }));

  return r;
}
module.exports = { webhooksRouter };
