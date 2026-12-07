// Días «a cuenta» (crédito): el admin deja conectado a un cliente que aún no pagó, de forma explícita.
// Se guarda desde cuándo cuenta la deuda (credit.from); al pagar, el nuevo periodo empieza ahí (payments/period.js)
// y el cliente recibe un aviso que lo explica. Así nadie siente después que «se le cobró de más».
const ops = require("./ops");
const remna = require("./remna");
const { phase } = require("../lib/lifecycle");
const { renderText } = require("../notify/templates");
const { clientTarget } = require("../notify/admin");
const { normalize } = require("../i18n");

const DAY = 864e5;
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const day = (ms, tz) => { try { return new Date(ms).toLocaleDateString("es-PE", { timeZone: tz || "UTC", day: "2-digit", month: "2-digit", year: "numeric" }); } catch { return new Date(ms).toISOString().slice(0, 10); } };

async function giveCredit(db, cfg, subId, { days, note = "", by = "" } = {}, { fetchImpl, now = Date.now() } = {}) {
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1 || d > 60) throw err("Días a cuenta: 1 a 60");
  const s = await ops.getSubscriptionById(db, subId);
  if (!s) throw err("No existe esa suscripción", "NOT_FOUND");
  if (s.status === "revoked") throw err("Esta suscripción fue revocada");
  if (s.status === "suspended" && s.suspended_reason !== "expired") throw err("Está suspendida a mano: reactívala primero");
  const exp = s.expires_at ? new Date(s.expires_at).getTime() : now;
  const ph = phase(cfg, s, now);
  // Desde cuándo se debe: vigente → su vencimiento; en gracia → su vencimiento (ya usó esos días); suspendida → hoy.
  const from = s.credit && s.credit.from ? s.credit.from : new Date(ph === "active" || ph === "grace" ? exp : now).toISOString();
  const base = Math.max(exp, now);
  const set = { expires_at: new Date(base + d * DAY).toISOString(),
    credit: { from, days: Number((s.credit && s.credit.days) || 0) + d, at: new Date(now), by: String(by || "").slice(0, 120), note: String(note || "").trim().slice(0, 300) } };
  const reactivated = s.status === "suspended";
  if (reactivated) Object.assign(set, { status: "active", suspended_reason: null });
  await db.collection("subscriptions").updateOne({ id: s.id }, { $set: set });
  const sub = await ops.getSubscriptionById(db, s.id);
  const sync = await remna.syncExpiry(db, cfg, sub, { reactivated, fetchImpl });
  // Aviso al cliente (por su bot)
  let notified = false;
  try {
    const c = sub.client_id ? await db.collection("clients").findOne({ id: sub.client_id }) : null;
    const t = clientTarget(cfg, c);
    if (c && t) {
      const lang = normalize(c.lang) || cfg.defaultLocale;
      const text = renderText(lang, "credit", { brand: lang === "ru" ? cfg.brandNameRu || cfg.brandName : cfg.brandName, label: sub.label || c.name || "VPN", n: d, date: day(new Date(sub.expires_at).getTime(), c.timezone), from: day(new Date(from).getTime(), c.timezone) });
      await db.collection("outbox").insertOne({ id: require("crypto").randomUUID(), key: `credit|${sub.id}|${now}`, kind: "client_credit", k: 0, channel: t.channel, to: String(t.to), lang, subject: "", text,
        sub_id: sub.id, client_id: c.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) });
      notified = true;
    }
  } catch (e) { console.error("[crédito] aviso:", e.message); }
  return { subscription: sub, panel_sync: sync.results, notified };
}

module.exports = { giveCredit };
