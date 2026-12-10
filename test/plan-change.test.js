// Cambiar de plan sin cambiar el enlace: subir pagando la diferencia, bajar al renovar, o cambiar sin cobro (admin).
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

const PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.test", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 2000,
  subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), graceDays: 3 };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"]]) await auth.createUser(db, { email, password: PW, role });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "basico", names: { es: "Básico" }, price: { amount: 1.99, currency: "USD" }, duration_days: 30, traffic: { mode: "quota", gb: 80 }, hwid_limit: 1, panel_ids: ["rw1"], active: true });
  await plans.createPlan(db, { id: "personal", names: { es: "Personal" }, price: { amount: 3.49, currency: "USD" }, duration_days: 30, traffic: { mode: "quota", gb: 200 }, hwid_limit: 3, panel_ids: ["rw1"], active: true });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321" }, countries: ["PE"], active: true });
  await db.collection("clients").insertOne({ id: "ana", name: "Ana", country: "PE", lang: "es", telegram_id: 111, state: "activo", createdAt: new Date() });
  const out = await remna.provisionFromPlan(db, CFG, { plan_id: "basico", label: "Ana" }, { publicBaseUrl: CFG.publicBaseUrl });
  await db.collection("subscriptions").updateOne({ id: out.doc.id }, { $set: { client_id: "ana", expires_at: new Date(Date.now() + 20 * 864e5).toISOString() } });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token } = {}) => { const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const login = async (email) => (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).body.token;
  return { db, stub, call, login, subId: out.doc.id };
}
const hwidSet = (stub) => stub.log.filter((l) => l.method === "PATCH" && l.url === "/api/users" && l.body && l.body.hwidDeviceLimit != null).map((l) => l.body.hwidDeviceLimit);

test("subir de plan pagando solo la diferencia: mismo enlace, mismo vencimiento, 3 dispositivos al confirmar", async (t) => {
  const s = await boot(t);
  const adm = await s.login("admin@test.com");
  const before = await s.db.collection("subscriptions").findOne({ id: s.subId });
  const q = (await s.call(`/api/subscriptions/${s.subId}/plan-quote?plan_id=personal`, { token: adm })).body;
  assert.equal(q.direction, "up"); assert.equal(q.days_left, 20); assert.equal(q.currency, "USD");
  assert.ok(Math.abs(q.amount - 1.0) <= 0.01, `diferencia ${q.amount}`);
  const r = await s.call(`/api/subscriptions/${s.subId}/change-plan`, { method: "POST", token: adm, body: { plan_id: "personal", mode: "charge", method_id: "yape" } });
  assert.equal(r.status, 201);
  const pay = r.body.payment;
  assert.equal(pay.renew_mode, "upgrade"); assert.equal(pay.subscription_id, s.subId); assert.equal(pay.amount, q.amount); assert.equal(pay.discount, null);
  const due = await s.db.collection("outbox").findOne({ to: "111", kind: "notice" });
  assert.match(due.text, /Personal/); assert.match(due.text, /mivpn\.test\/pedido\//);
  // Aún sin pagar: sigue con su plan.
  assert.equal((await s.db.collection("subscriptions").findOne({ id: s.subId })).plan_id, "basico");
  const c = await s.call(`/api/payments/${pay.id}/confirm`, { method: "POST", token: adm });
  assert.equal(c.body.fulfillment.ok, true, JSON.stringify(c.body.fulfillment));
  const after = await s.db.collection("subscriptions").findOne({ id: s.subId });
  assert.equal(after.plan_id, "personal"); assert.equal(after.sub_token, before.sub_token, "mismo enlace");
  assert.equal(after.expires_at, (await s.db.collection("subscriptions").findOne({ id: s.subId })).expires_at);
  assert.equal(new Date(after.expires_at).getTime(), new Date((await s.db.collection("payments").findOne({ id: pay.id })).period.to).getTime(), "el vencimiento no cambia");
  assert.deepEqual(hwidSet(s.stub).slice(-1), [3], "3 dispositivos en el panel");
  assert.equal(after.plan_changes[0].reason, "upgrade");
  // Un plan inferior no se cobra «ahora».
  const down = await s.call(`/api/subscriptions/${s.subId}/change-plan`, { method: "POST", token: adm, body: { plan_id: "basico", mode: "charge", method_id: "yape" } });
  assert.equal(down.status, 400);
});

test("bajar de plan al renovar; cambiar sin cobro solo el admin", async (t) => {
  const s = await boot(t);
  const adm = await s.login("admin@test.com"), ger = await s.login("gerente@test.com");
  await s.db.collection("subscriptions").updateOne({ id: s.subId }, { $set: { plan_id: "personal" } });
  // Sin cobro: el gestor no; el admin sí.
  assert.equal((await s.call(`/api/subscriptions/${s.subId}/change-plan`, { method: "POST", token: ger, body: { plan_id: "basico", mode: "free" } })).status, 403);
  // Al renovar: queda programado, el enlace de renovar ya apunta al plan nuevo.
  const r = await s.call(`/api/subscriptions/${s.subId}/change-plan`, { method: "POST", token: ger, body: { plan_id: "basico", mode: "renewal" } });
  assert.equal(r.status, 200); assert.equal(r.body.subscription.pending_plan.plan_id, "basico");
  assert.equal(require("../src/admin/planChange").renewPlanId(await s.db.collection("subscriptions").findOne({ id: s.subId })), "basico");
  // Renueva con el plan básico («sumar días»): se aplica el plan y se quita lo programado.
  const p = await s.call("/api/payments", { method: "POST", token: adm, body: { plan_id: "basico", country: "PE", method_id: "yape", client_id: "ana", subscription_id: s.subId, renew_mode: "keep", already_paid: true, reference: "OP-9" } });
  assert.equal(p.status, 201, JSON.stringify(p.body)); assert.equal(p.body.fulfillment.ok, true, JSON.stringify(p.body.fulfillment));
  const sub = await s.db.collection("subscriptions").findOne({ id: s.subId });
  assert.equal(sub.plan_id, "basico"); assert.equal(sub.pending_plan, null);
  assert.deepEqual(hwidSet(s.stub).slice(-1), [1]);
  // Cambio sin cobro por el admin: al instante.
  const f = await s.call(`/api/subscriptions/${s.subId}/change-plan`, { method: "POST", token: adm, body: { plan_id: "personal", mode: "free" } });
  assert.equal(f.status, 200); assert.equal(f.body.subscription.plan_id, "personal");
  assert.deepEqual(hwidSet(s.stub).slice(-1), [3]);
  assert.ok(await s.db.collection("audit_log").findOne({ action: "subscription_plan_change" }));
});
