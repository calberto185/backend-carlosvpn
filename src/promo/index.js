// Promociones: cupones de descuento, oferta de renovación con cupón personal y programa de referidos.
//
// - Cupón: código (o personal, atado a un cliente) con % o monto fijo, vigencia, usos máximos y planes. El descuento se aplica
//   al crear la orden y el uso se cuenta cuando la orden se paga (una orden abandonada no gasta el cupón).
// - Oferta de renovación: N días antes del vencimiento se crea un cupón personal de tiempo limitado y se le envía al cliente.
//   Al renovar se aplica solo (no tiene que escribir el código).
// - Referidos: cada cliente tiene un código. El invitado recibe un descuento en su primera compra y, cuando la paga,
//   quien lo invitó gana días gratis en su suscripción (o quedan a su favor para su próxima compra).
const crypto = require("crypto");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const DAY = 864e5;
const C = (db, n) => db.collection(n);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const CODE = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const REF = /^[A-Z0-9]{4,12}$/;
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin 0/O ni 1/I
const rand = (n) => Array.from(crypto.randomBytes(n), (b) => ALPHA[b % ALPHA.length]).join("");
const day = (v) => new Date(new Date(v).getTime() - 5 * 3600e3).toISOString().slice(0, 10);

// ---- Ajustes ----
const DEF = {
  renewal: { enabled: true, days_before: 3, value: 10, valid_hours: 72, texts: {} },
  referral: { enabled: true, invitee_value: 10, referrer_days: 7, max_rewards: 0 },
};
async function settings(db) {
  const d = (await C(db, "settings").findOne({ id: "promo" })) || {};
  return { renewal: { ...DEF.renewal, ...(d.renewal || {}) }, referral: { ...DEF.referral, ...(d.referral || {}) } };
}
const int = (v, min, max, name) => { const n = Number(v); if (!Number.isFinite(n) || n < min || n > max) throw err(`${name}: entre ${min} y ${max}`); return Math.round(n); };
async function saveSettings(db, b = {}) {
  const cur = await settings(db), set = {};
  if (b.renewal) {
    const x = b.renewal, o = { ...cur.renewal };
    if (x.enabled !== undefined) o.enabled = x.enabled === true;
    if (x.days_before !== undefined) o.days_before = int(x.days_before, 1, 30, "Días antes");
    if (x.value !== undefined) o.value = int(x.value, 1, 90, "Descuento (%)");
    if (x.valid_hours !== undefined) o.valid_hours = int(x.valid_hours, 1, 720, "Horas de validez");
    if (x.texts !== undefined) {
      const t = {}; for (const [l, v] of Object.entries(x.texts || {})) { const s = String(v || "").trim(); if (s.length > 1000) throw err("Texto: máx. 1000 caracteres"); if (s && /^[a-z]{2}$/.test(l)) t[l] = s; }
      o.texts = t;
    }
    set.renewal = o;
  }
  if (b.referral) {
    const x = b.referral, o = { ...cur.referral };
    if (x.enabled !== undefined) o.enabled = x.enabled === true;
    if (x.invitee_value !== undefined) o.invitee_value = int(x.invitee_value, 0, 90, "Descuento del invitado (%)");
    if (x.referrer_days !== undefined) o.referrer_days = int(x.referrer_days, 0, 365, "Días para quien invita");
    if (x.max_rewards !== undefined) o.max_rewards = int(x.max_rewards, 0, 1000, "Premios máximos por cliente");
    set.referral = o;
  }
  const col = C(db, "settings");
  if (await col.findOne({ id: "promo" })) await col.updateOne({ id: "promo" }, { $set: { ...set, updatedAt: new Date() } });
  else await col.insertOne({ id: "promo", ...DEF, ...set, updatedAt: new Date() });
  return settings(db);
}

// ---- Cupones ----
function cleanCoupon(b, cur = {}) {
  const o = {};
  const has = (k) => b[k] !== undefined || cur[k] === undefined;
  if (has("code")) { const v = String(b.code || "").trim().toUpperCase(); if (!CODE.test(v)) throw err("Código: 3-24 letras, números, - o _"); o.code = v; }
  if (has("kind")) { const v = b.kind || "percent"; if (!["percent", "fixed"].includes(v)) throw err("Tipo: percent o fixed"); o.kind = v; }
  const kind = o.kind || cur.kind;
  if (has("value")) { const v = Number(b.value); if (!(v > 0) || (kind === "percent" && v > 90) || v > 1e6) throw err(kind === "percent" ? "Descuento: de 1 a 90 %" : "Monto del descuento inválido"); o.value = r2(v); }
  if (kind === "fixed" && (b.currency !== undefined || !cur.currency)) { const v = String(b.currency || "").toUpperCase(); if (!/^[A-Z]{3,5}$/.test(v)) throw err("Un descuento fijo necesita su moneda"); o.currency = v; }
  if (kind === "percent") o.currency = null;
  if (has("applies")) { const v = b.applies || "any"; if (!["any", "new", "renew"].includes(v)) throw err("Aplica a: any, new o renew"); o.applies = v; }
  if (has("plans")) { const v = Array.isArray(b.plans) ? [...new Set(b.plans.map(String))].slice(0, 50) : []; o.plans = v; }
  if (has("first_only")) o.first_only = b.first_only === true;
  if (has("max_uses")) o.max_uses = int(b.max_uses || 0, 0, 1e6, "Usos máximos");
  if (has("per_client")) o.per_client = int(b.per_client === undefined ? 1 : b.per_client, 0, 1000, "Usos por cliente");
  for (const k of ["valid_from", "valid_until"]) if (has(k)) { const v = b[k] ? new Date(b[k]) : null; if (v && Number.isNaN(+v)) throw err("Fecha inválida"); o[k] = v; }
  if (has("active")) o.active = b.active !== false;
  if (has("note")) o.note = String(b.note || "").trim().slice(0, 200);
  return o;
}
const view = ({ _id, redemptions, ...c }) => ({ ...c, redemptions: (redemptions || []).length });
async function listCoupons(db, { origin } = {}) {
  const rows = (await C(db, "coupons").find({}).toArray()).filter((c) => !origin || (c.origin || "manual") === origin);
  return rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(view);
}
async function createCoupon(db, b, { by = null, now = Date.now() } = {}) {
  const o = cleanCoupon(b || {});
  if (await C(db, "coupons").findOne({ code: o.code })) throw err("Ya existe un cupón con ese código");
  const doc = { id: crypto.randomUUID(), origin: "manual", client_id: null, uses: 0, redemptions: [], ...o, created_by: by, createdAt: new Date(now), updatedAt: new Date(now) };
  await C(db, "coupons").insertOne(doc); return view(doc);
}
async function updateCoupon(db, id, b) {
  const cur = await C(db, "coupons").findOne({ id }); if (!cur) throw err("No existe ese cupón", "NOT_FOUND");
  const o = cleanCoupon(b || {}, cur);
  if (o.code && o.code !== cur.code && await C(db, "coupons").findOne({ code: o.code })) throw err("Ya existe un cupón con ese código");
  await C(db, "coupons").updateOne({ id }, { $set: { ...o, updatedAt: new Date() } });
  return view(await C(db, "coupons").findOne({ id }));
}
async function deleteCoupon(db, id) {
  const cur = await C(db, "coupons").findOne({ id }); if (!cur) throw err("No existe ese cupón", "NOT_FOUND");
  if (cur.uses > 0) throw err("Ese cupón ya se usó: desactívalo en lugar de borrarlo");
  await C(db, "coupons").deleteOne({ id });
}

const paidCount = async (db, clientId) => (clientId ? (await C(db, "payments").find({ client_id: clientId, state: "paid" }).toArray()).length : 0);
// ¿Sirve este cupón para esta compra? Devuelve el motivo si no.
function why(c, x) {
  if (!c || c.active === false) return "Ese cupón no existe o ya no está activo";
  if (c.valid_from && new Date(c.valid_from).getTime() > x.now) return "Ese cupón aún no está vigente";
  if (c.valid_until && new Date(c.valid_until).getTime() < x.now) return "Ese cupón ya venció";
  if (c.client_id && c.client_id !== (x.client && x.client.id)) return "Ese cupón es personal de otro cliente";
  if (c.max_uses && (c.uses || 0) >= c.max_uses) return "Ese cupón ya se agotó";
  if (c.per_client && x.client && (c.redemptions || []).filter((r) => r.client_id === x.client.id).length >= c.per_client) return "Ya usaste ese cupón";
  if (c.plans && c.plans.length && !c.plans.includes(x.plan_id)) return "Ese cupón no sirve para este plan";
  if (c.applies === "new" && x.mode !== "new") return "Ese cupón es solo para compras nuevas";
  if (c.applies === "renew" && x.mode === "new") return "Ese cupón es solo para renovar";
  if (c.first_only && x.paid_before > 0) return "Ese cupón es solo para la primera compra";
  if (c.kind === "fixed" && c.currency !== x.currency) return `Ese cupón es en ${c.currency} y este pago es en ${x.currency}`;
  return null;
}
function off(kind, value, amount) {
  const o = kind === "percent" ? r2((amount * value) / 100) : r2(Math.min(value, amount - 0.01));
  return Math.max(0, Math.min(o, r2(amount - 0.01)));
}
// Mejor descuento para una compra: el código escrito (si lo hay; si no vale, error), los cupones personales del cliente
// y el de referido en su primera compra. Devuelve null si no hay ninguno.
async function resolve(db, { code, client, plan_id, mode = "new", currency, amount, now = Date.now() }) {
  const s = await settings(db);
  const x = { client, plan_id, mode, currency, now, paid_before: await paidCount(db, client && client.id) };
  const cands = [];
  if (code) {
    const c = await C(db, "coupons").findOne({ code: String(code).trim().toUpperCase() });
    const w = why(c, x); if (w) throw err(w);
    cands.push({ coupon_id: c.id, code: c.code, origin: c.origin || "manual", kind: c.kind, value: c.value, off: off(c.kind, c.value, amount) });
  }
  if (client) {
    for (const c of await C(db, "coupons").find({ client_id: client.id }).toArray()) if (!why(c, x)) cands.push({ coupon_id: c.id, code: c.code, origin: c.origin || "manual", kind: c.kind, value: c.value, off: off(c.kind, c.value, amount) });
    if (s.referral.enabled && s.referral.invitee_value > 0 && client.referred_by && x.paid_before === 0)
      cands.push({ coupon_id: null, code: null, origin: "referral", kind: "percent", value: s.referral.invitee_value, off: off("percent", s.referral.invitee_value, amount) });
  }
  const best = cands.filter((c) => c.off > 0).sort((a, b) => b.off - a.off)[0];
  return best ? { ...best, list_amount: r2(amount), amount: r2(amount - best.off) } : null;
}
// Al pagarse la orden: cuenta el uso del cupón (una vez por orden).
async function redeem(db, payment) {
  const d = payment && payment.discount; if (!d || !d.coupon_id) return;
  const c = await C(db, "coupons").findOne({ id: d.coupon_id }); if (!c) return;
  if ((c.redemptions || []).some((r) => r.payment_id === payment.id)) return;
  const redemptions = [...(c.redemptions || []), { client_id: payment.client_id, payment_id: payment.id, at: new Date() }].slice(-2000);
  await C(db, "coupons").updateOne({ id: c.id }, { $set: { uses: (c.uses || 0) + 1, redemptions, last_used_at: new Date() } });
}

// ---- Avisos al cliente ----
const contacts = (c) => [["telegram", c.telegram_id], ["whatsapp", c.whatsapp], ["email", c.email]].filter(([, v]) => v);
async function enqueue(db, client, { key, text, subject, lang }) {
  let n = 0;
  for (const [channel, to] of contacts(client)) {
    const k = `${key}|${channel}`;
    if (await C(db, "outbox").findOne({ key: k })) continue;
    const doc = { id: crypto.randomUUID(), key: k, kind: "plain", k: 0, channel, to: String(to), lang, subject, text, sub_id: null, client_id: client.id, state: "pending", attempts: 0, error: "", createdAt: new Date(), updatedAt: new Date() };
    try { await C(db, "outbox").insertOne(doc); n++; require("../lib/events").emit("outbox", { channel }); } catch (e) { if (e && e.code !== 11000) throw e; }
  }
  return n;
}
const fill = (s, v) => Object.entries(v).reduce((a, [k, x]) => a.split(`{${k}}`).join(String(x)), s);
const RENEW_TXT = {
  es: { subject: "🎁 {discount}% de descuento para renovar tu VPN", text: "🎁 Hola {name}: tu VPN vence el {date}. Renueva antes del {until} y te descontamos un {discount}% (cupón {code}).\n\nEl descuento se aplica solo al renovar desde el bot o tu cuenta: {url}" },
  en: { subject: "🎁 {discount}% off to renew your VPN", text: "🎁 Hi {name}: your VPN expires on {date}. Renew before {until} and get {discount}% off (coupon {code}).\n\nThe discount applies automatically when you renew from the bot or your account: {url}" },
  ru: { subject: "🎁 Скидка {discount}% на продление VPN", text: "🎁 Здравствуйте, {name}! Ваш VPN истекает {date}. Продлите до {until} и получите скидку {discount}% (купон {code}).\n\nСкидка применится сама при продлении через бота или личный кабинет: {url}" },
};
const REWARD_TXT = {
  es: "🎉 ¡{friend} compró con tu código! Ganaste {days} días gratis{where}. Gracias por recomendarnos.",
  en: "🎉 {friend} bought with your code! You earned {days} free days{where}. Thanks for recommending us.",
  ru: "🎉 {friend} купил(а) по вашему коду! Вы получили {days} бесплатных дней{where}. Спасибо за рекомендацию.",
};
const WHERE = { es: [" en tu suscripción", " para tu próxima compra"], en: [" on your subscription", " for your next purchase"], ru: [" к вашей подписке", " к следующей покупке"] };
const L = (lang) => (["es", "en", "ru"].includes(lang) ? lang : "en");

// ---- Oferta de renovación ----
async function runRenewalOffers(db, cfg, { now = Date.now() } = {}) {
  const s = (await settings(db)).renewal; if (!s.enabled) return 0;
  let n = 0;
  for (const sub of await C(db, "subscriptions").find({ status: "active" }).toArray()) {
    const exp = new Date(sub.expires_at).getTime();
    if (!sub.client_id || sub.provisional || !exp || exp <= now || exp - now > s.days_before * DAY) continue;
    if (require("../admin/courtesy").isCourtesy(sub)) continue; // cortesía: no se le ofrecen descuentos para pagar
    const key = `renewal|${sub.id}|${sub.expires_at}`;
    if (await C(db, "coupons").findOne({ offer_key: key })) continue;
    const client = await C(db, "clients").findOne({ id: sub.client_id });
    if (!client || client.state === "bloqueado" || client.marketing_opt_out) continue;
    // (si ya renovó, su vencimiento se movió y deja de estar en la ventana)
    const until = new Date(Math.min(now + s.valid_hours * 3600e3, exp + 3 * DAY));
    const code = `R${rand(7)}`;
    await C(db, "coupons").insertOne({ id: crypto.randomUUID(), code, origin: "renewal", offer_key: key, sub_id: sub.id, client_id: client.id, kind: "percent", value: s.value, currency: null,
      applies: "renew", plans: [], first_only: false, max_uses: 1, per_client: 1, uses: 0, redemptions: [], valid_from: null, valid_until: until, active: true, note: "Oferta de renovación", createdAt: new Date(now), updatedAt: new Date(now) });
    const lang = L(client.lang || sub.language || cfg.defaultLocale), base = RENEW_TXT[lang];
    const vars = { name: client.name || "", date: day(exp), until: day(until), discount: s.value, code, url: cfg.renewUrl || cfg.shopUrl || cfg.publicBaseUrl || "" };
    await enqueue(db, client, { key: `renew_offer|${key}`, lang, subject: fill(base.subject, vars), text: fill((s.texts && s.texts[lang]) || base.text, vars) });
    n++;
  }
  return n;
}

// ---- Referidos ----
async function refCode(db, clientId) {
  const c = await C(db, "clients").findOne({ id: clientId }); if (!c) throw err("No existe ese cliente", "NOT_FOUND");
  if (c.ref_code) return c.ref_code;
  for (let i = 0; i < 10; i++) {
    const code = rand(6);
    if (await C(db, "clients").findOne({ ref_code: code })) continue;
    await C(db, "clients").updateOne({ id: clientId }, { $set: { ref_code: code } });
    return code;
  }
  throw new Error("no se pudo generar el código");
}
// Asocia a un cliente con quien lo invitó. Solo antes de su primera compra pagada y una sola vez.
async function attach(db, clientId, code) {
  const k = String(code || "").trim().toUpperCase().replace(/^REF[_-]?/, "");
  if (!REF.test(k)) return { ok: false, reason: "invalid" };
  const c = await C(db, "clients").findOne({ id: clientId }); if (!c) return { ok: false, reason: "no_client" };
  if (c.referred_by) return { ok: false, reason: "already" };
  const ref = await C(db, "clients").findOne({ ref_code: k });
  if (!ref) return { ok: false, reason: "invalid" };
  if (ref.id === c.id) return { ok: false, reason: "self" };
  if (await paidCount(db, c.id) > 0) return { ok: false, reason: "not_first" };
  await C(db, "clients").updateOne({ id: c.id }, { $set: { referred_by: ref.id, referred_at: new Date() } });
  return { ok: true, referrer: ref.name };
}
// Premio a quien invitó cuando su invitado paga su primera compra. Idempotente por invitado.
async function rewardReferrer(db, cfg, payment, { fetchImpl } = {}) {
  const s = (await settings(db)).referral;
  const c = await C(db, "clients").findOne({ id: payment.client_id });
  if (!c || !c.referred_by || !s.enabled) return null;
  if (await C(db, "referrals").findOne({ referred_id: c.id })) return null;
  if ((await paidCount(db, c.id)) !== 1) return null; // solo la primera compra
  const referrer = await C(db, "clients").findOne({ id: c.referred_by }); if (!referrer) return null;
  const given = (await C(db, "referrals").find({ referrer_id: referrer.id }).toArray()).filter((r) => r.days > 0).length;
  const days = s.referrer_days > 0 && (!s.max_rewards || given < s.max_rewards) ? s.referrer_days : 0;
  const doc = { id: crypto.randomUUID(), referrer_id: referrer.id, referred_id: c.id, payment_id: payment.id, days, where: null, at: new Date() };
  try { await C(db, "referrals").insertOne(doc); } catch (e) { if (e && e.code === 11000) return null; throw e; }
  if (days > 0) {
    doc.where = await grantDays(db, cfg, referrer, days, { fetchImpl });
    await C(db, "referrals").updateOne({ id: doc.id }, { $set: { where: doc.where } });
    const lang = L(referrer.lang || cfg.defaultLocale);
    await enqueue(db, referrer, { key: `ref_reward|${doc.id}`, lang, subject: "🎉 +" + days, text: fill(REWARD_TXT[lang], { friend: c.name || "—", days, where: WHERE[lang][doc.where === "subscription" ? 0 : 1] }) });
  }
  return doc;
}
// Días gratis: a la suscripción activa que vence más tarde; si no tiene, quedan a su favor para la próxima compra.
async function grantDays(db, cfg, client, days, { fetchImpl } = {}) {
  const subs = (await C(db, "subscriptions").find({ client_id: client.id }).toArray()).filter((s) => s.status === "active").sort((a, b) => new Date(b.expires_at) - new Date(a.expires_at));
  if (subs.length) {
    try {
      const ops = require("../admin/ops"), remna = require("../admin/remna");
      const sub = await ops.extendSubscription(db, subs[0].id, days);
      await remna.syncExpiry(db, cfg, sub, { reactivated: !!sub.reactivated, fetchImpl });
      return "subscription";
    } catch (e) { console.error("[referidos] no se pudieron sumar los días:", e.message); }
  }
  await C(db, "clients").updateOne({ id: client.id }, { $set: { ref_credit_days: (client.ref_credit_days || 0) + days } });
  return "credit";
}
// Días a favor pendientes: se suman a la suscripción que se acaba de entregar.
async function applyCredit(db, cfg, clientId, subId, { fetchImpl } = {}) {
  const c = await C(db, "clients").findOne({ id: clientId }); if (!c || !(c.ref_credit_days > 0)) return 0;
  const days = c.ref_credit_days;
  await C(db, "clients").updateOne({ id: clientId }, { $set: { ref_credit_days: 0 } });
  try {
    const ops = require("../admin/ops"), remna = require("../admin/remna");
    const sub = await ops.extendSubscription(db, subId, days);
    await remna.syncExpiry(db, cfg, sub, { fetchImpl });
    return days;
  } catch (e) {
    await C(db, "clients").updateOne({ id: clientId }, { $set: { ref_credit_days: days } }); // se reintenta en la próxima entrega
    console.error("[referidos] días a favor:", e.message); return 0;
  }
}
// Lo que el cliente ve: su código, sus enlaces y cómo le va.
async function referralInfo(db, cfg, clientId, { lang = "es" } = {}) {
  const s = (await settings(db)).referral;
  const code = await refCode(db, clientId);
  const c = await C(db, "clients").findOne({ id: clientId });
  const invited = await C(db, "clients").find({ referred_by: clientId }).toArray();
  const rewards = await C(db, "referrals").find({ referrer_id: clientId }).toArray();
  const tg = String(cfg.botUrl || "").replace(/\/+$/, "");
  const wa = await require("../admin/whatsappSettings").waLink(db, lang, { ref: code }).catch(() => null);
  const shop = String(cfg.shopUrl || "").replace(/\/+$/, "");
  return {
    enabled: s.enabled, code, invitee_value: s.invitee_value, referrer_days: s.referrer_days,
    links: { telegram: tg ? `${tg}?start=ref_${code}` : null, whatsapp: wa || null, shop: shop ? `${shop}/?ref=${code}` : null },
    invited: invited.length, converted: rewards.length, days_earned: rewards.reduce((a, r) => a + (r.days || 0), 0), credit_days: (c && c.ref_credit_days) || 0,
  };
}

// ---- Después de pagar (lo llama confirmPayment) ----
async function afterPaid(db, cfg, payment, { fetchImpl } = {}) {
  await redeem(db, payment);
  await rewardReferrer(db, cfg, payment, { fetchImpl });
}

// ---- Panel: resumen ----
async function stats(db, { now = Date.now() } = {}) {
  const coupons = await C(db, "coupons").find({}).toArray();
  const ren = coupons.filter((c) => c.origin === "renewal"), d30 = now - 30 * DAY;
  const ren30 = ren.filter((c) => new Date(c.createdAt).getTime() >= d30);
  const refs = await C(db, "referrals").find({}).toArray();
  const invited = (await C(db, "clients").find({}).toArray()).filter((c) => c.referred_by);
  const pays = (await C(db, "payments").find({ state: "paid" }).toArray()).filter((p) => p.discount);
  const top = new Map(); for (const r of refs) top.set(r.referrer_id, (top.get(r.referrer_id) || 0) + 1);
  const names = new Map((await C(db, "clients").find({}).toArray()).map((c) => [c.id, c.name]));
  return {
    renewal: { sent: ren.length, used: ren.filter((c) => c.uses > 0).length, sent30: ren30.length, used30: ren30.filter((c) => c.uses > 0).length },
    referral: { invited: invited.length, converted: refs.length, days_given: refs.reduce((a, r) => a + (r.days || 0), 0), top: [...top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, n]) => ({ client_id: id, name: names.get(id) || id, converted: n })) },
    coupons: { manual: coupons.filter((c) => (c.origin || "manual") === "manual").length, redeemed: pays.length, discount_by_currency: pays.reduce((m, p) => { m[p.currency] = r2((m[p.currency] || 0) + (p.discount.off || 0)); return m; }, {}) },
  };
}

module.exports = { settings, saveSettings, listCoupons, createCoupon, updateCoupon, deleteCoupon, resolve, redeem, why, runRenewalOffers, refCode, attach, rewardReferrer, grantDays, applyCredit, referralInfo, afterPaid, stats, CODE, REF };
