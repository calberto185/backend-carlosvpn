// Qué periodo cubre un pago (y por qué). Regla para renovaciones de una suscripción existente:
//  - Si paga a tiempo (aún vigente): los días se suman a su vencimiento.
//  - Si siguió usando el servicio después de vencer (días de gracia, o días «a cuenta» que le dio el admin):
//    esos días se cobran: el nuevo periodo cuenta desde su vencimiento original.
//  - Si estuvo suspendida (no tuvo servicio): no se cobra ese tiempo: el periodo cuenta desde el día del pago.
// Así el cliente ve en la orden, en el comprobante y en el aviso exactamente qué fechas pagó.
const { phase } = require("../lib/lifecycle");
const DAY = 864e5;
const ms = (v) => new Date(v).getTime();

// reason: on_time | grace | credit | suspended
function renewalBase(cfg, sub, now = Date.now()) {
  if (sub.credit && sub.credit.from) return { base: Math.min(ms(sub.credit.from), now), reason: "credit" };
  const exp = sub.expires_at ? ms(sub.expires_at) : 0;
  const ph = phase(cfg, sub, now);
  if (ph === "active") return { base: Math.max(exp, now), reason: "on_time" };
  if (ph === "grace") return { base: exp, reason: "grace" };
  return { base: now, reason: "suspended" };
}

// Cobertura de una renovación de `days` días sobre `sub`.
function coverage(cfg, sub, days, now = Date.now()) {
  const { base, reason } = renewalBase(cfg, sub, now);
  // Días redondeados (unas horas no cuentan como día; un día y medio cuenta como 2).
  const used = now - base > 36e5 ? Math.max(1, Math.round((now - base) / DAY)) : 0;
  return { from: new Date(base).toISOString(), to: new Date(base + days * DAY).toISOString(), used_days: used, reason };
}

// Vista previa para una orden aún no pagada (lo que cubriría si se paga ahora).
async function preview(db, cfg, p, now = Date.now()) {
  const days = (p.plan_snapshot && p.plan_snapshot.duration_days) || 0;
  if (!days) return null;
  const mode = p.renew_mode || (p.subscription_id ? "keep" : "new");
  if (mode === "keep" && p.subscription_id) {
    const sub = await db.collection("subscriptions").findOne({ id: p.subscription_id });
    if (sub) return coverage(cfg, sub, days, now);
  }
  let carry = 0;
  if (mode === "replace" && p.replaces_subscription_id) {
    const old = await db.collection("subscriptions").findOne({ id: p.replaces_subscription_id });
    const left = old ? ms(old.expires_at) - now : 0;
    carry = left > 0 ? Math.min(Math.ceil(left / DAY), 3650) : 0;
  }
  return { from: new Date(now).toISOString(), to: new Date(now + (days + carry) * DAY).toISOString(), used_days: 0, carry_days: carry, reason: "new" };
}

// Pagos confirmados antes de que se guardara el periodo: se reconstruye con lo que quedó registrado.
//  - Renovación (keep): termina en el vencimiento que dejó el pago (keep_expires_at) y empieza «días del plan» antes.
//  - Nueva / reemplazo: empieza cuando se entregó (o se confirmó) y dura los días del plan + los trasladados.
function derive(p) {
  const days = (p.plan_snapshot && p.plan_snapshot.duration_days) || 0;
  if (!days || p.state !== "paid") return null;
  const mode = p.renew_mode || (p.subscription_id ? "keep" : "new");
  if (mode === "keep") {
    if (!p.keep_expires_at) return null;
    const to = ms(p.keep_expires_at);
    return { from: new Date(to - days * DAY).toISOString(), to: new Date(to).toISOString(), used_days: 0, reason: "on_time", derived: true };
  }
  const start = p.fulfilled_at || p.paid_at;
  if (!start) return null;
  const carry = Number(p.carryover_days || 0);
  return { from: new Date(ms(start)).toISOString(), to: new Date(ms(start) + (days + carry) * DAY).toISOString(), used_days: 0, carry_days: carry, reason: "new", derived: true };
}
// Una vez al arrancar: completa el periodo de los pagos antiguos (idempotente).
async function backfill(db) {
  let n = 0;
  for (const p of await db.collection("payments").find({ state: "paid" }).toArray()) {
    if (p.period && p.period.from) continue;
    const per = derive(p);
    if (per) { await db.collection("payments").updateOne({ id: p.id }, { $set: { period: per } }); n++; }
  }
  return n;
}

module.exports = { renewalBase, coverage, preview, derive, backfill, DAY };
