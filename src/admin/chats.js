// Conversaciones directas admin ↔ cliente por el bot de Telegram. Cada conversación queda guardada (historial):
// un documento en "conversations" y sus mensajes en "messages" con conversation_id. Solo el admin puede borrarlas.
// Mientras está abierta, lo que escribe el admin le llega al cliente y lo que escribe el cliente le llega a ese admin.
// Se cierra desde cualquiera de los dos lados, o sola tras 24 h sin mensajes.
const crypto = require("crypto");

const IDLE_MS = 24 * 3600e3;
const ATTACH_MS = 24 * 3600e3; // al abrir, se suman al historial los mensajes sueltos del cliente de las últimas 24 h
const col = (db) => db.collection("conversations");
const alive = (c, now) => c && c.open && now - new Date(c.last_at).getTime() < IDLE_MS;

async function active(db, clientId, now = Date.now()) {
  const list = await col(db).find({ client_id: clientId, open: true }).toArray();
  return list.find((c) => alive(c, now)) || null;
}

// Abre una conversación nueva (o toma la abierta: si la llevaba otro admin, pasa a quien la abre ahora).
async function open(db, clientId, admin, now = Date.now()) {
  const at = new Date(now);
  const cur = await active(db, clientId, now);
  if (cur) {
    const taken_from = cur.admin !== String(admin) ? cur.admin : null;
    await col(db).updateOne({ id: cur.id }, { $set: { admin: String(admin), last_at: at } });
    return { conversation: { ...cur, admin: String(admin), last_at: at }, created: false, taken_from };
  }
  // Las abiertas pero inactivas se dan por cerradas.
  for (const c of await col(db).find({ client_id: clientId, open: true }).toArray()) await col(db).updateOne({ id: c.id }, { $set: { open: false, closed_at: at, closed_by: "inactividad" } });
  const doc = { id: crypto.randomUUID(), client_id: clientId, admin: String(admin), open: true, opened_at: at, last_at: at, out_count: 0, closed_at: null, closed_by: null };
  await col(db).insertOne(doc);
  const since = now - ATTACH_MS;
  for (const m of await db.collection("messages").find({ client_id: clientId, direction: "in" }).toArray()) {
    if (!m.conversation_id && new Date(m.createdAt).getTime() > since) await db.collection("messages").updateOne({ id: m.id }, { $set: { conversation_id: doc.id } });
  }
  return { conversation: doc, created: true, taken_from: null };
}

// by = Telegram ID del admin o "client". Devuelve la conversación cerrada (o null si no había ninguna abierta).
async function close(db, clientId, by, now = Date.now()) {
  const cur = await active(db, clientId, now);
  if (!cur) return null;
  await col(db).updateOne({ id: cur.id }, { $set: { open: false, closed_at: new Date(now), closed_by: String(by) } });
  return cur;
}

// Registra actividad. Devuelve { conversation, before } (before = mensajes del admin antes de este) o null sin conversación.
async function touch(db, clientId, { out = false } = {}, now = Date.now()) {
  const cur = await active(db, clientId, now);
  if (!cur) return null;
  const before = cur.out_count || 0;
  await col(db).updateOne({ id: cur.id }, { $set: { last_at: new Date(now), ...(out ? { out_count: before + 1 } : {}) } });
  return { conversation: cur, before };
}

// Copias del mensaje en Telegram (en el chat del cliente y en el del admin) para poder borrarlas también allí.
const refs = (m) => [m.tg_client, m.tg_admin].filter((x) => x && x.chat_id && x.message_id);

const list = async (db, clientId) => (await col(db).find({ client_id: clientId }).sort({ opened_at: -1 }).limit(20).toArray()).map(({ _id, ...c }) => c);
async function get(db, id) {
  const c = await col(db).findOne({ id });
  if (!c) return null;
  const messages = (await db.collection("messages").find({ conversation_id: id }).sort({ createdAt: 1 }).toArray())
    .map((m) => ({ id: m.id, direction: m.direction, text: m.text || "", media: !!m.media, by: m.by || null, at: m.createdAt }));
  const { _id, ...conversation } = c;
  return { conversation, messages };
}

// Borra un mensaje del historial. Devuelve sus copias en Telegram para que el bot las borre también.
async function removeMessage(db, id) {
  const m = await db.collection("messages").findOne({ id });
  if (!m) return null;
  await db.collection("messages").deleteOne({ id });
  return { client_id: m.client_id, conversation_id: m.conversation_id || null, telegram: refs(m) };
}
// Borra una conversación entera (y sus mensajes). Si estaba abierta, queda cerrada.
async function removeConversation(db, id) {
  const c = await col(db).findOne({ id });
  if (!c) return null;
  const msgs = await db.collection("messages").find({ conversation_id: id }).toArray();
  await db.collection("messages").deleteMany({ conversation_id: id });
  await col(db).deleteOne({ id });
  return { client_id: c.client_id, was_open: !!c.open, count: msgs.length, telegram: msgs.flatMap(refs) };
}

module.exports = { active, open, close, touch, list, get, removeMessage, removeConversation, IDLE_MS };
