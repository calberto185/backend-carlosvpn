// Panel → Pasarelas de pago (permiso de Métodos de pago): claves de Cryptomus, Binance Pay, Mercado Pago, NOWPayments y
// CryptoBot, la URL del webhook de cada una y una prueba de conexión. Y «Revisar en la pasarela» para un pago automático.
const express = require("express");
const gws = require("../payments/gatewaySettings");
const payments = require("../payments/service");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((e) => (e.code === "VALIDATION" ? res.status(400).json({ error: e.message }) : next(e)));

function gatewaysRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const can = makeGuard(db);
  r.get("/api/gateways", can("settings/payment-methods", "view"), wrap(async (_req, res) => res.json(await gws.adminView(db, cfg))));
  r.put("/api/gateways/:provider", can("settings/payment-methods", "update"), wrap(async (req, res) => {
    const out = await gws.save(db, cfg, req.params.provider, req.body || {});
    await audit(db, req, "gateway_settings", req.params.provider);
    res.json(out);
  }));
  r.post("/api/gateways/:provider/test", can("settings/payment-methods", "update"), wrap(async (req, res) => res.json(await gws.test(cfg, req.params.provider, fetchImpl || fetch))));
  r.post("/api/payments/:id/gateway-check", can("payments", "update"), wrap(async (req, res) => {
    const p = await payments.getPayment(db, req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    const out = await payments.syncGateway(db, cfg, p, { fetchImpl, force: true });
    res.json(out || { paid: false, status: "not_applicable" });
  }));
  return r;
}

module.exports = { gatewaysRouter };
