// Avisos de vencimiento: se calculan por suscripción, se encolan por canal (telegram / whatsapp / email) y los bots o el
// envío de correo los consumen. Una vez por ciclo de vencimiento y offset (clave única), aunque el proceso se repita o reinicie.
const crypto = require("crypto");
const { emit } = require("../lib/events");
const { DAY, graceMs } = require("../lib/lifecycle");
const { normalize } = require("../i18n");
const { render, renderOrder, renderText } = require("./templates");

const SECRET_KINDS = new Set(["portal_access", "portal_code"]);
const MAX_ATTEMPTS = 5, LEASE_MS = 5 * 60e3, STALE_SEND_MS = 36 * 3600e3, CHANNELS = ["telegram", "whatsapp", "email"];
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// Offset k (días respecto al vencimiento: 3 = faltan 3; -1 = venció hace 1) que toca avisar ahora, o null.
// Solo el más reciente cuyo momento ya llegó y que no es viejo (así, tras una caída no se mandan avisos atrasados en ráfaga).
function dueOffset(cfg, sub, now = Date.now()) {
  const exp = new Date(sub.expires_at).getTime();
  if (!exp) return null;
  const ok = sub.status === "active" || (sub.status === "suspended" && sub.suspended_reason === "expired");
  if (!ok) return null;
  let best = null;
  for (const k of cfg.notifyDays || []) {
    if (k > 0 && sub.status !== "active") continue;
    const T = exp - k * DAY;
    if (T > now || now - T > STALE_SEND_MS) continue;
    if (!best || T > best.T) best = { k, T };
  }
  return best ? best.k : null;
}

function message(cfg, sub, client, k, now = Date.now()) {
  const exp = new Date(sub.expires_at).getTime();
  const lang = normalize(client.lang) || normalize(sub.language) || cfg.defaultLocale;
  const grace = Math.round(graceMs(cfg) / DAY);
  const kind = k > 0 ? "pre" : (-k >= grace ? "final" : "post");
  const vars = { brand: lang === "ru" ? cfg.brandNameRu : cfg.brandName, label: sub.label || client.name || "VPN", date: day(exp), until: day(exp + graceMs(cfg)), n: Math.max(0, Math.ceil((exp - now) / DAY)) };
  return { lang, ...render(lang, kind, vars, cfg.renewUrl || cfg.supportUrl) };
}

const contacts = (c) => [["telegram", c.telegram_id], ["whatsapp", c.whatsapp], ["email", c.email]].filter(([, v]) => v);

async function enqueueDue(db, cfg, { now = Date.now() } = {}) {
  const maxK = Math.max(0, ...(cfg.notifyDays || [0])), span = (maxK + 2) * DAY, back = graceMs(cfg) + 3 * DAY;
  const subs = await db.collection("subscriptions").find({ expires_at: { $gte: new Date(now - back).toISOString(), $lte: new Date(now + span).toISOString() } }).toArray();
  const created = [];
  for (const sub of subs) {
    if (!sub.client_id || sub.provisional) continue; // acceso provisional: no se avisa de vencimiento
    const k = dueOffset(cfg, sub, now);
    if (k === null) continue;
    const client = await db.collection("clients").findOne({ id: sub.client_id });
    if (!client || client.state === "bloqueado") continue;
    const msg = message(cfg, sub, client, k, now);
    const base = `${sub.id}|${sub.expires_at}|${k}`;
    for (const [channel, to] of contacts(client)) {
      const key = `${base}|${channel}`;
      if (await db.collection("outbox").findOne({ key })) continue;
      const doc = { id: crypto.randomUUID(), key, kind: "expiry", k, channel, to: String(to), lang: msg.lang, subject: msg.subject, text: msg.text, sub_id: sub.id, client_id: client.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
      try { await db.collection("outbox").insertOne(doc); created.push(doc.id); emit("outbox", { channel }); } catch (e) { if (e && e.code !== 11000) throw e; } // 11000: otra instancia ya lo creó
    }
  }
  return created;
}

// Avisa al cliente, por el canal por el que compró (telegram/whatsapp), que su pago se entregó o se rechazó. Una vez por orden y evento.
async function enqueueOrderEvent(db, cfg, payment, event, { now = Date.now() } = {}) {
  if (!payment || !["telegram", "whatsapp"].includes(payment.source)) return null;
  const client = await db.collection("clients").findOne({ id: payment.client_id });
  const to = client && (payment.source === "telegram" ? client.telegram_id : client.whatsapp);
  if (!to) return null;
  const key = `pay|${payment.id}|${event}`;
  if (await db.collection("outbox").findOne({ key })) return null;
  const lang = normalize(payment.lang) || normalize(client.lang) || cfg.defaultLocale;
  const vars = { brand: lang === "ru" ? cfg.brandNameRu : cfg.brandName };
  let kind = "rejected";
  if (event === "provisional") {
    // Acceso provisional (comprobante en revisión): la hora exacta en la zona horaria del cliente.
    const sid = payment.renew_mode === "keep" ? payment.subscription_id : payment.delivered_subscription_id;
    const sub = sid && await db.collection("subscriptions").findOne({ id: sid });
    if (!sub) return null;
    kind = payment.renew_mode === "keep" ? "provisionalKeep" : "provisional";
    let date;
    const tz = client.timezone || "UTC";
    try { date = new Date(sub.expires_at).toLocaleString(lang === "es" ? "es-PE" : lang, { timeZone: tz, dateStyle: "medium", timeStyle: "short" }) + ` (${tz})`; } catch { date = new Date(sub.expires_at).toISOString().replace("T", " ").slice(0, 16) + " UTC"; }
    Object.assign(vars, { label: sub.label || client.name || "VPN", date, url: `${cfg.publicBaseUrl}/s/${sub.sub_token}` });
  } else if (event === "delivered") {
    const sub = payment.subscription_id && await db.collection("subscriptions").findOne({ id: payment.subscription_id });
    if (!sub) return null;
    kind = (payment.renew_mode || "new") === "keep" ? "renewed" : "delivered";
    Object.assign(vars, { label: sub.label || client.name || "VPN", date: day(new Date(sub.expires_at).getTime()), url: `${cfg.publicBaseUrl}/s/${sub.sub_token}`, replaced: payment.renew_mode === "replace" });
  } else vars.reason = payment.reject_reason || "";
  let text = renderOrder(lang, kind, vars, cfg.renewUrl || cfg.supportUrl);
  // Pagó tarde y había usado días sin pagar: se le explica qué periodo cubre su pago.
  if ((kind === "delivered" || kind === "renewed") && payment.period && payment.period.used_days > 0) text += renderText(lang, "usedNote", { from: day(new Date(payment.period.from).getTime()), date: day(new Date(payment.period.to).getTime()), n: payment.period.used_days });
  const doc = { id: crypto.randomUUID(), key, kind: "order_" + event, k: 0, channel: payment.source, to: String(to), lang, subject: "", text, sub_id: payment.subscription_id || null, client_id: client.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
  try { await db.collection("outbox").insertOne(doc); emit("outbox", { channel: doc.channel }); return doc.id; } catch (e) { if (e && e.code !== 11000) throw e; return null; }
}

// Un bot (o el envío de correo) reclama avisos de su canal. Reclamo atómico con arrendamiento: si no confirma, se reintenta.
// kinds: solo esos tipos (p. ej. el envío de WhatsApp al admin reclama solo sus avisos).
async function claim(db, { channel, limit = 20, kinds = null, now = Date.now() }) {
  if (!CHANNELS.includes(channel)) throw Object.assign(new Error(`channel debe ser: ${CHANNELS.join(" | ")}`), { code: "VALIDATION" });
  const lim = Math.max(1, Math.min(Number(limit) || 20, 100));
  const rows = [...await db.collection("outbox").find({ channel, state: "pending" }).sort({ createdAt: 1 }).limit(lim).toArray(),
    ...(await db.collection("outbox").find({ channel, state: "sending" }).limit(lim).toArray()).filter((d) => d.lease_until && d.lease_until < now)]
    .filter((d) => !kinds || kinds.includes(d.kind));
  const out = [];
  for (const d of rows) {
    if (out.length >= lim) break;
    if (d.attempts >= MAX_ATTEMPTS) { await db.collection("outbox").updateOne({ id: d.id, attempts: d.attempts }, { $set: { state: "failed", error: d.error || "demasiados intentos", updatedAt: new Date(now) } }); continue; }
    const r = await db.collection("outbox").updateOne({ id: d.id, state: d.state, attempts: d.attempts }, { $set: { state: "sending", attempts: d.attempts + 1, lease_until: now + LEASE_MS, updatedAt: new Date(now) } });
    if (r.matchedCount) out.push({ id: d.id, kind: d.kind, channel: d.channel, to: d.to, lang: d.lang, subject: d.subject, text: d.text, actions: d.actions || [], copy_from: d.copy_from || null, url: d.url || null, html: d.html || null, hint: !!d.hint, client_id: d.client_id || null, del: d.del || null, meta: d.meta || null, file: d.file || null, attach: d.attach || null });
  }
  return out;
}

// ok:true → enviado. ok:false → vuelve a la cola (o falla si es permanente: p. ej. el usuario bloqueó al bot).
// sent = { chat_id, message_id } del mensaje ya entregado en Telegram: en las conversaciones se guarda en el historial
// (tg_client / tg_admin) para que el admin pueda borrarlo también del chat.
async function ack(db, id, { ok, error = "", permanent = false, sent = null, now = Date.now() }) {
  const d = await db.collection("outbox").findOne({ id });
  if (!d) throw Object.assign(new Error("No existe ese aviso"), { code: "VALIDATION" });
  if (d.state === "sent") return d;
  if (ok && sent && d.msg_id && ["client", "admin"].includes(d.side) && Number.isInteger(Number(sent.message_id))) {
    await db.collection("messages").updateOne({ id: d.msg_id }, { $set: { [`tg_${d.side}`]: { chat_id: String(sent.chat_id || d.to), message_id: Number(sent.message_id) } } });
  }
  const set = ok ? { state: "sent", sent_at: new Date(now), error: "" } : { state: permanent || d.attempts >= MAX_ATTEMPTS ? "failed" : "pending", error: String(error).slice(0, 300) };
  // Claves y códigos no se quedan en la cola: se borran en cuanto se entregan (o fallan del todo).
  if (SECRET_KINDS.has(d.kind) && set.state !== "pending") Object.assign(set, { text: "", html: "" });
  await db.collection("outbox").updateOne({ id }, { $set: { ...set, lease_until: null, updatedAt: new Date(now) } });
  return db.collection("outbox").findOne({ id });
}

// Lo pendiente que ya no sirve (más de 36 h sin poder enviarse) se descarta para no avisar tarde con datos viejos.
async function expireStale(db, { now = Date.now() } = {}) {
  const rows = await db.collection("outbox").find({ state: "pending", createdAt: { $lt: new Date(now - STALE_SEND_MS) } }).toArray();
  for (const d of rows) await db.collection("outbox").updateOne({ id: d.id, state: "pending" }, { $set: { state: "expired", updatedAt: new Date(now) } });
  return rows.length;
}

const list = async (db, { state, channel, limit = 100 } = {}) => {
  const f = {}; if (state) f.state = state; if (channel) f.channel = channel;
  return (await db.collection("outbox").find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 500)).toArray()).map(({ _id, lease_until, ...x }) => x);
};
async function retry(db, id) {
  const d = await db.collection("outbox").findOne({ id });
  if (!d) throw Object.assign(new Error("No existe ese aviso"), { code: "VALIDATION" });
  if (!["failed", "expired"].includes(d.state)) throw Object.assign(new Error("Solo se reintentan avisos fallidos o descartados"), { code: "VALIDATION" });
  await db.collection("outbox").updateOne({ id }, { $set: { state: "pending", attempts: 0, error: "", createdAt: new Date(), updatedAt: new Date() } });
  return db.collection("outbox").findOne({ id });
}

module.exports = { enqueueOrderEvent, dueOffset, message, enqueueDue, claim, ack, expireStale, list, retry, CHANNELS, MAX_ATTEMPTS };
