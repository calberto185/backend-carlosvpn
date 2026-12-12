// Avisos por Telegram y WhatsApp con acabado: formato (negrita, títulos, listas, enlaces), imagen arriba, botones con
// enlace y la firma de la marca al final. Se prepara en el backend al entregar la cola al bot (it.fmt) y el bot solo envía.
// Telegram: parse_mode HTML; si Telegram rechazara el formato, el bot manda `plain`.
// WhatsApp: *negrita*, _cursiva_; los botones con enlace se escriben como «🔗 Texto: enlace».
const rich = require("./rich");
const brandkit = require("./brandkit");

// Tipos que NO se tocan: conversaciones, códigos y datos de acceso (llevan su propio formato en el bot) y avisos al admin.
const SKIP = new Set(["tg_delete", "client_message", "client_chat_closed", "admin_chat_closed", "portal_code", "portal_login", "portal_locked", "portal_password", "portal_access"]);
const wants = (it) => it && (it.channel === "telegram" || it.channel === "whatsapp") && !SKIP.has(it.kind) && !String(it.kind || "").startsWith("admin") && typeof it.text === "string" && it.text;

async function format(db, cfg, it, { ctx } = {}) {
  if (!wants(it)) return null;
  const c = ctx || (await brandkit.context(db, cfg, it.lang));
  const abs = (u) => (String(u).startsWith("/") ? `${c.publicBase}${u}` : u);
  const sign = c.chat_signature ? c.sign_off : "";
  const src = rich.enhancePlain(it.text, c.brand); // aviso de texto plano: sin «Marca: » al inicio y el enlace final como botón
  if (it.channel === "telegram") {
    const r = rich.toTelegram(src);
    const text = [r.html, sign && `— <i>${rich.esc(sign)}</i>`].filter(Boolean).join("\n\n");
    return { mode: "html", text, plain: [rich.toPlain(src), sign && `— ${sign}`].filter(Boolean).join("\n\n"), photo: c.chat_image && r.images[0] ? abs(r.images[0]) : null, buttons: r.buttons };
  }
  const r = rich.toWhatsApp(src);
  const text = [r.text, sign && `_— ${sign}_`].filter(Boolean).join("\n\n");
  return { mode: "text", text, plain: text, photo: c.chat_image && r.images[0] ? abs(r.images[0]) : null, buttons: r.buttons };
}

// Para una tanda de la cola: el diseño se calcula una vez por idioma.
async function formatAll(db, cfg, items) {
  const ctxs = new Map();
  for (const it of items) {
    if (!wants(it)) continue;
    try {
      if (!ctxs.has(it.lang)) ctxs.set(it.lang, await brandkit.context(db, cfg, it.lang));
      it.fmt = await format(db, cfg, it, { ctx: ctxs.get(it.lang) });
    } catch (e) { console.error("[mensajes] formato:", e.message); } // sin formato: el bot manda el texto como siempre
  }
  return items;
}

module.exports = { format, formatAll, wants };
