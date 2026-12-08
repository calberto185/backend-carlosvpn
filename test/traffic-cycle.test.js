// Reinicio de tráfico cada 30 días en planes largos (semestral, anual).
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const { runMonthlyResets, CYCLE } = require("../src/admin/trafficCycle");
const plans = require("../src/admin/plans");

test("el plan guarda la opción y el contador vuelve a 0 cada 30 días mientras la suscripción está vigente", async () => {
  assert.deepEqual(plans.validatePlan({ traffic: { mode: "quota", gb: 200, monthly_reset: true } }, { partial: true }).traffic, { mode: "quota", gb: 200, monthly_reset: true });
  assert.deepEqual(plans.validatePlan({ traffic: { mode: "quota", gb: 80 } }, { partial: true }).traffic, { mode: "quota", gb: 80 });
  const db = memDb();
  const t0 = Date.UTC(2026, 0, 1);
  await db.collection("plans").insertOne({ id: "anual", traffic: { mode: "quota", gb: 200, monthly_reset: true } });
  await db.collection("plans").insertOne({ id: "mes", traffic: { mode: "quota", gb: 80 } });
  await db.collection("subscriptions").insertOne({ id: "a", plan_id: "anual", status: "active", createdAt: new Date(t0), expires_at: new Date(t0 + 365 * 864e5).toISOString(), accounts: [] });
  await db.collection("subscriptions").insertOne({ id: "b", plan_id: "mes", status: "active", createdAt: new Date(t0), expires_at: new Date(t0 + 365 * 864e5).toISOString(), accounts: [] });
  assert.deepEqual(await runMonthlyResets(db, {}, { now: t0 + 10 * 864e5 }), [], "aún no toca");
  assert.deepEqual(await runMonthlyResets(db, {}, { now: t0 + 31 * 864e5 }), ["a"], "solo el plan con reinicio mensual");
  assert.equal((await db.collection("subscriptions").findOne({ id: "a" })).traffic_reset_next, new Date(t0 + 2 * CYCLE).toISOString());
  assert.deepEqual(await runMonthlyResets(db, {}, { now: t0 + 32 * 864e5 }), [], "una vez por ciclo");
  assert.deepEqual(await runMonthlyResets(db, {}, { now: t0 + 400 * 864e5 }), [], "vencida: no");
});
