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
const gateways = require("../src/payments/gateways");
const rolesSvc = require("../src/auth/roles");

const KEY = "ab".repeat(32);
const SVC = "s".repeat(40);
const NP_SECRET = "np-ipn-secret", CB_TOKEN = "12345:cryptobot-token";
const PW = "una-clave-larga-123";
const BASE_CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY, paymentHoldHours: 24 };
const GW_CFG = { serviceKey: SVC, nowpayments: { apiKey: "np-key", ipnSecret: NP_SECRET }, cryptobot: { token: CB_TOKEN } };

// Entorno completo: panel Remnawave falso, pasarelas falsas, país/plan/métodos de ejemplo y los tres roles.
async function boot(t, cfgOver = GW_CFG) {
  const cfg = { ...BASE_CFG, ...cfgOver };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email, password: PW, role });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, cfg, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual", en: "Monthly" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "PE", amount: 18, currency: "PEN" }, { country: "RU", amount: 450, currency: "RUB" }] });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321", holder: "Carlos V." }, countries: ["PE"], active: true });
  await methods.createMethod(db, { id: "usdt", type: "crypto_wallet", names: { es: "USDT TRC-20" }, details: { account: "TXyz123", network: "TRC-20", currency: "USDT" }, active: true });
  await methods.createMethod(db, { id: "np", type: "nowpayments", names: { es: "Cripto (NOWPayments)" }, active: true });
  await methods.createMethod(db, { id: "cb", type: "cryptobot", names: { es: "CryptoBot" }, active: true });
  const gw = []; // llamadas a las pasarelas falsas
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://api.nowpayments.io/v1/invoice")) { gw.push({ provider: "np", body: JSON.parse(init.body), headers: init.headers }); return new Response(JSON.stringify({ id: `np-${gw.length}`, invoice_url: "https://nowpayments.io/payment/?iid=1" }), { status: 200 }); }
    if (u.startsWith("https://pay.crypt.bot/api/createInvoice")) { gw.push({ provider: "cb", body: JSON.parse(init.body), headers: init.headers }); return new Response(JSON.stringify({ ok: true, result: { invoice_id: 9000 + gw.length, bot_invoice_url: "https://t.me/CryptoBot?start=IV1" } }), { status: 200 }); }
    return fetch(url, init);
  };
  const app = createApp({ repo: {}, providers: {}, cfg, db, fetchImpl });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const raw = (path, init) => fetch(base + path, init); // sin tocar el cuerpo: los webhooks firman los bytes exactos
  const bot = (path, opts = {}) => call(path, { ...opts, headers: { "x-service-key": SVC, ...(opts.headers || {}) } });
  const order = async (b) => (await bot("/api/bot/orders", { method: "POST", body: { plan_id: "mensual", country: "PE", method_id: "yape", client: { name: "Juan", telegram_id: 111 }, source: "telegram", ...b } }));
  return { db, cfg, stub, gw, call, raw, login, bot, order, base };
}

const np = (body) => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "x-nowpayments-sig": gateways.nowpaymentsSignature(NP_SECRET, body) } });
const cbHook = (body, token = CB_TOKEN) => { const raw = JSON.stringify(body); return { method: "POST", body: raw, headers: { "content-type": "application/json", "crypto-pay-api-signature": gateways.cryptobotSignature(token, Buffer.from(raw)) } }; };

test("países: catálogo mundial, seed idempotente que respeta lo editado, y permisos", async (t) => {
  const s = await boot(t);
  const all = await countries.listCountries(s.db);
  assert.ok(all.length >= 240, `países: ${all.length}`);
  for (const code of ["PE", "RU", "US", "CN", "IN", "BD", "SA", "ES"]) assert.ok(all.find((c) => c.code === code && c.active), code);
  assert.equal(all.find((c) => c.code === "PE").currency, "PEN");
  const adm = await s.login("admin@test.com"), mgr = await s.login("gerente@test.com"), sup = await s.login("soporte@test.com");
  assert.equal((await s.call("/api/countries/PE", { method: "PATCH", token: mgr, body: { active: false } })).status, 403, "el gerente solo ve países");
  assert.equal((await s.call("/api/countries", { token: sup })).status, 403);
  assert.equal((await s.call("/api/countries/PE", { method: "PATCH", token: adm, body: { active: false, currency: "usd" } })).status, 200);
  assert.equal(await countries.seedCountries(s.db), 0, "segunda ejecución no agrega nada");
  const pe = await countries.getCountry(s.db, "PE");
  assert.equal(pe.active, false); assert.equal(pe.currency, "USD", "lo editado no se pisa");
  assert.equal((await s.call("/api/countries/PE", { method: "PATCH", token: adm, body: { currency: "ZZZ" } })).status, 400);
  assert.equal((await s.call("/api/countries/XX", { method: "PATCH", token: adm, body: { active: true } })).status, 400);
  const r = await s.order({});
  assert.equal(r.status, 400, "país desactivado: no se vende");
  assert.match((await r.json()).message, /No vendemos/);
  const list = await (await s.call("/api/countries?q=peru", { token: adm })).json();
  assert.ok(list.countries.some((c) => c.code === "PE") && list.currencies.includes("PEN"));
});

test("métodos de pago: validación, permisos, y las pasarelas sin claves no se ofrecen", async (t) => {
  const s = await boot(t);
  const adm = await s.login("admin@test.com"), mgr = await s.login("gerente@test.com");
  const mk = (b, token = adm) => s.call("/api/payment-methods", { method: "POST", token, body: b });
  assert.equal((await mk({ id: "x1", type: "bank_transfer", names: { es: "Banco" } }, mgr)).status, 403);
  for (const [b, re] of [
    [{ id: "x1", type: "bank_transfer", names: { es: "Banco" } }, /details\.account/],
    [{ id: "x1", type: "paypal", names: { es: "P" } }, /type/],
    [{ id: "X 1", type: "cash", names: { es: "P" } }, /id inválido/],
    [{ id: "x1", type: "cash", names: { es: "P" }, details: { account: "a" }, countries: ["PERU"] }, /countries/],
    [{ id: "x1", type: "cash", names: { es: "P" }, details: { account: "a", qr_url: "http://x" } }, /qr_url/],
    [{ id: "yape", type: "cash", names: { es: "P" }, details: { account: "a" } }, /Ya existe/],
  ]) { const x = await mk(b); assert.equal(x.status, 400, JSON.stringify(b)); assert.match((await x.json()).message, re); }
  const ok = await mk({ id: "banco-pe", type: "bank_transfer", names: { es: "BCP", en: "BCP" }, details: { account: "193-1234567-0-12", holder: "Carlos", bank: "BCP" }, countries: ["pe", "PE", "CO"], active: true });
  assert.equal(ok.status, 201);
  assert.deepEqual((await ok.json()).method.countries, ["PE", "CO"]);
  assert.equal((await s.call("/api/payment-methods/banco-pe", { method: "PATCH", token: adm, body: { type: "cash" } })).status, 400, "el tipo no cambia");
  assert.equal((await s.call("/api/payment-methods/banco-pe", { method: "PATCH", token: adm, body: { details: { account: "" } } })).status, 400);
  const list = await (await s.call("/api/payment-methods", { token: adm })).json();
  assert.deepEqual(list.gateways, { nowpayments: true, cryptobot: true, cryptomus: false, binancepay: false, bybitpay: false, mercadopago: false });
  // sin claves en el entorno, las pasarelas desaparecen del catálogo
  const bare = await boot(t, { serviceKey: SVC });
  const cat = await (await bare.bot("/api/bot/catalog?country=PE")).json();
  assert.deepEqual(cat.methods.map((m) => m.id).sort(), ["usdt", "yape"]);
  assert.deepEqual((await (await bare.call("/api/payment-methods", { token: await bare.login("admin@test.com") })).json()).gateways, { nowpayments: false, cryptobot: false, cryptomus: false, binancepay: false, bybitpay: false, mercadopago: false });
  const r = await bare.order({ method_id: "np" });
  assert.equal(r.status, 400); assert.match((await r.json()).message, /no está configurado/);
  // borrar: bloqueado si ya tiene pagos
  assert.equal((await s.order({})).status, 201);
  const del = await s.call("/api/payment-methods/yape", { method: "DELETE", token: adm });
  assert.equal(del.status, 400); assert.match((await del.json()).message, /desactívalo/);
  assert.equal((await s.call("/api/payment-methods/banco-pe", { method: "DELETE", token: adm })).status, 200);
});

test("API de bots: sin clave 404, clave incorrecta 401, y catálogo por país con precio y métodos propios", async (t) => {
  const s = await boot(t);
  const off = await boot(t, { serviceKey: "" });
  assert.equal((await off.call("/api/bot/catalog?country=PE", { headers: { "x-service-key": SVC } })).status, 404, "sin BOT_API_KEY no existe");
  const short = await boot(t, { serviceKey: "corta" });
  assert.equal((await short.call("/api/bot/catalog?country=PE", { headers: { "x-service-key": "corta" } })).status, 404, "clave de menos de 32 caracteres: deshabilitado");
  assert.equal((await s.call("/api/bot/catalog?country=PE")).status, 401);
  assert.equal((await s.call("/api/bot/catalog?country=PE", { headers: { "x-service-key": "x".repeat(40) } })).status, 401);
  assert.equal((await s.bot("/api/bot/catalog?country=PERU")).status, 400);
  const pe = await (await s.bot("/api/bot/catalog?country=PE&lang=en")).json();
  assert.equal(pe.plans.length, 1);
  assert.equal(pe.plans[0].name, "Monthly");
  assert.deepEqual(pe.plans[0].price, { amount: 18, currency: "PEN" });
  assert.deepEqual(pe.plans[0].price_usd, { amount: 5, currency: "USD" });
  assert.deepEqual(pe.methods.map((m) => m.id).sort(), ["cb", "np", "usdt", "yape"]);
  const ru = await (await s.bot("/api/bot/catalog?country=RU")).json();
  assert.deepEqual(ru.plans[0].price, { amount: 450, currency: "RUB" });
  assert.ok(!ru.methods.some((m) => m.id === "yape"), "Yape es solo de Perú");
  const co = await (await s.bot("/api/bot/catalog?country=CO")).json();
  assert.deepEqual(co.plans[0].price, { amount: 5, currency: "USD" }, "sin precio de país: base");
  // plan oculto o sin precio no aparece
  await plans.updatePlan(s.db, "mensual", { visible: false });
  assert.equal((await (await s.bot("/api/bot/catalog?country=PE")).json()).plans.length, 0);
});

test("flujo manual completo: orden → aviso de pago → confirmación del admin → alta automática en el panel", async (t) => {
  const s = await boot(t);
  const created = await s.order({});
  assert.equal(created.status, 201);
  const o = (await created.json()).order;
  assert.equal(o.state, "pending"); assert.equal(o.amount, 18); assert.equal(o.currency, "PEN");
  assert.equal(o.method.details.account, "987654321"); assert.equal(o.subscription_url, null); assert.equal(o.payment_url, null);
  assert.equal(s.stub.users.size, 0, "nada se entrega antes de pagar");
  // el cliente se creó por su contacto y se reutiliza
  assert.equal((await s.db.collection("clients").find({}).toArray()).length, 1);
  assert.equal((await s.order({})).status, 201);
  assert.equal((await s.db.collection("clients").find({}).toArray()).length, 1, "mismo telegram_id → mismo cliente");
  // avisar sin datos falla; con referencia pasa a "verifying"
  assert.equal((await s.bot(`/api/bot/orders/${o.id}/report`, { method: "POST", body: {} })).status, 400);
  const rep = await (await s.bot(`/api/bot/orders/${o.id}/report`, { method: "POST", body: { reference: "OP-884411" } })).json();
  assert.equal(rep.order.state, "verifying"); assert.equal(rep.order.reference, "OP-884411");
  const adm = await s.login("admin@test.com"), sup = await s.login("soporte@test.com");
  assert.equal((await s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: sup })).status, 403, "soporte solo consulta");
  assert.equal((await s.call("/api/payments", { token: sup })).status, 200);
  const conf = await s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: adm });
  assert.equal(conf.status, 200);
  const cj = await conf.json();
  assert.equal(cj.payment.state, "paid"); assert.equal(cj.payment.fulfillment, "done"); assert.equal(cj.fulfillment.ok, true);
  assert.equal(s.stub.users.size, 1, "se creó el usuario en el panel");
  const u = [...s.stub.users.values()][0];
  assert.equal(u.hwidDeviceLimit, 3); assert.equal(u.telegramId, 111);
  const sub = (await s.db.collection("subscriptions").find({}).toArray())[0];
  assert.equal(sub.client_id, (await s.db.collection("clients").find({}).toArray())[0].id, "la suscripción queda enlazada al cliente");
  assert.equal(sub.plan_id, "mensual");
  const client = (await s.db.collection("clients").find({}).toArray())[0];
  assert.equal(client.state, "activo"); assert.equal(client.pipeline_stage, "activo");
  const st = await (await s.bot(`/api/bot/orders/${o.id}`)).json();
  assert.equal(st.order.subscription_url, `https://vpn.carlosvm.me/s/${sub.sub_token}`);
  // confirmar de nuevo no entrega otra vez
  const again = await (await s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: adm })).json();
  assert.equal(again.fulfillment.skipped, true);
  assert.equal(s.stub.users.size, 1);
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 1);
  // la bitácora registra quién confirmó
  const log = await (await s.call("/api/audit", { token: adm })).json();
  assert.ok(log.entries.some((e) => e.action === "payment_confirm" && e.target === o.id));
  // un enlace de suscripción nunca viaja en el listado de órdenes
  assert.ok(!JSON.stringify(await (await s.call("/api/payments", { token: adm })).json()).includes(sub.sub_token));
});

test("confirmaciones simultáneas (admin + admin): el servicio se entrega UNA sola vez", async (t) => {
  const s = await boot(t);
  const o = (await (await s.order({})).json()).order;
  const adm = await s.login("admin@test.com");
  const rs = await Promise.all([1, 2, 3, 4].map(() => s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: adm })));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(s.stub.users.size, 1);
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 1);
  assert.equal((await s.db.collection("payments").findOne({ id: o.id })).states.filter((x) => x.state === "paid").length, 1);
});

test("rechazar: no se puede confirmar después, ni rechazar lo ya pagado", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const a = (await (await s.order({})).json()).order, b = (await (await s.order({})).json()).order;
  const rej = await s.call(`/api/payments/${a.id}/reject`, { method: "POST", token: adm, body: { reason: "No llegó el depósito" } });
  assert.equal(rej.status, 200); assert.equal((await rej.json()).payment.reject_reason, "No llegó el depósito");
  assert.equal((await s.call(`/api/payments/${a.id}/confirm`, { method: "POST", token: adm })).status, 400);
  assert.equal(s.stub.users.size, 0);
  assert.equal((await s.call(`/api/payments/${b.id}/confirm`, { method: "POST", token: adm })).status, 200);
  assert.equal((await s.call(`/api/payments/${b.id}/reject`, { method: "POST", token: adm })).status, 400, "ya pagada");
  const rep = await s.bot(`/api/bot/orders/${a.id}/report`, { method: "POST", body: { reference: "x" } });
  assert.equal(rep.status, 400, "no se puede avisar pago de una orden rechazada");
});

test("si el panel VPN falla tras el pago: queda pagado + entrega fallida, y se reintenta sin cobrar de nuevo", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o = (await (await s.order({})).json()).order;
  s.stub.setFailCreate(true);
  const conf = await (await s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: adm })).json();
  assert.equal(conf.payment.state, "paid"); assert.equal(conf.payment.fulfillment, "failed"); assert.equal(conf.fulfillment.ok, false);
  assert.ok(conf.payment.fulfillment_error);
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 0, "no quedó una suscripción a medias");
  assert.equal((await s.bot(`/api/bot/orders/${o.id}`).then((r) => r.json())).order.subscription_url, null);
  s.stub.setFailCreate(false);
  const retry = await (await s.call(`/api/payments/${o.id}/retry`, { method: "POST", token: adm })).json();
  assert.equal(retry.payment.fulfillment, "done"); assert.equal(s.stub.users.size, 1);
  assert.equal((await s.call(`/api/payments/${o.id}/retry`, { method: "POST", token: adm })).status, 200);
  assert.equal(s.stub.users.size, 1, "reintentar de nuevo no duplica");
  const pend = (await (await s.order({})).json()).order;
  assert.equal((await s.call(`/api/payments/${pend.id}/retry`, { method: "POST", token: adm })).status, 400, "solo órdenes pagadas");
});

test("renovación: una orden con subscription_id extiende la suscripción y la del panel, sin crear usuario nuevo", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order;
  await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const sub = (await s.db.collection("subscriptions").find({}).toArray())[0];
  const before = new Date(sub.expires_at).getTime();
  const r = await s.order({ subscription_id: sub.id });
  assert.equal(r.status, 201);
  const o2 = (await r.json()).order;
  s.stub.log.length = 0;
  await s.call(`/api/payments/${o2.id}/confirm`, { method: "POST", token: adm });
  assert.equal(s.stub.users.size, 1, "no se crea otro usuario");
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 1);
  const after = new Date((await s.db.collection("subscriptions").findOne({ id: sub.id })).expires_at).getTime();
  assert.ok(Math.abs(after - before - 30 * 864e5) < 5000, "suma 30 días");
  const pu = [...s.stub.users.values()][0];
  assert.ok(s.stub.log.some((l) => l.method === "PATCH" && l.url === "/api/users"), "se propagó al panel (vencimiento absoluto)");
  assert.equal(new Date(pu.expireAt).getTime(), new Date((await s.db.collection("subscriptions").findOne({ id: sub.id })).expires_at).getTime() + (s.cfg ? s.cfg.graceDays || 0 : 0) * 864e5, "el panel queda en vencimiento real + gracia");
  // una suscripción de otro cliente no se puede renovar
  const other = await s.order({ client: { name: "Ana", telegram_id: 222 }, subscription_id: sub.id });
  assert.equal(other.status, 400); assert.match((await other.json()).message, /no pertenece/);
});

test("modo \"replace\": se crea una suscripción nueva, la anterior queda revocada (aquí y en el panel) y no se puede reactivar ni extender", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order;
  await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const A = (await s.db.collection("subscriptions").find({}).toArray())[0];
  const r = await s.order({ subscription_id: A.id, renew_mode: "replace" }); assert.equal(r.status, 201);
  const o2 = (await r.json()).order; assert.equal(o2.renew_mode, "replace"); assert.equal(o2.replaces_subscription_id, A.id);
  s.stub.log.length = 0;
  const conf = await (await s.call(`/api/payments/${o2.id}/confirm`, { method: "POST", token: adm })).json();
  assert.equal(conf.payment.fulfillment, "done");
  const subs = await s.db.collection("subscriptions").find({}).toArray();
  assert.equal(subs.length, 2); const B = subs.find((x) => x.id !== A.id);
  assert.notEqual(B.sub_token, A.sub_token); assert.equal(B.client_id, A.client_id, "la nueva queda ligada al mismo cliente");
  const listed = (await (await s.call("/api/subscriptions", { token: adm })).json()).subscriptions;
  assert.ok(listed.every((x) => x.client_id === A.client_id), "la API de suscripciones expone client_id (el panel lo usa para ofrecer renovar)");
  assert.equal(listed.find((x) => x.id === A.id).status, "revoked");
  // los días que le quedaban a la anterior (30 del primer pago) se suman a los 30 de la nueva: ~60
  const dayz = (x) => (new Date(x.expires_at).getTime() - Date.now()) / 864e5;
  assert.ok(Math.abs(dayz(B) - 60) < 1.1, `la nueva trae plan + restantes: ${dayz(B)}`);
  assert.equal(conf.payment.carryover_days, 30); assert.equal((await (await s.bot(`/api/bot/orders/${o2.id}`)).json()).order.carryover_days, 30);
  const newUser = [...s.stub.users.values()].find((u) => u.id !== 1);
  assert.ok(Math.abs(new Date(newUser.expireAt) - new Date(B.expires_at)) < 1000, "el panel recibe el mismo vencimiento (no solo la base de datos)");
  const oldA = subs.find((x) => x.id === A.id);
  assert.deepEqual([oldA.status, oldA.replaced_by], ["revoked", B.id]);
  assert.ok(s.stub.log.some((l) => /\/actions\/disable$/.test(l.url)), "el usuario anterior se desactivó en el panel");
  assert.ok(s.stub.log.some((l) => /\/actions\/revoke$/.test(l.url)), "y su enlace directo se rotó");
  assert.equal(s.stub.users.size, 2);
  const view = (await (await s.bot(`/api/bot/orders/${o2.id}`)).json()).order;
  assert.equal(view.subscription_url, `https://vpn.carlosvm.me/s/${B.sub_token}`, "el cliente recibe el enlace NUEVO");
  assert.ok(!JSON.stringify(view).includes(A.sub_token));
  await assert.rejects(ops.extendSubscription(s.db, A.id, 30), /revocada/);
  await assert.rejects(ops.setStatusById(s.db, A.id, "active"), /revocada/);
  await assert.rejects(ops.setSubscriptionStatus(s.db, A.sub_token, "active"), /revocada/);
  assert.equal((await s.call(`/api/subscriptions/${A.id}/resume`, { method: "POST", token: adm })).status, 400);
  const again = await s.order({ subscription_id: A.id, renew_mode: "keep" }); assert.equal(again.status, 400); assert.match((await again.json()).message, /revocada/);
});

test("replace: si la suscripción anterior ya venció, no se traslada nada (solo los días del plan)", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order; await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const A = (await s.db.collection("subscriptions").find({}).toArray())[0];
  await s.db.collection("subscriptions").updateOne({ id: A.id }, { $set: { expires_at: new Date(Date.now() - 5 * 864e5).toISOString() } });
  const o2 = (await (await s.order({ subscription_id: A.id, renew_mode: "replace" })).json()).order;
  const conf = await (await s.call(`/api/payments/${o2.id}/confirm`, { method: "POST", token: adm })).json();
  assert.equal(conf.payment.carryover_days, 0);
  const B = (await s.db.collection("subscriptions").find({}).toArray()).find((x) => x.id !== A.id);
  assert.ok(Math.abs((new Date(B.expires_at) - Date.now()) / 864e5 - 30) < 1.1, "solo 30 días");
});

test("modo \"keep\" explícito, y el modo \"new\" crea una suscripción más sin tocar las existentes", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order; await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const A = (await s.db.collection("subscriptions").find({}).toArray())[0];
  const k = (await (await s.order({ subscription_id: A.id, renew_mode: "keep" })).json()).order; assert.equal(k.renew_mode, "keep");
  await s.call(`/api/payments/${k.id}/confirm`, { method: "POST", token: adm });
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 1, "keep no crea otra");
  const n = (await (await s.order({ renew_mode: "new" })).json()).order; assert.equal(n.renew_mode, "new");
  await s.call(`/api/payments/${n.id}/confirm`, { method: "POST", token: adm });
  const all = await s.db.collection("subscriptions").find({}).toArray();
  assert.equal(all.length, 2); assert.ok(all.every((x) => x.status === "active"), "ninguna se revoca");
});

test("modos: validaciones (sin subscription_id, mezcla, modo inválido, suscripción ajena)", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order; await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const A = (await s.db.collection("subscriptions").find({}).toArray())[0];
  for (const [b, why] of [[{ renew_mode: "replace" }, "replace sin suscripción"], [{ renew_mode: "keep" }, "keep sin suscripción"], [{ renew_mode: "new", subscription_id: A.id }, "new con suscripción"], [{ renew_mode: "otro", subscription_id: A.id }, "modo inválido"], [{ renew_mode: "replace", subscription_id: A.id, client: { name: "Ana", telegram_id: 222 } }, "ajena"]]) {
    assert.equal((await s.order(b)).status, 400, why);
  }
  assert.equal((await s.db.collection("payments").find({}).toArray()).length, 1, "ninguna orden inválida se guardó");
});

test("replace: si el panel de la suscripción anterior falla, la nueva NO se duplica al reintentar", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order; await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const A = (await s.db.collection("subscriptions").find({}).toArray())[0];
  // La suscripción anterior vive en OTRO panel (rw0) cuyo token guardado es incorrecto.
  const T0 = "tok-rw0-1234567890abcd"; const stub0 = await stubPanel(t, { token: T0 });
  stub0.users.set("u0", { id: 1, username: "u0", shortUuid: "oldshort1", status: "ACTIVE" });
  await ops.addPanel(s.db, { id: "rw0", sub_url: "https://sub0.test" });
  await remna.setPanelCredentials(s.db, s.cfg, "rw0", { api_url: stub0.url, api_token: "token-equivocado-123456" });
  await s.db.collection("subscriptions").updateOne({ id: A.id }, { $set: { accounts: [{ panel_id: "rw0", short_uuid: "oldshort1", rw_username: "u0", status: "active" }] } });
  const o2 = (await (await s.order({ subscription_id: A.id, renew_mode: "replace" })).json()).order;
  const conf = await (await s.call(`/api/payments/${o2.id}/confirm`, { method: "POST", token: adm })).json();
  assert.equal(conf.payment.state, "paid"); assert.equal(conf.payment.fulfillment, "failed"); assert.match(conf.payment.fulfillment_error, /rw0/);
  const usersAfterFail = s.stub.users.size;
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 2, "la nueva ya existe");
  assert.equal((await s.db.collection("subscriptions").findOne({ id: A.id })).status, "revoked", "aquí la anterior ya dejó de servirse");
  // se corrige el token y se reintenta
  await remna.setPanelCredentials(s.db, s.cfg, "rw0", { api_token: T0 });
  const retry = await (await s.call(`/api/payments/${o2.id}/retry`, { method: "POST", token: adm })).json();
  assert.equal(retry.payment.fulfillment, "done");
  assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 2, "no se creó una tercera");
  assert.equal(s.stub.users.size, usersAfterFail, "ni un usuario más en el panel");
  assert.equal(stub0.users.get("u0").status, "DISABLED", "el usuario anterior quedó desactivado");
  assert.notEqual(stub0.users.get("u0").shortUuid, "oldshort1", "y su enlace rotado");
});

test("API de bots: suscripciones del cliente por contacto (sin enlaces ni revocadas), y clave obligatoria", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({})).json()).order; await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  const o2 = (await (await s.order({ renew_mode: "new" })).json()).order; await s.call(`/api/payments/${o2.id}/confirm`, { method: "POST", token: adm });
  const subs = await s.db.collection("subscriptions").find({}).toArray();
  const txt = await (await s.bot("/api/bot/subscriptions?telegram_id=111&lang=es")).text(); const j = JSON.parse(txt);
  assert.equal(j.subscriptions.length, 2);
  assert.deepEqual(Object.keys(j.subscriptions[0]).sort(), ["expires_at", "id", "label", "phase", "plan_id", "plan_name", "status"]);
  assert.equal(j.subscriptions[0].plan_name, "Mensual");
  for (const x of subs) assert.ok(!txt.includes(x.sub_token) && !txt.includes("/s/"), "nunca devuelve el enlace");
  await s.db.collection("subscriptions").updateOne({ id: subs[0].id }, { $set: { status: "revoked" } });
  assert.equal((await (await s.bot("/api/bot/subscriptions?telegram_id=111")).json()).subscriptions.length, 1, "las revocadas no se ofrecen");
  const none = await (await s.bot("/api/bot/subscriptions?telegram_id=999")).json(); assert.deepEqual(none, { client: null, subscriptions: [] });
  assert.equal((await s.bot("/api/bot/subscriptions")).status, 400, "sin contacto");
  assert.equal((await s.call("/api/bot/subscriptions?telegram_id=111")).status, 401, "sin clave de servicio");
});

test("validaciones de la orden: plan inactivo, método fuera de país, cliente bloqueado, plan sin precio, sin contacto", async (t) => {
  const s = await boot(t);
  const bad = async (b, re) => { const r = await s.order(b); assert.equal(r.status, 400, JSON.stringify(b)); assert.match((await r.json()).message, re); };
  await bad({ plan_id: "nada" }, /plan/);
  await bad({ method_id: "nada" }, /método/);
  await bad({ country: "RU", method_id: "yape" }, /en ese país/);
  await bad({ country: "PERU" }, /country/);
  await bad({ client: {} }, /contacto/);
  await bad({ client: undefined, client_id: "no-existe" }, /cliente/);
  await bad({ subscription_id: "no-existe" }, /suscripción/);
  const c = (await s.db.collection("clients").find({}).toArray())[0] || null;
  assert.equal(c, null, "ninguna orden inválida deja un cliente creado a medias");
  assert.equal((await s.order({})).status, 201);
  const cl = (await s.db.collection("clients").find({}).toArray())[0];
  await s.db.collection("clients").updateOne({ id: cl.id }, { $set: { state: "bloqueado" } });
  await bad({}, /bloqueado/);
  await plans.updatePlan(s.db, "mensual", { active: false });
  await bad({ client: { name: "Z", telegram_id: 999 } }, /no está disponible/);
  await plans.updatePlan(s.db, "mensual", { active: true, price: { amount: 0, currency: "USD" }, country_prices: [] });
  await bad({ client: { name: "Z", telegram_id: 998 } }, /precio/);
});

test("NOWPayments: factura en USD, firma obligatoria, solo 'finished' entrega, monto y orden verificados, idempotente", async (t) => {
  const s = await boot(t);
  const r = await s.order({ method_id: "np", client: { name: "Juan", telegram_id: 111 } });
  assert.equal(r.status, 201);
  const o = (await r.json()).order;
  assert.equal(o.automatic, true); assert.equal(o.payment_url, "https://nowpayments.io/payment/?iid=1");
  assert.equal(o.amount, 5, "pasarela cripto cobra el precio USD aunque el país tenga PEN"); assert.equal(o.currency, "USD");
  const sent = s.gw[0];
  assert.equal(sent.body.price_currency, "usd"); assert.equal(sent.body.price_amount, 5); assert.equal(sent.body.order_id, o.id);
  assert.equal(sent.body.ipn_callback_url, "https://vpn.carlosvm.me/api/webhooks/nowpayments");
  assert.equal(sent.headers["x-api-key"], "np-key");
  const hook = (body, init) => s.raw("/api/webhooks/nowpayments", init || np(body));
  const good = { payment_id: 5001, payment_status: "finished", order_id: o.id, price_amount: 5, price_currency: "usd", pay_currency: "usdttrc20" };
  // firma mala / ausente / otra clave
  assert.equal((await hook(good, { method: "POST", body: JSON.stringify(good), headers: { "content-type": "application/json", "x-nowpayments-sig": "00" } })).status, 401);
  assert.equal((await hook(good, { method: "POST", body: JSON.stringify(good), headers: { "content-type": "application/json" } })).status, 401);
  const forged = { ...good }; const sig = gateways.nowpaymentsSignature("otra-clave", forged);
  assert.equal((await hook(good, { method: "POST", body: JSON.stringify(forged), headers: { "content-type": "application/json", "x-nowpayments-sig": sig } })).status, 401);
  assert.equal(s.stub.users.size, 0);
  // estados que NO entregan
  for (const st of ["waiting", "confirming", "confirmed", "partially_paid", "failed", "expired"]) {
    const x = await hook({ ...good, payment_status: st }); assert.equal(x.status, 200); assert.equal((await x.json()).ignored, st);
  }
  assert.equal(s.stub.users.size, 0);
  // monto menor o moneda distinta: no entrega
  assert.equal((await (await hook({ ...good, price_amount: 1 })).json()).ignored, "amount_mismatch");
  assert.equal((await (await hook({ ...good, price_currency: "eur" })).json()).ignored, "amount_mismatch");
  // orden desconocida u orden de otro método
  assert.equal((await (await hook({ ...good, order_id: "no-existe" })).json()).ignored, "unknown_order");
  const manual = (await (await s.order({})).json()).order;
  assert.equal((await (await hook({ ...good, order_id: manual.id })).json()).ignored, "unknown_order", "una orden manual no se confirma por webhook");
  assert.equal(s.stub.users.size, 0);
  // pago completo → entrega; repetido (reintento de la pasarela) → no duplica
  assert.equal((await hook(good)).status, 200);
  assert.equal(s.stub.users.size, 1);
  assert.equal((await hook(good)).status, 200);
  assert.equal((await Promise.all([hook(good), hook(good), hook(good)])).every((x) => x.status === 200), true);
  assert.equal(s.stub.users.size, 1); assert.equal((await s.db.collection("subscriptions").find({}).toArray()).length, 1);
  const p = await s.db.collection("payments").findOne({ id: o.id });
  assert.equal(p.state, "paid"); assert.equal(p.confirmed_via, "nowpayments"); assert.equal(p.fulfillment, "done");
  assert.equal((await (await s.bot(`/api/bot/orders/${o.id}`)).json()).order.state, "paid");
});

test("CryptoBot: factura fiat USD, firma HMAC sobre el cuerpo exacto, factura y payload deben coincidir", async (t) => {
  const s = await boot(t);
  const o = (await (await s.order({ method_id: "cb" })).json()).order;
  assert.equal(o.payment_url, "https://t.me/CryptoBot?start=IV1");
  const sent = s.gw[0];
  assert.equal(sent.body.currency_type, "fiat"); assert.equal(sent.body.fiat, "USD"); assert.equal(sent.body.amount, "5.00"); assert.equal(sent.body.payload, o.id);
  assert.equal(sent.headers["crypto-pay-api-token"], CB_TOKEN);
  const p = await s.db.collection("payments").findOne({ id: o.id });
  const inv = Number(p.gateway_ref);
  const paid = { update_id: 1, update_type: "invoice_paid", payload: { invoice_id: inv, status: "paid", payload: o.id, amount: "5.00", fiat: "USD", currency_type: "fiat" } };
  const hook = (init) => s.raw("/api/webhooks/cryptobot", init);
  assert.equal((await hook({ method: "POST", body: JSON.stringify(paid), headers: { "content-type": "application/json" } })).status, 401, "sin firma");
  assert.equal((await hook(cbHook(paid, "otro-token"))).status, 401, "firma de otra clave");
  const tampered = cbHook(paid); tampered.body = tampered.body.replace('"5.00"', '"0.01"');
  assert.equal((await hook(tampered)).status, 401, "cuerpo alterado tras firmar");
  assert.equal(s.stub.users.size, 0);
  assert.equal((await (await hook(cbHook({ ...paid, update_type: "invoice_created" }))).json()).ignored, true);
  assert.equal((await (await hook(cbHook({ ...paid, payload: { ...paid.payload, payload: "otra-orden" } }))).json()).ignored, "unknown_order");
  assert.equal((await (await hook(cbHook({ ...paid, payload: { ...paid.payload, invoice_id: 424242 } }))).json()).ignored, "unknown_order");
  assert.equal((await (await hook(cbHook({ ...paid, payload: { ...paid.payload, amount: "0.50" } }))).json()).ignored, "amount_mismatch");
  assert.equal(s.stub.users.size, 0);
  assert.equal((await hook(cbHook(paid))).status, 200);
  assert.equal((await hook(cbHook(paid))).status, 200);
  assert.equal(s.stub.users.size, 1);
  assert.equal((await s.db.collection("payments").findOne({ id: o.id })).confirmed_via, "cryptobot");
});

test("webhooks sin claves en el entorno responden 503 y no confirman nada", async (t) => {
  const s = await boot(t, { serviceKey: SVC });
  const o = (await (await s.order({})).json()).order; // manual
  const body = { payment_id: 1, payment_status: "finished", order_id: o.id, price_amount: 18, price_currency: "usd" };
  assert.equal((await s.raw("/api/webhooks/nowpayments", np(body))).status, 503);
  assert.equal((await s.raw("/api/webhooks/cryptobot", cbHook({ update_type: "invoice_paid", payload: {} }))).status, 503);
  assert.equal((await s.db.collection("payments").findOne({ id: o.id })).state, "pending");
});

test("pasarela caída: la orden no se guarda; plan sin precio USD no se puede pagar con cripto", async (t) => {
  const s = await boot(t);
  const down = createApp({ repo: {}, providers: {}, cfg: { ...BASE_CFG, ...GW_CFG }, db: s.db, fetchImpl: async () => { throw new Error("ECONNRESET"); } });
  const srv = await new Promise((res) => { const x = down.listen(0, () => res(x)); }); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/bot/orders`, { method: "POST", headers: { "x-service-key": SVC, "content-type": "application/json" }, body: JSON.stringify({ plan_id: "mensual", country: "PE", method_id: "np", client: { telegram_id: 5 } }) });
  assert.equal(r.status, 502); assert.equal((await r.json()).error, "gateway");
  assert.equal((await s.db.collection("payments").find({}).toArray()).length, 0, "sin orden a medias");
  await plans.createPlan(s.db, { id: "eur", names: { es: "Euro" }, price: { amount: 5, currency: "EUR" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 1, panel_ids: ["rw1"], active: true, visible: true });
  const x = await s.order({ plan_id: "eur", method_id: "np" });
  assert.equal(x.status, 400); assert.match((await x.json()).message, /USD/);
  assert.equal((await s.order({ plan_id: "eur", method_id: "usdt" })).status, 201, "manual sí: cobra en EUR");
});

test("el admin registra un pago ya recibido (already_paid) y se entrega al instante; los permisos aplican", async (t) => {
  const s = await boot(t);
  const adm = await s.login("admin@test.com"), mgr = await s.login("gerente@test.com"), sup = await s.login("soporte@test.com");
  const cl = (await (await s.call("/api/clients", { method: "POST", token: adm, body: { name: "Luis", email: "luis@x.com", country: "PE" } })).json()).client;
  const body = { plan_id: "mensual", country: "PE", method_id: "yape", client_id: cl.id, already_paid: true, reference: "OP-1" };
  assert.equal((await s.call("/api/payments", { method: "POST", token: sup, body })).status, 403);
  const r = await s.call("/api/payments", { method: "POST", token: adm, body });
  assert.equal(r.status, 201);
  const j = await r.json();
  assert.equal(j.payment.state, "paid"); assert.equal(j.payment.fulfillment, "done"); assert.equal(j.payment.reference, "OP-1");
  assert.equal(s.stub.users.size, 1);
  assert.equal(j.payment.confirmed_by, "admin@test.com");
  const list = await (await s.call(`/api/payments?client_id=${cl.id}&state=paid`, { token: mgr })).json();
  assert.equal(list.payments.length, 1);
  assert.equal((await (await s.call("/api/payments?state=pending", { token: mgr })).json()).payments.length, 0);
  assert.equal((await s.call(`/api/payments/${j.payment.id}`, { token: sup })).status, 200);
  assert.equal((await s.call("/api/payments/nada", { token: sup })).status, 404);
  assert.equal((await s.call("/api/payments")).status, 401);
});

test("órdenes vencidas se muestran como expired pero aún se pueden confirmar (el dinero pudo llegar tarde)", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o = (await (await s.order({})).json()).order;
  await s.db.collection("payments").updateOne({ id: o.id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
  assert.equal((await (await s.bot(`/api/bot/orders/${o.id}`)).json()).order.state_effective, "expired");
  assert.equal((await (await s.call("/api/payments?state=expired", { token: adm })).json()).payments.length, 1);
  assert.equal((await s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: adm })).status, 200);
  assert.equal(s.stub.users.size, 1);
});

test("firmas: NOWPayments ordena las claves recursivamente; CryptoBot usa SHA256(token) como clave", () => {
  const a = { b: 1, a: { d: 4, c: [{ z: 1, y: 2 }] } };
  assert.equal(JSON.stringify(gateways.sortDeep(a)), '{"a":{"c":[{"y":2,"z":1}],"d":4},"b":1}');
  const sig = gateways.nowpaymentsSignature("s", { b: 1, a: 2 });
  assert.equal(sig, gateways.nowpaymentsSignature("s", { a: 2, b: 1 }), "el orden de claves no cambia la firma");
  assert.equal(gateways.verifyNowPayments("s", { b: 1, a: 2 }, sig.toUpperCase()), true);
  assert.equal(gateways.verifyNowPayments("", { a: 1 }, sig), false);
  assert.equal(gateways.verifyNowPayments("s", null, sig), false);
  const raw = Buffer.from('{"x":1}');
  assert.equal(gateways.verifyCryptoBot("tok", raw, gateways.cryptobotSignature("tok", raw)), true);
  assert.equal(gateways.verifyCryptoBot("tok", Buffer.from('{"x":2}'), gateways.cryptobotSignature("tok", raw)), false);
  assert.equal(gateways.verifyCryptoBot("", raw, "aa"), false);
  assert.equal(gateways.verifyCryptoBot("tok", '{"x":1}', gateways.cryptobotSignature("tok", raw)), false, "exige el cuerpo crudo (Buffer)");
});

test("pedidos por Telegram: al entregar o rechazar se encola el aviso en su canal (con el enlace solo al dueño), una sola vez", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const o1 = (await (await s.order({ lang: "en" })).json()).order;
  assert.equal((await s.db.collection("outbox").find({}).toArray()).length, 0, "nada hasta que se paga");
  await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm });
  await s.call(`/api/payments/${o1.id}/confirm`, { method: "POST", token: adm }); // repetir no duplica
  let box = await s.db.collection("outbox").find({}).toArray();
  assert.equal(box.length, 1); assert.equal(box[0].channel, "telegram"); assert.equal(box[0].to, "111"); assert.equal(box[0].lang, "en");
  const sub = (await s.db.collection("subscriptions").find({}).toArray())[0];
  assert.ok(box[0].text.includes(`/s/${sub.sub_token}`) && /payment confirmed/.test(box[0].text));
  // mantener → "renovada"
  const o2 = (await (await s.order({ subscription_id: sub.id, renew_mode: "keep" })).json()).order;
  await s.call(`/api/payments/${o2.id}/confirm`, { method: "POST", token: adm });
  box = await s.db.collection("outbox").find({}).toArray(); assert.equal(box.length, 2);
  assert.ok(/renewed|renovad/.test(box[1].text) && !box[1].text.includes("/s/"), "al renovar no se reenvía el enlace");
  // rechazo con motivo
  const o3 = (await (await s.order({})).json()).order;
  await s.call(`/api/payments/${o3.id}/reject`, { method: "POST", token: adm, body: { reason: "monto incorrecto" } });
  box = await s.db.collection("outbox").find({}).toArray(); assert.equal(box.length, 3);
  assert.ok(box[2].text.includes("monto incorrecto"));
  // una orden que no viene de un bot no genera aviso
  const o4 = (await (await s.order({ source: "web" })).json()).order;
  await s.call(`/api/payments/${o4.id}/confirm`, { method: "POST", token: adm });
  assert.equal((await s.db.collection("outbox").find({}).toArray()).length, 3);
});

test("API de bots: países vendibles y enlace propio (solo el dueño, nunca revocadas)", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const cj = await (await s.bot("/api/bot/countries")).json();
  assert.ok(cj.countries.length > 10 && cj.countries.every((c) => c.code && c.currency));
  const o = (await (await s.order({})).json()).order; await s.call(`/api/payments/${o.id}/confirm`, { method: "POST", token: adm });
  const sub = (await s.db.collection("subscriptions").find({}).toArray())[0];
  const ok = await (await s.bot(`/api/bot/subscriptions/${sub.id}/link?telegram_id=111`)).json();
  assert.equal(ok.url, `${s.cfg.publicBaseUrl}/s/${sub.sub_token}`);
  assert.equal((await s.bot(`/api/bot/subscriptions/${sub.id}/link?telegram_id=222`)).status, 404, "otro usuario no puede verlo");
  assert.equal((await s.bot(`/api/bot/subscriptions/${sub.id}/link`)).status, 400, "sin contacto");
  await s.db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { status: "revoked" } });
  assert.equal((await s.bot(`/api/bot/subscriptions/${sub.id}/link?telegram_id=111`)).status, 404);
});
