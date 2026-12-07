// Comprobantes de pago subidos desde la web (imagen o PDF). Se guardan en la base (colección payment_files):
// así entran en las copias de seguridad y no hace falta otro volumen. Se valida el tipo por su contenido
// (no por el nombre ni por lo que diga el navegador) y el tamaño.
const crypto = require("crypto");

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PER_PAYMENT = 3; // se guardan los últimos 3 de cada orden
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });

// Tipo real según los primeros bytes.
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: "image/png", ext: "png" };
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return { mime: "image/webp", ext: "webp" };
  if (buf.subarray(0, 5).toString("ascii") === "%PDF-") return { mime: "application/pdf", ext: "pdf" };
  return null;
}

async function save(db, payment, buf, { by = "cliente", now = Date.now() } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw err("empty");
  if (buf.length > MAX_BYTES) throw err("too_large");
  const t = sniff(buf);
  if (!t) throw err("bad_type");
  const doc = { id: crypto.randomUUID(), payment_id: payment.id, client_id: payment.client_id || null, mime: t.mime, ext: t.ext, size: buf.length,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"), data: buf, by, createdAt: new Date(now) };
  await db.collection("payment_files").insertOne(doc);
  const all = (await db.collection("payment_files").find({ payment_id: payment.id }).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  for (const old of all.slice(MAX_PER_PAYMENT)) await db.collection("payment_files").deleteOne({ id: old.id });
  return { id: doc.id, mime: doc.mime, ext: doc.ext, size: doc.size, sha256: doc.sha256, at: doc.createdAt };
}

// El último comprobante de una orden (con sus bytes). data puede venir como Binary de MongoDB.
async function latest(db, paymentId) {
  const all = (await db.collection("payment_files").find({ payment_id: paymentId }).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const f = all[0];
  if (!f) return null;
  const data = Buffer.isBuffer(f.data) ? f.data : f.data && f.data.buffer ? Buffer.from(f.data.buffer) : Buffer.from(f.data || []);
  return { ...f, data };
}

// Envía el archivo de forma segura: nunca se interpreta como página (nosniff + CSP sandbox); el PDF se descarga.
function send(res, f, name) {
  res.set({
    "Content-Type": f.mime, "Content-Length": String(f.data.length), "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Content-Disposition": `${f.mime === "application/pdf" ? "attachment" : "inline"}; filename="${name}.${f.ext}"`,
  });
  res.end(f.data);
}

// Un archivo concreto por su id (con sus bytes).
async function byId(db, fileId) {
  const f = fileId ? await db.collection("payment_files").findOne({ id: fileId }) : null;
  if (!f) return null;
  const data = Buffer.isBuffer(f.data) ? f.data : f.data && f.data.buffer ? Buffer.from(f.data.buffer) : Buffer.from(f.data || []);
  return { ...f, data };
}

module.exports = { sniff, save, latest, byId, send, MAX_BYTES };
