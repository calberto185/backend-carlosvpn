// Textos del bot en los 7 idiomas. Sin plurales gramaticales. Variables: {brand} {n} {name} {price} {date} ...
const S = {
  es: {
    welcome: "¡Hola! Soy el asistente de {brand}. ¿Qué quieres hacer?", buy: "🛒 Comprar", subs: "📋 Mis suscripciones", help: "❓ Ayuda", lang: "🌐 Idioma", back: "⬅️ Menú",
    chooseCountry: "¿Desde qué país pagarás? Elige o escribe el código de 2 letras (ej. PE).", choosePlan: "Elige tu plan:", chooseMethod: "¿Cómo quieres pagar?",
    chooseMode: "Ya tienes una suscripción. ¿Qué prefieres?", modeKeep: "🔁 Mantener la mía (sumar días)", modeReplace: "♻️ Nueva y revocar la anterior (se suman sus días)", modeNew: "➕ Otra suscripción adicional",
    chooseSub: "¿Cuál suscripción?", orderTitle: "🧾 Orden creada", amount: "Monto", method: "Método", orderExpires: "Pagar antes de", payNow: "💳 Pagar ahora", paid: "✅ Ya pagué", status: "🔎 Ver estado",
    sendRef: "Envía el número de operación (o una captura de pantalla).", refThanks: "¡Recibido! Verificaremos tu pago y te avisaremos aquí.", refNeedText: "Escribe el número de operación como texto.",
    st_pending: "Esperando tu pago", st_verifying: "Verificando tu pago", st_paid: "Pago confirmado", st_rejected: "Pago rechazado", st_expired: "Orden vencida", ful_done: "Entregado ✅", ful_failed: "Estamos terminando tu entrega; te avisaremos.",
    noSubs: "Aún no tienes suscripciones. Toca Comprar.", subLine: "{label} · {status} · vence {date}", s_active: "activa", s_grace: "en gracia", s_expired: "vencida", s_suspended: "suspendida", myLink: "🔗 Enlace de {label}", linkIs: "Tu enlace (pégalo en tu app):",
    helpText: "Para ayuda escríbenos{support}. Si ya pagaste, toca «Mis suscripciones» o «Ver estado».", chooseLang: "Elige tu idioma:", error: "Algo salió mal. Intenta de nuevo en un momento.", unknown: "No te entendí. Usa el menú.", noPlans: "Por ahora no hay planes para ese país.", badCountry: "Ese país no está disponible. Elige de la lista.",
  },
  en: {
    welcome: "Hi! I'm the {brand} assistant. What would you like to do?", buy: "🛒 Buy", subs: "📋 My subscriptions", help: "❓ Help", lang: "🌐 Language", back: "⬅️ Menu",
    chooseCountry: "Which country will you pay from? Pick one or type the 2-letter code (e.g. PE).", choosePlan: "Choose your plan:", chooseMethod: "How would you like to pay?",
    chooseMode: "You already have a subscription. What do you prefer?", modeKeep: "🔁 Keep mine (add days)", modeReplace: "♻️ New one, revoke the old (days are added)", modeNew: "➕ An additional subscription",
    chooseSub: "Which subscription?", orderTitle: "🧾 Order created", amount: "Amount", method: "Method", orderExpires: "Pay before", payNow: "💳 Pay now", paid: "✅ I've paid", status: "🔎 Check status",
    sendRef: "Send the transaction number (or a screenshot).", refThanks: "Received! We'll verify your payment and notify you here.", refNeedText: "Please type the transaction number as text.",
    st_pending: "Waiting for your payment", st_verifying: "Verifying your payment", st_paid: "Payment confirmed", st_rejected: "Payment rejected", st_expired: "Order expired", ful_done: "Delivered ✅", ful_failed: "We're finishing your delivery; we'll notify you.",
    noSubs: "You don't have subscriptions yet. Tap Buy.", subLine: "{label} · {status} · expires {date}", s_active: "active", s_grace: "in grace", s_expired: "expired", s_suspended: "suspended", myLink: "🔗 Link for {label}", linkIs: "Your link (paste it into your app):",
    helpText: "For help, contact us{support}. If you already paid, tap “My subscriptions” or “Check status”.", chooseLang: "Choose your language:", error: "Something went wrong. Please try again shortly.", unknown: "I didn't understand. Use the menu.", noPlans: "There are no plans for that country right now.", badCountry: "That country isn't available. Pick from the list.",
  },
  ru: {
    welcome: "Привет! Я помощник {brand}. Что хотите сделать?", buy: "🛒 Купить", subs: "📋 Мои подписки", help: "❓ Помощь", lang: "🌐 Язык", back: "⬅️ Меню",
    chooseCountry: "Из какой страны вы будете платить? Выберите или введите код из 2 букв (например, RU).", choosePlan: "Выберите тариф:", chooseMethod: "Как хотите оплатить?",
    chooseMode: "У вас уже есть подписка. Что предпочитаете?", modeKeep: "🔁 Сохранить мою (добавить дни)", modeReplace: "♻️ Новая, старую отозвать (дни добавятся)", modeNew: "➕ Дополнительная подписка",
    chooseSub: "Какая подписка?", orderTitle: "🧾 Заказ создан", amount: "Сумма", method: "Способ", orderExpires: "Оплатить до", payNow: "💳 Оплатить", paid: "✅ Я оплатил", status: "🔎 Статус",
    sendRef: "Отправьте номер операции (или скриншот).", refThanks: "Получено! Мы проверим оплату и сообщим здесь.", refNeedText: "Введите номер операции текстом.",
    st_pending: "Ожидаем оплату", st_verifying: "Проверяем оплату", st_paid: "Оплата подтверждена", st_rejected: "Оплата отклонена", st_expired: "Заказ просрочен", ful_done: "Выдано ✅", ful_failed: "Завершаем выдачу; сообщим вам.",
    noSubs: "У вас пока нет подписок. Нажмите «Купить».", subLine: "{label} · {status} · до {date}", s_active: "активна", s_grace: "льготный период", s_expired: "истекла", s_suspended: "приостановлена", myLink: "🔗 Ссылка: {label}", linkIs: "Ваша ссылка (вставьте в приложение):",
    helpText: "Если нужна помощь, напишите нам{support}. Если вы уже оплатили, нажмите «Мои подписки» или «Статус».", chooseLang: "Выберите язык:", error: "Что-то пошло не так. Повторите чуть позже.", unknown: "Не понял. Используйте меню.", noPlans: "Для этой страны пока нет тарифов.", badCountry: "Эта страна недоступна. Выберите из списка.",
  },
  zh: {
    welcome: "你好！我是 {brand} 助手。想做什么？", buy: "🛒 购买", subs: "📋 我的订阅", help: "❓ 帮助", lang: "🌐 语言", back: "⬅️ 菜单",
    chooseCountry: "您从哪个国家付款？请选择或输入两位国家代码（如 PE）。", choosePlan: "选择套餐：", chooseMethod: "如何付款？",
    chooseMode: "您已有订阅。您想怎么做？", modeKeep: "🔁 保留现有订阅（增加天数）", modeReplace: "♻️ 新订阅并撤销旧订阅（天数会合并）", modeNew: "➕ 另外增加一个订阅",
    chooseSub: "选择哪个订阅？", orderTitle: "🧾 订单已创建", amount: "金额", method: "方式", orderExpires: "请在此之前付款", payNow: "💳 立即付款", paid: "✅ 我已付款", status: "🔎 查看状态",
    sendRef: "请发送交易编号（或截图）。", refThanks: "已收到！我们会核实付款并在此通知您。", refNeedText: "请以文字输入交易编号。",
    st_pending: "等待付款", st_verifying: "正在核实付款", st_paid: "付款已确认", st_rejected: "付款被拒绝", st_expired: "订单已过期", ful_done: "已交付 ✅", ful_failed: "正在完成交付，稍后通知您。",
    noSubs: "您还没有订阅。请点击购买。", subLine: "{label} · {status} · 到期 {date}", s_active: "有效", s_grace: "宽限期", s_expired: "已到期", s_suspended: "已暂停", myLink: "🔗 {label} 的链接", linkIs: "您的链接（粘贴到应用中）：",
    helpText: "需要帮助请联系我们{support}。如已付款，请点“我的订阅”或“查看状态”。", chooseLang: "选择语言：", error: "出错了，请稍后再试。", unknown: "我没听懂，请使用菜单。", noPlans: "该国家暂无套餐。", badCountry: "该国家不可用，请从列表中选择。",
  },
  ar: {
    welcome: "مرحباً! أنا مساعد {brand}. ماذا تريد أن تفعل؟", buy: "🛒 شراء", subs: "📋 اشتراكاتي", help: "❓ مساعدة", lang: "🌐 اللغة", back: "⬅️ القائمة",
    chooseCountry: "من أي دولة ستدفع؟ اختر أو اكتب الرمز من حرفين (مثل PE).", choosePlan: "اختر باقتك:", chooseMethod: "كيف تريد الدفع؟",
    chooseMode: "لديك اشتراك بالفعل. ماذا تفضّل؟", modeKeep: "🔁 الاحتفاظ باشتراكي (إضافة أيام)", modeReplace: "♻️ اشتراك جديد وإلغاء القديم (تُضاف أيامه)", modeNew: "➕ اشتراك إضافي",
    chooseSub: "أي اشتراك؟", orderTitle: "🧾 تم إنشاء الطلب", amount: "المبلغ", method: "الطريقة", orderExpires: "ادفع قبل", payNow: "💳 ادفع الآن", paid: "✅ لقد دفعت", status: "🔎 عرض الحالة",
    sendRef: "أرسل رقم العملية (أو لقطة شاشة).", refThanks: "تم الاستلام! سنتحقق من دفعتك ونُعلمك هنا.", refNeedText: "اكتب رقم العملية كنص.",
    st_pending: "بانتظار دفعتك", st_verifying: "جارٍ التحقق من دفعتك", st_paid: "تم تأكيد الدفع", st_rejected: "تم رفض الدفع", st_expired: "انتهى الطلب", ful_done: "تم التسليم ✅", ful_failed: "نُنهي التسليم وسنُعلمك.",
    noSubs: "ليس لديك اشتراكات بعد. اضغط شراء.", subLine: "{label} · {status} · ينتهي {date}", s_active: "فعّال", s_grace: "فترة سماح", s_expired: "منتهٍ", s_suspended: "موقوف", myLink: "🔗 رابط {label}", linkIs: "رابطك (الصقه في التطبيق):",
    helpText: "للمساعدة تواصل معنا{support}. إذا دفعت بالفعل فاضغط «اشتراكاتي» أو «عرض الحالة».", chooseLang: "اختر لغتك:", error: "حدث خطأ. حاول مجدداً بعد قليل.", unknown: "لم أفهم. استخدم القائمة.", noPlans: "لا توجد باقات لهذه الدولة حالياً.", badCountry: "هذه الدولة غير متاحة. اختر من القائمة.",
  },
  hi: {
    welcome: "नमस्ते! मैं {brand} का सहायक हूँ। आप क्या करना चाहेंगे?", buy: "🛒 खरीदें", subs: "📋 मेरी सदस्यताएँ", help: "❓ मदद", lang: "🌐 भाषा", back: "⬅️ मेनू",
    chooseCountry: "आप किस देश से भुगतान करेंगे? चुनें या 2 अक्षर का कोड लिखें (जैसे IN)।", choosePlan: "अपना प्लान चुनें:", chooseMethod: "आप कैसे भुगतान करना चाहेंगे?",
    chooseMode: "आपकी पहले से एक सदस्यता है। आप क्या चाहेंगे?", modeKeep: "🔁 मेरी रखें (दिन जोड़ें)", modeReplace: "♻️ नई लें, पुरानी रद्द करें (दिन जुड़ेंगे)", modeNew: "➕ एक अतिरिक्त सदस्यता",
    chooseSub: "कौन-सी सदस्यता?", orderTitle: "🧾 ऑर्डर बन गया", amount: "राशि", method: "तरीका", orderExpires: "इससे पहले भुगतान करें", payNow: "💳 अभी भुगतान करें", paid: "✅ मैंने भुगतान कर दिया", status: "🔎 स्थिति देखें",
    sendRef: "लेन-देन संख्या (या स्क्रीनशॉट) भेजें।", refThanks: "मिल गया! हम भुगतान जाँचकर यहीं बताएँगे।", refNeedText: "कृपया लेन-देन संख्या टेक्स्ट में लिखें।",
    st_pending: "आपके भुगतान की प्रतीक्षा", st_verifying: "भुगतान की जाँच हो रही है", st_paid: "भुगतान की पुष्टि हुई", st_rejected: "भुगतान अस्वीकृत", st_expired: "ऑर्डर समाप्त", ful_done: "डिलीवर हो गया ✅", ful_failed: "डिलीवरी पूरी कर रहे हैं; हम बताएँगे।",
    noSubs: "अभी आपकी कोई सदस्यता नहीं है। खरीदें दबाएँ।", subLine: "{label} · {status} · समाप्ति {date}", s_active: "सक्रिय", s_grace: "अनुग्रह अवधि", s_expired: "समाप्त", s_suspended: "निलंबित", myLink: "🔗 {label} का लिंक", linkIs: "आपका लिंक (ऐप में पेस्ट करें):",
    helpText: "मदद के लिए हमसे संपर्क करें{support}। यदि भुगतान कर चुके हैं तो «मेरी सदस्यताएँ» या «स्थिति देखें» दबाएँ।", chooseLang: "अपनी भाषा चुनें:", error: "कुछ गलत हो गया। थोड़ी देर में फिर कोशिश करें।", unknown: "समझ नहीं आया। मेनू का उपयोग करें।", noPlans: "इस देश के लिए अभी कोई प्लान नहीं है।", badCountry: "यह देश उपलब्ध नहीं है। सूची से चुनें।",
  },
  bn: {
    welcome: "হ্যালো! আমি {brand} সহকারী। আপনি কী করতে চান?", buy: "🛒 কিনুন", subs: "📋 আমার সাবস্ক্রিপশন", help: "❓ সাহায্য", lang: "🌐 ভাষা", back: "⬅️ মেনু",
    chooseCountry: "আপনি কোন দেশ থেকে পেমেন্ট করবেন? বেছে নিন বা ২ অক্ষরের কোড লিখুন (যেমন BD)।", choosePlan: "আপনার প্ল্যান বেছে নিন:", chooseMethod: "কীভাবে পেমেন্ট করবেন?",
    chooseMode: "আপনার আগে থেকেই একটি সাবস্ক্রিপশন আছে। কী চান?", modeKeep: "🔁 আমারটি রাখুন (দিন যোগ হবে)", modeReplace: "♻️ নতুন নিন, পুরনোটি বাতিল (দিন যোগ হবে)", modeNew: "➕ আরেকটি অতিরিক্ত সাবস্ক্রিপশন",
    chooseSub: "কোন সাবস্ক্রিপশন?", orderTitle: "🧾 অর্ডার তৈরি হয়েছে", amount: "পরিমাণ", method: "পদ্ধতি", orderExpires: "এর আগে পেমেন্ট করুন", payNow: "💳 এখনই পেমেন্ট", paid: "✅ আমি পেমেন্ট করেছি", status: "🔎 অবস্থা দেখুন",
    sendRef: "লেনদেন নম্বর (বা স্ক্রিনশট) পাঠান।", refThanks: "পেয়েছি! আমরা পেমেন্ট যাচাই করে এখানে জানাব।", refNeedText: "লেনদেন নম্বর টেক্সট হিসেবে লিখুন।",
    st_pending: "আপনার পেমেন্টের অপেক্ষা", st_verifying: "পেমেন্ট যাচাই হচ্ছে", st_paid: "পেমেন্ট নিশ্চিত", st_rejected: "পেমেন্ট প্রত্যাখ্যাত", st_expired: "অর্ডারের মেয়াদ শেষ", ful_done: "সরবরাহ হয়েছে ✅", ful_failed: "সরবরাহ শেষ করছি; জানাব।",
    noSubs: "এখনও কোনো সাবস্ক্রিপশন নেই। কিনুন চাপুন।", subLine: "{label} · {status} · মেয়াদ {date}", s_active: "সক্রিয়", s_grace: "গ্রেস সময়", s_expired: "মেয়াদোত্তীর্ণ", s_suspended: "স্থগিত", myLink: "🔗 {label} এর লিংক", linkIs: "আপনার লিংক (অ্যাপে পেস্ট করুন):",
    helpText: "সাহায্যের জন্য আমাদের লিখুন{support}। পেমেন্ট করে থাকলে «আমার সাবস্ক্রিপশন» বা «অবস্থা দেখুন» চাপুন।", chooseLang: "আপনার ভাষা বেছে নিন:", error: "কিছু ভুল হয়েছে। একটু পরে আবার চেষ্টা করুন।", unknown: "বুঝতে পারিনি। মেনু ব্যবহার করুন।", noPlans: "এই দেশের জন্য এখন কোনো প্ল্যান নেই।", badCountry: "এই দেশ উপলব্ধ নয়। তালিকা থেকে বেছে নিন।",
  },
};
const X = require("./strings2");
const X3 = require("./strings3"), X4 = require("./strings4"), X5 = require("./strings5"), X6 = require("./strings6"), X7 = require("./strings7"), X8 = require("./strings8"), X9 = require("./strings9"), X10 = require("./strings10"), X11 = require("./strings11");
for (const l of Object.keys(S)) S[l] = { ...S[l], ...(X[l] || {}), ...(X3[l] || {}), ...(X4[l] || {}), ...(X5[l] || {}), ...(X6[l] || {}), ...(X7[l] || {}), ...(X8[l] || {}), ...(X9[l] || {}), ...(X10[l] || {}), ...(X11[l] || {}) };
for (const l of Object.keys(S)) for (const k of Object.keys(S.en)) if (S[l][k] === undefined) S[l][k] = S.en[k]; // lo aún sin traducir sale en inglés
const LANGS = Object.keys(S);
const norm = (c) => { const b = String(c || "").toLowerCase().split(/[-_]/)[0]; return S[b] ? b : null; };
function t(lang, key, vars = {}) {
  let s = (S[lang] && S[lang][key]) ?? S.en[key] ?? key;
  for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}
module.exports = { t, norm, LANGS, S };
