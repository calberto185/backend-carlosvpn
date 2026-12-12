// Atención al cliente desde la web: bandeja de mensajes, chat con el cliente (le llega por Telegram) y ficha 360°.
// Es la misma conversación que el admin lleva desde el bot: se puede seguir desde cualquiera de los dos lados.
const crypto = require("crypto");
const express = require("express");
const clients = require("../admin/clients");
const chats = require("../admin/chats");
const status = require("../admin/clientStatus");
const payments = require("../payments/service");
const adminNotify = require("../notify/admin");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { emit } = require("../lib/events");
const msgStatus = require("../admin/msgStatus");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const MAX_TEXT = 1000;

// Quién atiende: "web:<id>" (panel) o el Telegram ID del admin (bot). Nombre legible para mostrar.
const webActor = (req) => `web:${req.user.id}`;
const webName = (req) => req.user.name || req.user.email || "Panel";
async function actorLabel(db, actor, names) {
  const a = String(actor || "");
  if (!a) return "";
  if (names.has(a)) return names.get(a);
  let label = a;
  if (a.startsWith("web:")) { const u = await db.collection("users").findOne({ id: a.slice(4) }); label = u ? `${u.name || u.email} (web)` : "Panel (web)"; }
  else if (/^\d+$/.test(a) || a.startsWith("telegram:")) label = `Telegram ${a.replace("telegram:", "")}`;
  names.set(a, label);
  return label;
}
const pubMsg = async (db, m, names) => ({
  id: m.id, conversation_id: m.conversation_id || null, direction: m.direction, text: m.text || "", media: !!m.media,
  by: m.by || null, by_name: m.direction === "out" ? (m.by_name || await actorLabel(db, m.by, names)) : null,
  read: !!m.read, at: m.createdAt, in_telegram: !!(m.tg_client || m.tg_admin),
  status: msgStatus.state(m), delivered_at: m.delivered_at || null, read_at: m.read_at || null, channel: m.channel || null,
});
// Las copias en Telegram se borran desde el bot (es quien tiene el token): se le encarga por la cola.
async function queueTelegramDeletes(db, refs) {
  const now = new Date();
  for (const r of refs || []) {
    await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `tgdel|${r.chat_id}|${r.message_id}`, kind: "tg_delete", k: 0, channel: "telegram", to: String(r.chat_id), del: Number(r.message_id),
      lang: "es", subject: "", text: "", state: "pending", attempts: 0, error: "", createdAt: now, updatedAt: now }).catch(() => {}); // ya encargado
  }
  if ((refs || []).length) emit("outbox", { channel: "telegram" });
}

function messagesRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const client = async (req, res) => { const c = await clients.getClient(db, req.params.id); if (!c) { res.status(404).json({ error: "not_found" }); return null; } return c; };

  // Bandeja: un renglón por cliente con mensajes, el último mensaje, no leídos y si hay conversación abierta (y quién la lleva).
  r.get("/api/inbox", requirePerm("messages", "view"), wrap(async (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase();
    const msgs = await db.collection("messages").find({}).sort({ createdAt: -1 }).limit(3000).toArray();
    const by = new Map();
    for (const m of msgs) {
      const x = by.get(m.client_id) || { last: m, unread: 0 };
      if (m.direction === "in" && !m.read) x.unread++;
      by.set(m.client_id, x);
    }
    const names = new Map(); const items = [];
    for (const [clientId, x] of by) {
      const c = await db.collection("clients").findOne({ id: clientId });
      if (!c) continue;
      if (q && ![c.name, c.telegram_username, c.email, c.whatsapp, String(c.telegram_id || "")].some((v) => String(v || "").toLowerCase().includes(q))) continue;
      const conv = await chats.active(db, clientId);
      items.push({ client: { id: c.id, name: c.name, telegram_username: c.telegram_username || "", telegram_id: c.telegram_id || null, country: c.country || "" },
        last: await pubMsg(db, x.last, names), unread: x.unread,
        open: !!conv, owner: conv ? { actor: conv.admin, name: await actorLabel(db, conv.admin, names), mine: conv.admin === webActor(req) } : null });
    }
    items.sort((a, b) => (b.open - a.open) || (b.unread - a.unread) || (new Date(b.last.at) - new Date(a.last.at)));
    res.json({ items: items.slice(0, 200), unread: items.reduce((n, i) => n + i.unread, 0) });
  }));
  r.get("/api/inbox/unread", requirePerm("messages", "view"), wrap(async (_req, res) => {
    res.json({ unread: (await db.collection("messages").find({ direction: "in", read: false }).toArray()).length });
  }));

  // Chat con un cliente: sus últimos mensajes (de todas las conversaciones), sus conversaciones y la abierta. Al verlo se marca leído.
  r.get("/api/clients/:id/chat", requirePerm("messages", "view"), wrap(async (req, res) => {
    const c = await client(req, res); if (!c) return;
    const names = new Map();
    const all = await db.collection("messages").find({ client_id: c.id }).sort({ createdAt: -1 }).limit(300).toArray();
    // ?peek=1: solo mirar (la pestaña del panel está en segundo plano): no se marca leído.
    if (req.query.peek !== "1") await msgStatus.adminRead(db, c.id);
    const conv = await chats.active(db, c.id);
    const list = await chats.list(db, c.id);
    const counts = new Map(); for (const m of all) if (m.conversation_id) counts.set(m.conversation_id, (counts.get(m.conversation_id) || 0) + 1);
    res.json({
      client: { id: c.id, name: c.name, telegram_id: c.telegram_id || null, telegram_username: c.telegram_username || "", lang: c.lang || "" },
      can_chat: !!adminNotify.clientTarget(cfg, c), whatsapp: c.whatsapp || "",
      open: conv ? { id: conv.id, actor: conv.admin, name: await actorLabel(db, conv.admin, names), mine: conv.admin === webActor(req), opened_at: conv.opened_at } : null,
      conversations: await Promise.all(list.map(async (x) => ({ id: x.id, open: !!x.open && !!conv && conv.id === x.id, opened_at: x.opened_at, closed_at: x.closed_at, closed_by: x.closed_by,
        owner: await actorLabel(db, x.admin, names), count: counts.get(x.id) || 0 }))),
      messages: await Promise.all(all.reverse().map((m) => pubMsg(db, m, names))),
    });
  }));

  // Escribir al cliente desde la web: abre (o toma) la conversación y el mensaje le llega por el bot de Telegram.
  r.post("/api/clients/:id/chat", requirePerm("messages", "create"), wrap(async (req, res) => {
    const c = await client(req, res); if (!c) return;
    const text = String((req.body || {}).text || "").trim().slice(0, MAX_TEXT);
    if (!text) return res.status(400).json({ error: "validation", message: "Escribe un mensaje" });
    const target = adminNotify.clientTarget(cfg, c);
    if (!target) return res.status(409).json({ error: "no_telegram", message: "El cliente no tiene Telegram ni WhatsApp: no se le puede escribir por el bot" });
    const me = webActor(req);
    const cur = await chats.active(db, c.id);
    if (!cur || cur.admin !== me) {
      const o = await chats.open(db, c.id, me);
      // Si la llevaba un admin por Telegram, se le avisa y el bot le saca del modo conversación.
      if (o.taken_from && !o.taken_from.startsWith("web:")) await adminNotify.enqueueAdminChatClosed(db, cfg, o.taken_from, c, { text: `↪️ ${webName(req)} tomó desde la web la conversación con ${c.name}. Ya no la llevas tú.` });
      if (o.created) await audit(db, req, "chat_open", c.id, { via: "web", conversation: o.conversation.id });
      emit("conversation", { client_id: c.id, conversation_id: o.conversation.id, action: "opened" });
    }
    const t = await chats.touch(db, c.id, { out: true });
    const msg = { id: crypto.randomUUID(), client_id: c.id, conversation_id: t.conversation.id, direction: "out", channel: target.channel, text, media: false,
      by: me, by_name: `${webName(req)} (web)`, read: true, createdAt: new Date() };
    await db.collection("messages").insertOne(msg);
    await msgStatus.adminRead(db, c.id); // quien responde, leyó
    await adminNotify.enqueueReply(db, cfg, msg, c, text, { hint: t.before === 0 });
    emit("message", { client_id: c.id, conversation_id: msg.conversation_id, message_id: msg.id, direction: "out" });
    res.status(201).json({ message: await pubMsg(db, msg, new Map()), conversation_id: t.conversation.id });
  }));
  // Cerrar la comunicación desde la web (el cliente recibe el aviso; si la llevaba un admin por Telegram, también).
  r.post("/api/clients/:id/chat/close", requirePerm("messages", "update"), wrap(async (req, res) => {
    const c = await client(req, res); if (!c) return;
    const closed = await chats.close(db, c.id, webActor(req));
    if (closed) {
      await adminNotify.enqueueChatClosed(db, cfg, c);
      if (!String(closed.admin).startsWith("web:")) await adminNotify.enqueueAdminChatClosed(db, cfg, closed.admin, c, { text: `🔚 ${webName(req)} cerró desde la web la comunicación con ${c.name}. Quedó guardada en el historial.` });
      await audit(db, req, "chat_close", c.id, { via: "web", conversation: closed.id });
      emit("conversation", { client_id: c.id, conversation_id: closed.id, action: "closed" });
    }
    res.json({ closed: !!closed });
  }));
  // Borrar (solo quien tenga permiso de borrar mensajes): del historial y, si tiene menos de 48 h, también de Telegram.
  r.delete("/api/messages/:id", requirePerm("messages", "delete"), wrap(async (req, res) => {
    const out = await chats.removeMessage(db, req.params.id);
    if (!out) return res.status(404).json({ error: "not_found" });
    await queueTelegramDeletes(db, out.telegram);
    await audit(db, req, "chat_message_delete", out.client_id, { via: "web", conversation: out.conversation_id });
    emit("message", { client_id: out.client_id, conversation_id: out.conversation_id, message_id: req.params.id, action: "deleted" });
    res.json({ ok: true, telegram: out.telegram.length });
  }));
  r.delete("/api/conversations/:id", requirePerm("messages", "delete"), wrap(async (req, res) => {
    const out = await chats.removeConversation(db, req.params.id);
    if (!out) return res.status(404).json({ error: "not_found" });
    await queueTelegramDeletes(db, out.telegram);
    if (out.was_open) { const c = await clients.getClient(db, out.client_id); if (c) await adminNotify.enqueueChatClosed(db, cfg, c); }
    await audit(db, req, "chat_delete", out.client_id, { via: "web", conversation: req.params.id, messages: out.count });
    emit("conversation", { client_id: out.client_id, conversation_id: req.params.id, action: "deleted" });
    res.json({ ok: true, count: out.count, telegram: out.telegram.length });
  }));

  // Ficha 360° del cliente: perfil, suscripciones con datos en vivo, pagos, actividad, notas y resumen de mensajes.
  r.get("/api/clients/:id/overview", requirePerm("clients", "view"), wrap(async (req, res) => {
    const c = await client(req, res); if (!c) return;
    const st = await status.clientStatus(db, cfg, c, { lang: req.query.lang || "es", fetchImpl, fresh: req.query.fresh === "1" });
    const pays = (await payments.listPayments(db, { client_id: c.id, limit: 100 })).map(payments.present);
    const subIds = (await clients.clientSubscriptions(db, c.id)).map((s) => s.id);
    const targets = new Set([c.id, ...subIds, ...pays.map((p) => p.id)]);
    const names = new Map();
    const activity = await Promise.all((await db.collection("audit_log").find({}).sort({ at: -1 }).limit(5000).toArray())
      .filter((e) => targets.has(e.target)).slice(0, 150)
      .map(async ({ _id, ip, ...e }) => ({ ...e, actor: e.actor_id ? await actorLabel(db, e.actor_role === "telegram" ? e.actor_id : `web:${e.actor_id}`, names) : (e.meta && e.meta.source) || "sistema" })));
    const msgs = await db.collection("messages").find({ client_id: c.id }).toArray();
    const conv = await chats.active(db, c.id);
    const paid = pays.filter((p) => p.state_effective === "paid");
    const totals = {}; for (const p of paid) totals[p.currency] = (totals[p.currency] || 0) + Number(p.amount || 0);
    res.json({
      client: { ...clients.present(c), registered_at: c.registered_at || null, tc_accepted_at: c.tc_accepted_at || null, telegram_username: c.telegram_username || "", phone: c.phone || "" },
      subscriptions: st.subscriptions, payments: pays, pending_payments: st.pending_payments, paid_totals: totals,
      activity, notes: [...(c.notes || [])].reverse().slice(0, 100),
      messages: { total: msgs.length, unread: msgs.filter((m) => m.direction === "in" && !m.read).length, open: !!conv, last_at: msgs.length ? msgs.map((m) => m.createdAt).sort().pop() : null },
    });
  }));
  return r;
}
module.exports = { messagesRouter };
