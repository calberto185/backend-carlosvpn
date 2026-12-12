// Datos de contacto obligatorios en mivpn: quien entra sin correo, Telegram o WhatsApp tiene que completarlos
// antes de poder hacer otra cosa. Cada dato se comprueba que es suyo:
//  - correo: código de 6 dígitos al correo (si no hay SMTP configurado, se guarda tal cual);
//  - Telegram: botón que abre el bot con un enlace de un solo uso (t.me/bot?start=link_XXXX) → el bot lo vincula;
//  - WhatsApp: botón que abre WhatsApp con un mensaje listo para el bot («VINCULAR link_XXXX») → el bot lo vincula.
//    Si el bot de WhatsApp no está conectado, se escribe el número (formato +51987654321).
// Qué se exige se configura en el panel (Clientes → ⚙ Datos obligatorios). Si un canal no está disponible
// (sin bot de Telegram, por ejemplo) no se exige: nadie queda atrapado sin poder completarlo.
// Regla para Telegram/WhatsApp (rule):
//  - "both": los dos;
//  - "one": al menos uno;
//  - "one_or_email" (por defecto): al menos uno, o «No uso Telegram ni WhatsApp» → se le avisa solo por correo
//    (queda marcado contact_pref = "email_only" y se ve en el panel). Exige el correo verificado.
// Incentivo (bonus_days): días gratis, una sola vez por cliente, al vincular su primer Telegram/WhatsApp desde mivpn.
//   Van a su suscripción activa; si no tiene, quedan a su favor para la próxima compra (como los de referidos).
const crypto = require("crypto");
const { smtpReady } = require("../notify/email");
const { emit } = require("../lib/events");

const ID = "portal_contacts";
const RULES = ["both", "one", "one_or_email"];
const DEFAULTS = { email: true, telegram: true, whatsapp: true, rule: "one_or_email", bonus_days: 3 };
const MAX_BONUS = 30;
const LINK_TTL_MS = 30 * 60e3, CODE_TTL_MS = 15 * 60e3, CODE_TRIES = 5, RESEND_MS = 60e3;
const MAX_SENDS = 4, SENDS_WINDOW_MS = 15 * 60e3; // el primer envío + 3 reenvíos cada 15 minutos
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const digits = (v) => String(v || "").replace(/\D/g, "");

async function settings(db) {
  const s = (await db.collection("settings").findOne({ id: ID })) || {};
  return { email: s.email ?? DEFAULTS.email, telegram: s.telegram ?? DEFAULTS.telegram, whatsapp: s.whatsapp ?? DEFAULTS.whatsapp,
    rule: RULES.includes(s.rule) ? s.rule : DEFAULTS.rule, bonus_days: Number.isInteger(s.bonus_days) ? s.bonus_days : DEFAULTS.bonus_days };
}
async function save(db, b = {}) {
  const cur = await settings(db);
  if (b.rule != null && !RULES.includes(b.rule)) throw err(`rule: ${RULES.join(", ")}`);
  const bonus = b.bonus_days == null || b.bonus_days === "" ? cur.bonus_days : Number(b.bonus_days);
  if (!Number.isInteger(bonus) || bonus < 0 || bonus > MAX_BONUS) throw err(`bonus_days: entero entre 0 y ${MAX_BONUS}`);
  const next = { email: b.email == null ? cur.email : !!b.email, telegram: b.telegram == null ? cur.telegram : !!b.telegram, whatsapp: b.whatsapp == null ? cur.whatsapp : !!b.whatsapp,
    rule: b.rule == null ? cur.rule : b.rule, bonus_days: bonus };
  const col = db.collection("settings");
  if (await col.findOne({ id: ID })) await col.updateOne({ id: ID }, { $set: { ...next, updatedAt: new Date() } }); else await col.insertOne({ id: ID, ...next, updatedAt: new Date() });
  return next;
}

// Número del bot de WhatsApp (si está encendido) para el enlace wa.me.
async function waBotNumber(db, cfg) {
  const w = require("../admin/whatsappSettings");
  const s = await db.collection("settings").findOne({ id: w.ID });
  if (!(s && s.enabled) && !cfg.waBotEnabled) return "";
  const st = w.getState();
  return digits((st.me && st.me.id) || (s && s.public_number) || "");
}

// Enlace de un solo uso para vincular Telegram o WhatsApp desde el bot.
async function linkToken(db, clientId, kind, now = Date.now()) {
  const col = db.collection("contact_links");
  const cur = (await col.find({ client_id: clientId, kind }).toArray()).find((x) => new Date(x.expires_at).getTime() - now > 5 * 60e3);
  if (cur) return cur.token;
  await col.deleteMany({ client_id: clientId, kind });
  const token = crypto.randomBytes(9).toString("base64url").replace(/[-_]/g, "x").slice(0, 12);
  await col.insertOne({ token, client_id: clientId, kind, expires_at: new Date(now + LINK_TTL_MS), createdAt: new Date(now) });
  return token;
}

// Qué le falta y cómo completarlo.
async function status(db, cfg, c, { now = Date.now(), links = true } = {}) {
  const req = await settings(db);
  const wa = await waBotNumber(db, cfg);
  const items = [];
  if (req.email) items.push({ k: "email", group: "email", have: !!c.email, value: c.email || "", method: smtpReady(cfg) ? "code" : "direct" });
  if (req.telegram && cfg.botUrl) {
    const it = { k: "telegram", group: "msg", have: !!c.telegram_id, value: c.telegram_username ? `@${c.telegram_username}` : c.telegram_id ? "✓" : "", method: "bot" };
    if (!it.have && links) it.link = `${String(cfg.botUrl).replace(/\/+$/, "")}?start=link_${await linkToken(db, c.id, "telegram", now)}`;
    items.push(it);
  }
  if (req.whatsapp) {
    const it = { k: "whatsapp", group: "msg", have: !!digits(c.whatsapp), value: c.whatsapp || "", method: wa ? "bot" : "direct" };
    if (!it.have && wa && links) { const t = await linkToken(db, c.id, "whatsapp", now); it.code = `link_${t}`; it.link = `https://wa.me/${wa}?text=${encodeURIComponent(`VINCULAR link_${t}`)}`; }
    items.push(it);
  }
  // Correo: siempre que se exija. Mensajería: según la regla (ver arriba).
  const emailOk = items.filter((x) => x.group === "email").every((x) => x.have);
  const msgs = items.filter((x) => x.group === "msg"), anyMsg = msgs.some((x) => x.have);
  const emailOnly = req.rule === "one_or_email" && c.contact_pref === "email_only" && !!c.email;
  const msgOk = !msgs.length || (req.rule === "both" ? msgs.every((x) => x.have) : anyMsg || emailOnly);
  for (const it of items) it.need = it.group === "email" || req.rule === "both" ? "required" : msgOk ? "optional" : "one_of";
  return {
    complete: emailOk && msgOk, rule: req.rule, items,
    email_only: emailOnly && !anyMsg,
    email_only_allowed: req.rule === "one_or_email" && msgs.length > 0 && !anyMsg && !emailOnly,
    bonus_days: req.bonus_days > 0 && msgs.length && !anyMsg && !c.contact_bonus_at ? req.bonus_days : 0,
  };
}
const isComplete = async (db, cfg, c) => (await status(db, cfg, c, { links: false })).complete;

// ¿Ese dato ya es de otro cliente?
async function owner(db, field, value, selfId) {
  const all = await db.collection("clients").find({}).toArray();
  const v = field === "email" ? String(value).toLowerCase() : field === "whatsapp" ? digits(value) : String(value);
  return all.find((x) => x.id !== selfId && !x.erased && (field === "email" ? String(x.email || "").toLowerCase() === v : field === "whatsapp" ? digits(x.whatsapp) === v : String(x.telegram_id || "") === v)) || null;
}
async function setField(db, c, set) {
  await db.collection("clients").updateOne({ id: c.id }, { $set: { ...set, updatedAt: new Date() } });
  const fresh = await db.collection("clients").findOne({ id: c.id });
  await require("./service").syncKeys(db, fresh); // también puede entrar con este dato
  return fresh;
}
async function conflictAlert(db, cfg, c, field, value, other) {
  await require("../notify/admin").enqueueAlert(db, cfg, { key: `contact-dup|${field}|${value}|${c.id}`, subject: "Dato de contacto repetido",
    text: `⚠️ ${c.name} (mivpn) quiso registrar su ${field} ${value}, pero ya lo tiene otro cliente: ${other.name}. Si es la misma persona, une las fichas en el panel (Clientes).` }).catch(() => null);
}

// --- Correo: pedir código y confirmarlo ---
async function emailStart(db, cfg, c, email, { now = Date.now(), lang } = {}) {
  const e = String(email || "").trim().toLowerCase();
  if (!EMAIL.test(e) || e.length > 200) throw err("Correo inválido");
  const other = await owner(db, "email", e, c.id);
  if (other) { await conflictAlert(db, cfg, c, "correo", e, other); throw err("Ese correo ya está registrado en otra cuenta", "IN_USE"); }
  if (!smtpReady(cfg)) { await setField(db, c, { email: e }); return { saved: true }; }
  const col = db.collection("contact_codes");
  const prev = (await col.find({ client_id: c.id, kind: "email" }).toArray())[0];
  const since = prev ? now - new Date(prev.createdAt).getTime() : Infinity;
  if (prev && prev.value === e && since < RESEND_MS) return { sent: true, resent: false, wait_s: Math.ceil((RESEND_MS - since) / 1000) };
  const first = prev && now - new Date(prev.first_at || prev.createdAt).getTime() < SENDS_WINDOW_MS ? new Date(prev.first_at || prev.createdAt) : new Date(now);
  const sends = prev && first.getTime() !== now ? (prev.sends || 1) + 1 : 1;
  if (sends > MAX_SENDS) throw Object.assign(err("Pediste demasiados códigos: espera unos minutos", "TOO_MANY"), { wait_s: Math.ceil((first.getTime() + SENDS_WINDOW_MS - now) / 1000) });
  await col.deleteMany({ client_id: c.id, kind: "email" });
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  await col.insertOne({ client_id: c.id, kind: "email", value: e, code_hash: sha(`${c.id}:${code}`), tries: 0, sends, first_at: first, expires_at: new Date(now + CODE_TTL_MS), createdAt: new Date(now) });
  const mail = require("./messages").codeEmail(cfg, lang || c.lang || cfg.defaultLocale, { code, device: "mivpn" });
  await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `ccode|${c.id}|${now}`, kind: "portal_code", k: 0, channel: "email", to: e, lang: c.lang || cfg.defaultLocale,
    subject: mail.subject, text: mail.text, meta: { device: "mivpn", contact: c.id }, sub_id: null, client_id: c.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) });
  try { emit("outbox", { channel: "email" }); } catch { /* */ }
  return { sent: true, resent: true, wait_s: RESEND_MS / 1000, left: MAX_SENDS - sends };
}
async function emailVerify(db, c, code, { now = Date.now() } = {}) {
  const col = db.collection("contact_codes");
  const r = (await col.find({ client_id: c.id, kind: "email" }).toArray())[0];
  if (!r || new Date(r.expires_at).getTime() <= now || r.tries >= CODE_TRIES) throw err("El código venció: pide otro", "CODE_EXPIRED");
  if (!/^\d{6}$/.test(String(code || "")) || sha(`${c.id}:${code}`) !== r.code_hash) {
    await col.updateOne({ client_id: c.id, kind: "email" }, { $set: { tries: r.tries + 1 } });
    throw err("Código incorrecto", "BAD_CODE");
  }
  await col.deleteMany({ client_id: c.id, kind: "email" });
  for (const o of await db.collection("outbox").find({ kind: "portal_code", "meta.contact": c.id }).toArray()) await db.collection("outbox").updateOne({ id: o.id }, { $set: { text: "" } });
  return setField(db, c, { email: r.value });
}

// --- WhatsApp escrito a mano (solo si el bot de WhatsApp no está conectado) ---
async function whatsappDirect(db, cfg, c, number) {
  if (await waBotNumber(db, cfg)) throw err("Vincula tu WhatsApp con el botón (mandando el mensaje al bot)", "USE_BOT");
  const d = digits(number), w = `+${d}`;
  if (!String(number || "").trim().startsWith("+") || !E164.test(w)) throw err("Escribe tu WhatsApp en formato internacional, ej. +51987654321");
  const other = await owner(db, "whatsapp", w, c.id);
  if (other) { await conflictAlert(db, cfg, c, "WhatsApp", w, other); throw err("Ese número ya está registrado en otra cuenta", "IN_USE"); }
  return setField(db, c, { whatsapp: w });
}

// --- «No uso Telegram ni WhatsApp»: solo con la regla one_or_email y el correo ya puesto ---
async function setEmailOnly(db, cfg, c, on = true) {
  const req = await settings(db);
  if (on && req.rule !== "one_or_email") throw err("Vincula Telegram o WhatsApp para continuar", "NOT_ALLOWED");
  if (on && !c.email) throw err("Primero confirma tu correo", "NEED_EMAIL");
  return setField(db, c, on ? { contact_pref: "email_only", contact_pref_at: new Date() } : { contact_pref: null });
}

// Incentivo: la primera vez que vincula un Telegram/WhatsApp (sin tener ninguno antes). Una sola vez por cliente.
async function grantBonus(db, cfg, c) {
  const req = await settings(db);
  if (!(req.bonus_days > 0) || c.contact_bonus_at || c.telegram_id || digits(c.whatsapp)) return null;
  await db.collection("clients").updateOne({ id: c.id }, { $set: { contact_bonus_at: new Date(), contact_bonus_days: req.bonus_days } }); // primero se marca: nunca dos veces
  const fresh = await db.collection("clients").findOne({ id: c.id });
  const where = await require("../promo").grantDays(db, cfg, fresh, req.bonus_days).catch((e) => { console.error("[contactos] incentivo:", e.message); return null; });
  return where ? { days: req.bonus_days, where } : null;
}

// --- Desde el bot: «/start link_XXXX» (Telegram) o «VINCULAR link_XXXX» (WhatsApp) ---
async function linkFromBot(db, cfg, { channel, token, telegram_id, telegram_username, whatsapp, now = Date.now() }) {
  const kind = channel === "whatsapp" ? "whatsapp" : "telegram";
  const t = await db.collection("contact_links").findOne({ token: String(token || "") });
  if (!t || t.kind !== kind || new Date(t.expires_at).getTime() <= now) return { ok: false, reason: "expired" };
  const c = await db.collection("clients").findOne({ id: t.client_id });
  if (!c || c.erased) return { ok: false, reason: "expired" };
  const value = kind === "telegram" ? String(telegram_id || "") : `+${digits(whatsapp)}`;
  if (!value || value === "+") return { ok: false, reason: "expired" };
  const other = await owner(db, kind, value, c.id);
  if (other) { await conflictAlert(db, cfg, c, kind === "telegram" ? "Telegram" : "WhatsApp", value, other); return { ok: false, reason: "in_use" }; }
  const before = { ...c }; // copia: el documento puede cambiar al guardar
  const set = kind === "telegram" ? { telegram_id: Number(value) || value, telegram_username: String(telegram_username || "").replace(/^@/, "").slice(0, 64), last_bot: "telegram" } : { whatsapp: value, last_bot: "whatsapp" };
  if (before.contact_pref === "email_only") set.contact_pref = null; // ya tiene mensajería
  await setField(db, c, set);
  await db.collection("contact_links").deleteMany({ client_id: c.id, kind });
  const bonus = await grantBonus(db, cfg, before);
  return { ok: true, name: before.name, lang: before.lang || null, ...(bonus ? { bonus_days: bonus.days, bonus_where: bonus.where } : {}) };
}

module.exports = { settings, save, status, isComplete, emailStart, emailVerify, whatsappDirect, linkFromBot, setEmailOnly, RULES, MAX_BONUS };
