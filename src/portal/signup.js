// Registro del cliente desde el área web (mivpn): nombre, correo, país, idioma y contraseña.
// La cuenta NO se crea hasta que el cliente confirma que el correo es suyo con un código de 6 dígitos (15 min, 5 intentos).
// Si ese correo ya es de un cliente (por ejemplo, registrado por el admin o por el bot), al confirmarlo se le pone
// esta contraseña a su cuenta en vez de crear otra: sirve también para recuperar la clave por correo.
// La respuesta es la misma exista o no el correo, para no revelar quién es cliente.
const crypto = require("crypto");
const portal = require("./service");
const msgs = require("./messages");
const clients = require("../admin/clients");
const countries = require("../admin/countries");
const { hashPassword } = require("../lib/password");
const { smtpReady } = require("../notify/email");
const { normalize } = require("../i18n");
const { emit } = require("../lib/events");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const TTL_MS = 15 * 60e3, ATTEMPTS = 5, RESEND_MS = 60e3;
const MAX_SENDS = 4, SENDS_WINDOW_MS = 15 * 60e3; // el primer envío + 3 reenvíos cada 15 min (por correo)
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;

const enabled = (cfg) => smtpReady(cfg);

async function start(db, cfg, input, { ip = "", now = Date.now() } = {}) {
  if (!enabled(cfg)) throw err("El registro por correo no está disponible", "NO_CHANNEL");
  const b = input || {};
  const recover = b.recover === true; // «Olvidé mi contraseña»: solo correo + clave nueva; no crea cuentas
  const name = recover ? "" : String(b.name || "").trim().replace(/\s+/g, " ");
  if (!recover && (name.length < 2 || name.length > 80 || /[<>]/.test(name))) throw err("name");
  const email = String(b.email || "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw err("email");
  const country = recover ? "" : String(b.country || "").toUpperCase();
  if (!recover && (!countries.CODE_RE.test(country) || !(await countries.getCountry(db, country)))) throw err("country");
  const lang = normalize(b.lang) || normalize(cfg.defaultLocale) || "es";
  portal.checkPassword(b.password);
  // Términos y privacidad: casilla obligatoria (sin el campo = página anterior, que mostraba el aviso «al registrarte aceptas»).
  if (!recover && b.terms === false) throw err("terms");
  const marketing = b.marketing === true; // promociones: solo si marca la casilla
  if (b.website) return { id: portal.rand(18), sent_to: mask(email) }; // trampa para robots: el campo oculto vino lleno

  const prev = await db.collection("portal_signups").find({ email }).toArray();
  const fresh = prev.find((x) => now - new Date(x.createdAt).getTime() < RESEND_MS);
  if (fresh) return { id: fresh.id, sent_to: mask(email), wait_s: Math.ceil((RESEND_MS - (now - new Date(fresh.createdAt).getTime())) / 1000) }; // no más de un correo por minuto
  // Límite de envíos por correo (también si vuelve atrás y lo pide de nuevo): se arrastra la cuenta de los últimos 15 min.
  const last = prev.find((x) => now - new Date(x.first_at || x.createdAt).getTime() < SENDS_WINDOW_MS);
  const sends = last ? (last.sends || 1) + 1 : 1, first_at = last ? new Date(last.first_at || last.createdAt) : new Date(now);
  if (sends > MAX_SENDS) throw Object.assign(err("too_many", "TOO_MANY"), { wait_s: Math.ceil((first_at.getTime() + SENDS_WINDOW_MS - now) / 1000) });
  await db.collection("portal_signups").deleteMany({ email });

  const id = portal.rand(18);
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  await db.collection("portal_signups").insertOne({ id, email, name, country, lang, recover, marketing, password_hash: await hashPassword(b.password), code_hash: sha256(`${id}:${code}`),
    attempts: 0, sends, first_at, ip, expires_at: new Date(now + TTL_MS), createdAt: new Date(now) });
  await sendCode(db, cfg, { id, email, lang }, code, now, 1);
  return { id, sent_to: mask(email), wait_s: RESEND_MS / 1000 };
}
async function sendCode(db, cfg, d, code, now, n) {
  const mail = msgs.signupEmail(cfg, d.lang, { code });
  await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `psign|${d.id}${n > 1 ? `|${n}` : ""}`, kind: "portal_code", k: 0, channel: "email", to: d.email, lang: d.lang, subject: mail.subject, text: mail.text,
    meta: { signup: d.id }, sub_id: null, client_id: null, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) });
  emit("outbox", { channel: "email" });
}
const clearSent = async (db, id) => { for (const o of await db.collection("outbox").find({ kind: "portal_code", "meta.signup": id }).toArray()) await db.collection("outbox").updateOne({ id: o.id }, { $set: { text: "" } }); };

/** «Reenviar código»: uno NUEVO al mismo correo (el anterior deja de valer). Mínimo 60 s entre envíos, máximo 4 cada 15 min. */
async function resend(db, cfg, id, { now = Date.now() } = {}) {
  const d = typeof id === "string" && id.length <= 60 ? await db.collection("portal_signups").findOne({ id }) : null;
  if (!d) throw err("expired", "CODE_EXPIRED");
  const since = now - new Date(d.createdAt).getTime();
  if (since < RESEND_MS) throw Object.assign(err("wait", "RESEND_WAIT"), { wait_s: Math.ceil((RESEND_MS - since) / 1000) });
  const first = new Date(d.first_at || d.createdAt).getTime(), restart = now - first >= SENDS_WINDOW_MS;
  const sends = restart ? 1 : (d.sends || 1) + 1;
  if (sends > MAX_SENDS) throw Object.assign(err("too_many", "TOO_MANY"), { wait_s: Math.ceil((first + SENDS_WINDOW_MS - now) / 1000) });
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  await clearSent(db, id);
  const n = (d.n || 1) + 1;
  await db.collection("portal_signups").updateOne({ id }, { $set: { code_hash: sha256(`${id}:${code}`), attempts: 0, sends, n, first_at: new Date(restart ? now : first), expires_at: new Date(now + TTL_MS), createdAt: new Date(now) } });
  await sendCode(db, cfg, d, code, now, n);
  return { id, sent_to: mask(d.email), wait_s: RESEND_MS / 1000, left: MAX_SENDS - sends };
}

/** Confirma el código. Devuelve { client, created, device, device_id } (este navegador queda de confianza). */
async function verify(db, cfg, id, code, { ua = "", now = Date.now() } = {}) {
  const d = typeof id === "string" && id.length <= 60 ? await db.collection("portal_signups").findOne({ id }) : null;
  if (!d || new Date(d.expires_at).getTime() <= now || d.attempts >= ATTEMPTS) throw err("expired", "CODE_EXPIRED");
  if (!(/^\d{6}$/.test(String(code || "")) && sha256(`${id}:${code}`) === d.code_hash)) {
    const tries = d.attempts + 1;
    await db.collection("portal_signups").updateOne({ id }, { $set: { attempts: tries } });
    throw Object.assign(err("bad_code", tries >= ATTEMPTS ? "CODE_EXPIRED" : "BAD_CODE"), { left: ATTEMPTS - tries });
  }
  let c = await db.collection("clients").findOne({ email: d.email }), created = false;
  if (!c && d.recover) throw err("no_account", "NO_ACCOUNT"); // el dueño del correo ya lo confirmó: puede saber que no hay cuenta
  await db.collection("portal_signups").deleteMany({ email: d.email });
  await clearSent(db, id);

  if (c && c.state === "bloqueado") throw err("blocked", "BLOCKED");
  if (!c) {
    c = await clients.createClient(db, { name: d.name, email: d.email, country: d.country, lang: d.lang, source: "web", state: "activo", terms_accepted: true, marketing: !!d.marketing, consent_via: "web" }, "portal");
    await db.collection("clients").updateOne({ id: c.id }, { $set: { registered_at: new Date(now), updatedAt: new Date(now) } });
    created = true;
  } else if (!d.recover && !c.terms_accepted_at) await db.collection("clients").updateOne({ id: c.id }, { $set: { terms_accepted_at: new Date(now), terms_via: "web" } });
  const portalDoc = { password_hash: d.password_hash, set_at: new Date(now), failed: 0, locked_until: null, devices: [], must_change: false, ...(c.portal && c.portal.mfa ? { mfa: c.portal.mfa } : {}) }; // la verificación en dos pasos se conserva
  await db.collection("clients").updateOne({ id: c.id }, { $set: { portal: portalDoc, portal_keys: portal.loginKeys(c) } });
  await db.collection("portal_sessions").deleteMany({ client_id: c.id });
  await db.collection("portal_tokens").deleteMany({ client_id: c.id });
  c = await db.collection("clients").findOne({ id: c.id });
  return { client: c, created, ...(await portal.trustDevice(db, c, { ua, now })) };
}

function mask(e) {
  const [u, dom] = String(e).split("@");
  const m = u.length <= 3 ? `${u[0] || ""}***` : `${u.slice(0, 2)}***${u.slice(-1)}`;
  return `${m}@${dom}`;
}

module.exports = { start, resend, verify, enabled, TTL_MS };
