// Catálogo de venta compartido por el bot, la tienda pública (vpnshop) y el área de clientes:
// países donde se vende, planes con su precio local, métodos de pago y la vista de una orden.
const plans = require("../admin/plans");
const countries = require("../admin/countries");
const ops = require("../admin/ops");
const methods = require("./methods");
const payments = require("./service");

// Países donde se puede vender de verdad (activos, visibles, con método de pago y algún plan con precio).
// Los que el admin configuró a propósito (precio o método propio) salen primero.
async function sellableCountries(db, cfg) {
  const list = (await countries.listCountries(db, { activeOnly: true })).filter((c) => c.visible !== false);
  const ms = (await methods.listMethods(db)).filter((m) => m.active && m.visible !== false && methods.gatewayReady(cfg, m.type));
  const ps = (await plans.listPlans(db, { activeOnly: true })).filter((p) => p.visible);
  const out = [];
  for (const c of list) {
    const mine = ms.filter((m) => methods.appliesTo(m, c.code));
    if (!mine.length || !ps.some((p) => plans.priceFor(p, c.code).amount > 0)) continue;
    const special = mine.some((m) => (m.countries || []).includes(c.code)) || ps.some((p) => (p.country_prices || []).some((x) => x.country === c.code));
    out.push({ code: c.code, name: c.name, native: c.native, currency: c.currency, special });
  }
  out.sort((a, b) => Number(b.special) - Number(a.special));
  return out;
}

const methodView = (m, lang, { details = true } = {}) => ({
  id: m.id, type: m.type, automatic: methods.isGateway(m.type), name: payments.pick(m.names, lang),
  ...(details ? { instructions: payments.pick(m.instructions, lang), details: m.details || {} } : {}),
});

/**
 * Planes visibles con su precio en ese país y los métodos de pago de ahí. null si no se vende en ese país.
 * details:false = sin datos de cuentas (la tienda pública solo muestra el nombre del método).
 */
async function catalogFor(db, cfg, country, lang, { details = true } = {}) {
  const code = String(country || "").toUpperCase();
  if (!countries.CODE_RE.test(code)) return null;
  const c = await countries.getCountry(db, code);
  if (!c || !c.active) return null;
  const list = (await plans.listPlans(db, { activeOnly: true })).filter((p) => p.visible);
  const out = list.map((p) => {
    const price = plans.priceFor(p, code);
    let price_usd = null; try { price_usd = payments.usdPrice(p, code); } catch { /* sin precio USD */ }
    return {
      id: p.id, name: payments.pick(p.names, lang), description: payments.pick(p.descriptions, lang), features: (p.features && (p.features[lang] || p.features.en || p.features.es)) || [],
      duration_days: p.duration_days, hwid_limit: p.hwid_limit, traffic: p.traffic, main: !!p.main, sort: p.sort || 0, price, price_usd,
    };
  }).filter((p) => p.price.amount > 0).sort((a, b) => a.sort - b.sort || a.duration_days - b.duration_days);
  const ms = (await methods.methodsFor(db, cfg, code)).map((m) => methodView(m, lang, { details }));
  return { country: { code: c.code, name: c.name, currency: c.currency }, plans: out, methods: ms };
}

// Lo que ve el cliente (bot o web) de una orden. El enlace de suscripción solo aparece cuando ya se entregó.
async function orderView(db, cfg, p, lang) {
  const out = {
    id: p.id, state: p.state, state_effective: payments.effectiveState(p), fulfillment: p.fulfillment, amount: p.amount, currency: p.currency, plan_id: p.plan_id,
    plan_name: payments.pick(p.plan_snapshot && p.plan_snapshot.names, lang) || p.plan_id, duration_days: (p.plan_snapshot && p.plan_snapshot.duration_days) || null, country: p.country,
    method: { id: p.method_id, type: p.method_type, name: payments.pick(p.method_snapshot.names, lang), instructions: payments.pick(p.method_snapshot.instructions, lang), details: p.method_snapshot.details },
    automatic: methods.isGateway(p.method_type), payment_url: p.gateway ? p.gateway.url : null, expires_at: p.expires_at, reference: p.reference || "",
    reject_reason: p.reject_reason || "", subscription_url: null, subscription_id: p.subscription_id || null,
    renew_mode: p.renew_mode || (p.subscription_id ? "keep" : "new"), replaces_subscription_id: p.replaces_subscription_id || null, carryover_days: p.carryover_days || 0,
    list_amount: p.list_amount || p.amount, discount: p.discount ? { code: p.discount.code, origin: p.discount.origin, kind: p.discount.kind, value: p.discount.value, off: p.discount.off } : null,
    evidence_file: p.evidence_file ? { mime: p.evidence_file.mime, size: p.evidence_file.size, at: p.evidence_file.at } : null, createdAt: p.createdAt,
  };
  if (p.fulfillment === "done" && p.subscription_id) {
    const s = await ops.getSubscriptionById(db, p.subscription_id);
    if (s) out.subscription_url = `${cfg.publicBaseUrl}/s/${s.sub_token}`;
  }
  // Acceso provisional mientras se revisa el comprobante (las alertas internas no se muestran al cliente).
  if (p.provisional && p.provisional.state === "active") {
    const s = await ops.getSubscriptionById(db, p.provisional.sub_id);
    if (s) out.provisional = { tier: p.provisional.tier, mode: p.provisional.mode, expires_at: s.expires_at, devices: p.provisional.devices || null, subscription_url: `${cfg.publicBaseUrl}/s/${s.sub_token}` };
  }
  // Qué periodo cubre (o cubriría) este pago: se muestra antes de pagar para que no haya sorpresas.
  try { out.coverage = p.period && p.period.from ? p.period : ["pending", "verifying"].includes(p.state) ? await require("./period").preview(db, cfg, p) : null; } catch { out.coverage = null; }
  out.proof_receipt = !out.automatic && ["verifying", "paid", "rejected"].includes(p.state) && !!(p.reference || (p.evidence_file && p.evidence_file.sha256));
  return out;
}

module.exports = { sellableCountries, catalogFor, methodView, orderView };
