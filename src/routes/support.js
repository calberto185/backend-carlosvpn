// Panel → Respuestas rápidas y Preguntas frecuentes (permiso "messages"), y su lectura pública (tienda) y para el bot.
const express = require("express");
const sup = require("../support");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { normalize } = require("../i18n");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};

function supportRouter({ db, cfg }) {
  const r = express.Router();
  const can = makeGuard(db);
  const act = (perm, fn, log) => [can("messages", perm), wrap(async (req, res) => {
    let out; try { out = await fn(req); } catch (e) { if (fail(res, e)) return; throw e; }
    if (log) await audit(db, req, log, req.params.id || (out && out.id) || "support");
    res.json(out);
  })];
  const who = (req) => (req.user && (req.user.email || req.user.id)) || null;

  r.get("/api/quick-replies", ...act("view", async () => ({ replies: await sup.listReplies(db) })));
  r.post("/api/quick-replies", ...act("create", (req) => sup.saveReply(db, req.body || {}, { by: who(req) }), "quick_reply_save"));
  r.put("/api/quick-replies/:id", ...act("update", (req) => sup.saveReply(db, { ...(req.body || {}), id: req.params.id }, { by: who(req) }), "quick_reply_save"));
  r.delete("/api/quick-replies/:id", ...act("delete", async (req) => { await sup.deleteReply(db, req.params.id); return { ok: true }; }, "quick_reply_delete"));
  // Texto listo para un cliente concreto (idioma y nombre).
  r.get("/api/quick-replies/:shortcut/render", ...act("view", async (req) => {
    const c = req.query.client_id ? await db.collection("clients").findOne({ id: String(req.query.client_id) }) : null;
    const text = await sup.render(db, req.params.shortcut, c); if (text === null) throw Object.assign(new Error("No existe ese atajo"), { code: "NOT_FOUND" });
    return { text };
  }));

  r.get("/api/faq", ...act("view", async () => ({ faq: await sup.listFaq(db) })));
  r.post("/api/faq", ...act("create", (req) => sup.saveFaq(db, req.body || {}), "faq_save"));
  r.put("/api/faq/:id", ...act("update", (req) => sup.saveFaq(db, { ...(req.body || {}), id: req.params.id }), "faq_save"));
  r.delete("/api/faq/:id", ...act("delete", async (req) => { await sup.deleteFaq(db, req.params.id); return { ok: true }; }, "faq_delete"));

  // Público (tienda) y para el bot (clave de servicio).
  r.get("/api/shop/faq", wrap(async (req, res) => { res.set("Cache-Control", "public, max-age=120"); res.json({ faq: await sup.publicFaq(db, normalize(req.query.lang) || cfg.defaultLocale) }); }));
  return r;
}

module.exports = { supportRouter };
