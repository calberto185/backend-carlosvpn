// API para los bots (Telegram, WhatsApp) y la web de ventas: catálogo, crear orden, avisar pago y consultar estado.
// Se autentica con la clave de servicio (cabecera X-Service-Key = BOT_API_KEY), no con sesión de usuario.
// Sin BOT_API_KEY configurada (mín. 32 caracteres) estas rutas no existen.
const crypto = require("crypto");
const catalog = require("../payments/catalog");
const proof = require("../payments/proof");
const express = require("express");
const plans = require("../admin/plans");
const countries = require("../admin/countries");
const ops = require("../admin/ops");
const clients = require("../admin/clients");
const methods = require("../payments/methods");
const payments = require("../payments/service");
const { normalize } = require("../i18n");
const { audit } = require("../lib/audit");
const { emit } = require("../lib/events");
const notify = require("../notify/service");
const adminNotify = require("../notify/admin");
const remna = require("../admin/remna");
const status = require("../admin/clientStatus");
const chats = require("../admin/chats");
const { setupLinkFor } = require("./portal");
const { phase } = require("../lib/lifecycle");
const QRCode = require("qrcode");
const waSettings = require("../admin/whatsappSettings");
const tgSettings = require("../admin/telegramSettings");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function botRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const enabled = cfg.serviceKey && cfg.serviceKey.length >= 32;
  r.use("/api/bot", (req, res, next) => {
    if (!enabled) return res.status(404).json({ error: "not_found" });
    const key = req.get("x-service-key") || "";
    if (!key || !same(key, cfg.serviceKey)) return res.status(401).json({ error: "unauthorized" });
    next();
  });
  // El bot de WhatsApp llama a las mismas rutas con la cabecera X-Bot-Channel: whatsapp; entonces el campo telegram_id
  // lleva su número de WhatsApp (solo dígitos) y el cliente se busca por su WhatsApp.
  const isWa = (req) => req.get("x-bot-channel") === "whatsapp";
  const waNum = (v) => { const d = String(v || "").replace(/\D/g, ""); return d.length >= 7 && d.length <= 15 ? `+${d}` : ""; };
  const who = (req, v) => (isWa(req) ? { whatsapp: waNum(v) || "-" } : { telegram_id: v });
  const chan = (req) => (isWa(req) ? "whatsapp" : "telegram");
  const langOf = (req) => normalize(req.query.lang || (req.body && req.body.lang)) || cfg.defaultLocale;

  // Vistas compartidas con la tienda y el área de clientes (payments/catalog).
  const methodView = (m, lang) => catalog.methodView(m, lang);
  const orderView = (p, lang) => catalog.orderView(db, cfg, p, lang);

  // Avisos pendientes para un canal: el bot los reclama, los envía y confirma. Si no confirma, se reintentan solos.
  r.post("/api/bot/outbox/claim", wrap(async (req, res) => {
    const b = req.body || {};
    const items = await notify.claim(db, { channel: b.channel, limit: b.limit });
    // Formato de marca para Telegram/WhatsApp (it.fmt). Un texto con formato que se quede sin fmt va como texto plano.
    await require("../messaging/chat").formatAll(db, cfg, items);
    const rich = require("../messaging/rich");
    for (const it of items) if (!it.fmt && rich.isRich(it.text)) it.text = rich.toPlain(it.text);
    res.json({ items });
  }));
  r.post("/api/bot/outbox/:id/ack", wrap(async (req, res) => {
    const b = req.body || {};
    const d = await notify.ack(db, req.params.id, { ok: b.ok === true, error: b.error, permanent: b.permanent === true, sent: b.sent || null });
    res.json({ id: d.id, state: d.state });
  }));

  // Países donde se vende (activos y visibles), para que el bot los ofrezca.
  // Países donde se puede vender de verdad (activos, visibles y con algún método de pago aplicable). Los que el admin configuró
  // a propósito (precio o método propio del país) salen primero; el resto se alcanza escribiendo el código.
  r.get("/api/bot/countries", wrap(async (_req, res) => {
    res.json({ countries: await catalog.sellableCountries(db, cfg) });
  }));

  // Enlace de una suscripción del propio cliente (se verifica que el telegram_id/whatsapp/email sea de su dueño).
  r.get("/api/bot/subscriptions/:id/link", wrap(async (req, res) => {
    const q = req.query;
    const found = await payments.findClient(db, { client: isWa(req) ? who(req, q.telegram_id) : { telegram_id: q.telegram_id, whatsapp: q.whatsapp, email: q.email } });
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!found.client || !s || s.client_id !== found.client.id || s.status === "revoked") return res.status(404).json({ error: "not_found" });
    res.json({ url: `${cfg.publicBaseUrl}/s/${s.sub_token}`, expires_at: s.expires_at });
  }));

  // Suscripciones de un cliente (por su contacto), para que el bot ofrezca "mantener" o "nueva". Nunca incluye el enlace.
  r.get("/api/bot/subscriptions", wrap(async (req, res) => {
    const q = req.query;
    const found = await payments.findClient(db, { client: isWa(req) ? who(req, q.telegram_id) : { telegram_id: q.telegram_id, whatsapp: q.whatsapp, email: q.email } });
    if (!found.client) return res.json({ client: null, subscriptions: [] });
    const lang = langOf(req);
    const names = new Map((await plans.listPlans(db)).map((p) => [p.id, p.names]));
    const subs = (await clients.clientSubscriptions(db, found.client.id)).filter((s) => s.status !== "revoked")
      .sort((a, b) => new Date(b.expires_at) - new Date(a.expires_at))
      .map((s) => ({ id: s.id, label: s.label || "", status: s.status, expires_at: s.expires_at, phase: phase(cfg, s), plan_id: s.plan_id || null, plan_name: s.plan_id ? payments.pick(names.get(s.plan_id), lang) : "" }));
    const c = found.client;
    const chat_open = !!(await chats.active(db, c.id)); // el bot añade «Cancelar comunicación con soporte» al teclado
    const trial = c.registered_at && !subs.length ? (await require("../trial").eligibility(db, c, { via: chan(req) })).ok : false; // el bot muestra «🎁 Prueba gratis»
    res.json({ client: { id: c.id, name: c.name, country: c.country || "", lang: c.lang || "", email: c.email || "", phone: c.phone || "", registered: !!c.registered_at, tc: !!c.tc_accepted_at, state: c.state, chat_open, trial }, subscriptions: subs });
  }));

  // Todos los países (para el registro: el país del cliente NO depende de su número de teléfono). Los que se venden salen marcados.
  r.get("/api/bot/countries/all", wrap(async (_req, res) => {
    const list = await countries.listCountries(db, {});
    res.json({ countries: list.map((c) => ({ code: c.code, name: c.name, native: c.native || "", sellable: !!c.active && c.visible !== false })) });
  }));

  // Registro del cliente desde el bot: guarda sus datos en el CRM (crea o completa la ficha por su Telegram ID).
  r.post("/api/bot/register", wrap(async (req, res) => {
    const b = req.body || {};
    const wa = isWa(req) ? waNum(b.telegram_id) : "";
    const tid = wa ? null : Number(b.telegram_id);
    if (isWa(req) ? !wa : !Number.isInteger(tid) || tid <= 0) return res.status(400).json({ error: "validation", message: "telegram_id requerido" });
    const country = String(b.country || "").toUpperCase();
    if (!countries.CODE_RE.test(country) || !(await countries.getCountry(db, country))) return res.status(400).json({ error: "validation", message: "country inválido" });
    const data = wa ? { name: b.name, country, email: b.email || "", phone: b.phone || wa, lang: b.lang || "", whatsapp: wa }
      : { name: b.name, country, email: b.email || "", phone: b.phone || "", lang: b.lang || "", telegram_id: tid, telegram_username: b.telegram_username || "" };
    const cur = await db.collection("clients").findOne(wa ? { whatsapp: wa } : { telegram_id: tid });
    let c;
    try { c = cur ? await clients.updateClient(db, cur.id, data) : await clients.createClient(db, { ...data, source: chan(req), state: "activo" }, "bot"); }
    catch (e) {
      // Correo de otro cliente: 409 para que el bot pida otro, y aviso al admin por si es la misma persona.
      if (e.code === "VALIDATION" && e.field === "email") {
        const existing = await db.collection("clients").findOne({ id: e.existing_id });
        await adminNotify.enqueueDuplicateContact(db, cfg, { field: "email", value: String(data.email).toLowerCase(), telegram_id: tid, telegram_username: data.telegram_username, whatsapp: wa, name: data.name, existing })
          .catch((x) => console.error("[bot] aviso de duplicado:", x.message));
        return res.status(409).json({ error: "duplicate", field: "email", message: e.message });
      }
      if (e.code === "VALIDATION") return res.status(400).json({ error: "validation", message: e.message });
      throw e;
    }
    const now = new Date();
    // Consentimiento dado en el bot: términos (igual que en la web) y si quiere recibir ofertas.
    const consent = b.tc === true ? { tc_accepted_at: now, terms_accepted_at: c.terms_accepted_at || now, terms_via: c.terms_via || chan(req) } : { tc_accepted_at: c.tc_accepted_at || null };
    const mk = typeof b.marketing === "boolean" ? { marketing_opt_out: !b.marketing, marketing_opt_out_at: b.marketing ? null : now, marketing_opt_out_via: b.marketing ? "" : chan(req) } : {};
    await db.collection("clients").updateOne({ id: c.id }, { $set: { registered_at: c.registered_at || now, ...consent, ...mk, last_bot: chan(req), updatedAt: now } });
    await audit(db, req, "client_register", c.id, { source: chan(req) });
    if (b.ref) await require("../promo").attach(db, c.id, b.ref).catch(() => null);
    res.status(cur ? 200 : 201).json({ client: { id: c.id, name: c.name, country } });
  }));

  // Mensaje del cliente al administrador (máx. 5 por hora). El admin lo recibe por Telegram con botón «Responder».
  r.post("/api/bot/messages", wrap(async (req, res) => {
    const b = req.body || {};
    const found = await payments.findClient(db, { client: who(req, b.telegram_id) });
    const text = String(b.text || "").trim().slice(0, 1000);
    const copy_from = isWa(req) ? null : media(b.copy_from, b.telegram_id);
    const own = isWa(req) ? null : media(b.tg_msg, b.telegram_id); // el mensaje del cliente en su chat (para poder borrarlo luego)
    if (!found.client) return res.status(404).json({ error: "not_found", message: "Primero crea tu cuenta" });
    if (!text && !copy_from) return res.status(400).json({ error: "validation", message: "text requerido" });
    // Conversación abierta con un admin: el mensaje (o la foto/audio) va directo a ese admin.
    const conv = await chats.active(db, found.client.id);
    if (!conv && b.only_chat) return res.status(409).json({ error: "no_chat" });
    const since = Date.now() - 3600e3;
    const recent = (await db.collection("messages").find({ client_id: found.client.id, direction: "in" }).toArray()).filter((m) => new Date(m.createdAt).getTime() > since);
    if (recent.length >= (conv ? 60 : 5)) return res.status(429).json({ error: "rate_limited", message: "Demasiados mensajes, inténtalo más tarde" });
    if (!conv && !text) return res.status(400).json({ error: "validation", message: "text requerido" });
    const msg = { id: crypto.randomUUID(), client_id: found.client.id, conversation_id: conv ? conv.id : null, direction: "in", channel: chan(req), text, media: !!copy_from, read: false,
      ...(own ? { tg_client: { chat_id: String(own.chat_id), message_id: own.message_id } } : {}), createdAt: new Date() };
    await db.collection("messages").insertOne(msg);
    await require("../admin/msgStatus").clientRead(db, found.client.id, { upTo: msg.createdAt }); // si escribe, vio lo anterior
    if (found.client.last_bot !== chan(req)) await db.collection("clients").updateOne({ id: found.client.id }, { $set: { last_bot: chan(req) } }); // las respuestas le llegan por aquí
    emit("message", { client_id: found.client.id, conversation_id: msg.conversation_id, message_id: msg.id, direction: "in" });
    if (conv) {
      await chats.touch(db, found.client.id);
      // La lleva un admin por el bot: le llega a él. La lleva alguien desde la web: además del panel, al equipo por Telegram y WhatsApp.
      const id = adminNotify.adminTarget(conv.admin) ? await adminNotify.enqueueChatIn(db, cfg, msg, found.client, conv.admin, { copy_from })
        : (await adminNotify.enqueueClientMessage(db, cfg, msg, found.client)).length;
      return res.status(201).json({ id: msg.id, notified: id ? 1 : 0, chat: true });
    }
    let card = "";
    try { card = status.supportCard(await status.clientStatus(db, cfg, found.client, { fetchImpl }), { title: "📋 Datos del cliente" }); } catch (e) { console.error("[bot] ficha:", e.message); }
    const sent = await adminNotify.enqueueClientMessage(db, cfg, msg, found.client, { card });
    res.status(201).json({ id: msg.id, notified: sent.length });
  }));

  // «Mi VPN»: suscripciones con consumo, conexión, nodo, app y dispositivos (datos en vivo de los paneles).
  r.get("/api/bot/status", wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: who(req, req.query.telegram_id) });
    if (!found.client) return res.json({ client: null, subscriptions: [], payments: [] });
    const st = await status.clientStatus(db, cfg, found.client, { lang: langOf(req), fetchImpl, fresh: req.query.fresh === "1" });
    // El cliente ve sus dispositivos sin el HWID completo (solo lo necesario para quitarlos).
    res.json({ ...st, subscriptions: st.subscriptions.map((s) => ({ ...s, live: s.live && { ...s.live, devices: s.live.devices.map((d) => ({ id: d.hwid, platform: d.platform, os_version: d.os_version, model: d.model, created_at: d.created_at })) } })) });
  }));
  // Quitar un dispositivo propio (libera cupo del límite). Solo el dueño de la suscripción.
  r.delete("/api/bot/subscriptions/:id/hwid/:hwid", wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: who(req, req.query.telegram_id) });
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!found.client || !s || s.client_id !== found.client.id || s.status === "revoked") return res.status(404).json({ error: "not_found" });
    const removed = await status.removeDevice(db, cfg, s, String(req.params.hwid), { fetchImpl });
    if (!removed) return res.status(502).json({ error: "panel_error", message: "No se pudo quitar el dispositivo" });
    await audit(db, req, "client_hwid_remove", s.id, { source: chan(req) });
    res.json({ ok: true });
  }));
  // «🔐 Acceso web»: enlace de un solo uso (30 min) para crear o cambiar la contraseña del área de clientes.
  r.post("/api/bot/portal/link", wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: who(req, (req.body || {}).telegram_id) });
    if (!found.client || !found.client.registered_at) return res.status(404).json({ error: "not_found", message: "Primero crea tu cuenta" });
    const out = await setupLinkFor(db, cfg, found.client);
    await audit(db, { user: null, ip: req.ip }, "portal_link", found.client.id, { source: chan(req) });
    res.json(out);
  }));

  // «Contactar a soporte»: soporte recibe la ficha del cliente antes de que este le escriba.
  r.post("/api/bot/support/contact", wrap(async (req, res) => {
    const b = req.body || {};
    const wa = isWa(req) ? waNum(b.telegram_id) : "";
    const tid = wa ? null : Number(b.telegram_id);
    if (isWa(req) ? !wa : !Number.isInteger(tid) || tid <= 0) return res.status(400).json({ error: "validation", message: "telegram_id requerido" });
    const found = await payments.findClient(db, { client: wa ? { whatsapp: wa } : { telegram_id: tid } });
    const st = found.client ? await status.clientStatus(db, cfg, found.client, { fetchImpl }) : null;
    let text = status.supportCard(st, { tg: wa ? { name: String(b.name || "").slice(0, 100) } : { id: tid, username: String(b.telegram_username || "").slice(0, 64), name: String(b.name || "").slice(0, 100) } });
    if (wa) text = `🟢 WhatsApp ${wa}\n${text}`;
    const sent = await adminNotify.enqueueSupportCard(db, cfg, { who: found.client ? found.client.id : wa ? `wa${wa}` : `tg${tid}`, client_id: found.client ? found.client.id : null, text });
    if (found.client) await audit(db, req, "client_support_contact", found.client.id, { source: chan(req) });
    res.json({ notified: sent.length });
  }));

  // Últimos pagos del cliente (para «Mis pagos»).
  r.get("/api/bot/payments", wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: isWa(req) ? who(req, req.query.telegram_id) : { telegram_id: req.query.telegram_id, whatsapp: req.query.whatsapp, email: req.query.email } });
    if (!found.client) return res.json({ payments: [] });
    const rows = await payments.listPayments(db, { client_id: found.client.id, limit: 10 });
    res.json({ payments: rows.map((p) => ({ id: p.id, state: p.state_effective, plan_id: p.plan_id, amount: p.amount, currency: p.currency, createdAt: p.createdAt, reject_reason: p.reject_reason || "" })) });
  }));

  // QR del enlace de una suscripción (PNG), solo para su dueño.
  r.get("/api/bot/subscriptions/:id/qr", wrap(async (req, res) => {
    const q = req.query;
    const found = await payments.findClient(db, { client: isWa(req) ? who(req, q.telegram_id) : { telegram_id: q.telegram_id, whatsapp: q.whatsapp, email: q.email } });
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!found.client || !s || s.client_id !== found.client.id || s.status === "revoked") return res.status(404).json({ error: "not_found" });
    const png = await QRCode.toBuffer(`${cfg.publicBaseUrl}/s/${s.sub_token}`, { width: 512, margin: 2 });
    res.type("png").send(png);
  }));

  // Catálogo para un país: planes con su precio local y los métodos que se pueden usar ahí.
  r.get("/api/bot/catalog", wrap(async (req, res) => {
    const country = String(req.query.country || "").toUpperCase();
    if (!countries.CODE_RE.test(country)) return res.status(400).json({ error: "validation", message: "country debe ser un código de 2 letras" });
    const out = await catalog.catalogFor(db, cfg, country, langOf(req));
    if (!out) return res.status(404).json({ error: "country_unavailable" });
    res.json(out);
  }));

  // Comprobante subido desde la web (imagen o PDF): el bot lo reenvía a quien atiende los pagos.
  r.get("/api/bot/payments/:id/proof", wrap(async (req, res) => {
    const f = await proof.latest(db, req.params.id);
    if (!f) return res.status(404).json({ error: "not_found" });
    proof.send(res, f, `comprobante-${req.params.id.slice(0, 8)}`);
  }));

  r.post("/api/bot/orders", wrap(async (req, res) => {
    const b = req.body || {};
    const src = ["telegram", "whatsapp", "web"].includes(b.source) ? b.source : "directo";
    // Anti-duplicado (solo si el bot lo pide con dedupe:true): si el mismo cliente ya tiene una orden abierta del mismo plan/método/modo (últimos 30 min), se devuelve esa en vez de crear otra.
    try {
      const f = b.dedupe === true ? await payments.findClient(db, { client_id: b.client_id, client: b.client }) : {};
      if (f.client) {
        const dup = (await payments.listPayments(db, { client_id: f.client.id, limit: 20 })).find((x) => ["pending", "verifying"].includes(x.state_effective) && x.plan_id === b.plan_id && x.method_id === b.method_id && (x.renew_mode || "new") === (b.renew_mode || "new") && (x.subscription_id || null) === (b.subscription_id || null) && Date.now() - new Date(x.createdAt).getTime() < 30 * 60e3);
        if (dup) return res.status(200).json({ order: await orderView(dup, langOf(req)), reused: true });
      }
    } catch { /* sin contacto: lo valida createOrder */ }
    const p = await payments.createOrder(db, cfg, {
      plan_id: b.plan_id, country: b.country, method_id: b.method_id, client_id: b.client_id, client: b.client, subscription_id: b.subscription_id, renew_mode: b.renew_mode, lang: b.lang, note: b.note, coupon: b.coupon,
    }, { source: src, fetchImpl });
    await audit(db, req, "payment_create", p.id, { source: src, method: p.method_id, plan: p.plan_id });
    res.status(201).json({ order: await orderView(p, langOf(req)) });
  }));

  r.get("/api/bot/orders/:id", wrap(async (req, res) => {
    let p = await payments.getPayment(db, req.params.id);
    if (p && (await payments.syncGateway(db, cfg, p, { fetchImpl }))?.paid) p = await payments.getPayment(db, p.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    res.json({ order: await orderView(p, langOf(req)) });
  }));

  r.post("/api/bot/orders/:id/report", wrap(async (req, res) => {
    const b = req.body || {};
    const p = await payments.reportPayment(db, req.params.id, { reference: b.reference, evidence_url: b.evidence_url, evidence_msg: b.evidence_msg }, { clientId: b.client_id, cfg });
    await audit(db, req, "payment_report", p.id, { source: "bot" });
    res.json({ order: await orderView(p, langOf(req)) });
  }));

  // --- Atención de pagos desde Telegram (solo los ids de ADMIN_TELEGRAM_ID; el bot ya lo verifica y aquí se vuelve a verificar) ---
  // Mensaje de Telegram a copiar (foto, archivo, audio…): solo del propio chat de quien lo envía.
  const media = (x, chatId) => (x && Number.isInteger(Number(x.message_id)) && String(x.chat_id) === String(chatId) ? { chat_id: Number(x.chat_id), message_id: Number(x.message_id) } : null);
  const staff = (req, res) => {
    const by = String((req.method === "GET" ? req.query.by : (req.body || {}).by) || "");
    if (isWa(req)) {
      const ok = /^\d{7,15}$/.test(by) && cfg.waBotEnabled && (cfg.adminWhatsapp || []).some((x) => String(x).replace(/\D/g, "") === by);
      if (!ok) { res.status(403).json({ error: "forbidden", message: "Ese WhatsApp no atiende pagos" }); return null; }
      return `whatsapp:${by}`;
    }
    if (!by || !(cfg.adminTelegramIds || []).includes(by)) { res.status(403).json({ error: "forbidden", message: "Ese Telegram no atiende pagos" }); return null; }
    return `telegram:${by}`;
  };
  // Cómo se guarda quién lleva una conversación: id de Telegram, o "wa:<número>" desde WhatsApp.
  const adminRef = (req) => (isWa(req) ? `wa:${String((req.body || {}).by)}` : String((req.body || {}).by));
  const card = async (p) => {
    const c = p.client_id ? await db.collection("clients").findOne({ id: p.client_id }) : null;
    return { id: p.id, state: p.state_effective || payments.effectiveState(p), plan_id: p.plan_id, amount: p.amount, currency: p.currency, method: p.method_id, reference: p.reference || "", renew_mode: p.renew_mode || "new", updatedAt: p.updatedAt,
      client: c ? { name: c.name, telegram_id: c.telegram_id, telegram_username: c.telegram_username || "", whatsapp: c.whatsapp || "", country: c.country || "" } : null };
  };
  r.get("/api/bot/admin/payments", wrap(async (req, res) => {
    if (!staff(req, res)) return;
    const rows = (await payments.listPayments(db, { state: "verifying", limit: 50 })).reverse();
    res.json({ payments: await Promise.all(rows.map(card)) });
  }));

  // --- Gestión de clientes desde Telegram (mismos permisos que los pagos: ids de ADMIN_TELEGRAM_ID) ---
  const clientView = async (c, planNames) => {
    const subs = (await clients.clientSubscriptions(db, c.id)).filter((x) => x.status !== "revoked").sort((a, b) => new Date(b.expires_at) - new Date(a.expires_at));
    const list = subs.map((x) => ({ id: x.id, label: x.label || "", status: x.status, phase: phase(cfg, x), expires_at: x.expires_at, plan: x.plan_id ? payments.pick(planNames.get(x.plan_id), "es") : "" }));
    const standing = list.some((x) => x.phase === "active") ? "active" : list.some((x) => x.phase === "grace") ? "grace" : list.some((x) => x.phase === "expired") ? "expired" : list.length ? "suspended" : "none";
    return { id: c.id, name: c.name, telegram_id: c.telegram_id || null, telegram_username: c.telegram_username || "", country: c.country || "", email: c.email || "", phone: c.phone || c.whatsapp || "", registered: !!c.registered_at, standing, can_chat: !!adminNotify.clientTarget(cfg, c), whatsapp: c.whatsapp || "", subscriptions: list };
  };
  r.get("/api/bot/admin/clients", wrap(async (req, res) => {
    if (!staff(req, res)) return;
    const names = new Map((await plans.listPlans(db)).map((p) => [p.id, p.names]));
    const filter = ["active", "suspended", "expired", "all"].includes(req.query.filter) ? req.query.filter : "all";
    const q = String(req.query.q || "").trim().toLowerCase();
    let rows = await Promise.all((await clients.listClients(db, {})).map((c) => clientView(c, names)));
    if (filter === "active") rows = rows.filter((c) => ["active", "grace"].includes(c.standing));
    else if (filter !== "all") rows = rows.filter((c) => c.standing === filter);
    if (q) rows = rows.filter((c) => [c.name, c.telegram_username, c.email, c.phone, String(c.telegram_id || "")].some((x) => String(x || "").toLowerCase().includes(q)));
    const per = 8, pages = Math.max(1, Math.ceil(rows.length / per)), page = Math.min(Math.max(0, Number(req.query.page) || 0), pages - 1);
    res.json({ total: rows.length, page, pages, clients: rows.slice(page * per, page * per + per).map(({ subscriptions, ...c }) => ({ ...c, subs: subscriptions.length })) });
  }));
  r.get("/api/bot/admin/clients/:id", wrap(async (req, res) => {
    if (!staff(req, res)) return;
    const c = await clients.getClient(db, req.params.id);
    if (!c) return res.status(404).json({ error: "not_found" });
    res.json({ client: await clientView(c, new Map((await plans.listPlans(db)).map((p) => [p.id, p.names]))) });
  }));
  for (const [path, status, action] of [["suspend", "suspended", "subscription_suspend"], ["resume", "active", "subscription_resume"]]) {
    r.post(`/api/bot/admin/subscriptions/:id/${path}`, wrap(async (req, res) => {
      const by = staff(req, res); if (!by) return;
      const sub = await ops.setStatusById(db, req.params.id, status);
      const panel_sync = await remna.propagate(db, cfg, sub, path, {}, { fetchImpl });
      await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, action, sub.id, { via: chan(req), panel_sync });
      res.json({ id: sub.id, status: sub.status, panel_sync });
    }));
  }
  r.post("/api/bot/admin/subscriptions/:id/extend", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const days = Number((req.body || {}).days);
    if (![7, 30, 90, 180, 365].includes(days)) return res.status(400).json({ error: "validation", message: "days debe ser 7, 30, 90, 180 o 365" });
    const sub = await ops.extendSubscription(db, req.params.id, days);
    const sync = await remna.syncExpiry(db, cfg, sub, { reactivated: sub.reactivated, fetchImpl });
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "subscription_extend", sub.id, { via: chan(req), days, reactivated: !!sub.reactivated, panel_sync: sync.results });
    res.json({ id: sub.id, status: sub.status, expires_at: sub.expires_at, reactivated: !!sub.reactivated, panel_sync: sync.results });
  }));
  r.post("/api/bot/admin/clients/:id/message", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const b = req.body || {};
    const c = await clients.getClient(db, req.params.id);
    const text = String(b.text || "").trim().slice(0, 1000);
    const copy_from = isWa(req) ? null : media(b.copy_from, b.by); // el admin solo reenvía lo que él mismo mandó al bot
    const own = isWa(req) ? null : media(b.tg_msg, b.by);
    if (!c) return res.status(404).json({ error: "not_found" });
    if (!text && !copy_from) return res.status(400).json({ error: "validation", message: "text requerido" });
    const target = adminNotify.clientTarget(cfg, c);
    if (!target) return res.status(409).json({ error: "no_telegram", message: "Ese cliente no tiene Telegram ni WhatsApp" });
    const t = await chats.touch(db, c.id, { out: true }); // null = fuera de conversación
    if (b.in_chat && !t) return res.status(409).json({ error: "chat_closed", message: "La conversación ya está cerrada" });
    const msg = { id: crypto.randomUUID(), client_id: c.id, conversation_id: t ? t.conversation.id : null, direction: "out", channel: target.channel, text, media: !!copy_from, by, read: true,
      ...(own ? { tg_admin: { chat_id: String(own.chat_id), message_id: own.message_id } } : {}), createdAt: new Date() };
    await db.collection("messages").insertOne(msg);
    await require("../admin/msgStatus").adminRead(db, c.id); // quien responde, leyó
    await adminNotify.enqueueReply(db, cfg, msg, c, text, { copy_from, hint: !!t && t.before === 0 });
    emit("message", { client_id: c.id, conversation_id: msg.conversation_id, message_id: msg.id, direction: "out" });
    res.json({ queued: true, id: msg.id });
  }));
  // Abrir conversación con un cliente (por su id o por un mensaje suyo). Devuelve sus últimos mensajes para tener contexto.
  r.post("/api/bot/admin/chats", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const b = req.body || {};
    let clientId = String(b.client_id || "");
    if (!clientId && b.message_id) { const m = await db.collection("messages").findOne({ id: String(b.message_id) }); clientId = m ? m.client_id : ""; }
    const c = clientId && await clients.getClient(db, clientId);
    if (!c) return res.status(404).json({ error: "not_found" });
    if (!adminNotify.clientTarget(cfg, c)) return res.status(409).json({ error: "no_telegram", message: "Ese cliente no tiene Telegram ni WhatsApp" });
    const o = await chats.open(db, c.id, adminRef(req));
    await require("../admin/msgStatus").adminRead(db, c.id); // al tomar la conversación ve sus mensajes
    const h = await chats.get(db, o.conversation.id);
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "chat_open", c.id, { via: chan(req), conversation: o.conversation.id });
    emit("conversation", { client_id: c.id, conversation_id: o.conversation.id, action: "opened" });
    res.json({ client: { id: c.id, name: c.name, telegram_username: c.telegram_username || "", whatsapp: c.whatsapp || "" }, conversation_id: o.conversation.id, created: o.created,
      history: h.messages.slice(-5), taken_from: o.taken_from });
  }));
  r.post("/api/bot/admin/chats/close", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const c = await clients.getClient(db, String((req.body || {}).client_id || ""));
    if (!c) return res.status(404).json({ error: "not_found" });
    const closed = await chats.close(db, c.id, adminRef(req));
    if (closed) { await adminNotify.enqueueChatClosed(db, cfg, c); emit("conversation", { client_id: c.id, conversation_id: closed.id, action: "closed" }); }
    res.json({ closed: !!closed, conversation_id: closed ? closed.id : null, client: { id: c.id, name: c.name } });
  }));
  // El cliente cancela la comunicación con soporte desde su teclado.
  r.post("/api/bot/chats/close", wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: who(req, (req.body || {}).telegram_id) });
    if (!found.client) return res.json({ closed: false });
    const closed = await chats.close(db, found.client.id, "client");
    if (closed) { await adminNotify.enqueueAdminChatClosed(db, cfg, closed.admin, found.client); emit("conversation", { client_id: found.client.id, conversation_id: closed.id, action: "closed" }); }
    res.json({ closed: !!closed });
  }));
  // Historial (solo admins): conversaciones de un cliente, una conversación con sus mensajes, y borrar.
  r.get("/api/bot/admin/clients/:id/conversations", wrap(async (req, res) => {
    if (!staff(req, res)) return;
    const c = await clients.getClient(db, req.params.id);
    if (!c) return res.status(404).json({ error: "not_found" });
    const list = await chats.list(db, c.id);
    const counts = await Promise.all(list.map(async (x) => (await db.collection("messages").find({ conversation_id: x.id }).toArray()).length));
    res.json({ client: { id: c.id, name: c.name }, conversations: list.map((x, i) => ({ ...x, count: counts[i] })) });
  }));
  r.get("/api/bot/admin/conversations/:id", wrap(async (req, res) => {
    if (!staff(req, res)) return;
    const h = await chats.get(db, req.params.id);
    if (!h) return res.status(404).json({ error: "not_found" });
    const c = await clients.getClient(db, h.conversation.client_id);
    res.json({ ...h, client: c ? { id: c.id, name: c.name } : null });
  }));
  r.post("/api/bot/admin/conversations/:id/delete", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const out = await chats.removeConversation(db, req.params.id);
    if (!out) return res.status(404).json({ error: "not_found" });
    if (out.was_open) { const c = await clients.getClient(db, out.client_id); if (c) await adminNotify.enqueueChatClosed(db, cfg, c); } // estaba abierta: el cliente sale del modo conversación
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "chat_delete", out.client_id, { via: chan(req), conversation: req.params.id, messages: out.count }); // sin el contenido
    emit("conversation", { client_id: out.client_id, conversation_id: req.params.id, action: "deleted" });
    res.json(out);
  }));
  r.post("/api/bot/admin/messages/:id/delete", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const out = await chats.removeMessage(db, req.params.id);
    if (!out) return res.status(404).json({ error: "not_found" });
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "chat_message_delete", out.client_id, { via: chan(req), conversation: out.conversation_id });
    emit("message", { client_id: out.client_id, conversation_id: out.conversation_id, message_id: req.params.id, action: "deleted" });
    res.json(out);
  }));
  r.get("/api/bot/admin/stats", wrap(async (req, res) => {
    if (!staff(req, res)) return;
    const cl = await db.collection("clients").find({}).toArray();
    const subs = (await db.collection("subscriptions").find({}).toArray()).filter((s) => s.status !== "revoked");
    const ph = {}; for (const s of subs) { const k = phase(cfg, s); ph[k] = (ph[k] || 0) + 1; }
    const pend = await payments.listPayments(db, { state: "verifying", limit: 500 });
    res.json({ clients: cl.length, registered: cl.filter((c) => c.registered_at).length, subscriptions: subs.length, phases: ph, pending_payments: pend.length });
  }));
  r.post("/api/bot/admin/messages/:id/reply", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const msg = await db.collection("messages").findOne({ id: req.params.id });
    const text = String((req.body || {}).text || "").trim().slice(0, 1000);
    if (!msg) return res.status(404).json({ error: "not_found" });
    if (!text) return res.status(400).json({ error: "validation", message: "text requerido" });
    const client = await db.collection("clients").findOne({ id: msg.client_id });
    const out = { id: crypto.randomUUID(), client_id: msg.client_id, direction: "out", channel: (adminNotify.clientTarget(cfg, client) || { channel: "telegram" }).channel, text, by, reply_to: msg.id, read: true, createdAt: new Date() };
    await db.collection("messages").insertOne(out);
    await db.collection("messages").updateOne({ id: msg.id }, { $set: { answered: true } });
    await require("../admin/msgStatus").adminRead(db, msg.client_id);
    const queued = await adminNotify.enqueueReply(db, cfg, out, client, text);
    emit("message", { client_id: msg.client_id, message_id: out.id, direction: "out" });
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "message_reply", msg.id, { via: chan(req) });
    res.json({ queued: !!queued });
  }));
  r.post("/api/bot/admin/payments/:id/confirm", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const out = await payments.confirmPayment(db, cfg, req.params.id, { by, via: chan(req), fetchImpl });
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "payment_confirm", req.params.id, { via: chan(req), fulfillment: out.fulfillment.ok, first: out.first });
    res.json({ payment: await card(out.payment), fulfillment: out.fulfillment, first: out.first });
  }));
  r.post("/api/bot/admin/payments/:id/reject", wrap(async (req, res) => {
    const by = staff(req, res); if (!by) return;
    const p = await payments.rejectPayment(db, req.params.id, { by, reason: (req.body || {}).reason, cfg });
    await audit(db, { user: { id: by, role: chan(req) }, ip: req.ip }, "payment_reject", p.id, { via: chan(req), reason: p.reject_reason });
    res.json({ payment: await card(p) });
  }));

  // «No recibir más promociones» desde el bot (Telegram o WhatsApp).
  // ---- Cupones y referidos ----
  const promo = require("../promo");
  const botClient = async (req, v) => db.collection("clients").findOne(isWa(req) ? who(req, v) : { telegram_id: Number(v) });
  r.post("/api/bot/coupon/check", wrap(async (req, res) => {
    const b = req.body || {}, c = await botClient(req, b.telegram_id);
    const code = String(b.code || "").trim().toUpperCase();
    const cp = promo.CODE.test(code) ? await db.collection("coupons").findOne({ code }) : null;
    const paid = c ? (await db.collection("payments").find({ client_id: c.id, state: "paid" }).toArray()).length : 0;
    const w = promo.why(cp, { client: c, plan_id: b.plan_id, mode: b.renew_mode || "any", currency: cp && cp.currency, now: Date.now(), paid_before: paid });
    if (w && !(b.renew_mode === undefined && /solo para (compras nuevas|renovar)/.test(w))) return res.status(400).json({ error: "invalid", message: w });
    res.json({ code: cp.code, kind: cp.kind, value: cp.value, currency: cp.currency || null });
  }));
  // Preguntas frecuentes (cliente) y respuestas rápidas (admin que contesta desde Telegram con /atajo).
  r.get("/api/bot/faq", wrap(async (req, res) => { res.json({ faq: await require("../support").publicFaq(db, langOf(req)) }); }));
  r.get("/api/bot/quick-replies", wrap(async (_req, res) => { res.json({ replies: (await require("../support").listReplies(db)).map((x) => ({ shortcut: x.shortcut, title: x.title })) }); }));
  r.get("/api/bot/quick-replies/:shortcut", wrap(async (req, res) => {
    const c = req.query.client_id ? await db.collection("clients").findOne({ id: String(req.query.client_id) }) : null;
    const text = await require("../support").render(db, req.params.shortcut, c);
    if (text === null) return res.status(404).json({ error: "not_found" });
    res.json({ text });
  }));
  r.get("/api/bot/referral", wrap(async (req, res) => {
    const c = await botClient(req, req.query.telegram_id);
    if (!c) return res.status(404).json({ error: "not_registered" });
    res.json(await promo.referralInfo(db, cfg, c.id, { lang: langOf(req) }));
  }));
  // Vincular Telegram / WhatsApp a una cuenta de mivpn (enlace de un solo uso que el cliente abrió desde la web).
  r.post("/api/bot/contact-link", wrap(async (req, res) => {
    const b = req.body || {};
    const out = await require("../portal/contacts").linkFromBot(db, cfg, { channel: chan(req), token: b.token, telegram_id: isWa(req) ? null : b.telegram_id,
      telegram_username: b.telegram_username, whatsapp: isWa(req) ? b.telegram_id : null });
    if (out.ok) await audit(db, { user: null, ip: req.ip }, "portal_contact_link", null, { via: chan(req) });
    res.json(out);
  }));
  r.post("/api/bot/referral/attach", wrap(async (req, res) => {
    const c = await botClient(req, (req.body || {}).telegram_id);
    if (!c) return res.status(404).json({ error: "not_registered" });
    res.json(await promo.attach(db, c.id, (req.body || {}).code));
  }));

  r.post("/api/bot/marketing/optout", wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: who(req, (req.body || {}).telegram_id) });
    if (!found.client) return res.status(404).json({ error: "not_found" });
    await require("../campaigns").optOut(db, found.client.id, true, chan(req));
    await audit(db, { user: null, ip: req.ip }, "marketing_optout", found.client.id, { via: chan(req) });
    res.json({ ok: true });
  }));

  // Latido de procesos de fuera (backup.sh al terminar cada copia): la vigilancia avisa si falla o deja de llegar.
  r.post("/api/bot/monitor/beat", wrap(async (req, res) => {
    try { await require("../monitor").beat(db, req.body || {}); } catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
    res.json({ ok: true });
  }));

  // --- Bot de Telegram: configuración desde el panel (token, admins, soporte) y su estado ---
  // Confirmaciones de WhatsApp (entregado / leído) de los mensajes del equipo al cliente.
  r.post("/api/bot/wa/receipts", wrap(async (req, res) => {
    const b = req.body || {};
    if (!["delivered", "read"].includes(b.status)) return res.status(400).json({ error: "validation" });
    res.json({ updated: await require("../admin/msgStatus").waReceipt(db, (Array.isArray(b.ids) ? b.ids : []).slice(0, 200), b.status) });
  }));
  r.get("/api/bot/tg/config", wrap(async (_req, res) => { res.json(await tgSettings.botView(db, cfg)); }));
  // Perfil del bot (nombre, descripción, foto) pedido desde el panel; el bot lo aplica y devuelve el resultado.
  r.get("/api/bot/profile", wrap(async (req, res) => res.json(await require("../admin/botProfile").forBot(db, req.query.channel))));
  r.post("/api/bot/profile/applied", wrap(async (req, res) => { const b = req.body || {}; res.json(await require("../admin/botProfile").markApplied(db, b.channel, b)); }));
  r.post("/api/bot/tg/state", wrap(async (req, res) => { const st = await tgSettings.setState(db, cfg, req.body || {}); res.json({ ok: true, status: st.status }); }));

  // --- Bot de WhatsApp (proceso aparte): configuración, estado/QR, mensajes entrantes de la API oficial y comprobantes ---
  r.get("/api/bot/wa/config", wrap(async (_req, res) => { res.json(await waSettings.botView(db, cfg)); }));
  r.post("/api/bot/wa/state", wrap(async (req, res) => { const st = waSettings.setState(req.body || {}); if (st.me) await waSettings.rememberNumber(db, st.me); res.json({ ok: true, status: st.status }); }));
  // Mensajes que Meta entregó al webhook: el bot los reclama y los procesa (si se cae, quedan esperando).
  r.post("/api/bot/wa/inbound/claim", wrap(async (req, res) => {
    const lim = Math.min(Math.max(Number((req.body || {}).limit) || 20, 1), 50);
    const rows = (await db.collection("wa_inbound").find({ state: "pending" }).toArray()).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(0, lim);
    const items = [];
    for (const d of rows) {
      const u = await db.collection("wa_inbound").updateOne({ id: d.id, state: "pending" }, { $set: { state: "taken", taken_at: new Date() } });
      if (u.matchedCount) items.push({ id: d.id, from: d.from, name: d.name || "", msg: d.msg });
    }
    res.json({ items });
  }));
  // ¿Se le puede escribir libremente? (API oficial: solo hasta 24 h después de su último mensaje; si no, plantilla).
  r.get("/api/bot/wa/window", wrap(async (req, res) => {
    const to = String(req.query.to || "").replace(/\D/g, "");
    const c = to && await db.collection("wa_contacts").findOne({ id: to });
    const last = c && c.last_in ? new Date(c.last_in).getTime() : 0;
    res.json({ open: !!last && Date.now() - last < 23.5 * 3600e3, last_in: last ? new Date(last) : null });
  }));
  // Prueba gratis desde el bot.
  r.post("/api/bot/trial", wrap(async (req, res) => {
    const b = req.body || {};
    const found = await payments.findClient(db, { client: who(req, b.telegram_id) });
    if (!found.client || !found.client.registered_at) return res.status(409).json({ error: "register" });
    try { const out = await require("../trial").claim(db, cfg, found.client, { via: chan(req), fetchImpl }); await audit(db, req, "trial_claim", out.subscription.id, { source: chan(req) }); res.json({ subscription_id: out.subscription.id, url: out.url, days: out.days }); }
    catch (e) { if (e.code === "NOT_ELIGIBLE") return res.status(409).json({ error: e.message }); throw e; }
  }));
  // Botón de pánico desde el bot: «el VPN no me funciona».
  r.post("/api/bot/panic", wrap(async (req, res) => {
    const b = req.body || {};
    const found = await payments.findClient(db, { client: who(req, b.telegram_id) });
    if (!found.client) return res.status(404).json({ error: "not_found" });
    const out = await require("../support/panic").report(db, cfg, found.client, b, { via: chan(req), fetchImpl });
    await audit(db, req, "panic_report", out.id, { source: chan(req), diagnosis: out.diagnosis });
    res.json(out);
  }));
  // Comprobante enviado por WhatsApp (foto o PDF): se guarda igual que el que se sube desde la web.
  r.post("/api/bot/orders/:id/proof", express.raw({ type: () => true, limit: proof.MAX_BYTES + 1024 }), wrap(async (req, res) => {
    const found = await payments.findClient(db, { client: who(req, req.query.telegram_id) });
    const p = await payments.getPayment(db, req.params.id);
    if (!found.client || !p || p.client_id !== found.client.id) return res.status(404).json({ error: "not_found" });
    if (!["pending", "verifying"].includes(payments.effectiveState(p))) return res.status(409).json({ error: "order_closed" });
    let file;
    try { file = await proof.save(db, p, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: "cliente" }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
    await db.collection("payments").updateOne({ id: p.id }, { $set: { evidence_file: file, updatedAt: new Date() } });
    if (p.state === "verifying") { // ya estaba en revisión: se vuelve a avisar con el archivo nuevo
      await require("../payments/review").afterReport(db, cfg, p.id, { fetchImpl });
      const x = await payments.getPayment(db, p.id);
      await adminNotify.enqueuePaymentReported(db, cfg, x, { again: true }).catch((e) => console.error("[notify]", e.message));
      emit("payment", { payment_id: x.id, client_id: x.client_id, action: "reported" });
    }
    await audit(db, req, "payment_proof", p.id, { source: chan(req), file: file.mime, size: file.size });
    res.json({ ok: true, file: { mime: file.mime, size: file.size } });
  }));

  return r;
}
module.exports = { botRouter };
