// Textos de los avisos de vencimiento en los 7 idiomas. Sin plurales gramaticales: el número va tras dos puntos.
// Variables: {brand} {label} {date} {until} {n} {renew}
const T = {
  es: {
    pre: "{brand}: tu suscripción «{label}» vence el {date}. Días restantes: {n}. {renew}",
    post: "{brand}: tu suscripción «{label}» venció el {date}. Tu servicio seguirá activo hasta el {until}. {renew}",
    final: "{brand}: tu suscripción «{label}» venció el {date}. Hoy es el último día de gracia ({until}); después se suspenderá. {renew}",
    renewUrl: "Renueva aquí: {url}", renewNone: "Escríbenos para renovar.",
    subjPre: "Tu suscripción está por vencer", subjPost: "Tu suscripción venció",
  },
  en: {
    pre: "{brand}: your subscription “{label}” expires on {date}. Days left: {n}. {renew}",
    post: "{brand}: your subscription “{label}” expired on {date}. Your service stays active until {until}. {renew}",
    final: "{brand}: your subscription “{label}” expired on {date}. Today is the last grace day ({until}); after that it will be suspended. {renew}",
    renewUrl: "Renew here: {url}", renewNone: "Contact us to renew.",
    subjPre: "Your subscription is about to expire", subjPost: "Your subscription has expired",
  },
  ru: {
    pre: "{brand}: ваша подписка «{label}» истекает {date}. Осталось дней: {n}. {renew}",
    post: "{brand}: ваша подписка «{label}» истекла {date}. Сервис продолжит работать до {until}. {renew}",
    final: "{brand}: ваша подписка «{label}» истекла {date}. Сегодня последний льготный день ({until}); затем она будет приостановлена. {renew}",
    renewUrl: "Продлить: {url}", renewNone: "Напишите нам, чтобы продлить.",
    subjPre: "Ваша подписка скоро истекает", subjPost: "Ваша подписка истекла",
  },
  zh: {
    pre: "{brand}：您的订阅“{label}”将于 {date} 到期。剩余天数：{n}。{renew}",
    post: "{brand}：您的订阅“{label}”已于 {date} 到期。服务将持续到 {until}。{renew}",
    final: "{brand}：您的订阅“{label}”已于 {date} 到期。今天是宽限期的最后一天（{until}），之后将被暂停。{renew}",
    renewUrl: "在此续订：{url}", renewNone: "请联系我们续订。",
    subjPre: "您的订阅即将到期", subjPost: "您的订阅已到期",
  },
  ar: {
    pre: "{brand}: ينتهي اشتراكك «{label}» في {date}. الأيام المتبقية: {n}. {renew}",
    post: "{brand}: انتهى اشتراكك «{label}» في {date}. ستبقى خدمتك فعّالة حتى {until}. {renew}",
    final: "{brand}: انتهى اشتراكك «{label}» في {date}. اليوم هو آخر يوم من فترة السماح ({until})، وبعده سيتم تعليقه. {renew}",
    renewUrl: "جدّد من هنا: {url}", renewNone: "تواصل معنا للتجديد.",
    subjPre: "اشتراكك على وشك الانتهاء", subjPost: "انتهى اشتراكك",
  },
  hi: {
    pre: "{brand}: आपकी सदस्यता «{label}» {date} को समाप्त हो रही है। शेष दिन: {n}। {renew}",
    post: "{brand}: आपकी सदस्यता «{label}» {date} को समाप्त हो गई। आपकी सेवा {until} तक चालू रहेगी। {renew}",
    final: "{brand}: आपकी सदस्यता «{label}» {date} को समाप्त हो गई। आज अनुग्रह अवधि का अंतिम दिन ({until}) है; इसके बाद यह निलंबित हो जाएगी। {renew}",
    renewUrl: "यहाँ नवीनीकरण करें: {url}", renewNone: "नवीनीकरण के लिए हमसे संपर्क करें।",
    subjPre: "आपकी सदस्यता जल्द समाप्त होने वाली है", subjPost: "आपकी सदस्यता समाप्त हो गई",
  },
  bn: {
    pre: "{brand}: আপনার সাবস্ক্রিপশন «{label}» {date} তারিখে শেষ হচ্ছে। বাকি দিন: {n}। {renew}",
    post: "{brand}: আপনার সাবস্ক্রিপশন «{label}» {date} তারিখে শেষ হয়েছে। আপনার সেবা {until} পর্যন্ত চালু থাকবে। {renew}",
    final: "{brand}: আপনার সাবস্ক্রিপশন «{label}» {date} তারিখে শেষ হয়েছে। আজ গ্রেস সময়ের শেষ দিন ({until}); এরপর এটি স্থগিত হবে। {renew}",
    renewUrl: "এখানে নবায়ন করুন: {url}", renewNone: "নবায়নের জন্য আমাদের সাথে যোগাযোগ করুন।",
    subjPre: "আপনার সাবস্ক্রিপশন শিগগিরই শেষ হচ্ছে", subjPost: "আপনার সাবস্ক্রিপশন শেষ হয়েছে",
  },
};
const fill = (s, v) => Object.entries(v).reduce((a, [k, x]) => a.split(`{${k}}`).join(String(x)), s);

// kind: "pre" | "post" | "final"
function render(lang, kind, vars, renewUrl) {
  const t = T[lang] || T.en;
  const renew = renewUrl ? fill(t.renewUrl, { url: renewUrl }) : t.renewNone;
  return { subject: `${vars.brand}: ${kind === "pre" ? t.subjPre : t.subjPost}`, text: fill(t[kind], { ...vars, renew }).trim() };
}

module.exports = { render, LANGS: Object.keys(T) };
