// Prueba gratis automática: el cliente la pide él mismo (bot o mivpn) y recibe su acceso al instante.
// Control de abusos:
//   - una sola prueba por cliente, y nunca para quien ya tuvo una suscripción o un pago;
//   - una sola por cuenta de Telegram, número de WhatsApp y correo (aunque cree otra ficha);
//   - tope diario de pruebas (si alguien intenta en masa, se corta y se avisa al admin);
//   - 1 dispositivo y GB/días del plan de prueba (lo configuras en el plan).
const crypto = require("crypto");
const remna = require("../admin/remna");
const clients = require("../admin/clients");
const adminNotify = require("../notify/admin");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const DAY = 864e5;
const DEFAULTS = { enabled: false, plan_id: "prueba", days: 3, daily_cap: 30, notify_admin: true, web: true, telegram: true, whatsapp: true };
const col = (db) => db.collection("trials");
const digits = (v) => String(v || "").replace(/\D/g, "");

async function settings(db) {
  const s = (await db.collection("settings").findOne({ id: "trial" })) || {};
  const { _id, id, updatedAt, ...rest } = s;
  return { ...DEFAULTS, ...rest };
}
async function save(db, b = {}) {
  const cur = await settings(db);
  const int = (v, lo, hi, n) => { const x = Number(v); if (!Number.isInteger(x) || x < lo || x > hi) throw err(`${n}: de ${lo} a ${hi}`); return x; };
  const next = {
    enabled: b.enabled == null ? cur.enabled : !!b.enabled,
    plan_id: b.plan_id == null ? cur.plan_id : String(b.plan_id).trim().slice(0, 60),
    days: b.days == null ? cur.days : int(b.days, 1, 14, "Días"),
    daily_cap: b.daily_cap == null ? cur.daily_cap : int(b.daily_cap, 1, 1000, "Tope diario"),
    notify_admin: b.notify_admin == null ? cur.notify_admin : !!b.notify_admin,
    web: b.web == null ? cur.web : !!b.web, telegram: b.telegram == null ? cur.telegram : !!b.telegram, whatsapp: b.whatsapp == null ? cur.whatsapp : !!b.whatsapp,
  };
  if (next.enabled) {
    const plan = await db.collection("plans").findOne({ id: next.plan_id });
    if (!plan) throw err(`No existe el plan «${next.plan_id}»: créalo primero en Planes`);
  }
  const doc = { id: "trial", ...next, updatedAt: new Date() };
  if (await db.collection("settings").findOne({ id: "trial" })) await db.collection("settings").updateOne({ id: "trial" }, { $set: doc }); else await db.collection("settings").insertOne(doc);
  return next;
}

// ¿Puede pedir la prueba? Devuelve { ok, reason } (reason: disabled | channel | blocked | used | busy | no_plan).
async function eligibility(db, client, { via = "web", now = Date.now() } = {}) {
  const st = await settings(db);
  if (!st.enabled) return { ok: false, reason: "disabled" };
  if (!st[via]) return { ok: false, reason: "channel" };
  if (!client) return { ok: false, reason: "register" };
  if (client.state === "bloqueado") return { ok: false, reason: "blocked" };
  const plan = await db.collection("plans").findOne({ id: st.plan_id });
  if (!plan) return { ok: false, reason: "no_plan" };
  if ((await db.collection("subscriptions").find({ client_id: client.id }).toArray()).length) return { ok: false, reason: "used" };
  if ((await db.collection("payments").find({ client_id: client.id, state: "paid" }).toArray()).length) return { ok: false, reason: "used" };
  const keys = [`c:${client.id}`, client.telegram_id ? `tg:${client.telegram_id}` : null, digits(client.whatsapp).length >= 7 ? `wa:${digits(client.whatsapp)}` : null,
    client.email ? `em:${String(client.email).toLowerCase()}` : null].filter(Boolean);
  const prev = await col(db).find({}).toArray();
  // Los clientes con datos borrados quedan solo como huella (h:sha256) de su Telegram, WhatsApp y correo.
  const hashed = keys.map((k) => `h:${crypto.createHash("sha256").update(k).digest("hex")}`);
  if (prev.some((t) => (t.keys || []).some((k) => keys.includes(k) || hashed.includes(k)))) return { ok: false, reason: "used" };
  if (prev.filter((t) => now - new Date(t.createdAt).getTime() < DAY).length >= st.daily_cap) return { ok: false, reason: "busy" };
  return { ok: true, days: st.days, plan, keys, settings: st };
}

async function claim(db, cfg, client, { via = "web", fetchImpl, now = Date.now() } = {}) {
  const e = await eligibility(db, client, { via, now });
  if (!e.ok) {
    if (e.reason === "busy") await adminNotify.enqueueAlert(db, cfg, { key: `trial-busy|${Math.floor(now / DAY)}`, text: `⚠️ Prueba gratis: se llegó al tope diario (${(await settings(db)).daily_cap}). Si no esperabas tantas, revisa si alguien la está abusando.`, subject: "Prueba gratis: tope diario" }, { now }).catch(() => null);
    throw err(e.reason, "NOT_ELIGIBLE");
  }
  // Se reserva antes de crear (si dos pedidos llegan a la vez, el segundo encuentra la reserva).
  const rec = { id: crypto.randomUUID(), client_id: client.id, keys: e.keys, via, createdAt: new Date(now), subscription_id: null };
  await col(db).insertOne(rec);
  try {
    const out = await remna.provisionFromPlan(db, cfg, { plan_id: e.plan.id, days: e.days, label: client.name || "", language: client.lang, email: client.email, telegram_id: client.telegram_id,
      meta: { reason: "trial", note: `Prueba gratis automática (${via})`, by: "autoservicio", at: new Date(now), overrides: { days: e.days } } }, { fetchImpl, publicBaseUrl: cfg.publicBaseUrl });
    await clients.linkSubscription(db, client.id, out.doc.id);
    require("../admin/panelLabels").soon(db, cfg, { subId: out.doc.id, fetchImpl });
    await col(db).updateOne({ id: rec.id }, { $set: { subscription_id: out.doc.id } });
    if (e.settings.notify_admin) await adminNotify.enqueueAlert(db, cfg, { key: `trial|${rec.id}`, text: `🎁 Prueba gratis (${via}): ${client.name || "—"}${client.telegram_username ? ` @${client.telegram_username}` : ""}${client.email ? ` · ${client.email}` : ""} · ${e.days} días`, subject: "Nueva prueba gratis" }, { now }).catch(() => null);
    return { subscription: out.doc, url: out.url, days: e.days };
  } catch (x) { await col(db).deleteOne({ id: rec.id }); throw x; }
}

// Cuántas pruebas terminaron en compra (para saber si vale la pena).
async function stats(db) {
  const all = (await col(db).find({}).toArray()).filter((t) => !t.erased);
  let paid = 0;
  for (const t of all) if ((await db.collection("payments").find({ client_id: t.client_id, state: "paid" }).toArray()).length) paid++;
  return { total: all.length, last_24h: all.filter((t) => Date.now() - new Date(t.createdAt).getTime() < DAY).length, converted: paid };
}

module.exports = { settings, save, eligibility, claim, stats };
