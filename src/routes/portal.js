// API del área de clientes (mivpn.carlosvm.me): /api/portal/*. Solo para clientes; nada del panel de administración.
// Sesión en cookie HttpOnly + Secure + SameSite=Strict, solo para /api/portal. Las acciones que cambian algo exigen
// la cabecera X-Requested-With: carlosvpn-portal y, si el navegador manda Origin, que sea el mismo sitio (anti-CSRF).
const crypto = require("crypto");
const express = require("express");
const QRCode = require("qrcode");
const portal = require("../portal/service");
const status = require("../admin/clientStatus");
const chats = require("../admin/chats");
const settings = require("../admin/settings");
const adminNotify = require("../notify/admin");
const ops = require("../admin/ops");
const { createRateLimiter } = require("../lib/rateLimit");
const { audit } = require("../lib/audit");
const { emit } = require("../lib/events");
const { LOCALES, normalize } = require("../i18n");

const SESSION = "cvpn_portal";
const DEVICE = "cvpn_pdev";
const CSRF = "carlosvpn-portal";
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
const sameOrigin = (req) => {
  const o = req.get("origin");
  if (!o) return true;
  try { return new URL(o).host === String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim(); } catch { return false; }
};
const mask = (s) => { const x = String(s || ""); return x.length <= 3 ? `${x[0] || ""}***` : `${x.slice(0, 2)}***${x.slice(-1)}`; };

function portalRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const secure = String(cfg.portalUrl || "").startsWith("https://") ? "; Secure" : "";
  const cookie = (name, value, maxAge) => `${name}=${encodeURIComponent(value)}; HttpOnly${secure}; SameSite=Strict; Path=/api/portal; Max-Age=${maxAge}`;
  const ipAllow = createRateLimiter({ perMinute: 20 });
  const loginAllow = createRateLimiter({ perMinute: 8 });
  const chatAllow = createRateLimiter({ perMinute: 20 });
  // La bitácora del cliente no tiene usuario del panel: queda como origen "portal".
  const log = (req, action, target, meta = {}) => audit(db, { user: null, ip: req.ip }, action, target, { source: "portal", ua: String(req.get("user-agent") || "").slice(0, 120), ...meta });

  // Protección común: CSRF en lo que modifica y sin caché en ninguna respuesta.
  r.use("/api/portal", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (UNSAFE.has(req.method) && (req.get("x-requested-with") !== CSRF || !sameOrigin(req))) return res.status(403).json({ error: "csrf" });
    next();
  });
  // Exige sesión: deja el cliente en req.client.
  const auth = async (req, res, next) => {
    try {
      const s = await portal.clientFromSession(db, readCookie(req, SESSION));
      if (!s) { res.set("Set-Cookie", cookie(SESSION, "", 0)); return res.status(401).json({ error: "unauthorized" }); }
      req.client = s.client; req.portalSession = s.session;
      next();
    } catch (e) { next(e); }
  };
  const mine = async (req, res) => {
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!s || s.client_id !== req.client.id || s.status === "revoked") { res.status(404).json({ error: "not_found" }); return null; }
    return s;
  };
  const startSession = (req, c, device_id) => portal.createSession(db, c, { ip: req.ip, ua: req.get("user-agent"), device_id });

  // Datos públicos para la pantalla de entrada (marca y enlaces del bot/soporte). Nada del cliente.
  r.get("/api/portal/info", wrap(async (_req, res) => {
    const eff = settings.effective(cfg, await settings.getGeneral(db));
    res.json({ brand: settings.brandFor(eff.subTitle || cfg.brandName, "en") || cfg.brandName, support_url: eff.supportUrl || "", bot_url: cfg.botUrl || "" });
  }));

  // ---- Crear o cambiar la contraseña con el enlace del bot ----
  r.get("/api/portal/setup/:token", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    const info = await portal.setupInfo(db, req.params.token);
    if (!info) return res.status(404).json({ error: "invalid_token" });
    const c = info.client;
    res.json({ name: c.name, has_password: !!(c.portal && c.portal.password_hash), logins: portal.loginKeys(c).map((k, i) => ({ type: i === 0 && c.email ? "email" : /^\d+$/.test(k) ? "telegram_id" : "telegram", value: k })) });
  }));
  r.post("/api/portal/setup", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    const b = req.body || {};
    let out;
    try { out = await portal.completeSetup(db, b.token, b.password); }
    catch (e) { if (e.code === "INVALID_TOKEN") return res.status(404).json({ error: "invalid_token" }); throw e; }
    await log(req, "portal_password_set", out.client.id);
    await adminNotify.enqueuePortalNotice(db, cfg, out.client, "portal_password", { device: portal.deviceLabel(req.get("user-agent")) });
    res.set("Set-Cookie", [cookie(SESSION, "", 0), cookie(DEVICE, "", 0)]);
    res.json({ ok: true, logins: out.logins });
  }));

  // ---- Inicio de sesión: contraseña y, si el dispositivo es nuevo, código por Telegram ----
  r.post("/api/portal/login", wrap(async (req, res) => {
    const b = req.body || {};
    const key = crypto.createHash("sha256").update(String(b.login || "").trim().toLowerCase()).digest("hex").slice(0, 16);
    if (!ipAllow(`ip:${req.ip}`) || !loginAllow(`k:${key}`)) return res.status(429).json({ error: "rate_limited" });
    let c;
    try { c = await portal.checkCredentials(db, b.login, b.password); }
    catch (e) {
      if (e.code === "LOCKED") {
        if (e.justLocked && e.client) await adminNotify.enqueuePortalNotice(db, cfg, e.client, "portal_locked", { device: portal.deviceLabel(req.get("user-agent")) });
        await log(req, "portal_login_locked", e.client ? e.client.id : key);
        return res.status(423).json({ error: "locked", until: e.until });
      }
      if (e.code === "BLOCKED") return res.status(403).json({ error: "blocked" });
      if (e.code === "INVALID") { await log(req, "portal_login_failed", e.client ? e.client.id : key); return res.status(401).json({ error: "invalid_credentials" }); }
      throw e;
    }
    const dev = portal.trustedDevice(c, readCookie(req, DEVICE));
    if (dev) {
      const s = await startSession(req, c, dev.id);
      await portal.setPortal(db, c, { devices: c.portal.devices.map((d) => (d.id === dev.id ? { ...d, last_used: new Date() } : d)) });
      await log(req, "portal_login", c.id, { device: dev.label });
      res.set("Set-Cookie", cookie(SESSION, s.token, s.max_age));
      return res.json({ ok: true });
    }
    const ch = await portal.createChallenge(db, cfg, c, { ip: req.ip, ua: req.get("user-agent") });
    res.json({ challenge: ch.id, sent_to: c.telegram_username ? `@${mask(c.telegram_username)}` : "Telegram", ttl_s: Math.round(portal.CODE_TTL_MS / 1000) });
  }));
  r.post("/api/portal/verify", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    const b = req.body || {};
    let out;
    try { out = await portal.verifyChallenge(db, b.challenge, b.code, { ua: req.get("user-agent") }); }
    catch (e) {
      if (e.code === "BAD_CODE") return res.status(401).json({ error: "bad_code", left: e.left });
      if (e.code === "CODE_EXPIRED") return res.status(410).json({ error: "code_expired" });
      throw e;
    }
    const s = await startSession(req, out.client, out.device_id);
    await log(req, "portal_login", out.client.id, { device: portal.deviceLabel(req.get("user-agent")), new_device: true });
    await adminNotify.enqueuePortalNotice(db, cfg, out.client, "portal_login", { device: portal.deviceLabel(req.get("user-agent")) });
    res.set("Set-Cookie", [cookie(SESSION, s.token, s.max_age), cookie(DEVICE, out.device, Math.round(portal.DEVICE_TTL_MS / 1000))]);
    res.json({ ok: true });
  }));
  r.post("/api/portal/logout", wrap(async (req, res) => {
    const t = readCookie(req, SESSION);
    if (t) await portal.revoke(db, t);
    res.set("Set-Cookie", cookie(SESSION, "", 0));
    res.json({ ok: true });
  }));
  r.post("/api/portal/logout-all", auth, wrap(async (req, res) => {
    await portal.revokeAll(db, req.client);
    await log(req, "portal_logout_all", req.client.id);
    res.set("Set-Cookie", [cookie(SESSION, "", 0), cookie(DEVICE, "", 0)]);
    res.json({ ok: true });
  }));

  // ---- Cuenta ----
  r.get("/api/portal/me", auth, wrap(async (req, res) => {
    const c = req.client;
    const st = settings.effective(cfg, await settings.getGeneral(db));
    res.json({
      client: { name: c.name, email: c.email || "", telegram_username: c.telegram_username || "", country: c.country || "", lang: normalize(c.lang) || cfg.defaultLocale },
      logins: portal.loginKeys(c),
      password_set_at: c.portal.set_at,
      devices: (c.portal.devices || []).map((d) => ({ id: d.id, label: d.label, created_at: d.created_at, last_used: d.last_used, current: d.id === req.portalSession.device_id })),
      brand: st.subTitle || cfg.brandName, support_url: st.supportUrl || "", bot_url: cfg.botUrl || "",
      session: { idle_minutes: Math.round(portal.SESSION_IDLE_MS / 60e3) },
    });
  }));
  r.patch("/api/portal/me", auth, wrap(async (req, res) => {
    const l = normalize((req.body || {}).lang);
    if (!l) return res.status(400).json({ error: "validation", message: `lang: ${LOCALES.join(", ")}` });
    await db.collection("clients").updateOne({ id: req.client.id }, { $set: { lang: l } });
    res.json({ lang: l });
  }));
  r.post("/api/portal/password", auth, wrap(async (req, res) => {
    const b = req.body || {};
    try { await portal.changePassword(db, req.client, b.current, b.password); }
    catch (e) { if (e.code === "INVALID") return res.status(401).json({ error: "invalid_password" }); throw e; }
    // Las demás sesiones se cierran; esta sigue.
    for (const s of await db.collection("portal_sessions").find({ client_id: req.client.id }).toArray()) if (s.token_hash !== req.portalSession.token_hash) await db.collection("portal_sessions").deleteOne({ token_hash: s.token_hash });
    await log(req, "portal_password_change", req.client.id);
    await adminNotify.enqueuePortalNotice(db, cfg, req.client, "portal_password", { device: portal.deviceLabel(req.get("user-agent")) });
    res.json({ ok: true });
  }));
  r.delete("/api/portal/devices/:id", auth, wrap(async (req, res) => {
    const c = req.client;
    const devices = (c.portal.devices || []).filter((d) => d.id !== req.params.id);
    if (devices.length === (c.portal.devices || []).length) return res.status(404).json({ error: "not_found" });
    await portal.setPortal(db, c, { devices });
    for (const s of await db.collection("portal_sessions").find({ client_id: c.id }).toArray()) if (s.device_id === req.params.id) await db.collection("portal_sessions").deleteOne({ token_hash: s.token_hash });
    res.json({ ok: true, current: req.params.id === req.portalSession.device_id });
  }));

  // ---- Mi VPN: suscripciones con datos en vivo, pagos, enlace/QR y dispositivos ----
  r.get("/api/portal/status", auth, wrap(async (req, res) => {
    const st = await status.clientStatus(db, cfg, req.client, { lang: normalize(req.client.lang) || cfg.defaultLocale, fetchImpl, fresh: req.query.fresh === "1" });
    const eff = settings.effective(cfg, await settings.getGeneral(db));
    res.json({
      subscriptions: st.subscriptions.map((s) => ({ ...s, live: s.live && { ...s.live, devices: s.live.devices.map((d) => ({ id: d.hwid, platform: d.platform, os_version: d.os_version, model: d.model, created_at: d.created_at })) } })),
      payments: st.payments, pending_payments: st.pending_payments, apps: eff.apps || settings.appsOf(null),
    });
  }));
  r.get("/api/portal/subscriptions/:id/access", auth, wrap(async (req, res) => {
    const s = await mine(req, res); if (!s) return;
    const url = `${cfg.publicBaseUrl}/s/${s.sub_token}`;
    await log(req, "portal_view_link", s.id);
    res.json({ url, qr: await QRCode.toDataURL(url, { width: 512, margin: 2 }), happ: `happ://add/${url}` });
  }));
  r.delete("/api/portal/subscriptions/:id/hwid/:hwid", auth, wrap(async (req, res) => {
    const s = await mine(req, res); if (!s) return;
    const removed = await status.removeDevice(db, cfg, s, String(req.params.hwid), { fetchImpl });
    if (!removed) return res.status(502).json({ error: "panel_error" });
    await log(req, "client_hwid_remove", s.id);
    res.json({ ok: true });
  }));

  // ---- Soporte: el mismo chat que el bot y el panel ----
  r.get("/api/portal/chat", auth, wrap(async (req, res) => {
    const msgs = (await db.collection("messages").find({ client_id: req.client.id }).sort({ createdAt: -1 }).limit(200).toArray()).reverse();
    const conv = await chats.active(db, req.client.id);
    res.json({ open: !!conv, messages: msgs.map((m) => ({ id: m.id, direction: m.direction, text: m.text || "", media: !!m.media, at: m.createdAt })) });
  }));
  r.post("/api/portal/chat", auth, wrap(async (req, res) => {
    const c = req.client;
    if (!chatAllow(`c:${c.id}`)) return res.status(429).json({ error: "rate_limited" });
    const text = String((req.body || {}).text || "").trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: "validation" });
    const conv = await chats.active(db, c.id);
    const msg = { id: crypto.randomUUID(), client_id: c.id, conversation_id: conv ? conv.id : null, direction: "in", channel: "web", text, media: false, read: false, createdAt: new Date() };
    await db.collection("messages").insertOne(msg);
    emit("message", { client_id: c.id, conversation_id: msg.conversation_id, message_id: msg.id, direction: "in" });
    if (conv) {
      await chats.touch(db, c.id);
      if (/^\d+$/.test(String(conv.admin))) await adminNotify.enqueueChatIn(db, cfg, { ...msg, text: `🌐 ${text}` }, c, conv.admin);
    } else {
      let card = "";
      try { card = status.supportCard(await status.clientStatus(db, cfg, c, { fetchImpl }), { title: "📋 Datos del cliente (escribió desde la web)" }); } catch (e) { console.error("[portal] ficha:", e.message); }
      await adminNotify.enqueueClientMessage(db, cfg, msg, c, { card });
    }
    res.status(201).json({ id: msg.id, open: !!conv });
  }));
  return r;
}

// Para el bot: enlace de un solo uso para crear/cambiar la contraseña del área de clientes.
async function setupLinkFor(db, cfg, client) {
  const { token, expires_at } = await portal.createSetupLink(db, client);
  return { url: `${cfg.portalUrl}/activar#${token}`, expires_at, portal_url: cfg.portalUrl, logins: portal.loginKeys(client), has_password: !!(client.portal && client.portal.password_hash) };
}

module.exports = { portalRouter, setupLinkFor, SESSION, DEVICE, CSRF, readCookie };
