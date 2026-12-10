// Cambio de plan conservando la misma suscripción (mismo enlace y dispositivos registrados).
//  - Subir de plan: al instante, cobrando solo la diferencia por los días que le quedan
//      (precio diario nuevo − precio diario actual) × días restantes. Al confirmarse el pago se aplica.
//  - Bajar de plan: al renovar (no hay devoluciones). Queda programado; los recordatorios y el enlace de renovar
//      ya usan el plan nuevo y, al pagar, se aplica con sus dispositivos y GB.
//  - Sin cobro (solo admin): se aplica ahora, en cualquier dirección.
// Al aplicar: el plan pasa a ser el nuevo, en el panel se ponen sus dispositivos y GB (se quitan los ajustes propios),
// se avisa al cliente y queda en el historial de la suscripción.
const plans = require("./plans");
const remna = require("./remna");
const ops = require("./ops");
const { DAY } = require("../lib/lifecycle");

const GB = 1024 ** 3;
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const money = (n) => Math.round(Number(n) * 100) / 100;
const pname = (p) => (p ? (p.names && (p.names.es || p.names.en)) || p.id : "—");

async function load(db, subId, planId) {
  const sub = typeof subId === "object" ? subId : await ops.getSubscriptionById(db, subId);
  if (!sub) throw err("No existe esa suscripción", "NOT_FOUND");
  if (sub.status === "revoked") throw err("Esta suscripción fue revocada");
  const to = typeof planId === "object" ? planId : await plans.getPlan(db, planId);
  if (!to) throw err("No existe ese plan");
  const from = sub.plan_id ? await plans.getPlan(db, sub.plan_id) : null;
  return { sub, from, to };
}

// Cuánto cuesta cambiar ahora y en qué dirección. country: precio del país del cliente (si el plan lo tiene).
async function quote(db, cfg, subId, planId, { country, now = Date.now() } = {}) {
  const { sub, from, to } = await load(db, subId, planId);
  if (from && from.id === to.id) return { direction: "same", from_plan: from.id, to_plan: to.id };
  const cl = sub.client_id ? await db.collection("clients").findOne({ id: sub.client_id }) : null;
  const ctry = country || (cl && cl.country) || "";
  const pt = plans.priceFor(to, ctry), pf = from ? plans.priceFor(from, ctry) : null;
  const rate = (pr, p) => (pr && p && p.duration_days ? Number(pr.amount) / p.duration_days : 0);
  const rTo = rate(pt, to), rFrom = pf && pf.currency === pt.currency ? rate(pf, from) : null;
  const left = Math.max(0, (new Date(sub.expires_at).getTime() - now) / DAY);
  const days_left = Math.ceil(left - 1e-9);
  // Sin plan anterior o en otra moneda: no se puede prorratear con seguridad → se decide por dispositivos/GB y se cobra a mano.
  const more = (to.hwid_limit || 0) > ((from && from.hwid_limit) || 0) || (rFrom != null && rTo > rFrom);
  const direction = rFrom != null ? (rTo > rFrom ? "up" : rTo < rFrom ? "down" : (to.hwid_limit || 0) >= ((from && from.hwid_limit) || 0) ? "up" : "down") : more ? "up" : "down";
  const amount = rFrom != null && direction === "up" ? money(Math.max(0, (rTo - rFrom) * left)) : null;
  return {
    direction, from_plan: from ? from.id : null, to_plan: to.id, from_name: pname(from), to_name: pname(to),
    from_price: pf, to_price: pt, currency: pt.currency, days_left, amount,
    devices: { from: (from && from.hwid_limit) ?? null, to: to.hwid_limit ?? null },
    traffic: { from: from ? from.traffic : null, to: to.traffic },
    pending: sub.pending_plan || null, expires_at: sub.expires_at, no_prorate: rFrom == null,
  };
}

// Aplica el plan ahora mismo. reason: "upgrade" (pagó la diferencia) | "free" (admin) | "renewal" (al renovar).
async function apply(db, cfg, subId, planId, { by = "", reason = "free", payment_id = null, notify = true, fetchImpl, now = Date.now() } = {}) {
  const { sub, from, to } = await load(db, subId, planId);
  const traffic = to.traffic && to.traffic.mode === "quota" ? to.traffic.gb : 0;
  const panel = [
    ...(await remna.propagate(db, cfg, sub, "set_hwid", { limit: to.hwid_limit }, { fetchImpl })),
    ...(await remna.propagate(db, cfg, sub, "set_traffic", { bytes: traffic ? Math.round(traffic * GB) : 0 }, { fetchImpl })),
  ];
  const entry = { at: new Date(now), by, reason, from: from ? from.id : null, to: to.id, payment_id };
  const edits = [{ at: new Date(now), by: by || reason, note: `Plan: ${pname(from)} → ${pname(to)}`, changes: [{ field: "plan", from: pname(from), to: pname(to) }] }, ...(sub.edits || [])].slice(0, 30);
  await db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { plan_id: to.id, limits: null, pending_plan: null, plan_changes: [entry, ...(sub.plan_changes || [])].slice(0, 20), edits } });
  const next = await ops.getSubscriptionById(db, sub.id);
  if (traffic && to.traffic.monthly_reset) await require("./trafficCycle").restartCycle(db, sub.id).catch(() => null);
  try { require("./panelLabels").soon(db, cfg, { subId: sub.id, fetchImpl }); } catch { /* */ }
  if (notify) await require("../notify/subChange").notifySubChange(db, cfg, next, "plan", { from: pname(from), to: pname(to), devices: to.hwid_limit, gb: traffic }).catch(() => null);
  // Si tiene más dispositivos registrados que los del plan nuevo, se avisa (el panel ya no deja sumar más).
  let devices = null;
  try { const h = await remna.listHwid(db, cfg, next, { fetchImpl }); devices = (h || []).reduce((n, a) => n + ((a.devices || []).length), 0); } catch { /* sin datos */ }
  return { subscription: next, panel_failed: panel.filter((x) => !x.ok && !x.skipped).length, devices, over: to.hwid_limit > 0 && devices != null && devices > to.hwid_limit };
}

// Bajar de plan al renovar: queda programado. Los recordatorios y el enlace de renovar usan el plan nuevo.
async function schedule(db, cfg, subId, planId, { by = "", notify = true, now = Date.now() } = {}) {
  const { sub, from, to } = await load(db, subId, planId);
  await db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { pending_plan: { plan_id: to.id, at: new Date(now), by } } });
  const next = await ops.getSubscriptionById(db, sub.id);
  if (notify) await require("../notify/subChange").notifySubChange(db, cfg, next, "planLater", { from: pname(from), to: pname(to), devices: to.hwid_limit }).catch(() => null);
  return { subscription: next };
}
async function cancelScheduled(db, subId) {
  const sub = await ops.getSubscriptionById(db, subId);
  if (!sub) throw err("No existe esa suscripción", "NOT_FOUND");
  await db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { pending_plan: null } });
  return ops.getSubscriptionById(db, sub.id);
}
// Plan con el que debe renovar (el programado, si hay).
const renewPlanId = (sub) => (sub && sub.pending_plan && sub.pending_plan.plan_id) || (sub && sub.plan_id) || "";

module.exports = { quote, apply, schedule, cancelScheduled, renewPlanId };
