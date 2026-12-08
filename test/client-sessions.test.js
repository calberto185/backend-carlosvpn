// Sesiones de mivpn desde el panel: verlas, cerrarlas (una, de un cliente, de todos) al instante, y bloquear/suspender con efecto en la VPN.
const test = require("node:test");
const assert = require("node:assert/strict");
const WebSocket = require("ws");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const portal = require("../src/portal/service");
const { attachRealtime } = require("../src/realtime/ws");

const PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32) };
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email, password: PW, role });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const rt = attachRealtime(server, { db, cfg: CFG });
  t.after(() => { rt.close(); server.closeAllConnections(); server.close(); });
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  for (const id of ["ana", "beto"]) await db.collection("clients").insertOne({ id, name: id, state: "activo", tags: [], notes: [], pipeline_stage: "activo", portal: { password_hash: "x" }, createdAt: new Date() });
  return { db, port, call, login };
}
// Socket de mivpn con la cookie de sesión; resuelve el código con que el servidor lo cierra.
function portalSocket(port, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/portal/ws`, { headers: { cookie: `cvpn_portal=${token}`, origin: `http://127.0.0.1:${port}` } });
    const closed = new Promise((r) => ws.on("close", (code) => r(code)));
    ws.on("open", () => resolve({ ws, closed }));
    ws.on("error", () => {});
  });
}
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("timeout"), ms))]);

test("ver sesiones y cerrarlas al instante (una, las de un cliente, las de todos)", async (t) => {
  const s = await boot(t);
  const ana = await s.db.collection("clients").findOne({ id: "ana" });
  const a1 = await portal.createSession(s.db, ana, { ip: "1.2.3.4", ua: UA });
  const a2 = await portal.createSession(s.db, ana, { ip: "5.6.7.8", ua: "Mozilla/5.0 (Windows NT 10.0) Chrome/120" });
  const ger = await s.login("gerente@test.com"), sup = await s.login("soporte@test.com");

  const ov = await (await s.call("/api/client-sessions", { token: ger })).json();
  assert.equal(ov.clients.ana.sessions, 2); assert.equal(ov.clients.ana.online, true); assert.equal(ov.clients.beto, undefined);
  const list = (await (await s.call("/api/clients/ana/sessions", { token: ger })).json()).sessions;
  assert.equal(list.length, 2); assert.ok(list.some((x) => /iPhone/.test(x.device) && x.ip === "1.2.3.4"));

  // Cerrar una: la pestaña abierta de esa sesión se cierra al instante; la otra sigue.
  const w1 = await portalSocket(s.port, a1.token), w2 = await portalSocket(s.port, a2.token);
  const one = list.find((x) => x.ip === "1.2.3.4").id;
  assert.equal((await s.call(`/api/clients/ana/sessions/${one}`, { method: "DELETE", token: sup })).status, 403, "soporte solo ve");
  assert.equal((await s.call(`/api/clients/ana/sessions/${one}`, { method: "DELETE", token: ger })).status, 200, "el gestor puede cerrar");
  assert.equal(await within(w1.closed, 1500), 4001);
  assert.equal(await within(w2.closed, 300), "timeout", "la otra sesión sigue abierta");
  assert.equal(await portal.clientFromSession(s.db, a1.token), null);
  assert.ok(await portal.clientFromSession(s.db, a2.token));

  // Todas las del cliente.
  assert.equal((await (await s.call("/api/clients/ana/sessions/close", { method: "POST", token: ger })).json()).closed, 1);
  assert.equal(await within(w2.closed, 1500), 4001);

  // Las de todos: pide confirmación.
  const beto = await s.db.collection("clients").findOne({ id: "beto" });
  await portal.createSession(s.db, beto, { ua: UA }); await portal.createSession(s.db, ana, { ua: UA });
  assert.equal((await s.call("/api/client-sessions/close-all", { method: "POST", token: ger, body: {} })).status, 400);
  const all = await (await s.call("/api/client-sessions/close-all", { method: "POST", token: ger, body: { confirm: "CERRAR" } })).json();
  assert.deepEqual(all, { sessions: 2, clients: 2 });
  assert.equal((await s.db.collection("portal_sessions").find({}).toArray()).length, 0);
});

test("bloquear / suspender / reactivar: efecto inmediato en la VPN y en mivpn", async (t) => {
  const s = await boot(t);
  const fut = new Date(Date.now() + 20 * 864e5).toISOString(), past = new Date(Date.now() - 864e5).toISOString();
  await s.db.collection("subscriptions").insertOne({ id: "s1", client_id: "ana", status: "active", expires_at: fut, accounts: [] });
  await s.db.collection("subscriptions").insertOne({ id: "s2", client_id: "ana", status: "suspended", suspended_reason: "manual", expires_at: fut, accounts: [] });
  const ana = await s.db.collection("clients").findOne({ id: "ana" });
  const sess = await portal.createSession(s.db, ana, { ua: UA });
  const w = await portalSocket(s.port, sess.token);
  const ger = await s.login("gerente@test.com");
  const st = async (state) => (await s.call("/api/clients/ana", { method: "PATCH", token: ger, body: { state } })).json();
  const sub = async (id) => s.db.collection("subscriptions").findOne({ id });

  let r = await st("suspendido");
  assert.deepEqual(r.effect.suspended, ["s1"]); assert.equal(r.effect.sessions, 0, "suspendido: puede seguir en mivpn para pagar");
  assert.equal((await sub("s1")).suspended_reason, "client_suspended");
  assert.equal((await sub("s2")).suspended_reason, "manual", "las pausadas a mano no se tocan");
  r = await st("bloqueado");
  assert.equal(r.effect.sessions, 1); assert.equal(await within(w.closed, 1500), 4001, "bloqueado: fuera de mivpn al instante");
  assert.equal((await sub("s1")).suspended_reason, "client_blocked");
  await s.db.collection("subscriptions").insertOne({ id: "s3", client_id: "ana", status: "suspended", suspended_reason: "client_blocked", expires_at: past, accounts: [] });
  r = await st("activo");
  assert.deepEqual(r.effect.resumed, ["s1"]);
  assert.equal((await sub("s1")).status, "active"); assert.equal((await sub("s2")).status, "suspended");
  assert.equal((await sub("s3")).suspended_reason, "expired", "la que venció mientras estaba bloqueada queda vencida (se reactiva al pagar)");
  assert.ok(await s.db.collection("audit_log").findOne({ action: "client_state" }));
});
