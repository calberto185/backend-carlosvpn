// Avisos al personal que atiende los pagos (por Telegram). Siempre en español.
//  - Cuando un cliente reporta un pago: mensaje con la captura (si la envió por Telegram) y botones Confirmar / Rechazar.
//  - Cada hora, si hay pagos sin atender hace más de 30 minutos: un resumen.
const crypto = require("crypto");

const STALE_MIN = 30;
const MODES = { new: "nueva", keep: "mantener suscripción", replace: "nueva (revoca la anterior)" };
const money = (p) => `${Number(p.amount).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${p.currency}`;

async function whoIs(db, p) {
  const c = p.client_id ? await db.collection("clients").findOne({ id: p.client_id }) : null;
  if (!c) return "Cliente desconocido";
  const bits = [c.name, c.telegram_username ? `@${c.telegram_username}` : "", c.telegram_id ? `TG ${c.telegram_id}` : "", c.country].filter(Boolean);
  return bits.join(" · ");
}

async function put(db, doc) {
  if (await db.collection("outbox").findOne({ key: doc.key })) return null;
  try { await db.collection("outbox").insertOne(doc); return doc.id; } catch (e) { if (e && e.code !== 11000) throw e; return null; }
}
const base = (key, to, text, extra, now) => ({ id: crypto.randomUUID(), key, kind: "admin", k: 0, channel: "telegram", to: String(to), lang: "es", subject: "", text, sub_id: null, client_id: null, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now), ...extra });

async function enqueuePaymentReported(db, cfg, p, { now = Date.now() } = {}) {
  const ids = cfg.adminTelegramIds || [];
  if (!ids.length) return [];
  const lines = [
    "🆕 Pago por atender",
    `👤 ${await whoIs(db, p)}`,
    `📦 Plan: ${p.plan_id} · ${MODES[p.renew_mode || "new"] || p.renew_mode}`,
    `💰 ${money(p)}`,
    `💳 ${(p.method_snapshot && p.method_snapshot.names && (p.method_snapshot.names.es || Object.values(p.method_snapshot.names)[0])) || p.method_id}`,
    p.reference ? `🧾 Ref: ${p.reference}` : "",
    p.evidence_url ? `🔗 ${p.evidence_url}` : "",
    `🆔 ${p.id}`,
  ].filter(Boolean).join("\n");
  const out = [];
  for (const admin of ids) {
    const id = await put(db, base(`adm|${p.id}|${admin}|reported`, admin, lines.slice(0, 1000), {
      kind: "admin_payment", actions: [{ text: "✅ Confirmar", data: `ap:c:${p.id}` }, { text: "❌ Rechazar", data: `ap:r:${p.id}` }],
      copy_from: p.evidence_msg || null,
    }, now));
    if (id) out.push(id);
  }
  return out;
}

// Un resumen por hora y por admin mientras haya pagos "verifying" con más de 30 minutos.
async function enqueueStaleSummary(db, cfg, { now = Date.now() } = {}) {
  const ids = cfg.adminTelegramIds || [];
  if (!ids.length) return [];
  const rows = (await db.collection("payments").find({ state: "verifying" }).toArray()).filter((p) => now - new Date(p.updatedAt).getTime() > STALE_MIN * 60e3);
  if (!rows.length) return [];
  rows.sort((a, b) => new Date(a.updatedAt) - new Date(b.updatedAt));
  const lines = [`⏰ Pagos sin atender: ${rows.length}`];
  for (const p of rows.slice(0, 10)) lines.push(`• ${await whoIs(db, p)} · ${money(p)} · hace ${Math.round((now - new Date(p.updatedAt).getTime()) / 60e3)} min`);
  if (rows.length > 10) lines.push(`… y ${rows.length - 10} más`);
  const hour = new Date(now).toISOString().slice(0, 13);
  const out = [];
  for (const admin of ids) {
    const id = await put(db, base(`adm|stale|${hour}|${admin}`, admin, lines.join("\n").slice(0, 3900), { kind: "admin_stale", actions: [{ text: "📋 Ver pendientes", data: "ap:list" }], copy_from: null }, now));
    if (id) out.push(id);
  }
  return out;
}

module.exports = { enqueuePaymentReported, enqueueStaleSummary, STALE_MIN };
