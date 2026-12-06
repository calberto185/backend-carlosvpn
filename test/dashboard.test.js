const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");

const PW = "una-clave-larga-123", DAY = 86400e3;
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: "s".repeat(40), graceDays: 3, smtp: {}, adminTelegramIds: [], adminEmails: [], adminWhatsapp: [] };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "ayuda@test.com", password: PW, role: "assistant" });
  const now = Date.now();
  for (const c of [{ id: "c1", name: "Ana", country: "PE", source: "telegram", pipeline_stage: "activo", createdAt: new Date(now - 2 * DAY) }, { id: "c2", name: "Iván", country: "RU", source: "whatsapp", pipeline_stage: "lead", createdAt: new Date(now - 40 * DAY) }])
    await db.collection("clients").insertOne(c);
  await db.collection("subscriptions").insertOne({ id: "s1", client_id: "c1", status: "active", plan_id: "m", expires_at: new Date(now + 2 * DAY).toISOString() });
  await db.collection("subscriptions").insertOne({ id: "s2", client_id: "c2", status: "active", plan_id: "m", expires_at: new Date(now - 1 * DAY).toISOString() });
  await db.collection("payments").insertOne({ id: "p1", client_id: "c1", amount: 18, currency: "PEN", state: "paid", plan_id: "m", plan_snapshot: { names: { es: "Mensual" } }, method_id: "yape", paid_at: new Date(now), createdAt: new Date(now) });
  await db.collection("payments").insertOne({ id: "p2", client_id: "c2", amount: 500, currency: "RUB", state: "verifying", plan_id: "m", method_id: "sbp", method_snapshot: { names: { es: "СБП" } }, createdAt: new Date(now - 3600e3), updatedAt: new Date(now - 3600e3) });
  await db.collection("messages").insertOne({ id: "m1", client_id: "c2", direction: "in", text: "hola", read: false, createdAt: new Date(now) });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { db, call, adm: await login("admin@test.com"), help: await login("ayuda@test.com") };
}

test("resumen: bloques según permiso del rol y configurables por el admin", async (t) => {
  const s = await boot(t);
  const j = (r) => r.json();
  const a = await j(await s.call("/api/dashboard", { token: s.adm }));
  assert.equal(a.can_config, true);
  const W = Object.fromEntries(a.widgets.map((w) => [w.id, w]));
  assert.ok(W.finance_kpis && W.activity && W.monitor, "el admin ve todo");
  assert.equal(W.subs_kpis.items[0].value, 1); assert.equal(W.subs_kpis.items[1].value, 1, "vence en 2 días"); assert.equal(W.subs_kpis.items[2].value, 1, "en gracia");
  assert.equal(W.payments_kpis.items[0].value, 1); assert.equal(W.pending_payments.items[0].text, "Iván");
  assert.equal(W.clients_kpis.items[1].value, 1, "1 cliente nuevo en 30 días");
  assert.equal(W.inbox.badge, 1); assert.equal(W.sales_daily.labels.length, 30); assert.equal(W.sales_daily.series[0].values.at(-1), 1);
  // El Asistente no ve finanzas ni actividad (sin permiso) y no puede configurar.
  let h = await j(await s.call("/api/dashboard", { token: s.help }));
  const hid = h.widgets.map((w) => w.id);
  assert.equal(h.can_config, false); assert.ok(!hid.includes("finance_kpis") && !hid.includes("activity")); assert.ok(hid.includes("pending_payments"));
  assert.equal((await s.call("/api/dashboard/config", { token: s.help })).status, 403);
  assert.equal((await s.call("/api/dashboard/config/assistant", { method: "PUT", token: s.help, body: { widgets: [] } })).status, 403);
  // El admin le deja solo 2 bloques y en ese orden; uno sin permiso (finance_kpis) no se muestra igual.
  const cv = await j(await s.call("/api/dashboard/config/assistant", { method: "PUT", token: s.adm, body: { widgets: ["inbox", "subs_kpis", "finance_kpis", "nada"] } }));
  const ar = cv.roles.find((r) => r.name === "assistant");
  assert.deepEqual(ar.widgets, ["inbox", "subs_kpis", "finance_kpis"]); assert.ok(!ar.allowed.includes("finance_kpis"));
  h = await j(await s.call("/api/dashboard", { token: s.help }));
  assert.deepEqual(h.widgets.map((w) => w.id), ["inbox", "subs_kpis"]);
  // Restablecer → vuelve a ver todo lo permitido.
  await s.call("/api/dashboard/config/assistant", { method: "PUT", token: s.adm, body: { widgets: null } });
  assert.deepEqual((await j(await s.call("/api/dashboard", { token: s.help }))).widgets.map((w) => w.id), hid);
  assert.equal((await s.call("/api/dashboard/config/nadie", { method: "PUT", token: s.adm, body: { widgets: [] } })).status, 400);
});
