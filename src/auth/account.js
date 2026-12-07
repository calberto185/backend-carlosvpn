// Cuenta propia de los usuarios del panel: recuperar la contraseña por correo, cambiarla y avisos de seguridad.
// - El enlace de recuperación es de un solo uso y dura 30 min; en la base solo queda su hash.
// - Recuperar la contraseña NO quita la verificación en dos pasos: después se sigue pidiendo el código.
const crypto = require("crypto");
const { hashPassword, verifyPassword, MIN_PASSWORD } = require("../lib/password");
const { smtpReady } = require("../notify/email");
const { emit } = require("../lib/events");
const { normalize } = require("../i18n");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const RESET_TTL_MS = 30 * 60e3;
const normEmail = (e) => String(e || "").trim().toLowerCase();

const T = {
  es: { resetSubject: "Recupera tu contraseña — {brand}", reset: "Hola{name}:\n\nPediste cambiar la contraseña del panel de {brand}. Abre este enlace (vale 30 minutos y una sola vez):\n\n{url}\n\nSi no fuiste tú, ignora este correo: tu contraseña sigue igual.",
    changedSubject: "Tu contraseña cambió — {brand}", changed: "Hola{name}:\n\nLa contraseña de tu cuenta del panel de {brand} se cambió ({how}). Se cerraron las demás sesiones.\n\nSi no fuiste tú, avisa de inmediato al administrador.",
    mfaSubject: "Verificación en dos pasos {state} — {brand}", mfa: "Hola{name}:\n\nLa verificación en dos pasos de tu cuenta del panel de {brand} se {state}.\n\nSi no fuiste tú, avisa de inmediato al administrador.",
    on: "activó", off: "desactivó", viaLink: "con el enlace del correo", viaPanel: "desde el panel" },
  en: { resetSubject: "Reset your password — {brand}", reset: "Hi{name},\n\nYou asked to change your {brand} panel password. Open this link (valid for 30 minutes, one use only):\n\n{url}\n\nIf it wasn't you, ignore this email: your password stays the same.",
    changedSubject: "Your password was changed — {brand}", changed: "Hi{name},\n\nThe password of your {brand} panel account was changed ({how}). Other sessions were signed out.\n\nIf it wasn't you, tell the administrator right away.",
    mfaSubject: "Two-step verification {state} — {brand}", mfa: "Hi{name},\n\nTwo-step verification on your {brand} panel account was {state}.\n\nIf it wasn't you, tell the administrator right away.",
    on: "enabled", off: "disabled", viaLink: "with the email link", viaPanel: "from the panel" },
  ru: { resetSubject: "Восстановление пароля — {brand}", reset: "Здравствуйте{name}!\n\nВы запросили смену пароля панели {brand}. Откройте ссылку (действует 30 минут, один раз):\n\n{url}\n\nЕсли это были не вы, просто проигнорируйте письмо: пароль не изменится.",
    changedSubject: "Пароль изменён — {brand}", changed: "Здравствуйте{name}!\n\nПароль вашей учётной записи панели {brand} изменён ({how}). Остальные сеансы завершены.\n\nЕсли это были не вы, сразу сообщите администратору.",
    mfaSubject: "Двухэтапная проверка {state} — {brand}", mfa: "Здравствуйте{name}!\n\nДвухэтапная проверка в вашей учётной записи панели {brand} {state}.\n\nЕсли это были не вы, сразу сообщите администратору.",
    on: "включена", off: "отключена", viaLink: "по ссылке из письма", viaPanel: "в панели" },
};
const fill = (s, v) => String(s).replace(/\{(\w+)\}/g, (_, k) => (v[k] ?? ""));
const tOf = (u) => T[normalize(u && u.language)] || T.es;

async function mail(db, cfg, u, subject, text, key) {
  if (!smtpReady(cfg) || !u || !u.email) return false;
  const now = new Date();
  await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key, kind: "account", k: 0, channel: "email", to: u.email, lang: normalize(u.language) || "es", subject, text,
    meta: {}, sub_id: null, client_id: null, state: "pending", attempts: 0, error: "", createdAt: now, updatedAt: now });
  emit("outbox", { channel: "email" });
  return true;
}
const vars = (cfg, u) => ({ brand: cfg.brandName || "VPN", name: u.name ? ` ${u.name}` : "" });

// Pide el enlace. Responde lo mismo exista o no el correo (no revela quién tiene cuenta).
async function requestReset(db, cfg, email, { ip = "", now = Date.now() } = {}) {
  const u = await db.collection("users").findOne({ email: normEmail(email) });
  if (!u || u.status !== "active" || !smtpReady(cfg)) return { sent: false };
  const recent = await db.collection("password_resets").find({ user_id: u.id }).toArray();
  if (recent.some((r) => !r.used_at && now - new Date(r.createdAt).getTime() < 60e3)) return { sent: false }; // uno por minuto
  await db.collection("password_resets").deleteMany({ user_id: u.id });
  const token = crypto.randomBytes(32).toString("base64url");
  const id = sha256(token);
  await db.collection("password_resets").insertOne({ id, user_id: u.id, ip, expires_at: new Date(now + RESET_TTL_MS), createdAt: new Date(now) });
  const t = tOf(u), url = `${cfg.panelUrl || ""}/reset?token=${token}`;
  await mail(db, cfg, u, fill(t.resetSubject, vars(cfg, u)), fill(t.reset, { ...vars(cfg, u), url }), `preset|${id}`);
  return { sent: true };
}
async function resetInfo(db, token, { now = Date.now() } = {}) {
  const r = typeof token === "string" && token.length >= 20 && token.length <= 100 ? await db.collection("password_resets").findOne({ id: sha256(token) }) : null;
  if (!r || r.used_at || new Date(r.expires_at).getTime() <= now) return null;
  const u = await db.collection("users").findOne({ id: r.user_id });
  return u && u.status === "active" ? { r, u } : null;
}
async function resetPassword(db, cfg, token, password, { now = Date.now() } = {}) {
  const x = await resetInfo(db, token, { now });
  if (!x) throw err("invalid", "INVALID_TOKEN");
  if (typeof password !== "string" || password.length < MIN_PASSWORD || password.length > 200) throw err(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres`);
  await db.collection("users").updateOne({ id: x.u.id }, { $set: { password_hash: await hashPassword(password), password_set_at: new Date(now) } });
  await db.collection("password_resets").deleteMany({ user_id: x.u.id });
  await db.collection("sessions").deleteMany({ user_id: x.u.id });
  for (const o of await db.collection("outbox").find({ key: `preset|${x.r.id}` }).toArray()) await db.collection("outbox").updateOne({ id: o.id }, { $set: { text: "" } }); // el enlace no queda guardado
  const t = tOf(x.u);
  await mail(db, cfg, x.u, fill(t.changedSubject, vars(cfg, x.u)), fill(t.changed, { ...vars(cfg, x.u), how: t.viaLink }), `pchanged|${x.u.id}|${now}`);
  return x.u;
}

// Cambiar la propia contraseña (pide la actual). Cierra las demás sesiones; la actual sigue.
async function changePassword(db, cfg, user, current, next, { keepSessionHash, now = Date.now() } = {}) {
  const u = await db.collection("users").findOne({ id: user.id });
  if (!u || !(await verifyPassword(String(current || ""), u.password_hash))) throw err("invalid", "INVALID");
  if (typeof next !== "string" || next.length < MIN_PASSWORD || next.length > 200) throw err(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres`);
  if (next === current) throw err("La nueva contraseña debe ser distinta de la actual");
  await db.collection("users").updateOne({ id: u.id }, { $set: { password_hash: await hashPassword(next), password_set_at: new Date(now) } });
  for (const s of await db.collection("sessions").find({ user_id: u.id }).toArray()) if (s.token_hash !== keepSessionHash) await db.collection("sessions").deleteOne({ token_hash: s.token_hash });
  const t = tOf(u);
  await mail(db, cfg, u, fill(t.changedSubject, vars(cfg, u)), fill(t.changed, { ...vars(cfg, u), how: t.viaPanel }), `pchanged|${u.id}|${now}`);
}
async function checkPassword(db, user, password) {
  const u = await db.collection("users").findOne({ id: user.id });
  return !!u && (await verifyPassword(String(password || ""), u.password_hash));
}
async function mfaNotice(db, cfg, u, on) {
  const t = tOf(u), state = on ? t.on : t.off;
  await mail(db, cfg, u, fill(t.mfaSubject, { ...vars(cfg, u), state }), fill(t.mfa, { ...vars(cfg, u), state }), `mfa|${u.id}|${Date.now()}`);
}

module.exports = { requestReset, resetInfo, resetPassword, changePassword, checkPassword, mfaNotice, RESET_TTL_MS };
