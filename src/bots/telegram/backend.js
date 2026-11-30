// Cliente de la API /api/bot del backend (clave de servicio en X-Service-Key).
class ApiError extends Error { constructor(status, body) { super((body && (body.message || body.error)) || `HTTP ${status}`); this.status = status; this.body = body; } }

function createApi({ baseUrl, serviceKey, fetchImpl = fetch }) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  async function req(method, path, body) {
    const res = await fetchImpl(base + path, { method, headers: { "x-service-key": serviceKey, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    let j = null; try { j = await res.json(); } catch { /* sin cuerpo */ }
    if (!res.ok) throw new ApiError(res.status, j);
    return j;
  }
  const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString();
  return {
    countries: () => req("GET", "/api/bot/countries"),
    catalog: (country, lang) => req("GET", `/api/bot/catalog?${qs({ country, lang })}`),
    subscriptions: (telegram_id, lang) => req("GET", `/api/bot/subscriptions?${qs({ telegram_id, lang })}`),
    link: (id, telegram_id) => req("GET", `/api/bot/subscriptions/${encodeURIComponent(id)}/link?${qs({ telegram_id })}`),
    createOrder: (b) => req("POST", "/api/bot/orders", b),
    order: (id, lang) => req("GET", `/api/bot/orders/${encodeURIComponent(id)}?${qs({ lang })}`),
    report: (id, b) => req("POST", `/api/bot/orders/${encodeURIComponent(id)}/report`, b),
    claim: (channel, limit = 20) => req("POST", "/api/bot/outbox/claim", { channel, limit }),
    ack: (id, b) => req("POST", `/api/bot/outbox/${encodeURIComponent(id)}/ack`, b),
  };
}
module.exports = { createApi, ApiError };
