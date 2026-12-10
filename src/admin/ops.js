const { phase } = require("../lib/lifecycle");
// Operaciones de administración sobre MongoDB. Las usa la CLI hoy y el panel de gestión mañana.
const crypto = require("crypto");
const { generateSubToken, isValidSubToken } = require("../lib/token");
const { LOCALES, normalize } = require("../i18n");

const PROVIDERS = ["remnawave", "pasarguard"];
const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const isHttpUrl = (u) => /^https?:\/\/[^\s/]+/i.test(String(u || ""));

async function addPanel(db, { id, provider = "remnawave", name = "", sub_url }) {
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/i.test(String(id || ""))) throw err("id inválido (2-32 caracteres: letras, números, - y _)");
  if (!PROVIDERS.includes(provider)) throw err(`provider debe ser: ${PROVIDERS.join(" | ")}`);
  if (!isHttpUrl(sub_url)) throw err("sub_url debe empezar por http:// o https://");
  if (await db.collection("panels").findOne({ id })) throw err(`Ya existe un panel con id "${id}"`);
  const doc = { id, provider, name: name || id, sub_url: String(sub_url).replace(/\/+$/, ""), createdAt: new Date() };
  await db.collection("panels").insertOne(doc);
  return doc;
}

async function listPanels(db) {
  return db.collection("panels").find({}).toArray();
}

async function addSubscription(db, { panel_id, short_uuid, days = 30, language, label = "", plan_id }, { publicBaseUrl }) {
  const panel = await db.collection("panels").findOne({ id: panel_id });
  if (!panel) throw err(`No existe el panel "${panel_id}" (usa panel:add primero)`);
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(String(short_uuid || ""))) throw err("short_uuid inválido");
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1 || d > 3650) throw err("days debe ser un entero entre 1 y 3650");
  if (language && !normalize(language)) throw err(`language debe ser: ${LOCALES.join(", ")}`);
  if (plan_id && !(await db.collection("plans").findOne({ id: plan_id }))) throw err(`No existe el plan "${plan_id}"`);
  const sub_token = generateSubToken();
  const doc = {
    id: crypto.randomUUID(),
    sub_token,
    label,
    status: "active",
    language: language ? normalize(language) : undefined,
    expires_at: new Date(Date.now() + d * 864e5).toISOString(),
    accounts: [{ panel_id, short_uuid, status: "active" }],
    createdAt: new Date(),
  };
  if (!doc.language) delete doc.language;
  if (plan_id) doc.plan_id = plan_id;
  await db.collection("subscriptions").insertOne(doc);
  return { doc, url: `${publicBaseUrl}/s/${sub_token}` };
}

async function listSubscriptions(db) {
  return db.collection("subscriptions").find({}).toArray();
}

async function setSubscriptionStatus(db, token, status, reason) {
  if (!isValidSubToken(token)) throw err("token inválido");
  if (!["active", "suspended"].includes(status)) throw err("estado inválido");
  const cur = await db.collection("subscriptions").findOne({ sub_token: token });
  if (cur && cur.status === "revoked") throw err("Esta suscripción fue revocada y no se puede reactivar");
  const r = await db.collection("subscriptions").updateOne({ sub_token: token }, { $set: { status, suspended_reason: status === "suspended" ? reason || "manual" : null } });
  if (!r.matchedCount) throw err("No existe esa suscripción");
  return true;
}

const getSubscriptionById = (db, id) => db.collection("subscriptions").findOne({ id });

// reason (solo al suspender): "manual" (admin) o "expired" (el sistema, al terminar la gracia). Solo "expired" se reactiva al pagar.
async function setStatusById(db, id, status, reason) {
  if (!["active", "suspended"].includes(status)) throw err("estado inválido");
  const cur = await getSubscriptionById(db, id);
  if (cur && cur.status === "revoked") throw err("Esta suscripción fue revocada y no se puede reactivar");
  const r = await db.collection("subscriptions").updateOne({ id }, { $set: { status, suspended_reason: status === "suspended" ? reason || "manual" : null } });
  if (!r.matchedCount) throw err("No existe esa suscripción");
  return getSubscriptionById(db, id);
}

// Suma días desde la fecha de vencimiento si aún no venció, o desde hoy si ya venció.
// opts.base: desde cuándo se cuentan los días (renovación pagada: ver payments/period.js); clearCredit: se pagó el crédito.
async function extendSubscription(db, id, days, { base: from, clearCredit = false } = {}) {
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1 || d > 3650) throw err("days debe ser un entero entre 1 y 3650");
  const s = await getSubscriptionById(db, id);
  if (!s) throw err("No existe esa suscripción");
  if (s.status === "revoked") throw err("Esta suscripción fue revocada y no se puede extender");
  const base = from != null ? new Date(from).getTime() : Math.max(Date.now(), new Date(s.expires_at).getTime() || 0);
  const expires_at = new Date(base + d * 864e5).toISOString();
  const set = { expires_at };
  if (clearCredit && s.credit) set.credit = null;
  // Si el sistema la suspendió por vencida, renovar la reactiva sola. Una suspensión manual del admin se respeta.
  const reactivated = s.status === "suspended" && s.suspended_reason === "expired" && new Date(expires_at).getTime() > Date.now();
  if (reactivated) { set.status = "active"; set.suspended_reason = null; }
  await db.collection("subscriptions").updateOne({ id }, { $set: set });
  const out = await getSubscriptionById(db, id);
  return Object.defineProperty(out, "reactivated", { value: reactivated, enumerable: false });
}

// Vista segura para la API: nunca expone short_uuid de los paneles; el enlace completo solo en el detalle.
function presentSubscription(s, { publicBaseUrl, full = false, cfg } = {}) {
  const out = {
    id: s.id, label: s.label || "", status: s.status, suspended_reason: s.suspended_reason || null, phase: phase(cfg, s), expires_at: s.expires_at, language: s.language || null,
    plan_id: s.plan_id || null, client_id: s.client_id || null, replaced_by: s.replaced_by || null, panels: (s.accounts || []).map((a) => a.panel_id), createdAt: s.createdAt,
    token_prefix: String(s.sub_token || "").slice(0, 6), provisional: !!s.provisional, no_expiry: !!s.no_expiry, pending_plan: s.pending_plan || null, plan_changes: (s.plan_changes || []).slice(0, 10), courtesy: !!(s.no_expiry || (s.origin && s.origin.reason === "courtesy")), limits: s.limits || null, admin_note: s.admin_note || "", edits: (s.edits || []).slice(0, 10),
    // Días dados «a cuenta» (se descuentan del próximo pago)
    credit: s.credit ? { days: s.credit.days, from: s.credit.from, at: s.credit.at, by: s.credit.by || "", note: s.credit.note || "" } : null,
    // Alta manual: motivo (venta, prueba, cortesía, compensación, reposición), nota, pago, quién y ajustes sobre el plan.
    origin: s.origin ? { reason: s.origin.reason, note: s.origin.note || "", payment_id: s.origin.payment_id || null, by: s.origin.by || "", at: s.origin.at, overrides: s.origin.overrides || {} } : null,
  };
  if (full) out.url = `${publicBaseUrl}/s/${s.sub_token}`;
  return out;
}

module.exports = { addPanel, listPanels, addSubscription, listSubscriptions, setSubscriptionStatus, getSubscriptionById, setStatusById, extendSubscription, presentSubscription };
