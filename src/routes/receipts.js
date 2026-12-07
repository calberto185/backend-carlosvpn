// Comprobantes firmados: descarga en el panel (pagos y movimientos de Finanzas) y verificación pública (mivpn…/verificar).
const express = require("express");
const receipts = require("../receipts");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { createRateLimiter } = require("../lib/rateLimit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// Envía el PDF guardado (siempre el mismo archivo: su huella SHA-256 es la que se verifica).
async function sendPdf(db, res, r) {
  const buf = await receipts.file(db, r);
  if (!buf) return res.status(404).json({ error: "not_found" });
  res.set({ "Content-Type": "application/pdf", "Content-Length": String(buf.length), "Content-Disposition": `attachment; filename="comprobante-${r.number}.pdf"`,
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Receipt-Number": r.number, "X-Receipt-Status": r.status });
  res.end(buf);
}
const failOf = (res, e) => {
  if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found", message: e.message });
  if (e.code === "NOT_PAID" || e.code === "VOID") return res.status(409).json({ error: e.code.toLowerCase(), message: e.message });
  throw e;
};

function receiptsRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const allow = createRateLimiter({ perMinute: 30 });

  const download = (kind) => wrap(async (req, res) => {
    let rc; try { rc = await receipts.ensure(db, cfg, kind, req.params.id); } catch (e) { return failOf(res, e); }
    await audit(db, req, "receipt_download", rc.number, { kind, ref: req.params.id });
    await sendPdf(db, res, rc);
  });
  r.get("/api/receipts/payment/:id/pdf", requirePerm("payments", "view"), download("payment"));
  r.get("/api/receipts/proof/:id/pdf", requirePerm("payments", "view"), download("proof")); // constancia de recepción del comprobante
  r.get("/api/receipts/entry/:id/pdf", requirePerm("finance", "view"), download("entry"));

  // Pública (sin sesión): ¿es auténtico este comprobante? Solo un resumen, sin datos personales completos.
  r.get("/api/portal/receipts/verify/:code", wrap(async (req, res) => {
    if (!allow(`ip:${req.ip}`)) return res.status(429).json({ error: "rate_limited" });
    const out = await receipts.verify(db, cfg, req.params.code);
    if (!out) return res.status(404).json({ error: "not_found" });
    res.set("Cache-Control", "no-store");
    res.json(out);
  }));
  // Clave pública del sistema, para verificar la firma por cuenta propia (los datos firmados van dentro del PDF).
  r.get("/api/portal/receipts/key", wrap(async (_req, res) => { res.set("Cache-Control", "public, max-age=3600"); res.json(await receipts.publicKey(db, cfg)); }));
  return r;
}

module.exports = { receiptsRouter, sendPdf };
