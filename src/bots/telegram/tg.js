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
    // rows = botones en el mensaje (inline). keyboard = teclado fijo bajo el chat (filas de textos o de {text, request_contact}). removeKeyboard lo quita.
    // parseMode "HTML": texto con formato (avisos con el diseño de la marca, ver messaging/chat.js).
    sendMessage: (chat_id, text, { rows, keyboard, removeKeyboard, disablePreview = true, parseMode } = {}) => call("sendMessage", { chat_id, text: String(text).slice(0, 4000), disable_web_page_preview: disablePreview, ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(rows ? { reply_markup: { inline_keyboard: rows } } : keyboard ? { reply_markup: { keyboard: keyboard.map((r) => r.map((b) => (typeof b === "string" ? { text: b } : b))), resize_keyboard: true, is_persistent: true } } : removeKeyboard ? { reply_markup: { remove_keyboard: true } } : {}) }),
    sendPhoto: async (chat_id, buffer, caption, rows, { type = "image/png", name = "qr.png", parseMode } = {}) => {
      const f = new FormData(); f.append("chat_id", String(chat_id)); f.append("photo", new Blob([buffer], { type }), name); if (caption) f.append("caption", String(caption).slice(0, 1000)); if (caption && parseMode) f.append("parse_mode", parseMode); if (rows) f.append("reply_markup", JSON.stringify({ inline_keyboard: rows }));
      let res; try { res = await fetchImpl(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: f, signal: AbortSignal.timeout(timeoutMs) }); } catch { throw new TgError("Telegram sendPhoto: sin conexión"); }
      const j = await res.json().catch(() => null); if (!j || !j.ok) throw new TgError(`Telegram sendPhoto ${(j && j.error_code) || res.status}`); return j.result;
    },
    sendDocument: async (chat_id, buffer, caption, rows, { type = "application/pdf", name = "archivo.pdf" } = {}) => {
      const f = new FormData(); f.append("chat_id", String(chat_id)); f.append("document", new Blob([buffer], { type }), name); if (caption) f.append("caption", String(caption).slice(0, 1000)); if (rows) f.append("reply_markup", JSON.stringify({ inline_keyboard: rows }));
      let res; try { res = await fetchImpl(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: f, signal: AbortSignal.timeout(timeoutMs) }); } catch { throw new TgError("Telegram sendDocument: sin conexión"); }
      const j = await res.json().catch(() => null); if (!j || !j.ok) throw new TgError(`Telegram sendDocument ${(j && j.error_code) || res.status}`); return j.result;
    },
    answerCallback: (id) => call("answerCallbackQuery", { callback_query_id: id }).catch(() => {}),
    // Foto de perfil del bot (JPG). setMyProfilePhoto: el archivo va adjunto (attach://foto).
    setProfilePhoto: async (buffer) => {
      const f = new FormData(); f.append("photo", JSON.stringify({ type: "static", photo: "attach://foto" })); f.append("foto", new Blob([buffer], { type: "image/jpeg" }), "foto.jpg");
      let res; try { res = await fetchImpl(`https://api.telegram.org/bot${token}/setMyProfilePhoto`, { method: "POST", body: f, signal: AbortSignal.timeout(timeoutMs) }); } catch { throw new TgError("Telegram setMyProfilePhoto: sin conexión"); }
      const j = await res.json().catch(() => null); if (!j || !j.ok) throw new TgError(`Telegram setMyProfilePhoto ${(j && j.error_code) || res.status}: ${(j && j.description) || ""}`.trim(), { code: j && j.error_code, retryAfter: j && j.parameters && j.parameters.retry_after }); return true;
    },
    copyMessage: (chat_id, from_chat_id, message_id, caption, rows) => call("copyMessage", { chat_id, from_chat_id, message_id, caption, ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) }),
    deleteMessage: (chat_id, message_id) => call("deleteMessage", { chat_id, message_id }),
    clearButtons: (chat_id, message_id) => call("editMessageReplyMarkup", { chat_id, message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {}),
  };
}
module.exports = { createTg, TgError };
