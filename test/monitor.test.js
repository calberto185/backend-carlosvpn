const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const tgs = require("../src/admin/telegramSettings");
const monitor = require("../src/monitor");
const calendar = require("../src/monitor/calendar");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const LATER = Date.now() + 10 * 60e3; // pasado el arranque (los bots ya deberían haber informado)
const disk = (pct) => ({ statfs: () => ({ blocks: 100, bsize: 1024 ** 3, bavail: 100 - pct }) });

async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: SVC, smtp: {}, adminTelegramIds: ["900001"], adminEmails: [], adminWhatsapp: [], allowInsecurePanelUrls: true, upstreamTimeoutMs: 2000 };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "sop@test.com", password: PW, role: "support" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, cfg, "rw1", { api_url: stub.url, api_token: TOKEN });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); tgs.resetState(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { cfg, db, call, adm: await login("admin@test.com"), sop: await login("sop@test.com") };
}
const alerts = async (db) => (await db.collection("outbox").find({ kind: "admin_alert" }).toArray()).map((d) => d.text);

test("vigilancia: avisa al caerse algo, repite mientras siga caído y avisa al recuperarse", async (t) => {
  const s = await boot(t);
  // 1ª vuelta: bot de Telegram sin noticias (proceso caído) y disco al 95 %
  let r = await monitor.run(s.db, s.cfg, { now: LATER, skipCerts: true, ...disk(95) });
  const by = Object.fromEntries(r.results.map((x) => [x.key, x]));
  assert.equal(by["panel:rw1"].ok, true); assert.equal(by["node:rw1:n1"].ok, true, "nodo conectado");
  assert.equal(by["bot:telegram"].ok, false); assert.equal(by.disk.ok, false); assert.equal(by.backup.ok, null, "sin registro de copias: no alerta");
  let a = await alerts(s.db);
  assert.equal(a.length, 1, "un solo mensaje con todas las novedades"); assert.match(a[0], /🔴 Bot de Telegram/); assert.match(a[0], /🔴 Disco del servidor: 95% usado/);
  assert.equal((await s.db.collection("outbox").findOne({ kind: "admin_alert" })).to, "900001");
  // 2ª vuelta enseguida: sigue igual, no se repite
  await monitor.run(s.db, s.cfg, { now: LATER + 5 * 60e3, skipCerts: true, ...disk(95) });
  assert.equal((await alerts(s.db)).length, 1);
  // 7 h después: recordatorio
  await monitor.run(s.db, s.cfg, { now: LATER + 7 * 3600e3, skipCerts: true, ...disk(95) });
  a = await alerts(s.db); assert.equal(a.length, 2); assert.match(a[1], /Sigue fallando/);
  // se recupera
  await tgs.setState(s.db, s.cfg, { status: "connected", me: { id: 1, username: "CarlosVMVPNbot" } });
  await monitor.beat(s.db, { name: "backup", ok: true, detail: "OK R2" }, Date.now());
  r = await monitor.run(s.db, s.cfg, { now: Date.now() + 8 * 3600e3, skipCerts: true, ...disk(40) });
  a = await alerts(s.db); assert.equal(a.length, 3); assert.match(a[2], /✅ Resuelto: Disco/);
  // la copia de seguridad: correcta y luego vieja
  r = await monitor.run(s.db, s.cfg, { now: Date.now() + 30 * 3600e3, skipCerts: true, ...disk(40) });
  assert.equal(r.results.find((x) => x.key === "backup").ok, false, "más de 26 h sin copia");
});

test("vigilancia: panel caído, silenciar y API del panel", async (t) => {
  const s = await boot(t);
  await s.db.collection("panels").updateOne({ id: "rw1" }, { $set: { api_url: "http://127.0.0.1:1" } });
  await monitor.setMuted(s.db, "disk", true);
  const r = await monitor.run(s.db, s.cfg, { now: LATER, skipCerts: true, ...disk(99) });
  assert.equal(r.results.find((x) => x.key === "panel:rw1").ok, false);
  const a = await alerts(s.db); assert.match(a[0], /Panel rw1: No responde/); assert.doesNotMatch(a[0], /Disco/, "silenciado");
  let j = await (await s.call("/api/monitor", { token: s.adm })).json();
  assert.ok(j.checks.find((x) => x.key === "disk").muted); assert.ok(j.domains.includes("vpn.carlosvm.me"));
  assert.equal((await s.call("/api/monitor", { method: "PUT", token: s.adm, body: { interval_min: 0 } })).status, 400);
  j = await (await s.call("/api/monitor", { method: "PUT", token: s.adm, body: { interval_min: 10, disk_pct: 90 } })).json(); assert.equal(j.settings.interval_min, 10);
  assert.equal((await s.call("/api/monitor/test", { method: "POST", token: s.adm })).status, 200);
  assert.equal((await s.call("/api/bot/monitor/beat", { method: "POST", headers: { "x-service-key": SVC }, body: { name: "backup", ok: false, detail: "ERROR R2" } })).status, 200);
  assert.equal((await s.db.collection("monitor_beats").findOne({ id: "backup" })).ok, false);
  assert.equal((await s.call("/api/bot/monitor/beat", { method: "POST", body: { name: "backup" } })).status, 401);
});

test("agenda: eventos iniciales una vez, avisos N días antes y CRUD con permisos", async (t) => {
  const s = await boot(t);
  assert.equal(await calendar.seed(s.db), calendar.SEED.length); assert.equal(await calendar.seed(s.db), 0, "solo una vez");
  const list = await calendar.list(s.db);
  const gd = list.find((e) => e.seed === "godaddy-pat"); assert.equal(gd.date, "2027-12-05"); assert.deepEqual(gd.remind, [30, 7, 1]);
  assert.ok(list.some((e) => e.seed === "restore-test" && e.date === null), "pendientes sin fecha");
  const at = (d) => Date.parse(`${d}T15:00:00Z`);
  assert.equal((await calendar.due(s.db, { now: at("2027-11-01") })).length, 0);
  let due = await calendar.due(s.db, { now: at("2027-11-05") }); assert.deepEqual(due.map((x) => [x.event.seed, x.days]).sort(), [["brevo-smtp", 30], ["godaddy-pat", 30]]);
  assert.equal((await calendar.due(s.db, { now: at("2027-11-05") })).length, 0, "no se repite");
  due = await calendar.due(s.db, { now: at("2027-12-01") }); assert.equal(due.length, 2, "el de 7 días, aunque se atrasó"); assert.equal(due[0].days, 4);
  // por la API
  let r = await s.call("/api/calendar", { method: "POST", token: s.adm, body: { title: "Renovar carlosvm.me", date: "2027-03-10", category: "renewal", remind: "30, 7" } });
  const ev = (await r.json()).event; assert.equal(r.status, 201); assert.deepEqual(ev.remind, [30, 7]);
  r = await s.call(`/api/calendar/${ev.id}`, { method: "PUT", token: s.adm, body: { done: true } }); assert.equal((await r.json()).event.done, true);
  assert.equal((await s.call("/api/calendar", { method: "POST", token: s.adm, body: { title: "", date: "x" } })).status, 400);
  assert.equal((await s.call("/api/calendar", { token: s.sop })).status, 403, "soporte no ve la agenda");
  assert.equal((await s.call(`/api/calendar/${ev.id}`, { method: "DELETE", token: s.adm })).status, 200);
  // el aviso de la agenda sale por la vigilancia
  await calendar.create(s.db, { title: "Mañana toca", date: calendar.today(LATER + 86400e3), remind: [1] });
  await monitor.run(s.db, s.cfg, { now: LATER, skipCerts: true, ...disk(10) });
  assert.ok((await alerts(s.db)).some((x) => /📅 Mañana: Mañana toca/.test(x)));
});
