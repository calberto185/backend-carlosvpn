// Borrar clientes: «eliminar» solo fichas vacías; con historial, «borrar datos personales» conservando lo contable.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const ce = require("../src/admin/clientErase");
const trial = require("../src/trial");

const CFG = { brandName: "Carlos VPN", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32) };
const PW = "una-clave-larga-123";

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["soporte@test.com", "support"], ["gerente@test.com", "manager"]]) await auth.createUser(db, { email, password: PW, role });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { db, call, login };
}
const client = (id, extra = {}) => ({ id, name: `Cliente ${id}`, email: `${id}@mail.com`, whatsapp: "+51999888777", telegram_id: 7001, telegram_username: "u", state: "activo", tags: [], notes: [{ text: "secreto" }], createdAt: new Date(), ...extra });

test("eliminar: solo fichas vacías; se van también sus chats y sesiones", async (t) => {
  const s = await boot(t);
  await s.db.collection("clients").insertOne(client("vacio"));
  await s.db.collection("clients").insertOne(client("conpago", { telegram_id: 7002, whatsapp: "", email: "" }));
  await s.db.collection("clients").insertOne(client("referido", { referred_by: "vacio", telegram_id: 7003 }));
  await s.db.collection("payments").insertOne({ id: "p1", client_id: "conpago", state: "paid", amount: 5 });
  await s.db.collection("messages").insertOne({ id: "m1", client_id: "vacio", text: "hola" });
  await s.db.collection("portal_sessions").insertOne({ token_hash: "x", client_id: "vacio" });
  await s.db.collection("outbox").insertOne({ id: "o1", to: "7001", channel: "telegram", kind: "notice", state: "pending" });

  const sup = await s.login("soporte@test.com"), ger = await s.login("gerente@test.com"), adm = await s.login("admin@test.com");
  assert.equal((await s.call("/api/clients/vacio", { method: "DELETE", token: sup })).status, 403, "soporte no borra");
  assert.equal((await s.call("/api/clients/vacio", { method: "DELETE", token: ger })).status, 403, "gerente no borra (sin permiso «eliminar»)");
  const r = await s.call("/api/clients/conpago", { method: "DELETE", token: adm });
  assert.equal(r.status, 409); assert.equal((await r.json()).error, "HAS_HISTORY");

  assert.equal((await s.call("/api/clients/vacio", { method: "DELETE", token: adm })).status, 200);
  assert.equal(await s.db.collection("clients").findOne({ id: "vacio" }), null);
  assert.equal(await s.db.collection("messages").findOne({ id: "m1" }), null);
  assert.equal(await s.db.collection("portal_sessions").findOne({ client_id: "vacio" }), null);
  assert.equal(await s.db.collection("outbox").findOne({ id: "o1" }), null, "mensajes en cola cancelados");
  assert.equal((await s.db.collection("clients").findOne({ id: "referido" })).referred_by, null);

  await s.db.collection("clients").insertOne(client("v2", { telegram_id: 1, email: "", whatsapp: "" }));
  const b = await (await s.call("/api/clients/bulk-delete", { method: "POST", token: adm, body: { ids: ["v2", "conpago", "nada"] } })).json();
  assert.equal(b.deleted, 1); assert.deepEqual(b.skipped.map((x) => x.reason).sort(), ["HAS_HISTORY", "NOT_FOUND"]);
  assert.ok(await s.db.collection("audit_log").findOne({ action: "client_bulk_delete" }));
});

test("borrar datos personales: conserva pagos, revoca VPN, deja huella para la prueba gratis", async (t) => {
  const s = await boot(t);
  await s.db.collection("plans").insertOne({ id: "prueba", names: { es: "Prueba" }, price: { amount: 0, currency: "USD" }, duration_days: 3, traffic: { mode: "quota", gb: 5 }, hwid_limit: 1, panel_ids: [] });
  await trial.save(s.db, { enabled: true });
  await s.db.collection("clients").insertOne(client("ana", { name: "Ana Pérez" }));
  const future = new Date(Date.now() + 10 * 864e5);
  await s.db.collection("subscriptions").insertOne({ id: "s1", client_id: "ana", status: "active", label: "Ana Pérez", expires_at: future, accounts: [], admin_note: "vip" });
  await s.db.collection("payments").insertOne({ id: "p1", client_id: "ana", state: "paid", amount: 5, note: "pagó en efectivo a Juan" });
  await s.db.collection("payments").insertOne({ id: "p2", client_id: "ana", state: "pending", amount: 5, states: [] });
  await s.db.collection("messages").insertOne({ id: "m1", client_id: "ana", text: "mi dirección es…" });
  await s.db.collection("push_subs").insertOne({ client_id: "ana", endpoint: "x" });
  const adm = await s.login("admin@test.com");

  const u = await (await s.call("/api/clients/ana/usage", { token: adm })).json();
  assert.equal(u.empty, false); assert.equal(u.active_subscriptions, 1);

  let r = await s.call("/api/clients/ana/erase", { method: "POST", token: adm, body: { confirm: "otra" } });
  assert.equal(r.status, 400, "hay que escribir el nombre");
  r = await s.call("/api/clients/ana/erase", { method: "POST", token: adm, body: { confirm: "ana pérez" } });
  assert.equal(r.status, 409); assert.equal((await r.json()).error, "HAS_ACTIVE");
  await s.db.collection("payments").updateOne({ id: "p2" }, { $set: { state: "verifying" } });
  r = await s.call("/api/clients/ana/erase", { method: "POST", token: adm, body: { confirm: "Ana Pérez", revoke_active: true } });
  assert.equal((await r.json()).error, "HAS_VERIFYING");
  await s.db.collection("payments").updateOne({ id: "p2" }, { $set: { state: "pending" } });
  r = await s.call("/api/clients/ana/erase", { method: "POST", token: adm, body: { confirm: "Ana Pérez", revoke_active: true } });
  assert.equal(r.status, 200);

  const c = await s.db.collection("clients").findOne({ id: "ana" });
  assert.equal(c.erased, true); assert.match(c.name, /^Cliente eliminado #/);
  for (const k of ["email", "whatsapp", "telegram_username"]) assert.equal(c[k], "");
  assert.equal(c.telegram_id, null); assert.deepEqual(c.notes, []);
  const sub = await s.db.collection("subscriptions").findOne({ id: "s1" });
  assert.equal(sub.status, "revoked"); assert.equal(sub.label, ""); assert.equal(sub.admin_note, "");
  const p1 = await s.db.collection("payments").findOne({ id: "p1" });
  assert.equal(p1.state, "paid"); assert.equal(p1.amount, 5); assert.equal(p1.note, "", "el pago se conserva, sin nota libre");
  assert.equal((await s.db.collection("payments").findOne({ id: "p2" })).state, "rejected");
  assert.equal(await s.db.collection("messages").findOne({ id: "m1" }), null);
  assert.equal(await s.db.collection("push_subs").findOne({ client_id: "ana" }), null);
  const tr = await s.db.collection("trials").find({ client_id: "ana" }).toArray();
  assert.ok(tr[0].keys.every((k) => k.startsWith("h:")), "solo huellas, sin datos legibles");
  assert.ok(!JSON.stringify(tr).includes("ana@mail.com"));

  // Vuelve con otra ficha y el mismo Telegram: no recibe otra prueba gratis.
  const otra = client("ana2", { email: "", whatsapp: "", telegram_id: 7001 });
  await s.db.collection("clients").insertOne(otra);
  assert.equal((await trial.eligibility(s.db, otra)).reason, "used");
  const nueva = client("bea", { email: "bea@mail.com", whatsapp: "", telegram_id: 9999 });
  assert.equal((await trial.eligibility(s.db, nueva)).ok, true);
  assert.equal((await trial.stats(s.db)).total, 0, "la huella no cuenta como prueba dada");

  // No aparece en la lista normal; sí en «datos borrados».
  const list = await (await s.call("/api/clients", { token: adm })).json();
  assert.ok(!list.clients.some((x) => x.id === "ana"));
  const gone = await (await s.call("/api/clients?erased=1", { token: adm })).json();
  assert.deepEqual(gone.clients.map((x) => x.id), ["ana"]);
  r = await s.call("/api/clients/ana/erase", { method: "POST", token: adm, body: { confirm: c.name } });
  assert.equal((await r.json()).error, "ALREADY");
  assert.ok(await s.db.collection("audit_log").findOne({ action: "client_erase" }));
});
