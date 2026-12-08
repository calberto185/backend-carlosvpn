// Borrar clientes. Dos caminos:
//  - eliminar(): borrado total, SOLO para fichas vacías (sin suscripciones, pagos, pruebas ni referidos):
//    duplicados, registros de prueba, curiosos que nunca compraron.
//  - erase(): «borrar datos personales» de un cliente con historial. Se borra todo lo que lo identifica
//    (ficha, chats, sesiones de mivpn, 2FA, push, mensajes en cola, usuarios en Remnawave) y se conserva lo
//    contable (pagos, comprobantes emitidos, movimientos) a nombre de «Cliente eliminado #xxxx».
//    Su Telegram, WhatsApp y correo quedan solo como huella (hash) para que no pueda volver a pedir la prueba gratis.
const crypto = require("crypto");
const remna = require("./remna");

const err = (m, code = "VALIDATION", extra = {}) => Object.assign(new Error(m), { code, ...extra });
const C = (db, n) => db.collection(n);
const digits = (v) => String(v || "").replace(/\D/g, "");
const hashKey = (k) => `h:${crypto.createHash("sha256").update(String(k)).digest("hex")}`;
const OPEN = ["pending", "verifying"];

// Las mismas claves de identidad que usa la prueba gratis (trial/index.js).
function identityKeys(c) {
  return [`c:${c.id}`, c.telegram_id ? `tg:${c.telegram_id}` : null, digits(c.whatsapp).length >= 7 ? `wa:${digits(c.whatsapp)}` : null,
    c.email ? `em:${String(c.email).toLowerCase()}` : null].filter(Boolean);
}

// Qué historial tiene: decide si se puede eliminar del todo o solo borrar sus datos.
async function usage(db, id) {
  const c = await C(db, "clients").findOne({ id });
  if (!c) throw err("No existe ese cliente", "NOT_FOUND");
  const subs = await C(db, "subscriptions").find({ client_id: id }).toArray();
  const pays = await C(db, "payments").find({ client_id: id }).toArray();
  const trials = await C(db, "trials").find({ client_id: id }).toArray();
  const refs = (await C(db, "referrals").find({ referrer_id: id }).toArray()).length + (await C(db, "referrals").find({ referred_id: id }).toArray()).length;
  const fin = (await C(db, "finance_entries").find({ client_id: id }).toArray()).length;
  const now = Date.now();
  const active = subs.filter((s) => s.status !== "revoked" && (!s.expires_at || new Date(s.expires_at).getTime() > now));
  return {
    client: c, erased: !!c.erased,
    subscriptions: subs.length, active_subscriptions: active.length,
    active_until: active.map((s) => s.expires_at).filter(Boolean).sort().pop() || null,
    payments: pays.length, paid_payments: pays.filter((p) => p.state === "paid").length,
    verifying: pays.filter((p) => p.state === "verifying").length,
    trials: trials.length, referrals: refs, finance_entries: fin,
    messages: (await C(db, "messages").find({ client_id: id }).toArray()).length,
    empty: !subs.length && !pays.length && !trials.length && !refs && !fin,
  };
}

// Lo que se borra en ambos casos: rastro de contacto, sesiones y mensajes.
async function wipeTraces(db, c) {
  const id = c.id;
  for (const n of ["messages", "conversations", "portal_sessions", "portal_tokens", "portal_challenges", "push_subs", "panic_reports"]) await C(db, n).deleteMany({ client_id: id });
  await C(db, "mfa_tickets").deleteMany({ subject_id: id });
  if (c.email) await C(db, "portal_signups").deleteMany({ email: String(c.email).toLowerCase() });
  const wa = digits(c.whatsapp);
  if (wa.length >= 7) for (const v of [wa, `+${wa}`]) { await C(db, "wa_contacts").deleteMany({ id: v }); await C(db, "wa_inbound").deleteMany({ from: v }); }
  // Mensajes del cliente en la cola (enviados o pendientes): por ficha o por destino.
  const to = [id, c.telegram_id ? String(c.telegram_id) : null, c.email || null, c.whatsapp || null, wa || null].filter(Boolean);
  await C(db, "outbox").deleteMany({ client_id: id });
  for (const t of to) await C(db, "outbox").deleteMany({ to: t });
  // Quien lo tenía como referidor no conserva el enlace a una ficha que ya no existe.
  for (const o of await C(db, "clients").find({ referred_by: id }).toArray()) await C(db, "clients").updateOne({ id: o.id }, { $set: { referred_by: null } });
}

// Eliminar del todo (solo fichas vacías).
async function remove(db, id) {
  const u = await usage(db, id);
  if (!u.empty) throw err("Este cliente tiene historial (suscripciones o pagos): usa «Borrar datos personales»", "HAS_HISTORY", { usage: strip(u) });
  await wipeTraces(db, u.client);
  await C(db, "usage_daily").deleteMany({ client_id: id });
  await C(db, "clients").deleteOne({ id });
  return strip(u);
}

// Borrar datos personales (cliente con historial).
// revokeActive: confirma que se revoquen también las suscripciones todavía vigentes.
async function erase(db, cfg, id, { revokeActive = false, by = null, fetchImpl, now = Date.now() } = {}) {
  const u = await usage(db, id);
  const c = u.client;
  if (c.erased) throw err("Los datos de este cliente ya fueron borrados", "ALREADY");
  if (u.verifying) throw err("Tiene pagos «por verificar»: confírmalos o recházalos antes de borrar sus datos", "HAS_VERIFYING", { usage: strip(u) });
  if (u.active_subscriptions && !revokeActive) throw err("Tiene VPN vigente: confirma que se revoque", "HAS_ACTIVE", { usage: strip(u) });

  // 1) VPN: se revoca aquí y se borra el usuario en cada panel (allí también están su nombre, correo y Telegram).
  const panel = [];
  for (const s of await C(db, "subscriptions").find({ client_id: id }).toArray()) {
    if ((s.accounts || []).length) panel.push(...(await remna.deleteAccounts(db, cfg, s, { fetchImpl })));
    await C(db, "subscriptions").updateOne({ id: s.id }, { $set: {
      status: "revoked", revoked_at: s.status === "revoked" ? s.revoked_at : new Date(now), revoked_reason: s.status === "revoked" ? s.revoked_reason || null : "client_erased",
      label: "", admin_note: "", edits: [], provisional: false, erased: true,
      origin: s.origin ? { reason: s.origin.reason || null, at: s.origin.at || null, payment_id: s.origin.payment_id || null } : null } });
  }

  // 2) Órdenes sin pagar: se cierran. Pagos: se conservan (contabilidad) sin la nota libre.
  for (const p of await C(db, "payments").find({ client_id: id }).toArray()) {
    const set = { note: "" };
    if (p.state === "pending") Object.assign(set, { state: "rejected", reject_reason: "client_erased", states: [...(p.states || []), { state: "rejected", at: new Date(now), by: "client_erased" }] });
    await C(db, "payments").updateOne({ id: p.id }, { $set: set });
  }

  // 3) Prueba gratis: las claves quedan solo como huella.
  for (const t of await C(db, "trials").find({ client_id: id }).toArray()) await C(db, "trials").updateOne({ id: t.id }, { $set: { keys: (t.keys || []).map((k) => (k.startsWith("h:") ? k : hashKey(k))) } });
  const keys = identityKeys(c).map(hashKey);
  if (!u.trials) await C(db, "trials").insertOne({ id: crypto.randomUUID(), client_id: id, keys, via: "erased", erased: true, createdAt: new Date(0), subscription_id: null });

  // 4) Contacto, sesiones y mensajes.
  await wipeTraces(db, c);

  // 5) La ficha queda como esqueleto anónimo para que los pagos sigan cuadrando.
  const tag = id.slice(0, 4);
  const keep = { id, createdAt: c.createdAt, country: c.country || "", lang: c.lang || "" };
  await C(db, "clients").deleteOne({ id });
  await C(db, "clients").insertOne({ ...keep, name: `Cliente eliminado #${tag}`, email: "", whatsapp: "", telegram_id: null, telegram_username: "", tags: [], notes: [],
    pipeline_stage: "inactivo", source: "", state: "bloqueado", erased: true, erased_at: new Date(now), erased_by: by, updatedAt: new Date(now) });
  return { ...strip(u), panel, panel_failed: panel.filter((x) => !x.ok).length };
}

const strip = ({ client, ...u }) => u;

module.exports = { usage: async (db, id) => strip(await usage(db, id)), remove, erase, identityKeys, hashKey };
