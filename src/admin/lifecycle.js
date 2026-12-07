// Tarea periódica: suspende las suscripciones cuya gracia ya terminó. Idempotente y segura de repetir.
const remna = require("./remna");
const { graceMs } = require("../lib/lifecycle");

async function suspendExpired(db, cfg, { fetchImpl, now = Date.now() } = {}) {
  const limit = new Date(now - graceMs(cfg)).toISOString();
  const due = await db.collection("subscriptions").find({ status: "active", expires_at: { $lt: limit } }).limit(500).toArray();
  // El acceso provisional no tiene gracia: se suspende al vencer.
  const prov = await db.collection("subscriptions").find({ status: "active", provisional: true, expires_at: { $lt: new Date(now).toISOString() } }).limit(500).toArray();
  for (const s of prov) if (!due.some((d) => d.id === s.id)) due.push(s);
  const done = [];
  for (const s of due) {
    // Reclamo atómico: si otra instancia ya la suspendió, no se repite.
    const r = await db.collection("subscriptions").updateOne({ id: s.id, status: "active" }, { $set: { status: "suspended", suspended_reason: "expired", suspended_at: new Date(now) } });
    if (!r.modifiedCount && r.modifiedCount !== undefined) continue;
    const panel_sync = await remna.propagate(db, cfg, s, "suspend", {}, { fetchImpl });
    try { await db.collection("audit_log").insertOne({ at: new Date(now), action: "subscription_auto_suspend", target: s.id, actor_id: null, actor_role: "sistema", meta: { panel_sync } }); } catch { /* bitácora: mejor esfuerzo */ }
    done.push(s.id);
  }
  return done;
}

module.exports = { suspendExpired };
