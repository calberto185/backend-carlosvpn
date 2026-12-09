const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const usage = require("../src/usage");
const remna = require("../src/admin/remna");

const PW = "una-clave-larga-123", DAY = 864e5, GB = 1024 ** 3;
test("uso por cliente: consumo diario por diferencia, banderas (abuso, tráfico, dispositivos, sin conexión) y avisos una vez al día", async (t) => {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: "s".repeat(40), graceDays: 3, smtp: {}, adminTelegramIds: ["900001"], adminEmails: [], adminWhatsapp: [] };
  const db = memDb(); await rolesSvc.seedRoles(db); await db.collection("settings").insertOne({ id: "portal_contacts", email: false, telegram: false, whatsapp: false }); // estas pruebas no tratan de datos obligatorios
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "ayuda@test.com", password: PW, role: "assistant" });
  const now = Date.now(), exp = new Date(now + 20 * DAY).toISOString(), old = new Date(now - 10 * DAY);
  await db.collection("plans").insertOne({ id: "m", names: { es: "Mensual" }, hwid_limit: 2 });
  for (const [id, name] of [["a", "Ana"], ["b", "Beto"], ["c", "Carla"]]) {
    await db.collection("clients").insertOne({ id, name });
    await db.collection("subscriptions").insertOne({ id: `s${id}`, client_id: id, plan_id: "m", status: "active", expires_at: exp, createdAt: old, accounts: [{ panel_id: "rw1", rw_username: `u${id}` }] });
  }
  // Panel falso: lo que devolvería Remnawave en cada vuelta.
  let tick = 0;
  const LIVE = [
    { sa: [10 * GB, 0, 0, now - 60e3], sb: [1 * GB, 9 * GB, 10 * GB, now - 3600e3], sc: null },
    { sa: [72 * GB, 0, 0, now - 60e3], sb: [1.5 * GB, 9.5 * GB, 10 * GB, now - 3600e3], sc: null },
  ];
  t.mock.method(remna, "liveSubscriptions", async () => {
    const L = LIVE[Math.min(tick++, LIVE.length - 1)], subs = {};
    for (const [k, v] of Object.entries(L)) subs[k] = v ? { accounts: [{ found: true, lifetime_bytes: v[0] }], used_bytes: v[1], limit_bytes: v[2], online_at: new Date(v[3]).toISOString() } : { accounts: [{ found: false }] };
    return { panels: [{ panel_id: "rw1", ok: true }], subs };
  });
  t.mock.method(remna, "listHwid", async (_db, _cfg, sub) => [{ panel_id: "rw1", total: sub.id === "sb" ? 2 : 1 }]);
  await usage.collect(db, cfg, { now });
  assert.equal((await db.collection("usage_daily").find({}).toArray()).length, 0, "primera vuelta: solo se toma la referencia");
  await usage.collect(db, cfg, { now: now + 3600e3 });
  const daily = await db.collection("usage_daily").find({}).toArray();
  assert.equal(daily.find((d) => d.sub_id === "sa").bytes, 62 * GB); assert.equal(daily.find((d) => d.sub_id === "sb").bytes, 0.5 * GB);
  const o = await usage.overview(db, cfg, { days: 7, now: now + 3600e3 });
  const R = Object.fromEntries(o.rows.map((r) => [r.sub_id, r]));
  assert.deepEqual(R.sa.flags, ["abuse"]); assert.deepEqual(R.sb.flags.sort(), ["devices", "traffic"]); assert.deepEqual(R.sc.flags, ["never"]);
  assert.equal(o.rows[0].sub_id, "sa", "ranking por consumo"); assert.equal(o.kpis.abuse, 1); assert.equal(o.kpis.never, 1);
  const monday = new Date(now + 3600e3 - 5 * 3600e3).getUTCDay() === 1; // los lunes se suma el resumen de inactivos
  assert.equal(await usage.alerts(db, cfg, { now: now + 3600e3 }), monday ? 4 : 3);
  assert.equal(await usage.alerts(db, cfg, { now: now + 2 * 3600e3 }), 0, "una vez al día");
  const msg = await db.collection("outbox").findOne({ kind: "admin_alert" });
  assert.match(msg.text, /Consumo muy alto: Ana/); assert.match(msg.text, /Beto está en el límite de dispositivos \(2\/2\)/);
  if (monday) assert.match(msg.text, /nunca se conectaron/);
  // El resumen semanal de inactivos solo sale en lunes (hora de Lima).
  const nextMonday = (() => { const d = new Date(now - 5 * 3600e3); /* fecha de Lima, no la UTC (de noche ya es «mañana» en UTC) */ d.setUTCDate(d.getUTCDate() + ((8 - new Date(now - 5 * 3600e3).getUTCDay()) % 7 || 7)); d.setUTCHours(17, 0, 0, 0); return d.getTime(); })();
  for (const a of await db.collection("usage_alerts").find({}).toArray()) await db.collection("usage_alerts").deleteOne({ id: a.id });
  assert.equal(await usage.alerts(db, cfg, { now: nextMonday }) >= 1, true);
  assert.ok((await db.collection("outbox").find({ kind: "admin_alert" }).toArray()).some((m) => /nunca se conectaron/.test(m.text)), "resumen de inactivos el lunes");
  // Permisos y API.
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (p, { method = "GET", body, token } = {}) => fetch(base + p, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const adm = await login("admin@test.com"), help = await login("ayuda@test.com");
  assert.equal((await call("/api/usage", { token: help })).status, 200, "el Asistente ve el uso");
  assert.equal((await call("/api/usage/settings", { method: "PUT", token: help, body: { abuse_gb_day: 5 } })).status, 403);
  assert.equal((await (await call("/api/usage/settings", { method: "PUT", token: adm, body: { abuse_gb_day: 100 } })).json()).abuse_gb_day, 100);
  const cu = await (await call("/api/usage/clients/a?days=7", { token: adm })).json();
  assert.equal(cu.total, 62 * GB); assert.equal(cu.series.length, 7);
});
