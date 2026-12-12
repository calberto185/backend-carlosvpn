// Avisos al personal que atiende los pagos (por Telegram). Siempre en español.
//  - Cuando un cliente reporta un pago: mensaje con la captura (si la envió por Telegram) y botones Confirmar / Rechazar.
//  - Cada hora, si hay pagos sin atender hace más de 30 minutos: un resumen.
const crypto = require("crypto");
const { emit } = require("../lib/events");

const STALE_MIN = 30;
const MODES = { new: "nueva", keep: "mantener suscripción", replace: "nueva (revoca la anterior)" };
const money = (p) => `${Number(p.amount).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${p.currency}`;

async function whoIs(db, p) {
  const c = p.client_id ? await db.collection("clients").findOne({ id: p.client_id }) : null;
  if (!c) return "Cliente desconocido";
  const bits = [c.name, c.telegram_username ? `@${c.telegram_username}` : "", c.telegram_id ? `TG ${c.telegram_id}` : "", !c.telegram_id && c.whatsapp ? `WA ${c.whatsapp}` : "", c.country].filter(Boolean);
  return bits.join(" · ");
}

async function put(db, doc) {
  if (await db.collection("outbox").findOne({ key: doc.key })) return null;
  try { await db.collection("outbox").insertOne(doc); emit("outbox", { channel: doc.channel }); return doc.id; } catch (e) { if (e && e.code !== 11000) throw e; return null; }
}
// Quién atiende por los bots: los Telegram de ADMIN_TELEGRAM_ID y, con el bot de WhatsApp activo, los números de admin.
const waDigits = (v) => String(v || "").replace(/\D/g, "");
const staff = (cfg) => [...(cfg.adminTelegramIds || []).map((to) => ({ channel: "telegram", to: String(to), k: String(to) })),
  ...(cfg.waBotEnabled ? (cfg.adminWhatsapp || []).map((x) => ({ channel: "whatsapp", to: waDigits(x), k: `wa${waDigits(x)}` })) : [])];
// Admin que lleva una conversación: id de Telegram (solo números) o "wa:<número>" si la lleva desde WhatsApp.
const adminTarget = (admin) => { const a = String(admin || ""); return /^\d+$/.test(a) ? { channel: "telegram", to: a } : /^wa:\d{6,15}$/.test(a) ? { channel: "whatsapp", to: a.slice(3) } : null; };
// Por dónde se le escribe a un cliente desde los bots: por el último bot que usó (si sigue disponible); si no, Telegram y luego WhatsApp.
function clientTarget(cfg, c) {
  if (!c) return null;
  const wa = cfg.waBotEnabled && waDigits(c.whatsapp).length >= 7 ? { channel: "whatsapp", to: waDigits(c.whatsapp) } : null;
  if (c.last_bot === "whatsapp" && wa) return wa;
  if (c.telegram_id) return { channel: "telegram", to: String(c.telegram_id) };
  return wa;
}
// Todos los canales del cliente (Telegram y WhatsApp), para el chat de soporte.
function clientTargets(cfg, c) {
  if (!c) return [];
  return [c.telegram_id ? { channel: "telegram", to: String(c.telegram_id) } : null, cfg.waBotEnabled && waDigits(c.whatsapp).length >= 7 ? { channel: "whatsapp", to: waDigits(c.whatsapp) } : null].filter(Boolean);
}
const base = (key, to, text, extra, now) => ({ id: crypto.randomUUID(), key, kind: "admin", k: 0, channel: "telegram", to: String(to), lang: "es", subject: "", text, sub_id: null, client_id: null, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now), ...extra });

// Pago por atender: a quienes atienden por Telegram (con la captura o el comprobante y los botones Confirmar / Rechazar),
// y además por correo (ADMIN_EMAIL, con el comprobante adjunto) y WhatsApp (ADMIN_WHATSAPP). again = cambió el comprobante.
async function enqueuePaymentReported(db, cfg, p, { now = Date.now(), again = false } = {}) {
  const SRC = { web: "🌐 Web", telegram: "✈️ Telegram", whatsapp: "🟢 WhatsApp" };
  const lines = [
    again ? "🔁 Comprobante actualizado" : "🆕 Pago por atender",
    SRC[p.source] ? `${SRC[p.source]}` : "",
    `👤 ${await whoIs(db, p)}`,
    `📦 Plan: ${p.plan_id} · ${MODES[p.renew_mode || "new"] || p.renew_mode}`,
    `💰 ${money(p)}`,
    `💳 ${(p.method_snapshot && p.method_snapshot.names && (p.method_snapshot.names.es || Object.values(p.method_snapshot.names)[0])) || p.method_id}`,
    p.reference ? `🧾 Ref: ${p.reference}` : "",
    p.evidence_url ? `🔗 ${p.evidence_url}` : "",
    p.evidence_file ? `📎 Comprobante: ${p.evidence_file.mime === "application/pdf" ? "PDF" : "imagen"}` : "",
    ...((p.review && p.review.alerts) || []).map((a) => `⚠️ ${a.detail}${a.same_client === false ? " (otro cliente)" : ""}`),
    p.provisional && p.provisional.state === "active" ? `⏳ Acceso provisional: ${p.provisional.tier === "full" ? "plan completo (cliente confiable)" : `${p.provisional.hours} h · ${p.provisional.devices} disp.`}` : "",
    `🆔 ${p.id}`,
  ].filter(Boolean).join("\n");
  const tag = again ? `again${now}` : "reported";
  const out = [];
  for (const a of staff(cfg)) {
    const id = await put(db, base(`adm|${p.id}|${a.k}|${tag}`, a.to, lines.slice(0, 1000), { channel: a.channel,
      kind: "admin_payment", actions: [{ text: "✅ Confirmar", data: `ap:c:${p.id}` }, { text: "❌ Rechazar", data: `ap:r:${p.id}` }],
      copy_from: p.evidence_file || a.channel !== "telegram" ? null : p.evidence_msg || null, file: p.evidence_file ? p.id : null,
    }, now));
    if (id) out.push(id);
  }
  const link = `${cfg.panelUrl || ""}/payments`;
  const textOut = `${lines}\n\nRevisar y confirmar: ${link}`;
  const subject = `${again ? "Comprobante actualizado" : "Pago por atender"}: ${p.plan_id} · ${money(p)}`;
  if ((cfg.adminEmails || []).length && cfg.smtp && cfg.smtp.host && cfg.smtp.from) {
    for (const to of cfg.adminEmails) {
      const id = await put(db, base(`adm|${p.id}|${to}|${tag}`, to, textOut, { kind: "admin_payment", channel: "email", subject, attach: p.evidence_file ? p.id : null }, now));
      if (id) out.push(id);
    }
  }
  for (const to of cfg.waBotEnabled ? [] : cfg.adminWhatsapp || []) { // sin bot de WhatsApp: texto simple (CallMeBot)
    const id = await put(db, base(`adm|${p.id}|${to}|${tag}`, to, textOut.slice(0, 1500), { kind: "admin_payment", channel: "whatsapp" }, now));
    if (id) out.push(id);
  }
  return out;
}

// Un resumen por hora y por admin mientras haya pagos "verifying" con más de 30 minutos.
async function enqueueStaleSummary(db, cfg, { now = Date.now() } = {}) {
  const ids = staff(cfg);
  if (!ids.length) return [];
  const rows = (await db.collection("payments").find({ state: "verifying" }).toArray()).filter((p) => now - new Date(p.updatedAt).getTime() > STALE_MIN * 60e3);
  if (!rows.length) return [];
  rows.sort((a, b) => new Date(a.updatedAt) - new Date(b.updatedAt));
  const lines = [`⏰ Pagos sin atender: ${rows.length}`];
  for (const p of rows.slice(0, 10)) lines.push(`• ${await whoIs(db, p)} · ${money(p)} · hace ${Math.round((now - new Date(p.updatedAt).getTime()) / 60e3)} min`);
  if (rows.length > 10) lines.push(`… y ${rows.length - 10} más`);
  const hour = new Date(now).toISOString().slice(0, 13);
  const out = [];
  for (const a of ids) {
    const id = await put(db, base(`adm|stale|${hour}|${a.k}`, a.to, lines.join("\n").slice(0, 3900), { channel: a.channel, kind: "admin_stale", actions: [{ text: "📋 Ver pendientes", data: "ap:list" }], copy_from: null }, now));
    if (id) out.push(id);
  }
  return out;
}

// Mensaje de un cliente al administrador (con botón para responder desde Telegram).
// card = ficha del cliente (plan, estado, consumo…) para que soporte sepa con quién habla sin preguntar.
async function enqueueClientMessage(db, cfg, msg, client, { now = Date.now(), card = "" } = {}) {
  const who = [client.name, client.telegram_username ? `@${client.telegram_username}` : "", client.telegram_id ? `TG ${client.telegram_id}` : "", msg.channel === "whatsapp" && client.whatsapp ? `WA ${client.whatsapp}` : "", client.country].filter(Boolean).join(" · ");
  const out = [];
  for (const a of staff(cfg)) {
    const body = `✉️ Mensaje de ${who}\n\n${msg.text}${card ? `\n\n— — —\n${card}` : ""}`;
    const id = await put(db, base(`adm|msg|${msg.id}|${a.k}`, a.to, body.slice(0, 3900), { channel: a.channel, kind: "admin_message", actions: [{ text: "💬 Responder", data: `ap:cm:${client.id}` }, { text: "👤 Ficha", data: `ap:cv:${client.id}` }], copy_from: null }, now));
    if (id) out.push(id);
  }
  return out;
}

// Respuesta del administrador al cliente (por el canal donde escribió; hoy Telegram).
// copy_from = foto/archivo/audio que el admin envió (el bot lo copia tal cual); hint = primer mensaje de una conversación
// (el bot le explica al cliente que puede responder ahí mismo).
// A TODOS sus canales (Telegram y WhatsApp): el cliente lo ve donde esté. El archivo copiado solo existe en Telegram.
async function enqueueReply(db, cfg, msg, client, text, { now = Date.now(), copy_from = null, hint = false } = {}) {
  const ids = [];
  for (const t of clientTargets(cfg, client)) {
    if (!text && t.channel !== "telegram") continue;
    const doc = base(`msgr|${msg.id}|${t.channel}|${now}`, t.to, text ? `💬 ${text}`.slice(0, 3900) : "", { channel: t.channel, kind: "client_message", actions: [], copy_from: t.channel === "telegram" ? copy_from : null, hint, msg_id: msg.id, side: "client" }, now);
    doc.lang = client.lang || cfg.defaultLocale; doc.client_id = client.id;
    const id = await put(db, doc); if (id) ids.push(id);
  }
  return ids.length ? ids[0] : null;
}

// Alguien se registró en el bot con un correo que ya usa otro cliente (p. ej. uno creado a mano en el panel).
// No se unen solos (sería entregar las suscripciones de otro a quien escriba su correo): el admin decide.
async function enqueueDuplicateContact(db, cfg, { field, value, telegram_id, telegram_username, whatsapp, name, existing }, { now = Date.now() } = {}) {
  const ids = staff(cfg);
  const who = [name, telegram_username ? `@${telegram_username}` : "", telegram_id ? `TG ${telegram_id}` : "", whatsapp ? `WA ${whatsapp}` : ""].filter(Boolean).join(" · ");
  const ex = existing ? [existing.name, existing.telegram_username ? `@${existing.telegram_username}` : "", existing.telegram_id ? `TG ${existing.telegram_id}` : "sin Telegram"].filter(Boolean).join(" · ") : "otro cliente";
  const text = [`⚠️ Registro en el bot con un ${field} que ya tiene otro cliente`, `👤 Nuevo: ${who}`, `📧 ${value}`, `📁 Ya registrado: ${ex}`, "",
    telegram_id ? `Si es la misma persona: en el panel, Clientes → abre su ficha y pon el Telegram ID ${telegram_id}. Al bot se le pidió otro correo o seguir sin correo.`
      : `Si es la misma persona: en el panel, Clientes → abre su ficha y pon el WhatsApp ${whatsapp}. Al bot se le pidió otro correo o seguir sin correo.`].join("\n");
  const out = [];
  for (const a of ids) {
    const id = await put(db, base(`adm|dup|${field}|${value}|${telegram_id || whatsapp}|${a.k}`, a.to, text.slice(0, 3900), { channel: a.channel, kind: "admin_duplicate", actions: [], copy_from: null }, now));
    if (id) out.push(id);
  }
  return out;
}

// Mensaje del cliente dentro de una conversación abierta: solo al admin que la lleva, sin ficha (ya la tiene).
async function enqueueChatIn(db, cfg, msg, client, admin, { now = Date.now(), copy_from = null } = {}) {
  const name = client.name || (client.telegram_username ? `@${client.telegram_username}` : "Cliente");
  const t = adminTarget(admin);
  if (!t) return null;
  const doc = base(`adm|chat|${msg.id}`, t.to, `💬 ${name}: ${msg.text || ""}`.slice(0, 1000), { channel: t.channel, kind: "admin_chat", actions: [{ text: "🗑 Borrar mensaje", data: `ap:dm:${msg.id}` }], copy_from: t.channel === "telegram" ? copy_from : null, msg_id: msg.id, side: "admin" }, now);
  doc.client_id = client.id;
  return put(db, doc);
}
// Aviso al cliente de que soporte cerró la conversación (el texto lo pone el bot en su idioma).
async function enqueueChatClosed(db, cfg, client, { now = Date.now() } = {}) {
  const t = clientTarget(cfg, client);
  if (!t) return null;
  const doc = base(`chatx|${client.id}|${now}`, t.to, "", { channel: t.channel, kind: "client_chat_closed", actions: [], copy_from: null }, now);
  doc.lang = client.lang || cfg.defaultLocale; doc.client_id = client.id;
  return put(db, doc);
}

// El cliente cerró la comunicación: se avisa al admin que la llevaba (y el bot le saca del modo conversación).
async function enqueueAdminChatClosed(db, cfg, admin, client, { now = Date.now(), text = "" } = {}) {
  const t = adminTarget(admin);
  if (!t) return null; // la llevaba alguien desde la web: allí lo ve en la bandeja
  const doc = base(`adm|chatx|${client.id}|${now}`, t.to, text || `🔚 ${client.name || "El cliente"} cerró la comunicación con soporte. La conversación quedó guardada en el historial.`, { channel: t.channel, kind: "admin_chat_closed", actions: [{ text: "📜 Ver historial", data: `ap:hl:${client.id}` }], copy_from: null }, now);
  doc.client_id = client.id;
  return put(db, doc);
}

// Avisos de seguridad del área de clientes al Telegram del cliente (el bot los escribe en su idioma):
// portal_login (entró desde un dispositivo nuevo), portal_locked (bloqueado por intentos), portal_password (contraseña creada/cambiada).
async function enqueuePortalNotice(db, cfg, client, kind, meta = {}, { now = Date.now() } = {}) {
  const t = clientTarget(cfg, client);
  if (!t) return null;
  const doc = base(`${kind}|${client.id}|${now}`, t.to, "", { channel: t.channel, kind, actions: [], copy_from: null, meta: { device: String(meta.device || "").slice(0, 60) } }, now);
  doc.lang = client.lang || cfg.defaultLocale; doc.client_id = client.id;
  return put(db, doc);
}

// Cliente nuevo que se registró solo desde la web (correo confirmado).
async function enqueueWebSignup(db, cfg, client, { now = Date.now() } = {}) {
  const ids = staff(cfg);
  const text = ["🆕 Nuevo cliente registrado en la web", `👤 ${client.name}`, `✉️ ${client.email}`, `🌍 ${client.country || "—"} · ${client.lang || "—"}`].join("\n");
  const out = [];
  for (const a of ids) { const id = await put(db, base(`websignup|${client.id}|${a.k}`, a.to, text, { channel: a.channel, client_id: client.id, actions: [{ text: "💬 Escribirle", data: `ap:cm:${client.id}` }] }, now)); if (id) out.push(id); }
  return out;
}

// El cliente pulsó «Contactar a soporte»: la ficha llega ANTES de que escriba. Una por cliente cada 10 minutos.
const SUPPORT_WINDOW_MS = 10 * 60e3;
async function enqueueSupportCard(db, cfg, { who, client_id = null, text }, { now = Date.now() } = {}) {
  const ids = staff(cfg);
  const slot = Math.floor(now / SUPPORT_WINDOW_MS);
  const out = [];
  for (const a of ids) {
    const actions = client_id ? [{ text: "💬 Escribirle", data: `ap:cm:${client_id}` }, { text: "👤 Ficha", data: `ap:cv:${client_id}` }] : [];
    const id = await put(db, base(`adm|sup|${who}|${slot}|${a.k}`, a.to, text.slice(0, 3900), { channel: a.channel, kind: "admin_support", actions, copy_from: null, client_id }, now));
    if (id) out.push(id);
  }
  return out;
}

// Alerta del sistema (vigilancia y agenda): a todos los admins por Telegram/WhatsApp y a sus correos.
async function enqueueAlert(db, cfg, { key, text, subject, actions = [] }, { now = Date.now() } = {}) {
  const out = [];
  for (const a of staff(cfg)) { const id = await put(db, base(`${key}|${a.k}`, a.to, text.slice(0, 3900), { channel: a.channel, kind: "admin_alert", actions, copy_from: null }, now)); if (id) out.push(id); }
  if ((cfg.adminEmails || []).length && cfg.smtp && cfg.smtp.host && cfg.smtp.from) {
    for (const to of cfg.adminEmails) { const id = await put(db, base(`${key}|${to}`, to, text, { channel: "email", kind: "admin_alert", subject: subject || "Aviso del sistema" }, now)); if (id) out.push(id); }
  }
  return out;
}

module.exports = { clientTargets, enqueueAlert, staff, clientTarget, adminTarget, enqueueClientMessage, enqueueReply, enqueuePaymentReported, enqueueStaleSummary, enqueueDuplicateContact, enqueueSupportCard, enqueueChatIn, enqueueChatClosed, enqueueAdminChatClosed, enqueuePortalNotice, enqueueWebSignup, SUPPORT_WINDOW_MS, STALE_MIN };
