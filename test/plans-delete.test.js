// Borrar planes: solo si no los usa ninguna suscripción vigente ni orden abierta; el historial de pagos se conserva.
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const plans = require("../src/admin/plans");

test("borrar planes de prueba", async () => {
  const db = memDb();
  for (const id of ["viejo", "usado", "orden"]) await db.collection("plans").insertOne({ id, names: { es: id }, price: { amount: 1, currency: "USD" }, duration_days: 30 });
  await db.collection("subscriptions").insertOne({ id: "s1", plan_id: "usado", status: "active" });
  await db.collection("subscriptions").insertOne({ id: "s2", plan_id: "viejo", status: "revoked" });
  await db.collection("payments").insertOne({ id: "p1", plan_id: "viejo", state: "paid", plan_snapshot: { names: { es: "viejo" } } });
  await db.collection("payments").insertOne({ id: "p2", plan_id: "orden", state: "pending" });
  await assert.rejects(plans.deletePlan(db, "usado"), (e) => e.code === "IN_USE" && e.usage.subscriptions === 1);
  await assert.rejects(plans.deletePlan(db, "orden"), (e) => e.code === "IN_USE" && e.usage.open_orders === 1);
  const u = await plans.deletePlan(db, "viejo");
  assert.equal(u.paid_payments, 1);
  assert.equal(await db.collection("plans").findOne({ id: "viejo" }), null);
  assert.ok(await db.collection("payments").findOne({ id: "p1" }), "el pago y su copia del plan se conservan");
  await assert.rejects(plans.deletePlan(db, "nada"), (e) => e.code === "NOT_FOUND");
});
