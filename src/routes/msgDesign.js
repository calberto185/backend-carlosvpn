// Panel → ✉️ Mensajes (permiso "settings/brand"): diseño y firma de todos los mensajes, plantillas editables de los
// avisos (con historial y «restaurar el original»), imágenes, vista previa por canal y «enviarme una prueba».
// /api/msg-assets/<id> es público (lo descargan los programas de correo, Telegram y WhatsApp).
const express = require("express");
const crypto = require("crypto");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { emit } = require("../lib/events");
const rich = require("../messaging/rich");
const brandkit = require("../messaging/brandkit");
const emailTpl = require("../messaging/email");
const chat = require("../messaging/chat");
const tpl = require("../messaging/templates");
const assets = require("../messaging/assets");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const LANGS = tpl.LANGS;

function msgDesignRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const view = requirePerm("settings/brand", "view"), edit = requirePerm("settings/brand", "update");
  const fail = (res, e) => {
    if (e.code === "NOT_FOUND") return res.status(404).json({ error: e.message });
    if (e.code === "VALIDATION") return res.status(400).json({ error: e.message });
    throw e;
  };
  const by = (req) => (req.user && (req.user.username || req.user.id)) || null;
  const langOf = (v) => (LANGS.includes(v) ? v : cfg.defaultLocale || "es");

  // ---- Imágenes ----
  r.get("/api/msg-assets/:id", wrap(async (req, res) => {
    const a = /^[A-Za-z0-9_-]{6,40}$/.test(req.params.id) ? await assets.get(db, req.params.id) : null;
    if (!a) return res.status(404).json({ error: "not_found" });
    res.set({ "Content-Type": a.mime, "Content-Length": String(a.data.length), "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable", "Content-Security-Policy": "default-src 'none'; sandbox" });
    res.end(a.data);
  }));
  r.get("/api/msg-design/assets", view, wrap(async (_req, res) => res.json({ assets: await assets.list(db) })));
  r.post("/api/msg-design/assets", edit, express.raw({ type: () => true, limit: `${assets.MAX + 4096}b` }), wrap(async (req, res) => {
    try { const a = await assets.put(db, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: by(req), name: String(req.query.name || "") }); await audit(db, req, "msg_asset_upload", a.id, { size: a.size }); res.json(a); }
    catch (e) { fail(res, e); }
  }));

  // ---- Diseño y firma ----
  r.get("/api/msg-design/brand", view, wrap(async (_req, res) => res.json({ settings: await brandkit.get(db), langs: LANGS })));
  r.put("/api/msg-design/brand", edit, wrap(async (req, res) => {
    try { const s = await brandkit.save(db, req.body || {}); await audit(db, req, "msg_brand_update", null, {}); res.json({ settings: s }); } catch (e) { fail(res, e); }
  }));

  // ---- Plantillas ----
  r.get("/api/msg-design/templates", view, wrap(async (_req, res) => res.json({ templates: await tpl.list(db), langs: LANGS })));
  r.get("/api/msg-design/templates/:id/:lang", view, wrap(async (req, res) => { try { res.json(await tpl.getOne(db, req.params.id, req.params.lang)); } catch (e) { fail(res, e); } }));
  r.put("/api/msg-design/templates/:id/:lang", edit, wrap(async (req, res) => {
    try { const out = await tpl.save(db, req.params.id, req.params.lang, req.body || {}, { by: by(req) }); await audit(db, req, "msg_template_update", `${req.params.id}/${req.params.lang}`, {}); res.json(out); } catch (e) { fail(res, e); }
  }));
  // Sin versión: vuelve al texto original. Con { version: n }: vuelve a esa versión del historial.
  r.post("/api/msg-design/templates/:id/:lang/restore", edit, wrap(async (req, res) => {
    const v = (req.body || {}).version;
    try { const out = await tpl.restore(db, req.params.id, req.params.lang, { version: v == null ? null : Number(v), by: by(req) }); await audit(db, req, "msg_template_restore", `${req.params.id}/${req.params.lang}`, { version: v ?? "original" }); res.json(out); } catch (e) { fail(res, e); }
  }));

  // ---- Vista previa: cómo se ve en correo, Telegram y WhatsApp (con datos de ejemplo) ----
  r.post("/api/msg-design/preview", view, wrap(async (req, res) => {
    const b = req.body || {}, lang = langOf(b.lang);
    if (b.brand) { try { brandkit.merge(await brandkit.get(db), b.brand); } catch (e) { return fail(res, e); } } // solo valida: no se guarda
    const ctx = await brandkit.context(db, cfg, lang);
    if (b.brand) Object.assign(ctx, previewBrand(ctx, b.brand, lang));
    ctx.publicBase = ""; // en el panel las imágenes se ven por su propio dominio (/api/msg-assets/…)
    const body = tpl.sample(b.body && rich.isRich(b.body) ? rich.toRich(b.body) : b.body ? rich.toRich(rich.plainToHtml(b.body)) : "");
    const subject = rich.fill(String(b.subject || ""), tpl.SAMPLE);
    const mail = emailTpl.render(ctx, body, { subject, unsub: b.promo ? "https://mivpn.example/unsubscribe" : null });
    const logo = ctx.logo ? `data:${ctx.logo.mime};base64,${ctx.logo.data.toString("base64")}` : "";
    const it = (channel) => ({ channel, kind: b.promo ? "promo" : "notice", lang, text: body });
    res.json({
      email: { subject: subject || ctx.brand, html: logo ? mail.html.replace("cid:brandlogo", logo) : mail.html },
      telegram: await chat.format(db, cfg, it("telegram"), { ctx }), whatsapp: await chat.format(db, cfg, it("whatsapp"), { ctx }),
    });
  }));
  // Lo que aún no se guardó del diseño (para ver el cambio antes de guardarlo).
  const previewBrand = (ctx, s, lang) => {
    const out = {};
    if (s.sign_off && s.sign_off[lang]) out.sign_off = String(s.sign_off[lang]).split("{brand}").join(ctx.brand);
    if (s.footer && s.footer[lang]) out.footer = String(s.footer[lang]).split("{brand}").join(ctx.brand);
    if (Array.isArray(s.links)) out.links = s.links.filter((l) => l && l.label && /^(https?:|mailto:|tg:)/i.test(String(l.url || "")));
    if (/^#[0-9a-f]{6}$/i.test(String(s.color || ""))) out.color = s.color;
    if (s.show_logo === false) out.logo = null;
    if (s.chat_signature !== undefined) out.chat_signature = !!s.chat_signature;
    if (s.chat_image !== undefined) out.chat_image = !!s.chat_image;
    return out;
  };

  // ---- «Enviarme una prueba»: a los canales del admin (ADMIN_EMAIL, ADMIN_TELEGRAM_ID, ADMIN_WHATSAPP) ----
  r.post("/api/msg-design/test", edit, wrap(async (req, res) => {
    const b = req.body || {}, lang = langOf(b.lang);
    const body = tpl.sample(rich.toRich(b.body || ""));
    if (rich.toPlain(body).trim().length < 2) return res.status(400).json({ error: "El mensaje está vacío" });
    const want = Array.isArray(b.channels) && b.channels.length ? b.channels : ["email", "telegram", "whatsapp"];
    const to = [...(want.includes("email") ? (cfg.adminEmails || []).map((x) => ["email", x]) : []), ...(want.includes("telegram") ? (cfg.adminTelegramIds || []).map((x) => ["telegram", String(x)]) : []),
      ...(want.includes("whatsapp") && cfg.waBotEnabled ? (cfg.adminWhatsapp || []).map((x) => ["whatsapp", String(x).replace(/\D/g, "")]) : [])];
    if (!to.length) return res.status(400).json({ error: "No hay canales de admin configurados (correo, Telegram o WhatsApp del admin)" });
    const now = Date.now(), subject = `[PRUEBA] ${rich.fill(String(b.subject || ""), tpl.SAMPLE) || "Mensaje de prueba"}`;
    for (const [channel, addr] of to) {
      await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `msgtest|${channel}|${addr}|${now}`, kind: b.promo ? "promo" : "notice", k: 0, channel, to: addr, lang, subject, text: rich.prepend("🧪 PRUEBA", body),
        sub_id: null, client_id: null, meta: { test: true }, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) });
      emit("outbox", { channel });
    }
    await audit(db, req, "msg_test", null, { channels: [...new Set(to.map((x) => x[0]))] });
    res.json({ sent: to.map(([channel, addr]) => ({ channel, to: channel === "email" ? addr : `…${String(addr).slice(-4)}` })) });
  }));

  // ---- Perfil de los bots (Telegram y WhatsApp) ----
  const botProfile = require("../admin/botProfile");
  const botState = () => { const w = require("../admin/whatsappSettings").getState(); return { telegram: require("../admin/telegramSettings").getState(), whatsapp: { ...w, qr: undefined } }; };
  r.get("/api/msg-design/bot-profile", view, wrap(async (_req, res) => res.json({ profile: await botProfile.get(db), limits: botProfile.LIMITS, state: botState(),
    wa_provider: ((await db.collection("settings").findOne({ id: require("../admin/whatsappSettings").ID })) || {}).provider || "qr" })));
  r.put("/api/msg-design/bot-profile", edit, wrap(async (req, res) => {
    try { const p = await botProfile.save(db, req.body || {}); await audit(db, req, "bot_profile_update", null, { version: p.version }); res.json({ profile: p }); } catch (e) { fail(res, e); }
  }));

  return r;
}

module.exports = { msgDesignRouter };
