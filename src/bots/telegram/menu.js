// Botón «Menú» de Telegram (junto al de adjuntar) y textos del perfil del bot, en los 7 idiomas.
// Se registra al arrancar el bot: setMyCommands por idioma + botón de menú con los comandos +
// descripción («¿Qué puede hacer este bot?», lo que se ve en un chat vacío) y descripción corta (perfil).
const CMDS = ["start", "buy", "myvpn", "sos", "payments", "support", "web", "invite", "lang"];
const T = {
  es: { start: "Menú principal", buy: "Ver planes y comprar", myvpn: "Mi VPN: estado, enlace y QR", sos: "🚨 El VPN no funciona", payments: "Mis pagos", support: "Hablar con soporte", web: "Acceso a la web mivpn", invite: "Invitar amigos y ganar días", lang: "Cambiar idioma",
    about: "{brand}: VPN rápida y estable que funciona donde otras se bloquean.\n\n• Compra o renueva en minutos\n• Tu enlace y QR para Happ, v2rayNG y otras apps\n• Soporte en este chat\n\nPulsa «Iniciar» para empezar.", short: "{brand} — VPN estable. Compra, renueva y recibe soporte aquí." },
  en: { start: "Main menu", buy: "See plans and buy", myvpn: "My VPN: status, link and QR", sos: "🚨 VPN not working", payments: "My payments", support: "Talk to support", web: "Access the mivpn website", invite: "Invite friends, earn days", lang: "Change language",
    about: "{brand}: a fast, stable VPN that works where others get blocked.\n\n• Buy or renew in minutes\n• Your link and QR for Happ, v2rayNG and other apps\n• Support right in this chat\n\nTap “Start” to begin.", short: "{brand} — stable VPN. Buy, renew and get support here." },
  ru: { start: "Главное меню", buy: "Тарифы и покупка", myvpn: "Мой VPN: статус, ссылка и QR", sos: "🚨 VPN не работает", payments: "Мои платежи", support: "Написать в поддержку", web: "Вход на сайт mivpn", invite: "Пригласить друзей и получить дни", lang: "Сменить язык",
    about: "{brand}: быстрый и стабильный VPN, который работает там, где другие блокируют.\n\n• Покупка и продление за пару минут\n• Ваша ссылка и QR для Happ, v2rayNG и других приложений\n• Поддержка прямо в этом чате\n\nНажмите «Начать».", short: "{brand} — стабильный VPN. Покупка, продление и поддержка здесь." },
  zh: { start: "主菜单", buy: "查看套餐并购买", myvpn: "我的 VPN：状态、链接和二维码", sos: "🚨 VPN 无法使用", payments: "我的付款", support: "联系客服", web: "访问 mivpn 网站", invite: "邀请好友赚天数", lang: "更改语言",
    about: "{brand}：快速稳定的 VPN，在其他服务被封锁的地方依然可用。\n\n• 几分钟内购买或续费\n• 适用于 Happ、v2rayNG 等应用的链接和二维码\n• 在此聊天中获得客服支持\n\n点击“开始”。", short: "{brand} — 稳定的 VPN。在这里购买、续费并获得支持。" },
  ar: { start: "القائمة الرئيسية", buy: "عرض الخطط والشراء", myvpn: "الـVPN الخاص بي: الحالة والرابط ورمز QR", sos: "🚨 الـVPN لا يعمل", payments: "مدفوعاتي", support: "التحدث إلى الدعم", web: "الدخول إلى موقع mivpn", invite: "ادعُ أصدقاءك واربح أيامًا", lang: "تغيير اللغة",
    about: "{brand}: VPN سريع ومستقر يعمل حيث يُحجب غيره.\n\n• الشراء أو التجديد خلال دقائق\n• رابطك ورمز QR لتطبيقات Happ وv2rayNG وغيرها\n• الدعم في هذه المحادثة\n\nاضغط «ابدأ».", short: "{brand} — VPN مستقر. اشترِ وجدّد واحصل على الدعم هنا." },
  hi: { start: "मुख्य मेनू", buy: "प्लान देखें और खरीदें", myvpn: "मेरा VPN: स्थिति, लिंक और QR", sos: "🚨 VPN काम नहीं कर रहा", payments: "मेरे भुगतान", support: "सहायता से बात करें", web: "mivpn वेबसाइट पर जाएँ", invite: "दोस्तों को बुलाएँ, दिन पाएँ", lang: "भाषा बदलें",
    about: "{brand}: तेज़ और स्थिर VPN जो वहाँ भी चलता है जहाँ दूसरे ब्लॉक हो जाते हैं।\n\n• मिनटों में खरीदें या नवीनीकरण करें\n• Happ, v2rayNG और अन्य ऐप के लिए आपका लिंक और QR\n• इसी चैट में सहायता\n\nशुरू करने के लिए «Start» दबाएँ।", short: "{brand} — स्थिर VPN। यहीं खरीदें, नवीनीकरण करें और सहायता पाएँ।" },
  bn: { start: "প্রধান মেনু", buy: "প্ল্যান দেখুন ও কিনুন", myvpn: "আমার VPN: অবস্থা, লিংক ও QR", sos: "🚨 VPN কাজ করছে না", payments: "আমার পেমেন্ট", support: "সাপোর্টের সাথে কথা বলুন", web: "mivpn ওয়েবসাইটে যান", invite: "বন্ধুদের আমন্ত্রণ জানিয়ে দিন পান", lang: "ভাষা পরিবর্তন",
    about: "{brand}: দ্রুত ও স্থিতিশীল VPN, যেখানে অন্যগুলো ব্লক হয় সেখানেও কাজ করে।\n\n• কয়েক মিনিটে কিনুন বা নবায়ন করুন\n• Happ, v2rayNG ও অন্যান্য অ্যাপের জন্য আপনার লিংক ও QR\n• এই চ্যাটেই সাপোর্ট\n\nশুরু করতে «Start» চাপুন।", short: "{brand} — স্থিতিশীল VPN। এখানেই কিনুন, নবায়ন করুন ও সাপোর্ট পান।" },
};
// Comando → acción del menú del bot.
const CMD_KEYS = { buy: "kb_plans", myvpn: "kb_vpn", sos: "kb_panic", payments: "kb_payments", support: "kb_support", web: "kb_web", invite: "kb_invite", renew: "kb_renew" };

// about / short: lo editado en el panel por idioma (lo vacío usa los textos de aquí).
async function setupMenu(tg, { brand = "VPN", defaultLang = "ru", about = {}, short = {} } = {}) {
  const fill = (s) => s.split("{brand}").join(brand);
  const tx = (l, k) => ((k === "about" ? about : short)[l] ? (k === "about" ? about : short)[l] : T[l][k]);
  const list = (l) => CMDS.map((c) => ({ command: c, description: T[l][c].slice(0, 256) }));
  const def = T[defaultLang] ? defaultLang : "ru";
  const out = { ok: 0, failed: 0 };
  const step = async (method, params) => { try { await tg.call(method, params); out.ok++; } catch (e) { out.failed++; console.error(`[bot] ${method}:`, e.message); } };
  // Sin language_code = para cualquier idioma no listado (el principal del servicio).
  await step("setMyCommands", { commands: list(def) });
  await step("setMyDescription", { description: fill(tx(def, "about")).slice(0, 512) });
  await step("setMyShortDescription", { short_description: fill(tx(def, "short")).slice(0, 120) });
  for (const l of Object.keys(T)) {
    await step("setMyCommands", { commands: list(l), language_code: l });
    await step("setMyDescription", { description: fill(tx(l, "about")).slice(0, 512), language_code: l });
    await step("setMyShortDescription", { short_description: fill(tx(l, "short")).slice(0, 120), language_code: l });
  }
  await step("setChatMenuButton", { menu_button: { type: "commands" } }); // botón «Menú» junto al de adjuntar
  return out;
}

// Nombre y foto del bot (panel → Mensajes → Perfil de los bots). Solo cuando cambió la versión o es otro bot
// (Telegram limita mucho estos cambios). Devuelve { ok, errors, photo }.
async function applyIdentity(tg, api, p, { defaultLang = "ru", force = false, account = "" } = {}) {
  const pr = p.profile || {}, prev = p.applied || {};
  if (!force && prev.version === p.version && prev.account === account) return null;
  const errors = [];
  const step = async (method, params) => { try { await tg.call(method, params); } catch (e) { errors.push(`${method}${params.language_code ? ` (${params.language_code})` : ""}: ${e.message}`); } };
  const names = pr.name || {};
  const def = names[defaultLang] || names.es || Object.values(names)[0] || "";
  const namesKey = JSON.stringify(names);
  // Solo si los nombres cambiaron (o es otro bot): Telegram limita mucho setMyName.
  if ((namesKey !== (prev.names || "{}") || prev.account !== account) && (def || Object.keys(names).length || prev.names)) {
    await step("setMyName", { name: def.slice(0, 64) }); // vacío = vuelve al nombre de @BotFather
    for (const l of Object.keys(T)) await step("setMyName", { name: String(names[l] || "").slice(0, 64), language_code: l });
  }
  let photo = prev.photo || "";
  if (pr.photo && (pr.photo !== prev.photo || prev.account !== account)) {
    try { await tg.setProfilePhoto(await api.asset(p.photo_url)); photo = pr.photo; } catch (e) { errors.push(`foto: ${e.message}`); }
  }
  return { ok: !errors.length, errors, photo, names: errors.some((e) => e.startsWith("setMyName")) ? prev.names || "" : namesKey };
}

module.exports = { setupMenu, applyIdentity, CMD_KEYS, CMDS };
