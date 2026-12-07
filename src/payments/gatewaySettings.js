// Pasarelas de pago automáticas: claves que se editan desde el panel (colección "settings", id "gateways").
// Las claves secretas se guardan cifradas (ENCRYPTION_KEY) y nunca vuelven al panel. NOWPayments y CryptoBot
// siguen pudiendo venir del .env: lo vacío en el panel usa el .env.
const { encrypt, decrypt } = require("../lib/crypto");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const ID = "gateways";
const PROVIDERS = {
  cryptomus: { plain: ["merchant"], secret: ["api_key"] },
  binancepay: { plain: ["api_key", "currency"], secret: ["secret"] },
  bybitpay: { plain: ["merchant_id", "api_key", "currency", "mode"], secret: ["secret"] },
  mercadopago: { plain: ["currency"], secret: ["access_token"] },
  nowpayments: { plain: [], secret: ["api_key", "ipn_secret"] },
  cryptobot: { plain: [], secret: ["token"] },
};
async function raw(db) { const d = await db.collection("settings").findOne({ id: ID }); return d || { id: ID }; }
const open = (cfg, v) => { if (!v) return ""; try { return decrypt(v, cfg.encryptionKey); } catch { return ""; } };

function applyTo(cfg, s) {
  if (!cfg._envGateways) cfg._envGateways = { nowpayments: { ...(cfg.nowpayments || {}) }, cryptobot: { ...(cfg.cryptobot || {}) } };
  const env = cfg._envGateways, g = (p) => s[p] || {};
  cfg.cryptomus = { merchant: g("cryptomus").merchant || "", apiKey: open(cfg, g("cryptomus").api_key) };
  cfg.binancepay = { apiKey: g("binancepay").api_key || "", secret: open(cfg, g("binancepay").secret), currency: g("binancepay").currency || "USDT" };
  cfg.bybitpay = { merchantId: g("bybitpay").merchant_id || "", apiKey: g("bybitpay").api_key || "", secret: open(cfg, g("bybitpay").secret), currency: g("bybitpay").currency || "USDT", mode: g("bybitpay").mode === "test" ? "test" : "live" };
  cfg.mercadopago = { accessToken: open(cfg, g("mercadopago").access_token), currency: g("mercadopago").currency || "PEN" };
  cfg.nowpayments = { apiKey: open(cfg, g("nowpayments").api_key) || env.nowpayments.apiKey || "", ipnSecret: open(cfg, g("nowpayments").ipn_secret) || env.nowpayments.ipnSecret || "" };
  cfg.cryptobot = { token: open(cfg, g("cryptobot").token) || env.cryptobot.token || "" };
}
async function apply(db, cfg) { applyTo(cfg, await raw(db)); }

// Lo que ve el panel: qué hay puesto (sin secretos) y la URL del webhook de cada pasarela.
async function adminView(db, cfg) {
  const s = await raw(db), out = {};
  for (const [p, f] of Object.entries(PROVIDERS)) {
    const x = s[p] || {};
    out[p] = { webhook_url: `${cfg.publicBaseUrl}/api/webhooks/${p}` };
    for (const k of f.plain) out[p][k] = x[k] || "";
    for (const k of f.secret) out[p][`has_${k}`] = !!x[k];
  }
  const env = cfg._envGateways || {};
  out.nowpayments.from_env = !!(env.nowpayments && env.nowpayments.apiKey) && !(s.nowpayments && s.nowpayments.api_key);
  out.cryptobot.from_env = !!(env.cryptobot && env.cryptobot.token) && !(s.cryptobot && s.cryptobot.token);
  out.ready = { cryptomus: !!(cfg.cryptomus && cfg.cryptomus.merchant && cfg.cryptomus.apiKey), binancepay: !!(cfg.binancepay && cfg.binancepay.apiKey && cfg.binancepay.secret),
    bybitpay: !!(cfg.bybitpay && cfg.bybitpay.merchantId && cfg.bybitpay.apiKey && cfg.bybitpay.secret), mercadopago: !!(cfg.mercadopago && cfg.mercadopago.accessToken), nowpayments: !!(cfg.nowpayments && cfg.nowpayments.apiKey && cfg.nowpayments.ipnSecret), cryptobot: !!(cfg.cryptobot && cfg.cryptobot.token) };
  return out;
}

// Guardar una pasarela. Secreto vacío = se deja el que había; clear: true = se borran sus claves.
async function save(db, cfg, provider, b = {}) {
  const f = PROVIDERS[provider]; if (!f) throw err("Pasarela desconocida");
  const s = await raw(db), cur = { ...(s[provider] || {}) };
  if (b.clear === true) { for (const k of [...f.plain, ...f.secret]) delete cur[k]; }
  else {
    for (const k of f.plain) if (b[k] !== undefined) {
      const v = String(b[k] || "").trim();
      if (v.length > 200) throw err(`${k}: demasiado largo`);
      if (k === "currency" && v && !/^[A-Z]{3,5}$/.test(v.toUpperCase())) throw err("Moneda inválida (ej. PEN, USDT)");
      if (k === "merchant" && v && !/^[0-9a-f-]{20,60}$/i.test(v)) throw err("Merchant ID de Cryptomus inválido (es un UUID)");
      if (k === "merchant_id" && v && !/^\d{4,20}$/.test(v)) throw err("Merchant ID de Bybit inválido (es tu UID numérico de comercio)");
      if (k === "mode" && v && !["live", "test"].includes(v)) throw err("Modo inválido (live o test)");
      cur[k] = k === "currency" ? v.toUpperCase() : v;
    }
    for (const k of f.secret) if (b[k]) { const v = String(b[k]).trim(); if (v.length < 8 || v.length > 500) throw err(`${k}: clave inválida`); cur[k] = encrypt(v, cfg.encryptionKey); }
  }
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: { [provider]: cur, updatedAt: new Date() } });
  else await col.insertOne({ id: ID, [provider]: cur, updatedAt: new Date() });
  await apply(db, cfg);
  return adminView(db, cfg);
}

// Prueba de conexión (solo lectura). Mercado Pago: datos de la cuenta; las demás se prueban con un pago real pequeño.
async function test(cfg, provider, fetchImpl = fetch) {
  if (provider === "mercadopago") {
    if (!cfg.mercadopago.accessToken) throw err("Falta el Access Token");
    const r = await fetchImpl("https://api.mercadopago.com/users/me", { headers: { authorization: `Bearer ${cfg.mercadopago.accessToken}` }, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw err(`Mercado Pago rechazó el token (${r.status})`);
    return { ok: true, account: j.nickname || j.email || String(j.id), site: j.site_id || "" };
  }
  throw err("Esta pasarela no tiene prueba sin cobrar: crea un pedido de 1 USD y págalo");
}

module.exports = { apply, applyTo, adminView, save, test, PROVIDERS };
