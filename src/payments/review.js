// Revisión del comprobante que envía el cliente (pagos manuales):
//  1. Controles antifraude al recibirlo: mismo archivo ya usado en otra orden, número de operación repetido, falta el número.
//  2. Constancia de recepción firmada (receipts kind "proof") con la evidencia dentro del PDF.
//  3. Acceso provisional mientras el admin revisa, según la política (Panel → Pagos → Política de comprobantes):
//     - cliente nuevo: unas horas y 1 dispositivo, sin gracia;
//     - cliente con buen historial (pagos confirmados y sin rechazos): el plan completo desde ya;
//     - si hubo alertas, o el cliente acumula rechazos (por defecto 2): sin acceso provisional (solo espera la revisión).
//  Al confirmar, el acceso provisional pasa a ser el plan completo contado desde que empezó; al rechazar, se revoca.
//  Nada de esto bloquea al cliente: si algo falla aquí, el pago sigue en revisión como siempre.
const ops = require("../admin/ops");
const remna = require("../admin/remna");
const clients = require("../admin/clients");
const { getPlan } = require("../admin/plans");

const C = (db, n) => db.collection(n);
const DAY = 864e5;
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });

// Métodos donde siempre existe un número de operación (transferencias, billeteras, cripto…).
const REF_TYPES = ["bank_transfer", "mobile_wallet", "sbp", "binance_pay", "bybit_pay", "crypto_wallet", "card"];
const DEFAULTS = { enabled: true, new_hours: 12, new_devices: 1, trusted_full: true, max_rejections: 2, require_reference: REF_TYPES, disabled_methods: [] };

async function policy(db) {
  const s = (await C(db, "settings").findOne({ id: "proof_policy" })) || {};
  const { id: _i, _id, updatedAt: _u, updated_by: _b, ...rest } = s;
  return { ...DEFAULTS, ...rest };
}
async function savePolicy(db, patch, { by } = {}) {
  const cur = await policy(db), b = patch || {};
  const int = (v, lo, hi, name) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw err(`${name}: entero de ${lo} a ${hi}`); return n; };
  const next = {
    enabled: b.enabled == null ? cur.enabled : !!b.enabled,
    new_hours: b.new_hours == null ? cur.new_hours : int(b.new_hours, 1, 72, "Horas"),
    new_devices: b.new_devices == null ? cur.new_devices : int(b.new_devices, 1, 10, "Dispositivos"),
    trusted_full: b.trusted_full == null ? cur.trusted_full : !!b.trusted_full,
    max_rejections: b.max_rejections == null ? cur.max_rejections : int(b.max_rejections, 1, 20, "Rechazos"),
    require_reference: Array.isArray(b.require_reference) ? b.require_reference.filter((t) => typeof t === "string").slice(0, 30) : cur.require_reference,
    disabled_methods: Array.isArray(b.disabled_methods) ? b.disabled_methods.filter((t) => typeof t === "string").slice(0, 100) : cur.disabled_methods,
  };
  const doc = { id: "proof_policy", ...next, updatedAt: new Date(), updated_by: by || "" };
  if (await C(db, "settings").findOne({ id: "proof_policy" })) await C(db, "settings").updateOne({ id: "proof_policy" }, { $set: doc });
  else await C(db, "settings").insertOne(doc);
  return next;
}

// Los bots ponen un texto genérico cuando el cliente solo manda la foto: eso no es un número de operación.
const PLACEHOLDER = /enviad[ao] por (telegram|whatsapp)/i;
const normRef = (r) => (PLACEHOLDER.test(String(r || "")) ? "" : String(r || "").toUpperCase().replace(/[^A-Z0-9]/g, ""));

// Alertas antifraude de una orden. code: dup_file | dup_ref | no_ref
async function check(db, p, pol) {
  const alerts = [];
  const sha = p.evidence_file && p.evidence_file.sha256;
  if (sha) {
    const other = (await C(db, "payment_files").find({ sha256: sha }).toArray()).find((f) => f.payment_id !== p.id && !String(f.payment_id).startsWith("fin:"));
    if (other) {
      const op = await C(db, "payments").findOne({ id: other.payment_id });
      alerts.push({ code: "dup_file", payment_id: other.payment_id, same_client: !!op && op.client_id === p.client_id, detail: `Mismo archivo que la orden ${String(other.payment_id).slice(0, 8)}` });
    }
  }
  const ref = normRef(p.reference);
  if (ref.length >= 4) {
    const others = (await C(db, "payments").find({ method_type: p.method_type }).toArray())
      .filter((x) => x.id !== p.id && x.state !== "rejected" && normRef(x.reference) === ref);
    if (others.length) alerts.push({ code: "dup_ref", payment_id: others[0].id, same_client: others[0].client_id === p.client_id, detail: `N.º de operación ya usado en la orden ${others[0].id.slice(0, 8)}` });
  } else if (!ref && (pol.require_reference || []).includes(p.method_type)) {
    alerts.push({ code: "no_ref", detail: "Sin número de operación" });
  }
  return alerts;
}

// Historial del cliente: confiable = tiene pagos confirmados y ningún rechazo de comprobante.
async function history(db, p) {
  const c = p.client_id ? await C(db, "clients").findOne({ id: p.client_id }) : null;
  const paid = (await C(db, "payments").find({ client_id: p.client_id, state: "paid" }).toArray()).filter((x) => x.id !== p.id).length;
  const rejections = Number((c && c.proof_rejections) || 0);
  return { client: c, paid, rejections };
}

// Decide (sin efectos) qué acceso provisional corresponde. Devuelve { grant: false, why } o { grant: true, tier }.
async function decide(db, p, pol, alerts) {
  if (!pol.enabled) return { grant: false, why: "disabled" };
  if (p.state !== "verifying") return { grant: false, why: "state" };
  if ((pol.disabled_methods || []).includes(p.method_id)) return { grant: false, why: "method" };
  if (p.provisional) return { grant: false, why: "already" };
  if (alerts.length) return { grant: false, why: "alerts" };
  const h = await history(db, p);
  if (!h.client) return { grant: false, why: "no_client" };
  if (h.client.state === "bloqueado") return { grant: false, why: "blocked" };
  if (h.rejections >= pol.max_rejections) return { grant: false, why: "rejections" };
  const trusted = h.paid > 0 && h.rejections === 0;
  const mode = p.renew_mode || (p.subscription_id ? "keep" : "new");
  if (mode === "upgrade") return { grant: false, why: "upgrade" }; // ya tiene servicio: el plan se cambia al confirmar
  if (mode === "keep" && !(trusted && pol.trusted_full)) return { grant: false, why: "keep_untrusted" }; // ya tiene su suscripción: espera la revisión
  return { grant: true, tier: trusted && pol.trusted_full ? "full" : "trial", mode };
}

async function grant(db, cfg, p, tier, mode, pol, { fetchImpl, now = Date.now() } = {}) {
  const at = new Date(now);
  if (mode === "keep") {
    // Igual que la entrega de una renovación: se suman los días ya, y al confirmar no se vuelven a sumar (keep_expires_at).
    const before = await ops.getSubscriptionById(db, p.subscription_id);
    if (!before) return null;
    const prev = { expires_at: before.expires_at, status: before.status, suspended_reason: before.suspended_reason || null, credit: before.credit || null }; // se copia antes de cambiarla
    const cov = require("./period").coverage(cfg, before, p.plan_snapshot.duration_days, now);
    const sub = await ops.extendSubscription(db, p.subscription_id, p.plan_snapshot.duration_days, { base: cov.from, clearCredit: true });
    const reactivated = !!sub.reactivated;
    await C(db, "payments").updateOne({ id: p.id }, { $set: { keep_expires_at: sub.expires_at, keep_reactivated: reactivated, period: { ...cov, to: sub.expires_at },
      provisional: { state: "active", tier, mode, at, sub_id: sub.id, prev } } });
    const sync = await remna.syncExpiry(db, cfg, sub, { reactivated, fetchImpl });
    if (sync.failed.length) console.error("[provisional] panel:", sync.failed.map((f) => f.error).join("; "));
    return sub;
  }
  const client = await C(db, "clients").findOne({ id: p.client_id });
  let carry = 0;
  if (mode === "replace" && tier === "full") {
    const old = await ops.getSubscriptionById(db, p.replaces_subscription_id);
    const left = old ? new Date(old.expires_at).getTime() - now : 0;
    carry = left > 0 ? Math.min(Math.ceil(left / DAY), 3650) : 0;
    await C(db, "payments").updateOne({ id: p.id }, { $set: { carryover_days: carry } });
  }
  const input = { plan_id: p.plan_id, label: client ? client.name : "", language: p.lang, email: client && client.email, telegram_id: client && client.telegram_id, provisional: true };
  if (tier === "trial") Object.assign(input, { hours: pol.new_hours, hwid_limit: pol.new_devices });
  else { input.extra_days = carry; if (mode === "replace") Object.assign(input, remna.customLimits(await ops.getSubscriptionById(db, p.replaces_subscription_id))); }
  const out = await remna.provisionFromPlan(db, cfg, input, { fetchImpl, publicBaseUrl: cfg.publicBaseUrl });
  await clients.linkSubscription(db, p.client_id, out.doc.id);
  require("../admin/panelLabels").soon(db, cfg, { subId: out.doc.id, fetchImpl });
  await C(db, "payments").updateOne({ id: p.id }, { $set: { delivered_subscription_id: out.doc.id,
    provisional: { state: "active", tier, mode, at, sub_id: out.doc.id, hours: tier === "trial" ? pol.new_hours : null, devices: tier === "trial" ? pol.new_devices : null } } });
  return out.doc;
}

// Se llama cada vez que el cliente envía (o cambia) su comprobante. Nunca lanza.
async function afterReport(db, cfg, paymentId, { fetchImpl, now = Date.now() } = {}) {
  const out = { alerts: [], provisional: null };
  try {
    let p = await C(db, "payments").findOne({ id: paymentId });
    if (!p) return out;
    const pol = await policy(db);
    out.alerts = await check(db, p, pol);
    await C(db, "payments").updateOne({ id: p.id }, { $set: { review: { alerts: out.alerts, checked_at: new Date(now) } } });
    p = await C(db, "payments").findOne({ id: paymentId });
    const d = await decide(db, p, pol, out.alerts);
    out.decision = d;
    if (d.grant) {
      try {
        const sub = await grant(db, cfg, p, d.tier, d.mode, pol, { fetchImpl, now });
        if (sub) {
          out.provisional = { tier: d.tier, sub_id: sub.id, expires_at: sub.expires_at };
          try { await require("../notify/service").enqueueOrderEvent(db, cfg, await C(db, "payments").findOne({ id: p.id }), "provisional"); } catch (e) { console.error("[notify] provisional:", e.message); }
        }
      } catch (e) {
        console.error("[provisional] no se pudo dar acceso:", e.message);
        await C(db, "payments").updateOne({ id: p.id }, { $set: { provisional_error: String(e.message || e).slice(0, 200) } });
      }
    }
  } catch (e) { console.error("[revisión] comprobante:", e.message); }
  // Constancia de recepción firmada (en segundo plano: no retrasa la respuesta al cliente).
  if (cfg.receiptsOnReport !== false && cfg.receiptsOnConfirm !== false) setImmediate(() => require("../receipts").issueForProof(db, cfg, paymentId));
  return out;
}

// Antes de entregar un pago confirmado: el acceso provisional se convierte en el plan completo (contado desde que empezó).
async function onConfirm(db, cfg, p, { fetchImpl } = {}) {
  const pv = p && p.provisional;
  if (!pv || pv.state !== "active") return;
  if (pv.mode !== "keep") {
    const sub = await ops.getSubscriptionById(db, pv.sub_id);
    if (sub && sub.status !== "revoked") {
      const plan = (await getPlan(db, p.plan_id)) || {};
      // Renovación con una nueva: conserva los dispositivos propios de la anterior; si no, los del plan.
      const inherited = pv.mode === "replace" ? remna.customLimits(await ops.getSubscriptionById(db, p.replaces_subscription_id)) : {};
      const hwid = inherited.hwid_limit != null ? inherited.hwid_limit : plan.hwid_limit != null ? plan.hwid_limit : p.plan_snapshot.hwid_limit;
      const days = p.plan_snapshot.duration_days + Number(p.carryover_days || 0);
      let set = { provisional: false, ...(Object.keys(inherited).length ? { limits: { hwid_limit: inherited.hwid_limit ?? null, traffic_gb: inherited.traffic_gb ?? null } } : {}) };
      if (pv.tier === "trial") {
        // Los días a favor de la suscripción anterior se calculan ahora (aún no se revocó).
        let carry = 0;
        if (pv.mode === "replace") {
          const old = await ops.getSubscriptionById(db, p.replaces_subscription_id);
          const left = old ? new Date(old.expires_at).getTime() - Date.now() : 0;
          carry = left > 0 ? Math.min(Math.ceil(left / DAY), 3650) : 0;
          await C(db, "payments").updateOne({ id: p.id }, { $set: { carryover_days: carry } });
        }
        set = { ...set, expires_at: new Date(new Date(pv.at).getTime() + (p.plan_snapshot.duration_days + carry) * DAY).toISOString(), hwid_limit: hwid };
      } else set.expires_at = new Date(new Date(pv.at).getTime() + days * DAY).toISOString();
      const reactivated = sub.status === "suspended" && sub.suspended_reason === "expired";
      if (reactivated) Object.assign(set, { status: "active", suspended_reason: null });
      await C(db, "subscriptions").updateOne({ id: sub.id }, { $set: set });
      const fresh = await ops.getSubscriptionById(db, sub.id);
      const sync = await remna.syncExpiry(db, cfg, fresh, { reactivated, fetchImpl });
      if (pv.tier === "trial") sync.failed.push(...(await remna.propagate(db, cfg, fresh, "set_hwid", { limit: hwid }, { fetchImpl })).filter((r) => !r.ok && !r.skipped));
      if (sync.failed.length) console.error("[provisional] panel al confirmar:", sync.failed.map((f) => f.error).join("; "));
    }
  }
  await C(db, "payments").updateOne({ id: p.id }, { $set: { "provisional.state": "confirmed", "provisional.confirmed_at": new Date() } });
}

// Al rechazar: se quita el acceso provisional y se cuenta el rechazo en el historial del cliente.
async function onReject(db, cfg, p, { fetchImpl } = {}) {
  try {
    const pv = p && p.provisional;
    if (pv && pv.state === "active") {
      if (pv.mode === "keep") {
        const prev = pv.prev || {};
        const set = { expires_at: prev.expires_at, credit: prev.credit || null };
        if (prev.status === "suspended") Object.assign(set, { status: "suspended", suspended_reason: prev.suspended_reason });
        await C(db, "subscriptions").updateOne({ id: pv.sub_id }, { $set: set });
        const sub = await ops.getSubscriptionById(db, pv.sub_id);
        if (sub) {
          await remna.syncExpiry(db, cfg, sub, { fetchImpl });
          if (prev.status === "suspended") await remna.propagate(db, cfg, sub, "suspend", {}, { fetchImpl });
        }
        await C(db, "payments").updateOne({ id: p.id }, { $set: { keep_expires_at: null, period: null } });
      } else {
        await C(db, "subscriptions").updateOne({ id: pv.sub_id }, { $set: { status: "revoked", revoked_at: new Date(), revoked_reason: "proof_rejected", provisional: false } });
        const sub = await ops.getSubscriptionById(db, pv.sub_id);
        if (sub) await remna.propagate(db, cfg, sub, "suspend", {}, { fetchImpl });
        await C(db, "payments").updateOne({ id: p.id }, { $set: { delivered_subscription_id: null } });
      }
      await C(db, "payments").updateOne({ id: p.id }, { $set: { "provisional.state": "revoked", "provisional.revoked_at": new Date() } });
    }
    if (p && p.client_id && (p.evidence_file || p.reference || p.evidence_msg)) {
      const c = await C(db, "clients").findOne({ id: p.client_id });
      if (c) await C(db, "clients").updateOne({ id: c.id }, { $set: { proof_rejections: Number(c.proof_rejections || 0) + 1 } });
    }
  } catch (e) { console.error("[provisional] rechazo:", e.message); }
}

module.exports = { policy, savePolicy, check, decide, afterReport, onConfirm, onReject, REF_TYPES, DEFAULTS };
