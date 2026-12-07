// Acceso del cliente a su VPN: enlace, QR, mensaje con los pasos (instalar la app y conectarse),
// regenerar el enlace (si se filtró) y enviarlo por Telegram, correo o WhatsApp.
const crypto = require("crypto");
const { emit } = require("../lib/events");
const QRCode = require("qrcode");
const { generateSubToken } = require("../lib/token");
const { normalize } = require("../i18n");
const settings = require("./settings");
const remna = require("./remna");
const { smtpReady } = require("../notify/email");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const MAX_OLD_TOKENS = 10; // enlaces anteriores que aún responden "tu enlace cambió" en vez de 404
const SEND_CHANNELS = ["telegram", "email", "whatsapp"];

// Textos del mensaje. {brand} = nombre de la suscripción (Ajustes). Las líneas de descarga sin enlace se omiten.
const T = {
  es: {
    subject: "{brand}: tu acceso a la VPN", hello: "{brand} — acceso a tu VPN",
    s1: "1️⃣ Instala la app Happ:", ios: "iPhone/iPad", iosGlobal: "fuera de Rusia", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ Copia tu enlace de acceso (abajo).", s3: "3️⃣ Abre Happ, pulsa «+» y elige pegar desde el portapapeles. También puedes escanear el código QR con la cámara de Happ.", s4: "4️⃣ Pulsa el botón de conexión. ¡Listo! ✅",
    link: "🔗 Tu enlace de acceso:", qr: "📷 Escanea este código QR con Happ:", keep: "⚠️ El enlace es personal: no lo compartas.", support: "Soporte: {url}", other: "¿Usas otra app (v2rayNG, Hiddify, FlClashX…)? Funciona igual: importa el mismo enlace.",
  },
  en: {
    subject: "{brand}: your VPN access", hello: "{brand} — your VPN access",
    s1: "1️⃣ Install the Happ app:", ios: "iPhone/iPad", iosGlobal: "outside Russia", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ Copy your access link (below).", s3: "3️⃣ Open Happ, tap “+” and choose paste from clipboard. You can also scan the QR code with Happ's camera.", s4: "4️⃣ Tap the connect button. Done! ✅",
    link: "🔗 Your access link:", qr: "📷 Scan this QR code with Happ:", keep: "⚠️ This link is personal: don't share it.", support: "Support: {url}", other: "Using another app (v2rayNG, Hiddify, FlClashX…)? It works the same: import the same link.",
  },
  ru: {
    subject: "{brand}: доступ к VPN", hello: "{brand} — доступ к вашему VPN",
    s1: "1️⃣ Установите приложение Happ:", ios: "iPhone/iPad", iosGlobal: "не в России", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ Скопируйте ссылку доступа (ниже).", s3: "3️⃣ Откройте Happ, нажмите «+» и выберите вставку из буфера обмена. Можно также отсканировать QR-код камерой в Happ.", s4: "4️⃣ Нажмите кнопку подключения. Готово! ✅",
    link: "🔗 Ваша ссылка доступа:", qr: "📷 Отсканируйте этот QR-код в Happ:", keep: "⚠️ Ссылка личная: никому её не передавайте.", support: "Поддержка: {url}", other: "Пользуетесь другим приложением (v2rayNG, Hiddify, FlClashX…)? Всё так же: импортируйте ту же ссылку.",
  },
  zh: {
    subject: "{brand}：您的 VPN 访问", hello: "{brand} — 您的 VPN 访问",
    s1: "1️⃣ 安装 Happ 应用：", ios: "iPhone/iPad", iosGlobal: "俄罗斯以外", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ 复制您的访问链接（见下方）。", s3: "3️⃣ 打开 Happ，点击“+”，选择从剪贴板粘贴。也可以用 Happ 的相机扫描二维码。", s4: "4️⃣ 点击连接按钮。完成！✅",
    link: "🔗 您的访问链接：", qr: "📷 用 Happ 扫描此二维码：", keep: "⚠️ 此链接仅限本人使用，请勿分享。", support: "客服：{url}", other: "使用其他应用（v2rayNG、Hiddify、FlClashX…）？方法相同：导入同一个链接。",
  },
  ar: {
    subject: "{brand}: وصولك إلى VPN", hello: "{brand} — الوصول إلى VPN الخاص بك",
    s1: "1️⃣ ثبّت تطبيق Happ:", ios: "iPhone/iPad", iosGlobal: "خارج روسيا", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ انسخ رابط الوصول (في الأسفل).", s3: "3️⃣ افتح Happ واضغط «+» واختر اللصق من الحافظة. يمكنك أيضًا مسح رمز QR بكاميرا Happ.", s4: "4️⃣ اضغط زر الاتصال. تم! ✅",
    link: "🔗 رابط الوصول الخاص بك:", qr: "📷 امسح رمز QR هذا باستخدام Happ:", keep: "⚠️ الرابط شخصي: لا تشاركه.", support: "الدعم: {url}", other: "تستخدم تطبيقًا آخر (v2rayNG، Hiddify، FlClashX…)؟ الطريقة نفسها: استورد الرابط نفسه.",
  },
  hi: {
    subject: "{brand}: आपकी VPN एक्सेस", hello: "{brand} — आपकी VPN एक्सेस",
    s1: "1️⃣ Happ ऐप इंस्टॉल करें:", ios: "iPhone/iPad", iosGlobal: "रूस के बाहर", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ अपना एक्सेस लिंक कॉपी करें (नीचे)।", s3: "3️⃣ Happ खोलें, «+» दबाएँ और क्लिपबोर्ड से पेस्ट चुनें। आप Happ के कैमरे से QR कोड भी स्कैन कर सकते हैं।", s4: "4️⃣ कनेक्ट बटन दबाएँ। हो गया! ✅",
    link: "🔗 आपका एक्सेस लिंक:", qr: "📷 इस QR कोड को Happ से स्कैन करें:", keep: "⚠️ यह लिंक निजी है: इसे साझा न करें।", support: "सहायता: {url}", other: "कोई और ऐप (v2rayNG, Hiddify, FlClashX…) इस्तेमाल करते हैं? तरीका वही है: वही लिंक इम्पोर्ट करें।",
  },
  bn: {
    subject: "{brand}: আপনার VPN অ্যাক্সেস", hello: "{brand} — আপনার VPN অ্যাক্সেস",
    s1: "1️⃣ Happ অ্যাপ ইনস্টল করুন:", ios: "iPhone/iPad", iosGlobal: "রাশিয়ার বাইরে", android: "Android", apk: "APK", windows: "Windows", macos: "Mac",
    s2: "2️⃣ আপনার অ্যাক্সেস লিংক কপি করুন (নিচে)।", s3: "3️⃣ Happ খুলুন, «+» চাপুন এবং ক্লিপবোর্ড থেকে পেস্ট বেছে নিন। Happ-এর ক্যামেরা দিয়ে QR কোডও স্ক্যান করতে পারেন।", s4: "4️⃣ কানেক্ট বোতাম চাপুন। হয়ে গেল! ✅",
    link: "🔗 আপনার অ্যাক্সেস লিংক:", qr: "📷 Happ দিয়ে এই QR কোড স্ক্যান করুন:", keep: "⚠️ লিংকটি ব্যক্তিগত: কাউকে দেবেন না।", support: "সহায়তা: {url}", other: "অন্য অ্যাপ (v2rayNG, Hiddify, FlClashX…) ব্যবহার করেন? একইভাবে: একই লিংক ইমপোর্ট করুন।",
  },
};
const fill = (s, v) => Object.entries(v).reduce((a, [k, x]) => a.split(`{${k}}`).join(String(x)), s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const subUrl = (cfg, sub) => `${cfg.publicBaseUrl}/s/${sub.sub_token}`;
const langOf = (cfg, sub, client, lang) => normalize(lang) || normalize(client && client.lang) || normalize(sub.language) || normalize(cfg.defaultLocale) || "es";

// Líneas de descarga [etiqueta, enlace, alternativa?] según los enlaces de Ajustes.
function appLines(t, apps) {
  const out = [];
  if (apps.ios) out.push([t.ios, apps.ios, apps.ios_global ? [t.iosGlobal, apps.ios_global] : null]);
  else if (apps.ios_global) out.push([t.ios, apps.ios_global, null]);
  if (apps.android) out.push([t.android, apps.android, apps.android_apk ? [t.apk, apps.android_apk] : null]);
  else if (apps.android_apk) out.push([t.android, apps.android_apk, null]);
  if (apps.windows) out.push([t.windows, apps.windows, null]);
  if (apps.macos) out.push([t.macos, apps.macos, null]);
  return out;
}

/**
 * Mensaje de acceso en el idioma del cliente. cfg = configuración efectiva (settings.effective).
 * Devuelve { lang, subject, text, html } — html lleva el QR como imagen inline (cid:qr).
 */
function accessMessage(cfg, sub, client, lang) {
  const l = langOf(cfg, sub, client, lang);
  const t = T[l] || T.en;
  const brand = settings.brandFor(cfg.subTitle || cfg.brandName, l) || require("./brand").nameFor(cfg, l); // el nombre de la suscripción (Ajustes; por defecto, el de la Marca)
  const url = subUrl(cfg, sub);
  const lines = appLines(t, cfg.apps || settings.appsOf(null));
  const support = cfg.supportUrl ? fill(t.support, { url: cfg.supportUrl }) : "";
  const text = [
    fill(t.hello, { brand }), "",
    t.s1, ...lines.map(([lab, u, alt]) => `• ${lab}: ${u}${alt ? ` (${alt[0]}: ${alt[1]})` : ""}`), "",
    t.s2, t.s3, t.s4, "",
    t.link, url, "",
    t.keep, t.other, ...(support ? [support] : []),
  ].join("\n");
  const a = (u, label) => `<a href="${esc(u)}">${esc(label || u)}</a>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px" dir="${l === "ar" ? "rtl" : "ltr"}">
<h2 style="margin:0 0 12px">${esc(fill(t.hello, { brand }))}</h2>
<p style="margin:0 0 4px"><b>${esc(t.s1)}</b></p>
<ul style="margin:0 0 12px">${lines.map(([lab, u, alt]) => `<li>${esc(lab)}: ${a(u)}${alt ? ` (${esc(alt[0])}: ${a(alt[1])})` : ""}</li>`).join("")}</ul>
<p style="margin:0 0 4px">${esc(t.s2)}</p><p style="margin:0 0 4px">${esc(t.s3)}</p><p style="margin:0 0 12px">${esc(t.s4)}</p>
<p style="margin:0 0 4px"><b>${esc(t.link)}</b></p>
<p style="margin:0 0 12px;word-break:break-all;font-family:monospace;background:#f3f4f6;padding:8px;border-radius:6px">${a(url)}</p>
<p style="margin:0 0 4px"><b>${esc(t.qr)}</b></p>
<p style="margin:0 0 12px"><img src="cid:qr" width="240" height="240" alt="QR"></p>
<p style="margin:0 0 4px;color:#b45309">${esc(t.keep)}</p>
<p style="margin:0 0 4px;color:#6b7280">${esc(t.other)}</p>
${support ? `<p style="margin:0;color:#6b7280">${esc(t.support.split("{url}")[0])}${a(cfg.supportUrl)}</p>` : ""}
</div>`;
  return { lang: l, subject: fill(t.subject, { brand }), text, html, url };
}

const qrPng = (url) => QRCode.toBuffer(url, { width: 512, margin: 2, errorCorrectionLevel: "M" });
const qrDataUrl = (url) => QRCode.toDataURL(url, { width: 512, margin: 2, errorCorrectionLevel: "M" });

// WhatsApp: el bot de WhatsApp aún no está en marcha, así que se abre wa.me con el mensaje listo en el WhatsApp de quien envía.
function waLink(number, text) {
  const digits = String(number || "").replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return "";
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

// Por qué canales se puede enviar ahora (y por qué no).
function channels(cfg, client) {
  const c = client || {};
  return {
    telegram: c.telegram_id ? { ok: true, to: String(c.telegram_id) } : { ok: false, reason: client ? "no_telegram" : "no_client" },
    email: !c.email ? { ok: false, reason: client ? "no_email" : "no_client" } : smtpReady(cfg) ? { ok: true, to: c.email } : { ok: false, reason: "no_smtp" },
    whatsapp: waLink(c.whatsapp, "x") ? { ok: true, to: c.whatsapp } : { ok: false, reason: client ? "no_whatsapp" : "no_client" },
  };
}

async function loadCtx(db, envCfg, subId) {
  const sub = await db.collection("subscriptions").findOne({ id: subId });
  if (!sub) throw err("No existe esa suscripción", "NOT_FOUND");
  const client = sub.client_id ? await db.collection("clients").findOne({ id: sub.client_id }) : null;
  const cfg = settings.effective(envCfg, await settings.getGeneral(db));
  return { sub, client, cfg };
}

// Lo que muestra la ventana "Acceso del cliente": enlace, QR, mensaje y canales disponibles.
async function accessInfo(db, envCfg, subId, { lang } = {}) {
  const { sub, client, cfg } = await loadCtx(db, envCfg, subId);
  const msg = accessMessage(cfg, sub, client, lang);
  const ch = channels(cfg, client);
  if (ch.whatsapp.ok) ch.whatsapp.url = waLink(client.whatsapp, msg.text);
  return { url: msg.url, qr: await qrDataUrl(msg.url), lang: msg.lang, message: { subject: msg.subject, text: msg.text }, channels: ch, rotated_at: sub.token_rotated_at || null };
}

/**
 * Regenera el enlace: nuevo token público (el anterior deja de dar servidores al instante) y nuevas credenciales
 * en cada panel (Remnawave revoke: cambia shortUuid y claves, así los servidores ya importados dejan de conectar).
 * Los avisos aún sin enviar que llevaban el enlace viejo se descartan.
 */
async function regenerate(db, cfg, subId, { fetchImpl } = {}) {
  const sub = await db.collection("subscriptions").findOne({ id: subId });
  if (!sub) throw err("No existe esa suscripción", "NOT_FOUND");
  if (sub.status === "revoked") throw err("La suscripción está revocada: no se puede regenerar su enlace");
  const panel_sync = await remna.revokeAccounts(db, cfg, sub, { fetchImpl });
  const sub_token = generateSubToken();
  const old_tokens = [sub.sub_token, ...(sub.old_tokens || [])].filter(Boolean).slice(0, MAX_OLD_TOKENS);
  const now = new Date();
  await db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { sub_token, old_tokens, token_rotated_at: now } });
  const stale = await db.collection("outbox").find({ sub_id: sub.id, state: "pending" }).toArray();
  for (const d of stale) if (["access", "order_delivered"].includes(d.kind)) await db.collection("outbox").updateOne({ id: d.id, state: "pending" }, { $set: { state: "expired", error: "enlace regenerado", updatedAt: now } });
  return { subscription: await db.collection("subscriptions").findOne({ id: sub.id }), panel_sync };
}

/**
 * Envía el acceso al cliente. telegram/email: se encola (el bot / el envío de correo lo entregan en segundos).
 * whatsapp: devuelve el enlace wa.me con el mensaje listo (lo abre quien envía).
 */
async function sendAccess(db, envCfg, subId, { channel, lang, now = Date.now() } = {}) {
  if (!SEND_CHANNELS.includes(channel)) throw err(`channel debe ser: ${SEND_CHANNELS.join(" | ")}`);
  const { sub, client, cfg } = await loadCtx(db, envCfg, subId);
  if (sub.status === "revoked") throw err("La suscripción está revocada");
  const ch = channels(cfg, client)[channel];
  if (!ch.ok) throw err({ no_client: "La suscripción no tiene cliente", no_telegram: "El cliente no tiene Telegram (debe haber escrito al bot)", no_email: "El cliente no tiene correo", no_smtp: "El correo (SMTP) no está configurado en el servidor", no_whatsapp: "El cliente no tiene un número de WhatsApp válido" }[ch.reason] || "Canal no disponible");
  const msg = accessMessage(cfg, sub, client, lang);
  // Sin bot de WhatsApp: enlace wa.me para enviarlo a mano. Con el bot activo: se encola y lo entrega el bot.
  if (channel === "whatsapp" && !envCfg.waBotEnabled) return { channel, wa_url: waLink(client.whatsapp, msg.text), lang: msg.lang };
  const busy = await db.collection("outbox").findOne({ sub_id: sub.id, kind: "access", channel, state: "pending" });
  if (busy) throw err("Ya hay un envío pendiente por ese canal; espera unos segundos");
  const doc = { id: crypto.randomUUID(), key: `access|${sub.id}|${channel}|${now}`, kind: "access", k: 0, channel, to: channel === "whatsapp" ? String(ch.to).replace(/\D/g, "") : ch.to, lang: msg.lang,
    subject: msg.subject, text: msg.text, html: msg.html, url: msg.url, sub_id: sub.id, client_id: client.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
  await db.collection("outbox").insertOne(doc);
  emit("outbox", { channel });
  return { channel, queued: doc.id, lang: msg.lang };
}

module.exports = { accessMessage, accessInfo, regenerate, sendAccess, channels, waLink, qrPng, qrDataUrl, SEND_CHANNELS, MAX_OLD_TOKENS };
