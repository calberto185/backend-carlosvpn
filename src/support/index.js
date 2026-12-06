// Soporte: respuestas rápidas (plantillas para contestar a clientes desde la web o desde Telegram con /atajo)
// y preguntas frecuentes (se muestran en el bot y en la tienda). Textos por idioma; se usa el del cliente.
const crypto = require("crypto");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const LANGS = ["es", "en", "ru", "zh", "ar", "hi", "bn"];
const SHORT = /^[a-z0-9_]{2,24}$/;
const C = (db, n) => db.collection(n);
const pick = (o, lang) => (o && (o[lang] || o.es || o.en || Object.values(o).find(Boolean))) || "";
function texts(v, max, name) {
  const out = {};
  for (const [l, x] of Object.entries(v || {})) {
    if (!LANGS.includes(l)) continue;
    const s = String(x || "").trim(); if (!s) continue;
    if (s.length > max) throw err(`${name}: máx. ${max} caracteres`);
    out[l] = s;
  }
  if (!Object.keys(out).length) throw err(`${name}: escribe al menos un idioma`);
  return out;
}
const view = ({ _id, ...x }) => x;

// ---- Respuestas rápidas ----
async function listReplies(db) { return (await C(db, "quick_replies").find({}).toArray()).map(view).sort((a, b) => a.shortcut.localeCompare(b.shortcut)); }
async function saveReply(db, b = {}, { by = null } = {}) {
  const shortcut = String(b.shortcut || "").trim().toLowerCase().replace(/^\//, "");
  if (!SHORT.test(shortcut)) throw err("Atajo: 2-24 letras minúsculas, números o _ (se usa como /atajo)");
  const title = String(b.title || "").trim().slice(0, 80) || shortcut;
  const doc = { shortcut, title, texts: texts(b.texts, 2000, "Texto"), updatedAt: new Date() };
  const dup = await C(db, "quick_replies").findOne({ shortcut });
  if (b.id) {
    if (!(await C(db, "quick_replies").findOne({ id: b.id }))) throw err("No existe", "NOT_FOUND");
    if (dup && dup.id !== b.id) throw err("Ya existe ese atajo");
    await C(db, "quick_replies").updateOne({ id: b.id }, { $set: { ...doc, updated_by: by } });
    return view(await C(db, "quick_replies").findOne({ id: b.id }));
  }
  if (dup) throw err("Ya existe ese atajo");
  const full = { id: crypto.randomUUID(), ...doc, uses: 0, created_by: by, createdAt: new Date() };
  await C(db, "quick_replies").insertOne(full); return view(full);
}
async function deleteReply(db, id) { if (!(await C(db, "quick_replies").findOne({ id }))) throw err("No existe", "NOT_FOUND"); await C(db, "quick_replies").deleteOne({ id }); }
// Texto listo para un cliente: su idioma y {name}. Cuenta el uso.
async function render(db, shortcut, client) {
  const r = await C(db, "quick_replies").findOne({ shortcut: String(shortcut || "").toLowerCase().replace(/^\//, "") });
  if (!r) return null;
  await C(db, "quick_replies").updateOne({ id: r.id }, { $set: { uses: (r.uses || 0) + 1, last_used_at: new Date() } });
  const lang = (client && client.lang) || "es";
  return pick(r.texts, lang).split("{name}").join((client && client.name) || "");
}

// ---- Preguntas frecuentes ----
async function listFaq(db) { return (await C(db, "faq").find({}).toArray()).map(view).sort((a, b) => (a.sort || 0) - (b.sort || 0)); }
async function saveFaq(db, b = {}) {
  const doc = { q: texts(b.q, 200, "Pregunta"), a: texts(b.a, 2000, "Respuesta"), active: b.active !== false, sort: Number.isInteger(Number(b.sort)) ? Number(b.sort) : 0, updatedAt: new Date() };
  if (b.id) {
    if (!(await C(db, "faq").findOne({ id: b.id }))) throw err("No existe", "NOT_FOUND");
    await C(db, "faq").updateOne({ id: b.id }, { $set: doc }); return view(await C(db, "faq").findOne({ id: b.id }));
  }
  const full = { id: crypto.randomUUID(), ...doc, createdAt: new Date() };
  await C(db, "faq").insertOne(full); return view(full);
}
async function deleteFaq(db, id) { if (!(await C(db, "faq").findOne({ id }))) throw err("No existe", "NOT_FOUND"); await C(db, "faq").deleteOne({ id }); }
// Lo que ve el cliente: solo activas, en su idioma.
async function publicFaq(db, lang = "es") {
  return (await listFaq(db)).filter((f) => f.active).map((f) => ({ id: f.id, q: pick(f.q, lang), a: pick(f.a, lang) }));
}

// Preguntas iniciales (una sola vez; luego se editan o borran libremente).
const SEED = [
  { q: { es: "¿Cómo me conecto?", en: "How do I connect?", ru: "Как подключиться?" },
    a: { es: "Al confirmarse tu pago recibes tu enlace personal. En el bot abre «📲 Config y QR» (o «Mi VPN» en tu cuenta web), sigue la guía para tu dispositivo e importa el enlace en la app. Si algo no funciona, escríbenos desde «Soporte».",
      en: "Once your payment is confirmed you get your personal link. In the bot open “📲 Config & QR” (or “My VPN” in your web account), follow the guide for your device and import the link into the app. If something doesn't work, write to us from “Support”.",
      ru: "После подтверждения оплаты вы получите личную ссылку. В боте откройте «📲 Конфиг и QR» (или «Мой VPN» в личном кабинете), следуйте инструкции для вашего устройства и импортируйте ссылку в приложение. Если что-то не работает — напишите в «Поддержку»." } },
  { q: { es: "¿En cuántos dispositivos puedo usarlo?", en: "How many devices can I use?", ru: "На скольких устройствах можно пользоваться?" },
    a: { es: "Depende de tu plan; el límite aparece al elegirlo y en «Mi VPN». Desde ahí también puedes ver y quitar dispositivos.", en: "It depends on your plan; the limit is shown when you choose it and in “My VPN”, where you can also see and remove devices.", ru: "Зависит от тарифа: лимит указан при выборе и в разделе «Мой VPN», где можно посмотреть и удалить устройства." } },
  { q: { es: "¿Cómo pago y cuándo se activa?", en: "How do I pay and when is it activated?", ru: "Как оплатить и когда активируется?" },
    a: { es: "Al comprar ves los métodos disponibles para tu país. Los automáticos (cripto, pasarela) se activan apenas pagas. En los demás envías el comprobante y lo activamos al verificarlo.", en: "When buying you see the methods available for your country. Automatic ones (crypto, gateway) activate as soon as you pay. For the others, send the receipt and we activate it once verified.", ru: "При покупке вы видите способы оплаты для вашей страны. Автоматические (крипто, платёжный шлюз) активируются сразу после оплаты. Для остальных отправьте чек — активируем после проверки." } },
  { q: { es: "¿Cómo renuevo?", en: "How do I renew?", ru: "Как продлить?" },
    a: { es: "Pulsa «🔄 Renovar» en el bot o «Comprar o renovar» en tu cuenta. Si eliges mantener tu suscripción, los días se suman y tu enlace sigue igual.", en: "Tap “🔄 Renew” in the bot or “Buy or renew” in your account. If you keep your subscription, the days are added and your link stays the same.", ru: "Нажмите «🔄 Продлить» в боте или «Купить или продлить» в кабинете. Если оставить текущую подписку, дни добавятся, а ссылка не изменится." } },
  { q: { es: "¿Qué pasa si se vence?", en: "What happens when it expires?", ru: "Что будет, когда закончится?" },
    a: { es: "Te avisamos antes. Tras el vencimiento tienes unos días de gracia; luego el servicio se pausa y vuelve solo en cuanto renuevas.", en: "We remind you beforehand. After expiry you get a few grace days; then the service pauses and comes back as soon as you renew.", ru: "Мы напомним заранее. После окончания есть несколько льготных дней, затем сервис приостанавливается и автоматически возобновляется после продления." } },
];
async function seedFaq(db) {
  const s = C(db, "settings");
  if (await s.findOne({ id: "faq_seeded" })) return 0;
  if ((await C(db, "faq").find({}).toArray()).length === 0) for (const [i, f] of SEED.entries()) await C(db, "faq").insertOne({ id: crypto.randomUUID(), ...f, active: true, sort: i, createdAt: new Date(), updatedAt: new Date() });
  await s.insertOne({ id: "faq_seeded", at: new Date() });
  return SEED.length;
}

module.exports = { listReplies, saveReply, deleteReply, render, listFaq, saveFaq, deleteFaq, publicFaq, seedFaq, SHORT, LANGS };
