// Clientes (CRM). Un cliente NUNCA entra al panel de administración: no tiene contraseña ni rol aquí.
// Se enlaza con sus suscripciones mediante subscription.client_id.
const crypto = require("crypto");
const { LOCALES, normalize } = require("../i18n");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const STAGES = ["lead", "contactado", "activo", "riesgo", "inactivo"];
const STATES = ["pendiente", "activo", "suspendido", "bloqueado"];
const SOURCES = ["telegram", "whatsapp", "web", "referido", "directo", "otro"];
const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TAG = /^[a-z0-9_-]{1,24}$/;
const CHANNELS = ["telegram", "whatsapp", "email"];
const DEVICES = ["ios", "android", "windows", "macos", "linux", "androidtv", "appletv", "other"];
// Documento para boleta/factura (opcional, solo si el cliente la pide): DNI 8 dígitos, RUC 11, CE/pasaporte alfanumérico.
const DOCS = { DNI: /^\d{8}$/, RUC: /^(10|15|17|20)\d{9}$/, CE: /^[A-Z0-9]{6,12}$/, PAS: /^[A-Z0-9]{6,15}$/ };
const validTz = (tz) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };

function clean(p, { partial = false } = {}) {
  const out = {}; const has = (k) => p[k] !== undefined;
  if (!partial || has("name")) {
    const n = String(p.name || "").trim();
    if (!n || n.length > 100) throw err("name es requerido (máx. 100 caracteres)");
    out.name = n;
  }
  if (has("email")) {
    const e = String(p.email || "").trim().toLowerCase();
    if (e && !EMAIL.test(e)) throw err("email inválido");
    out.email = e;
  }
  if (has("whatsapp")) {
    const w = String(p.whatsapp || "").replace(/[\s()-]/g, "");
    if (w && !E164.test(w)) throw err("whatsapp debe estar en formato internacional, ej. +51987654321");
    out.whatsapp = w;
  }
  if (has("phone")) {
    const raw = String(p.phone || "").trim(), ph = raw.replace(/[\s().-]/g, "");
    if (ph && !/^\+?\d{6,16}$/.test(ph)) throw err("phone inválido");
    out.phone = ph;
  }
  if (has("telegram_id")) {
    if (p.telegram_id === null || p.telegram_id === "") out.telegram_id = null;
    else { const t = Number(p.telegram_id); if (!Number.isInteger(t) || t <= 0) throw err("telegram_id debe ser un entero positivo"); out.telegram_id = t; }
  }
  if (has("telegram_username")) {
    const u = String(p.telegram_username || "").trim().replace(/^@/, "");
    if (u && !/^[A-Za-z0-9_]{3,32}$/.test(u)) throw err("telegram_username inválido");
    out.telegram_username = u;
  }
  if (has("country")) {
    const c = String(p.country || "").toUpperCase();
    if (c && !/^[A-Z]{2}$/.test(c)) throw err("country debe ser un código de 2 letras (ej. PE, RU)");
    out.country = c;
  }
  if (has("lang")) {
    if (p.lang && !normalize(p.lang)) throw err(`lang debe ser: ${LOCALES.join(", ")}`);
    out.lang = p.lang ? normalize(p.lang) : "";
  }
  if (has("tags")) {
    if (!Array.isArray(p.tags)) throw err("tags debe ser una lista");
    const t = [...new Set(p.tags.map((x) => String(x).trim().toLowerCase()))].filter(Boolean);
    if (t.length > 20 || t.some((x) => !TAG.test(x))) throw err("tags: máx. 20, solo letras minúsculas, números, - y _ (hasta 24)");
    out.tags = t;
  }
  if (has("pipeline_stage")) { if (!STAGES.includes(p.pipeline_stage)) throw err(`pipeline_stage debe ser: ${STAGES.join(", ")}`); out.pipeline_stage = p.pipeline_stage; }
  if (has("source")) { if (p.source && !SOURCES.includes(p.source)) throw err(`source debe ser: ${SOURCES.join(", ")}`); out.source = p.source || ""; }
  if (has("state")) { if (!STATES.includes(p.state)) throw err(`state debe ser: ${STATES.join(", ")}`); out.state = p.state; }
  // Por dónde prefiere que le escribamos (avisos, soporte, promociones).
  if (has("preferred_channel")) { if (p.preferred_channel && !CHANNELS.includes(p.preferred_channel)) throw err(`preferred_channel: ${CHANNELS.join(" | ")}`); out.preferred_channel = p.preferred_channel || ""; }
  // Zona horaria (Rusia tiene 11): los avisos y campañas llegan a buena hora.
  if (has("timezone")) { const tz = String(p.timezone || "").trim(); if (tz && (tz.length > 60 || !validTz(tz))) throw err("Zona horaria inválida (ej. Europe/Moscow, America/Lima)"); out.timezone = tz; }
  if (has("main_device")) { if (p.main_device && !DEVICES.includes(p.main_device)) throw err(`main_device: ${DEVICES.join(" | ")}`); out.main_device = p.main_device || ""; }
  if (has("billing")) {
    const b = p.billing || {}, type = String(b.doc_type || "").toUpperCase(), num = String(b.doc_number || "").trim().toUpperCase().replace(/[\s.-]/g, "");
    if (type && !DOCS[type]) throw err(`Tipo de documento: ${Object.keys(DOCS).join(" | ")}`);
    if (type && !DOCS[type].test(num)) throw err(`Número de ${type} inválido`);
    if (!type && num) throw err("Elige el tipo de documento");
    const legal_name = String(b.legal_name || "").trim(), address = String(b.address || "").trim();
    if (legal_name.length > 150 || address.length > 200) throw err("Razón social (150) o dirección (200): demasiado largo");
    out.billing = type ? { doc_type: type, doc_number: num, legal_name, address } : null;
  }
  // Consentimientos: se guarda la fecha y por dónde (aquí, el panel). Promociones = lo contrario de marketing_opt_out.
  if (has("terms_accepted")) out._terms = p.terms_accepted === true;
  if (has("marketing")) out._marketing = p.marketing === true;
  return out;
}
// Convierte los consentimientos en campos con fecha (sin pisar la fecha si ya estaba aceptado).
function consents(v, cur = {}, via = "admin") {
  const set = { ...v }; delete set._terms; delete set._marketing;
  if (v._terms !== undefined) {
    if (v._terms && !cur.terms_accepted_at) Object.assign(set, { terms_accepted_at: new Date(), terms_via: via });
    if (!v._terms) Object.assign(set, { terms_accepted_at: null, terms_via: "" });
  }
  if (v._marketing !== undefined && !!cur.marketing_opt_out === v._marketing) Object.assign(set, { marketing_opt_out: !v._marketing, marketing_opt_out_at: new Date(), marketing_opt_out_via: via });
  return set;
}

async function createClient(db, input, actor) {
  const v = consents(clean(input), {}, input.consent_via || "admin");
  await assertUnique(db, v);
  const now = new Date();
  const doc = { id: crypto.randomUUID(), email: "", whatsapp: "", telegram_id: null, telegram_username: "", country: "", lang: "", tags: [], pipeline_stage: "lead", source: "", state: "pendiente", ...v, notes: [], createdBy: actor || null, createdAt: now, updatedAt: now };
  await db.collection("clients").insertOne(doc);
  return doc;
}

// Un mismo correo / WhatsApp / Telegram no puede estar en dos clientes.
async function assertUnique(db, v, selfId) {
  for (const k of ["email", "whatsapp", "telegram_id"]) {
    if (!v[k]) continue;
    const dup = await db.collection("clients").findOne({ [k]: v[k] });
    if (dup && dup.id !== selfId) throw Object.assign(err(`Ya existe un cliente con ese ${k}`), { field: k, existing_id: dup.id });
  }
}

async function updateClient(db, id, patch) {
  const cur = await db.collection("clients").findOne({ id });
  if (!cur) throw err("No existe ese cliente");
  const v = consents(clean(patch, { partial: true }), cur);
  await assertUnique(db, v, id);
  await db.collection("clients").updateOne({ id }, { $set: { ...v, updatedAt: new Date() } });
  const c = await db.collection("clients").findOne({ id });
  await require("../portal/service").syncKeys(db, c); // correo / teléfono / @usuario nuevos → nuevas formas de entrar a la web
  return db.collection("clients").findOne({ id });
}

async function addNote(db, id, text, actor) {
  const t = String(text || "").trim();
  if (!t || t.length > 1000) throw err("La nota es requerida (máx. 1000 caracteres)");
  const cur = await db.collection("clients").findOne({ id });
  if (!cur) throw err("No existe ese cliente");
  const notes = [...(cur.notes || []), { text: t, createdAt: new Date(), createdBy: actor || null }].slice(-200);
  await db.collection("clients").updateOne({ id }, { $set: { notes, updatedAt: new Date() } });
  return db.collection("clients").findOne({ id });
}

// Filtros: ?stage=&tag=&state=&q= (busca en nombre, correo, whatsapp).
async function listClients(db, { stage, tag, state, q, erased } = {}) {
  let rows = await db.collection("clients").find({}).toArray();
  rows = rows.filter((c) => (erased === "1" || erased === true ? !!c.erased : !c.erased)); // los de datos borrados, aparte
  if (stage) rows = rows.filter((c) => c.pipeline_stage === stage);
  if (state) rows = rows.filter((c) => c.state === state);
  if (tag) rows = rows.filter((c) => (c.tags || []).includes(String(tag).toLowerCase()));
  if (q) { const n = String(q).toLowerCase(); rows = rows.filter((c) => [c.name, c.email, c.whatsapp].some((x) => String(x || "").toLowerCase().includes(n))); }
  return rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

// Resumen del servicio de cada cliente para la lista: cuántas suscripciones vigentes, la que vence antes, plan y si es cortesía.
// service: "active" | "grace" | "expired" | "suspended" | "none" (nunca tuvo o todas revocadas).
async function serviceSummary(db, cfg, { now = Date.now() } = {}) {
  const { phase } = require("../lib/lifecycle");
  const plans = new Map((await db.collection("plans").find({}).toArray()).map((p) => [p.id, p]));
  const out = {};
  for (const s of await db.collection("subscriptions").find({}).toArray()) {
    if (!s.client_id) continue;
    const o = out[s.client_id] || (out[s.client_id] = { total: 0, live: 0, service: "none", next_expiry: null, plan: null, courtesy: false, provisional: false, last_expiry: null });
    o.total++;
    const ph = phase(cfg, s, now);
    if (ph === "revoked") continue;
    if (ph === "active" || ph === "grace") {
      o.live++;
      if (!o.next_expiry || new Date(s.expires_at) < new Date(o.next_expiry)) {
        o.next_expiry = s.expires_at; const p = plans.get(s.plan_id);
        o.plan = p ? (p.names && (p.names.es || p.names.en)) || p.id : s.plan_id || null;
        o.courtesy = !!(s.no_expiry || (s.origin && s.origin.reason === "courtesy")); o.no_expiry = !!s.no_expiry; o.provisional = !!s.provisional;
      }
    }
    if (!o.last_expiry || new Date(s.expires_at) > new Date(o.last_expiry)) o.last_expiry = s.expires_at;
    const rank = { active: 4, grace: 3, suspended: 2, expired: 1, none: 0 };
    if (rank[ph] > rank[o.service]) o.service = ph;
  }
  return out;
}

const getClient = (db, id) => db.collection("clients").findOne({ id });

// Suscripciones del cliente (sin exponer enlaces completos).
async function clientSubscriptions(db, id) {
  return (await db.collection("subscriptions").find({}).toArray()).filter((s) => s.client_id === id);
}

async function linkSubscription(db, clientId, subId) {
  if (!(await getClient(db, clientId))) throw err("No existe ese cliente");
  const r = await db.collection("subscriptions").updateOne({ id: subId }, { $set: { client_id: clientId } });
  if (!r.matchedCount) throw err("No existe esa suscripción");
  await db.collection("clients").updateOne({ id: clientId }, { $set: { updatedAt: new Date() } });
}

// Lo que ve el panel: nunca el hash de la contraseña web ni las claves de acceso; solo el estado.
const present = ({ _id, portal, portal_keys, ...c }) => ({ ...c, portal_status: { enabled: !!(portal && portal.password_hash), must_change: !!(portal && portal.must_change), set_at: (portal && portal.set_at) || null, mfa: !!(portal && portal.mfa && portal.mfa.enabled) } });

module.exports = { serviceSummary, STAGES, STATES, SOURCES, createClient, updateClient, addNote, listClients, getClient, clientSubscriptions, linkSubscription, present, CHANNELS, DEVICES };
