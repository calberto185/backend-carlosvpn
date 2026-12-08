// Avisos de servicio (mantenimiento, incidencias, novedades): un mensaje a todos, a un grupo o a clientes concretos,
// por todos los medios a la vez para que nadie se lo pierda:
//   - push del navegador (mivpn instalada o abierta), Telegram / WhatsApp / correo (por la cola de avisos),
//   - banner dentro de Happ (encabezado «announce» de la suscripción, se ve al actualizarla) y banner en mivpn.
// No son promociones: se envían aunque el cliente se haya dado de baja de las promociones.
const crypto = require("crypto");
const { phase } = require("../lib/lifecycle");
const { normalize } = require("../i18n");
const { smtpReady } = require("../notify/email");
const { emit } = require("../lib/events");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const col = (db) => db.collection("notices");
const KINDS = ["maintenance", "incident", "info", "resolved"];
const ICON = { maintenance: "🛠", incident: "⚠️", info: "ℹ️", resolved: "✅" };
const MODES = ["active", "all", "servers", "plans", "countries", "clients"];
const CHANNELS = ["push", "telegram", "whatsapp", "email", "happ", "portal"];
const CHAT = ["telegram", "whatsapp", "email"];
const DAY = 864e5;
const digits = (v) => String(v || "").replace(/\D/g, "");
const RESOLVED = {
  es: ["Servicio restablecido", "El trabajo terminó y el servicio funciona con normalidad. Si algo no te conecta, actualiza la suscripción en tu app. ¡Gracias por tu paciencia!"],
  en: ["Service restored", "The work is finished and the service is working normally. If something does not connect, update the subscription in your app. Thanks for your patience!"],
  ru: ["Сервис восстановлен", "Работы завершены, сервис работает в обычном режиме. Если что-то не подключается, обновите подписку в приложении. Спасибо за терпение!"],
  zh: ["服务已恢复", "维护已完成，服务正常运行。如无法连接，请在应用中更新订阅。感谢您的耐心！"],
  ar: ["تمت استعادة الخدمة", "انتهى العمل والخدمة تعمل بشكل طبيعي. إذا لم يتصل شيء فحدّث الاشتراك في تطبيقك. شكرًا لصبرك!"],
  hi: ["सेवा बहाल", "काम पूरा हो गया है और सेवा सामान्य रूप से चल रही है। अगर कुछ कनेक्ट न हो, तो ऐप में सदस्यता अपडेट करें। धैर्य के लिए धन्यवाद!"],
  bn: ["সেবা পুনরুদ্ধার হয়েছে", "কাজ শেষ হয়েছে এবং সেবা স্বাভাবিকভাবে চলছে। কিছু সংযুক্ত না হলে অ্যাপে সাবস্ক্রিপশন আপডেট করুন। ধৈর্যের জন্য ধন্যবাদ!"],
};

// ---- Validación ----
const strMap = (m, max) => Object.fromEntries(Object.entries(m || {}).map(([k, v]) => [normalize(k) || k, String(v || "").trim().slice(0, max)]).filter(([k, v]) => v && /^[a-z]{2}$/.test(k)));
const date = (v, name) => { if (v == null || v === "") return null; const d = new Date(v); if (isNaN(d)) throw err(`${name}: fecha inválida`); return d; };
function clean(b, cur = {}) {
  const kind = b.kind !== undefined ? b.kind : cur.kind || "info";
  if (!KINDS.includes(kind)) throw err(`Tipo: ${KINDS.join(" | ")}`);
  const title = b.title !== undefined ? strMap(b.title, 120) : cur.title || {};
  const text = b.text !== undefined ? strMap(b.text, 1500) : cur.text || {};
  if (!Object.keys(text).length) throw err("Escribe el mensaje (al menos en un idioma)");
  const a = b.audience !== undefined ? b.audience || {} : cur.audience || { mode: "active" };
  const mode = MODES.includes(a.mode) ? a.mode : "active";
  const list = (v, max = 500) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, max) : []);
  const audience = { mode, panel_ids: list(a.panel_ids), plan_ids: list(a.plan_ids), countries: list(a.countries).map((c) => c.toUpperCase()), client_ids: list(a.client_ids, 5000), only_active: a.only_active !== false };
  if (mode === "servers" && !audience.panel_ids.length) throw err("Elige al menos un servidor");
  if (mode === "plans" && !audience.plan_ids.length) throw err("Elige al menos un plan");
  if (mode === "countries" && !audience.countries.length) throw err("Elige al menos un país");
  if (mode === "clients" && !audience.client_ids.length) throw err("Elige al menos un cliente");
  const channels = b.channels !== undefined ? [...new Set((b.channels || []).filter((c) => CHANNELS.includes(c)))] : cur.channels || ["push", "telegram", "whatsapp", "email", "happ", "portal"];
  if (!channels.length) throw err("Elige al menos un medio");
  const chat_mode = (b.chat_mode !== undefined ? b.chat_mode : cur.chat_mode) === "all" ? "all" : "preferred";
  const starts_at = b.starts_at !== undefined ? date(b.starts_at, "Inicio") : cur.starts_at || null;
  const ends_at = b.ends_at !== undefined ? date(b.ends_at, "Fin") : cur.ends_at || null;
  if (starts_at && ends_at && ends_at <= starts_at) throw err("El fin debe ser después del inicio");
  const send_at = b.send_at !== undefined ? date(b.send_at, "Envío programado") : cur.send_at || null;
  return { kind, title, text, audience, channels, chat_mode, starts_at, ends_at, send_at };
}

// ---- Destinatarios ----
async function audience(db, cfg, n, { now = Date.now() } = {}) {
  const a = n.audience || { mode: "active" };
  const clients = (await db.collection("clients").find({}).toArray()).filter((c) => c.state !== "bloqueado");
  const subs = (await db.collection("subscriptions").find({}).toArray()).filter((s) => s.status !== "revoked");
  const live = (s) => s.status !== "suspended" && ["active", "grace"].includes(phase(cfg, s, now));
  const by = new Map(); for (const s of subs) if (s.client_id) { const l = by.get(s.client_id) || []; l.push(s); by.set(s.client_id, l); }
  const mine = (c) => (by.get(c.id) || []).filter((s) => !a.only_active || live(s));
  return clients.filter((c) => {
    if (a.mode === "all") return true;
    if (a.mode === "active") return (by.get(c.id) || []).some(live);
    if (a.mode === "clients") return a.client_ids.includes(c.id);
    if (a.mode === "countries") return a.countries.includes(String(c.country || "").toUpperCase()) && (!a.only_active || (by.get(c.id) || []).some(live));
    if (a.mode === "plans") return mine(c).some((s) => a.plan_ids.includes(s.plan_id));
    if (a.mode === "servers") return mine(c).some((s) => (s.accounts || []).some((x) => a.panel_ids.includes(x.panel_id)));
    return false;
  });
}
function reach(cfg, c) {
  return {
    telegram: c.telegram_id ? String(c.telegram_id) : null,
    whatsapp: cfg.waBotEnabled && digits(c.whatsapp).length >= 7 ? digits(c.whatsapp) : null,
    email: smtpReady(cfg) && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(c.email || "")) ? String(c.email).toLowerCase() : null,
  };
}
// Por qué medios de chat le llega: «preferred» = su canal preferido (si se eligió y lo tiene) o el primero que tenga; «all» = todos.
function chatSends(cfg, n, c) {
  const r = reach(cfg, c), allowed = CHAT.filter((ch) => n.channels.includes(ch) && r[ch]);
  if (n.chat_mode === "all") return allowed.map((ch) => ({ channel: ch, to: r[ch] }));
  const pref = allowed.includes(c.preferred_channel) ? c.preferred_channel : allowed[0];
  return pref ? [{ channel: pref, to: r[pref] }] : [];
}

// ---- Texto para cada cliente ----
function pickLang(n, c) {
  const l = normalize(c && c.lang);
  return n.text[l] ? l : n.text.es ? "es" : n.text.en ? "en" : Object.keys(n.text)[0];
}
function fmtWhen(v, tz, lang) {
  try { return new Date(v).toLocaleString(lang === "es" ? "es-PE" : lang, { timeZone: tz || "UTC", dateStyle: "short", timeStyle: "short" }); } catch { return new Date(v).toISOString().slice(0, 16).replace("T", " "); }
}
function messageFor(cfg, n, c) {
  const lang = pickLang(n, c), tz = (c && c.timezone) || "UTC";
  const title = n.title[lang] || n.title.es || n.title.en || Object.values(n.title)[0] || "";
  const text = n.text[lang];
  const win = n.starts_at || n.ends_at ? `🕐 ${n.starts_at ? fmtWhen(n.starts_at, tz, lang) : "…"} → ${n.ends_at ? fmtWhen(n.ends_at, tz, lang) : "…"} (${tz})` : "";
  const brand = lang === "ru" ? cfg.brandNameRu || cfg.brandName : cfg.brandName;
  const head = `${ICON[n.kind] || ""} ${title || brand || ""}`.trim();
  return { lang, title: head, text, win, full: [`${head}`, text, win].filter(Boolean).join("\n\n"), short: [title, text].filter(Boolean).join(": ") };
}

// ---- CRUD ----
const view = (n) => ({ id: n.id, kind: n.kind, title: n.title, text: n.text, audience: n.audience, channels: n.channels, chat_mode: n.chat_mode, starts_at: n.starts_at, ends_at: n.ends_at,
  send_at: n.send_at, state: n.state, sent_at: n.sent_at || null, stats: n.stats || null, recipients: (n.recipients || []).length, follow_of: n.follow_of || null, resolved_by: n.resolved_by || null,
  createdBy: n.createdBy || "", createdAt: n.createdAt, updatedAt: n.updatedAt });
async function get(db, id) { const n = await col(db).findOne({ id }); if (!n) throw err("No existe ese aviso", "NOT_FOUND"); return n; }
async function list(db, { limit = 100 } = {}) { return (await col(db).find({}).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit).map(view); }
async function create(db, b, { by = "", now = Date.now() } = {}) {
  const doc = { id: crypto.randomUUID(), ...clean(b || {}), state: "draft", createdBy: by, createdAt: new Date(now), updatedAt: new Date(now) };
  await col(db).insertOne(doc);
  return doc;
}
async function update(db, id, b, { now = Date.now() } = {}) {
  const n = await get(db, id);
  if (!["draft", "scheduled"].includes(n.state)) throw err("Este aviso ya se envió");
  await col(db).updateOne({ id }, { $set: { ...clean(b || {}, n), updatedAt: new Date(now) } });
  return get(db, id);
}
async function remove(db, id) { const n = await get(db, id); if (n.state === "sent") throw err("Un aviso enviado no se borra (queda en el historial)"); await col(db).deleteOne({ id }); }

async function preview(db, cfg, id, { now = Date.now() } = {}) {
  const n = await get(db, id);
  const targets = await audience(db, cfg, n, { now });
  const by_channel = { telegram: 0, whatsapp: 0, email: 0, push: 0 };
  let unreachable = 0;
  const push = new Set((await db.collection("push_subs").find({}).toArray()).map((s) => s.client_id));
  for (const c of targets) {
    const s = chatSends(cfg, n, c);
    for (const x of s) by_channel[x.channel]++;
    const p = n.channels.includes("push") && push.has(c.id);
    if (p) by_channel.push++;
    if (!s.length && !p) unreachable++;
  }
  return { clients: targets.length, by_channel, unreachable };
}

// ---- Envío ----
async function send(db, cfg, id, { now = Date.now(), fetchImpl, wait = false } = {}) {
  const n = await get(db, id);
  if (!["draft", "scheduled"].includes(n.state)) throw err("Este aviso ya se envió");
  const r = await col(db).updateOne({ id, state: n.state }, { $set: { state: "sending", updatedAt: new Date(now) } });
  if (r && r.matchedCount === 0) throw err("Este aviso ya se está enviando");
  const targets = n.recipients_override ? (await db.collection("clients").find({}).toArray()).filter((c) => n.recipients_override.includes(c.id)) : await audience(db, cfg, n, { now });
  const stats = { clients: targets.length, queued: { telegram: 0, whatsapp: 0, email: 0 }, push: { sent: 0, failed: 0, clients: 0 } };
  const camp = require("../campaigns");
  for (const c of targets) {
    const m = messageFor(cfg, n, c);
    for (const s of chatSends(cfg, n, c)) {
      const doc = { id: crypto.randomUUID(), key: `notice|${n.id}|${c.id}|${s.channel}`, kind: "notice", k: 0, channel: s.channel, to: s.to, lang: m.lang, subject: m.title.slice(0, 120), text: m.full,
        html: s.channel === "email" ? camp.emailHtml(cfg, m.full, m.lang, null) : null, sub_id: null, client_id: c.id, notice_id: n.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
      try { await db.collection("outbox").insertOne(doc); stats.queued[s.channel]++; } catch (e) { if (e && e.code !== 11000) throw e; }
    }
  }
  await col(db).updateOne({ id }, { $set: { state: "sent", sent_at: new Date(now), recipients: targets.map((c) => c.id), stats, updatedAt: new Date(now) } });
  for (const ch of CHAT) if (stats.queued[ch]) emit("outbox", { channel: ch });
  invalidate();
  // Push: en segundo plano (pueden ser muchos); el resultado queda en stats.push.
  const pushAll = async () => {
    if (!n.channels.includes("push")) return;
    const push = require("../notify/push");
    const portal = String(cfg.portalUrl || "").replace(/\/+$/, "");
    for (const c of targets) {
      const m = messageFor(cfg, n, c);
      try {
        const out = await push.sendToClient(db, cfg, c.id, { title: m.title, body: [m.text, m.win].filter(Boolean).join("\n"), url: `${portal}/avisos`, tag: `n${n.id.slice(0, 8)}` }, { fetchImpl });
        stats.push.sent += out.sent; stats.push.failed += out.failed; if (out.sent) stats.push.clients++;
      } catch (e) { stats.push.failed++; console.error("[avisos] push:", e.message); }
    }
    await col(db).updateOne({ id }, { $set: { "stats.push": stats.push } });
  };
  if (wait) await pushAll(); else setImmediate(() => pushAll().catch((e) => console.error("[avisos] push:", e.message)));
  return get(db, id);
}
async function schedule(db, id, when, { now = Date.now() } = {}) {
  const n = await get(db, id);
  if (!["draft", "scheduled"].includes(n.state)) throw err("Este aviso ya se envió");
  const at = date(when, "Envío programado");
  if (!at || at.getTime() <= now) throw err("La fecha de envío debe ser futura");
  await col(db).updateOne({ id }, { $set: { state: "scheduled", send_at: at, updatedAt: new Date(now) } });
  return get(db, id);
}
async function cancel(db, id, { now = Date.now() } = {}) {
  const n = await get(db, id);
  if (n.state === "scheduled" || n.state === "draft") { await col(db).updateOne({ id }, { $set: { state: "cancelled", updatedAt: new Date(now) } }); return get(db, id); }
  // Enviado: lo que aún está en la cola ya no sale, y deja de mostrarse en Happ y en mivpn.
  for (const d of await db.collection("outbox").find({ notice_id: id, state: "pending" }).toArray()) await db.collection("outbox").updateOne({ id: d.id, state: "pending" }, { $set: { state: "expired", error: "aviso cancelado", updatedAt: new Date(now) } });
  await col(db).updateOne({ id }, { $set: { ends_at: new Date(now), cancelled_at: new Date(now), updatedAt: new Date(now) } });
  invalidate();
  return get(db, id);
}
// «Ya terminó»: cierra el aviso (deja de verse) y manda a los mismos clientes el aviso de servicio restablecido.
async function resolve(db, cfg, id, b = {}, { by = "", now = Date.now(), fetchImpl, wait = false } = {}) {
  const n = await get(db, id);
  if (n.state !== "sent") throw err("Solo se cierra un aviso ya enviado");
  if (n.resolved_by) throw err("Este aviso ya se cerró");
  const text = b.text && Object.keys(strMap(b.text, 1500)).length ? b.text : Object.fromEntries(Object.entries(RESOLVED).map(([l, v]) => [l, v[1]]));
  const title = b.title && Object.keys(strMap(b.title, 120)).length ? b.title : Object.fromEntries(Object.entries(RESOLVED).map(([l, v]) => [l, v[0]]));
  const chans = (b.channels || n.channels).filter((c) => c !== "happ" && c !== "portal");
  if (!chans.length) { await col(db).updateOne({ id }, { $set: { ends_at: new Date(now), updatedAt: new Date(now) } }); invalidate(); return get(db, id); } // solo era banner: basta con quitarlo
  const f = await create(db, { kind: "resolved", title, text, audience: n.audience, channels: chans, chat_mode: n.chat_mode }, { by, now });
  await col(db).updateOne({ id: f.id }, { $set: { follow_of: n.id, recipients_override: n.recipients || [] } });
  await col(db).updateOne({ id }, { $set: { ends_at: new Date(now), resolved_by: f.id, updatedAt: new Date(now) } });
  invalidate();
  return send(db, cfg, f.id, { now, fetchImpl, wait });
}
async function delivery(db, id) {
  const rows = await db.collection("outbox").find({ notice_id: id }).toArray();
  const out = {};
  for (const r of rows) { const o = (out[r.channel] = out[r.channel] || { pending: 0, sent: 0, failed: 0, expired: 0 }); const k = r.state === "sending" ? "pending" : r.state; o[k] = (o[k] || 0) + 1; }
  return out;
}

// ---- Visibles ahora (banner de mivpn y de Happ) ----
let cache = { at: 0, rows: [] };
function invalidate() { cache = { at: 0, rows: [] }; }
const visibleUntil = (n) => (n.ends_at ? new Date(n.ends_at).getTime() : new Date(n.sent_at).getTime() + DAY);
async function activeNow(db, now = Date.now()) {
  if (now - cache.at < 30e3) return cache.rows.filter((n) => visibleUntil(n) > now);
  const rows = (await col(db).find({ state: "sent" }).toArray()).filter((n) => n.kind !== "resolved" && visibleUntil(n) > now);
  cache = { at: now, rows };
  return rows;
}
// Para un cliente: lo que debe ver ahora (más reciente primero).
async function forClient(db, cfg, client, { channel = "portal", now = Date.now() } = {}) {
  const rows = (await activeNow(db, now)).filter((n) => n.channels.includes(channel) && (n.recipients || []).includes(client.id));
  return rows.sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at)).map((n) => ({ id: n.id, kind: n.kind, ...messageFor(cfg, n, client), starts_at: n.starts_at, ends_at: n.ends_at, sent_at: n.sent_at }));
}
// Historial del cliente (últimos 60 días), incluidos los cerrados.
async function historyFor(db, cfg, client, { now = Date.now() } = {}) {
  const rows = (await col(db).find({ state: "sent" }).toArray()).filter((n) => (n.recipients || []).includes(client.id) && now - new Date(n.sent_at).getTime() < 60 * DAY);
  return rows.sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at)).slice(0, 30).map((n) => ({ id: n.id, kind: n.kind, ...messageFor(cfg, n, client), sent_at: n.sent_at, active: n.kind !== "resolved" && visibleUntil(n) > now }));
}
// Para Happ: el texto (≤ 200) del aviso activo más reciente para el dueño de esta suscripción, o null.
async function announceFor(db, cfg, sub, { now = Date.now() } = {}) {
  if (!sub || !sub.client_id) return null;
  const rows = (await activeNow(db, now)).filter((n) => n.channels.includes("happ") && (n.recipients || []).includes(sub.client_id));
  if (!rows.length) return null;
  const n = rows.sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at))[0];
  const client = (await db.collection("clients").findOne({ id: sub.client_id })) || {};
  const m = messageFor(cfg, n, client);
  return `${m.title}: ${m.text}`.replace(/\s+/g, " ").slice(0, 200);
}

async function runDue(db, cfg, { now = Date.now() } = {}) {
  let k = 0;
  for (const n of await col(db).find({ state: "scheduled" }).toArray()) {
    if (n.send_at && new Date(n.send_at).getTime() <= now) { try { await send(db, cfg, n.id, { now }); k++; } catch (e) { console.error("[avisos]", n.id, e.message); } }
  }
  return k;
}
function startNoticeRunner(db, cfg) {
  const t = setInterval(() => runDue(db, cfg).catch((e) => console.error("[avisos]", e.message)), 60e3);
  t.unref && t.unref();
  return () => clearInterval(t);
}

module.exports = { KINDS, MODES, CHANNELS, list, get, create, update, remove, preview, send, schedule, cancel, resolve, delivery, forClient, historyFor, announceFor, audience, messageFor, runDue, startNoticeRunner, view, invalidate };
