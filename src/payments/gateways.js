// Pasarelas de pago automáticas: NOWPayments, CryptoBot, Cryptomus, Binance Pay, Bybit Pay y Mercado Pago. Crean la factura y verifican los webhooks.
// Regla de seguridad: sin firma válida NO se confirma nada (el sistema anterior aceptaba pagos sin firma si faltaba la clave).
const crypto = require("crypto");

const gerr = (m, status = 502) => Object.assign(new Error(m), { code: "GATEWAY", status });

async function call(fetchImpl, cfg, url, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), cfg.upstreamTimeoutMs || 8000);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    if (!res.ok) throw gerr(`la pasarela respondió ${res.status}`);
    return json;
  } catch (e) {
    if (e.code === "GATEWAY") throw e;
    throw gerr(e.name === "AbortError" ? "la pasarela no respondió a tiempo" : "no se pudo contactar con la pasarela");
  } finally { clearTimeout(timer); }
}

// ---- NOWPayments ----
// Factura en USD: el cliente elige la cripto en la página de NOWPayments.
async function createNowPaymentsInvoice({ cfg, fetchImpl, payment, description }) {
  const json = await call(fetchImpl, cfg, "https://api.nowpayments.io/v1/invoice", {
    method: "POST",
    headers: { "x-api-key": cfg.nowpayments.apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      price_amount: payment.amount, price_currency: "usd", order_id: payment.id, order_description: String(description || "VPN").slice(0, 100),
      ipn_callback_url: `${cfg.publicBaseUrl}/api/webhooks/nowpayments`,
    }),
  });
  if (!json || !json.id || !json.invoice_url) throw gerr("NOWPayments no devolvió la factura");
  return { provider: "nowpayments", ref: String(json.id), url: String(json.invoice_url) };
}

// NOWPayments firma el cuerpo con las claves ordenadas (recursivamente), HMAC-SHA512 con el IPN secret, en x-nowpayments-sig.
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") return Object.keys(v).sort().reduce((a, k) => { a[k] = sortDeep(v[k]); return a; }, {});
  return v;
}
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ""), "utf8"), y = Buffer.from(String(b || ""), "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function nowpaymentsSignature(secret, body) {
  return crypto.createHmac("sha512", secret).update(JSON.stringify(sortDeep(body))).digest("hex");
}
function verifyNowPayments(secret, body, header) {
  if (!secret || !header || !body || typeof body !== "object") return false;
  return safeEqualHex(nowpaymentsSignature(secret, body), String(header).toLowerCase());
}

// ---- CryptoBot (Crypto Pay API) ----
async function createCryptoBotInvoice({ cfg, fetchImpl, payment, description }) {
  const json = await call(fetchImpl, cfg, "https://pay.crypt.bot/api/createInvoice", {
    method: "POST",
    headers: { "crypto-pay-api-token": cfg.cryptobot.token, "content-type": "application/json" },
    body: JSON.stringify({
      currency_type: "fiat", fiat: "USD", amount: payment.amount.toFixed(2), description: String(description || "VPN").slice(0, 1000),
      payload: payment.id, expires_in: 3600, allow_comments: false, allow_anonymous: false,
    }),
  });
  const r = json && json.ok && json.result;
  const url = r && (r.bot_invoice_url || r.pay_url);
  if (!r || !r.invoice_id || !url) throw gerr("CryptoBot no devolvió la factura");
  return { provider: "cryptobot", ref: String(r.invoice_id), url: String(url) };
}

// CryptoBot firma el cuerpo EXACTO recibido: HMAC-SHA256 con clave = SHA256(token), en crypto-pay-api-signature.
function cryptobotSignature(token, rawBody) {
  const key = crypto.createHash("sha256").update(token).digest();
  return crypto.createHmac("sha256", key).update(rawBody).digest("hex");
}
function verifyCryptoBot(token, rawBody, header) {
  if (!token || !header || !Buffer.isBuffer(rawBody)) return false;
  return safeEqualHex(cryptobotSignature(token, rawBody), String(header).toLowerCase());
}

// ---- Cryptomus ----
// Firma: md5(base64(cuerpo JSON exacto) + API key) en la cabecera "sign"; "merchant" = UUID del comercio.
function cryptomusSign(apiKey, raw) { return crypto.createHash("md5").update(Buffer.from(raw).toString("base64") + apiKey).digest("hex"); }
async function cryptomusCall(cfg, fetchImpl, path, body) {
  const raw = JSON.stringify(body);
  const json = await call(fetchImpl, cfg, `https://api.cryptomus.com${path}`, {
    method: "POST", body: raw, headers: { merchant: cfg.cryptomus.merchant, sign: cryptomusSign(cfg.cryptomus.apiKey, raw), "content-type": "application/json" },
  });
  if (!json || json.state !== 0 || !json.result) throw gerr(`Cryptomus: ${(json && (json.message || JSON.stringify(json.errors || ""))) || "respuesta inválida"}`.slice(0, 200));
  return json.result;
}
async function createCryptomusInvoice({ cfg, fetchImpl, payment }) {
  const back = `${cfg.portalUrl || cfg.publicBaseUrl}/pedido/${payment.id}`;
  const r = await cryptomusCall(cfg, fetchImpl, "/v1/payment", {
    amount: Number(payment.amount).toFixed(2), currency: "USD", order_id: payment.id, lifetime: 3600,
    url_callback: `${cfg.publicBaseUrl}/api/webhooks/cryptomus`, url_return: back, url_success: back,
  });
  if (!r.uuid || !r.url) throw gerr("Cryptomus no devolvió la factura");
  return { provider: "cryptomus", ref: String(r.uuid), url: String(r.url) };
}
// Estado real del pago, preguntado a Cryptomus con nuestra clave (el webhook solo dice «mira esta orden»).
async function cryptomusStatus(cfg, fetchImpl, payment) {
  const r = await cryptomusCall(cfg, fetchImpl, "/v1/payment/info", { order_id: payment.id });
  const paid = ["paid", "paid_over"].includes(String(r.payment_status || r.status)) && String(r.order_id) === payment.id;
  return { paid, ok_amount: String(r.currency || "").toUpperCase() === "USD" && Number(r.amount) + 0.005 >= payment.amount, ref: r.uuid || null, raw_status: r.payment_status || r.status };
}

// ---- Binance Pay ----
// Firma: HMAC-SHA512(timestamp \n nonce \n cuerpo \n, secret) en MAYÚSCULAS; certificado = API key.
function binanceSign(secret, ts, nonce, raw) { return crypto.createHmac("sha512", secret).update(`${ts}\n${nonce}\n${raw}\n`).digest("hex").toUpperCase(); }
async function binanceCall(cfg, fetchImpl, path, body) {
  const raw = JSON.stringify(body), ts = String(Date.now());
  const nonce = Array.from(crypto.randomBytes(32), (b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[b % 52]).join("");
  const json = await call(fetchImpl, cfg, `https://bpay.binanceapi.com${path}`, {
    method: "POST", body: raw, headers: { "content-type": "application/json", "BinancePay-Timestamp": ts, "BinancePay-Nonce": nonce,
      "BinancePay-Certificate-SN": cfg.binancepay.apiKey, "BinancePay-Signature": binanceSign(cfg.binancepay.secret, ts, nonce, raw) },
  });
  if (!json || json.status !== "SUCCESS" || !json.data) throw gerr(`Binance Pay: ${(json && (json.errorMessage || json.code)) || "respuesta inválida"}`.slice(0, 200));
  return json.data;
}
const binanceTradeNo = (id) => String(id).replace(/-/g, "").slice(0, 32); // solo letras y números, máx. 32
async function createBinanceInvoice({ cfg, fetchImpl, payment, description }) {
  const back = `${cfg.portalUrl || cfg.publicBaseUrl}/pedido/${payment.id}`;
  const d = await binanceCall(cfg, fetchImpl, "/binancepay/openapi/v3/order", {
    env: { terminalType: "WEB" }, merchantTradeNo: binanceTradeNo(payment.id), orderAmount: Number(Number(payment.amount).toFixed(2)), currency: cfg.binancepay.currency || "USDT",
    description: String(description || "VPN").slice(0, 250), goodsDetails: [{ goodsType: "02", goodsCategory: "Z000", referenceGoodsId: String(payment.plan_id || "vpn").slice(0, 32), goodsName: String(description || "VPN").slice(0, 250) }],
    returnUrl: back, webhookUrl: `${cfg.publicBaseUrl}/api/webhooks/binancepay`, orderExpireTime: Date.now() + 3600e3,
  });
  if (!d.checkoutUrl) throw gerr("Binance Pay no devolvió el enlace de pago");
  return { provider: "binancepay", ref: binanceTradeNo(payment.id), url: String(d.universalUrl || d.checkoutUrl), prepay_id: d.prepayId ? String(d.prepayId) : null };
}
async function binanceStatus(cfg, fetchImpl, payment) {
  const d = await binanceCall(cfg, fetchImpl, "/binancepay/openapi/v2/order/query", { merchantTradeNo: binanceTradeNo(payment.id) });
  return { paid: d.status === "PAID" && d.merchantTradeNo === binanceTradeNo(payment.id), ok_amount: String(d.currency || "") === (cfg.binancepay.currency || "USDT") && Number(d.orderAmount) + 0.005 >= payment.amount, ref: d.transactionId || d.prepayId || null, raw_status: d.status };
}

// ---- Bybit Pay (QR / enlace de pago en la app de Bybit) ----
// Firma: HEX(HMAC-SHA256(timestamp + apiKey + recvWindow + cuerpo JSON | query sin codificar, secret)).
// Bybit solo acepta llamadas desde las IP que el comercio puso en su lista blanca (Merchant Portal → API).
const BYBIT_RECV = "5000";
const bybitHost = (cfg) => (cfg.bybitpay.mode === "test" ? "https://api2-testnet.bybit.com" : "https://api2.bybit.com");
function bybitSign(secret, ts, apiKey, recv, payload) { return crypto.createHmac("sha256", secret).update(`${ts}${apiKey}${recv}${payload}`).digest("hex"); }
async function bybitCall(cfg, fetchImpl, path, { body, query } = {}) {
  const b = cfg.bybitpay, ts = String(Date.now());
  const payload = body ? JSON.stringify(body) : Object.entries(query || {}).map(([k, v]) => `${k}=${v}`).join("&");
  let json;
  try {
    json = await call(fetchImpl, cfg, `${bybitHost(cfg)}${path}${body ? "" : `?${payload}`}`, {
      method: body ? "POST" : "GET", body: body ? payload : undefined,
      headers: { "content-type": "application/json", "X-BAPI-API-KEY": b.apiKey, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": BYBIT_RECV, "X-BAPI-SIGN": bybitSign(b.secret, ts, b.apiKey, BYBIT_RECV, payload) },
    });
  } catch (e) {
    if (/ 403$/.test(e.message)) throw gerr("Bybit Pay rechazó la llamada (403): agrega la IP del servidor a la lista blanca de tu API key en el Merchant Portal");
    throw e;
  }
  if (!json || ![100000, 0].includes(Number(json.retCode)) || !json.result) throw gerr(`Bybit Pay: ${(json && (json.retMsg || json.retCode)) || "respuesta inválida"}`.slice(0, 200));
  return json.result;
}
const bybitTradeNo = (id) => String(id).replace(/-/g, "").slice(0, 32);
async function createBybitInvoice({ cfg, fetchImpl, payment, description, client = {} }) {
  const back = `${cfg.portalUrl || cfg.publicBaseUrl}/pedido/${payment.id}`;
  const name = String(description || "VPN").slice(0, 100);
  const ip = /^[0-9a-f.:]{3,45}$/i.test(String(client.ip || "")) ? String(client.ip).replace(/^::ffff:/, "") : "";
  const r = await bybitCall(cfg, fetchImpl, "/v5/bybitpay/create_pay", { body: {
    merchantId: cfg.bybitpay.merchantId, paymentType: "E_COMMERCE", merchantTradeNo: bybitTradeNo(payment.id),
    goods: [{ shoppingName: String(cfg.brandName || "VPN").slice(0, 60), mccCode: "4816", goodsName: name, goodsDetail: name }],
    orderAmount: Number(payment.amount).toFixed(2), currency: cfg.bybitpay.currency || "USDT", currencyType: "crypto",
    successUrl: back, failedUrl: back, webhookUrl: `${cfg.publicBaseUrl}/api/webhooks/bybitpay`,
    orderExpireTime: Math.floor(Date.now() / 1000) + 3500, // Bybit admite como máximo 1 hora
    env: { terminalType: ip ? "WEB" : "OTHERS", ip: ip || "127.0.0.1", device: String(client.ua || "telegram").slice(0, 120), browserVersion: String(client.ua || "").slice(0, 120) },
  } });
  if (!r.checkoutLink) throw gerr("Bybit Pay no devolvió el enlace de pago");
  return { provider: "bybitpay", ref: bybitTradeNo(payment.id), url: String(r.checkoutLink) };
}
async function bybitStatus(cfg, fetchImpl, payment) {
  const r = await bybitCall(cfg, fetchImpl, "/v5/bybitpay/pay_result", { query: { merchantId: cfg.bybitpay.merchantId, paymentType: "E_COMMERCE", merchantTradeNo: bybitTradeNo(payment.id) } });
  const o = r.order || {};
  return { paid: o.status === "PAY_SUCCESS" && String(o.merchantTradeNo) === bybitTradeNo(payment.id),
    ok_amount: String(o.currency || "").toUpperCase() === (cfg.bybitpay.currency || "USDT") && Number(o.amount) + 0.005 >= payment.amount,
    ref: o.payId ? String(o.payId) : null, raw_status: o.status || "none" };
}

// ---- Mercado Pago (Checkout Pro) ----
async function mpCall(cfg, fetchImpl, path, { method = "GET", body } = {}) {
  return call(fetchImpl, cfg, `https://api.mercadopago.com${path}`, { method, headers: { authorization: `Bearer ${cfg.mercadopago.accessToken}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
}
async function createMercadoPagoInvoice({ cfg, fetchImpl, payment, description }) {
  const back = `${cfg.portalUrl || cfg.publicBaseUrl}/pedido/${payment.id}`;
  const j = await mpCall(cfg, fetchImpl, "/checkout/preferences", { method: "POST", body: {
    items: [{ id: String(payment.plan_id || "vpn"), title: String(description || "VPN").slice(0, 250), quantity: 1, unit_price: Number(Number(payment.amount).toFixed(2)), currency_id: payment.currency }],
    external_reference: payment.id, notification_url: `${cfg.publicBaseUrl}/api/webhooks/mercadopago`,
    back_urls: { success: back, pending: back, failure: back }, auto_return: "approved",
    expires: true, expiration_date_to: new Date(Date.now() + 24 * 3600e3).toISOString(),
  } });
  if (!j || !j.id || !j.init_point) throw gerr("Mercado Pago no devolvió el enlace de pago");
  return { provider: "mercadopago", ref: String(j.id), url: String(j.init_point) };
}
const mpOk = (p, payment) => p && p.status === "approved" && String(p.external_reference) === payment.id;
async function mercadoPagoStatus(cfg, fetchImpl, payment, mpPaymentId) {
  let list;
  if (mpPaymentId) list = [await mpCall(cfg, fetchImpl, `/v1/payments/${encodeURIComponent(mpPaymentId)}`)];
  else list = ((await mpCall(cfg, fetchImpl, `/v1/payments/search?external_reference=${encodeURIComponent(payment.id)}&sort=date_created&criteria=desc`)) || {}).results || [];
  const p = list.find((x) => mpOk(x, payment)) || list[0] || null;
  return { paid: mpOk(p, payment), ok_amount: !!p && String(p.currency_id) === payment.currency && Number(p.transaction_amount) + 0.005 >= payment.amount, ref: p && p.id ? String(p.id) : null, raw_status: p ? p.status : "none", external_reference: p ? p.external_reference : null };
}
async function mercadoPagoLookup(cfg, fetchImpl, mpPaymentId) { return mpCall(cfg, fetchImpl, `/v1/payments/${encodeURIComponent(mpPaymentId)}`); }

// Consulta el estado de una orden automática en su pasarela (webhook perdido o el cliente vuelve antes de que llegue).
async function gatewayStatus(cfg, fetchImpl, payment, extra) {
  if (payment.method_type === "cryptomus") return cryptomusStatus(cfg, fetchImpl, payment);
  if (payment.method_type === "binancepay") return binanceStatus(cfg, fetchImpl, payment);
  if (payment.method_type === "bybitpay") return bybitStatus(cfg, fetchImpl, payment);
  if (payment.method_type === "mercadopago") return mercadoPagoStatus(cfg, fetchImpl, payment, extra);
  return null;
}

async function createInvoice(cfg, fetchImpl, type, payment, description, client = {}) {
  const args = { cfg, fetchImpl, payment, description, client };
  if (type === "nowpayments") return createNowPaymentsInvoice(args);
  if (type === "cryptobot") return createCryptoBotInvoice(args);
  if (type === "cryptomus") return createCryptomusInvoice(args);
  if (type === "binancepay") return createBinanceInvoice(args);
  if (type === "bybitpay") return createBybitInvoice(args);
  if (type === "mercadopago") return createMercadoPagoInvoice(args);
  throw gerr(`pasarela desconocida: ${type}`, 400);
}

module.exports = { gatewayStatus, mercadoPagoLookup, cryptomusSign, binanceSign, binanceTradeNo, bybitSign, bybitTradeNo, createInvoice, verifyNowPayments, nowpaymentsSignature, verifyCryptoBot, cryptobotSignature, sortDeep };
