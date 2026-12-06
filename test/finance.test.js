const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const fin = require("../src/finance");

const PW = "una-clave-larga-123", DAY = 86400e3;
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: "s".repeat(40), graceDays: 3, smtp: {}, adminTelegramIds: [], adminEmails: [], adminWhatsapp: [] };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "ayuda@test.com", password: PW, role: "assistant" });
  const today = fin.dayOf(Date.now());
  await db.collection("plans").insertOne({ id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30 });
  await db.collection("payment_methods").insertOne({ id: "yape", names: { es: "Yape" }, type: "mobile_wallet" });
  await db.collection("clients").insertOne({ id: "c1", name: "Ana" });
  const P = (id, amount, currency, state, extra = {}) => db.collection("payments").insertOne({ id, client_id: "c1", amount, currency, state, plan_id: "mensual", plan_snapshot: { names: { es: "Mensual" } }, method_id: "yape", method_snapshot: { names: { es: "Yape" } }, country: "PE", source: "telegram", renew_mode: "new", paid_at: state === "paid" ? new Date() : null, createdAt: new Date(), ...extra });
  await P("p1", 37.5, "PEN", "paid"); await P("p2", 500, "RUB", "paid", { renew_mode: "keep" }); await P("p3", 18, "PEN", "verifying"); await P("p4", 18, "PEN", "rejected");
  await db.collection("subscriptions").insertOne({ id: "s1", client_id: "c1", status: "active", plan_id: "mensual", expires_at: new Date(Date.now() + 10 * DAY).toISOString() });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, raw } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(raw ? { "content-type": "image/jpeg" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined) });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { db, call, today, adm: await login("admin@test.com"), help: await login("ayuda@test.com") };
}

test("finanzas: ventas, egresos, comisiones, tipo de cambio por fecha, cuentas, resumen y permisos", async (t) => {
  const s = await boot(t);
  const j = (r) => r.json();
  // cuenta para Yape y comisión del 2 %
  const yape = await j(await s.call("/api/finance/accounts", { method: "POST", token: s.adm, body: { name: "Yape", currency: "PEN", kind: "wallet", initial: 100, initial_date: "2026-01-01" } }));
  const usd = await j(await s.call("/api/finance/accounts", { method: "POST", token: s.adm, body: { name: "Binance", currency: "USD", kind: "crypto" } }));
  await s.call("/api/finance/settings", { method: "PUT", token: s.adm, body: { fees: { yape: { pct: 2, fixed: 0 } }, method_accounts: { yape: yape.id } } });
  // sin tipo de cambio de PEN/RUB: el resumen lo avisa
  let sum = await j(await s.call("/api/finance/summary", { token: s.adm }));
  assert.deepEqual(sum.missing_rates, ["PEN", "RUB"]);
  await s.call("/api/finance/rates", { method: "POST", token: s.adm, body: { date: "2026-01-01", currency: "PEN", per_usd: 3.75 } });
  await s.call("/api/finance/rates", { method: "POST", token: s.adm, body: { date: "2026-01-01", currency: "RUB", per_usd: 100 } });
  // egreso del VPS con comprobante; traspaso y un egreso anulado
  const vps = await j(await s.call("/api/finance/entries", { method: "POST", token: s.adm, body: { type: "expense", date: s.today, amount: 6, currency: "USD", category: "servers", description: "VPS UpCloud", counterparty: "UpCloud", account_id: usd.id } }));
  assert.equal((await s.call(`/api/finance/entries/${vps.id}/file`, { method: "POST", token: s.adm, raw: JPG })).status, 200);
  await s.call("/api/finance/entries", { method: "POST", token: s.adm, body: { type: "transfer", date: s.today, amount: 50, currency: "PEN", account_id: yape.id, to_account_id: yape.id } }).then((r) => assert.equal(r.status, 400, "traspaso a la misma cuenta"));
  const wrong = await j(await s.call("/api/finance/entries", { method: "POST", token: s.adm, body: { type: "expense", date: s.today, amount: 999, currency: "USD", category: "other", description: "error" } }));
  assert.equal((await s.call(`/api/finance/entries/${wrong.id}/void`, { method: "POST", token: s.adm, body: { reason: "" } })).status, 400, "anular pide motivo");
  await s.call(`/api/finance/entries/${wrong.id}/void`, { method: "POST", token: s.adm, body: { reason: "Cargado por error" } });
  await s.call(`/api/finance/entries/${vps.id}`, { method: "PUT", token: s.adm, body: { amount: 7 } });
  const det = await j(await s.call(`/api/finance/entries/${vps.id}`, { token: s.adm }));
  assert.deepEqual(det.history.map((h) => h.action), ["create", "file", "update"]); assert.deepEqual(det.history[2].changes.amount, [6, 7]); assert.equal(det.history[0].by, "admin@test.com");
  sum = await j(await s.call("/api/finance/summary", { token: s.adm }));
  assert.deepEqual(sum.missing_rates, []);
  // ventas: 37.5 PEN = 10 USD; 500 RUB = 5 USD → 15. Comisión 2 %: 0.75 PEN (0.2 USD) + 10 RUB (0.1 USD) = 0.3. Egreso 7 (el anulado no cuenta).
  assert.equal(sum.kpis.sales, 15); assert.equal(sum.kpis.expenses, 7); assert.equal(sum.kpis.fees, 0.3); assert.equal(sum.kpis.net, 7.7);
  assert.equal(sum.kpis.sales_count, 2); assert.equal(sum.kpis.renewals, 1); assert.equal(sum.kpis.mrr, 5); assert.equal(sum.kpis.pending_count, 1);
  assert.equal(sum.by_currency.PEN.income, 37.5); assert.equal(sum.by_currency.RUB.income, 500);
  assert.equal(sum.balances.find((b) => b.name === "Yape").balance, 155.12, "100 + 37.5 − 0.75 + 500 RUB (18.75 PEN) − 10 RUB (0.38 PEN)");
  assert.equal(sum.balances.find((b) => b.name === "Binance").balance, -7);
  assert.equal(sum.breakdown.by_method[0].label, "Yape"); assert.equal(sum.series.length, 12);
  const led = await j(await s.call("/api/finance/ledger?type=expense", { token: s.adm }));
  assert.equal(led.total, 1, "el anulado no sale salvo que se pida"); assert.equal((await j(await s.call("/api/finance/ledger?type=expense&void=1", { token: s.adm }))).total, 2);
  assert.equal((await s.call("/api/finance/summary", { token: s.help })).status, 403, "el Asistente no ve finanzas");
  // reportes: fuente Finanzas
  const rep = await j(await s.call("/api/reports/run", { method: "POST", token: s.adm, body: { source: "finance", columns: ["type", "amount", "currency", "base"], filters: [{ col: "type", op: "in", value: ["income"] }] } }));
  assert.equal(rep.matched, 2); assert.equal(rep.totals.base.sum, 15);
});

test("finanzas: gastos fijos se registran solos una vez por periodo", async (t) => {
  const s = await boot(t);
  const r = await fin.saveRecurring(s.db, { name: "Dominio carlosvm.me", amount: 12, currency: "USD", category: "domains", every: "monthly", next_date: "2026-10-15" });
  assert.equal(await fin.runRecurring(s.db, { now: Date.parse("2026-12-20T15:00:00Z") }), 3, "oct, nov y dic");
  assert.equal(await fin.runRecurring(s.db, { now: Date.parse("2026-12-20T15:00:00Z") }), 0, "no duplica");
  assert.equal((await s.db.collection("finance_recurring").findOne({ id: r.id })).next_date, "2027-01-15");
  assert.equal(fin.nextDate("2027-01-31", "monthly"), "2027-02-28");
});
