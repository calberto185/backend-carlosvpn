// Bus de eventos en memoria del backend: las rutas avisan de lo que cambió y el servidor WebSocket lo reparte.
// Los eventos solo dicen QUÉ cambió (tipo e ids), nunca el contenido: quien lo recibe lo pide por la API,
// que vuelve a comprobar permisos. Así un socket nunca entrega datos que su usuario no podría ver.
const { EventEmitter } = require("events");

const bus = new EventEmitter();
bus.setMaxListeners(0);
const TYPES = new Set(["panic", "message", "conversation", "outbox", "payment", "wa_config", "wa_cmd", "wa_state", "wa_inbound", "tg_config", "tg_cmd", "tg_state", "monitor", "session", "bot_profile"]); // session: cerrar sesiones de mivpn al instante // wa_*: bot de WhatsApp

function emit(type, data = {}) {
  if (!TYPES.has(type)) throw new Error(`evento desconocido: ${type}`);
  const ev = { type, at: Date.now() };
  for (const k of ["client_id", "conversation_id", "message_id", "payment_id", "direction", "action", "channel", "cmd", "status", "ref"]) if (data[k] != null) ev[k] = String(data[k]);
  setImmediate(() => bus.emit("event", ev)); // nunca bloquea ni rompe la petición que lo genera
}
module.exports = { bus, emit, TYPES };
