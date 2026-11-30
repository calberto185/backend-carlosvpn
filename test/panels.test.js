const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const plans = require("../src/admin/plans");
const { stubPanel, TOKEN } = require("./helpers/rwstub");

const KEY = "ab".repeat(32);
const PW = "una-clave-larga-123";
const BASE_CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY };

async function boot(t, extra = {}) {
  const cfg = { ...BASE_CFG, allowInsecurePanelUrls: true, ...extra };
  const db = memDb(); await rolesSvc.seedRoles(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email, password: PW, role });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { db, cfg, call, login };
}
const form = (stub, extra = {}) => ({ id: "rw2", provider: "remnawave", name: "Remnawave 2", sub_url: "https://sub2.test", api_url: stub.url, api_token: TOKEN, ...extra });

test("alta de panel desde el navegador: verifica, cifra el token, no lo devuelve ni lo audita", async (t) => {
  const stub = await stubPanel(t); const s = await boot(t); const tok = await s.login("admin@test.com");
  const SQ = "11111111-1111-4111-8111-111111111111";
  const r = await s.call("/api/panels", { method: "POST", token: tok, body: form(stub, { squad_uuids: [SQ, SQ], caddy_key: "caddy-secreta-12345" }) });
  assert.equal(r.status, 201);
  const txt = await r.text();
  assert.ok(!txt.includes(TOKEN) && !txt.includes("caddy-secreta"), "la respuesta no filtra secretos");
  const p = JSON.parse(txt).panel;
  assert.deepEqual([p.id, p.has_token, p.squad_uuids], ["rw2", true, [SQ]]);
  const saved = await s.db.collection("panels").findOne({ id: "rw2" });
  assert.notEqual(saved.api_token, TOKEN); assert.ok(!JSON.stringify(saved).includes(TOKEN), "cifrado en la base");
  const audit = JSON.stringify(await s.db.collection("audit_log").find({}).toArray());
  assert.ok(audit.includes("panel_create") && !audit.includes(TOKEN) && !audit.includes("caddy-secreta"), "auditado sin secretos");
  const list = await (await s.call("/api/panels", { token: tok })).json();
  assert.equal(list.panels.length, 1);
  assert.deepEqual(list.providers.filter((x) => x.available).map((x) => x.id), ["remnawave"]);
  assert.ok(!JSON.stringify(list).includes(TOKEN));
});

test("alta: token incorrecto no guarda nada; skip_check guarda sin verificar; validaciones", async (t) => {
  const stub = await stubPanel(t); const s = await boot(t); const tok = await s.login("admin@test.com");
  const bad = await s.call("/api/panels", { method: "POST", token: tok, body: form(stub, { api_token: "otro-token-incorrecto-123" }) });
  assert.equal(bad.status, 400); const bj = await bad.json(); assert.equal(bj.checks.health.ok, false);
  assert.ok(!JSON.stringify(bj).includes("otro-token-incorrecto"), "el error no repite el token");
  assert.equal((await s.db.collection("panels").find({}).toArray()).length, 0, "no queda un panel a medias");
  assert.equal((await s.call("/api/panels", { method: "POST", token: tok, body: form(stub, { api_token: "otro-token-incorrecto-123", skip_check: true }) })).status, 201);
  for (const [extra, why] of [[{ provider: "pasarguard" }, "proveedor no disponible"], [{ provider: "nada" }, "proveedor desconocido"], [{ id: "x" }, "id corto"], [{ api_token: "corto" }, "token corto"], [{ sub_url: "ftp://x" }, "sub_url"], [{ squad_uuids: ["no-uuid"] }, "squad inválido"], [{ id: "rw2" }, "id repetido"]]) {
    assert.equal((await s.call("/api/panels", { method: "POST", token: tok, body: form(stub, { id: "rw9", ...extra }) })).status, 400, why);
  }
});

test("la URL de la API: en producción exige https y rechaza direcciones internas", async (t) => {
  const s = await boot(t, { allowInsecurePanelUrls: false }); const tok = await s.login("admin@test.com");
  for (const u of ["http://panel.ejemplo.com", "https://localhost", "https://127.0.0.1:3000", "https://10.0.0.5", "https://192.168.1.10", "https://172.20.0.2", "https://169.254.169.254", "https://mongo.internal", "https://[::1]", "no-es-url"]) {
    const r = await s.call("/api/panels/test", { method: "POST", token: tok, body: { api_url: u, api_token: TOKEN } });
    assert.equal(r.status, 400, u);
  }
});

test("permisos: solo admin crea, prueba, edita y borra; soporte y gerente no", async (t) => {
  const stub = await stubPanel(t); const s = await boot(t);
  const adm = await s.login("admin@test.com");
  await s.call("/api/panels", { method: "POST", token: adm, body: form(stub) });
  // Aunque el rol "gerente" tenga marcado el permiso completo de Servidores, las operaciones con secretos siguen siendo solo del admin.
  const mgr = await s.db.collection("roles").findOne({ name: "manager" });
  await s.db.collection("roles").updateOne({ id: mgr.id }, { $set: { routePermissions: { ...mgr.routePermissions, "settings/servers": { view: true, create: true, update: true, delete: true } } } });
  await rolesSvc.invalidate?.(s.db, "manager");
  for (const who of ["gerente@test.com", "soporte@test.com"]) {
    const tk = await s.login(who);
    for (const [m, path, body] of [["POST", "/api/panels", form(stub, { id: "rw3" })], ["POST", "/api/panels/test", { api_url: stub.url, api_token: TOKEN }], ["PATCH", "/api/panels/rw2", { name: "x" }], ["DELETE", "/api/panels/rw2"]]) {
      assert.equal((await s.call(path, { method: m, token: tk, body })).status, 403, `${who} ${m} ${path}`);
    }
  }
  assert.equal((await s.call("/api/panels/test", { method: "POST", body: { api_url: stub.url, api_token: TOKEN } })).status, 401);
  assert.equal((await s.db.collection("panels").find({}).toArray()).length, 1);
});

test("probar conexión: no guarda nada, lista los squads, y con panel_id usa el token guardado", async (t) => {
  const stub = await stubPanel(t); const s = await boot(t); const tok = await s.login("admin@test.com");
  const r = await (await s.call("/api/panels/test", { method: "POST", token: tok, body: { api_url: stub.url, api_token: TOKEN } })).json();
  assert.equal(r.ok, true); assert.deepEqual(r.squads, [{ uuid: "s1", name: "", inbounds: 0, members: 0 }]);
  assert.equal((await s.db.collection("panels").find({}).toArray()).length, 0, "probar no guarda");
  const bad = await (await s.call("/api/panels/test", { method: "POST", token: tok, body: { api_url: stub.url, api_token: "token-equivocado-123456" } })).json();
  assert.equal(bad.ok, false); assert.ok(!JSON.stringify(bad).includes("token-equivocado"));
  await s.call("/api/panels", { method: "POST", token: tok, body: form(stub) });
  const again = await (await s.call("/api/panels/test", { method: "POST", token: tok, body: { panel_id: "rw2" } })).json();
  assert.equal(again.ok, true, "usa el token guardado sin reenviarlo");
  assert.equal((await s.call("/api/panels/test", { method: "POST", token: tok, body: { panel_id: "no-existe" } })).status, 400);
});

test("editar: el token solo se cambia si se envía uno nuevo; squads y URL se validan", async (t) => {
  const stub = await stubPanel(t); const s = await boot(t); const tok = await s.login("admin@test.com");
  await s.call("/api/panels", { method: "POST", token: tok, body: form(stub, { caddy_key: "caddy-secreta-12345" }) });
  const before = (await s.db.collection("panels").findOne({ id: "rw2" })).api_token;
  const SQ = "22222222-2222-4222-8222-222222222222";
  const r = await s.call("/api/panels/rw2", { method: "PATCH", token: tok, body: { name: "Principal", squad_uuids: [SQ], api_token: "" } });
  assert.equal(r.status, 200); const p = (await r.json()).panel;
  assert.deepEqual([p.name, p.squad_uuids, p.api_ok], ["Principal", [SQ], null]);
  assert.equal((await s.db.collection("panels").findOne({ id: "rw2" })).api_token, before, "token intacto");
  await s.call("/api/panels/rw2", { method: "PATCH", token: tok, body: { api_token: "nuevo-token-de-api-123456" } });
  assert.notEqual((await s.db.collection("panels").findOne({ id: "rw2" })).api_token, before, "token reemplazado");
  assert.ok((await s.db.collection("panels").findOne({ id: "rw2" })).caddy_key, "caddy intacta");
  await s.call("/api/panels/rw2", { method: "PATCH", token: tok, body: { clear_caddy: true } });
  assert.equal((await s.db.collection("panels").findOne({ id: "rw2" })).caddy_key, "");
  for (const body of [{ squad_uuids: ["x"] }, { api_url: "no-url" }, { name: "  " }, { sub_url: "x" }, { api_token: "corto" }]) assert.equal((await s.call("/api/panels/rw2", { method: "PATCH", token: tok, body })).status, 400, JSON.stringify(body));
  assert.equal((await s.call("/api/panels/nada", { method: "PATCH", token: tok, body: { name: "x" } })).status, 400);
  const audit = JSON.stringify(await s.db.collection("audit_log").find({}).toArray());
  assert.ok(!audit.includes("nuevo-token") && audit.includes("token_replaced"));
});

test("borrar: bloqueado si un plan o una suscripción lo usan", async (t) => {
  const stub = await stubPanel(t); const s = await boot(t); const tok = await s.login("admin@test.com");
  await s.call("/api/panels", { method: "POST", token: tok, body: form(stub) });
  const plan = await plans.createPlan(s.db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 1, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw2"] });
  let r = await s.call("/api/panels/rw2", { method: "DELETE", token: tok });
  assert.equal(r.status, 400); assert.ok((await r.json()).message.includes("mensual"));
  await s.db.collection("plans").updateOne({ id: plan.id }, { $set: { panel_ids: [] } });
  await s.db.collection("subscriptions").insertOne({ id: "s1", accounts: [{ panel_id: "rw2", short_uuid: "abcd1234" }] });
  r = await s.call("/api/panels/rw2", { method: "DELETE", token: tok }); assert.equal(r.status, 400); assert.ok((await r.json()).message.includes("suscripci"));
  await s.db.collection("subscriptions").deleteMany({});
  assert.equal((await s.call("/api/panels/rw2", { method: "DELETE", token: tok })).status, 200);
  assert.equal((await s.db.collection("panels").find({}).toArray()).length, 0);
});
