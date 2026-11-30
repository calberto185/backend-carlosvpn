// Cliente mínimo de la API de Telegram (sin dependencias). El token nunca se escribe en logs ni en errores.
class TgError extends Error { constructor(m, { code, retryAfter, blocked } = {}) { super(m); this.code = code; this.retryAfter = retryAfter; this.blocked = !!blocked; } }

function createTg({ token, fetchImpl = fetch, timeoutMs = 40000 }) {
  if (!token) throw new Error("Falta TELEGRAM_BOT_TOKEN");
  async function call(method, params = {}, { timeout = timeoutMs } = {}) {
    let res;
    try {
      res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(timeout) });
    } catch (e) { throw new TgError(`Telegram ${method}: ${e.name === "TimeoutError" ? "tiempo agotado" : "sin conexión"}`); }
    let j = null; try { j = await res.json(); } catch { /* cuerpo no JSON */ }
    if (!j || !j.ok) {
      const code = (j && j.error_code) || res.status, desc = String((j && j.description) || "error").slice(0, 200);
      const blocked = code === 403 || (code === 400 && /chat not found|user is deactivated/i.test(desc));
      throw new TgError(`Telegram ${method} ${code}: ${desc}`, { code, retryAfter: j && j.parameters && j.parameters.retry_after, blocked });
    }
    return j.result;
  }
  return {
    call,
    getUpdates: (offset, timeoutSec = 30) => call("getUpdates", { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] }, { timeout: (timeoutSec + 10) * 1000 }),
    sendMessage: (chat_id, text, { rows, disablePreview = true } = {}) => call("sendMessage", { chat_id, text: String(text).slice(0, 4000), disable_web_page_preview: disablePreview, ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) }),
    answerCallback: (id) => call("answerCallbackQuery", { callback_query_id: id }).catch(() => {}),
    copyMessage: (chat_id, from_chat_id, message_id, caption) => call("copyMessage", { chat_id, from_chat_id, message_id, caption }),
  };
}
module.exports = { createTg, TgError };
