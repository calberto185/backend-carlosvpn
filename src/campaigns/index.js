// Campañas: un mensaje (por idioma) a un grupo de clientes por Telegram, WhatsApp y/o correo.
//  - Grupo: estado del servicio (con VPN activa, vencidos hace ≤ N días, nunca compraron, suspendidos), países, idiomas, origen.
//  - Canales: en orden de preferencia; «first» = solo por el primero que tenga el cliente, «all» = por todos.
//  - Nunca a quien se dio de baja de promociones (marketing_opt_out) ni a clientes bloqueados.
//  - Cada mensaje lleva cómo darse de baja (botón en los bots; enlace en el correo).
// Los envíos van por la cola de avisos (outbox), así los bots y el correo los entregan a su ritmo y con reintentos.
const crypto = require("crypto");
const rich = require("../messaging/rich");
const { phase } = require("../lib/lifecycle");
const { LOCALES } = require("../i18n");
const { smtpReady } = require("../notify/email");
const adminNotify = require("../notify/admin");
const { emit } = require("../lib/events");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const CHANNELS = ["telegram", "whatsapp", "email"];
const STATUSES = ["all", "active", "expired", "never", "suspended"];
const SOURCES = ["telegram", "whatsapp", "web", "referido", "directo", "otro"];
const col = (db) => db.collection("campaigns");
const digits = (v) => String(v || "").replace(/\D/g, "");

// ---- Baja de promociones ----
const unsubToken = (cfg, clientId) => crypto.createHmac("sha256", `${cfg.encryptionKey}|unsub`).update(String(clientId)).digest("base64url").slice(0, 32);
const unsubUrl = (cfg, clientId) => `${String(cfg.portalUrl || cfg.publicBaseUrl || "").replace(/\/+$/, "")}/api/portal/unsubscribe?c=${encodeURIComponent(clientId)}&t=${unsubToken(cfg, clientId)}`;
function checkUnsub(cfg, clientId, token) {
  const want = unsubToken(cfg, clientId), got = String(token || "");
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
async function optOut(db, clientId, out = true, via = "") {
  await db.collection("clients").updateOne({ id: clientId }, { $set: { marketing_opt_out: !!out, marketing_opt_out_at: out ? new Date() : null, marketing_opt_out_via: out ? via : "" } });
}

// ---- Validación ----
function clean(b, cur = {}) {
  const out = {};
  if (b.name !== undefined || !cur.name) { const v = String(b.name || "").trim(); if (!v || v.length > 80) throw err("Nombre de la campaña obligatorio (máx. 80)"); out.name = v; }
  if (b.segment !== undefined) {
    const s = b.segment || {};
    const status = STATUSES.includes(s.status) ? s.status : "all";
    const within = s.expired_within_days === "" || s.expired_within_days == null ? null : Number(s.expired_within_days);
    if (within !== null && (!Number.isInteger(within) || within < 1 || within > 3650)) throw err("Vencidos hace como máximo: de 1 a 3650 días");
    const list = (v) => (Array.isArray(v) ? v : String(v || "").split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
    const countries = list(s.countries).map((x) => x.toUpperCase()); if (countries.some((c) => !/^[A-Z]{2}$/.test(c))) throw err("Países: códigos de 2 letras (PE, RU…)");
    const langs = list(s.langs); if (langs.some((l) => !LOCALES.includes(l))) throw err("Idioma desconocido");
    const sources = list(s.sources); if (sources.some((x) => !SOURCES.includes(x))) throw err("Origen desconocido");
    out.segment = { status, expired_within_days: status === "expired" ? within : null, countries: [...new Set(countries)], langs: [...new Set(langs)], sources: [...new Set(sources)], registered_only: s.registered_only !== false };
  }
  if (b.channels !== undefined) {
    const ch = [...new Set((Array.isArray(b.channels) ? b.channels : []).filter((c) => CHANNELS.includes(c)))];
    if (!ch.length) throw err("Elige al menos un canal");
    out.channels = ch;
  }
  if (b.mode !== undefined) out.mode = b.mode === "all" ? "all" : "first";
  if (b.messages !== undefined) {
    const m = {};
    for (const [l, v] of Object.entries(b.messages || {})) {
      if (!LOCALES.includes(l)) throw err(`Idioma desconocido: ${l}`);
      // Texto plano o con formato (editor del panel: se sanea; el límite cuenta el texto, no las etiquetas).
      const raw = String((v && v.text) || "");
      const text = rich.isRich(raw) ? (rich.toPlain(raw).trim() ? rich.toRich(raw) : "") : raw.replace(/\r\n?/g, "\n").trim(), subject = String((v && v.subject) || "").trim();
      if (rich.toPlain(text).length > 3000 || text.length > 20000) throw err(`Mensaje demasiado largo (${l}): máx. 3000 caracteres`);
      if (subject.length > 150 || /[\r\n]/.test(subject)) throw err(`Asunto inválido (${l})`);
      if (text) m[l] = { text, subject };
    }
    out.messages = m;
  }
  if (b.default_lang !== undefined) { if (!LOCALES.includes(b.default_lang)) throw err("Idioma por defecto inválido"); out.default_lang = b.default_lang; }
  if (b.scheduled_at !== undefined) {
    if (!b.scheduled_at) out.scheduled_at = null;
    else { const d = new Date(b.scheduled_at); if (Number.isNaN(d.getTime())) throw err("Fecha de envío inválida"); out.scheduled_at = d; }
  }
  return out;
}

// ---- Grupo de clientes ----
function standing(cfg, subs, now) {
  const live = subs.filter((s) => s.status !== "revoked");
  if (!live.length) return { status: "never", lastExpiry: null };
  const ph = live.map((s) => (s.status === "suspended" ? "suspended" : phase(cfg, s, now)));
  if (ph.some((p) => p === "active" || p === "grace")) return { status: "active", lastExpiry: null };
  const last = Math.max(...live.map((s) => new Date(s.expires_at).getTime() || 0));
  return { status: ph.every((p) => p === "suspended") ? "suspended" : "expired", lastExpiry: last };
}
function reach(cfg, c) {
  return {
    telegram: c.telegram_id ? String(c.telegram_id) : null,
    whatsapp: cfg.waBotEnabled && digits(c.whatsapp).length >= 7 ? digits(c.whatsapp) : null,
    email: smtpReady(cfg) && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(c.email || "")) ? String(c.email).toLowerCase() : null,
  };
}
async function audience(db, cfg, camp, { now = Date.now() } = {}) {
  const seg = camp.segment || { status: "all", countries: [], langs: [], sources: [], registered_only: true };
  const clients = (await db.collection("clients").find({}).toArray()).filter((c) => !c.erased);
  const subs = await db.collection("subscriptions").find({}).toArray();
  const byClient = new Map(); for (const s of subs) if (s.client_id) { const l = byClient.get(s.client_id) || []; l.push(s); byClient.set(s.client_id, l); }
  const { isCourtesy } = require("../admin/courtesy");
  const courtesyClients = new Set(subs.filter((s) => s.status !== "revoked" && isCourtesy(s)).map((s) => s.client_id));
  const stats = { matched: 0, optout: 0, unreachable: 0, courtesy: 0, by_channel: { telegram: 0, whatsapp: 0, email: 0 } }, targets = [];
  for (const c of clients) {
    if (c.state === "bloqueado") continue;
    if (courtesyClients.has(c.id)) { stats.courtesy++; continue; } // tú y tus amigos con cortesía: sin promociones
    if (seg.registered_only && !c.registered_at) continue;
    if (seg.countries.length && !seg.countries.includes(String(c.country || "").toUpperCase())) continue;
    if (seg.langs.length && !seg.langs.includes(c.lang || camp.default_lang || "es")) continue;
    if (seg.sources.length && !seg.sources.includes(c.source || "")) continue;
    if (seg.status !== "all") {
      const st = standing(cfg, byClient.get(c.id) || [], now);
      if (st.status !== seg.status) continue;
      if (seg.status === "expired" && seg.expired_within_days && (!st.lastExpiry || now - st.lastExpiry > seg.expired_within_days * 86400e3)) continue;
    }
    stats.matched++;
    if (c.marketing_opt_out) { stats.optout++; continue; }
    const r = reach(cfg, c);
    const chosen = (camp.channels || []).filter((ch) => r[ch]);
    const use = camp.mode === "all" ? chosen : chosen.slice(0, 1);
    if (!use.length) { stats.unreachable++; continue; }
    for (const ch of use) stats.by_channel[ch]++;
    targets.push({ client: c, sends: use.map((ch) => ({ channel: ch, to: r[ch] })) });
  }
  return { stats, targets };
}

// Mensaje para un cliente: su idioma si hay texto en él; si no, el idioma por defecto de la campaña.
function messageFor(camp, c, cfg = {}) {
  const m = camp.messages || {};
  const lang = m[c.lang] ? c.lang : m[camp.default_lang] ? camp.default_lang : Object.keys(m)[0];
  const msg = m[lang] || { text: "", subject: "" };
  const first = String(c.name || "").trim().split(/\s+/)[0] || "";
  // {name}: su nombre. {link}: comprar / renovar en mivpn (o la tienda).
  const link = `${String(cfg.portalUrl || cfg.shopUrl || cfg.publicBaseUrl || "").replace(/\/+$/, "")}${cfg.portalUrl ? "/comprar" : ""}`;
  const fill = (s) => s.replace(/\{name\}/g, rich.isRich(s) ? rich.esc(first) : first).replace(/\{link\}/g, link).replace(/\s+([,.!?])/g, "$1");
  return { lang, text: fill(msg.text), subject: fill(msg.subject || "") || rich.toPlain(fill(msg.text)).split("\n")[0].slice(0, 80) };
}
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const linkify = (s) => esc(s).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#2563eb">$1</a>');
const UNSUB = { es: "Darse de baja de las promociones", en: "Unsubscribe from promotions", ru: "Отписаться от акций", zh: "退订促销信息", ar: "إلغاء الاشتراك في العروض", hi: "प्रमोशन से सदस्यता हटाएँ", bn: "প্রচার থেকে সদস্যতা বাতিল" };
function emailHtml(cfg, text, lang, unsub) {
  const body = text.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;line-height:1.55">${linkify(p).replace(/\n/g, "<br>")}</p>`).join("");
  return `<!doctype html><html lang="${lang}"><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;padding:24px"><div style="background:#fff;border-radius:12px;padding:24px">
<div style="font-weight:800;font-size:18px;margin-bottom:16px">${esc(cfg.brandName || "Carlos VPN")}</div>${body}</div>
${unsub ? `<p style="font-size:12px;color:#6b7280;text-align:center;margin-top:16px"><a href="${esc(unsub)}" style="color:#6b7280">${UNSUB[lang] || UNSUB.en}</a></p>` : ""}</div></body></html>`;
}

// ---- CRUD ----
const view = async (db, c) => ({ id: c.id, name: c.name, state: c.state, segment: c.segment, channels: c.channels, mode: c.mode, messages: c.messages, default_lang: c.default_lang,
  scheduled_at: c.scheduled_at || null, sent_at: c.sent_at || null, createdAt: c.createdAt, updatedAt: c.updatedAt, targets: c.targets || 0, delivery: c.state === "draft" || c.state === "scheduled" ? null : await delivery(db, c.id) });
async function delivery(db, id) {
  const out = { pending: 0, sent: 0, failed: 0, expired: 0 };
  for (const d of await db.collection("outbox").find({ campaign_id: id }).toArray()) { const k = d.state === "sending" ? "pending" : d.state; out[k] = (out[k] || 0) + 1; }
  return out;
}
async function list(db) { return Promise.all((await col(db).find({}).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map((c) => view(db, c))); }
async function get(db, id) { const c = await col(db).findOne({ id }); if (!c) throw err("No existe esa campaña", "NOT_FOUND"); return c; }
async function create(db, b, { by = null, now = Date.now() } = {}) {
  const v = clean({ segment: {}, channels: ["telegram", "whatsapp", "email"], mode: "first", messages: {}, default_lang: "es", ...b });
  const doc = { id: crypto.randomUUID(), state: "draft", scheduled_at: null, ...v, by, createdAt: new Date(now), updatedAt: new Date(now) };
  await col(db).insertOne(doc);
  return view(db, doc);
}
async function update(db, id, b, { now = Date.now() } = {}) {
  const cur = await get(db, id);
  if (!["draft", "scheduled"].includes(cur.state)) throw err("Esta campaña ya se envió: duplícala para enviar otra");
  const v = clean(b || {}, cur);
  if (v.scheduled_at !== undefined) v.state = v.scheduled_at ? "scheduled" : "draft";
  if (v.state === "scheduled") { const next = { ...cur, ...v }; ready(next); if (v.scheduled_at.getTime() < now - 60e3) throw err("La fecha de envío ya pasó"); }
  await col(db).updateOne({ id }, { $set: { ...v, updatedAt: new Date(now) } });
  return view(db, await get(db, id));
}
async function remove(db, id) {
  const c = await get(db, id);
  if (!["draft", "scheduled", "cancelled"].includes(c.state)) throw err("Solo se borran campañas sin enviar o canceladas");
  await col(db).deleteOne({ id });
}
async function duplicate(db, id, { by = null } = {}) {
  const c = await get(db, id);
  return create(db, { name: `${c.name} (copia)`.slice(0, 80), segment: c.segment, channels: c.channels, mode: c.mode, messages: c.messages, default_lang: c.default_lang }, { by });
}
function ready(c) {
  if (!Object.keys(c.messages || {}).length) throw err("Escribe el mensaje al menos en un idioma");
  if (!(c.messages || {})[c.default_lang]) throw err("Falta el mensaje en el idioma por defecto");
}

async function preview(db, cfg, id, opts = {}) {
  const c = await get(db, id);
  const { stats, targets } = await audience(db, cfg, c, opts);
  return { ...stats, reachable: targets.length, sample: targets.slice(0, 8).map((t) => ({ name: t.client.name, country: t.client.country || "", lang: t.client.lang || "", channels: t.sends.map((s) => s.channel) })),
    limits: { email_daily_hint: 300, whatsapp_qr: cfg.waBotEnabled } };
}

// Prueba: a los admins (sus Telegram/WhatsApp y correos), con su idioma por defecto. No lleva botón de baja.
async function test(db, cfg, id, { now = Date.now() } = {}) {
  const c = await get(db, id); ready(c);
  const m = messageFor(c, { lang: c.default_lang, name: "Carlos" }, cfg);
  const items = [];
  const base = (channel, to, extra) => ({ id: crypto.randomUUID(), key: `promotest|${c.id}|${channel}|${to}|${now}`, kind: "promo", k: 0, channel, to: String(to), lang: m.lang, subject: `[PRUEBA] ${m.subject}`, text: rich.prepend(`🧪 PRUEBA · ${c.name}`, m.text), sub_id: null, client_id: null, campaign_id: null, meta: { test: true }, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now), ...extra });
  for (const a of adminNotify.staff(cfg)) if (c.channels.includes(a.channel)) items.push(base(a.channel, a.to));
  if (c.channels.includes("email") && smtpReady(cfg)) for (const to of cfg.adminEmails || []) items.push(base("email", to, {})); // la plantilla de marca la pone el envío de correo
  for (const d of items) await db.collection("outbox").insertOne(d);
  for (const ch of new Set(items.map((d) => d.channel))) emit("outbox", { channel: ch });
  return { queued: items.length, channels: [...new Set(items.map((d) => d.channel))] };
}

// Envía: crea un aviso por cliente y canal en la cola. Una campaña se envía una sola vez.
async function launch(db, cfg, id, { now = Date.now() } = {}) {
  const c = await get(db, id); ready(c);
  if (!["draft", "scheduled"].includes(c.state)) throw err("Esta campaña ya se envió");
  const r = await col(db).updateOne({ id, state: c.state }, { $set: { state: "sending", sent_at: new Date(now), updatedAt: new Date(now) } });
  if (!r.matchedCount && r.matchedCount !== undefined) throw err("Esta campaña ya se está enviando");
  const { targets } = await audience(db, cfg, c, { now });
  let n = 0;
  for (const t of targets) {
    const m = messageFor(c, t.client, cfg), unsub = unsubUrl(cfg, t.client.id);
    for (const s of t.sends) {
      const doc = { id: crypto.randomUUID(), key: `promo|${c.id}|${t.client.id}|${s.channel}`, kind: "promo", k: 0, channel: s.channel, to: s.to, lang: m.lang,
        subject: m.subject, text: m.text, html: null /* correo: plantilla de marca al enviar (con «darse de baja»: meta.unsub) */, sub_id: null, client_id: t.client.id, campaign_id: c.id,
        meta: { unsub }, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
      try { await db.collection("outbox").insertOne(doc); n++; } catch (e) { if (e && e.code !== 11000) throw e; }
    }
  }
  await col(db).updateOne({ id }, { $set: { state: "sent", targets: n, updatedAt: new Date() } });
  for (const ch of c.channels) emit("outbox", { channel: ch });
  return view(db, await get(db, id));
}
// Cancelar: lo que aún no salió de la cola ya no sale.
async function cancel(db, id, { now = Date.now() } = {}) {
  const c = await get(db, id);
  if (c.state === "scheduled" || c.state === "draft") { await col(db).updateOne({ id }, { $set: { state: "cancelled", scheduled_at: null, updatedAt: new Date(now) } }); return view(db, await get(db, id)); }
  let n = 0;
  for (const d of await db.collection("outbox").find({ campaign_id: id, state: "pending" }).toArray()) { await db.collection("outbox").updateOne({ id: d.id, state: "pending" }, { $set: { state: "expired", error: "campaña cancelada", updatedAt: new Date(now) } }); n++; }
  await col(db).updateOne({ id }, { $set: { state: "cancelled", cancelled_pending: n, updatedAt: new Date(now) } });
  return view(db, await get(db, id));
}

// Programadas: cada minuto se envían las que ya tocan.
async function runDue(db, cfg, { now = Date.now() } = {}) {
  let n = 0;
  for (const c of await col(db).find({ state: "scheduled" }).toArray()) {
    if (c.scheduled_at && new Date(c.scheduled_at).getTime() <= now) { try { await launch(db, cfg, c.id, { now }); n++; } catch (e) { console.error("[campañas]", c.id, e.message); await col(db).updateOne({ id: c.id }, { $set: { state: "draft", error: e.message } }); } }
  }
  return n;
}
function startCampaignRunner(db, cfg) {
  const t = setInterval(() => runDue(db, cfg).catch((e) => console.error("[campañas]", e.message)), 60e3);
  t.unref && t.unref();
  return () => clearInterval(t);
}

module.exports = { list, get, create, update, remove, duplicate, preview, test, launch, cancel, runDue, startCampaignRunner, optOut, unsubUrl, checkUnsub, audience, messageFor, emailHtml, CHANNELS, STATUSES, SOURCES };
