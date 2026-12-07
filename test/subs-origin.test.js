// Alta manual de suscripciones: motivo obligatorio, ventas solo con un pago real, límites para el asistente,
// aviso al admin de los regalos y ajustes sobre el plan (días, dispositivos, tráfico).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const rolesSvc = require("../src/auth/roles");
const clients = require("../src/admin/clients");
const { stubPanel, TOKEN } = require("./helpers/rwstub");

const PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), adminTelegramIds: ["900001"], smtp: {} };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["asis@test.com", "assistant"]]) await auth.createUser(db, { email, password: PW, role });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"] });
  const c = await clients.createClient(db, { name: "Ana", email: "ana@test.com" }, "test");
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token } = {}) => { const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => null) }; };
  const login = async (e) => (await call("/api/auth/login", { method: "POST", body: { email: e, password: PW, mode: "token" } })).json.token;
  return { db, stub, call, client: c, adm: await login("admin@test.com"), asis: await login("asis@test.com") };
}
const prov = (s, token, body) => s.call("/api/subscriptions/provision", { method: "POST", token, body: { plan_id: "mensual", ...body } });

test("alta manual: motivo, venta con pago, ajustes sobre el plan y queda registrado quién y por qué", async (t) => {
  const s = await boot(t);
  assert.equal((await prov(s, s.adm, { client_id: s.client.id })).status, 400, "sin motivo");
  assert.equal((await prov(s, s.adm, { reason: "courtesy", client_id: s.client.id })).status, 400, "cortesía sin nota");
  assert.equal((await prov(s, s.adm, { reason: "sale", client_id: s.client.id })).status, 400, "venta sin pago");
  // Venta enlazada a un pago confirmado que quedó sin suscripción
  await s.db.collection("payments").insertOne({ id: "pay1", client_id: s.client.id, state: "paid", fulfillment: "failed", amount: 5, currency: "USD", plan_id: "mensual", paid_at: new Date() });
  assert.deepEqual((await s.call(`/api/linkable-payments?client_id=${s.client.id}`, { token: s.adm })).json.payments.map((p) => p.id), ["pay1"]);
  const v = await prov(s, s.adm, { reason: "sale", payment_id: "pay1", client_id: s.client.id, note: "pagó por Yape" });
  assert.equal(v.status, 201, JSON.stringify(v.json));
  assert.equal(v.json.subscription.origin.reason, "sale"); assert.equal(v.json.subscription.origin.payment_id, "pay1"); assert.equal(v.json.subscription.origin.by, "admin@test.com");
  const p = await s.db.collection("payments").findOne({ id: "pay1" });
  assert.equal(p.subscription_id, v.json.subscription.id); assert.equal(p.fulfillment, "done");
  assert.equal((await prov(s, s.adm, { reason: "sale", payment_id: "pay1" })).status, 400, "el mismo pago no da dos suscripciones");
  // Cortesía con otra duración, más dispositivos y tráfico con tope
  const c = await prov(s, s.adm, { reason: "courtesy", client_id: s.client.id, note: "influencer", days: 10, hwid_limit: 5, traffic_gb: 50 });
  assert.equal(c.status, 201);
  const body = s.stub.log.filter((l) => l.method === "POST" && l.url === "/api/users").pop().body;
  assert.equal(body.hwidDeviceLimit, 5); assert.equal(body.trafficLimitBytes, 50 * 1024 ** 3);
  const days = (new Date(c.json.subscription.expires_at) - Date.now()) / 864e5; assert.ok(days > 9.9 && days <= 10);
  assert.equal((await prov(s, s.adm, { reason: "trial", days: 0 })).status, 400, "duración inválida");
});

test("asistente: pruebas hasta 7 días y el admin recibe aviso de lo que regala", async (t) => {
  const s = await boot(t);
  const r = await prov(s, s.asis, { reason: "trial", client_id: s.client.id });
  assert.equal(r.status, 403, "30 días de prueba: no"); assert.match(r.json.message, /7 días/);
  assert.equal((await prov(s, s.asis, { reason: "trial", client_id: s.client.id, days: 3 })).status, 201);
  assert.equal((await prov(s, s.asis, { reason: "compensation", client_id: s.client.id, note: "caída del servidor" })).status, 201);
  const alerts = (await s.db.collection("outbox").find({}).toArray()).filter((o) => o.kind === "admin_alert");
  assert.ok(alerts.some((a) => /Compensación/.test(a.text) && /asis@test\.com/.test(a.text) && /caída del servidor/.test(a.text)), "el admin se entera");
  assert.ok(alerts.some((a) => /Prueba/.test(a.text)));
});

test("cliente: canal preferido, zona horaria, dispositivo, consentimientos con fecha y datos para boleta", async (t) => {
  const s = await boot(t);
  const up = (body) => s.call(`/api/clients/${s.client.id}`, { method: "PATCH", token: s.adm, body });
  assert.equal((await up({ timezone: "Marte/Base" })).status, 400);
  assert.equal((await up({ billing: { doc_type: "DNI", doc_number: "123" } })).status, 400, "DNI de 8 dígitos");
  assert.equal((await up({ preferred_channel: "fax" })).status, 400);
  const r = await up({ preferred_channel: "telegram", timezone: "Europe/Moscow", main_device: "ios", terms_accepted: true, marketing: false, billing: { doc_type: "RUC", doc_number: "10456789012", legal_name: "Ana SAC" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const c = await s.db.collection("clients").findOne({ id: s.client.id });
  assert.equal(c.preferred_channel, "telegram"); assert.equal(c.timezone, "Europe/Moscow"); assert.equal(c.main_device, "ios");
  assert.ok(c.terms_accepted_at); assert.equal(c.terms_via, "admin");
  assert.equal(c.marketing_opt_out, true, "no acepta promociones → fuera de las campañas"); assert.equal(c.billing.doc_number, "10456789012");
  const at = c.terms_accepted_at;
  await up({ terms_accepted: true, marketing: true });
  const c2 = await s.db.collection("clients").findOne({ id: s.client.id });
  assert.equal(c2.terms_accepted_at, at, "volver a marcarlo no cambia la fecha"); assert.equal(c2.marketing_opt_out, false);
});
