const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");

const PW = "una-clave-larga-123", DAY = 86400e3;
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: "s".repeat(40), graceDays: 3, smtp: {}, adminTelegramIds: [], adminEmails: [], adminWhatsapp: [] };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "sop@test.com", password: PW, role: "support" });
  await auth.createUser(db, { email: "ayuda@test.com", password: PW, role: "assistant" });
  const now = Date.now();
  const C = (id, x) => db.collection("clients").insertOne({ id, name: id, state: "activo", registered_at: new Date(now - 40 * DAY), createdAt: new Date(now - 40 * DAY), lang: "es", country: "PE", source: "telegram", email: `${id}@x.com`, tags: [], portal: { password_hash: "secreto" }, ...x });
  await C("Ana", { country: "RU", tags: ["vip"] }); await C("Beto", {}); await C("Caro", { createdAt: new Date(now - 2 * DAY) });
  const S = (client_id, days) => db.collection("subscriptions").insertOne({ id: `s-${client_id}`, client_id, status: "active", expires_at: new Date(now + days * DAY).toISOString(), sub_token: "NO-DEBE-SALIR", accounts: [{ panel_id: "rw1" }] });
  await S("Ana", 20); await S("Beto", -10);
  const P = (id, client_id, amount, currency, state, ago) => db.collection("payments").insertOne({ id, client_id, amount, currency, state, country: "PE", plan_id: "mensual", plan_snapshot: { names: { es: "Mensual" } }, method_id: "yape", method_snapshot: { names: { es: "Yape" } }, source: "web", createdAt: new Date(now - ago * DAY), paid_at: state === "paid" ? new Date(now - ago * DAY) : null });
  await P("p1", "Ana", 18, "PEN", "paid", 1); await P("p2", "Beto", 18, "PEN", "paid", 2); await P("p3", "Caro", 500, "RUB", "rejected", 3); await P("p4", "Caro", 18, "PEN", "verifying", 0);
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { db, call, adm: await login("admin@test.com"), sop: await login("sop@test.com"), help: await login("ayuda@test.com") };
}
const run = async (s, body, token = s.adm) => { const r = await s.call("/api/reports/run", { method: "POST", token, body }); return { status: r.status, ...(await r.json()) }; };

test("reportes: fuentes según permisos, filtros, búsqueda, orden, límite, totales y grupos", async (t) => {
  const s = await boot(t);
  const src = (await (await s.call("/api/reports/sources", { token: s.adm })).json()).sources;
  assert.ok(src.length >= 12); assert.ok(src.find((x) => x.key === "clients").presets.length);
  const help = (await (await s.call("/api/reports/sources", { token: s.help })).json()).sources.map((x) => x.key);
  assert.ok(help.includes("payments") && !help.includes("users") && !help.includes("activity"), "el Asistente solo ve sus secciones");
  assert.equal((await run(s, { source: "users" }, s.help)).status, 403);
  assert.equal((await s.call("/api/reports/sources", { token: s.sop })).status, 403, "soporte sin reportes");
  // clientes: servicio calculado
  let r = await run(s, { source: "clients", columns: ["name", "service", "subs_active", "country", "tags"], sort: { col: "name", dir: "asc" } });
  assert.deepEqual(r.rows.map((x) => [x.name, x.service]), [["Ana", "active"], ["Beto", "expired"], ["Caro", "never"]]);
  assert.equal(JSON.stringify(r).includes("secreto") || JSON.stringify(r).includes("NO-DEBE-SALIR"), false, "sin secretos");
  r = await run(s, { source: "clients", filters: [{ col: "service", op: "in", value: ["expired"] }, { col: "last_expiry", op: "last_days", value: 30 }] }); assert.deepEqual(r.rows.map((x) => x.name), ["Beto"]);
  r = await run(s, { source: "clients", filters: [{ col: "createdAt", op: "last_days", value: 7 }, { col: "tags", op: "has", value: ["vip"] }], match: "any" }); assert.deepEqual(r.rows.map((x) => x.name).sort(), ["Ana", "Caro"]);
  r = await run(s, { source: "clients", search: "car" }); assert.deepEqual(r.rows.map((x) => x.name), ["Caro"]);
  // pagos: totales y agrupación
  r = await run(s, { source: "payments", columns: ["client", "amount", "currency", "state"], filters: [{ col: "state", op: "in", value: ["paid"] }], group: "currency" });
  assert.equal(r.matched, 2); assert.equal(r.totals.amount.sum, 36); assert.deepEqual(r.groups, [{ value: "PEN", count: 2, sums: { amount: 36 } }]);
  r = await run(s, { source: "payments", filters: [{ col: "amount", op: "between", value: 10, value2: 100 }], sort: { col: "amount", dir: "desc" }, limit: 2 }); assert.equal(r.matched, 3); assert.equal(r.rows.length, 2);
  r = await run(s, { source: "subscriptions", columns: ["client", "status", "days_left"], filters: [{ col: "expires_at", op: "next_days", value: 30 }] }); assert.deepEqual(r.rows.map((x) => x.client), ["Ana"]);
  assert.equal((await run(s, { source: "payments", filters: [{ col: "amount", op: "contains", value: "x" }] })).status, 400, "operación inválida para el tipo");
  const v = (await (await s.call("/api/reports/values", { method: "POST", token: s.adm, body: { source: "payments", column: "state" } })).json()).values;
  assert.deepEqual(v.slice(0, 1), [{ value: "paid", count: 2 }]); assert.ok(v.some((x) => x.value === "expired" && x.count === 0), "también los valores posibles aunque no haya");
});

test("reportes: Excel con datos, totales y hoja de resumen; CSV; reportes guardados", async (t) => {
  const s = await boot(t);
  let r = await s.call("/api/reports/export", { method: "POST", token: s.adm, body: { source: "payments", columns: ["createdAt", "client", "amount", "currency", "state"], filters: [{ col: "state", op: "in", value: ["paid"] }], group: "state", title: "Ingresos" } });
  assert.equal(r.status, 200); assert.match(r.headers.get("content-disposition"), /Ingresos_.*\.xlsx/);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
  const ws = wb.worksheets[0]; assert.equal(ws.getRow(1).getCell(3).value, "Importe"); assert.equal(ws.rowCount, 4, "cabecera + 2 pagos + total");
  assert.equal(ws.getRow(4).getCell(3).value, 36); assert.ok(ws.getRow(2).getCell(1).value instanceof Date);
  const sum = wb.getWorksheet("Resumen"); const txt = []; sum.eachRow((row) => txt.push(row.values.join(" | "))); assert.ok(txt.some((x) => /Estado es uno de paid/.test(x))); assert.ok(txt.some((x) => /^\s*\|?\s*paid \| 2 \| 36/.test(x.replace(/^\|\s*/, ""))));
  r = await s.call("/api/reports/export", { method: "POST", token: s.adm, body: { source: "clients", columns: ["name", "country"], format: "csv" } });
  { const csv = await r.text(); assert.match(csv, /^\ufeff?Nombre,País\r\n/); assert.match(csv, /Ana,RU/); }
  assert.ok(await s.db.collection("audit_log").findOne({ action: "report_export" }), "queda en la actividad");
  // guardados
  r = await s.call("/api/reports/saved", { method: "POST", token: s.adm, body: { name: "Ventas del mes", source: "payments", filters: [{ col: "paid_at", op: "this_month" }], limit: "all" } });
  const saved = await r.json(); assert.equal(saved.limit, "all");
  assert.equal((await (await s.call("/api/reports/saved", { token: s.adm })).json()).reports.length, 1);
  assert.equal((await (await s.call("/api/reports/saved", { token: s.help })).json()).reports.length, 0, "no compartido: solo lo ve quien lo creó");
  assert.equal((await s.call(`/api/reports/saved/${saved.id}`, { method: "DELETE", token: s.adm })).status, 200);
});
