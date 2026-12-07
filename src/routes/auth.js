const express = require("express");
const { authenticate, createSession, revokeSession, setLanguage, publicUser } = require("../auth/service");
const { makeGuard, COOKIE } = require("../auth/middleware");
const mfa = require("../auth/mfa");
const account = require("../auth/account");
const { createRateLimiter } = require("../lib/rateLimit");
const { audit } = require("../lib/audit");
const { t } = require("../i18n");
const crypto = require("crypto");

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function authRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const loginAllow = createRateLimiter({ perMinute: 10 });
  const mailAllow = createRateLimiter({ perMinute: 5 });
  const codeAllow = createRateLimiter({ perMinute: 20 }); // paso del código: además, cada ticket admite solo 5 intentos
  const secure = cfg.publicBaseUrl.startsWith("https://") ? "; Secure" : "";
  const ttl = cfg.sessionTtlHours;
  const limited = (req, res) => res.status(429).json({ error: "rate_limited", message: t(req.locale, "auth.too_many_attempts") });

  // Abre la sesión. mode "cookie" (web): cookie HttpOnly, el token no llega al JavaScript.
  // mode "token" (bots, scripts): el token va en la respuesta y se envía como "Authorization: Bearer".
  async function issue(req, res, user, mode, extra = {}) {
    const s = await createSession(db, user, { ttlHours: ttl, meta: { ip: req.ip, ua: String(req.get("user-agent") || "").slice(0, 200) } });
    req.user = user;
    await audit(db, req, "login", user.id, extra);
    const body = { user: publicUser(user), expires_at: s.expires_at };
    if (mode === "token") return res.json({ ...body, token: s.token });
    res.set("Set-Cookie", `${COOKIE}=${encodeURIComponent(s.token)}; HttpOnly${secure}; SameSite=Strict; Path=/api; Max-Age=${Math.round(ttl * 3600)}`);
    res.json(body);
  }

  r.post("/api/auth/login", async (req, res, next) => {
    try {
      const { email, password, mode = "cookie" } = req.body || {};
      const emailKey = sha256(String(email || "").toLowerCase()).slice(0, 16);
      if (!loginAllow(`ip:${req.ip}`) || !loginAllow(`em:${emailKey}`)) return limited(req, res);
      const user = typeof email === "string" && typeof password === "string" ? await authenticate(db, email, password) : null;
      if (!user) {
        await audit(db, req, "login_failed", emailKey);
        return res.status(401).json({ error: "invalid_credentials", message: t(req.locale, "auth.invalid_credentials") });
      }
      // Con verificación en dos pasos: la contraseña fue correcta, falta el código de la app (ticket de 5 min).
      if (mfa.isEnabled("user", user)) {
        const tk = await mfa.createTicket(db, "user", user.id, { mode: mode === "token" ? "token" : "cookie" });
        return res.json({ mfa_required: true, ticket: tk.ticket, ttl_s: tk.ttl_s });
      }
      await issue(req, res, user, mode);
    } catch (e) { next(e); }
  });
  r.post("/api/auth/login/mfa", async (req, res, next) => {
    try {
      if (!codeAllow(`ip:${req.ip}`)) return limited(req, res);
      const b = req.body || {};
      let out;
      try { out = await mfa.useTicket(db, cfg, "user", b.ticket, b.code); }
      catch (e) {
        if (e.code === "BAD_CODE") return res.status(401).json({ error: "bad_code", left: e.left });
        if (e.code === "TICKET_EXPIRED") return res.status(410).json({ error: "ticket_expired" });
        throw e;
      }
      if (!out.doc || out.doc.status !== "active") return res.status(410).json({ error: "ticket_expired" });
      await issue(req, res, out.doc, out.data.mode, { second_factor: out.method });
    } catch (e) { next(e); }
  });

  r.post("/api/auth/logout", requirePerm(), async (req, res, next) => {
    try {
      await revokeSession(db, req.sessionToken);
      res.set("Set-Cookie", `${COOKIE}=; HttpOnly${secure}; SameSite=Strict; Path=/api; Max-Age=0`);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  r.get("/api/me", requirePerm(), (req, res) => res.json({ user: publicUser(req.user) }));

  r.patch("/api/me", requirePerm(), async (req, res, next) => {
    try {
      const language = await setLanguage(db, req.user.id, (req.body || {}).language);
      res.json({ user: { ...publicUser(req.user), language } });
    } catch (e) { next(e); }
  });

  // ---- ¿Olvidaste tu contraseña? (enlace por correo, 30 min, un solo uso) ----
  r.post("/api/auth/forgot", async (req, res, next) => {
    try {
      const email = String((req.body || {}).email || "").slice(0, 254);
      if (!mailAllow(`ip:${req.ip}`) || !mailAllow(`em:${sha256(email.toLowerCase()).slice(0, 16)}`)) return limited(req, res);
      const out = await account.requestReset(db, cfg, email, { ip: req.ip });
      if (out.sent) await audit(db, req, "password_reset_requested", sha256(email.toLowerCase()).slice(0, 16));
      res.json({ ok: true }); // siempre igual: no revela si el correo tiene cuenta
    } catch (e) { next(e); }
  });
  r.get("/api/auth/reset/:token", async (req, res, next) => {
    try {
      const x = await account.resetInfo(db, req.params.token);
      if (!x) return res.status(404).json({ error: "invalid_token" });
      res.json({ ok: true, email: x.u.email.replace(/^(.)[^@]*@/, "$1***@"), mfa: mfa.isEnabled("user", x.u) });
    } catch (e) { next(e); }
  });
  r.post("/api/auth/reset", async (req, res, next) => {
    try {
      if (!loginAllow(`ip:${req.ip}`)) return limited(req, res);
      const b = req.body || {};
      let u;
      try { u = await account.resetPassword(db, cfg, b.token, b.password); }
      catch (e) { if (e.code === "INVALID_TOKEN") return res.status(404).json({ error: "invalid_token" }); throw e; }
      req.user = u; await audit(db, req, "password_reset", u.id);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // ---- Mi cuenta: cambiar contraseña y verificación en dos pasos ----
  const me = async (req) => db.collection("users").findOne({ id: req.user.id });
  r.post("/api/auth/password", requirePerm(), async (req, res, next) => {
    try {
      if (!loginAllow(`pw:${req.user.id}`)) return limited(req, res);
      const b = req.body || {};
      try { await account.changePassword(db, cfg, req.user, b.current, b.password, { keepSessionHash: sha256(req.sessionToken) }); }
      catch (e) { if (e.code === "INVALID") return res.status(400).json({ error: "invalid_password" }); throw e; }
      await audit(db, req, "password_change", req.user.id);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  r.get("/api/auth/mfa", requirePerm(), async (req, res, next) => {
    try { const u = await me(req); res.json({ enabled: mfa.isEnabled("user", u), recovery_left: mfa.recoveryLeft("user", u) }); } catch (e) { next(e); }
  });
  r.post("/api/auth/mfa/setup", requirePerm(), async (req, res, next) => {
    try {
      const u = await me(req);
      try { res.json(await mfa.setupStart(db, cfg, "user", u, { account: u.email, issuer: `${cfg.brandName || "VPN"} Panel` })); }
      catch (e) { if (e.code === "MFA_ACTIVE") return res.status(409).json({ error: "mfa_active" }); throw e; }
    } catch (e) { next(e); }
  });
  r.post("/api/auth/mfa/enable", requirePerm(), async (req, res, next) => {
    try {
      if (!loginAllow(`mfa:${req.user.id}`)) return limited(req, res);
      const u = await me(req);
      let out;
      try { out = await mfa.setupConfirm(db, cfg, "user", u, (req.body || {}).code); }
      catch (e) { if (["BAD_CODE", "MFA_EXPIRED", "MFA_ACTIVE"].includes(e.code)) return res.status(400).json({ error: e.code.toLowerCase(), message: e.message }); throw e; }
      await audit(db, req, "mfa_enable", u.id);
      await account.mfaNotice(db, cfg, u, true);
      res.json(out);
    } catch (e) { next(e); }
  });
  // Desactivar o renovar los códigos de recuperación: contraseña + código actual (o uno de recuperación).
  const confirmBoth = async (req, res) => {
    if (!loginAllow(`mfa:${req.user.id}`)) { limited(req, res); return null; }
    const b = req.body || {}, u = await me(req);
    if (!(await account.checkPassword(db, u, b.password))) { res.status(400).json({ error: "invalid_password" }); return null; }
    if (!(await mfa.check(db, cfg, "user", u, b.code))) { res.status(400).json({ error: "bad_code" }); return null; }
    return u;
  };
  r.post("/api/auth/mfa/disable", requirePerm(), async (req, res, next) => {
    try {
      const u = await confirmBoth(req, res); if (!u) return;
      await mfa.disable(db, "user", u);
      await audit(db, req, "mfa_disable", u.id);
      await account.mfaNotice(db, cfg, u, false);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  r.post("/api/auth/mfa/recovery", requirePerm(), async (req, res, next) => {
    try {
      const u = await confirmBoth(req, res); if (!u) return;
      const out = await mfa.regenerate(db, "user", await me(req));
      await audit(db, req, "mfa_recovery_regenerated", u.id);
      res.json(out);
    } catch (e) { next(e); }
  });
  return r;
}
module.exports = { authRouter };
