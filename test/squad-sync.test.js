// Squads del servidor → también a los clientes que ya existen en Remnawave (no solo a los nuevos).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const rolesSvc = require("../src/auth/roles");

const PW = "una-clave-larga-123";
const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222", X = "33333333-3333-4333-8333-333333333333";
const CFG = { brandName: "Carlos VPN", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 2000,
  subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), allowPrivatePanelUrls: true };

test("al cambiar los squads del servidor se aplican a los clientes existentes (añadidos y quitados; los manuales se respetan)", async (t) => {
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN, squad_uuids: [A] });
  await plans.createPlan(db, { id: "mensual", names: { es: "M" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true });
  const s1 = (await remna.provisionFromPlan(db, CFG, { plan_id: "mensual", label: "Ana" }, { publicBaseUrl: CFG.publicBaseUrl })).doc;
  const s2 = (await remna.provisionFromPlan(db, CFG, { plan_id: "mensual", label: "Beto" }, { publicBaseUrl: CFG.publicBaseUrl })).doc;
  const s3 = (await remna.provisionFromPlan(db, CFG, { plan_id: "mensual", label: "Revocado" }, { publicBaseUrl: CFG.publicBaseUrl })).doc;
  await db.collection("subscriptions").updateOne({ id: s3.id }, { $set: { status: "revoked" } });
  const user = (s) => [...stub.users.values()].find((u) => u.username === s.accounts[0].rw_username);
  user(s2).activeInternalSquads = [A, X]; // squad puesto a mano en Remnawave
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token } = {}) => { const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const tok = (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).body.token;

  // Se activa B en el servidor → Ana y Beto lo reciben; el revocado no.
  let r = await call("/api/panels/rw1", { method: "PATCH", token: tok, body: { squad_uuids: [A, B] } });
  assert.equal(r.status, 200); assert.equal(r.body.squad_sync.updated, 2); assert.equal(r.body.squad_sync.failed, 0);
  assert.deepEqual(user(s1).activeInternalSquads.sort(), [A, B].sort());
  assert.deepEqual(user(s2).activeInternalSquads.sort(), [A, B, X].sort());
  assert.deepEqual(user(s3).activeInternalSquads, [A], "revocada: no se toca");
  // Se quita A → se retira; el manual X se mantiene.
  r = await call("/api/panels/rw1", { method: "PATCH", token: tok, body: { squad_uuids: [B] } });
  assert.equal(r.body.squad_sync.updated, 2);
  assert.deepEqual(user(s1).activeInternalSquads, [B]);
  assert.deepEqual(user(s2).activeInternalSquads.sort(), [B, X].sort());
  // Sin cambios de squads: no se sincroniza nada.
  r = await call("/api/panels/rw1", { method: "PATCH", token: tok, body: { name: "Principal" } });
  assert.equal(r.body.squad_sync, null);
  // «Aplicar a todos»: a quien le falte (p. ej. se lo quitaron a mano) se le vuelve a poner.
  user(s1).activeInternalSquads = [];
  r = await call("/api/panels/rw1/sync-squads", { method: "POST", token: tok });
  assert.equal(r.status, 200); assert.equal(r.body.updated, 1); assert.equal(r.body.unchanged, 1);
  assert.deepEqual(user(s1).activeInternalSquads, [B]);
});
