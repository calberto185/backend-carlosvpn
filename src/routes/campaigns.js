// Panel → Campañas (permiso "campaigns") y la baja de promociones (enlace del correo, botón de los bots).
const express = require("express");
const camps = require("../campaigns");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};

function campaignsRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const act = (perm, fn, log) => [requirePerm("campaigns", perm), wrap(async (req, res) => {
    let out; try { out = await fn(req); } catch (e) { if (fail(res, e)) return; throw e; }
    if (log) await audit(db, req, log, req.params.id || (out && out.id) || "campaign", { name: out && out.name });
    res.json(out);
  })];
  r.get("/api/campaigns", ...act("view", async () => ({ campaigns: await camps.list(db), channels: camps.CHANNELS, statuses: camps.STATUSES, sources: camps.SOURCES })));
  r.post("/api/campaigns", ...act("create", (req) => camps.create(db, req.body || {}, { by: req.user && req.user.id }), "campaign_create"));
  r.put("/api/campaigns/:id", ...act("update", (req) => camps.update(db, req.params.id, req.body || {}), "campaign_update"));
  r.delete("/api/campaigns/:id", ...act("delete", async (req) => { await camps.remove(db, req.params.id); return { ok: true }; }, "campaign_delete"));
  r.post("/api/campaigns/:id/duplicate", ...act("create", (req) => camps.duplicate(db, req.params.id, { by: req.user && req.user.id }), "campaign_create"));
  r.post("/api/campaigns/:id/preview", ...act("view", (req) => camps.preview(db, cfg, req.params.id)));
  r.post("/api/campaigns/:id/test", ...act("update", (req) => camps.test(db, cfg, req.params.id), "campaign_test"));
  r.post("/api/campaigns/:id/send", ...act("update", (req) => camps.launch(db, cfg, req.params.id), "campaign_send"));
  r.post("/api/campaigns/:id/cancel", ...act("update", (req) => camps.cancel(db, req.params.id), "campaign_cancel"));
  return r;
}

// Va antes del área de clientes: el enlace del correo (GET) y la baja en un clic de los programas de correo (POST)
// no llevan sesión ni cabecera CSRF; los protege el token firmado del enlace.
const PAGE = {
  es: ["Listo", "Ya no te enviaremos promociones. Seguirás recibiendo los avisos de tu servicio."], en: ["Done", "We won't send you promotions anymore. You'll still get your service notices."],
  ru: ["Готово", "Больше не будем присылать акции. Уведомления о сервисе продолжат приходить."], zh: ["完成", "我们不会再给你发送促销信息。你仍会收到服务通知。"],
  ar: ["تم", "لن نرسل لك عروضًا بعد الآن. ستظل تصلك إشعارات خدمتك."], hi: ["हो गया", "अब हम आपको प्रमोशन नहीं भेजेंगे। सेवा की सूचनाएँ मिलती रहेंगी।"], bn: ["হয়ে গেছে", "আর প্রচারমূলক বার্তা পাঠাব না। সেবার বার্তা পেতে থাকবেন।"],
};
function unsubRouter({ db, cfg }) {
  const r = express.Router();
  const handle = wrap(async (req, res) => {
    const id = String(req.query.c || ""), tok = String(req.query.t || "");
    const c = id && camps.checkUnsub(cfg, id, tok) ? await db.collection("clients").findOne({ id }) : null;
    if (!c) return res.status(400).type("text/plain").send("Enlace inválido");
    await camps.optOut(db, c.id, true, "email");
    await audit(db, { user: null, ip: req.ip }, "marketing_optout", c.id, { via: "email" });
    const [h, p] = PAGE[c.lang] || PAGE.es;
    res.set({ "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    res.type("html").send(`<!doctype html><html lang="${c.lang || "es"}"${c.lang === "ar" ? ' dir="rtl"' : ""}><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h}</title>
<body style="font-family:system-ui,Arial,sans-serif;background:#f3f4f6;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:32px;border-radius:12px;max-width:420px;text-align:center"><h1 style="margin:0 0 8px">✅ ${h}</h1><p style="color:#4b5563">${p}</p></div></body></html>`);
  });
  r.get("/api/portal/unsubscribe", handle);
  r.post("/api/portal/unsubscribe", handle);
  return r;
}

module.exports = { campaignsRouter, unsubRouter };
