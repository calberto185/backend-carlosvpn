// Planes con «reiniciar el tráfico cada 30 días» (p. ej. semestral o anual con 200 GB al mes): cada 30 días
// desde que empezó la suscripción (o desde su última renovación) el contador de tráfico vuelve a 0 en el panel VPN.
const remna = require("./remna");
const DAY = 864e5, CYCLE = 30 * DAY;
const ms = (v) => new Date(v).getTime();

async function runMonthlyResets(db, cfg, { fetchImpl, now = Date.now() } = {}) {
  const plans = new Map((await db.collection("plans").find({}).toArray()).filter((p) => p.traffic && p.traffic.mode === "quota" && p.traffic.monthly_reset).map((p) => [p.id, p]));
  if (!plans.size) return [];
  const done = [];
  for (const s of await db.collection("subscriptions").find({ status: "active" }).toArray()) {
    if (!plans.has(s.plan_id) || s.provisional) continue;
    if (s.limits && s.limits.traffic_gb === 0) continue; // ilimitado por ajuste propio
    if (!s.expires_at || ms(s.expires_at) <= now) continue;
    let next = s.traffic_reset_next ? ms(s.traffic_reset_next) : ms(s.traffic_anchor || s.createdAt || now) + CYCLE;
    if (now < next) { if (!s.traffic_reset_next) await db.collection("subscriptions").updateOne({ id: s.id }, { $set: { traffic_reset_next: new Date(next).toISOString() } }); continue; }
    const r = await remna.propagate(db, cfg, s, "reset_traffic", {}, { fetchImpl });
    if (r.some((x) => !x.ok && !x.skipped)) { console.error("[tráfico] no se pudo reiniciar", s.id, r.map((x) => x.error).filter(Boolean).join("; ")); continue; }
    while (next <= now) next += CYCLE;
    await db.collection("subscriptions").updateOne({ id: s.id }, { $set: { traffic_reset_next: new Date(next).toISOString(), traffic_reset_last: new Date(now) } });
    done.push(s.id);
  }
  return done;
}
// Al renovar (el tráfico ya se reinició): el ciclo vuelve a empezar hoy.
async function restartCycle(db, subId, now = Date.now()) {
  await db.collection("subscriptions").updateOne({ id: subId }, { $set: { traffic_anchor: new Date(now).toISOString(), traffic_reset_next: new Date(now + CYCLE).toISOString() } });
}

module.exports = { runMonthlyResets, restartCycle, CYCLE };
