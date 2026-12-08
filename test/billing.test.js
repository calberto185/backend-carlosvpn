// Pagos atrasados (qué periodo cubre cada pago), días a cuenta y pagos registrados por el admin (voucher o efectivo).
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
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
const review = require("../src/payments/review");
const receipts = require("../src/receipts");
const { suspendExpired } = require("../src/admin/lifecycle");
const period = require("../src/payments/period");

const KEY = "ab".repeat(32);
const SVC = "s".repeat(40);
const NP_SECRET = "np-ipn-secret", CB_TOKEN = "12345:cryptobot-token";
const PW = "una-clave-larga-123";
const BASE_CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY, paymentHoldHours: 24 };
const GW_CFG = { serviceKey: SVC, graceDays: 3, receiptsOnReport: false, portalUrl: "https://mivpn.carlosvm.me" };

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


// PNG mínimo válido (1×1) distinto según "seed": sirve de captura del cliente.
function png(seed = 0) {
  const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.from([0, seed & 255, 10, 20]))), chunk("IEND", Buffer.alloc(0))]);
}

async function pay(s, { tg = 111, name = "Juan", reference = "", file = null, mode } = {}) {
  const o = await (await s.order({ client: { name, telegram_id: tg }, ...(mode ? { renew_mode: mode } : {}) })).json();
  const id = o.order.id;
  if (file) { await fetch(s.base + `/api/bot/orders/${id}/proof?telegram_id=${tg}`, { method: "POST", headers: { "x-service-key": "s".repeat(40), "content-type": "application/octet-stream" }, body: file }); }
  const p0 = await s.db.collection("payments").findOne({ id });
  const r = await s.bot(`/api/bot/orders/${id}/report`, { method: "POST", body: { reference, client_id: p0.client_id } });
  assert.equal(r.status, 200, await r.text());
  return s.db.collection("payments").findOne({ id });
}
const sub = (s, id) => s.db.collection("subscriptions").findOne({ id });
const panelUser = (s, sb) => [...s.stub.users.values()].find((u) => u.shortUuid === sb.accounts[0].short_uuid);


const DAY = 864e5;
async function firstSub(s, tk) {
  const p1 = await pay(s, { reference: "OP-A1" });
  await s.call(`/api/payments/${p1.id}/confirm`, { method: "POST", token: tk });
  return { p1, id: (await s.db.collection("payments").findOne({ id: p1.id })).subscription_id };
}
async function renew(s, tk, subId, ref) {
  const o = await (await s.order({ client: { name: "Juan", telegram_id: 111 }, renew_mode: "keep", subscription_id: subId })).json();
  await s.call(`/api/payments/${o.order.id}/confirm`, { method: "POST", token: tk });
  void ref; return s.db.collection("payments").findOne({ id: o.order.id });
}

test("regla de cobertura: a tiempo suma, en gracia cobra los días usados, suspendida cuenta desde hoy, a cuenta desde la deuda", () => {
  const cfg = { graceDays: 3 }, now = Date.UTC(2026, 11, 10);
  const iso = (t) => new Date(t).toISOString();
  let c = period.coverage(cfg, { status: "active", expires_at: iso(now + 5 * DAY) }, 30, now);
  assert.equal(c.reason, "on_time"); assert.equal(c.from, iso(now + 5 * DAY)); assert.equal(c.used_days, 0);
  c = period.coverage(cfg, { status: "active", expires_at: iso(now - 2 * DAY) }, 30, now);
  assert.equal(c.reason, "grace"); assert.equal(c.from, iso(now - 2 * DAY)); assert.equal(c.used_days, 2);
  c = period.coverage(cfg, { status: "suspended", suspended_reason: "expired", expires_at: iso(now - 40 * DAY) }, 30, now);
  assert.equal(c.reason, "suspended"); assert.equal(c.from, iso(now)); assert.equal(c.used_days, 0);
  c = period.coverage(cfg, { status: "active", expires_at: iso(now + 4 * DAY), credit: { from: iso(now - 3 * DAY), days: 7 } }, 30, now);
  assert.equal(c.reason, "credit"); assert.equal(c.from, iso(now - 3 * DAY)); assert.equal(c.used_days, 3);
});

test("renovación pagada durante la gracia: cuenta desde su vencimiento, se explica en el aviso y en el comprobante", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const { id } = await firstSub(s, tk);
  const exp = new Date(Date.now() - 2 * DAY).toISOString();
  await s.db.collection("subscriptions").updateOne({ id }, { $set: { expires_at: exp } });
  const o = await (await s.order({ client: { name: "Juan", telegram_id: 111 }, renew_mode: "keep", subscription_id: id })).json();
  const list = await (await s.call("/api/payments", { token: tk })).json();
  const open = list.payments.find((x) => x.id === o.order.id);
  assert.equal(open.coverage.reason, "grace"); assert.equal(open.coverage.used_days, 2, "vista previa antes de confirmar");
  const ov = await (await s.bot(`/api/bot/orders/${o.order.id}?telegram_id=111`)).json().catch(() => null);
  if (ov && ov.order) assert.equal(ov.order.coverage.used_days, 2);
  await s.call(`/api/payments/${o.order.id}/confirm`, { method: "POST", token: tk });
  const p = await s.db.collection("payments").findOne({ id: o.order.id });
  assert.equal(p.period.used_days, 2); assert.equal(p.period.from, exp);
  assert.equal((await s.db.collection("subscriptions").findOne({ id })).expires_at, new Date(new Date(exp).getTime() + 30 * DAY).toISOString());
  const msg = (await s.db.collection("outbox").find({ kind: "order_delivered" }).toArray()).map((x) => x.text).join("\n");
  assert.match(msg, /2 día\(s\) que usaste después de tu vencimiento/);
  const rc = await s.call(`/api/receipts/payment/${p.id}/pdf`, { token: tk });
  assert.equal(rc.status, 200);
  const r = await s.db.collection("receipts").findOne({ kind: "payment", ref_id: p.id });
  assert.equal(r.payload.data.period.used_days, 2);
});

test("renovación de una suscripción suspendida por falta de pago: el periodo empieza el día del pago (no se cobra el tiempo sin servicio)", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const { id } = await firstSub(s, tk);
  await s.db.collection("subscriptions").updateOne({ id }, { $set: { expires_at: new Date(Date.now() - 40 * DAY).toISOString(), status: "suspended", suspended_reason: "expired" } });
  const p = await renew(s, tk, id);
  assert.equal(p.period.reason, "suspended"); assert.equal(p.period.used_days, 0);
  const sub = await s.db.collection("subscriptions").findOne({ id });
  assert.equal(sub.status, "active");
  const left = new Date(sub.expires_at).getTime() - Date.now();
  assert.ok(left > 29.9 * DAY && left <= 30 * DAY);
});

test("días a cuenta: el cliente sigue conectado, recibe el aviso y al pagar el periodo cuenta desde la deuda", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com"), sup = await s.login("soporte@test.com");
  const { id } = await firstSub(s, tk);
  const exp = new Date(Date.now() - 2 * DAY).toISOString();
  await s.db.collection("subscriptions").updateOne({ id }, { $set: { expires_at: exp } });
  assert.equal((await s.call(`/api/subscriptions/${id}/credit`, { method: "POST", token: tk, body: { days: 90 } })).status, 400);
  void sup;
  const r = await (await s.call(`/api/subscriptions/${id}/credit`, { method: "POST", token: tk, body: { days: 7, note: "paga el viernes" } })).json();
  assert.equal(r.subscription.credit.days, 7); assert.equal(r.subscription.credit.from, exp); assert.equal(r.notified, true);
  const sub = await s.db.collection("subscriptions").findOne({ id });
  assert.ok(new Date(sub.expires_at).getTime() > Date.now() + 6.9 * DAY);
  const note = await s.db.collection("outbox").findOne({ kind: "client_credit" });
  assert.match(note.text, /7 día\(s\) a cuenta/); assert.equal(note.to, "111");
  const p = await renew(s, tk, id);
  assert.equal(p.period.reason, "credit"); assert.equal(p.period.from, exp); assert.equal(p.period.used_days, 2);
  const after = await s.db.collection("subscriptions").findOne({ id });
  assert.equal(after.expires_at, new Date(new Date(exp).getTime() + 30 * DAY).toISOString());
  assert.equal(after.credit, null, "la deuda quedó saldada");
});

test("el admin registra el pago con el voucher o en efectivo: queda en el comprobante firmado y pasa los controles", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com"), sup = await s.login("soporte@test.com");
  const o = await (await s.order({ client: { name: "Juan", telegram_id: 111 } })).json();
  const up = (id, body, token = tk, q = "") => fetch(s.base + `/api/payments/${id}/proof${q}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body });
  assert.equal((await up(o.order.id, png(3), sup)).status, 403);
  assert.equal((await up(o.order.id, Buffer.from("no es imagen"))).status, 400);
  const r = await up(o.order.id, png(3), tk, "?reference=OP-ADM-1");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.payment.reference, "OP-ADM-1"); assert.ok(j.payment.evidence_file.sha256); assert.deepEqual(j.payment.review.alerts, []);
  await s.call(`/api/payments/${o.order.id}/confirm`, { method: "POST", token: tk });
  await s.call(`/api/receipts/payment/${o.order.id}/pdf`, { token: tk });
  const rc = await s.db.collection("receipts").findOne({ kind: "payment", ref_id: o.order.id });
  assert.equal(rc.payload.data.evidence.sha256, j.payment.evidence_file.sha256);
  assert.equal((await up(o.order.id, png(4))).status, 409, "ya pagada");

  // Mismo voucher en otra orden → alerta
  const o2 = await (await s.order({ client: { name: "Ana", telegram_id: 222 } })).json();
  const j2 = await (await up(o2.order.id, png(3))).json();
  assert.equal(j2.payment.review.alerts[0].code, "dup_file");

  // Efectivo
  const o3 = await (await s.order({ client: { name: "Juan", telegram_id: 111 } })).json();
  const c = await (await s.call(`/api/payments/${o3.order.id}/cash`, { method: "POST", token: tk, body: { note: "en la tienda" } })).json();
  assert.equal(c.payment.received.how, "cash");
  await s.call(`/api/payments/${o3.order.id}/confirm`, { method: "POST", token: tk });
  await s.call(`/api/receipts/payment/${o3.order.id}/pdf`, { token: tk });
  const rc3 = await s.db.collection("receipts").findOne({ kind: "payment", ref_id: o3.order.id });
  assert.equal(rc3.payload.data.received.how, "cash"); assert.equal(rc3.payload.data.received.note, "en la tienda"); assert.ok(rc3.payload.data.received.by);
});

test("pagos antiguos sin periodo: se reconstruye (renovación y nueva) y sale en el comprobante", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const base = { client_id: "cX", amount: 5, currency: "USD", lang: "es", plan_id: "mensual", plan_snapshot: { names: { es: "Mensual" }, duration_days: 30 }, method_type: "mobile_wallet", method_snapshot: { names: { es: "Yape" } }, state: "paid", paid_at: new Date("2026-10-01T15:00:00Z") };
  await s.db.collection("payments").insertOne({ id: "old-keep", ...base, renew_mode: "keep", subscription_id: "sx", keep_expires_at: "2026-11-20T00:00:00.000Z" });
  await s.db.collection("payments").insertOne({ id: "old-new", ...base, renew_mode: "new", fulfilled_at: new Date("2026-10-01T15:05:00Z"), carryover_days: 5 });
  assert.equal(await period.backfill(s.db), 2);
  assert.equal(await period.backfill(s.db), 0, "idempotente");
  const k = await s.db.collection("payments").findOne({ id: "old-keep" });
  assert.equal(k.period.from, "2026-10-21T00:00:00.000Z"); assert.equal(k.period.to, "2026-11-20T00:00:00.000Z");
  const n = await s.db.collection("payments").findOne({ id: "old-new" });
  assert.equal(n.period.to, new Date(Date.parse("2026-10-01T15:05:00Z") + 35 * DAY).toISOString());
  assert.equal((await s.call("/api/receipts/payment/old-new/pdf", { token: tk })).status, 200);
  const rc = await s.db.collection("receipts").findOne({ kind: "payment", ref_id: "old-new" });
  assert.equal(rc.payload.data.period.from, n.period.from);
});

test("renovar con una nueva conserva los límites propios (p. ej. 5 dispositivos en vez de 3); mantener la misma no los toca", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const { id } = await firstSub(s, tk);
  await s.db.collection("subscriptions").updateOne({ id }, { $set: { limits: { hwid_limit: 5, traffic_gb: null } } });
  const old = await s.db.collection("subscriptions").findOne({ id });
  const user = [...s.stub.users.values()].find((u) => u.shortUuid === old.accounts[0].short_uuid);
  user.hwidDeviceLimit = 5;
  const keep = await renew(s, tk, id);
  assert.equal(keep.state, "paid");
  assert.equal(user.hwidDeviceLimit, 5, "mantener: el panel conserva sus 5 dispositivos");
  const o = await (await s.order({ client: { name: "Juan", telegram_id: 111 }, renew_mode: "replace", subscription_id: id })).json();
  await s.call(`/api/payments/${o.order.id}/confirm`, { method: "POST", token: tk });
  const p = await s.db.collection("payments").findOne({ id: o.order.id });
  const nu = await s.db.collection("subscriptions").findOne({ id: p.subscription_id });
  assert.notEqual(nu.id, id);
  assert.equal(nu.limits.hwid_limit, 5);
  const u2 = [...s.stub.users.values()].find((u) => u.shortUuid === nu.accounts[0].short_uuid);
  assert.equal(u2.hwidDeviceLimit, 5, "la nueva hereda 5 dispositivos");
});

test("plan con cuota de GB: al renovar (sumar días) el contador de tráfico vuelve a 0, una sola vez", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  await s.db.collection("plans").updateOne({ id: "mensual" }, { $set: { traffic: { mode: "quota", gb: 80 } } });
  const { id } = await firstSub(s, tk);
  const sub = await s.db.collection("subscriptions").findOne({ id });
  const user = [...s.stub.users.values()].find((u) => u.shortUuid === sub.accounts[0].short_uuid);
  const before = s.stub.log.filter((l) => /reset-traffic/.test(JSON.stringify(l))).length;
  const p = await renew(s, tk, id);
  assert.ok(p.traffic_reset_at, "se reinició el tráfico");
  assert.equal(s.stub.log.filter((l) => /reset-traffic/.test(JSON.stringify(l))).length, before + 1);
  void user;
});
