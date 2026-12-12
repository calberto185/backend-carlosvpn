// Imágenes de los mensajes (las que se suben desde el editor del panel). Se sirven en /api/msg-assets/<id>:
// públicas (los programas de correo, Telegram y WhatsApp tienen que poder descargarlas) y sin datos del cliente.
const crypto = require("crypto");
const MAX = 1024 * 1024;
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
function sniff(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return "image/webp";
  if (buf.slice(0, 3).toString() === "GIF") return "image/gif";
  return null;
}
async function put(db, buf, { by = null, name = "" } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw err("Archivo vacío");
  if (buf.length > MAX) throw err("Imagen demasiado grande (máx. 1 MB)");
  const mime = sniff(buf);
  if (!mime) throw err("Formato no admitido: usa PNG, JPG, WEBP o GIF");
  const id = crypto.createHash("sha256").update(buf).digest("base64url").slice(0, 16); // la misma imagen no se guarda dos veces
  if (!(await db.collection("msg_assets").findOne({ id }))) await db.collection("msg_assets").insertOne({ id, mime, size: buf.length, data: buf, name: String(name || "").slice(0, 80), by, createdAt: new Date() });
  return { id, mime, size: buf.length, url: `/api/msg-assets/${id}` };
}
async function get(db, id) {
  const a = await db.collection("msg_assets").findOne({ id: String(id) });
  if (!a) return null;
  const data = Buffer.isBuffer(a.data) ? a.data : a.data && a.data.buffer ? Buffer.from(a.data.buffer) : Buffer.from(a.data || []);
  return { ...a, data };
}
async function list(db) { return (await db.collection("msg_assets").find({}).toArray()).map(({ id, mime, size, name, createdAt }) => ({ id, mime, size, name, createdAt, url: `/api/msg-assets/${id}` })).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)); }
module.exports = { put, get, list, MAX };
