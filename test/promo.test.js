const test = require("node:test");
const assert = require("node:assert/strict");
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
const promo = require("../src/promo");

const SVC = "s".repeat(40), PW = "una-clave-larga-123", DAY = 864e5;
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", shopUrl: "https://vpnshop.carlosvm.me", botUrl: "https://t.me/carlosvpn_bot", defaultLocale: "es",
    sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), paymentHoldHours: 24, serviceKey: SVC, graceDays: 3 };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "ayuda@test.com", password: PW, role: "assistant" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, cfg, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "PE", amount: 20, currency: "PEN" }] });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321" }, countries: ["PE"], active: true });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const bot = (path, opts = {}) => call(path, { ...opts, headers: { "x-service-key": SVC, ...(opts.headers || {}) } });
  const adm = await login("admin@test.com");
  const order = async (tid, b = {}) => { const r = await bot("/api/bot/orders", { method: "POST", body: { plan_id: "mensual", country: "PE", method_id: "yape", client: { name: `C${tid}`, telegram_id: tid }, source: "telegram", ...b } }); const j = await r.json(); return { status: r.status, ...j }; };
  const pay = async (id) => (await call(`/api/payments/${id}/confirm`, { method: "POST", token: adm })).json();
  const reg = (tid, extra = {}) => bot("/api/bot/register", { method: "POST", body: { telegram_id: tid, name: `C${tid}`, country: "PE", lang: "es", tc: true, ...extra } });
  return { db, cfg, call, bot, adm, order, pay, reg, help: await login("ayuda@test.com") };
}

test("cupones: descuento al crear la orden, el uso cuenta al pagar, límites y permisos", async (t) => {
  const s = await boot(t);
  const j = (r) => r.json();
  assert.equal((await s.call("/api/promo/coupons", { token: s.help })).status, 403, "el Asistente no gestiona promociones");
  const c = await j(await s.call("/api/promo/coupons", { method: "POST", token: s.adm, body: { code: "verano25", kind: "percent", value: 25, max_uses: 2, per_client: 1 } }));
  assert.equal(c.code, "VERANO25");
  assert.equal((await s.call("/api/promo/coupons", { method: "POST", token: s.adm, body: { code: "VERANO25", kind: "percent", value: 5 } })).status, 400, "código repetido");
  assert.equal((await s.call("/api/promo/coupons", { method: "POST", token: s.adm, body: { code: "X1", kind: "percent", value: 95 } })).status, 400);
  // Validación previa (bot) y orden con el cupón: 20 PEN − 25 % = 15 PEN.
  await s.reg(111);
  const chk = await s.bot("/api/bot/coupon/check", { method: "POST", body: { telegram_id: 111, code: "verano25", plan_id: "mensual" } });
  assert.equal(chk.status, 200); assert.equal((await chk.json()).value, 25);
  assert.equal((await s.bot("/api/bot/coupon/check", { method: "POST", body: { telegram_id: 111, code: "NOEXISTE" } })).status, 400);
  const o = await s.order(111, { coupon: "verano25" });
  assert.equal(o.status, 201); assert.equal(o.order.amount, 15); assert.equal(o.order.list_amount, 20); assert.equal(o.order.discount.code, "VERANO25");
  assert.equal((await s.order(112, { coupon: "MAL" })).status, 400, "un cupón inválido no crea la orden");
  // Sin pagar no se gasta; al pagar, sí (una vez).
  assert.equal((await s.db.collection("coupons").findOne({ code: "VERANO25" })).uses, 0);
  await s.pay(o.order.id);
  assert.equal((await s.db.collection("coupons").findOne({ code: "VERANO25" })).uses, 1);
  assert.equal((await s.order(111, { coupon: "VERANO25", renew_mode: "new" })).status, 400, "1 uso por cliente");
  const o2 = await s.order(113, { coupon: "VERANO25" }); await s.pay(o2.order.id);
  assert.equal((await s.order(114, { coupon: "VERANO25" })).status, 400, "agotado (2 usos)");
  assert.equal((await s.call(`/api/promo/coupons/${c.id}`, { method: "DELETE", token: s.adm })).status, 400, "usado: solo desactivar");
  const st = await j(await s.call("/api/promo/stats", { token: s.adm }));
  assert.equal(st.coupons.redeemed, 2); assert.equal(st.coupons.discount_by_currency.PEN, 10);
});

test("oferta de renovación: cupón personal N días antes, aviso al cliente y se aplica solo al renovar", async (t) => {
  const s = await boot(t);
  await s.reg(222);
  const o = await s.order(222); await s.pay(o.order.id);
  const sub = await s.db.collection("subscriptions").findOne({ client_id: o.order ? (await s.db.collection("payments").findOne({ id: o.order.id })).client_id : null });
  const exp = Date.parse(sub.expires_at);
  assert.equal(await promo.runRenewalOffers(s.db, s.cfg, { now: exp - 10 * DAY }), 0, "aún lejos");
  assert.equal(await promo.runRenewalOffers(s.db, s.cfg, { now: exp - 2 * DAY }), 1);
  assert.equal(await promo.runRenewalOffers(s.db, s.cfg, { now: exp - 1 * DAY }), 0, "una sola oferta por vencimiento");
  const cp = await s.db.collection("coupons").findOne({ origin: "renewal" });
  assert.equal(cp.value, 10); assert.equal(cp.client_id, sub.client_id);
  const msg = await s.db.collection("outbox").findOne({ key: `renew_offer|renewal|${sub.id}|${sub.expires_at}|telegram` });
  assert.match(msg.text, new RegExp(cp.code)); assert.match(msg.text, /10%/);
  // Compra nueva: no aplica (es para renovar). Renovación: −10 % sin escribir el código.
  assert.equal((await s.order(222, { renew_mode: "new" })).order.amount, 20);
  const ren = await s.order(222, { renew_mode: "keep", subscription_id: sub.id });
  assert.equal(ren.order.amount, 18); assert.equal(ren.order.discount.origin, "renewal");
  await s.pay(ren.order.id);
  assert.equal((await s.db.collection("coupons").findOne({ id: cp.id })).uses, 1);
  // Desactivada: no hay ofertas.
  await s.call("/api/promo/settings", { method: "PUT", token: s.adm, body: { renewal: { enabled: false } } });
  assert.equal(await promo.runRenewalOffers(s.db, s.cfg, { now: Date.parse((await s.db.collection("subscriptions").findOne({ id: sub.id })).expires_at) - DAY }), 0);
});

test("referidos: código, descuento del invitado en su primera compra y días gratis para quien invita", async (t) => {
  const s = await boot(t);
  const j = (r) => r.json();
  // Ana (cliente con VPN) invita a Beto.
  await s.reg(301); const oa = await s.order(301); await s.pay(oa.order.id);
  const ana = await s.db.collection("clients").findOne({ telegram_id: 301 });
  const subA = await s.db.collection("subscriptions").findOne({ client_id: ana.id }), expA = subA.expires_at;
  const info = await j(await s.bot("/api/bot/referral?telegram_id=301"));
  assert.match(info.code, /^[A-Z0-9]{6}$/); assert.equal(info.links.telegram, `https://t.me/carlosvpn_bot?start=ref_${info.code}`); assert.equal(info.links.shop, `https://vpnshop.carlosvm.me/?ref=${info.code}`);
  assert.equal((await j(await s.bot("/api/bot/referral?telegram_id=301"))).code, info.code, "el código no cambia");
  await s.reg(302, { ref: `ref_${info.code}` });
  const beto = await s.db.collection("clients").findOne({ telegram_id: 302 });
  assert.equal(beto.referred_by, ana.id);
  assert.equal((await j(await s.bot("/api/bot/referral/attach", { method: "POST", body: { telegram_id: 301, code: info.code } }))).reason, "self");
  // Primera compra de Beto: −10 %. Al pagarla, Ana gana 7 días.
  const ob = await s.order(302);
  assert.equal(ob.order.amount, 18); assert.equal(ob.order.discount.origin, "referral");
  await s.pay(ob.order.id);
  const after = await s.db.collection("subscriptions").findOne({ id: subA.id });
  assert.equal(Math.round((Date.parse(after.expires_at) - Date.parse(expA)) / DAY), 7);
  assert.ok(await s.db.collection("outbox").findOne({ client_id: ana.id, kind: "plain" }), "Ana recibe el aviso del premio");
  // Segunda compra de Beto: sin descuento ni más premio.
  const ob2 = await s.order(302, { renew_mode: "new" });
  assert.equal(ob2.order.amount, 20); await s.pay(ob2.order.id);
  assert.equal((await s.db.collection("referrals").find({}).toArray()).length, 1);
  // Carla invita sin tener VPN: los días quedan a favor y se suman en su compra.
  await s.reg(303); const carla = await s.db.collection("clients").findOne({ telegram_id: 303 });
  const code = await promo.refCode(s.db, carla.id);
  await s.reg(304, { ref: code }); const od = await s.order(304); await s.pay(od.order.id);
  assert.equal((await s.db.collection("clients").findOne({ id: carla.id })).ref_credit_days, 7);
  const oc = await s.order(303); await s.pay(oc.order.id);
  const subC = await s.db.collection("subscriptions").findOne({ client_id: carla.id });
  assert.equal(Math.round((Date.parse(subC.expires_at) - Date.now()) / DAY), 37, "30 del plan + 7 a favor");
  assert.equal((await s.db.collection("clients").findOne({ id: carla.id })).ref_credit_days, 0);
  const st = await j(await s.call("/api/promo/stats", { token: s.adm }));
  assert.equal(st.referral.converted, 2); assert.equal(st.referral.days_given, 14);
  assert.equal((await j(await s.call("/api/promo/referrals", { token: s.adm }))).rewarded.length, 2);
});
