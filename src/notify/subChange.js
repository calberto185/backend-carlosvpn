// Aviso al cliente cuando el admin cambia su suscripción (por Telegram, WhatsApp y correo: los que tenga).
// Tipos: edit (dispositivos / tráfico / nombre), extend (días), suspend, resume, reset (tráfico a 0).
const crypto = require("crypto");
const { normalize } = require("../i18n");
const { smtpReady } = require("./email");
const { emit } = require("../lib/events");

const T = {
  es: { edit: "{brand}: actualizamos tu suscripción «{label}»:\n{changes}", extend: "{brand}: sumamos {n} día(s) a tu suscripción «{label}». Ahora vence el {date}.",
    suspend: "{brand}: tu suscripción «{label}» fue suspendida. Si crees que es un error, escríbenos.", resume: "{brand}: tu suscripción «{label}» está activa de nuevo. Vence el {date}.",
    reset: "{brand}: reiniciamos el tráfico de tu suscripción «{label}». Vuelves a tener {gb} disponibles.", resetU: "{brand}: reiniciamos el contador de tráfico de tu suscripción «{label}».",
    devices: "📱 Dispositivos", traffic: "📶 Tráfico", name: "🏷 Nombre", unlimited: "ilimitado", subject: "Cambios en tu suscripción", tail: "Si no conecta, actualiza la suscripción en tu app." },
  en: { edit: "{brand}: we updated your subscription “{label}”:\n{changes}", extend: "{brand}: we added {n} day(s) to your subscription “{label}”. It now expires on {date}.",
    suspend: "{brand}: your subscription “{label}” has been suspended. If you think this is a mistake, contact us.", resume: "{brand}: your subscription “{label}” is active again. It expires on {date}.",
    reset: "{brand}: we reset the traffic of your subscription “{label}”. You have {gb} available again.", resetU: "{brand}: we reset the traffic counter of your subscription “{label}”.",
    devices: "📱 Devices", traffic: "📶 Traffic", name: "🏷 Name", unlimited: "unlimited", subject: "Changes to your subscription", tail: "If it doesn't connect, update the subscription in your app." },
  ru: { edit: "{brand}: мы обновили вашу подписку «{label}»:\n{changes}", extend: "{brand}: мы добавили {n} дн. к подписке «{label}». Теперь она действует до {date}.",
    suspend: "{brand}: ваша подписка «{label}» приостановлена. Если это ошибка, напишите нам.", resume: "{brand}: ваша подписка «{label}» снова активна. Действует до {date}.",
    reset: "{brand}: мы обнулили трафик подписки «{label}». Вам снова доступно {gb}.", resetU: "{brand}: мы обнулили счётчик трафика подписки «{label}».",
    devices: "📱 Устройства", traffic: "📶 Трафик", name: "🏷 Название", unlimited: "безлимит", subject: "Изменения в вашей подписке", tail: "Если не подключается, обновите подписку в приложении." },
  zh: { edit: "{brand}：我们更新了您的订阅“{label}”：\n{changes}", extend: "{brand}：我们为您的订阅“{label}”增加了 {n} 天，现在到期日为 {date}。",
    suspend: "{brand}：您的订阅“{label}”已被暂停。如有疑问请联系我们。", resume: "{brand}：您的订阅“{label}”已重新启用，到期日为 {date}。",
    reset: "{brand}：我们已重置您订阅“{label}”的流量，现在可用 {gb}。", resetU: "{brand}：我们已重置您订阅“{label}”的流量计数。",
    devices: "📱 设备", traffic: "📶 流量", name: "🏷 名称", unlimited: "不限", subject: "您的订阅有变更", tail: "如无法连接，请在应用中更新订阅。" },
  ar: { edit: "{brand}: حدّثنا اشتراكك «{label}»:\n{changes}", extend: "{brand}: أضفنا {n} يوم/أيام إلى اشتراكك «{label}». ينتهي الآن في {date}.",
    suspend: "{brand}: تم تعليق اشتراكك «{label}». إذا كنت تعتقد أن ذلك خطأ فراسلنا.", resume: "{brand}: اشتراكك «{label}» فعّال من جديد. ينتهي في {date}.",
    reset: "{brand}: أعدنا ضبط بيانات اشتراكك «{label}». لديك {gb} متاحة من جديد.", resetU: "{brand}: أعدنا ضبط عداد البيانات لاشتراكك «{label}».",
    devices: "📱 الأجهزة", traffic: "📶 البيانات", name: "🏷 الاسم", unlimited: "غير محدود", subject: "تغييرات في اشتراكك", tail: "إذا لم يتصل، حدّث الاشتراك في تطبيقك." },
  hi: { edit: "{brand}: हमने आपकी सदस्यता «{label}» अपडेट की:\n{changes}", extend: "{brand}: हमने आपकी सदस्यता «{label}» में {n} दिन जोड़े। अब यह {date} को समाप्त होगी।",
    suspend: "{brand}: आपकी सदस्यता «{label}» निलंबित कर दी गई है। अगर यह गलती लगे तो हमें लिखें।", resume: "{brand}: आपकी सदस्यता «{label}» फिर से सक्रिय है। यह {date} को समाप्त होगी।",
    reset: "{brand}: हमने आपकी सदस्यता «{label}» का ट्रैफ़िक रीसेट किया। अब फिर से {gb} उपलब्ध है।", resetU: "{brand}: हमने आपकी सदस्यता «{label}» का ट्रैफ़िक काउंटर रीसेट किया।",
    devices: "📱 डिवाइस", traffic: "📶 ट्रैफ़िक", name: "🏷 नाम", unlimited: "असीमित", subject: "आपकी सदस्यता में बदलाव", tail: "अगर कनेक्ट न हो, तो ऐप में सदस्यता अपडेट करें।" },
  bn: { edit: "{brand}: আমরা আপনার সাবস্ক্রিপশন «{label}» আপডেট করেছি:\n{changes}", extend: "{brand}: আপনার সাবস্ক্রিপশন «{label}»-এ {n} দিন যোগ করা হয়েছে। এখন মেয়াদ {date} পর্যন্ত।",
    suspend: "{brand}: আপনার সাবস্ক্রিপশন «{label}» স্থগিত করা হয়েছে। ভুল মনে হলে আমাদের লিখুন।", resume: "{brand}: আপনার সাবস্ক্রিপশন «{label}» আবার সক্রিয়। মেয়াদ {date} পর্যন্ত।",
    reset: "{brand}: আপনার সাবস্ক্রিপশন «{label}»-এর ট্রাফিক রিসেট করা হয়েছে। আবার {gb} পাওয়া যাচ্ছে।", resetU: "{brand}: আপনার সাবস্ক্রিপশন «{label}»-এর ট্রাফিক কাউন্টার রিসেট করা হয়েছে।",
    devices: "📱 ডিভাইস", traffic: "📶 ট্রাফিক", name: "🏷 নাম", unlimited: "সীমাহীন", subject: "আপনার সাবস্ক্রিপশনে পরিবর্তন", tail: "সংযোগ না হলে অ্যাপে সাবস্ক্রিপশন আপডেট করুন।" },
};
const LOC = { es: "es-PE", en: "en-GB", ru: "ru-RU", zh: "zh-CN", ar: "ar", hi: "hi-IN", bn: "bn-BD" };
const fill = (s, v) => Object.entries(v).reduce((a, [k, x]) => a.split(`{${k}}`).join(String(x)), s);
const digits = (v) => String(v || "").replace(/\D/g, "");

// vars: { n, changes: [{ field: "devices"|"traffic"|"name", from, to }], gb }
async function notifySubChange(db, cfg, sub, kind, vars = {}, { now = Date.now() } = {}) {
  if (!sub || !sub.client_id) return [];
  const c = await db.collection("clients").findOne({ id: sub.client_id });
  if (!c || c.state === "bloqueado") return [];
  const lang = normalize(c.lang) || normalize(sub.language) || cfg.defaultLocale || "es";
  const t = T[lang] || T.en;
  const tz = c.timezone || "UTC";
  const date = (() => { try { return new Date(sub.expires_at).toLocaleDateString(LOC[lang] || lang, { timeZone: tz, day: "numeric", month: "short", year: "numeric" }); } catch { return String(sub.expires_at).slice(0, 10); } })();
  const show = (field, v) => (field === "traffic" ? (v == null || v === 0 ? t.unlimited : `${v} GB`) : field === "devices" ? (v === 0 ? t.unlimited : String(v)) : String(v || "—"));
  const changes = (vars.changes || []).map((x) => `${t[x.field]}: ${show(x.field, x.from)} → ${show(x.field, x.to)}`).join("\n");
  const key = kind === "reset" && !vars.gb ? "resetU" : kind;
  let text = fill(t[key], { brand: lang === "ru" ? cfg.brandNameRu || cfg.brandName : cfg.brandName, label: sub.label || c.name || "VPN", n: vars.n || "", date, gb: vars.gb ? `${vars.gb} GB` : "", changes });
  if (kind === "edit" || kind === "resume") text += `\n${t.tail}`;
  const to = [["telegram", c.telegram_id ? String(c.telegram_id) : null], ["whatsapp", cfg.waBotEnabled && digits(c.whatsapp).length >= 7 ? digits(c.whatsapp) : null],
    ["email", smtpReady(cfg) && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(c.email || "")) ? String(c.email).toLowerCase() : null]].filter(([, v]) => v);
  const ids = [];
  for (const [channel, addr] of to) {
    const doc = { id: crypto.randomUUID(), key: `subchg|${sub.id}|${kind}|${channel}|${now}`, kind: "notice", k: 0, channel, to: addr, lang, subject: t.subject, text, sub_id: sub.id, client_id: c.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) };
    try { await db.collection("outbox").insertOne(doc); ids.push(doc.id); emit("outbox", { channel }); } catch (e) { if (e && e.code !== 11000) throw e; }
  }
  return ids;
}

module.exports = { notifySubChange };
