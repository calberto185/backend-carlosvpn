// Botón de pánico: diagnóstico, aviso al admin, posible caída general y respuesta al cliente al resolver.
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const panic = require("../src/support/panic");

const cfg = { brandName: "Carlos VPN", defaultLocale: "es", adminTelegramIds: ["900001"], graceDays: 3, panicSurge: 3 };
const DAY = 864e5;

test("diagnóstico de la cuenta", () => {
  assert.equal(panic.diagnose({ subscriptions: [] }), "no_sub");
  assert.equal(panic.diagnose({ subscriptions: [{ status: "active", phase: "expired" }] }), "expired");
  assert.equal(panic.diagnose({ subscriptions: [{ status: "suspended", phase: "active" }] }), "suspended");
  assert.equal(panic.diagnose({ subscriptions: [{ status: "active", phase: "active", live: { available: true, limit_bytes: 10, used_bytes: 10, devices: [] } }] }), "traffic");
  assert.equal(panic.diagnose({ subscriptions: [{ status: "active", phase: "active", live: { available: true, limit_bytes: 0, used_bytes: 5, hwid_limit: 2, devices: [{}, {}] } }] }), "devices");
  assert.equal(panic.diagnose({ subscriptions: [{ status: "active", phase: "grace", live: { available: true, limit_bytes: 0, used_bytes: 5, hwid_limit: 3, devices: [{}] } }] }), "ok");
});

test("varios clientes en regla en 15 min → alerta de posible caída; al resolver, cada uno recibe la respuesta en su idioma", async () => {
  const db = memDb();
  for (const [id, lang, tg] of [["a", "es", 1], ["b", "ru", 2], ["c", "en", 3]]) {
    await db.collection("clients").insertOne({ id, name: id.toUpperCase(), lang, telegram_id: tg });
    await db.collection("subscriptions").insertOne({ id: "s" + id, client_id: id, status: "active", expires_at: new Date(Date.now() + 10 * DAY).toISOString(), accounts: [] });
  }
  for (const id of ["a", "b", "c"]) {
    const c = await db.collection("clients").findOne({ id });
    const r = await panic.report(db, cfg, c, { kind: "nothing", node: "srv-finland-16" }, { via: "web" });
    assert.equal(r.diagnosis, "ok");
  }
  const alerts = await db.collection("outbox").find({ kind: "admin_alert" }).toArray();
  assert.equal(alerts.filter((a) => /VPN NO FUNCIONA/.test(a.text)).length, 3);
  assert.ok(alerts.some((a) => /POSIBLE CAÍDA: 3 clientes reportan fallas en «srv-finland-16»/.test(a.text)));
  const ids = await panic.openIds(db, { node: "srv-finland-16" });
  assert.equal(ids.length, 3);
  assert.equal(await panic.resolve(db, cfg, ids, { by: "Carlos", message: "" }), 3);
  const ans = await db.collection("outbox").find({ kind: "notice" }).toArray();
  assert.equal(ans.length, 3);
  assert.match(ans.find((x) => x.to === "2").text, /Мы проверили/);
  assert.equal((await panic.list(db, { state: "open" })).length, 0);
});
