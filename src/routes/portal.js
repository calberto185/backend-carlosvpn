// API del área de clientes (mivpn.carlosvm.me): /api/portal/*. Solo para clientes; nada del panel de administración.
// Sesión en cookie HttpOnly + Secure + SameSite=Strict, solo para /api/portal. Las acciones que cambian algo exigen
// la cabecera X-Requested-With: carlosvpn-portal y, si el navegador manda Origin, que sea el mismo sitio (anti-CSRF).
const crypto = require("crypto");
const express = require("express");
const brandSvc = require("../admin/brand");
const shopSettings = require("../admin/shopSettings");
const mfa = require("../auth/mfa");
const { verifyPassword } = require("../lib/password");
const { assetHandler } = require("./brand");
const QRCode = require("qrcode");
const portal = require("../portal/service");
const signup = require("../portal/signup");
const catalog = require("../payments/catalog");
const proof = require("../payments/proof");
const payments = require("../payments/service");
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
const contacts = require("../portal/contacts");
const CONTACTS_OK = new Set(["GET /api/portal/me", "PATCH /api/portal/me", "POST /api/portal/password", "POST /api/portal/logout-all"]);
const MUST_CHANGE_OK = new Set(["GET /api/portal/me", "PATCH /api/portal/me", "POST /api/portal/password", "POST /api/portal/logout-all"]);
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
const maskEmail = (e) => { const [u, d] = String(e || "").split("@"); return d ? `${mask(u)}@${d}` : mask(e); };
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
      // Clave temporal del admin: hasta cambiarla solo se puede ver la cuenta, cambiar la clave y salir.
      if (s.client.portal.must_change && !MUST_CHANGE_OK.has(`${req.method} ${req.path}`)) return res.status(403).json({ error: "must_change_password" });
      // Datos de contacto obligatorios: hasta completarlos solo se puede ver la cuenta, completarlos y salir.
      if (!CONTACTS_OK.has(`${req.method} ${req.path}`) && !req.path.startsWith("/api/portal/contacts") && !(await contacts.isComplete(db, cfg, s.client))) return res.status(428).json({ error: "contacts_required" });
      next();
    } catch (e) { next(e); }
  };
  auth.apidoc = { kind: "client" }; // documentación de la API: exige sesión de cliente
  const mine = async (req, res) => {
    const s = await ops.getSubscriptionById(db, req.params.id);
    if (!s || s.client_id !== req.client.id || s.status === "revoked") { res.status(404).json({ error: "not_found" }); return null; }
    return s;
  };
  const startSession = (req, c, device_id) => portal.createSession(db, c, { ip: req.ip, ua: req.get("user-agent"), device_id });

  // Datos públicos para la pantalla de entrada (marca y enlaces del bot/soporte). Nada del cliente.
  r.get("/api/portal/info", wrap(async (req, res) => {
    const eff = settings.effective(cfg, await settings.getGeneral(db));
    const b = brandSvc.publicView(cfg, await brandSvc.get(db), normalize(req.query.lang) || normalize(String(req.get("accept-language") || "").slice(0, 2)) || "en", "/api/portal/brand");
    // Tema (panel → Tienda → Apariencia): el área de clientes se ve igual que la tienda.
    const shop = await shopSettings.get(db);
    const theme = { ...shop.theme, font_stack: shopSettings.FONTS[shop.font] || shopSettings.FONTS.system, font_url: shop.font === "custom" ? shopSettings.assetUrl(shop, "font")?.replace("/api/shop/assets/", "/api/portal/theme/") || null : null };
    res.json({ brand: b.name, slogan: b.slogan, logo_url: b.logo_url, favicon_url: b.favicon_url, theme, support_url: eff.supportUrl || "", bot_url: cfg.botUrl || "",
      signup: { email: signup.enabled(cfg), telegram: !!cfg.botUrl } });
  }));
  r.get("/api/portal/brand/assets/:kind", assetHandler(db));
  // Web instalable (PWA): nombre y logo de la Marca. En iPhone las notificaciones push solo funcionan con la web instalada.
  r.get("/api/portal/manifest.webmanifest", wrap(async (_req, res) => {
    let name = cfg.brandName || "VPN", icon = null;
    try { const b = await brandSvc.get(db); name = (b && b.name) || name; const a = await brandSvc.getAsset(db, "logo"); if (a) icon = a.mime; } catch { /* valores por defecto */ }
    res.set({ "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=3600" });
    res.end(JSON.stringify({ name, short_name: String(name).slice(0, 12), start_url: "/", scope: "/", display: "standalone", background_color: "#ffffff", theme_color: "#3b2f7a",
      icons: icon ? [{ src: "/api/portal/brand/assets/logo", sizes: "512x512", type: icon, purpose: "any" }] : [] }));
  }));
  // Notificaciones push: clave pública (para suscribirse) y alta/baja de este navegador.
  const pushAllow = createRateLimiter({ perMinute: 10 });
  r.get("/api/portal/push/key", wrap(async (_req, res) => res.json({ key: await require("../notify/push").publicKey(db, cfg) })));
  // Fuente propia del tema (la misma de la tienda), servida en este dominio.
  r.get("/api/portal/theme/:kind", wrap(async (req, res) => {
    const a = req.params.kind === "font" ? await shopSettings.getAsset(db, "font") : null;
    if (!a) return res.status(404).json({ error: "not_found" });
    res.set({ "Content-Type": a.mime, "Content-Length": String(a.data.length), "X-Content-Type-Options": "nosniff", "Cache-Control": req.query.v === a.v ? "public, max-age=31536000, immutable" : "public, max-age=300" });
    res.end(a.data);
  }));
  r.get("/api/portal/countries", wrap(async (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600");
    res.json({ countries: (await db.collection("countries").find({}).toArray()).map((c) => ({ code: c.code, name: c.name, native: c.native || "" })).sort((a, b) => a.name.localeCompare(b.name)) });
  }));

  // ---- Registro desde la web: la cuenta se crea solo al confirmar el correo con el código ----
  const signupAllow = createRateLimiter({ perMinute: 5 }); // además, un correo por dirección por minuto
  r.post("/api/portal/signup", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`) || !signupAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    let out;
    try { out = await signup.start(db, cfg, req.body, { ip: req.ip }); }
    catch (e) {
      if (e.code === "NO_CHANNEL") return res.status(503).json({ error: "signup_unavailable" });
      if (e.code === "TOO_MANY") return res.status(429).json({ error: "too_many", wait_s: e.wait_s });
      if (e.code === "VALIDATION") return res.status(400).json({ error: "invalid", field: ["name", "email", "country"].includes(e.message) ? e.message : "password", message: e.message });
      throw e;
    }
    res.json({ signup: out.id, sent_to: out.sent_to, ttl_s: Math.round(signup.TTL_MS / 1000), wait_s: out.wait_s });
  }));
  // «Reenviar código» (registro y «Olvidé mi contraseña»): ver portal/signup.js → resend.
  const resendFail = (res, e) => {
    if (e.code === "RESEND_WAIT") return res.status(429).json({ error: "resend_wait", wait_s: e.wait_s });
    if (e.code === "TOO_MANY") return res.status(429).json({ error: "too_many", wait_s: e.wait_s });
    if (e.code === "CODE_EXPIRED") return res.status(410).json({ error: "code_expired" });
    if (e.code === "NO_CHANNEL") return res.status(503).json({ error: "no_channel" });
    return null;
  };
  r.post("/api/portal/signup/resend", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`) || !signupAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    try { const out = await signup.resend(db, cfg, (req.body || {}).signup); res.json({ signup: out.id, sent_to: out.sent_to, ttl_s: Math.round(signup.TTL_MS / 1000), wait_s: out.wait_s, left: out.left }); }
    catch (e) { if (!resendFail(res, e)) throw e; }
  }));
  r.post("/api/portal/signup/verify", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    const b = req.body || {};
    let out;
    try { out = await signup.verify(db, cfg, b.signup, b.code, { ua: req.get("user-agent") }); }
    catch (e) {
      if (e.code === "BAD_CODE") return res.status(401).json({ error: "bad_code", left: e.left });
      if (e.code === "CODE_EXPIRED") return res.status(410).json({ error: "code_expired" });
      if (e.code === "BLOCKED") return res.status(403).json({ error: "blocked" });
      if (e.code === "NO_ACCOUNT") return res.status(404).json({ error: "no_account" });
      throw e;
    }
    const s = await startSession(req, out.client, out.device_id);
    await log(req, out.created ? "portal_signup" : "portal_password_set", out.client.id, { via: "email" });
    if (out.created && b.ref) await require("../promo").attach(db, out.client.id, b.ref).catch(() => null);
    if (out.created) await adminNotify.enqueueWebSignup(db, cfg, out.client);
    else await adminNotify.enqueuePortalNotice(db, cfg, out.client, "portal_password", { device: portal.deviceLabel(req.get("user-agent")) });
    res.set("Set-Cookie", [cookie(SESSION, s.token, s.max_age), cookie(DEVICE, out.device, Math.round(portal.DEVICE_TTL_MS / 1000))]);
    res.json({ ok: true, created: out.created });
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
    // Verificación en dos pasos (Google Authenticator): se pide el código de la app en cada inicio de sesión.
    if (mfa.isEnabled("client", c)) {
      const tk = await mfa.createTicket(db, "client", c.id);
      return res.json({ mfa: true, ticket: tk.ticket, ttl_s: tk.ttl_s });
    }
    const dev = portal.trustedDevice(c, readCookie(req, DEVICE));
    if (dev) {
      const s = await startSession(req, c, dev.id);
      await portal.setPortal(db, c, { devices: c.portal.devices.map((d) => (d.id === dev.id ? { ...d, last_used: new Date() } : d)) });
      await log(req, "portal_login", c.id, { device: dev.label });
      res.set("Set-Cookie", cookie(SESSION, s.token, s.max_age));
      return res.json({ ok: true });
    }
    // Sin Telegram ni correo para el código: entra solo con la contraseña (sin recordar el dispositivo).
    if (!portal.codeChannel(cfg, c)) {
      const s = await startSession(req, c, null);
      await log(req, "portal_login", c.id, { device: portal.deviceLabel(req.get("user-agent")), second_factor: "none" });
      await adminNotify.enqueuePortalNotice(db, cfg, c, "portal_login", { device: portal.deviceLabel(req.get("user-agent")) });
      res.set("Set-Cookie", cookie(SESSION, s.token, s.max_age));
      return res.json({ ok: true });
    }
    const ch = await portal.createChallenge(db, cfg, c, { ip: req.ip, ua: req.get("user-agent") });
    // A dónde llegó (enmascarado): «Telegram @pe***, WhatsApp •••777, p***@correo.com».
    const where = { telegram: () => `Telegram${c.telegram_username ? ` @${mask(c.telegram_username)}` : ""}`, whatsapp: () => `WhatsApp •••${String(c.whatsapp || "").replace(/\D/g, "").slice(-3)}`, email: () => maskEmail(c.email) };
    const sent_to = (ch.channels || [ch.channel]).map((k) => where[k]()).join(", ");
    res.json({ challenge: ch.id, channel: ch.channel, channels: ch.channels || [ch.channel], sent_to, ttl_s: Math.round(portal.CODE_TTL_MS / 1000), wait_s: 60 });
  }));
  // «Reenviar código» del inicio de sesión: código nuevo por los mismos canales (ver portal/service.js → resendChallenge).
  r.post("/api/portal/login/resend", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    try { const out = await portal.resendChallenge(db, cfg, (req.body || {}).challenge); res.json({ challenge: out.id, channels: out.channels, ttl_s: Math.round(portal.CODE_TTL_MS / 1000), wait_s: out.wait_s, left: out.left }); }
    catch (e) { if (!resendFail(res, e)) throw e; }
  }));
  r.post("/api/portal/login/mfa", wrap(async (req, res) => {
    if (!ipAllow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    const b = req.body || {};
    let out;
    try { out = await mfa.useTicket(db, cfg, "client", b.ticket, b.code); }
    catch (e) {
      if (e.code === "BAD_CODE") return res.status(401).json({ error: "bad_code", left: e.left });
      if (e.code === "TICKET_EXPIRED") return res.status(410).json({ error: "ticket_expired" });
      throw e;
    }
    const c = out.doc;
    if (!c || !c.portal || c.state === "bloqueado") return res.status(410).json({ error: "ticket_expired" });
    const ua = req.get("user-agent");
    const cookies = [];
    let dev = portal.trustedDevice(c, readCookie(req, DEVICE));
    if (dev) await portal.setPortal(db, c, { devices: c.portal.devices.map((d) => (d.id === dev.id ? { ...d, last_used: new Date() } : d)) });
    else { const t = await portal.trustDevice(db, c, { ua }); dev = { id: t.device_id }; cookies.push(cookie(DEVICE, t.device, Math.round(portal.DEVICE_TTL_MS / 1000))); }
    const s = await startSession(req, c, dev.id);
    await log(req, "portal_login", c.id, { device: portal.deviceLabel(ua), second_factor: out.method === "recovery" ? "mfa_recovery" : "mfa" });
    await adminNotify.enqueuePortalNotice(db, cfg, c, "portal_login", { device: portal.deviceLabel(ua) });
    res.set("Set-Cookie", [cookie(SESSION, s.token, s.max_age), ...cookies]);
    res.json({ ok: true });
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
      must_change: !!c.portal.must_change,
      contacts_complete: await contacts.isComplete(db, cfg, c),
      devices: (c.portal.devices || []).map((d) => ({ id: d.id, label: d.label, created_at: d.created_at, last_used: d.last_used, current: d.id === req.portalSession.device_id })),
      brand: brandSvc.nameFor(cfg, normalize(c.lang) || cfg.defaultLocale), support_url: st.supportUrl || "", bot_url: cfg.botUrl || "",
      session: { idle_minutes: Math.round(portal.SESSION_IDLE_MS / 60e3) },
      mfa: { enabled: mfa.isEnabled("client", c), recovery_left: mfa.recoveryLeft("client", c) },
    });
  }));
  r.patch("/api/portal/me", auth, wrap(async (req, res) => {
    const l = normalize((req.body || {}).lang);
    if (!l) return res.status(400).json({ error: "validation", message: `lang: ${LOCALES.join(", ")}` });
    await db.collection("clients").updateOne({ id: req.client.id }, { $set: { lang: l } });
    res.json({ lang: l });
  }));
  // ---- Datos de contacto obligatorios (ver portal/contacts.js) ----
  // Con QR de cada enlace (Telegram/WhatsApp): en la computadora se escanea con el celular. Se guardan los últimos en memoria.
  const qrCache = new Map();
  const qrOf = async (link) => {
    if (!qrCache.has(link)) { qrCache.set(link, await require("qrcode").toDataURL(link, { width: 220, margin: 1 })); if (qrCache.size > 300) qrCache.delete(qrCache.keys().next().value); }
    return qrCache.get(link);
  };
  r.get("/api/portal/contacts", auth, wrap(async (req, res) => {
    const st = await contacts.status(db, cfg, await db.collection("clients").findOne({ id: req.client.id }));
    for (const it of st.items) if (!it.have && it.link) it.qr = await qrOf(it.link);
    res.json(st);
  }));
  const cFail = (res, e) => (e.code === "TOO_MANY" ? res.status(429).json({ error: "too_many", wait_s: e.wait_s })
    : ["VALIDATION", "IN_USE", "USE_BOT", "BAD_CODE", "CODE_EXPIRED", "NOT_ALLOWED", "NEED_EMAIL"].includes(e.code) ? res.status(e.code === "IN_USE" ? 409 : 400).json({ error: e.code.toLowerCase(), message: e.message }) : null);
  r.post("/api/portal/contacts/email", auth, wrap(async (req, res) => {
    if (!loginAllow(`cemail:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    try { res.json(await contacts.emailStart(db, cfg, req.client, (req.body || {}).email)); } catch (e) { if (!cFail(res, e)) throw e; }
  }));
  r.post("/api/portal/contacts/email/verify", auth, wrap(async (req, res) => {
    if (!loginAllow(`cemailv:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    try { await contacts.emailVerify(db, req.client, (req.body || {}).code); await log(req, "portal_contact_email", req.client.id); res.json(await contacts.status(db, cfg, await db.collection("clients").findOne({ id: req.client.id }))); }
    catch (e) { if (!cFail(res, e)) throw e; }
  }));
  // «No uso Telegram ni WhatsApp»: solo correo (si la regla lo permite). on:false lo deshace.
  r.post("/api/portal/contacts/email-only", auth, wrap(async (req, res) => {
    const on = (req.body || {}).on !== false;
    try { await contacts.setEmailOnly(db, cfg, await db.collection("clients").findOne({ id: req.client.id }), on); await log(req, "portal_contact_email_only", req.client.id, { on }); res.json(await contacts.status(db, cfg, await db.collection("clients").findOne({ id: req.client.id }))); }
    catch (e) { if (!cFail(res, e)) throw e; }
  }));
  r.post("/api/portal/contacts/whatsapp", auth, wrap(async (req, res) => {
    try { await contacts.whatsappDirect(db, cfg, req.client, (req.body || {}).whatsapp); await log(req, "portal_contact_whatsapp", req.client.id); res.json(await contacts.status(db, cfg, await db.collection("clients").findOne({ id: req.client.id }))); }
    catch (e) { if (!cFail(res, e)) throw e; }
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
  // ---- Verificación en dos pasos (Google Authenticator) ----
  const fresh = (req) => db.collection("clients").findOne({ id: req.client.id });
  r.post("/api/portal/mfa/setup", auth, wrap(async (req, res) => {
    const c = await fresh(req);
    const account = c.email || (c.telegram_username ? `@${c.telegram_username}` : c.name || c.id.slice(0, 8));
    try { res.json(await mfa.setupStart(db, cfg, "client", c, { account, issuer: cfg.brandName || "VPN" })); }
    catch (e) { if (e.code === "MFA_ACTIVE") return res.status(409).json({ error: "mfa_active" }); throw e; }
  }));
  r.post("/api/portal/mfa/enable", auth, wrap(async (req, res) => {
    if (!loginAllow(`mfa:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    let out;
    try { out = await mfa.setupConfirm(db, cfg, "client", await fresh(req), (req.body || {}).code); }
    catch (e) { if (["BAD_CODE", "MFA_EXPIRED", "MFA_ACTIVE"].includes(e.code)) return res.status(400).json({ error: e.code.toLowerCase() }); throw e; }
    await log(req, "portal_mfa_enable", req.client.id);
    res.set("Cache-Control", "no-store");
    res.json(out);
  }));
  // Desactivar o renovar códigos: contraseña + código de la app (o uno de recuperación).
  const confirmBoth = async (req, res) => {
    if (!loginAllow(`mfa:${req.client.id}`)) { res.status(429).json({ error: "rate_limited" }); return null; }
    const b = req.body || {}, c = await fresh(req);
    // 400 (no 401): la sesión sigue abierta; 401 haría volver a la pantalla de entrada.
    if (!(await verifyPassword(String(b.password || ""), c.portal && c.portal.password_hash))) { res.status(400).json({ error: "invalid_password" }); return null; }
    if (!(await mfa.check(db, cfg, "client", c, b.code))) { res.status(400).json({ error: "bad_code" }); return null; }
    return c;
  };
  r.post("/api/portal/mfa/disable", auth, wrap(async (req, res) => {
    const c = await confirmBoth(req, res); if (!c) return;
    await mfa.disable(db, "client", c);
    await log(req, "portal_mfa_disable", c.id);
    res.json({ ok: true });
  }));
  r.post("/api/portal/mfa/recovery", auth, wrap(async (req, res) => {
    const c = await confirmBoth(req, res); if (!c) return;
    const out = await mfa.regenerate(db, "client", await fresh(req));
    await log(req, "portal_mfa_recovery", c.id);
    res.set("Cache-Control", "no-store");
    res.json(out);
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
    res.json({ url, qr: await QRCode.toDataURL(url, { width: 512, margin: 2 }), happ: `happ://add/${url}`, apps_url: `/apps#s=${s.sub_token}` });
  }));
  r.delete("/api/portal/subscriptions/:id/hwid/:hwid", auth, wrap(async (req, res) => {
    const s = await mine(req, res); if (!s) return;
    const removed = await status.removeDevice(db, cfg, s, String(req.params.hwid), { fetchImpl });
    if (!removed) return res.status(502).json({ error: "panel_error" });
    await log(req, "client_hwid_remove", s.id);
    res.json({ ok: true });
  }));

  // ---- Soporte: el mismo chat que el bot y el panel ----
  // ?seen=1: el cliente tiene el chat a la vista → lo del equipo queda leído (✓✓ azul para el admin).
  r.get("/api/portal/chat", auth, wrap(async (req, res) => {
    const msgStatus = require("../admin/msgStatus");
    if (req.query.seen === "1") await msgStatus.clientRead(db, req.client.id);
    const msgs = (await db.collection("messages").find({ client_id: req.client.id }).sort({ createdAt: -1 }).limit(200).toArray()).reverse();
    const conv = await chats.active(db, req.client.id);
    res.json({ open: !!conv, messages: msgs.map((m) => ({ id: m.id, direction: m.direction, text: m.text || "", media: !!m.media, at: m.createdAt, status: msgStatus.state(m) })) });
  }));
  r.post("/api/portal/chat", auth, wrap(async (req, res) => {
    const c = req.client;
    if (!chatAllow(`c:${c.id}`)) return res.status(429).json({ error: "rate_limited" });
    const text = String((req.body || {}).text || "").trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: "validation" });
    const conv = await chats.active(db, c.id);
    const msg = { id: crypto.randomUUID(), client_id: c.id, conversation_id: conv ? conv.id : null, direction: "in", channel: "web", text, media: false, read: false, createdAt: new Date() };
    await db.collection("messages").insertOne(msg);
    await require("../admin/msgStatus").clientRead(db, c.id, { upTo: msg.createdAt }); // si escribe, vio lo anterior
    emit("message", { client_id: c.id, conversation_id: msg.conversation_id, message_id: msg.id, direction: "in" });
    if (conv) {
      await chats.touch(db, c.id);
      // La lleva un admin por el bot: a él. Desde la web: además del panel, al equipo por Telegram y WhatsApp.
      if (adminNotify.adminTarget(conv.admin)) await adminNotify.enqueueChatIn(db, cfg, { ...msg, text: `🌐 ${text}` }, c, conv.admin);
      else await adminNotify.enqueueClientMessage(db, cfg, { ...msg, text: `🌐 ${text}` }, c);
    } else {
      let card = "";
      try { card = status.supportCard(await status.clientStatus(db, cfg, c, { fetchImpl }), { title: "📋 Datos del cliente (escribió desde la web)" }); } catch (e) { console.error("[portal] ficha:", e.message); }
      await adminNotify.enqueueClientMessage(db, cfg, msg, c, { card });
    }
    res.status(201).json({ id: msg.id, open: !!conv });
  }));
  // ---- Compra: el cliente elige el plan en la tienda (vpnshop) y paga aquí, con su cuenta ----
  const orderAllow = createRateLimiter({ perMinute: 10 });
  const langOfClient = (req) => normalize(req.query.lang) || normalize(req.client.lang) || cfg.defaultLocale;
  const myOrder = async (req, res) => {
    const p = await payments.getPayment(db, req.params.id);
    if (!p || p.client_id !== req.client.id) { res.status(404).json({ error: "not_found" }); return null; }
    return p;
  };
  r.get("/api/portal/shop/catalog", auth, wrap(async (req, res) => {
    const out = await catalog.catalogFor(db, cfg, req.query.country, langOfClient(req), { details: false });
    if (!out) return res.status(404).json({ error: "country_unavailable" });
    res.json(out);
  }));
  r.post("/api/portal/orders", auth, wrap(async (req, res) => {
    const c = req.client, b = req.body || {};
    if (!orderAllow(`c:${c.id}`)) return res.status(429).json({ error: "rate_limited" });
    const mode = ["new", "keep", "replace"].includes(b.renew_mode) ? b.renew_mode : "new";
    // La misma compra abierta en los últimos 30 min (doble clic, volver atrás): se reutiliza en vez de crear otra.
    const dup = (await payments.listPayments(db, { client_id: c.id, limit: 20 })).find((x) => ["pending", "verifying"].includes(x.state_effective) && x.plan_id === b.plan_id && x.method_id === b.method_id
      && (x.renew_mode || "new") === mode && (x.subscription_id || x.replaces_subscription_id || null) === (mode === "new" ? null : b.subscription_id || null) && Date.now() - new Date(x.createdAt).getTime() < 30 * 60e3);
    if (dup) return res.json({ order: await catalog.orderView(db, cfg, dup, langOfClient(req)), reused: true });
    const p = await payments.createOrder(db, cfg, { plan_id: b.plan_id, country: b.country, method_id: b.method_id, client_id: c.id, renew_mode: mode, subscription_id: mode === "new" ? undefined : b.subscription_id, lang: langOfClient(req), coupon: b.coupon }, { source: "web", fetchImpl, ip: req.ip, ua: req.get("user-agent") || "" });
    await log(req, "payment_create", p.id, { plan: p.plan_id, method: p.method_id });
    res.status(201).json({ order: await catalog.orderView(db, cfg, p, langOfClient(req)) });
  }));
  // ---- Cupones y referidos ----
  r.post("/api/portal/coupon/check", auth, wrap(async (req, res) => {
    const b = req.body || {}, promo = require("../promo");
    const code = String(b.code || "").trim().toUpperCase();
    const cp = promo.CODE.test(code) ? await db.collection("coupons").findOne({ code }) : null;
    const paid = (await db.collection("payments").find({ client_id: req.client.id, state: "paid" }).toArray()).length;
    const w = promo.why(cp, { client: req.client, plan_id: b.plan_id, mode: b.renew_mode || "new", currency: cp && cp.currency, now: Date.now(), paid_before: paid });
    if (w) return res.status(400).json({ error: "invalid", message: w });
    res.json({ code: cp.code, kind: cp.kind, value: cp.value, currency: cp.currency || null });
  }));
  r.get("/api/portal/push", auth, wrap(async (req, res) => res.json({ devices: await require("../notify/push").count(db, req.client.id) })));
  r.post("/api/portal/push/subscribe", auth, wrap(async (req, res) => {
    if (!pushAllow(`c:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    try { const out = await require("../notify/push").subscribe(db, req.client.id, (req.body || {}).subscription, { ua: req.get("user-agent") || "", lang: req.client.lang || "" }); await log(req, "push_subscribe", req.client.id); res.json(out); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
  }));
  r.post("/api/portal/push/unsubscribe", auth, wrap(async (req, res) => { await require("../notify/push").unsubscribe(db, req.client.id, (req.body || {}).endpoint); res.json({ ok: true }); }));
  r.post("/api/portal/push/test", auth, wrap(async (req, res) => {
    if (!pushAllow(`t:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    const lang = langOfClient(req);
    const T = { es: "¡Listo! Así te llegarán los avisos importantes.", en: "Done! This is how important notices will reach you.", ru: "Готово! Так будут приходить важные уведомления." };
    res.json(await require("../notify/push").sendToClient(db, cfg, req.client.id, { title: cfg.brandName || "VPN", body: T[lang] || T.en, url: "/avisos", tag: "test" }, { fetchImpl }));
  }));
  // Botón de pánico: «el VPN no me funciona». Diagnóstico al instante y aviso inmediato al admin.
  const panicAllow = createRateLimiter({ perMinute: 4 });
  r.post("/api/portal/panic", auth, wrap(async (req, res) => {
    if (!panicAllow(`c:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    const out = await require("../support/panic").report(db, cfg, req.client, req.body || {}, { via: "web", fetchImpl });
    await log(req, "panic_report", out.id, { diagnosis: out.diagnosis });
    res.json(out);
  }));
  // Prueba gratis: ¿puede pedirla? y pedirla (una sola vez; ver trial/index.js).
  r.get("/api/portal/trial", auth, wrap(async (req, res) => { const e = await require("../trial").eligibility(db, req.client, { via: "web" }); res.json({ ok: e.ok, reason: e.reason || null, days: e.days || null }); }));
  r.post("/api/portal/trial", auth, wrap(async (req, res) => {
    if (!panicAllow(`trial:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    try { const out = await require("../trial").claim(db, cfg, req.client, { via: "web", fetchImpl }); await log(req, "trial_claim", out.subscription.id); res.json({ subscription_id: out.subscription.id, url: out.url, days: out.days }); }
    catch (e) { if (e.code === "NOT_ELIGIBLE") return res.status(409).json({ error: e.message }); throw e; }
  }));
  r.get("/api/portal/panic", auth, wrap(async (req, res) => res.json({ reports: await require("../support/panic").mine(db, req.client.id) })));
  // Avisos de servicio: los activos (banner) y el historial reciente.
  r.get("/api/portal/notices", auth, wrap(async (req, res) => {
    const n = require("../notices");
    res.json({ active: await n.forClient(db, cfg, req.client), history: await n.historyFor(db, cfg, req.client) });
  }));
  r.get("/api/portal/referral", auth, wrap(async (req, res) => { res.json(await require("../promo").referralInfo(db, cfg, req.client.id, { lang: langOfClient(req) })); }));
  r.post("/api/portal/referral/attach", auth, wrap(async (req, res) => { res.json(await require("../promo").attach(db, req.client.id, (req.body || {}).code)); }));
  r.get("/api/portal/orders/:id/receipt", auth, wrap(async (req, res) => {
    const p = await db.collection("payments").findOne({ id: req.params.id });
    if (!p || p.client_id !== req.client.id) return res.status(404).json({ error: "not_found" });
    // ?kind=proof → constancia de recepción del comprobante (pago en revisión)
    let rc; try { rc = await require("../receipts").ensure(db, cfg, req.query.kind === "proof" ? "proof" : "payment", p.id); }
    catch (e) { if (e.code === "NOT_PAID") return res.status(409).json({ error: "not_paid" }); if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" }); throw e; }
    await log(req, "portal_receipt", rc.number);
    await require("./receipts").sendPdf(db, res, rc);
  }));
  r.get("/api/portal/orders/:id", auth, wrap(async (req, res) => {
    let p = await myOrder(req, res); if (!p) return;
    if ((await payments.syncGateway(db, cfg, p, { fetchImpl }))?.paid) p = await payments.getPayment(db, p.id);
    res.json({ order: await catalog.orderView(db, cfg, p, langOfClient(req)) });
  }));
  // Comprobante: el archivo va en el cuerpo tal cual (imagen JPG/PNG/WEBP o PDF, máx. 5 MB); la referencia, en ?reference=.
  r.post("/api/portal/orders/:id/proof", auth, express.raw({ type: () => true, limit: proof.MAX_BYTES + 1024 }), wrap(async (req, res) => {
    const p = await myOrder(req, res); if (!p) return;
    if (!orderAllow(`c:${req.client.id}`)) return res.status(429).json({ error: "rate_limited" });
    if (!["pending", "verifying"].includes(payments.effectiveState(p))) return res.status(409).json({ error: "order_closed" });
    let file;
    try { file = await proof.save(db, p, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: "cliente" }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
    const out = p.state === "verifying"
      // Ya estaba en revisión (cambió el archivo): se actualiza y se vuelve a avisar.
      ? await (async () => { await db.collection("payments").updateOne({ id: p.id }, { $set: { evidence_file: file, updatedAt: new Date() } }); await require("../payments/review").afterReport(db, cfg, p.id, { fetchImpl }); const x = await payments.getPayment(db, p.id); await adminNotify.enqueuePaymentReported(db, cfg, x, { again: true }).catch((e) => console.error("[notify]", e.message)); emit("payment", { payment_id: x.id, client_id: x.client_id, action: "reported" }); return x; })()
      : await payments.reportPayment(db, p.id, { reference: String(req.query.reference || "").slice(0, 200), evidence_file: file }, { clientId: req.client.id, cfg });
    await log(req, "payment_report", p.id, { file: file.mime, size: file.size });
    res.json({ order: await catalog.orderView(db, cfg, out, langOfClient(req)) });
  }));
  r.get("/api/portal/orders/:id/proof", auth, wrap(async (req, res) => {
    const p = await myOrder(req, res); if (!p) return;
    const f = await proof.latest(db, p.id);
    if (!f) return res.status(404).json({ error: "not_found" });
    proof.send(res, f, `comprobante-${p.id.slice(0, 8)}`);
  }));

  return r;
}

// Para el bot: enlace de un solo uso para crear/cambiar la contraseña del área de clientes.
async function setupLinkFor(db, cfg, client) {
  const { token, expires_at } = await portal.createSetupLink(db, client);
  return { url: `${cfg.portalUrl}/activar#${token}`, expires_at, portal_url: cfg.portalUrl, logins: portal.loginKeys(client), has_password: !!(client.portal && client.portal.password_hash) };
}

module.exports = { portalRouter, setupLinkFor, SESSION, DEVICE, CSRF, readCookie };
