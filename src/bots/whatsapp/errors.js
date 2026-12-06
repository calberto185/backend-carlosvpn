// Error de envío: blocked = no se reintenta (número sin WhatsApp, fuera de ventana sin plantilla…); retryAfter = segundos de espera.
class WaError extends Error { constructor(m, { code, blocked = false, retryAfter = 0 } = {}) { super(m); this.code = code; this.blocked = !!blocked; this.retryAfter = retryAfter; } }
module.exports = { WaError };
