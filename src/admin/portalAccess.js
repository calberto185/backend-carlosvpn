// Acceso web (área de clientes) creado desde el panel: el admin le da al cliente una clave temporal o un enlace
// para crear la suya, y se lo envía por Telegram, correo y/o WhatsApp en el momento.
const crypto = require("crypto");
const portal = require("../portal/service");
const msgs = require("../portal/messages");
const settings = require("./settings");
const access = require("./access");
const { emit } = require("../lib/events");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const MODES = ["password", "link"];
const CHANNELS = ["telegram", "email", "whatsapp"];
const WHY = { no_telegram: "El cliente no tiene Telegram (debe haber escrito al bot)", no_email: "El cliente no tiene correo", no_smtp: "El correo (SMTP) no está configurado en el servidor", no_whatsapp: "El cliente no tiene un número de WhatsApp válido" };

async function load(db, envCfg, clientId) {
  const client = await db.collection("clients").findOne({ id: clientId });
  if (!client) throw err("No existe ese cliente", "NOT_FOUND");
  return { client, cfg: settings.effective(envCfg, await settings.getGeneral(db)) };
}

// Estado del acceso web y por qué canales se le puede enviar.
async function info(db, envCfg, clientId) {
  const { client, cfg } = await load(db, envCfg, clientId);
  const ch = access.channels(cfg, client);
  return { ...portal.summary(client), mfa: require("../auth/mfa").isEnabled("client", client), portal_url: cfg.portalUrl, code_channel: (portal.codeChannel(cfg, client) || {}).channel || null,
    channels: Object.fromEntries(CHANNELS.map((k) => [k, { ok: ch[k].ok, reason: ch[k].reason || null }])) };
}

/**
 * Crea (o renueva) el acceso y lo envía.
 *  mode "password": clave escrita por el admin o generada; el cliente la cambia al entrar. Cierra sus sesiones.
 *  mode "link": enlace de un solo uso (24 h) para que el cliente cree su contraseña.
 * channels: ["telegram","email","whatsapp"] (WhatsApp devuelve el enlace wa.me con el mensaje listo).
 * Devuelve la clave UNA vez (no se guarda en claro en ninguna parte; la cola la borra al entregarla).
 */
async function grant(db, envCfg, clientId, { mode = "password", password = "", channels = [], lang, now = Date.now() } = {}) {
  if (!MODES.includes(mode)) throw err(`mode debe ser: ${MODES.join(" | ")}`);
  const list = [...new Set(Array.isArray(channels) ? channels : [])];
  if (list.some((c) => !CHANNELS.includes(c))) throw err(`channels: ${CHANNELS.join(", ")}`);
  const { client, cfg } = await load(db, envCfg, clientId);
  if (client.state === "bloqueado") throw err("El cliente está bloqueado");
  if (!portal.loginKeys(client).length) throw err("El cliente no tiene correo, teléfono ni Telegram con los que entrar");
  const ch = access.channels(cfg, client);
  const bad = list.filter((c) => !ch[c].ok);
  if (bad.length) throw err(bad.map((c) => WHY[ch[c].reason] || `${c}: no disponible`).join(". "));
  if (!cfg.portalUrl) throw err("Falta PORTAL_URL en el servidor");

  let pw = null, link = null;
  if (mode === "password") {
    pw = String(password || "").trim() || portal.genPassword();
    await portal.adminSetPassword(db, client, pw, { now });
  } else {
    const { token } = await portal.createSetupLink(db, client, { now, ttlMs: portal.ADMIN_LINK_TTL_MS });
    link = `${cfg.portalUrl}/activar#${token}`;
  }
  const logins = portal.loginKeys(client);
  const msg = msgs.accessMessage(cfg, { lang: lang || client.lang, logins, url: cfg.portalUrl, password: pw, link, hours: Math.round(portal.ADMIN_LINK_TTL_MS / 3600e3) });

  const sent = {};
  for (const c of list) {
    if (c === "whatsapp" && !envCfg.waBotEnabled) { sent.whatsapp = { wa_url: access.waLink(client.whatsapp, msg.text) }; continue; } // con el bot de WhatsApp activo se encola
    // Un acceso nuevo anula los envíos anteriores aún pendientes (llevarían una clave o un enlace que ya no vale).
    for (const o of await db.collection("outbox").find({ client_id: client.id, kind: "portal_access", channel: c, state: "pending" }).toArray()) {
      await db.collection("outbox").updateOne({ id: o.id, state: "pending" }, { $set: { state: "expired", text: "", html: "", error: "reemplazado", updatedAt: new Date(now) } });
    }
    const doc = { id: crypto.randomUUID(), key: `paccess|${client.id}|${c}|${now}`, kind: "portal_access", k: 0, channel: c, to: c === "whatsapp" ? String(ch[c].to).replace(/\D/g, "") : ch[c].to, lang: msg.lang,
      subject: msg.subject, text: msg.text, html: c === "email" ? msg.html : null, url: cfg.portalUrl, sub_id: null, client_id: client.id,
      state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
    await db.collection("outbox").insertOne(doc);
    emit("outbox", { channel: c });
    sent[c] = { queued: doc.id };
  }
  const fresh = await db.collection("clients").findOne({ id: client.id });
  return { mode, password: pw, link, logins: logins.map(msgs.show), portal_url: cfg.portalUrl, lang: msg.lang, message: msg.text, sent, status: portal.summary(fresh) };
}

// Cómo va cada envío (para ver en vivo «enviado» / «falló» en el panel).
async function deliveries(db, clientId, ids) {
  const want = new Set((ids || []).map(String));
  const rows = await db.collection("outbox").find({ client_id: clientId, kind: "portal_access" }).toArray();
  return rows.filter((o) => want.has(o.id)).map((o) => ({ id: o.id, channel: o.channel, state: o.state, error: o.error || "" }));
}

async function revokeSessions(db, envCfg, clientId) {
  const { client } = await load(db, envCfg, clientId);
  if (!client.portal || !client.portal.password_hash) throw err("El cliente no tiene acceso web");
  await portal.revokeAll(db, client);
}
async function unlock(db, envCfg, clientId) {
  const { client } = await load(db, envCfg, clientId);
  if (!client.portal) throw err("El cliente no tiene acceso web");
  await portal.unlock(db, client);
}
async function disable(db, envCfg, clientId) {
  const { client } = await load(db, envCfg, clientId);
  await portal.disable(db, client);
}

module.exports = { info, grant, deliveries, revokeSessions, unlock, disable, MODES, CHANNELS };
