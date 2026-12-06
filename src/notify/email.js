// Envío de correo por SMTP (nodemailer). Si SMTP no está configurado, los correos quedan en cola (y caducan a las 36 h).
const QRCode = require("qrcode");
const svc = require("./service");
const proof = require("../payments/proof");

const smtpReady = (cfg) => !!(cfg.smtp && cfg.smtp.host && cfg.smtp.from);
function makeTransport(cfg) {
  const nodemailer = require("nodemailer"); // carga perezosa: solo si hay SMTP
  const s = cfg.smtp;
  return nodemailer.createTransport({ host: s.host, port: s.port, secure: s.secure, auth: s.user ? { user: s.user, pass: s.pass } : undefined });
}

async function dispatchEmail(db, cfg, { transport } = {}) {
  if (!smtpReady(cfg) && !transport) return { skipped: true, sent: 0, failed: 0 };
  const tr = transport || makeTransport(cfg);
  const items = await svc.claim(db, { channel: "email", limit: 50 });
  let sent = 0, failed = 0;
  for (const it of items) {
    try {
      const mail = { from: cfg.smtp.from, to: it.to, subject: it.subject, text: it.text };
      // Acceso del cliente: versión HTML con el QR del enlace incrustado.
      if (it.html) Object.assign(mail, { html: it.html });
      if (it.html && it.url && it.html.includes("cid:qr")) mail.attachments = [{ filename: "qr.png", content: await QRCode.toBuffer(it.url, { width: 512, margin: 2 }), cid: "qr" }];
      // Promoción: baja en un clic desde el propio programa de correo (Gmail, Outlook…).
      if (it.kind === "promo" && it.meta && it.meta.unsub) mail.headers = { "List-Unsubscribe": `<${it.meta.unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
      // Aviso al admin: el comprobante del cliente adjunto.
      if (it.attach) { const f = await proof.latest(db, it.attach); if (f) mail.attachments = [{ filename: `comprobante-${String(it.attach).slice(0, 8)}.${f.ext}`, content: f.data, contentType: f.mime }]; }
      await tr.sendMail(mail);
      await svc.ack(db, it.id, { ok: true }); sent++;
    } catch (e) {
      const permanent = e && e.responseCode >= 500 && e.responseCode < 600; // 5xx: dirección rechazada; no se reintenta
      await svc.ack(db, it.id, { ok: false, error: e.message, permanent }); failed++;
    }
  }
  return { skipped: false, sent, failed };
}

// Correo en tiempo real: en cuanto algo entra en la cola de correo se envía (sin esperar al ciclo periódico).
// Agrupa los avisos de un mismo instante y nunca corre dos envíos a la vez.
// Siempre escucha: el SMTP se puede configurar desde el panel en cualquier momento (sin SMTP no hace nada).
function startEmailPump(db, cfg, bus, { delayMs = 1500 } = {}) {
  let timer = null, busy = false, again = false;
  const run = async () => {
    timer = null;
    if (busy) { again = true; return; }
    busy = true;
    try { if (smtpReady(cfg)) await dispatchEmail(db, cfg); } catch (e) { console.error("[correo]", e.message); }
    finally { busy = false; if (again) { again = false; schedule(); } }
  };
  const schedule = () => { if (!timer) { timer = setTimeout(run, delayMs); timer.unref && timer.unref(); } };
  const onEvent = (ev) => { if (ev.type === "outbox" && ev.channel === "email") schedule(); };
  bus.on("event", onEvent);
  return () => { bus.off("event", onEvent); if (timer) clearTimeout(timer); };
}

// Prueba desde el panel: comprueba la conexión y el acceso, y envía un correo. Devuelve el error tal cual (sin la contraseña).
async function testEmail(cfg, to, { transport } = {}) {
  if (!smtpReady(cfg)) throw Object.assign(new Error("Falta el servidor SMTP o el remitente"), { code: "VALIDATION" });
  const tr = transport || makeTransport(cfg);
  if (tr.verify) await tr.verify();
  await tr.sendMail({ from: cfg.smtp.from, to, subject: `✅ Prueba de correo — ${cfg.brandName || "Carlos VPN"}`, text: `Si recibiste este mensaje, el correo saliente de ${cfg.brandName || "Carlos VPN"} funciona.\n\nServidor: ${cfg.smtp.host}:${cfg.smtp.port}` });
}

module.exports = { dispatchEmail, smtpReady, startEmailPump, testEmail, makeTransport };
