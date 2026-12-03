const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const clients = require("../src/admin/clients");
const rolesSvc = require("../src/auth/roles");
const { stubPanel, TOKEN } = require("./helpers/rwstub");

const KEY = "ab".repeat(32);
const PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: KEY, graceDays: 3, allowInsecurePanelUrls: true };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email, password: PW, role });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual", en: "Monthly" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "quota", gb: 50 }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const provision = async (label) => (await remna.provisionFromPlan(db, CFG, { plan_id: "mensual", label }, { publicBaseUrl: CFG.publicBaseUrl })).doc;
  return { db, stub, call, login, provision };
}

test("lista: cada suscripción trae su cliente y su plan", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const sub = await s.provision("Juan iPhone");
  const c = await clients.createClient(s.db, { name: "Juan Pérez", telegram_username: "juanp", whatsapp: "+51987654321" });
  await clients.linkSubscription(s.db, c.id, sub.id);
  await s.provision("Sin cliente");
  const r = await (await s.call("/api/subscriptions", { token: adm })).json();
  const j = r.subscriptions.find((x) => x.id === sub.id);
  assert.equal(j.client.name, "Juan Pérez"); assert.equal(j.client.whatsapp, "+51987654321"); assert.equal(j.plan.names.es, "Mensual");
  assert.equal(r.subscriptions.find((x) => x.label === "Sin cliente").client, null);
  assert.equal(j.url, undefined, "la lista no expone el enlace completo");
});

test("en vivo: tráfico, última conexión, nodo y app desde el panel; panel caído no rompe la lista", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const sub = await s.provision("Ana");
  const u = [...s.stub.users.values()][0];
  Object.assign(u, { trafficLimitBytes: 50 * 1024 ** 3, subLastUserAgent: "Happ/3.1.0/ios", subLastOpenedAt: "2026-12-03T10:00:00.000Z",
    userTraffic: { usedTrafficBytes: 1234567890, lifetimeUsedTrafficBytes: 2234567890, onlineAt: "2026-12-03T10:05:00.000Z", lastConnectedNodeUuid: "n1" } });
  let r = await (await s.call("/api/subscriptions/live?fresh=1", { token: adm })).json();
  const x = r.subs[sub.id];
  assert.equal(x.used_bytes, 1234567890); assert.equal(x.limit_bytes, 50 * 1024 ** 3); assert.equal(x.last_node, "ru-1");
  assert.equal(x.user_agent, "Happ/3.1.0/ios"); assert.equal(x.online_at, "2026-12-03T10:05:00.000Z"); assert.equal(x.accounts[0].status, "ACTIVE");
  assert.deepEqual(r.panels.map((p) => [p.panel_id, p.ok]), [["rw1", true]]);
  // Caché: un cambio en el panel no se ve hasta que pasa el TTL o se pide fresh=1
  u.userTraffic.usedTrafficBytes = 5;
  assert.equal((await (await s.call("/api/subscriptions/live", { token: adm })).json()).subs[sub.id].used_bytes, 1234567890);
  assert.equal((await (await s.call("/api/subscriptions/live?fresh=1", { token: adm })).json()).subs[sub.id].used_bytes, 5);
  // Panel inalcanzable
  await s.db.collection("panels").updateOne({ id: "rw1" }, { $set: { api_url: "http://127.0.0.1:9" } });
  await remna.setPanelCredentials(s.db, CFG, "rw1", { api_url: "http://127.0.0.1:9", api_token: TOKEN });
  r = await (await s.call("/api/subscriptions/live?fresh=1", { token: adm })).json();
  assert.equal(r.panels[0].ok, false); assert.equal(r.subs[sub.id].accounts[0].found, false); assert.equal(r.subs[sub.id].accounts[0].unavailable, true);
  const sup = await s.login("soporte@test.com");
  assert.equal((await s.call("/api/subscriptions/live", { token: sup })).status, 200, "soporte puede ver");
});

test("eliminar: borra el usuario en el panel, la suscripción y sus avisos pendientes; solo con permiso de eliminar", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const sub = await s.provision("Para borrar");
  await s.db.collection("outbox").insertOne({ id: "o1", sub_id: sub.id, state: "pending" });
  await s.db.collection("outbox").insertOne({ id: "o2", sub_id: sub.id, state: "sent" });
  const mgr = await s.login("gerente@test.com");
  assert.equal((await s.call(`/api/subscriptions/${sub.id}`, { method: "DELETE", token: mgr })).status, 403);
  assert.equal(s.stub.users.size, 1);
  const r = await s.call(`/api/subscriptions/${sub.id}`, { method: "DELETE", token: adm });
  assert.equal(r.status, 200); const j = await r.json();
  assert.deepEqual(j.panel_sync.map((p) => [p.panel_id, p.ok]), [["rw1", true]]);
  assert.equal(s.stub.users.size, 0, "usuario borrado en Remnawave");
  assert.equal(await s.db.collection("subscriptions").findOne({ id: sub.id }), null);
  assert.equal(await s.db.collection("outbox").findOne({ id: "o1" }), null, "aviso pendiente borrado");
  assert.ok(await s.db.collection("outbox").findOne({ id: "o2" }), "el historial enviado se conserva");
  const a = await s.db.collection("audit_log").findOne({ action: "subscription_delete", target: sub.id });
  assert.equal(a.meta.label, "Para borrar"); assert.equal(a.meta.accounts[0].panel_id, "rw1");
  assert.equal((await s.call(`/api/subscriptions/${sub.id}`, { method: "DELETE", token: adm })).status, 404);
});

test("eliminar: si el panel falla no borra nada (409); con force=1 borra solo nuestra copia; usuario ya borrado cuenta como hecho", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const gone = await s.provision("Ya no está en el panel");
  s.stub.users.clear();
  let r = await s.call(`/api/subscriptions/${gone.id}`, { method: "DELETE", token: adm });
  assert.equal(r.status, 200); assert.equal((await r.json()).panel_sync[0].already_gone, true);

  const sub = await s.provision("Panel caído");
  await remna.setPanelCredentials(s.db, CFG, "rw1", { api_url: "http://127.0.0.1:9", api_token: TOKEN });
  r = await s.call(`/api/subscriptions/${sub.id}`, { method: "DELETE", token: adm });
  assert.equal(r.status, 409); assert.equal((await r.json()).panel_sync[0].ok, false);
  assert.ok(await s.db.collection("subscriptions").findOne({ id: sub.id }), "no se borró nada");
  r = await s.call(`/api/subscriptions/${sub.id}?force=1`, { method: "DELETE", token: adm });
  assert.equal(r.status, 200); assert.equal((await r.json()).forced, true);
  assert.equal(await s.db.collection("subscriptions").findOne({ id: sub.id }), null);
  assert.equal((await s.db.collection("audit_log").findOne({ action: "subscription_delete", target: sub.id })).meta.forced, true);
});
