const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const rolesSvc = require("../src/auth/roles");
const { suspendExpired } = require("../src/admin/lifecycle");
const { buildSubscription } = require("../src/aggregator/service");
const { phase } = require("../src/lib/lifecycle");
const { stubPanel, TOKEN } = require("./helpers/rwstub");

const KEY = "ab".repeat(32); const PW = "una-clave-larga-123"; const D = 864e5;
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY, graceDays: 3 };

async function boot(t) {
  const stub = await stubPanel(t); const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mes", names: { es: "M" }, price: { amount: 1, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 2, panel_ids: ["rw1"] });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const token = (await (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json()).token;
  const mk = async (expiresInDays) => {
    const { doc } = await remna.provisionFromPlan(db, CFG, { plan_id: "mes" }, { publicBaseUrl: CFG.publicBaseUrl });
    await db.collection("subscriptions").updateOne({ id: doc.id }, { $set: { expires_at: new Date(Date.now() + expiresInDays * D).toISOString() } });
    return db.collection("subscriptions").findOne({ id: doc.id });
  };
  return { db, stub, call, token, mk };
}

test("el panel se crea con vencimiento real + gracia", async (t) => {
  const s = await boot(t);
  const { doc } = await remna.provisionFromPlan(s.db, CFG, { plan_id: "mes" }, { publicBaseUrl: CFG.publicBaseUrl });
  const u = [...s.stub.users.values()][0];
  assert.equal(new Date(u.expireAt).getTime(), new Date(doc.expires_at).getTime() + 3 * D);
});

test("fases: vigente, en gracia, vencida tras la gracia, suspendida, revocada", () => {
  const at = (d, status = "active") => ({ status, expires_at: new Date(Date.now() + d * D).toISOString() });
  assert.equal(phase(CFG, at(5)), "active"); assert.equal(phase(CFG, at(-1)), "grace"); assert.equal(phase(CFG, at(-3.5)), "expired");
  assert.equal(phase(CFG, at(-1, "suspended")), "suspended"); assert.equal(phase(CFG, at(5, "revoked")), "revoked");
  assert.equal(phase({}, at(-1)), "expired", "sin gracia configurada, vence al instante");
});

test("agregador: durante la gracia el enlace sirve; pasada la gracia muestra el aviso de vencida", async () => {
  const providers = { get: () => ({ fetchSubscription: async () => ({ status: 200, body: "vless://x#a", headers: {} }) }) };
  const run = (days) => buildSubscription({ token: "t", userAgent: "v2rayN", headers: {}, query: {}, providers, cfg: CFG, locale: "es",
    repo: { getByToken: async () => ({ sub: { status: "active", expires_at: new Date(Date.now() + days * D).toISOString(), accounts: [{ panel_id: "p", status: "active", short_uuid: "x" }] }, panels: { p: { provider: "remnawave" } } }) } });
  const g = await run(-2); assert.equal(g.status, 200); assert.equal(g.headers["x-sub-status"], undefined, "en gracia sirve servidores");
  const f = await run(-4); assert.equal(f.status, 200); assert.equal(f.headers["x-sub-status"], "expired", "fuera de gracia");
});

test("suspendExpired: solo suspende lo que pasó la gracia, lo marca 'expired', apaga el panel y es idempotente", async (t) => {
  const s = await boot(t);
  const vigente = await s.mk(5), gracia = await s.mk(-2), vencida = await s.mk(-4);
  const done = await suspendExpired(s.db, CFG);
  assert.deepEqual(done, [vencida.id]);
  const get = (x) => s.db.collection("subscriptions").findOne({ id: x.id });
  assert.equal((await get(vigente)).status, "active"); assert.equal((await get(gracia)).status, "active");
  const v = await get(vencida); assert.equal(v.status, "suspended"); assert.equal(v.suspended_reason, "expired");
  assert.ok([...s.stub.users.values()].some((u) => u.status === "DISABLED"));
  assert.deepEqual(await suspendExpired(s.db, CFG), [], "segunda pasada no hace nada");
  assert.ok(await s.db.collection("audit_log").findOne({ action: "subscription_auto_suspend", target: vencida.id }));
});

test("extender una suspendida por vencida la reactiva (aquí y en el panel); una suspendida a mano sigue suspendida", async (t) => {
  const s = await boot(t);
  const a = await s.mk(-4), b = await s.mk(-4);
  await suspendExpired(s.db, CFG);
  await s.db.collection("subscriptions").updateOne({ id: b.id }, { $set: { suspended_reason: "manual" } });
  let r = await (await s.call(`/api/subscriptions/${a.id}/extend`, { method: "POST", token: s.token, body: { days: 30 } })).json();
  assert.equal(r.subscription.status, "active"); assert.equal(r.subscription.phase, "active");
  const ua = [...s.stub.users.values()].find((u) => u.username === a.accounts[0].rw_username);
  assert.equal(ua.status, "ACTIVE");
  assert.equal(new Date(ua.expireAt).getTime(), new Date(r.subscription.expires_at).getTime() + 3 * D);
  r = await (await s.call(`/api/subscriptions/${b.id}/extend`, { method: "POST", token: s.token, body: { days: 30 } })).json();
  assert.equal(r.subscription.status, "suspended", "la suspensión manual se respeta");
  assert.equal((await (await s.call(`/api/subscriptions/${b.id}/suspend`, { method: "POST", token: s.token })).json()).subscription.suspended_reason, "manual");
});
