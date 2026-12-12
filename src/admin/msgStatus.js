// Estado de los mensajes del chat de soporte, al estilo WhatsApp:
//   ✓  enviado (guardado)      ✓✓ entregado (le llegó)      ✓✓ azul: leído
// Mensajes del equipo al cliente (direction "out"):
//   - entregado: Telegram lo aceptó, WhatsApp confirmó la entrega en su teléfono, o el cliente abrió el chat en mivpn;
//   - leído: lo abrió en mivpn, WhatsApp avisó que lo leyó (si tiene activadas las confirmaciones de lectura),
//     o el cliente volvió a escribir (si escribe, vio lo anterior). Telegram no avisa a los bots cuándo se lee.
// Mensajes del cliente al equipo (direction "in"): entregados al guardarse (llegan a la bandeja y a los bots del equipo);
//   leídos cuando un admin abre el chat en el panel, toma la conversación en el bot o responde.
const { emit } = require("../lib/events");

const ping = (clientId, action) => { try { emit("message", { client_id: clientId, action }); } catch { /* sin tiempo real */ } };

// El equipo leyó lo que escribió el cliente.
async function adminRead(db, clientId, { now = new Date() } = {}) {
  const rows = await db.collection("messages").find({ client_id: clientId, direction: "in", read: false }).toArray();
  for (const m of rows) await db.collection("messages").updateOne({ id: m.id }, { $set: { read: true, read_at: now } });
  if (rows.length) ping(clientId, "read");
  return rows.length;
}
// El cliente leyó lo que le escribió el equipo (hasta `upTo`, si se sabe cuál).
async function clientRead(db, clientId, { upTo = null, now = new Date() } = {}) {
  const limit = upTo ? new Date(upTo).getTime() : Infinity;
  const rows = (await db.collection("messages").find({ client_id: clientId, direction: "out" }).toArray()).filter((m) => !m.read_at && new Date(m.createdAt).getTime() <= limit);
  for (const m of rows) await db.collection("messages").updateOne({ id: m.id }, { $set: { read_at: now, delivered_at: m.delivered_at || now } });
  if (rows.length) ping(clientId, "read");
  return rows.length;
}
async function delivered(db, msgId, { now = new Date() } = {}) {
  const m = await db.collection("messages").findOne({ id: msgId });
  if (!m || m.direction !== "out" || m.delivered_at) return false;
  await db.collection("messages").updateOne({ id: msgId }, { $set: { delivered_at: now } });
  ping(m.client_id, "delivered");
  return true;
}
// Confirmaciones de WhatsApp (por el id del mensaje en WhatsApp): "delivered" o "read".
async function waReceipt(db, ids, status, { now = new Date() } = {}) {
  const want = new Set((ids || []).map(String).filter(Boolean));
  if (!want.size) return 0;
  const rows = (await db.collection("messages").find({ direction: "out" }).toArray()).filter((m) => m.wa_client && want.has(String(m.wa_client.id)));
  let n = 0;
  for (const m of rows) {
    if (status === "read") { n += await clientRead(db, m.client_id, { upTo: m.createdAt, now }); }
    else if (await delivered(db, m.id, { now })) n++;
  }
  return n;
}
// Cómo se ve un mensaje (para el panel y mivpn): "sent" | "delivered" | "read".
function state(m) {
  if (m.direction === "out") return m.read_at ? "read" : m.delivered_at ? "delivered" : "sent";
  return m.read ? "read" : "delivered";
}

module.exports = { adminRead, clientRead, delivered, waReceipt, state };
