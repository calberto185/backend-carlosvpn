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
  // Archivo con su tipo (comprobantes de pago subidos desde la web).
  async function file(path) {
    const res = await fetchImpl(base + path, { headers: { "x-service-key": serviceKey }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new ApiError(res.status, null);
    return { buf: Buffer.from(await res.arrayBuffer()), type: String(res.headers.get("content-type") || "").split(";")[0] };
  }
  async function bin(path) {
    const res = await fetchImpl(base + path, { headers: { "x-service-key": serviceKey }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new ApiError(res.status, null);
    return Buffer.from(await res.arrayBuffer());
  }
  const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString();
  return {
    countriesAll: () => req("GET", "/api/bot/countries/all"),
    register: (b) => req("POST", "/api/bot/register", b),
    payments: (telegram_id) => req("GET", `/api/bot/payments?${qs({ telegram_id })}`),
    qr: (id, telegram_id) => bin(`/api/bot/subscriptions/${encodeURIComponent(id)}/qr?${qs({ telegram_id })}`),
    message: (telegram_id, text, { only_chat, copy_from, tg_msg } = {}) => req("POST", "/api/bot/messages", { telegram_id, text, only_chat, copy_from, tg_msg }),
    portalLink: (telegram_id) => req("POST", "/api/bot/portal/link", { telegram_id }),
    clientChatClose: (telegram_id) => req("POST", "/api/bot/chats/close", { telegram_id }),
    adminConversations: (by, clientId) => req("GET", `/api/bot/admin/clients/${encodeURIComponent(clientId)}/conversations?${qs({ by })}`),
    adminConversation: (by, id) => req("GET", `/api/bot/admin/conversations/${encodeURIComponent(id)}?${qs({ by })}`),
    adminDeleteConversation: (by, id) => req("POST", `/api/bot/admin/conversations/${encodeURIComponent(id)}/delete`, { by }),
    adminDeleteMessage: (by, id) => req("POST", `/api/bot/admin/messages/${encodeURIComponent(id)}/delete`, { by }),
    adminChatOpen: (by, ref) => req("POST", "/api/bot/admin/chats", { by, ...ref }),
    adminChatClose: (by, client_id) => req("POST", "/api/bot/admin/chats/close", { by, client_id }),
    adminReply: (id, by, text) => req("POST", `/api/bot/admin/messages/${encodeURIComponent(id)}/reply`, { by, text }),
    adminClients: (by, filter, page, q) => req("GET", `/api/bot/admin/clients?${qs({ by, filter, page, q })}`),
    adminClient: (by, id) => req("GET", `/api/bot/admin/clients/${encodeURIComponent(id)}?${qs({ by })}`),
    adminSub: (by, id, action, days) => req("POST", `/api/bot/admin/subscriptions/${encodeURIComponent(id)}/${action}`, { by, days }),
    adminClientMsg: (by, id, text, { copy_from, tg_msg, in_chat } = {}) => req("POST", `/api/bot/admin/clients/${encodeURIComponent(id)}/message`, { by, text, copy_from, tg_msg, in_chat }),
    adminStats: (by) => req("GET", `/api/bot/admin/stats?${qs({ by })}`),
    countries: () => req("GET", "/api/bot/countries"),
    catalog: (country, lang) => req("GET", `/api/bot/catalog?${qs({ country, lang })}`),
    subscriptions: (telegram_id, lang) => req("GET", `/api/bot/subscriptions?${qs({ telegram_id, lang })}`),
    status: (telegram_id, lang, fresh) => req("GET", `/api/bot/status?${qs({ telegram_id, lang, fresh: fresh ? "1" : "" })}`),
    removeDevice: (id, telegram_id, hwid) => req("DELETE", `/api/bot/subscriptions/${encodeURIComponent(id)}/hwid/${encodeURIComponent(hwid)}?${qs({ telegram_id })}`),
    supportContact: (b) => req("POST", "/api/bot/support/contact", b),
    link: (id, telegram_id) => req("GET", `/api/bot/subscriptions/${encodeURIComponent(id)}/link?${qs({ telegram_id })}`),
    createOrder: (b) => req("POST", "/api/bot/orders", b),
    order: (id, lang) => req("GET", `/api/bot/orders/${encodeURIComponent(id)}?${qs({ lang })}`),
    report: (id, b) => req("POST", `/api/bot/orders/${encodeURIComponent(id)}/report`, b),
    panic: (b) => req("POST", "/api/bot/panic", b),
    trial: (b) => req("POST", "/api/bot/trial", b),
    adminPayments: (by) => req("GET", `/api/bot/admin/payments?${qs({ by })}`),
    adminConfirm: (id, by) => req("POST", `/api/bot/admin/payments/${encodeURIComponent(id)}/confirm`, { by }),
    adminReject: (id, by, reason) => req("POST", `/api/bot/admin/payments/${encodeURIComponent(id)}/reject`, { by, reason }),
    claim: (channel, limit = 20) => req("POST", "/api/bot/outbox/claim", { channel, limit }),
    paymentProof: (id) => file(`/api/bot/payments/${encodeURIComponent(id)}/proof`),
    // Perfil del bot pedido desde el panel (nombre, descripción, foto) y el resultado de aplicarlo.
    botProfile: (channel) => req("GET", `/api/bot/profile?${qs({ channel })}`),
    botProfileApplied: (b) => req("POST", "/api/bot/profile/applied", b),
    asset: (path) => bin(path),
    marketingOptOut: (telegram_id) => req("POST", "/api/bot/marketing/optout", { telegram_id }),
    checkCoupon: (telegram_id, code, plan_id) => req("POST", "/api/bot/coupon/check", { telegram_id, code, plan_id }),
    referral: (telegram_id, lang) => req("GET", `/api/bot/referral?telegram_id=${encodeURIComponent(telegram_id)}&lang=${encodeURIComponent(lang || "")}`),
    linkContact: (telegram_id, token, telegram_username) => req("POST", "/api/bot/contact-link", { telegram_id, token, telegram_username }),
    refAttach: (telegram_id, code) => req("POST", "/api/bot/referral/attach", { telegram_id, code }),
    faq: (lang) => req("GET", `/api/bot/faq?lang=${encodeURIComponent(lang || "")}`),
    quickReplies: () => req("GET", "/api/bot/quick-replies"),
    quickReply: (shortcut, clientId) => req("GET", `/api/bot/quick-replies/${encodeURIComponent(shortcut)}?client_id=${encodeURIComponent(clientId || "")}`),
    tgConfig: () => req("GET", "/api/bot/tg/config"),
    tgState: (b) => req("POST", "/api/bot/tg/state", b),
    ack: (id, b) => req("POST", `/api/bot/outbox/${encodeURIComponent(id)}/ack`, b),
  };
}
module.exports = { createApi, ApiError };
