// Cliente de /api/bot para el bot de WhatsApp: el mismo que usa Telegram, con la cabecera X-Bot-Channel: whatsapp
// (el backend toma el campo telegram_id como número de WhatsApp) y las rutas propias del bot de WhatsApp.
const { createApi, ApiError } = require("../telegram/backend");

const digits = (v) => String(v || "").replace(/\D/g, "");

function createWaApi({ baseUrl, serviceKey, fetchImpl = fetch }) {
  const f = (url, o = {}) => fetchImpl(url, { ...o, headers: { ...(o.headers || {}), "x-bot-channel": "whatsapp" } });
  const api = createApi({ baseUrl, serviceKey, fetchImpl: f });
  const root = String(baseUrl || "").replace(/\/+$/, "");
  async function req(method, p, body, { raw, type } = {}) {
    const res = await f(root + p, { method, headers: { "x-service-key": serviceKey, ...(body ? { "content-type": raw ? type : "application/json" } : {}) }, body: body ? (raw ? body : JSON.stringify(body)) : undefined, signal: AbortSignal.timeout(30000) });
    let j = null; try { j = await res.json(); } catch { /* sin cuerpo */ }
    if (!res.ok) throw new ApiError(res.status, j);
    return j;
  }
  return {
    ...api,
    // La orden se hace a nombre de su WhatsApp (el bot de Telegram manda telegram_id).
    createOrder: (b) => api.createOrder({ ...b, source: "whatsapp", client: b.client ? { name: b.client.name, whatsapp: `+${digits(b.client.telegram_id)}` } : b.client }),
    // En la cola los números van como "+51…": el bot trabaja con solo dígitos.
    claim: async (channel, limit) => { const r = await api.claim(channel, limit); return { items: (r.items || []).map((it) => ({ ...it, to: digits(it.to) })) }; },
    waConfig: () => req("GET", "/api/bot/wa/config"),
    waState: (b) => req("POST", "/api/bot/wa/state", b),
    waInbound: (limit = 20) => req("POST", "/api/bot/wa/inbound/claim", { limit }),
    waReceipts: (ids, status) => req("POST", "/api/bot/wa/receipts", { ids, status }),
    waWindow: async (to) => (await req("GET", `/api/bot/wa/window?to=${digits(to)}`)).open,
    uploadProof: (orderId, wa, buf, mime) => req("POST", `/api/bot/orders/${encodeURIComponent(orderId)}/proof?telegram_id=${digits(wa)}`, buf, { raw: true, type: mime || "application/octet-stream" }),
  };
}
module.exports = { createWaApi };
