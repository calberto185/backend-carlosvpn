// Textos del área de clientes que se envían fuera del bot: acceso creado por el admin (clave temporal o enlace)
// y el código de un dispositivo nuevo por correo. 7 idiomas, mismo tono que el bot.
const settings = require("../admin/settings");
const { normalize } = require("../i18n");

const T = {
  es: {
    signupSubject: "{brand}: confirma tu correo", signupCode: "Tu código para crear tu cuenta en {brand}: {code}\nCaduca en 15 minutos. Escríbelo en la página de registro.\nSi no fuiste tú, ignora este correo.",
    subject: "{brand}: tu cuenta web", codeSubject: "{brand}: tu código de acceso",
    hello: "{brand} — tu cuenta web",
    intro: "Desde tu cuenta web puedes ver tu VPN, tu consumo, tus pagos y hablar con soporte.",
    open: "🌐 Entra aquí: {url}",
    user: "👤 Usuario: {login}", alts: "También puedes entrar con: {alts}",
    pass: "🔑 Contraseña temporal: {password}", change: "Al entrar por primera vez te pediremos cambiarla por una tuya.",
    link: "🔑 Crea tu contraseña con este enlace (sirve una sola vez y caduca en {hours} h):\n{link}",
    keep: "⚠️ No compartas estos datos. Nadie de soporte te pedirá tu contraseña ni tus códigos.",
    code: "🔐 Tu código para entrar a tu cuenta web: {code}\nDispositivo: {device}\nCaduca en 10 minutos. No lo compartas: nadie de soporte te lo pedirá.\nSi no fuiste tú, cambia tu contraseña.",
  },
  en: {
    signupSubject: "{brand}: confirm your email", signupCode: "Your code to create your {brand} account: {code}\nExpires in 15 minutes. Enter it on the sign-up page.\nIf it wasn't you, ignore this email.",
    subject: "{brand}: your web account", codeSubject: "{brand}: your sign-in code",
    hello: "{brand} — your web account",
    intro: "In your web account you can see your VPN, your usage, your payments and chat with support.",
    open: "🌐 Sign in here: {url}",
    user: "👤 Username: {login}", alts: "You can also sign in with: {alts}",
    pass: "🔑 Temporary password: {password}", change: "The first time you sign in we'll ask you to change it to your own.",
    link: "🔑 Create your password with this link (single use, expires in {hours} h):\n{link}",
    keep: "⚠️ Don't share these details. Support will never ask for your password or codes.",
    code: "🔐 Your code to sign in to your web account: {code}\nDevice: {device}\nExpires in 10 minutes. Don't share it: support will never ask for it.\nIf it wasn't you, change your password.",
  },
  ru: {
    signupSubject: "{brand}: подтвердите почту", signupCode: "Код для создания аккаунта {brand}: {code}\nДействует 15 минут. Введите его на странице регистрации.\nЕсли это были не вы, просто проигнорируйте письмо.",
    subject: "{brand}: ваш личный кабинет", codeSubject: "{brand}: код для входа",
    hello: "{brand} — ваш личный кабинет",
    intro: "В личном кабинете можно посмотреть ваш VPN, расход трафика, платежи и написать в поддержку.",
    open: "🌐 Вход: {url}",
    user: "👤 Логин: {login}", alts: "Также можно войти через: {alts}",
    pass: "🔑 Временный пароль: {password}", change: "При первом входе мы попросим заменить его на свой.",
    link: "🔑 Создайте пароль по этой ссылке (одноразовая, действует {hours} ч):\n{link}",
    keep: "⚠️ Никому не сообщайте эти данные. Поддержка никогда не спрашивает пароль или коды.",
    code: "🔐 Код для входа в личный кабинет: {code}\nУстройство: {device}\nДействует 10 минут. Никому не сообщайте его: поддержка никогда его не спросит.\nЕсли это были не вы, смените пароль.",
  },
  zh: {
    signupSubject: "{brand}：确认您的邮箱", signupCode: "创建 {brand} 账户的验证码：{code}\n15 分钟内有效。请在注册页面输入。\n如果不是您本人，请忽略此邮件。",
    subject: "{brand}：您的网页账户", codeSubject: "{brand}：您的登录验证码",
    hello: "{brand} — 您的网页账户",
    intro: "在网页账户中，您可以查看 VPN、流量、付款记录并联系客服。",
    open: "🌐 登录地址：{url}",
    user: "👤 用户名：{login}", alts: "也可以使用以下方式登录：{alts}",
    pass: "🔑 临时密码：{password}", change: "首次登录时，我们会请您改成自己的密码。",
    link: "🔑 通过此链接创建密码（仅可使用一次，{hours} 小时内有效）：\n{link}",
    keep: "⚠️ 请勿分享这些信息。客服绝不会向您索要密码或验证码。",
    code: "🔐 您的网页账户登录验证码：{code}\n设备：{device}\n10 分钟内有效。请勿告诉任何人，客服绝不会向您索要。\n如果不是您本人，请更改密码。",
  },
  ar: {
    signupSubject: "{brand}: أكّد بريدك", signupCode: "رمز إنشاء حسابك في {brand}: {code}\nينتهي خلال 15 دقيقة. أدخله في صفحة التسجيل.\nإذا لم تكن أنت، تجاهل هذه الرسالة.",
    subject: "{brand}: حسابك على الويب", codeSubject: "{brand}: رمز الدخول",
    hello: "{brand} — حسابك على الويب",
    intro: "من حسابك على الويب يمكنك رؤية VPN واستهلاكك ومدفوعاتك والتحدث مع الدعم.",
    open: "🌐 ادخل من هنا: {url}",
    user: "👤 اسم المستخدم: {login}", alts: "يمكنك أيضًا الدخول باستخدام: {alts}",
    pass: "🔑 كلمة مرور مؤقتة: {password}", change: "عند دخولك أول مرة سنطلب منك تغييرها إلى كلمة مرور خاصة بك.",
    link: "🔑 أنشئ كلمة المرور من هذا الرابط (يُستخدم مرة واحدة وينتهي خلال {hours} ساعة):\n{link}",
    keep: "⚠️ لا تشارك هذه البيانات. لن يطلب الدعم أبدًا كلمة مرورك أو رموزك.",
    code: "🔐 رمز الدخول إلى حسابك على الويب: {code}\nالجهاز: {device}\nينتهي خلال 10 دقائق. لا تشاركه: لن يطلبه الدعم أبدًا.\nإذا لم تكن أنت، غيّر كلمة المرور.",
  },
  hi: {
    signupSubject: "{brand}: अपना ईमेल पुष्टि करें", signupCode: "{brand} खाता बनाने का कोड: {code}\n15 मिनट में समाप्त। इसे पंजीकरण पेज पर लिखें।\nअगर यह आप नहीं थे, इस ईमेल को अनदेखा करें।",
    subject: "{brand}: आपका वेब खाता", codeSubject: "{brand}: आपका लॉगिन कोड",
    hello: "{brand} — आपका वेब खाता",
    intro: "वेब खाते में आप अपना VPN, उपयोग, भुगतान देख सकते हैं और सहायता से बात कर सकते हैं।",
    open: "🌐 यहाँ लॉगिन करें: {url}",
    user: "👤 यूज़रनेम: {login}", alts: "आप इनसे भी लॉगिन कर सकते हैं: {alts}",
    pass: "🔑 अस्थायी पासवर्ड: {password}", change: "पहली बार लॉगिन करने पर हम इसे आपके अपने पासवर्ड से बदलने को कहेंगे।",
    link: "🔑 इस लिंक से अपना पासवर्ड बनाएँ (एक बार उपयोग, {hours} घंटे में समाप्त):\n{link}",
    keep: "⚠️ ये जानकारी किसी को न दें। सहायता कभी आपका पासवर्ड या कोड नहीं माँगेगी।",
    code: "🔐 वेब खाते में लॉगिन का कोड: {code}\nडिवाइस: {device}\n10 मिनट में समाप्त। किसी को न बताएँ: सहायता कभी नहीं माँगेगी।\nअगर यह आप नहीं थे, पासवर्ड बदलें।",
  },
  bn: {
    signupSubject: "{brand}: আপনার ইমেইল নিশ্চিত করুন", signupCode: "{brand} অ্যাকাউন্ট তৈরির কোড: {code}\n১৫ মিনিটে শেষ। নিবন্ধন পেজে লিখুন।\nআপনি না হলে এই ইমেইল উপেক্ষা করুন।",
    subject: "{brand}: আপনার ওয়েব অ্যাকাউন্ট", codeSubject: "{brand}: আপনার লগইন কোড",
    hello: "{brand} — আপনার ওয়েব অ্যাকাউন্ট",
    intro: "ওয়েব অ্যাকাউন্টে আপনি আপনার VPN, ব্যবহার, পেমেন্ট দেখতে এবং সাপোর্টের সাথে কথা বলতে পারবেন।",
    open: "🌐 এখানে লগইন করুন: {url}",
    user: "👤 ইউজারনেম: {login}", alts: "এগুলো দিয়েও লগইন করতে পারেন: {alts}",
    pass: "🔑 অস্থায়ী পাসওয়ার্ড: {password}", change: "প্রথমবার লগইন করলে আমরা এটি আপনার নিজের পাসওয়ার্ডে বদলাতে বলব।",
    link: "🔑 এই লিংক দিয়ে পাসওয়ার্ড তৈরি করুন (একবারই ব্যবহারযোগ্য, {hours} ঘণ্টায় শেষ):\n{link}",
    keep: "⚠️ এই তথ্য কাউকে দেবেন না। সাপোর্ট কখনো আপনার পাসওয়ার্ড বা কোড চাইবে না।",
    code: "🔐 ওয়েব অ্যাকাউন্টে লগইনের কোড: {code}\nডিভাইস: {device}\n১০ মিনিটে শেষ। কাউকে দেবেন না: সাপোর্ট কখনো চাইবে না।\nআপনি না হলে পাসওয়ার্ড বদলান।",
  },
};
const { fill } = require("../messaging/rich"); // en un texto editado con formato, los valores se escapan
const tpl = require("../messaging/templates");
tpl.register("portal", T);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const langOf = (cfg, lang) => normalize(lang) || normalize(cfg.defaultLocale) || "es";
const brandOf = (cfg, l) => require("../admin/brand").nameFor(cfg, l);
// Cómo se muestra cada forma de entrar: @usuario con arroba; correo, +teléfono e ID tal cual.
const show = (k) => (k.includes("@") || k.startsWith("+") || /^\d+$/.test(k) ? k : `@${k}`);

/**
 * Mensaje con los datos de acceso. mode "password" (clave temporal) o "link" (crear su contraseña).
 * Devuelve { lang, subject, text, html }. El texto lleva la clave: la cola lo borra al entregarlo.
 */
function accessMessage(cfg, { lang, logins, url, password, link, hours = 24 }) {
  const l = langOf(cfg, lang), t = T[l] || T.en, brand = brandOf(cfg, l);
  const [first, ...rest] = logins.map(show);
  const lines = [fill(t.hello, { brand }), "", t.intro, "", fill(t.open, { url }), fill(t.user, { login: first }), ...(rest.length ? [fill(t.alts, { alts: rest.join(" · ") })] : [])];
  if (password) lines.push(fill(t.pass, { password }), t.change);
  else lines.push("", fill(t.link, { link, hours }));
  lines.push("", t.keep);
  const text = lines.join("\n");
  const a = (u) => `<a href="${esc(u)}">${esc(u)}</a>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px" dir="${l === "ar" ? "rtl" : "ltr"}">
<h2 style="margin:0 0 12px">${esc(fill(t.hello, { brand }))}</h2>
<p style="margin:0 0 12px">${esc(t.intro)}</p>
<p style="margin:0 0 4px">${esc(t.open.split("{url}")[0])}${a(url)}</p>
<p style="margin:0 0 4px">${esc(fill(t.user, { login: first }))}</p>
${rest.length ? `<p style="margin:0 0 4px;color:#6b7280">${esc(fill(t.alts, { alts: rest.join(" · ") }))}</p>` : ""}
${password
    ? `<p style="margin:8px 0 4px">${esc(t.pass.split("{password}")[0])}<b style="font-family:monospace;font-size:17px;background:#f3f4f6;padding:2px 6px;border-radius:4px">${esc(password)}</b></p><p style="margin:0 0 12px">${esc(t.change)}</p>`
    : `<p style="margin:8px 0 4px">${esc(fill(t.link.split("\n")[0], { hours }))}</p><p style="margin:0 0 12px;word-break:break-all">${a(link)}</p>`}
<p style="margin:0;color:#b45309">${esc(t.keep)}</p>
</div>`;
  return { lang: l, subject: fill(t.subject, { brand }), text, html };
}

function codeEmail(cfg, lang, { code, device }) {
  const l = langOf(cfg, lang), t = tpl.table("portal", T, l);
  return { subject: fill(t.codeSubject, { brand: brandOf(cfg, l) }), text: fill(t.code, { code, device }) };
}

// Código para confirmar el correo al registrarse en la web.
function signupEmail(cfg, lang, { code }) {
  const l = langOf(cfg, lang), t = tpl.table("portal", T, l), brand = brandOf(cfg, l);
  return { subject: fill(t.signupSubject, { brand }), text: fill(t.signupCode, { brand, code }) };
}

module.exports = { accessMessage, codeEmail, signupEmail, show, T };
