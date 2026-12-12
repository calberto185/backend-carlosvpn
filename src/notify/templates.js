// Textos de los avisos de vencimiento en los 7 idiomas. Sin plurales gramaticales: el número va tras dos puntos.
// Variables: {brand} {label} {date} {until} {n} {renew}
const T = {
  es: {
    courtesySubj: "tu acceso de cortesía vence pronto",
    courtesy: "{brand}: tu acceso de cortesía «{label}» vence el {date}. Si quieres seguir usándolo, avísanos por aquí. 🙂",
    coverNote: "\nAl renovar, tu pago cubrirá del {from} al {to} ({days} días).",
    credit: "{brand}: te dimos {n} día(s) a cuenta en «{label}»: tu servicio sigue activo hasta el {date}. Esos días se descuentan de tu próximo pago (tu próximo periodo contará desde el {from}).", usedNote: "\nEste pago cubre del {from} al {date}: incluye {n} día(s) que usaste después de tu vencimiento.",
    provisional: "{brand}: recibimos tu comprobante y está en revisión. Mientras tanto ya tienes acceso provisional hasta el {date}.\nTu enlace (cópialo en tu app): {url}\nAl confirmarse el pago se activa tu plan completo.", provisionalKeep: "{brand}: recibimos tu comprobante y está en revisión. Mientras tanto tu suscripción «{label}» ya quedó extendida hasta el {date}.",
    delivered: "{brand}: ¡pago confirmado! Tu suscripción está lista. Vence el {date}.\nTu enlace (cópialo en tu app): {url}{note}", renewed: "{brand}: ¡pago confirmado! Tu suscripción «{label}» quedó renovada hasta el {date}.", rejected: "{brand}: no pudimos confirmar tu pago{reason}. Si ya pagaste, escríbenos. {renew}", replacedNote: "\nTu suscripción anterior fue revocada y sus días restantes se sumaron a esta.", reasonLine: "Motivo: {r}",
    pre: "{brand}: tu suscripción «{label}» vence el {date}. Días restantes: {n}. {renew}",
    post: "{brand}: tu suscripción «{label}» venció el {date}. Tu servicio seguirá activo hasta el {until}. {renew}",
    final: "{brand}: tu suscripción «{label}» venció el {date}. Hoy es el último día de gracia ({until}); después se suspenderá. {renew}",
    renewUrl: "Renueva aquí: {url}", renewNone: "Escríbenos para renovar.",
    subjPre: "Tu suscripción está por vencer", subjPost: "Tu suscripción venció",
  },
  en: {
    courtesySubj: "your courtesy access ends soon",
    courtesy: "{brand}: your courtesy access “{label}” ends on {date}. If you'd like to keep using it, just let us know here. 🙂",
    coverNote: "\nWhen you renew, your payment will cover {from} to {to} ({days} days).",
    credit: "{brand}: we gave you {n} day(s) on credit on “{label}”: your service stays active until {date}. These days are deducted from your next payment (your next period will count from {from}).", usedNote: "\nThis payment covers {from} to {date}: it includes {n} day(s) you used after your expiry date.",
    provisional: "{brand}: we received your proof of payment and it is under review. Meanwhile you have provisional access until {date}.\nYour link (paste it into your app): {url}\nYour full plan is activated once the payment is confirmed.", provisionalKeep: "{brand}: we received your proof of payment and it is under review. Meanwhile your subscription “{label}” is already extended until {date}.",
    delivered: "{brand}: payment confirmed! Your subscription is ready. It expires on {date}.\nYour link (paste it into your app): {url}{note}", renewed: "{brand}: payment confirmed! Your subscription “{label}” is renewed until {date}.", rejected: "{brand}: we couldn't confirm your payment{reason}. If you already paid, contact us. {renew}", replacedNote: "\nYour previous subscription was revoked and its remaining days were added to this one.", reasonLine: "Reason: {r}",
    pre: "{brand}: your subscription “{label}” expires on {date}. Days left: {n}. {renew}",
    post: "{brand}: your subscription “{label}” expired on {date}. Your service stays active until {until}. {renew}",
    final: "{brand}: your subscription “{label}” expired on {date}. Today is the last grace day ({until}); after that it will be suspended. {renew}",
    renewUrl: "Renew here: {url}", renewNone: "Contact us to renew.",
    subjPre: "Your subscription is about to expire", subjPost: "Your subscription has expired",
  },
  ru: {
    courtesySubj: "ваш бесплатный доступ скоро закончится",
    courtesy: "{brand}: ваш бесплатный доступ «{label}» заканчивается {date}. Если хотите продолжить, просто напишите нам здесь. 🙂",
    coverNote: "\nПри продлении оплата покроет период с {from} по {to} ({days} дн.).",
    credit: "{brand}: мы дали вам {n} дн. в долг по подписке «{label}»: сервис работает до {date}. Эти дни будут учтены при следующей оплате (следующий период будет считаться с {from}).", usedNote: "\nЭта оплата покрывает период с {from} по {date}: включая {n} дн., которыми вы пользовались после окончания срока.",
    provisional: "{brand}: мы получили ваш чек, он на проверке. Пока у вас есть временный доступ до {date}.\nВаша ссылка (вставьте в приложение): {url}\nПосле подтверждения оплаты активируется полный тариф.", provisionalKeep: "{brand}: мы получили ваш чек, он на проверке. Пока ваша подписка «{label}» уже продлена до {date}.",
    delivered: "{brand}: оплата подтверждена! Подписка готова. Действует до {date}.\nВаша ссылка (вставьте в приложение): {url}{note}", renewed: "{brand}: оплата подтверждена! Подписка «{label}» продлена до {date}.", rejected: "{brand}: не удалось подтвердить оплату{reason}. Если вы уже оплатили, напишите нам. {renew}", replacedNote: "\nПредыдущая подписка отозвана, её оставшиеся дни добавлены к этой.", reasonLine: "Причина: {r}",
    pre: "{brand}: ваша подписка «{label}» истекает {date}. Осталось дней: {n}. {renew}",
    post: "{brand}: ваша подписка «{label}» истекла {date}. Сервис продолжит работать до {until}. {renew}",
    final: "{brand}: ваша подписка «{label}» истекла {date}. Сегодня последний льготный день ({until}); затем она будет приостановлена. {renew}",
    renewUrl: "Продлить: {url}", renewNone: "Напишите нам, чтобы продлить.",
    subjPre: "Ваша подписка скоро истекает", subjPost: "Ваша подписка истекла",
  },
  zh: {
    courtesySubj: "您的赠送访问即将到期",
    courtesy: "{brand}：您的赠送访问“{label}”将于 {date} 到期。如需继续使用，请在这里告诉我们。🙂",
    coverNote: "\n续费后，您的付款将涵盖 {from} 至 {to}（{days} 天）。",
    credit: "{brand}：我们为“{label}”赊给您 {n} 天：服务持续至 {date}。这些天数将从您下次付款中扣除（下个周期从 {from} 起算）。", usedNote: "\n本次付款涵盖 {from} 至 {date}：包括您到期后使用的 {n} 天。",
    provisional: "{brand}：我们已收到您的付款凭证，正在审核中。在此期间，您可临时使用至 {date}。\n您的链接（粘贴到应用中）：{url}\n付款确认后将开通完整套餐。", provisionalKeep: "{brand}：我们已收到您的付款凭证，正在审核中。在此期间，您的订阅“{label}”已延长至 {date}。",
    delivered: "{brand}：付款已确认！您的订阅已就绪，有效期至 {date}。\n您的链接（粘贴到应用中）：{url}{note}", renewed: "{brand}：付款已确认！您的订阅“{label}”已续期至 {date}。", rejected: "{brand}：我们无法确认您的付款{reason}。如果您已付款，请联系我们。{renew}", replacedNote: "\n您之前的订阅已被撤销，其剩余天数已并入本订阅。", reasonLine: "原因：{r}",
    pre: "{brand}：您的订阅“{label}”将于 {date} 到期。剩余天数：{n}。{renew}",
    post: "{brand}：您的订阅“{label}”已于 {date} 到期。服务将持续到 {until}。{renew}",
    final: "{brand}：您的订阅“{label}”已于 {date} 到期。今天是宽限期的最后一天（{until}），之后将被暂停。{renew}",
    renewUrl: "在此续订：{url}", renewNone: "请联系我们续订。",
    subjPre: "您的订阅即将到期", subjPost: "您的订阅已到期",
  },
  ar: {
    courtesySubj: "وصولك المجاني ينتهي قريبًا",
    courtesy: "{brand}: وصولك المجاني «{label}» ينتهي في {date}. إذا أردت الاستمرار، أخبرنا هنا. 🙂",
    coverNote: "\nعند التجديد ستغطي دفعتك من {from} إلى {to} ({days} يومًا).",
    credit: "{brand}: منحناك {n} يوم/أيام على الحساب في «{label}»: تبقى خدمتك فعّالة حتى {date}. تُخصم هذه الأيام من دفعتك القادمة (تبدأ فترتك القادمة من {from}).", usedNote: "\nتغطي هذه الدفعة من {from} إلى {date}: وتشمل {n} يوم/أيام استخدمتها بعد تاريخ انتهائك.",
    provisional: "{brand}: استلمنا إثبات الدفع وهو قيد المراجعة. في الأثناء لديك وصول مؤقت حتى {date}.\nرابطك (الصقه في التطبيق): {url}\nستُفعَّل خطتك الكاملة عند تأكيد الدفع.", provisionalKeep: "{brand}: استلمنا إثبات الدفع وهو قيد المراجعة. في الأثناء تم تمديد اشتراكك «{label}» حتى {date}.",
    delivered: "{brand}: تم تأكيد الدفع! اشتراكك جاهز وينتهي في {date}.\nرابطك (الصقه في التطبيق): {url}{note}", renewed: "{brand}: تم تأكيد الدفع! تم تجديد اشتراكك «{label}» حتى {date}.", rejected: "{brand}: لم نتمكن من تأكيد دفعتك{reason}. إذا كنت قد دفعت بالفعل فتواصل معنا. {renew}", replacedNote: "\nتم إلغاء اشتراكك السابق وأُضيفت أيامه المتبقية إلى هذا الاشتراك.", reasonLine: "السبب: {r}",
    pre: "{brand}: ينتهي اشتراكك «{label}» في {date}. الأيام المتبقية: {n}. {renew}",
    post: "{brand}: انتهى اشتراكك «{label}» في {date}. ستبقى خدمتك فعّالة حتى {until}. {renew}",
    final: "{brand}: انتهى اشتراكك «{label}» في {date}. اليوم هو آخر يوم من فترة السماح ({until})، وبعده سيتم تعليقه. {renew}",
    renewUrl: "جدّد من هنا: {url}", renewNone: "تواصل معنا للتجديد.",
    subjPre: "اشتراكك على وشك الانتهاء", subjPost: "انتهى اشتراكك",
  },
  hi: {
    courtesySubj: "आपकी मुफ़्त पहुँच जल्द खत्म होगी",
    courtesy: "{brand}: आपकी मुफ़्त पहुँच “{label}” {date} को खत्म होगी। अगर आप इसे जारी रखना चाहते हैं, तो हमें यहाँ बताएं। 🙂",
    coverNote: "\nनवीनीकरण पर आपका भुगतान {from} से {to} तक ({days} दिन) कवर करेगा।",
    credit: "{brand}: हमने «{label}» पर आपको {n} दिन उधार दिए हैं: आपकी सेवा {date} तक चालू है। ये दिन आपके अगले भुगतान में से घटाए जाएँगे (अगली अवधि {from} से गिनी जाएगी)।", usedNote: "\nयह भुगतान {from} से {date} तक का है: इसमें वे {n} दिन शामिल हैं जो आपने समाप्ति के बाद उपयोग किए।",
    provisional: "{brand}: हमें आपका भुगतान प्रमाण मिल गया है और इसकी जाँच हो रही है। तब तक आपके पास {date} तक अस्थायी पहुँच है।\nआपका लिंक (ऐप में पेस्ट करें): {url}\nभुगतान की पुष्टि होते ही पूरा प्लान सक्रिय हो जाएगा।", provisionalKeep: "{brand}: हमें आपका भुगतान प्रमाण मिल गया है और इसकी जाँच हो रही है। तब तक आपकी सदस्यता «{label}» {date} तक बढ़ा दी गई है।",
    delivered: "{brand}: भुगतान की पुष्टि हो गई! आपकी सदस्यता तैयार है, यह {date} को समाप्त होगी।\nआपका लिंक (ऐप में पेस्ट करें): {url}{note}", renewed: "{brand}: भुगतान की पुष्टि हो गई! आपकी सदस्यता «{label}» {date} तक नवीनीकृत हो गई।", rejected: "{brand}: हम आपके भुगतान की पुष्टि नहीं कर सके{reason}। यदि आप भुगतान कर चुके हैं तो हमसे संपर्क करें। {renew}", replacedNote: "\nआपकी पिछली सदस्यता रद्द कर दी गई और उसके शेष दिन इसमें जोड़ दिए गए।", reasonLine: "कारण: {r}",
    pre: "{brand}: आपकी सदस्यता «{label}» {date} को समाप्त हो रही है। शेष दिन: {n}। {renew}",
    post: "{brand}: आपकी सदस्यता «{label}» {date} को समाप्त हो गई। आपकी सेवा {until} तक चालू रहेगी। {renew}",
    final: "{brand}: आपकी सदस्यता «{label}» {date} को समाप्त हो गई। आज अनुग्रह अवधि का अंतिम दिन ({until}) है; इसके बाद यह निलंबित हो जाएगी। {renew}",
    renewUrl: "यहाँ नवीनीकरण करें: {url}", renewNone: "नवीनीकरण के लिए हमसे संपर्क करें।",
    subjPre: "आपकी सदस्यता जल्द समाप्त होने वाली है", subjPost: "आपकी सदस्यता समाप्त हो गई",
  },
  bn: {
    courtesySubj: "আপনার বিনামূল্যে অ্যাক্সেস শীঘ্রই শেষ হবে",
    courtesy: "{brand}: আপনার বিনামূল্যে অ্যাক্সেস «{label}» {date} তারিখে শেষ হবে। চালিয়ে যেতে চাইলে এখানে আমাদের জানান। 🙂",
    coverNote: "\nনবায়ন করলে আপনার পেমেন্ট {from} থেকে {to} পর্যন্ত ({days} দিন) কভার করবে।",
    credit: "{brand}: «{label}»-এ আপনাকে {n} দিন বাকিতে দেওয়া হয়েছে: আপনার সেবা {date} পর্যন্ত চালু থাকবে। এই দিনগুলো আপনার পরবর্তী পেমেন্ট থেকে কাটা হবে (পরবর্তী মেয়াদ {from} থেকে গণনা হবে)।", usedNote: "\nএই পেমেন্ট {from} থেকে {date} পর্যন্ত: এতে মেয়াদ শেষের পর আপনার ব্যবহৃত {n} দিন অন্তর্ভুক্ত।",
    provisional: "{brand}: আমরা আপনার পেমেন্টের প্রমাণ পেয়েছি, এটি যাচাই করা হচ্ছে। এর মধ্যে আপনি {date} পর্যন্ত অস্থায়ী অ্যাক্সেস পাচ্ছেন।\nআপনার লিংক (অ্যাপে পেস্ট করুন): {url}\nপেমেন্ট নিশ্চিত হলে পূর্ণ প্ল্যান চালু হবে।", provisionalKeep: "{brand}: আমরা আপনার পেমেন্টের প্রমাণ পেয়েছি, এটি যাচাই করা হচ্ছে। এর মধ্যে আপনার সাবস্ক্রিপশন «{label}» {date} পর্যন্ত বাড়ানো হয়েছে।",
    delivered: "{brand}: পেমেন্ট নিশ্চিত হয়েছে! আপনার সাবস্ক্রিপশন প্রস্তুত, মেয়াদ {date} পর্যন্ত।\nআপনার লিংক (অ্যাপে পেস্ট করুন): {url}{note}", renewed: "{brand}: পেমেন্ট নিশ্চিত হয়েছে! আপনার সাবস্ক্রিপশন «{label}» {date} পর্যন্ত নবায়ন হয়েছে।", rejected: "{brand}: আমরা আপনার পেমেন্ট নিশ্চিত করতে পারিনি{reason}। আপনি পেমেন্ট করে থাকলে আমাদের জানান। {renew}", replacedNote: "\nআপনার আগের সাবস্ক্রিপশন বাতিল করা হয়েছে এবং তার বাকি দিনগুলো এটিতে যোগ করা হয়েছে।", reasonLine: "কারণ: {r}",
    pre: "{brand}: আপনার সাবস্ক্রিপশন «{label}» {date} তারিখে শেষ হচ্ছে। বাকি দিন: {n}। {renew}",
    post: "{brand}: আপনার সাবস্ক্রিপশন «{label}» {date} তারিখে শেষ হয়েছে। আপনার সেবা {until} পর্যন্ত চালু থাকবে। {renew}",
    final: "{brand}: আপনার সাবস্ক্রিপশন «{label}» {date} তারিখে শেষ হয়েছে। আজ গ্রেস সময়ের শেষ দিন ({until}); এরপর এটি স্থগিত হবে। {renew}",
    renewUrl: "এখানে নবায়ন করুন: {url}", renewNone: "নবায়নের জন্য আমাদের সাথে যোগাযোগ করুন।",
    subjPre: "আপনার সাবস্ক্রিপশন শিগগিরই শেষ হচ্ছে", subjPost: "আপনার সাবস্ক্রিপশন শেষ হয়েছে",
  },
};
// Rellena {variables} (en un texto editado con formato, los valores se escapan). Lo editado en el panel va encima de T.
const { fill } = require("../messaging/rich");
const tpl = require("../messaging/templates");
tpl.register("notify", T);

// kind: "pre" | "post" | "final"
function render(lang, kind, vars, renewUrl) {
  const t = tpl.table("notify", T, lang);
  const renew = renewUrl ? fill(t.renewUrl, { url: renewUrl }) : t.renewNone;
  return { subject: `${vars.brand}: ${kind === "pre" ? t.subjPre : t.subjPost}`, text: fill(t[kind], { ...vars, renew }).trim() };
}

// Avisos de una orden: kind "delivered" | "renewed" | "rejected". vars: brand, label, date, url, note(bool), reason
function renderOrder(lang, kind, vars, renewUrl) {
  const t = tpl.table("notify", T, lang);
  const renew = renewUrl ? fill(t.renewUrl, { url: renewUrl }) : t.renewNone;
  const note = vars.replaced ? t.replacedNote : "";
  const reason = vars.reason ? `. ${fill(t.reasonLine, { r: vars.reason })}` : "";
  return fill(t[kind], { brand: vars.brand, label: vars.label || "", date: vars.date || "", url: vars.url || "", note, reason, renew }).trim();
}

// Texto suelto de la tabla (p. ej. credit, usedNote).
const renderText = (lang, key, vars) => fill(tpl.table("notify", T, lang)[key] || T.es[key] || "", vars);

module.exports = { render, renderOrder, renderText, LANGS: Object.keys(T) };
