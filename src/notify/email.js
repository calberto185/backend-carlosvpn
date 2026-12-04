// Envío de correo por SMTP (nodemailer). Si SMTP no está configurado, los correos quedan en cola (y caducan a las 36 h).
const QRCode = require("qrcode");
const svc = require("./service");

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
      if (it.html && it.url) Object.assign(mail, { html: it.html, attachments: [{ filename: "qr.png", content: await QRCode.toBuffer(it.url, { width: 512, margin: 2 }), cid: "qr" }] });
      await tr.sendMail(mail);
      await svc.ack(db, it.id, { ok: true }); sent++;
    } catch (e) {
      const permanent = e && e.responseCode >= 500 && e.responseCode < 600; // 5xx: dirección rechazada; no se reintenta
      await svc.ack(db, it.id, { ok: false, error: e.message, permanent }); failed++;
    }
  }
  return { skipped: false, sent, failed };
}

module.exports = { dispatchEmail, smtpReady };
