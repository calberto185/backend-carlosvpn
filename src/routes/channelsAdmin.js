// Panel → Telegram y Panel → Correo: lo que antes solo se podía poner en el .env (token del bot, IDs de admins,
// servidor SMTP…). Permisos "settings/telegram" y "settings/email". Los secretos se escriben aquí pero nunca se devuelven.
const crypto = require("crypto");
const express = require("express");
const tgs = require("../admin/telegramSettings");
const mail = require("../admin/emailSettings");
const { testEmail } = require("../notify/email");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { emit } = require("../lib/events");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const bad = (res, e) => { if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; } return false; };

function channelsAdminRouter({ db, cfg, transport }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);

  // ---- Telegram ----
  const tgView = async () => { const st = tgs.getState(); return { settings: await tgs.adminView(db, cfg), state: { ...st, at: st.at ? new Date(st.at) : null } }; };
  r.get("/api/telegram-admin", requirePerm("settings/telegram", "view"), wrap(async (_req, res) => { res.json(await tgView()); }));
  r.put("/api/telegram-admin", requirePerm("settings/telegram", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    try { await tgs.save(db, cfg, b, { by: req.user && req.user.id }); } catch (e) { if (bad(res, e)) return; throw e; }
    await audit(db, req, "telegram_settings", "telegram", { token_changed: !!b.token || b.clear_token === true, admins: Array.isArray(b.admins) ? b.admins.length : undefined });
    res.json(await tgView());
  }));
  r.post("/api/telegram-admin/restart", requirePerm("settings/telegram", "update"), wrap(async (req, res) => {
    emit("tg_cmd", { cmd: "restart" }); await audit(db, req, "telegram_restart", "telegram"); res.json({ ok: true });
  }));
  r.post("/api/telegram-admin/test", requirePerm("settings/telegram", "update"), wrap(async (req, res) => {
    const to = String((req.body || {}).to || "").trim();
    if (!/^[1-9]\d{4,15}$/.test(to)) return res.status(400).json({ error: "ID de Telegram inválido (solo números; el bot te lo dice con /id)" });
    const now = new Date();
    const doc = { id: crypto.randomUUID(), key: `tgtest|${to}|${now.getTime()}`, kind: "plain", k: 0, channel: "telegram", to, lang: "es", subject: "",
      text: `✅ Prueba del bot de Telegram de ${cfg.brandName || "Carlos VPN"}. Si te llegó, el envío funciona.`, sub_id: null, client_id: null, state: "pending", attempts: 0, error: "", createdAt: now, updatedAt: now };
    await db.collection("outbox").insertOne(doc);
    emit("outbox", { channel: "telegram" });
    await audit(db, req, "telegram_test", "telegram");
    res.json({ queued: doc.id });
  }));
  r.get("/api/telegram-admin/test/:id", requirePerm("settings/telegram", "view"), wrap(async (req, res) => {
    const d = await db.collection("outbox").findOne({ id: req.params.id, kind: "plain", channel: "telegram" });
    if (!d) return res.status(404).json({ error: "not_found" });
    res.json({ state: d.state, error: d.error || "" });
  }));

  // ---- Correo (SMTP) ----
  r.get("/api/email-admin", requirePerm("settings/email", "view"), wrap(async (_req, res) => { res.json(await mail.adminView(db, cfg)); }));
  r.put("/api/email-admin", requirePerm("settings/email", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    let out;
    try { out = await mail.save(db, cfg, b, { by: req.user && req.user.id }); } catch (e) { if (bad(res, e)) return; throw e; }
    await audit(db, req, "email_settings", "email", { host: cfg.smtp.host, pass_changed: !!b.pass || b.clear_pass === true });
    res.json(out);
  }));
  // Envía un correo de prueba en el momento y devuelve el error del servidor si falla (para saber qué corregir).
  r.post("/api/email-admin/test", requirePerm("settings/email", "update"), wrap(async (req, res) => {
    const to = String((req.body || {}).to || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return res.status(400).json({ error: "Correo de destino inválido" });
    try { await testEmail(cfg, to, { transport }); }
    catch (e) { await audit(db, req, "email_test", "email", { ok: false }); return res.status(400).json({ error: String(e.message || e).replace(String(cfg.smtp.pass || "\u0000"), "***").slice(0, 300) }); }
    await audit(db, req, "email_test", "email", { ok: true });
    res.json({ ok: true });
  }));
  return r;
}

module.exports = { channelsAdminRouter };
