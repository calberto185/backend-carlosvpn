// Agentes de nodo: clave por nodo, eventos que avisan al admin y DNS solo del subdominio propio (token de GoDaddy cifrado).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");

const PW = "una-clave-larga-123";
const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.test", portalUrl: "https://mivpn.test", panelUrl: "https://panel.test", smtp: {}, encryptionKey: "ab".repeat(32), sessionTtlHours: 12, rateLimitPerMin: 1000, adminTelegramIds: ["900001"], defaultLocale: "es" };

test("rotación de IPs: el panel registra nodos; cada nodo con su clave avisa y cambia solo SU DNS", async (t) => {
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "sop@test.com", password: PW, role: "support" });
  const gd = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith("https://api.godaddy.com")) {
      gd.push({ url: String(url), method: init.method || "GET", auth: init.headers.Authorization, body: init.body });
      if ((init.method || "GET") === "PUT") return new Response("", { status: 200 });
      const last = gd.filter((x) => x.method === "PUT").pop();
      return new Response(JSON.stringify(JSON.parse(last.body)), { status: 200 });
    }
    return fetch(url, init);
  };
  const app = createApp({ repo: {}, providers: {}, cfg, db, fetchImpl });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = "GET", body, token, headers = {} } = {}) => { const r = await fetch(base + p, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => null) }; };
  const login = async (e) => (await call("/api/auth/login", { method: "POST", body: { email: e, password: PW, mode: "token" } })).json.token;
  const tk = await login("admin@test.com"), sup = await login("sop@test.com");

  assert.equal((await call("/api/node-agents", { method: "POST", token: sup, body: { name: "x" } })).status, 403);
  const c = await call("/api/node-agents", { method: "POST", token: tk, body: { name: "Finland-16", domain: "carlosvm.me", record: "srv-finland-16" } });
  assert.equal(c.status, 201); assert.match(c.json.key, /^cvn_/);
  const key = c.json.key;
  assert.ok(!JSON.stringify(await db.collection("node_agents").findOne({})).includes(key), "la clave no se guarda en claro");
  assert.equal((await call("/api/node-agents", { method: "POST", token: tk, body: { name: "Otro", domain: "carlosvm.me", record: "srv-finland-16" } })).status, 400, "subdominio de otro nodo");

  const node = (p, body) => call(p, { method: "POST", body, headers: { "x-node-key": key } });
  assert.equal((await call("/api/node/ping", { method: "POST", headers: { "x-node-key": "cvn_mala" } })).status, 401);
  const pg = await node("/api/node/ping", {});
  assert.equal(pg.json.record, "srv-finland-16"); assert.equal(pg.json.domain, "carlosvm.me");

  // Eventos: la rotación de rutina no molesta; el bloqueo sí avisa
  await node("/api/node/event", { type: "exit_rotated", detail: "a → b", exit_ip: "94.237.40.1" });
  await node("/api/node/event", { type: "entry_blocked", detail: "desde Rusia no responde", entry_ip: "94.237.39.9" });
  const al = await db.collection("outbox").find({ kind: "admin_alert" }).toArray();
  assert.equal(al.length, 1); assert.match(al[0].text, /BLOQUEADA desde Rusia — Finland-16/);

  // DNS: sin token → error claro; con token → cambia SOLO su registro
  assert.equal((await node("/api/node/dns", { ip: "94.237.40.2" })).status, 400);
  assert.equal((await call("/api/node-agents/dns-token", { method: "PUT", token: tk, body: { token: "gd_token_largo_de_prueba_123456" } })).json.configured, true);
  assert.ok(!JSON.stringify(await db.collection("settings").findOne({ id: "dns_godaddy" })).includes("gd_token_largo"), "token cifrado");
  assert.equal((await node("/api/node/dns", { ip: "no-ip" })).status, 400);
  const d = await node("/api/node/dns", { ip: "94.237.40.2" });
  assert.equal(d.status, 200); assert.equal(d.json.fqdn, "srv-finland-16.carlosvm.me");
  const put = gd.find((x) => x.method === "PUT");
  assert.equal(put.url, "https://api.godaddy.com/v1/domains/carlosvm.me/records/A/srv-finland-16"); assert.equal(put.auth, "Bearer gd_token_largo_de_prueba_123456");
  const list = (await call("/api/node-agents", { token: tk })).json;
  assert.equal(list.agents[0].entry_ip, "94.237.40.2"); assert.equal(list.agents[0].exit_ip, "94.237.40.1"); assert.equal(list.dns.configured, true);
  assert.ok(!("key_hash" in list.agents[0]));
});
