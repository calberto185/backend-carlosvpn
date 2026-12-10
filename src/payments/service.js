// Órdenes de pago. Flujo: crear → (cliente avisa que pagó) → confirmar (admin o webhook) → alta o renovación automática.
//
// Dos máquinas de estado separadas para que un fallo del panel VPN nunca "pierda" un pago confirmado:
//   state:        pending → verifying → paid | rejected          (el dinero)
//   fulfillment:  none → processing → done | failed              (la entrega; reintentable)
// Cada transición se reclama con un updateOne condicionado, de modo que dos webhooks simultáneos
// (o un webhook y un admin) no pueden entregar el servicio dos veces.
const crypto = require("crypto");
const plans = require("../admin/plans");
const clients = require("../admin/clients");
const ops = require("../admin/ops");
const remna = require("../admin/remna");
const countries = require("../admin/countries");
const methods = require("./methods");
const gateways = require("./gateways");
const { normalize } = require("../i18n");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const money = (n) => Math.round(Number(n) * 100) / 100;
const OPEN = ["pending", "verifying"];
const notify = require("../notify/service");
const evidenceMsg = (m) => (m && Number.isInteger(Number(m.chat_id)) && Number.isInteger(Number(m.message_id)) ? { chat_id: Number(m.chat_id), message_id: Number(m.message_id) } : null);
const adminNotify = require("../notify/admin");
const review = require("./review");
const period = require("./period");
const { emit } = require("../lib/events");
// Aviso en tiempo real (panel y área del cliente) de que una orden cambió. Solo ids, nunca datos.
const changed = (p, action) => { if (p) emit("payment", { payment_id: p.id, client_id: p.client_id, action }); };
const RENEW_MODES = ["new", "keep", "replace", "upgrade"]; // upgrade: pagar la diferencia para subir de plan (misma suscripción)

const pick = (obj, lang, fallback = "es") => (obj && (obj[lang] || obj.en || obj[fallback] || obj[Object.keys(obj)[0]])) || "";

// Pasarelas cobran en USD: precio del país si está en USD, o el precio base si lo está; si no, el plan no se puede pagar así.
function usdPrice(plan, country) {
  const p = plans.priceFor(plan, country);
  if (p.currency === "USD") return p;
  if (plan.price && plan.price.currency === "USD" && plan.price.amount > 0) return plan.price;
  throw err("Este plan no tiene precio en USD: no se puede pagar con una pasarela cripto (usa un método manual)");
}

// Pasarelas cripto (cobran en USD): el precio en USD del plan si lo tiene; si no, el del país convertido a USD con el
// tipo de cambio de Finanzas (redondeado hacia arriba al centavo). Sin tipo de cambio, se explica qué falta.
async function gatewayUsdPrice(db, plan, country) {
  try { return usdPrice(plan, country); } catch { /* se convierte */ }
  const p = plans.priceFor(plan, country);
  if (!(p.amount > 0)) throw err("Ese plan todavía no tiene precio (fíjalo en Planes)");
  const fin = require("../finance");
  const v = fin.converter(await fin.settings(db))(p.amount, p.currency, new Date().toISOString().slice(0, 10), "USD");
  if (!(v > 0)) throw err(`Este plan no tiene precio en USD ni tipo de cambio ${p.currency}→USD: pulsa «Actualizar tipos de cambio» en Finanzas → Configuración o ponle precio en USD en Planes`);
  return { amount: Math.max(0.5, Math.ceil(v * 100) / 100), currency: "USD" };
}

// Mercado Pago cobra en la moneda de su cuenta (PEN en Perú): el precio del país si ya está en esa moneda, o convertido
// con el tipo de cambio de Finanzas (redondeado hacia arriba a 0.10). Sin tipo de cambio no se ofrece.
async function localPrice(db, plan, country, cur) {
  const p = plans.priceFor(plan, country);
  if (p.currency === cur && p.amount > 0) return p;
  if (plan.price && plan.price.currency === cur && plan.price.amount > 0) return plan.price;
  const fin = require("../finance");
  const conv = fin.converter(await fin.settings(db));
  const v = conv(p.amount, p.currency, new Date().toISOString().slice(0, 10), cur);
  if (!(v > 0)) throw err(`Este plan no tiene precio en ${cur} ni tipo de cambio ${p.currency}→${cur} (agrégalo en Finanzas → Configuración)`);
  return { amount: Math.ceil(v * 10) / 10, currency: cur };
}

// Pagos automáticos: pregunta a la pasarela si ya se pagó (por si el webhook no llegó) y, si es así, lo confirma.
// Se limita a una consulta cada 20 s por orden.
const lastSync = new Map();
async function syncGateway(db, cfg, p, { fetchImpl, force = false } = {}) {
  if (!p || !methods.isGateway(p.method_type) || !OPEN.includes(p.state)) return null;
  if (!["cryptomus", "binancepay", "bybitpay", "mercadopago"].includes(p.method_type) || !methods.gatewayReady(cfg, p.method_type)) return null;
  const last = lastSync.get(p.id) || 0;
  if (!force && Date.now() - last < 20e3) return null;
  lastSync.set(p.id, Date.now()); if (lastSync.size > 5000) lastSync.clear();
  let st; try { st = await gateways.gatewayStatus(cfg, fetchImpl || fetch, p); } catch (e) { return { error: e.message }; }
  if (!st || !st.paid || !st.ok_amount) return { paid: false, status: st && st.raw_status };
  const out = await confirmPayment(db, cfg, p.id, { by: p.method_type, via: p.method_type, gateway_ref: st.ref || undefined, fetchImpl });
  return { paid: true, first: out.first };
}

const tgUser = (d) => { const u = String((d && d.telegram_username) || "").trim().replace(/^@/, ""); return /^[A-Za-z0-9_]{3,32}$/.test(u) ? u : ""; };

// Busca al cliente por client_id o por sus contactos. NO lo crea: el alta se hace al final, cuando la orden ya es válida.
async function findClient(db, input) {
  if (input.client_id) {
    const c = await clients.getClient(db, input.client_id);
    if (!c) throw err("No existe ese cliente");
    return { client: c };
  }
  const d = input.client || {};
  const email = String(d.email || "").trim().toLowerCase();
  const whatsapp = String(d.whatsapp || "").replace(/[\s()-]/g, "");
  const telegram_id = d.telegram_id ? Number(d.telegram_id) : null;
  if (!email && !whatsapp && !telegram_id) throw err("Indica client_id o un contacto del cliente (email, whatsapp o telegram_id)");
  for (const [k, v] of [["telegram_id", telegram_id], ["whatsapp", whatsapp], ["email", email]]) {
    if (!v) continue;
    const hit = await db.collection("clients").findOne({ [k]: v });
    if (hit) return { client: hit, username: tgUser(d) };
  }
  return { client: null, draft: { name: String(d.name || "").trim() || "Cliente", email, whatsapp, ...(telegram_id ? { telegram_id } : {}), ...(tgUser(d) ? { telegram_username: tgUser(d) } : {}), country: d.country || input.country, lang: d.lang || input.lang || "" } };
}

// Crea la orden. Para pasarelas crea antes la factura; si eso falla, no queda ninguna orden a medias.
async function createOrder(db, cfg, input, ctx = {}) {
  const { fetchImpl } = ctx;
  const plan = await plans.getPlan(db, input.plan_id);
  if (!plan || !plan.active) throw err("Ese plan no está disponible");
  const country = String(input.country || "").toUpperCase();
  if (!countries.CODE_RE.test(country)) throw err("country debe ser un código de 2 letras (ej. PE, RU)");
  if (!(await countries.isSellable(db, country))) throw err("No vendemos en ese país");
  const method = await methods.getMethod(db, input.method_id);
  if (!method || !method.active) throw err("Ese método de pago no está disponible");
  if (!methods.appliesTo(method, country)) throw err("Ese método de pago no está disponible en ese país");
  const automatic = methods.isGateway(method.type);
  if (automatic && !methods.gatewayReady(cfg, method.type)) throw err("Ese método de pago no está configurado todavía");

  const found = await findClient(db, input);
  const known = found.client;
  if (known && found.username && known.telegram_username !== found.username) { await db.collection("clients").updateOne({ id: known.id }, { $set: { telegram_username: found.username, updatedAt: new Date() } }); await require("../portal/service").syncKeys(db, { ...known, telegram_username: found.username }); } // el @usuario cambia (y con él cómo entra a la web)
  if (known && known.state === "bloqueado") throw err("Este cliente está bloqueado");

  // Modo de la compra: "new" crea una suscripción más (no toca las demás); "keep" suma los días a la suscripción indicada
  // (mismo enlace y dispositivos); "replace" crea una nueva y revoca la indicada. Con subscription_id y sin modo = "keep".
  const mode = input.renew_mode || (input.subscription_id ? "keep" : "new");
  if (!RENEW_MODES.includes(mode)) throw err(`renew_mode debe ser: ${RENEW_MODES.join(" | ")}`);
  let renew = null;
  if (mode === "new") { if (input.subscription_id) throw err("renew_mode \"new\" no lleva subscription_id"); }
  else {
    if (!input.subscription_id) throw err(`renew_mode "${mode}" necesita subscription_id`);
    renew = await ops.getSubscriptionById(db, input.subscription_id);
    if (!renew) throw err("No existe esa suscripción");
    if (!known || renew.client_id !== known.id) throw err("Esa suscripción no pertenece a este cliente");
    if (renew.status === "revoked") throw err("Esa suscripción ya fue revocada");
  }

  // Precio y ajustes acordados (solo el admin, p. ej. plan personalizado): sustituyen al precio del plan y no llevan descuento.
  let manual = ctx.manual || null;
  if (manual && automatic) throw err("El precio acordado solo se usa con métodos manuales (no con pasarelas)");
  // Subir de plan: se cobra solo la diferencia por los días que le quedan (ver admin/planChange.js).
  let upgrade = null;
  if (mode === "upgrade") {
    if (automatic) throw err("El cambio de plan se cobra con métodos manuales");
    const q = await require("../admin/planChange").quote(db, cfg, renew, plan, { country });
    if (q.direction !== "up") throw err("Ese plan no es superior: bájalo al renovar");
    const amount = manual && manual.amount ? Number(manual.amount) : q.amount;
    if (!(amount > 0)) throw err("No se pudo calcular la diferencia: indica el monto a mano");
    manual = { amount, currency: (manual && manual.currency) || q.currency, days: null };
    upgrade = { from_plan: q.from_plan, to_plan: q.to_plan, days_left: q.days_left, computed: q.amount };
  }
  const price = manual && manual.amount ? { amount: manual.amount, currency: manual.currency } : !automatic ? plans.priceFor(plan, country) : method.type === "mercadopago" ? await localPrice(db, plan, country, (cfg.mercadopago && cfg.mercadopago.currency) || "PEN") : await gatewayUsdPrice(db, plan, country);
  if (!(price.amount > 0)) throw err("Ese plan todavía no tiene precio (fíjalo en Planes)");
  // Descuento: el cupón escrito, uno personal (oferta de renovación) o el de referido en su primera compra; el mayor.
  const discount = manual && manual.amount ? null : await require("../promo").resolve(db, { code: input.coupon ? String(input.coupon) : "", client: known, plan_id: plan.id, mode, currency: price.currency, amount: money(price.amount) });
  const lang = normalize(input.lang) || (known && known.lang) || cfg.defaultLocale;
  const now = new Date();
  const payment = {
    id: crypto.randomUUID(), client_id: known ? known.id : null, plan_id: plan.id,
    plan_snapshot: { names: plan.names, duration_days: upgrade ? 0 : (manual && manual.days) || plan.duration_days, hwid_limit: plan.hwid_limit, traffic: plan.traffic },
    ...(upgrade ? { upgrade } : {}),
    ...(manual && !upgrade ? { custom: { amount: !!manual.amount, days: manual.days || null, hwid_limit: manual.hwid_limit ?? null, traffic_gb: manual.traffic_gb ?? null } } : {}),
    country, amount: discount ? discount.amount : money(price.amount), currency: price.currency,
    list_amount: money(price.amount), discount: discount || null,
    method_id: method.id, method_type: method.type,
    method_snapshot: { names: method.names, details: method.details || {}, instructions: method.instructions || {} },
    renew_mode: mode, subscription_id: mode === "keep" || mode === "upgrade" ? renew.id : null, replaces_subscription_id: mode === "replace" ? renew.id : null,
    state: "pending", fulfillment: "none", reference: "", evidence_url: "", note: String(input.note || "").slice(0, 500),
    lang, source: ctx.source || "directo", created_by: ctx.actor || null,
    expires_at: new Date(now.getTime() + (automatic ? 1 : cfg.paymentHoldHours || 24) * 3600e3),
    states: [{ state: "pending", at: now, by: ctx.actor || ctx.source || "cliente" }],
    createdAt: now, updatedAt: now,
  };
  if (automatic) {
    const inv = await gateways.createInvoice(cfg, fetchImpl, method.type, payment, `${pick(plan.names, lang)} · ${cfg.brandName}`, { ip: ctx.ip, ua: ctx.ua });
    payment.gateway = { provider: inv.provider, ref: inv.ref, url: inv.url };
    payment.gateway_ref = inv.ref; // plano, para poder buscarlo desde el webhook
  }
  // El cliente se crea al final: una orden inválida o una pasarela caída no dejan registros a medias.
  if (!known) payment.client_id = (await clients.createClient(db, { ...found.draft, source: ctx.source || "directo" }, ctx.actor || null)).id;
  await db.collection("payments").insertOne(payment);
  changed(payment, "created");
  return payment;
}

// El cliente avisa que ya pagó (referencia y/o captura). Pasa a "verifying" para que el admin lo revise.
async function reportPayment(db, id, { reference, evidence_url, evidence_msg, evidence_file } = {}, { clientId, cfg } = {}) {
  const p = await getPayment(db, id);
  if (!p) throw err("No existe esa orden");
  if (clientId && p.client_id !== clientId) throw err("Esa orden no es de este cliente");
  if (methods.isGateway(p.method_type)) throw err("Esta orden se confirma sola al pagar en la pasarela");
  const ref = String(reference || "").trim().slice(0, 200), url = String(evidence_url || "").trim();
  if (url && !/^https:\/\/\S+$/.test(url)) throw err("evidence_url debe ser una URL https://");
  if (!ref && !url && !evidence_file) throw err("Indica la referencia del pago o el comprobante");
  const r = await db.collection("payments").updateOne({ id, state: { $in: OPEN } }, { $set: { state: "verifying", reference: ref || p.reference || "", evidence_url: url, ...(evidenceMsg(evidence_msg) ? { evidence_msg: evidenceMsg(evidence_msg) } : {}), ...(evidence_file ? { evidence_file } : {}), updatedAt: new Date() }, $push: { states: { state: "verifying", at: new Date(), by: "cliente" } } });
  if (!r.matchedCount) throw err(`La orden ya está ${p.state}`);
  // Controles antifraude, constancia de recepción y acceso provisional (nunca frena el envío del comprobante).
  if (cfg) await review.afterReport(db, cfg, id);
  const out = await getPayment(db, id);
  changed(out, "reported");
  if (cfg) { try { await adminNotify.enqueuePaymentReported(db, cfg, out); } catch (e) { console.error("[notify] aviso al admin:", e.message); } }
  return out;
}

// Confirma el pago (admin o webhook). Idempotente: confirmar dos veces no entrega dos veces.
async function confirmPayment(db, cfg, id, { by, via = "admin", gateway_ref, fetchImpl } = {}) {
  const p = await getPayment(db, id);
  if (!p) throw err("No existe esa orden");
  if (p.state === "rejected") throw err("Esa orden fue rechazada");
  const now = new Date();
  const r = await db.collection("payments").updateOne({ id, state: { $in: OPEN } }, {
    $set: { state: "paid", paid_at: now, confirmed_by: by || via, confirmed_via: via, updatedAt: now, ...(gateway_ref ? { gateway_ref: String(gateway_ref) } : {}) },
    $push: { states: { state: "paid", at: now, by: by || via } },
  });
  const first = !!r.matchedCount; // solo quien cambió el estado "gana"
  // Si tenía acceso provisional, pasa a ser el plan completo (contado desde que empezó) antes de entregar.
  if (first) { try { await review.onConfirm(db, cfg, await getPayment(db, id), { fetchImpl }); } catch (e) { console.error("[provisional] confirmar:", e.message); } }
  const fulfilled = await fulfill(db, cfg, id, { fetchImpl });
  const out = await getPayment(db, id);
  if (first) { try { await require("../promo").afterPaid(db, cfg, out, { fetchImpl }); } catch (e) { console.error("[promo] después del pago:", e.message); } }
  // Comprobante firmado (toda transacción de dinero tiene el suyo). En segundo plano: no retrasa la confirmación.
  if (first && cfg.receiptsOnConfirm !== false) setImmediate(() => require("../receipts").issueForPayment(db, cfg, id));
  changed(out, "paid");
  return { payment: out, first, fulfillment: fulfilled };
}

async function rejectPayment(db, id, { by, reason, cfg } = {}) {
  const p = await getPayment(db, id);
  if (!p) throw err("No existe esa orden");
  const r = await db.collection("payments").updateOne({ id, state: { $in: OPEN } }, {
    $set: { state: "rejected", reject_reason: String(reason || "").trim().slice(0, 300), updatedAt: new Date() },
    $push: { states: { state: "rejected", at: new Date(), by: by || "admin" } },
  });
  if (!r.matchedCount) throw err(`La orden ya está ${p.state}`);
  if (cfg) await review.onReject(db, cfg, p);
  const out = await getPayment(db, id);
  changed(out, "rejected");
  if (cfg) { try { await notify.enqueueOrderEvent(db, cfg, out, "rejected"); } catch (e) { console.error("[notify] rechazo:", e.message); } }
  return out;
}

// Revoca la suscripción anterior de un cliente que eligió "nueva suscripción": deja de servirse aquí al instante y en el
// panel se desactiva el usuario y se rota su enlace directo. Se puede repetir sin efectos dobles (si el panel falló, se reintenta).
async function revokeReplaced(db, cfg, oldId, newId, { fetchImpl } = {}) {
  const old = await ops.getSubscriptionById(db, oldId);
  if (!old || old.id === newId) return;
  if (old.status !== "revoked") await db.collection("subscriptions").updateOne({ id: oldId }, { $set: { status: "revoked", revoked_at: new Date(), replaced_by: newId } });
  const sync = await remna.propagate(db, cfg, old, "suspend", {}, { fetchImpl });
  const rot = await remna.revokeAccounts(db, cfg, old, { fetchImpl });
  const bad = [...sync, ...rot].find((x) => !x.ok && !x.skipped);
  if (bad) throw new Error(`La suscripción nueva está lista, pero no se pudo revocar la anterior en el panel ${bad.panel_id}: ${bad.error}`);
}

// Entrega el servicio de una orden pagada según su modo (ver createOrder). Nunca lanza.
// La suscripción nueva se anota en la orden apenas se crea: si el paso siguiente falla y se reintenta, no se crea otra.
async function fulfill(db, cfg, id, { fetchImpl } = {}) {
  const claim = await db.collection("payments").updateOne({ id, state: "paid", fulfillment: { $in: ["none", "failed"] } }, { $set: { fulfillment: "processing", updatedAt: new Date() } });
  if (!claim.matchedCount) { const p = await getPayment(db, id); return { ok: !!p && p.fulfillment === "done", skipped: true, status: p && p.fulfillment }; }
  const p = await getPayment(db, id);
  try {
    const client = await clients.getClient(db, p.client_id);
    const days = p.plan_snapshot.duration_days;
    const mode = p.renew_mode || (p.subscription_id ? "keep" : "new"); // órdenes anteriores a los modos
    let sub;
    if (mode === "upgrade") {
      // Pagó la diferencia: el plan nuevo se aplica a la misma suscripción (mismo enlace) y su vencimiento no cambia.
      const out = await require("../admin/planChange").apply(db, cfg, p.subscription_id, p.plan_id, { by: "pago", reason: "upgrade", payment_id: id, fetchImpl });
      if (out.panel_failed) throw new Error("No se pudo actualizar el plan en el panel");
      sub = out.subscription;
      await db.collection("payments").updateOne({ id }, { $set: { period: { from: new Date().toISOString(), to: sub.expires_at, used_days: 0, carry_days: 0, reason: "upgrade" } } });
    } else if (mode === "keep") {
      // Reintento seguro: la suma de días se aplica una sola vez (se guarda el vencimiento resultante en la orden).
      let reactivated = false;
      if (p.keep_expires_at) sub = await ops.getSubscriptionById(db, p.subscription_id);
      else {
        // Desde cuándo cuenta: a tiempo → su vencimiento; usó días sin pagar (gracia o a cuenta) → se cobran; suspendida → desde hoy.
        const before = await ops.getSubscriptionById(db, p.subscription_id);
        const cov = before ? period.coverage(cfg, before, days) : null;
        sub = await ops.extendSubscription(db, p.subscription_id, days, cov ? { base: cov.from, clearCredit: true } : {});
        reactivated = !!sub.reactivated;
        await db.collection("payments").updateOne({ id }, { $set: { keep_expires_at: sub.expires_at, keep_reactivated: reactivated, ...(cov ? { period: { ...cov, to: sub.expires_at } } : {}) } });
      }
      if (p.keep_reactivated) reactivated = true;
      const sync = await remna.syncExpiry(db, cfg, sub, { reactivated, fetchImpl });
      if (sync.failed.length) throw new Error(`No se pudo actualizar el panel: ${sync.failed.map((f) => f.error).join("; ").slice(0, 200)}`);
      // Renovó con otro plan (o con el que tenía programado al bajar): el plan nuevo se aplica a la misma suscripción.
      const cur = await ops.getSubscriptionById(db, sub.id);
      if (cur && p.plan_id && cur.plan_id !== p.plan_id && !p.plan_applied) {
        await require("../admin/planChange").apply(db, cfg, sub.id, p.plan_id, { by: "pago", reason: "renewal", payment_id: id, fetchImpl });
        await db.collection("payments").updateOne({ id }, { $set: { plan_applied: true } });
        sub = await ops.getSubscriptionById(db, sub.id);
      } else if (cur && cur.pending_plan) await db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { pending_plan: null } }); // renovó el mismo: se queda en su plan
      // Renovación con ajustes acordados (dispositivos / GB): se aplican a la misma suscripción.
      if (p.custom && (p.custom.hwid_limit != null || p.custom.traffic_gb != null) && !p.custom_applied) {
        await require("../admin/subEdit").editSubscription(db, cfg, sub.id, { hwid_limit: p.custom.hwid_limit ?? undefined, traffic_gb: p.custom.traffic_gb ?? undefined }, { by: "pago", fetchImpl });
        await db.collection("payments").updateOne({ id }, { $set: { custom_applied: true } });
      }
      // Planes con cuota de GB: renovar = paquete nuevo (el contador de tráfico vuelve a 0). Una sola vez por pago.
      const tr = (p.plan_snapshot && p.plan_snapshot.traffic) || {};
      if (tr.mode === "quota" && !p.traffic_reset_at) {
        const rs = await remna.propagate(db, cfg, sub, "reset_traffic", {}, { fetchImpl });
        if (rs.some((r) => !r.ok && !r.skipped)) console.error("[pagos] no se pudo reiniciar el tráfico:", rs.map((r) => r.error).filter(Boolean).join("; "));
        else { await db.collection("payments").updateOne({ id }, { $set: { traffic_reset_at: new Date() } }); await require("../admin/trafficCycle").restartCycle(db, sub.id); }
      }
    } else {
      sub = p.delivered_subscription_id ? await ops.getSubscriptionById(db, p.delivered_subscription_id) : null;
      if (!sub) {
        // "Renovar con una nueva": los días que le quedaban a la anterior se suman a la nueva (redondeo hacia arriba, nunca se pierden).
        let carry = 0;
        if (mode === "replace") {
          const old = await ops.getSubscriptionById(db, p.replaces_subscription_id);
          const left = old ? new Date(old.expires_at).getTime() - Date.now() : 0;
          carry = left > 0 ? Math.min(Math.ceil(left / 864e5), 3650) : 0;
          await db.collection("payments").updateOne({ id }, { $set: { carryover_days: carry } });
        }
        // Renovar con una nueva: hereda los límites propios de la anterior (p. ej. más dispositivos que el plan).
        const keepLimits = mode === "replace" ? remna.customLimits(await ops.getSubscriptionById(db, p.replaces_subscription_id)) : {};
        // Ajustes acordados en la orden (plan personalizado) mandan sobre los heredados.
        const cu = p.custom || {};
        if (cu.hwid_limit != null) keepLimits.hwid_limit = cu.hwid_limit;
        if (cu.traffic_gb != null) keepLimits.traffic_gb = cu.traffic_gb;
        const out = await remna.provisionFromPlan(db, cfg, { extra_days: carry, plan_id: p.plan_id, label: client ? client.name : "", language: p.lang, email: client && client.email, telegram_id: client && client.telegram_id, ...keepLimits, ...(cu.days ? { days: cu.days } : {}) }, { fetchImpl, publicBaseUrl: cfg.publicBaseUrl });
        sub = out.doc;
        await clients.linkSubscription(db, p.client_id, sub.id);
        require("../admin/panelLabels").soon(db, cfg, { subId: sub.id, fetchImpl });
        await db.collection("payments").updateOne({ id }, { $set: { delivered_subscription_id: sub.id } });
      }
      if (mode === "replace") await revokeReplaced(db, cfg, p.replaces_subscription_id, sub.id, { fetchImpl });
    }
    // Al pagar pasa a activo (un bloqueo puesto a mano se respeta); si estaba suspendido, su VPN se reanuda.
    if (client && client.state !== "bloqueado") {
      const prev = client.state;
      await db.collection("clients").updateOne({ id: client.id }, { $set: { state: "activo", pipeline_stage: "activo", updatedAt: new Date() } });
      if (prev === "suspendido") await require("../admin/clientSessions").applyState(db, cfg, client.id, prev, "activo", { fetchImpl }).catch((e) => console.error("[pago] reactivar:", e.message));
    }
    // Periodo cubierto (para el comprobante y el aviso). Las renovaciones ya lo guardaron arriba.
    const pp = await getPayment(db, id);
    const per = pp.period || { from: new Date((pp.provisional && pp.provisional.at) || Date.now()).toISOString(), to: sub.expires_at, used_days: 0, carry_days: pp.carryover_days || 0, reason: "new" };
    await db.collection("payments").updateOne({ id }, { $set: { fulfillment: "done", subscription_id: sub.id, fulfilled_at: new Date(), fulfillment_error: "", period: per, updatedAt: new Date() } });
    try { await require("../promo").applyCredit(db, cfg, p.client_id, sub.id, { fetchImpl }); } catch (e) { console.error("[promo] días a favor:", e.message); }
    try { await notify.enqueueOrderEvent(db, cfg, await getPayment(db, id), "delivered"); } catch (e) { console.error("[notify] entrega:", e.message); }
    return { ok: true, subscription_id: sub.id };
  } catch (e) {
    await db.collection("payments").updateOne({ id }, { $set: { fulfillment: "failed", fulfillment_error: String(e.message || e).slice(0, 300), updatedAt: new Date() } });
    return { ok: false, error: String(e.message || e) };
  }
}

const getPayment = (db, id) => db.collection("payments").findOne({ id });
const getByGatewayRef = (db, ref) => db.collection("payments").findOne({ gateway_ref: String(ref) });

// Una orden "pending" vencida se muestra como "expired" (sigue pudiéndose confirmar: el dinero pudo llegar tarde).
const effectiveState = (p) => (p.state === "pending" && p.expires_at && new Date(p.expires_at) < new Date() ? "expired" : p.state);

async function listPayments(db, { state, client_id, q, limit = 200 } = {}) {
  let rows = await db.collection("payments").find({}).toArray();
  if (client_id) rows = rows.filter((p) => p.client_id === client_id);
  rows = rows.map((p) => ({ ...p, state_effective: effectiveState(p) }));
  if (state) rows = rows.filter((p) => p.state_effective === state || p.state === state);
  if (q) { const n = String(q).toLowerCase(); rows = rows.filter((p) => [p.id, p.reference, p.method_id, p.plan_id].some((x) => String(x || "").toLowerCase().includes(n))); }
  return rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, Math.min(Number(limit) || 200, 500));
}

const present = ({ _id, ...p }) => ({ ...p, state_effective: effectiveState(p) });

module.exports = { syncGateway, localPrice, gatewayUsdPrice, createOrder, reportPayment, confirmPayment, rejectPayment, fulfill, getPayment, getByGatewayRef, listPayments, present, effectiveState, usdPrice, pick, findClient, RENEW_MODES, OPEN };
