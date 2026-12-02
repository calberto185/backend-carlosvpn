// Flujo de compra guiado: pasos numerados, sin callejones sin salida. Sin traducción propia → inglés.
module.exports = {
  es: {
    stepPlan: "🛒 Paso 1 de 3 · Elige tu plan\n🌍 Pagas desde: {country}", stepMethod: "💳 Paso 2 de 3 · ¿Cómo quieres pagar?\n📦 {plan} — {price}", stepPay: "🧾 Paso 3 de 3 · Realiza tu pago",
    payStep1: "1️⃣ Paga {amount} con {method}:", payStep2: "2️⃣ Cuando pagues, pulsa «✅ Ya pagué» y envía tu comprobante (captura o número de operación).",
    noMethods: "😕 Por ahora no tenemos métodos de pago disponibles para {country}.\n\nPuedes elegir otro país desde el que puedas pagar, o escribirnos y te ayudamos.", changeCountry: "🌍 País: {country} (cambiar)", chooseOtherCountry: "🌍 Elegir otro país", backPlans: "⬅️ Planes", contactSupport: "💬 Hablar con soporte",
    useButtons: "👆 Elige una opción con los botones del mensaje anterior. Para volver atrás usa ⬅️, o escribe /start para empezar de nuevo.",
    pickSelling: "¿Desde qué país pagarás? Elige uno de los países donde atendemos, o busca otro país escribiendo su nombre:", moreCountries: "🔎 Otro país (lista completa)",
    sendRef: "📎 Envía tu comprobante: una foto o captura del pago, o el número de operación.", refThanks: "✅ ¡Recibido! Verificaremos tu pago y te avisaremos aquí. Normalmente tarda pocos minutos.",
  },
  en: {
    stepPlan: "🛒 Step 1 of 3 · Choose your plan\n🌍 Paying from: {country}", stepMethod: "💳 Step 2 of 3 · How would you like to pay?\n📦 {plan} — {price}", stepPay: "🧾 Step 3 of 3 · Make your payment",
    payStep1: "1️⃣ Pay {amount} with {method}:", payStep2: "2️⃣ When you've paid, tap “✅ I've paid” and send your proof (screenshot or transaction number).",
    noMethods: "😕 We don't have payment methods available for {country} yet.\n\nYou can choose another country you can pay from, or write to us and we'll help.", changeCountry: "🌍 Country: {country} (change)", chooseOtherCountry: "🌍 Choose another country", backPlans: "⬅️ Plans", contactSupport: "💬 Talk to support",
    useButtons: "👆 Pick an option with the buttons in the previous message. Use ⬅️ to go back, or type /start to begin again.",
    pickSelling: "Which country will you pay from? Pick one of the countries we serve, or type a country name to search:", moreCountries: "🔎 Another country (full list)",
    sendRef: "📎 Send your proof: a photo or screenshot of the payment, or the transaction number.", refThanks: "✅ Received! We'll verify your payment and notify you here. It usually takes a few minutes.",
  },
  ru: {
    stepPlan: "🛒 Шаг 1 из 3 · Выберите тариф\n🌍 Оплата из страны: {country}", stepMethod: "💳 Шаг 2 из 3 · Как хотите оплатить?\n📦 {plan} — {price}", stepPay: "🧾 Шаг 3 из 3 · Оплатите заказ",
    payStep1: "1️⃣ Оплатите {amount} через {method}:", payStep2: "2️⃣ После оплаты нажмите «✅ Я оплатил» и отправьте подтверждение (скриншот или номер операции).",
    noMethods: "😕 Для страны {country} пока нет доступных способов оплаты.\n\nВыберите другую страну, из которой можете оплатить, или напишите нам — поможем.", changeCountry: "🌍 Страна: {country} (изменить)", chooseOtherCountry: "🌍 Выбрать другую страну", backPlans: "⬅️ Тарифы", contactSupport: "💬 Написать в поддержку",
    useButtons: "👆 Выберите вариант кнопками в предыдущем сообщении. Для возврата — ⬅️, чтобы начать заново — /start.",
    pickSelling: "Из какой страны будете платить? Выберите из списка стран, где мы работаем, или введите название страны для поиска:", moreCountries: "🔎 Другая страна (полный список)",
    sendRef: "📎 Отправьте подтверждение: фото или скриншот оплаты либо номер операции.", refThanks: "✅ Получено! Мы проверим оплату и сообщим здесь. Обычно это занимает несколько минут.",
  },
};
