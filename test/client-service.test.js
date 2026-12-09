// Lista de clientes: qué servicio tiene cada uno (activa, en gracia, vencida, suspendida o sin suscripción).
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const clients = require("../src/admin/clients");

test("resumen de servicio por cliente", async () => {
  const db = memDb(), now = Date.now(), D = 864e5, iso = (ms) => new Date(ms).toISOString();
  await db.collection("plans").insertOne({ id: "personal", names: { es: "Personal" } });
  const subs = [
    { id: "a1", client_id: "ana", status: "active", plan_id: "personal", expires_at: iso(now + 10 * D) },
    { id: "a2", client_id: "ana", status: "active", plan_id: "personal", expires_at: iso(now + 3 * D), origin: { reason: "courtesy" } },
    { id: "b1", client_id: "beto", status: "active", expires_at: iso(now - 1 * D) },
    { id: "c1", client_id: "caro", status: "suspended", suspended_reason: "expired", expires_at: iso(now - 9 * D) },
    { id: "d1", client_id: "dani", status: "revoked", expires_at: iso(now + 5 * D) },
  ];
  for (const s of subs) await db.collection("subscriptions").insertOne(s);
  const r = await clients.serviceSummary(db, { graceDays: 3 }, { now });
  assert.equal(r.ana.service, "active"); assert.equal(r.ana.live, 2); assert.equal(r.ana.next_expiry, subs[1].expires_at); assert.equal(r.ana.plan, "Personal"); assert.equal(r.ana.courtesy, true);
  assert.equal(r.beto.service, "grace"); assert.equal(r.beto.live, 1);
  assert.equal(r.caro.service, "suspended"); assert.equal(r.caro.live, 0);
  assert.equal(r.dani.service, "none", "solo revocadas = sin suscripción"); assert.equal(r.eva, undefined);
});
