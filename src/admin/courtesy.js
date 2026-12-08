// Cortesías (VPN gratis para ti, tu equipo o amigos):
//  - al amigo no le llegan avisos de cobro: un solo aviso amable antes de que venza;
//  - a ti te llega un aviso unos días antes, con botones para extender (+90 / +180) o dejarla vencer;
//  - «sin vencimiento»: se guarda con fecha lejana y se renueva sola, sin avisos;
//  - no cuentan en las métricas de venta ni reciben campañas promocionales.
const { DAY } = require("../lib/lifecycle");
const remna = require("./remna");
const ops = require("./ops");
const adminNotify = require("../notify/admin");

const FAR_DAYS = 3650;          // «sin vencimiento»: 10 años…
const TOPUP_BELOW_DAYS = 365;   // …y se renueva sola cuando le queda menos de 1 año
const ADMIN_NOTICE_DAYS = 5;    // aviso al admin: 5 días antes
const isCourtesy = (s) => !!s && (s.no_expiry === true || (s.origin && s.origin.reason === "courtesy"));

async function run(db, cfg, { fetchImpl, now = Date.now() } = {}) {
  const out = { topped: [], alerted: [] };
  const subs = (await db.collection("subscriptions").find({ status: "active" }).toArray()).filter(isCourtesy);
  for (const s of subs) {
    const left = new Date(s.expires_at).getTime() - now;
    if (s.no_expiry) {
      if (left < TOPUP_BELOW_DAYS * DAY) {
        const exp = new Date(now + FAR_DAYS * DAY).toISOString();
        await db.collection("subscriptions").updateOne({ id: s.id }, { $set: { expires_at: exp } });
        await remna.syncExpiry(db, cfg, { ...s, expires_at: exp }, { fetchImpl }).catch(() => null);
        out.topped.push(s.id);
      }
      continue;
    }
    if (left > 0 && left <= ADMIN_NOTICE_DAYS * DAY) {
      const c = s.client_id ? await db.collection("clients").findOne({ id: s.client_id }) : null;
      const who = (c && c.name) || s.label || s.id.slice(0, 8);
      const date = new Date(s.expires_at).toISOString().slice(0, 10);
      const ids = await adminNotify.enqueueAlert(db, cfg, {
        key: `courtesy|${s.id}|${s.expires_at}`, subject: `Cortesía por vencer: ${who}`,
        text: `🎁 La cortesía de ${who} vence el ${date}${s.origin && s.origin.note ? `\nNota: ${s.origin.note}` : ""}\n¿La extiendes? Si no haces nada, vence sola (con los días de gracia de siempre).${cfg.panelUrl ? `\n${cfg.panelUrl}/subscriptions?open=${s.id}` : ""}`,
        actions: [{ text: "+90 días", data: `ap:ex:${s.id}:90` }, { text: "+180 días", data: `ap:ex:${s.id}:180` }, ...(c ? [{ text: "👤 Ficha", data: `ap:cv:${c.id}` }] : [])],
      }, { now }).catch(() => []);
      if (ids.length) out.alerted.push(s.id);
    }
  }
  return out;
}

// Pasar una suscripción a «sin vencimiento» (o quitárselo).
async function setNoExpiry(db, cfg, id, on, { fetchImpl, now = Date.now() } = {}) {
  const s = await ops.getSubscriptionById(db, id);
  if (!s) throw Object.assign(new Error("No existe esa suscripción"), { code: "NOT_FOUND" });
  if (s.status === "revoked") throw Object.assign(new Error("Esta suscripción está revocada"), { code: "VALIDATION" });
  const set = { no_expiry: !!on };
  if (on) set.expires_at = new Date(now + FAR_DAYS * DAY).toISOString();
  await db.collection("subscriptions").updateOne({ id }, { $set: set });
  const next = { ...s, ...set };
  if (on) await remna.syncExpiry(db, cfg, next, { reactivated: s.status === "suspended", fetchImpl }).catch(() => null);
  if (on && s.status === "suspended") await db.collection("subscriptions").updateOne({ id }, { $set: { status: "active", suspended_reason: null } });
  return next;
}

module.exports = { run, setNoExpiry, isCourtesy, FAR_DAYS, ADMIN_NOTICE_DAYS };
