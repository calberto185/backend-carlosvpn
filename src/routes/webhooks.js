// Webhooks de las pasarelas. Se montan ANTES del parser JSON global porque CryptoBot firma el cuerpo exacto recibido.
// Sin clave configurada o con firma inválida no se confirma nada. Para evitar reintentos infinitos,
// las órdenes desconocidas o ya procesadas responden 200 sin hacer nada.
const express = require("express");
const gateways = require("../payments/gateways");
const payments = require("../payments/service");
const { audit } = require("../lib/audit");
const crypto = require("crypto");
const waSettings = require("../admin/whatsappSettings");
const { emit } = require("../lib/events");

// Mensaje de la API oficial de WhatsApp reducido a lo que usa el bot.
function waMessage(m) {
  const cut = (v, n) => String(v || "").slice(0, n);
  const out = { wamid: cut(m.id, 200), type: "other", text: "" };
  if (m.type === "text") return { ...out, type: "text", text: cut(m.text && m.text.body, 4096) };
  if (m.type === "interactive" && m.interactive) {
    const r = m.interactive.button_reply || m.interactive.list_reply || {};
    return { ...out, type: "reply", reply_id: cut(r.id, 200), text: cut(r.title, 100) };
  }
  if (m.type === "button" && m.button) return { ...out, type: "text", text: cut(m.button.text, 200) }; // botón de una plantilla
  if (["image", "document", "audio", "video", "sticker"].includes(m.type) && m[m.type]) {
    const x = m[m.type];
    return { ...out, type: m.type, media_id: cut(x.id, 200), mime: cut(x.mime_type, 100), filename: cut(x.filename, 200), text: cut(x.caption, 1024) };
  }
  return out;
}
const sigOk = (secret, raw, header) => {
  const want = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const got = String(header || "");
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
};

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const parse = (buf) => { try { return JSON.parse(buf.toString("utf8")); } catch { return null; } };
const closeTo = (got, want) => Number.isFinite(Number(got)) && Number(got) + 0.005 >= want; // nunca confirmar menos de lo cobrado

function webhooksRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const raw = express.raw({ type: () => true, limit: "100kb" });
  const ctx = (req) => ({ user: null, ip: req.ip });

  r.post("/api/webhooks/nowpayments", raw, wrap(async (req, res) => {
    const secret = cfg.nowpayments && cfg.nowpayments.ipnSecret;
    if (!secret) return res.status(503).json({ error: "not_configured" });
    const body = parse(req.body);
    if (!gateways.verifyNowPayments(secret, body, req.get("x-nowpayments-sig"))) return res.status(401).json({ error: "bad_signature" });
    // Solo "finished" es pago completo. partially_paid, confirming, etc. NO entregan el servicio.
    if (body.payment_status !== "finished") return res.json({ ok: true, ignored: body.payment_status });
    const p = await payments.getPayment(db, String(body.order_id || ""));
    if (!p || p.method_type !== "nowpayments") return res.json({ ok: true, ignored: "unknown_order" });
    if (String(body.price_currency || "").toLowerCase() !== "usd" || !closeTo(body.price_amount, p.amount)) {
      await audit(db, ctx(req), "payment_webhook_mismatch", p.id, { provider: "nowpayments", got: body.price_amount, want: p.amount });
      return res.json({ ok: true, ignored: "amount_mismatch" });
    }
    const out = await payments.confirmPayment(db, cfg, p.id, { by: "nowpayments", via: "nowpayments", gateway_ref: body.payment_id, fetchImpl });
    if (out.first) await audit(db, ctx(req), "payment_confirm", p.id, { via: "nowpayments", fulfillment: out.fulfillment.ok });
    res.json({ ok: true });
  }));

  r.post("/api/webhooks/cryptobot", raw, wrap(async (req, res) => {
    const token = cfg.cryptobot && cfg.cryptobot.token;
    if (!token) return res.status(503).json({ error: "not_configured" });
    if (!gateways.verifyCryptoBot(token, req.body, req.get("crypto-pay-api-signature"))) return res.status(401).json({ error: "bad_signature" });
    const body = parse(req.body);
    if (!body || body.update_type !== "invoice_paid") return res.json({ ok: true, ignored: true });
    const inv = body.payload || {};
    if (inv.status && inv.status !== "paid") return res.json({ ok: true, ignored: inv.status });
    const p = (await payments.getByGatewayRef(db, inv.invoice_id)) || null;
    if (!p || p.method_type !== "cryptobot" || String(inv.payload || "") !== p.id) return res.json({ ok: true, ignored: "unknown_order" });
    if (inv.fiat && (String(inv.fiat).toUpperCase() !== "USD" || !closeTo(inv.amount, p.amount))) {
      await audit(db, ctx(req), "payment_webhook_mismatch", p.id, { provider: "cryptobot", got: inv.amount, want: p.amount });
      return res.json({ ok: true, ignored: "amount_mismatch" });
    }
    const out = await payments.confirmPayment(db, cfg, p.id, { by: "cryptobot", via: "cryptobot", fetchImpl });
    if (out.first) await audit(db, ctx(req), "payment_confirm", p.id, { via: "cryptobot", fulfillment: out.fulfillment.ok });
    res.json({ ok: true });
  }));

  // --- Cryptomus, Binance Pay, Bybit Pay y Mercado Pago ---
  // No se confía en el contenido del aviso: solo dice qué orden mirar. El estado real se consulta a la pasarela con
  // nuestras claves (así un aviso falso no puede confirmar nada) y se confirma si está pagada por el importe correcto.
  const viaQuery = async (req, p, provider, extra) => {
    if (!p || p.method_type !== provider) return { ignored: "unknown_order" };
    if (!["pending", "verifying"].includes(p.state)) return { ignored: p.state };
    let st; try { st = await gateways.gatewayStatus(cfg, fetchImpl || fetch, p, extra); } catch (e) { return { error: e.message }; }
    if (!st.paid) return { ignored: st.raw_status };
    if (!st.ok_amount) { await audit(db, ctx(req), "payment_webhook_mismatch", p.id, { provider }); return { ignored: "amount_mismatch" }; }
    const out = await payments.confirmPayment(db, cfg, p.id, { by: provider, via: provider, gateway_ref: st.ref || undefined, fetchImpl });
    if (out.first) await audit(db, ctx(req), "payment_confirm", p.id, { via: provider, fulfillment: out.fulfillment.ok });
    return { ok: true };
  };
  r.post("/api/webhooks/cryptomus", raw, wrap(async (req, res) => {
    if (!(cfg.cryptomus && cfg.cryptomus.apiKey)) return res.status(503).json({ error: "not_configured" });
    const b = parse(req.body) || {};
    const p = await payments.getPayment(db, String(b.order_id || ""));
    res.json(await viaQuery(req, p, "cryptomus"));
  }));
  r.post("/api/webhooks/binancepay", raw, wrap(async (req, res) => {
    if (!(cfg.binancepay && cfg.binancepay.secret)) return res.status(503).json({ returnCode: "FAIL", returnMessage: "not_configured" });
    const b = parse(req.body) || {};
    let d = b.data; if (typeof d === "string") { try { d = JSON.parse(d); } catch { d = {}; } }
    const p = d && d.merchantTradeNo ? await payments.getByGatewayRef(db, String(d.merchantTradeNo)) : null;
    const out = await viaQuery(req, p, "binancepay");
    if (out.error) return res.status(502).json({ returnCode: "FAIL", returnMessage: "retry" }); // Binance reintenta
    res.json({ returnCode: "SUCCESS", returnMessage: null });
  }));
  // Bybit Pay: el aviso trae merchantTradeNo; se responde "success" en texto plano (si no, Bybit reintenta).
  const findKey = (o, k, depth = 0) => {
    if (!o || typeof o !== "object" || depth > 3) return "";
    if (o[k] !== undefined && o[k] !== null && typeof o[k] !== "object") return String(o[k]);
    for (const v of Object.values(o)) { const x = findKey(typeof v === "string" && v.startsWith("{") ? parse(Buffer.from(v)) : v, k, depth + 1); if (x) return x; }
    return "";
  };
  r.post("/api/webhooks/bybitpay", raw, wrap(async (req, res) => {
    if (!(cfg.bybitpay && cfg.bybitpay.secret)) return res.status(503).type("text/plain").send("not_configured");
    const tn = findKey(parse(req.body) || {}, "merchantTradeNo").slice(0, 64);
    const p = tn ? await payments.getByGatewayRef(db, tn) : null;
    const out = await viaQuery(req, p, "bybitpay");
    if (out.error) return res.status(502).type("text/plain").send("retry");
    res.type("text/plain").send("success");
  }));
  r.post("/api/webhooks/mercadopago", raw, wrap(async (req, res) => {
    if (!(cfg.mercadopago && cfg.mercadopago.accessToken)) return res.status(503).json({ error: "not_configured" });
    const b = parse(req.body) || {}, q = req.query || {};
    const type = String(b.type || b.topic || q.type || q.topic || "");
    const mpId = String((b.data && b.data.id) || q["data.id"] || q.id || "");
    if (type !== "payment" || !/^\d{1,20}$/.test(mpId)) return res.json({ ok: true, ignored: type || "no_type" });
    let mp; try { mp = await gateways.mercadoPagoLookup(cfg, fetchImpl || fetch, mpId); } catch (e) { return res.status(502).json({ error: e.message }); } // MP reintenta
    const p = mp && mp.external_reference ? await payments.getPayment(db, String(mp.external_reference)) : null;
    res.json(await viaQuery(req, p, "mercadopago", mpId));
  }));

  // --- WhatsApp (API oficial de Meta) ---
  // Meta verifica la URL con un GET (hub.verify_token = el token de verificación del panel) y luego envía los mensajes
  // por POST firmados con el App secret (X-Hub-Signature-256). Se guardan y el bot de WhatsApp los procesa.
  r.get("/api/webhooks/whatsapp", wrap(async (req, res) => {
    const w = await waSettings.webhookSecrets(db, cfg);
    const q = req.query;
    const tok = String(q["hub.verify_token"] || "");
    if (q["hub.mode"] === "subscribe" && w.verify_token && tok.length === w.verify_token.length && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(w.verify_token))) {
      return res.type("text/plain").send(String(q["hub.challenge"] || "").slice(0, 200));
    }
    res.status(403).json({ error: "forbidden" });
  }));
  r.post("/api/webhooks/whatsapp", express.raw({ type: () => true, limit: "1mb" }), wrap(async (req, res) => {
    const w = await waSettings.webhookSecrets(db, cfg);
    if (!w.app_secret) return res.status(503).json({ error: "not_configured" });
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!sigOk(w.app_secret, buf, req.get("x-hub-signature-256"))) return res.status(401).json({ error: "bad_signature" });
    const body = parse(buf);
    if (!w.active || !body || body.object !== "whatsapp_business_account") return res.json({ ok: true, ignored: true });
    let n = 0;
    for (const e of body.entry || []) for (const ch of e.changes || []) {
      const v = ch.value || {};
      if (w.phone_number_id && v.metadata && String(v.metadata.phone_number_id) !== w.phone_number_id) continue; // otro número de la misma cuenta
      // Entregado / leído (✓✓ en el chat de soporte). Leído solo llega si el cliente tiene activadas las confirmaciones de lectura.
      const rec = { delivered: [], read: [] };
      for (const st of v.statuses || []) if (rec[st.status]) rec[st.status].push(String(st.id));
      for (const k of ["delivered", "read"]) if (rec[k].length) await require("../admin/msgStatus").waReceipt(db, rec[k], k).catch((e) => console.error("[whatsapp] recibos:", e.message));
      for (const st of v.statuses || []) if (st.status === "failed") console.error("[whatsapp] no entregado a", String(st.recipient_id).slice(0, 4) + "…", (st.errors || []).map((x) => `${x.code} ${x.title}`).join("; ").slice(0, 200));
      const names = new Map((v.contacts || []).map((c) => [String(c.wa_id), String((c.profile && c.profile.name) || "").slice(0, 100)]));
      for (const m of v.messages || []) {
        const from = String(m.from || "").replace(/\D/g, "");
        if (!from || !m.id || await db.collection("wa_inbound").findOne({ id: String(m.id) })) continue; // Meta reintenta: sin duplicados
        const now = new Date();
        try { await db.collection("wa_inbound").insertOne({ id: String(m.id), from, name: names.get(from) || "", msg: waMessage(m), state: "pending", createdAt: now }); }
        catch (x) { if (x && x.code === 11000) continue; throw x; }
        if (await db.collection("wa_contacts").findOne({ id: from })) await db.collection("wa_contacts").updateOne({ id: from }, { $set: { last_in: now } }); // ventana de 24 h
        else await db.collection("wa_contacts").insertOne({ id: from, last_in: now });
        n++;
      }
    }
    if (n) emit("wa_inbound", { n });
    res.json({ ok: true });
  }));

  return r;
}
module.exports = { webhooksRouter, waMessage };
