// Plantillas editables (panel → Mensajes → Plantillas): los textos de los avisos al cliente se pueden reescribir
// con el editor (negrita, títulos, listas, imágenes, botones) en cada idioma, sin tocar el código.
// - El texto original sigue en el código (notify/templates.js, notify/subChange.js, portal/messages.js).
// - Lo editado se guarda en `msg_templates` ({ id, lang, body (rich), subject, history[] }) y se aplica al vuelo:
//   table(ns, T, lang) devuelve la tabla de ese módulo con lo editado encima. Caché en memoria (se recarga al guardar).
// - «Restaurar el original» borra lo editado; el historial guarda las 10 versiones anteriores.
const rich = require("./rich");

const LANGS = ["es", "en", "ru", "zh", "ar", "hi", "bn"];
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const SAMPLE = { brand: "Carlos VPN", label: "Ana · Mensual", date: "15 ene 2027", until: "18 ene 2027", n: 3, renew: "Renueva aquí: https://mivpn.carlosvm.me/comprar", url: "https://mivpn.carlosvm.me",
  note: "", reason: "", from: "Mensual", to: "Trimestral", devices: 3, gb: "100 GB", amount: "5.00 USD", changes: "📱 Dispositivos: 2 → 3", code: "123456", device: "Chrome en Windows" };

// Catálogo: qué se puede editar. ns = módulo; key = clave del texto; subj = clave del asunto (correo) o null.
const CATALOG = [
  { id: "expiry.pre", group: "expiry", ns: "notify", key: "pre", subj: "subjPre", title: "Vence pronto (días antes)", vars: ["brand", "label", "date", "n", "renew"] },
  { id: "expiry.post", group: "expiry", ns: "notify", key: "post", subj: "subjPost", title: "Venció (en días de gracia)", vars: ["brand", "label", "date", "until", "renew"] },
  { id: "expiry.final", group: "expiry", ns: "notify", key: "final", subj: "subjPost", title: "Último día de gracia", vars: ["brand", "label", "date", "until", "renew"] },
  { id: "expiry.courtesy", group: "expiry", ns: "notify", key: "courtesy", subj: "courtesySubj", title: "Cortesía por vencer", vars: ["brand", "label", "date"] },
  { id: "order.delivered", group: "payments", ns: "notify", key: "delivered", subj: null, title: "Pago confirmado (VPN nueva)", vars: ["brand", "date", "url", "note"] },
  { id: "order.renewed", group: "payments", ns: "notify", key: "renewed", subj: null, title: "Pago confirmado (renovación)", vars: ["brand", "label", "date"] },
  { id: "order.rejected", group: "payments", ns: "notify", key: "rejected", subj: null, title: "Pago no confirmado", vars: ["brand", "reason", "renew"] },
  { id: "order.provisional", group: "payments", ns: "notify", key: "provisional", subj: null, title: "Comprobante en revisión (acceso provisional)", vars: ["brand", "date", "url"] },
  { id: "order.provisionalKeep", group: "payments", ns: "notify", key: "provisionalKeep", subj: null, title: "Comprobante en revisión (renovación)", vars: ["brand", "label", "date"] },
  { id: "order.credit", group: "payments", ns: "notify", key: "credit", subj: null, title: "Días a cuenta", vars: ["brand", "n", "label", "date", "from"] },
  { id: "sub.extend", group: "changes", ns: "subchg", key: "extend", subj: "subject", title: "Días sumados", vars: ["brand", "label", "n", "date"] },
  { id: "sub.suspend", group: "changes", ns: "subchg", key: "suspend", subj: "subject", title: "Suscripción suspendida", vars: ["brand", "label"] },
  { id: "sub.resume", group: "changes", ns: "subchg", key: "resume", subj: "subject", title: "Suscripción reactivada", vars: ["brand", "label", "date"] },
  { id: "sub.edit", group: "changes", ns: "subchg", key: "edit", subj: "subject", title: "Cambios en dispositivos / tráfico / nombre", vars: ["brand", "label", "changes"] },
  { id: "sub.plan", group: "changes", ns: "subchg", key: "plan", subj: "subject", title: "Cambio de plan", vars: ["brand", "label", "from", "to", "devices", "gb"] },
  { id: "sub.planLater", group: "changes", ns: "subchg", key: "planLater", subj: "subject", title: "Cambio de plan al renovar", vars: ["brand", "label", "from", "to", "devices"] },
  { id: "sub.planDue", group: "changes", ns: "subchg", key: "planDue", subj: "subject", title: "Pagar diferencia para subir de plan", vars: ["brand", "label", "to", "devices", "n", "amount", "url"] },
  { id: "sub.reset", group: "changes", ns: "subchg", key: "reset", subj: "subject", title: "Tráfico reiniciado", vars: ["brand", "label", "gb"] },
  { id: "portal.signup", group: "account", ns: "portal", key: "signupCode", subj: "signupSubject", title: "Código para crear la cuenta (correo)", vars: ["brand", "code"] },
  { id: "portal.code", group: "account", ns: "portal", key: "code", subj: "codeSubject", title: "Código de inicio de sesión (correo)", vars: ["code", "device"] },
];
const BY_ID = new Map(CATALOG.map((c) => [c.id, c]));
const tables = {}; // ns → T del módulo (se registra al cargarse cada módulo)
const register = (ns, T) => { tables[ns] = T; };

// ---- Caché de lo editado ----
let cache = new Map(); // `${ns}|${lang}` → { key: text }
async function reload(db) {
  const next = new Map();
  for (const d of await db.collection("msg_templates").find({}).toArray()) {
    const c = BY_ID.get(d.id); if (!c || !LANGS.includes(d.lang)) continue;
    const k = `${c.ns}|${d.lang}`, m = next.get(k) || {};
    if (d.body) m[c.key] = d.body;
    if (c.subj && d.subject) m[c.subj] = d.subject;
    next.set(k, m);
  }
  cache = next;
}
/** La tabla de textos de un módulo en un idioma, con lo editado en el panel encima. */
function table(ns, T, lang) {
  const base = T[lang] || T.en;
  const ov = cache.get(`${ns}|${lang in T ? lang : "en"}`);
  return ov ? { ...base, ...ov } : base;
}

// ---- Panel ----
const original = (c, lang) => { const T = tables[c.ns] || {}; const t = T[lang] || T.en || {}; return { body: t[c.key] || "", subject: c.subj ? t[c.subj] || "" : "" }; };
async function list(db) {
  const docs = await db.collection("msg_templates").find({}).toArray();
  return CATALOG.map((c) => ({ id: c.id, group: c.group, title: c.title, vars: c.vars, has_subject: !!c.subj, shared_subject: c.subj === "subject",
    edited: LANGS.filter((l) => docs.some((d) => d.id === c.id && d.lang === l && (d.body || d.subject))) }));
}
async function getOne(db, id, lang) {
  const c = BY_ID.get(id); if (!c) throw err("No existe esa plantilla", "NOT_FOUND");
  if (!LANGS.includes(lang)) throw err("Idioma no válido");
  const d = await db.collection("msg_templates").findOne({ id, lang });
  const o = original(c, lang);
  return { id, lang, title: c.title, vars: c.vars, has_subject: !!c.subj, shared_subject: c.subj === "subject", edited: !!(d && (d.body || d.subject)),
    body: d && d.body ? rich.sanitize(d.body) : rich.plainToHtml(o.body), subject: (d && d.subject) || o.subject,
    original: { body: rich.plainToHtml(o.body), subject: o.subject },
    history: ((d && d.history) || []).map((h, i) => ({ i, at: h.at, by: h.by || "" })) };
}
async function save(db, id, lang, b = {}, { by = null } = {}) {
  const c = BY_ID.get(id); if (!c) throw err("No existe esa plantilla", "NOT_FOUND");
  if (!LANGS.includes(lang)) throw err("Idioma no válido");
  const body = rich.toRich(b.body || "");
  if (rich.toPlain(body).trim().length < 2) throw err("El mensaje está vacío");
  if (body.length > 20000) throw err("Mensaje demasiado largo");
  const subject = String(b.subject || "").replace(/\s+/g, " ").trim();
  if (subject.length > 150) throw err("Asunto: máx. 150 caracteres");
  const col = db.collection("msg_templates");
  const cur = await col.findOne({ id, lang });
  const history = cur ? [{ body: cur.body, subject: cur.subject, at: cur.updatedAt, by: cur.by }, ...(cur.history || [])].slice(0, 10) : [];
  const set = { body, subject: c.subj ? subject : "", by, updatedAt: new Date(), history };
  if (cur) await col.updateOne({ id, lang }, { $set: set }); else await col.insertOne({ id, lang, ...set, createdAt: new Date() });
  await reload(db);
  return getOne(db, id, lang);
}
async function restore(db, id, lang, { version = null, by = null } = {}) {
  const c = BY_ID.get(id); if (!c) throw err("No existe esa plantilla", "NOT_FOUND");
  const col = db.collection("msg_templates");
  const cur = await col.findOne({ id, lang });
  if (version == null) { if (cur) await col.deleteMany({ id, lang }); } // vuelve al original
  else {
    const h = cur && (cur.history || [])[Number(version)];
    if (!h) throw err("Esa versión no existe", "NOT_FOUND");
    await save(db, id, lang, { body: h.body, subject: h.subject }, { by });
  }
  await reload(db);
  return getOne(db, id, lang);
}
// Texto de ejemplo con las variables rellenadas (vista previa y «enviarme una prueba»).
const sample = (body) => rich.fill(body, SAMPLE);

module.exports = { CATALOG, LANGS, register, reload, table, list, getOne, save, restore, sample, SAMPLE };
