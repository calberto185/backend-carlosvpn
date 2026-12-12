// Traduce entre el bot (escrito para Telegram: botones, teclado fijo, callbacks) y WhatsApp.
//  - Salida: los botones se muestran como opciones numeradas (o, con la API oficial, como botones/lista nativos de WhatsApp).
//  - Entrada: «2» (o tocar la opción) se convierte en el botón 2; el resto llega al bot como un mensaje normal.
// Las opciones valen solo para el siguiente mensaje del usuario. Mientras alguien está en una conversación con soporte,
// un número suelto es texto para la otra persona: para elegir una opción se escribe «#2».
const { t, LANGS } = require("../telegram/strings");
const OPT_TTL_MS = 2 * 3600e3;
// Botones que solo aparecen durante una conversación con soporte: si están, un número suelto es texto.
const CHAT_LABELS = new Set([...LANGS.map((l) => t(l, "kb_endchat")), "❌ Cerrar comunicación con cliente"]);
const KEYCAP = ["0️⃣", "1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];
const HINT = { es: "Responde con el número de la opción · 0 = menú", en: "Reply with the option number · 0 = menu", ru: "Ответьте номером варианта · 0 = меню", zh: "请回复选项编号 · 0 = 菜单", ar: "أرسل رقم الخيار · 0 = القائمة", hi: "विकल्प की संख्या भेजें · 0 = मेनू", bn: "বিকল্পের নম্বর পাঠান · 0 = মেনু" };
const HINT_HASH = { es: "Para elegir una opción escribe # y el número (ej. #1)", en: "To pick an option type # and the number (e.g. #1)", ru: "Чтобы выбрать вариант, напишите # и номер (напр. #1)", zh: "选择选项请输入 # 加编号（如 #1）", ar: "لاختيار خيار اكتب # والرقم (مثال #1)", hi: "विकल्प चुनने के लिए # और संख्या लिखें (जैसे #1)", bn: "বিকল্প বেছে নিতে # ও নম্বর লিখুন (যেমন #1)" };
const LIST_BTN = { es: "Ver opciones", en: "Options", ru: "Варианты", zh: "选项", ar: "الخيارات", hi: "विकल्प", bn: "বিকল্প" };
const MEDIA = { image: "📷", document: "📄", audio: "🎤", video: "🎬", sticker: "🖼" };
const GREET = /^(hola|holi|buenas|buenos d[ií]as|buenas tardes|buenas noches|hi|hello|hey|start|inicio|men[uú]|меню|привет|здравствуйте|старт|你好|مرحبا|नमस्ते|হ্যালো)[\s!.¡¿?]*$/i;

// Idioma inicial según el prefijo del número (luego el cliente puede cambiarlo en el menú).
function langOf(digits, fallback) {
  const d = String(digits || "");
  const has = (list) => list.some((p) => d.startsWith(p));
  if (has(["7", "375", "380", "373", "374", "992", "993", "994", "995", "996", "998"])) return "ru";
  if (has(["34", "51", "52", "53", "54", "56", "57", "58", "591", "593", "595", "598", "502", "503", "504", "505", "506", "507", "240"])) return "es";
  if (has(["86"])) return "zh";
  if (has(["880"])) return "bn";
  if (has(["91"])) return "hi";
  if (has(["20", "212", "213", "216", "218", "249", "961", "962", "963", "964", "965", "966", "967", "968", "971", "973", "974"])) return "ar";
  if (has(["1", "44", "61", "64", "353"])) return "en";
  return fallback || "es";
}
const num = (n) => KEYCAP[n] || `${n}.`;

// Frase comparada sin mayúsculas, signos ni espacios: «Hola, quiero información…» = «hola quiero informacion».
const plain = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
function createTransport({ adapter = null, getSession = () => null, defaultLang = "es", log = console, greetings = [] } = {}) {
  const starts = new Set(greetings.map(plain).filter((x) => x.length >= 2));
  const opts = new Map(); // chat -> { list: [{ type: "cb"|"text", value }], at }
  const queues = new Map(); // chat -> promesa (los mensajes de una misma persona se procesan en orden)
  let seq = 1;
  const T = { adapter, onUpdate: null };
  const lang = (chat) => { const s = getSession(String(chat)); return (s && s.lang) || defaultLang; };
  // En conversación con soporte (admin escribiendo a un cliente, o cliente con el chat abierto) un número es texto.
  const needsHash = (chat) => { const s = getSession(String(chat)); return !!(s && (s.chat || (s.prof && s.prof.chatOpen))); };

  // ---- Salida (misma forma que el cliente de Telegram que usa el bot) ----
  async function sendMessage(chat, text, { rows, keyboard } = {}) {
    const to = String(chat), links = [], list = [];
    for (const row of rows || []) for (const b of row || []) {
      if (!b) continue;
      if (b.url) links.push(`🔗 ${b.text}: ${b.url}`);
      else if (b.callback_data && b.callback_data !== "rg:noop" && b.callback_data !== "ap:noop") list.push({ label: b.text, type: "cb", value: b.callback_data });
    }
    for (const row of keyboard || []) for (const b of row || []) {
      const label = typeof b === "string" ? b : b && b.text;
      if (!label || (b && b.request_contact)) continue; // el número ya se conoce
      list.push({ label, type: "text", value: label });
    }
    const body = [String(text || "").trim(), links.join("\n")].filter(Boolean).join("\n\n") || "…";
    if (!list.length) { const id = await T.adapter.sendText(to, body); return id ? { wa_id: id } : {}; }
    const L = lang(to), hash = needsHash(to) || list.some((o) => CHAT_LABELS.has(o.label));
    opts.set(to, { list, at: Date.now(), hash });
    if (T.adapter.interactive && !hash) {
      const sent = await T.adapter.sendInteractive(to, body, list.map((o, i) => ({ id: `o:${i + 1}`, title: o.label })), { button: LIST_BTN[L] || LIST_BTN.en });
      if (sent) return {};
    }
    const lines = list.map((o, i) => `${hash ? `#${i + 1}` : num(i + 1)} ${o.label}`);
    await T.adapter.sendText(to, `${body}\n\n${lines.join("\n")}\n\n_${(hash ? HINT_HASH : HINT)[L] || HINT.en}_`);
    return {};
  }
  async function sendFile(kind, chat, buf, caption, rows, { type, name } = {}) {
    const to = String(chat);
    if (kind === "image") await T.adapter.sendImage(to, buf, type || "image/png", rows ? "" : caption || "");
    else await T.adapter.sendDocument(to, buf, type || "application/pdf", name || "archivo.pdf", rows ? "" : caption || "");
    if (rows) await sendMessage(to, caption || "👆", { rows });
    return {};
  }
  const tg = {
    sendMessage,
    sendPhoto: (chat, buf, caption, rows, o) => sendFile("image", chat, buf, caption, rows, o),
    sendDocument: (chat, buf, caption, rows, o) => sendFile("document", chat, buf, caption, rows, o),
    // Un archivo que alguien mandó por Telegram no se puede reenviar por WhatsApp: se avisa con su texto.
    copyMessage: (chat, _fromChat, _id, caption, rows) => sendMessage(chat, `${caption ? `${caption}\n` : ""}📎 (archivo enviado por Telegram)`, { rows }),
    deleteMessage: async () => { throw new Error("WhatsApp: no se borran mensajes desde el bot"); },
    answerCallback: async () => {},
    clearButtons: async () => {},
    call: async () => ({}),
  };

  // ---- Entrada ----
  // ev = { from: "51987654321", name, text, reply_id, media: { kind, mime, filename, caption, fetch } }
  function toUpdate(ev) {
    const chat = String(ev.from), id = seq++;
    const from = { id: Number(chat), first_name: String(ev.name || "").slice(0, 60), username: "", language_code: langOf(chat, defaultLang), phone: `+${chat}`, is_bot: false };
    const cur = opts.get(chat);
    opts.delete(chat); // las opciones valen para un solo mensaje
    const pick = (n) => {
      if (n === 0) return { update_id: id, message: { message_id: id, chat: { id: chat, type: "private" }, from, text: "/menu" } };
      const o = cur && Date.now() - cur.at < OPT_TTL_MS && cur.list[n - 1];
      if (!o) return null;
      if (o.type === "cb") return { update_id: id, callback_query: { id: String(id), data: o.value, from, message: { message_id: id, chat: { id: chat } } } };
      return { update_id: id, message: { message_id: id, chat: { id: chat, type: "private" }, from, text: o.value } };
    };
    if (ev.reply_id) { const m = /^o:(\d{1,2})$/.exec(ev.reply_id); const u = m && pick(Number(m[1])); if (u) return u; }
    const text = String(ev.text || "").trim();
    if (!ev.media) {
      const hash = needsHash(chat) || !!(cur && cur.hash);
      const m = /^(#?)(\d{1,2})$/.exec(text);
      if (m && cur && (!hash || m[1])) { const u = pick(Number(m[2])); if (u) return u; }
      const lm = /\blink_([A-Za-z0-9]{6,20})\b/.exec(text); // «VINCULAR link_XXXX» desde mivpn (vincular su WhatsApp)
      if (!hash && lm) return { update_id: id, message: { message_id: id, chat: { id: chat, type: "private" }, from, text: `/start link_${lm[1]}` } };
      const rm = /(?:^|[\s(])ref[_\s:-]?([A-Za-z0-9]{4,12})\b/i.exec(text); // «Hola ref_ABC123» del enlace de invitación
      if (!hash && rm) return { update_id: id, message: { message_id: id, chat: { id: chat, type: "private" }, from, text: `/start ref_${rm[1]}` } };
      if (!hash && (GREET.test(text) || starts.has(plain(text)))) return { update_id: id, message: { message_id: id, chat: { id: chat, type: "private" }, from, text: "/start" } };
      return { update_id: id, message: { message_id: id, chat: { id: chat, type: "private" }, from, text } };
    }
    const md = ev.media, caption = String(md.caption || "").trim();
    const msg = { message_id: id, chat: { id: chat, type: "private" }, from, text: caption || `${MEDIA[md.kind] || "📎"} ${md.kind}`, caption, wa_media: md };
    if (md.kind === "image") msg.photo = true;
    else if (md.kind === "document") msg.document = true;
    return { update_id: id, message: msg };
  }
  function handle(ev) {
    const chat = String(ev.from);
    const prev = queues.get(chat) || Promise.resolve();
    const next = prev.then(async () => {
      const u = toUpdate(ev);
      if (u && T.onUpdate) await T.onUpdate(u);
    }).catch((e) => log.error("[wa] entrada:", e.message));
    queues.set(chat, next);
    next.finally(() => { if (queues.get(chat) === next) queues.delete(chat); });
    return next;
  }
  T.tg = tg; T.handle = handle; T.langOf = langOf;
  return T;
}

module.exports = { createTransport, langOf, HINT };
