const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const tokens = require("../src/apidocs/tokens");
const { infer, merge, example } = require("../src/apidocs/schema");

const PW = "una-clave-larga-123";
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: "s".repeat(40), smtp: {}, adminTelegramIds: [], adminEmails: [], adminWhatsapp: [] };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const adm = (await (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json()).token;
  return { db, call, adm, app };
}

test("formas: tipos y campos sin valores, mezcla y ejemplo", () => {
  const a = infer({ id: "0b8f7d1e-1234-4abc-9def-001122334455", email: "x@y.com", n: 3, tags: ["a"], at: "2026-12-06T10:00:00Z", secret: "no-se-guarda" });
  assert.equal(JSON.stringify(a).includes("no-se-guarda"), false, "nunca guarda valores");
  assert.deepEqual([a.properties.id.format, a.properties.email.format, a.properties.n.type, a.properties.tags.items.type, a.properties.at.format], ["uuid", "email", "integer", "string", "date-time"]);
  const m = merge(a, infer({ id: "x", n: 1.5, extra: null }));
  assert.deepEqual(m.required.sort(), ["id", "n"], "los campos que no siempre vienen dejan de ser obligatorios"); assert.equal(m.properties.n.type, "number");
  assert.deepEqual(example(infer({ a: 1, b: { c: true } })), { a: 0, b: { c: false } });
});

test("catálogo: todas las rutas con su autenticación y permiso; el uso y los cuerpos se aprenden solos", async (t) => {
  const s = await boot(t);
  await s.call("/api/calendar", { method: "POST", token: s.adm, body: { title: "Renovar dominio", date: "2027-01-10", remind: [7] } });
  await s.call("/api/calendar", { token: s.adm });
  await s.call("/api/calendar/no-existe", { method: "PUT", token: s.adm, body: { title: "x" } });
  const j = await (await s.call("/api/apidocs", { token: s.adm })).json();
  const find = (k) => j.routes.find((r) => r.key === k);
  assert.ok(j.routes.length > 150, `todas las rutas (${j.routes.length})`);
  const post = find("POST /api/calendar");
  assert.equal(post.auth, "admin"); assert.deepEqual(post.permission, { key: "calendar", action: "create" });
  assert.equal(post.stats.count, 1); assert.deepEqual(Object.keys(post.schema.req.properties).sort(), ["date", "remind", "title"]);
  assert.equal(post.schema.res.properties.event.properties.title.type, "string");
  assert.equal(find("GET /api/calendar").stats.count, 1);
  assert.equal(find("PUT /api/calendar/:id").stats.e4, 1); assert.deepEqual(find("PUT /api/calendar/:id").params, ["id"]);
  assert.equal(find("POST /api/bot/outbox/claim").auth, "service");
  assert.equal(find("GET /api/portal/me") ? find("GET /api/portal/me").auth : "client", "client");
  assert.equal(find("GET /api/shop/config").auth, "public");
  const o = await (await s.call("/api/apidocs/openapi.json", { token: s.adm })).json();
  assert.equal(o.openapi, "3.0.3"); assert.ok(o.paths["/api/calendar/{id}"].put); assert.deepEqual(o.paths["/api/calendar"].post["x-permission"], { key: "calendar", action: "create" });
  assert.ok(o.paths["/api/calendar"].post.requestBody.content["application/json"].schema.properties.title);
  // se guarda en la base
  await s.app.locals.recorder.flush();
  assert.equal((await s.db.collection("api_stats").findOne({ id: "POST /api/calendar" })).count, 1);
});

test("tokens de API: permisos del rol, caducidad, IPs, límite, revocar y no gestionan tokens", async (t) => {
  const s = await boot(t);
  let r = await s.call("/api/apidocs/tokens", { method: "POST", token: s.adm, body: { name: "ERP", role: "assistant", rate_per_min: 3 } });
  const tk = await r.json(); assert.equal(r.status, 201); assert.match(tk.token, /^cvpn_/);
  assert.equal(JSON.stringify(await (await s.call("/api/apidocs/tokens", { token: s.adm })).json()).includes(tk.token), false, "el token no se vuelve a mostrar");
  assert.equal((await s.call("/api/clients", { token: tk.token })).status, 200, "el rol Asistente ve clientes");
  assert.equal((await s.call("/api/telegram-admin", { token: tk.token })).status, 403, "y no ve las claves");
  assert.equal((await s.call("/api/clients", { token: tk.token })).status, 200);
  assert.equal((await s.call("/api/clients", { token: tk.token })).status, 429, "límite por minuto");
  assert.equal((await s.call("/api/clients", { token: "cvpn_" + "x".repeat(43) })).status, 401);
  const admTok = await (await s.call("/api/apidocs/tokens", { method: "POST", token: s.adm, body: { name: "Admin bot", role: "admin" } })).json();
  assert.equal((await s.call("/api/apidocs/tokens", { method: "POST", token: admTok.token, body: { name: "x", role: "admin" } })).status, 403, "un token no crea tokens");
  assert.equal((await s.call("/api/apidocs", { token: admTok.token })).status, 200, "pero sí lee la documentación");
  await s.call(`/api/apidocs/tokens/${admTok.id}/revoke`, { method: "POST", token: s.adm });
  assert.equal((await s.call("/api/apidocs", { token: admTok.token })).status, 401, "revocado");
  const ipTok = await tokens.create(s.db, { name: "Fijo", role: "admin", ip_allow: "203.0.113.0/24" });
  assert.equal((await s.call("/api/apidocs", { token: ipTok.token })).status, 403, "IP no permitida");
  assert.ok(tokens.ipOk("203.0.113.77", ["203.0.113.0/24"])); assert.ok(!tokens.ipOk("198.51.100.1", ["203.0.113.0/24"]));
  const exp = await tokens.create(s.db, { name: "Viejo", role: "admin", expires_days: 1 }, { now: Date.now() - 2 * 86400e3 });
  assert.equal((await s.call("/api/apidocs", { token: exp.token })).status, 401, "caducado");
  assert.equal((await s.call("/api/apidocs/tokens", { method: "POST", token: s.adm, body: { name: "x", role: "no-existe" } })).status, 400);
  const list = (await (await s.call("/api/apidocs/tokens", { token: s.adm })).json()).tokens;
  assert.equal(list.find((x) => x.id === tk.id).state, "active"); assert.equal(list.find((x) => x.id === admTok.id).state, "revoked");
});
