const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const countries = require("../src/admin/countries");
const methods = require("../src/payments/methods");
const rolesSvc = require("../src/auth/roles");
const gw = require("../src/payments/gateways");
const fin = require("../src/finance");

const SVC = "s".repeat(40), PW = "una-clave-larga-123", KEY = "ab".repeat(32);
const CM = { merchant: "8b03432e-385b-4670-8d06-064591096795", apiKey: "cryptomus-api-key-123" };
const BP = { apiKey: "binance-cert-sn", secret: "binance-secret-key-123" };
const BY = { merchant_id: "305142568", api_key: "bybit-api-key", secret: "bybit-secret-key-123" };
const MP = { token: "APP_USR-1234567890-mercadopago" };

async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000,
    upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY, paymentHoldHours: 24, serviceKey: SVC, graceDays: 3 };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, cfg, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "RU", amount: 450, currency: "RUB" }] });
  for (const [id, type] of [["cm", "cryptomus"], ["bp", "binancepay"], ["by", "bybitpay"], ["mp", "mercadopago"]]) await methods.createMethod(db, { id, type, names: { es: id }, active: true });
  // Pasarelas falsas: guardan lo que reciben y responden con el estado que diga `state`.
  const calls = [], state = { cm: "check", bp: "INITIAL", by: "INIT", byAmount: null, mp: "pending", mpAmount: null };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url), body = init.body ? JSON.parse(init.body) : null, J = (x, s = 200) => new Response(JSON.stringify(x), { status: s });
    if (u.startsWith("https://api.cryptomus.com/")) {
      calls.push({ p: "cm", u, body, headers: init.headers });
      if (u.endsWith("/v1/payment")) return J({ state: 0, result: { uuid: "cm-uuid-1", url: "https://pay.cryptomus.com/pay/cm-uuid-1", order_id: body.order_id } });
      if (u.endsWith("/v1/payment/info")) return J({ state: 0, result: { uuid: "cm-uuid-1", order_id: body.order_id, amount: "5.00", currency: "USD", payment_status: state.cm } });
    }
    if (u.startsWith("https://bpay.binanceapi.com/")) {
      calls.push({ p: "bp", u, body, headers: init.headers });
      if (u.endsWith("/v3/order")) return J({ status: "SUCCESS", code: "000000", data: { prepayId: "777", checkoutUrl: "https://pay.binance.com/checkout/777" } });
      if (u.endsWith("/order/query")) return J({ status: "SUCCESS", code: "000000", data: { merchantTradeNo: body.merchantTradeNo, orderAmount: "5.00", currency: "USDT", status: state.bp, transactionId: "tx9" } });
    }
    if (u.startsWith("https://api2.bybit.com/")) {
      calls.push({ p: "by", u, body, headers: init.headers });
      if (u.endsWith("/v5/bybitpay/create_pay")) return J({ retCode: 100000, retMsg: "success", result: { payId: "PAY1", checkoutLink: "https://pay.bybit.com/checkout/PAY1", qrContent: "x", order: { status: "INIT" } } });
      if (u.includes("/v5/bybitpay/pay_result?")) { const tn = new URL(u).searchParams.get("merchantTradeNo");
        return J({ retCode: 100000, retMsg: "success", result: { order: { merchantTradeNo: tn, payId: "PAY1", status: state.by, amount: state.byAmount ?? "5.00", currency: "USDT" } } }); }
    }
    if (u.startsWith("https://api.mercadopago.com/")) {
      calls.push({ p: "mp", u, body, headers: init.headers });
      if (u.endsWith("/checkout/preferences")) return J({ id: "pref-1", init_point: "https://www.mercadopago.com.pe/checkout/v1/redirect?pref_id=pref-1" }, 201);
      if (u.includes("/v1/payments/")) { const ref = calls.find((c) => c.p === "mp" && c.body && c.body.external_reference).body.external_reference;
        const p = { id: 555, status: state.mp, external_reference: ref, transaction_amount: state.mpAmount ?? calls.find((c) => c.body && c.body.items).body.items[0].unit_price, currency_id: "PEN" };
        return J(u.includes("/search") ? { results: [p] } : p); }
    }
    return fetch(url, init);
  };
  const app = createApp({ repo: {}, providers: {}, cfg, db, fetchImpl });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const adm = (await (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json()).token;
  const order = async (method_id, country = "RU", tid = 111) => { const r = await call("/api/bot/orders", { method: "POST", headers: { "x-service-key": SVC }, body: { plan_id: "mensual", country, method_id, client: { name: "Iván", telegram_id: tid }, source: "telegram" } }); return { status: r.status, ...(await r.json()) }; };
  return { db, cfg, calls, state, call, adm, order };
}

test("pasarelas: claves desde el panel (cifradas), sin claves no se ofrecen", async (t) => {
  const s = await boot(t);
  assert.equal((await s.order("cm")).status, 400, "sin claves no se puede pagar con Cryptomus");
  const v = await (await s.call("/api/gateways/cryptomus", { method: "PUT", token: s.adm, body: { merchant: CM.merchant, api_key: CM.apiKey } })).json();
  assert.equal(v.cryptomus.has_api_key, true); assert.equal(v.ready.cryptomus, true); assert.equal(v.cryptomus.webhook_url, "https://vpn.carlosvm.me/api/webhooks/cryptomus");
  const raw = await s.db.collection("settings").findOne({ id: "gateways" });
  assert.ok(!JSON.stringify(raw).includes(CM.apiKey), "la clave no se guarda en claro");
  assert.ok(!JSON.stringify(await (await s.call("/api/gateways", { token: s.adm })).json()).includes(CM.apiKey), "ni vuelve al panel");
  assert.equal((await s.call("/api/gateways/cryptomus", { method: "PUT", token: s.adm, body: { merchant: "no-es-uuid" } })).status, 400);
});

test("Cryptomus: factura firmada, el aviso solo dispara la consulta y se confirma si está pagado", async (t) => {
  const s = await boot(t);
  await s.call("/api/gateways/cryptomus", { method: "PUT", token: s.adm, body: { merchant: CM.merchant, api_key: CM.apiKey } });
  const o = await s.order("cm");
  assert.equal(o.status, 201); assert.equal(o.order.payment_url, "https://pay.cryptomus.com/pay/cm-uuid-1"); assert.equal(o.order.amount, 5); assert.equal(o.order.currency, "USD");
  const inv = s.calls.find((c) => c.u.endsWith("/v1/payment"));
  const raw = JSON.stringify(inv.body);
  assert.equal(inv.headers.sign, crypto.createHash("md5").update(Buffer.from(raw).toString("base64") + CM.apiKey).digest("hex"));
  assert.equal(inv.body.amount, "5.00"); assert.equal(inv.body.url_callback, "https://vpn.carlosvm.me/api/webhooks/cryptomus");
  // Aviso "falso" (o anticipado): la consulta dice que no está pagado → no se confirma.
  let r = await s.call("/api/webhooks/cryptomus", { method: "POST", body: { order_id: o.order.id, status: "paid", sign: "x" } });
  assert.equal((await r.json()).ignored, "check");
  assert.equal((await s.db.collection("payments").findOne({ id: o.order.id })).state, "pending");
  s.state.cm = "paid";
  r = await s.call("/api/webhooks/cryptomus", { method: "POST", body: { order_id: o.order.id } });
  assert.equal((await r.json()).ok, true);
  const p = await s.db.collection("payments").findOne({ id: o.order.id });
  assert.equal(p.state, "paid"); assert.equal(p.confirmed_via, "cryptomus"); assert.equal(p.fulfillment, "done");
});

test("Binance Pay: orden firmada (HMAC-SHA512), aviso → consulta → confirmación y respuesta SUCCESS", async (t) => {
  const s = await boot(t);
  await s.call("/api/gateways/binancepay", { method: "PUT", token: s.adm, body: { api_key: BP.apiKey, secret: BP.secret } });
  const o = await s.order("bp");
  assert.equal(o.status, 201); assert.equal(o.order.payment_url, "https://pay.binance.com/checkout/777");
  const c = s.calls.find((x) => x.u.endsWith("/v3/order")), h = c.headers;
  assert.equal(h["BinancePay-Signature"], gw.binanceSign(BP.secret, h["BinancePay-Timestamp"], h["BinancePay-Nonce"], JSON.stringify(c.body)));
  assert.match(c.body.merchantTradeNo, /^[a-f0-9]{32}$/); assert.equal(c.body.currency, "USDT"); assert.equal(c.body.orderAmount, 5);
  s.state.bp = "PAID";
  const r = await s.call("/api/webhooks/binancepay", { method: "POST", body: { bizType: "PAY", bizStatus: "PAY_SUCCESS", data: JSON.stringify({ merchantTradeNo: c.body.merchantTradeNo }) } });
  assert.deepEqual(await r.json(), { returnCode: "SUCCESS", returnMessage: null });
  assert.equal((await s.db.collection("payments").findOne({ id: o.order.id })).state, "paid");
});

test("Bybit Pay: orden firmada (HMAC-SHA256), aviso → consulta → confirmación y respuesta «success»", async (t) => {
  const s = await boot(t);
  assert.equal((await s.call("/api/gateways/bybitpay", { method: "PUT", token: s.adm, body: { ...BY, merchant_id: "abc" } })).status, 400, "merchant ID numérico");
  const v = await (await s.call("/api/gateways/bybitpay", { method: "PUT", token: s.adm, body: BY })).json();
  assert.equal(v.ready.bybitpay, true); assert.equal(v.bybitpay.merchant_id, BY.merchant_id); assert.equal(v.bybitpay.has_secret, true);
  assert.ok(!JSON.stringify(v).includes(BY.secret));
  const o = await s.order("by");
  assert.equal(o.status, 201); assert.equal(o.order.payment_url, "https://pay.bybit.com/checkout/PAY1"); assert.equal(o.order.amount, 5);
  const c = s.calls.find((x) => x.u.endsWith("/create_pay")), h = c.headers;
  assert.equal(h["X-BAPI-SIGN"], gw.bybitSign(BY.secret, h["X-BAPI-TIMESTAMP"], BY.api_key, h["X-BAPI-RECV-WINDOW"], JSON.stringify(c.body)));
  assert.equal(c.body.merchantId, BY.merchant_id); assert.equal(c.body.orderAmount, "5.00"); assert.equal(c.body.currency, "USDT"); assert.equal(c.body.currencyType, "crypto");
  assert.equal(c.body.webhookUrl, "https://vpn.carlosvm.me/api/webhooks/bybitpay"); assert.match(c.body.merchantTradeNo, /^[a-f0-9]{32}$/);
  // Aviso antes de pagar: la consulta dice INIT → no se confirma.
  let r = await s.call("/api/webhooks/bybitpay", { method: "POST", body: { status: "PAY_SUCCESS", merchantTradeNo: c.body.merchantTradeNo } });
  assert.equal(await r.text(), "success");
  assert.equal((await s.db.collection("payments").findOne({ id: o.order.id })).state, "pending");
  const q = s.calls.find((x) => x.u.includes("/pay_result?"));
  assert.equal(q.headers["X-BAPI-SIGN"], gw.bybitSign(BY.secret, q.headers["X-BAPI-TIMESTAMP"], BY.api_key, "5000", new URL(q.u).search.slice(1)));
  // Pagado por menos: no se confirma.
  s.state.by = "PAY_SUCCESS"; s.state.byAmount = "1.00";
  await s.call("/api/webhooks/bybitpay", { method: "POST", body: { data: { order: { merchantTradeNo: c.body.merchantTradeNo } } } });
  assert.equal((await s.db.collection("payments").findOne({ id: o.order.id })).state, "pending");
  s.state.byAmount = null;
  r = await s.call("/api/webhooks/bybitpay", { method: "POST", body: { merchantTradeNo: c.body.merchantTradeNo } });
  assert.equal(await r.text(), "success");
  const p = await s.db.collection("payments").findOne({ id: o.order.id });
  assert.equal(p.state, "paid"); assert.equal(p.confirmed_via, "bybitpay"); assert.equal(p.gateway_ref, "PAY1");
});

test("Mercado Pago: precio en PEN con el tipo de cambio de Finanzas, webhook de pago aprobado y control del importe", async (t) => {
  const s = await boot(t);
  await s.call("/api/gateways/mercadopago", { method: "PUT", token: s.adm, body: { access_token: MP.token, currency: "PEN" } });
  assert.equal((await s.order("mp")).status, 400, "sin precio en PEN ni tipo de cambio");
  await fin.addRate(s.db, { date: "2026-01-01", currency: "PEN", per_usd: 3.75 });
  await fin.addRate(s.db, { date: "2026-01-01", currency: "RUB", per_usd: 90 });
  const o = await s.order("mp", "RU"); // 450 RUB = 5 USD = 18.75 PEN → 18.8
  assert.equal(o.status, 201); assert.equal(o.order.amount, 18.8); assert.equal(o.order.currency, "PEN");
  const pref = s.calls.find((x) => x.u.endsWith("/checkout/preferences"));
  assert.equal(pref.body.external_reference, o.order.id); assert.equal(pref.body.items[0].currency_id, "PEN"); assert.equal(pref.headers.authorization, `Bearer ${MP.token}`);
  assert.equal(pref.body.back_urls.success, `https://mivpn.carlosvm.me/pedido/${o.order.id}`);
  // Aprobado pero por menos: no se confirma.
  s.state.mp = "approved"; s.state.mpAmount = 1;
  let r = await s.call("/api/webhooks/mercadopago?type=payment&data.id=555", { method: "POST", body: { type: "payment", data: { id: "555" } } });
  assert.equal((await r.json()).ignored, "amount_mismatch");
  s.state.mpAmount = null;
  r = await s.call("/api/webhooks/mercadopago?type=payment&data.id=555", { method: "POST", body: { type: "payment", data: { id: "555" } } });
  assert.equal((await r.json()).ok, true);
  assert.equal((await s.db.collection("payments").findOne({ id: o.order.id })).state, "paid");
});

test("si el aviso no llega, el pedido se revisa en la pasarela al consultarlo", async (t) => {
  const s = await boot(t);
  await s.call("/api/gateways/cryptomus", { method: "PUT", token: s.adm, body: { merchant: CM.merchant, api_key: CM.apiKey } });
  const o = await s.order("cm");
  s.state.cm = "paid_over";
  const r = await s.call(`/api/bot/orders/${o.order.id}`, { headers: { "x-service-key": SVC } });
  assert.equal((await r.json()).order.state, "paid");
  assert.equal((await (await s.call(`/api/payments/${o.order.id}/gateway-check`, { method: "POST", token: s.adm })).json()).status, "not_applicable", "ya pagado");
});

test("pasarela cripto con un plan sin precio en USD: se convierte con el tipo de cambio de Finanzas", async (t) => {
  const s = await boot(t);
  await s.call("/api/gateways/cryptomus", { method: "PUT", token: s.adm, body: { merchant: CM.merchant, api_key: CM.apiKey } });
  await s.db.collection("plans").updateOne({ id: "mensual" }, { $set: { price: { amount: 150, currency: "RUB" }, country_prices: [{ country: "RU", amount: 150, currency: "RUB" }] } });
  const sin = await s.order("cm");
  assert.equal(sin.status, 400); assert.match(sin.message || sin.error || "", /tipo de cambio RUB→USD/);
  await fin.addRate(s.db, { date: "2026-01-01", currency: "RUB", per_usd: 80 });
  const o = await s.order("cm");
  assert.equal(o.status, 201); assert.equal(o.order.currency, "USD"); assert.equal(o.order.amount, 1.88, "150 / 80 = 1.875 → 1.88");
});
