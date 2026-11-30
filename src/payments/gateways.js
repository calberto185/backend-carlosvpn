// Pasarelas de pago automáticas: NOWPayments y CryptoBot. Crean la factura y verifican los webhooks.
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

async function createInvoice(cfg, fetchImpl, type, payment, description) {
  const args = { cfg, fetchImpl, payment, description };
  if (type === "nowpayments") return createNowPaymentsInvoice(args);
  if (type === "cryptobot") return createCryptoBotInvoice(args);
  throw gerr(`pasarela desconocida: ${type}`, 400);
}

module.exports = { createInvoice, verifyNowPayments, nowpaymentsSignature, verifyCryptoBot, cryptobotSignature, sortDeep };
