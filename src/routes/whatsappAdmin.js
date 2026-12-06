// Panel → WhatsApp: configuración del bot de WhatsApp (modo QR o API oficial), estado en vivo y QR para vincular.
// Permiso "settings/whatsapp". Los secretos se escriben aquí pero nunca se devuelven.
const crypto = require("crypto");
const express = require("express");
const QRCode = require("qrcode");
const wa = require("../admin/whatsappSettings");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { emit } = require("../lib/events");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function whatsappAdminRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const view = async () => {
    const st = wa.getState();
    const qr = st.status === "qr" && st.qr ? await QRCode.toDataURL(st.qr, { width: 320, margin: 1 }).catch(() => "") : "";
    return { settings: await wa.adminView(db), link: await wa.waLink(db), state: { status: st.status, provider: st.provider, me: st.me, error: st.error, at: st.at ? new Date(st.at) : null, qr },
      webhook_url: `${String(cfg.publicBaseUrl || "").replace(/\/+$/, "")}/api/webhooks/whatsapp`, env_admins: cfg._envAdminWhatsapp || [] };
  };
  r.get("/api/whatsapp-admin", requirePerm("settings/whatsapp", "view"), wrap(async (_req, res) => { res.json(await view()); }));
  r.put("/api/whatsapp-admin", requirePerm("settings/whatsapp", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    try { await wa.save(db, cfg, b, { by: req.user && req.user.id }); }
    catch (e) { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); throw e; }
    const c = b.cloud || {};
    await audit(db, req, "whatsapp_settings", "whatsapp", { enabled: b.enabled, provider: b.provider, token_changed: !!c.access_token || c.clear_access_token === true, secret_changed: !!c.app_secret || c.clear_app_secret === true }); // sin los valores
    res.json(await view());
  }));
  // Órdenes al proceso del bot: desvincular el WhatsApp (pide un QR nuevo) o reconectar.
  for (const cmd of ["logout", "restart"]) {
    r.post(`/api/whatsapp-admin/${cmd}`, requirePerm("settings/whatsapp", "update"), wrap(async (req, res) => {
      emit("wa_cmd", { cmd });
      await audit(db, req, `whatsapp_${cmd}`, "whatsapp");
      res.json({ ok: true });
    }));
  }
  // Mensaje de prueba a un número (por la cola, como cualquier aviso).
  r.post("/api/whatsapp-admin/test", requirePerm("settings/whatsapp", "update"), wrap(async (req, res) => {
    const to = String((req.body || {}).to || "").replace(/\D/g, "");
    if (to.length < 7 || to.length > 15) return res.status(400).json({ error: "Número inválido (con código de país, ej. 51987654321)" });
    const now = new Date();
    const doc = { id: crypto.randomUUID(), key: `watest|${to}|${now.getTime()}`, kind: "plain", k: 0, channel: "whatsapp", to, lang: "es", subject: "",
      text: `✅ Prueba del bot de WhatsApp de ${cfg.brandName || "Carlos VPN"}. Si te llegó, el envío funciona.`, sub_id: null, client_id: null, state: "pending", attempts: 0, error: "", createdAt: now, updatedAt: now };
    await db.collection("outbox").insertOne(doc);
    emit("outbox", { channel: "whatsapp" });
    await audit(db, req, "whatsapp_test", "whatsapp", { to: `${to.slice(0, 4)}…` });
    res.json({ queued: doc.id });
  }));
  r.get("/api/whatsapp-admin/test/:id", requirePerm("settings/whatsapp", "view"), wrap(async (req, res) => {
    const d = await db.collection("outbox").findOne({ id: req.params.id, kind: "plain", channel: "whatsapp" });
    if (!d) return res.status(404).json({ error: "not_found" });
    res.json({ state: d.state, error: d.error || "" });
  }));
  return r;
}

module.exports = { whatsappAdminRouter };
