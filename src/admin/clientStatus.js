// Estado de un cliente para el bot y para soporte: sus suscripciones con datos en vivo de los paneles
// (consumo, conexión, nodo, app, dispositivos) y sus últimos pagos. Una sola fuente para las dos vistas.
const plans = require("./plans");
const clients = require("./clients");
const remna = require("./remna");
const payments = require("../payments/service");
const { phase } = require("../lib/lifecycle");

const TTL_MS = 30 * 1000; // el cliente puede pulsar "Actualizar" seguido: caché corta por suscripción
const cache = new Map(); // sub.id -> { at, value }
const DAY = 864e5;

// Datos en vivo de una suscripción, sumando sus cuentas en todos los paneles. Un panel caído no rompe el resto.
async function liveOf(db, cfg, sub, { fetchImpl, fresh = false } = {}) {
  const c = cache.get(sub.id);
  if (!fresh && c && Date.now() - c.at < TTL_MS) return c.value;
  const accounts = [];
  for (const acc of sub.accounts || []) {
    try {
      const { rw } = await remna.clientFor(db, cfg, acc.panel_id, { fetchImpl });
      const u = await remna.resolveRwUser(rw, acc);
      const x = remna.liveUser(u, {});
      const nodeUuid = (u.userTraffic || {}).lastConnectedNodeUuid ?? u.lastConnectedNodeUuid ?? null;
      if (nodeUuid) { try { x.last_node = ((await rw.nodes()) || []).find((n) => n.uuid === nodeUuid)?.name || null; } catch { /* sin nombre de nodo */ } }
      let devices = [];
      try { devices = ((await rw.hwidList(u)).devices || []).map((d) => ({ hwid: d.hwid, platform: d.platform || "", os_version: d.osVersion || "", model: d.deviceModel || "", created_at: d.createdAt || null })); } catch { /* sin lista de dispositivos */ }
      accounts.push({ panel_id: acc.panel_id, ok: true, ...x, devices });
    } catch (e) { accounts.push({ panel_id: acc.panel_id, ok: false, error: e.message }); }
  }
  const ok = accounts.filter((a) => a.ok);
  const latest = (k) => ok.map((a) => a[k]).filter(Boolean).sort().pop() || null;
  const online_at = latest("online_at"), opened = latest("sub_opened_at");
  const used = ok.reduce((n, a) => n + a.used_bytes, 0);
  const devices = [...new Map(ok.flatMap((a) => a.devices).map((d) => [d.hwid, d])).values()]; // el mismo equipo aparece en cada panel
  const value = {
    available: ok.length > 0, partial: ok.length > 0 && ok.length < accounts.length,
    used_bytes: used,
    limit_bytes: ok.length && ok.every((a) => a.limit_bytes > 0) ? ok.reduce((n, a) => n + a.limit_bytes, 0) : 0,
    online_at, last_node: (ok.find((a) => a.online_at === online_at) || {}).last_node || null,
    user_agent: (ok.find((a) => a.sub_opened_at === opened) || {}).user_agent || null, sub_opened_at: opened,
    devices, hwid_limit: (ok.find((a) => a.hwid_limit != null) || {}).hwid_limit ?? null,
    panel_status: [...new Set(ok.map((a) => a.status).filter(Boolean))],
  };
  cache.set(sub.id, { at: Date.now(), value });
  return value;
}
const forget = (subId) => cache.delete(subId);

/** Suscripciones (con datos en vivo si live) y últimos pagos de un cliente. */
async function clientStatus(db, cfg, client, { lang = "es", live = true, fetchImpl, fresh = false } = {}) {
  const names = new Map((await plans.listPlans(db)).map((p) => [p.id, p.names]));
  const subs = (await clients.clientSubscriptions(db, client.id)).filter((s) => s.status !== "revoked")
    .sort((a, b) => new Date(b.expires_at) - new Date(a.expires_at));
  const list = await Promise.all(subs.map(async (s) => ({
    id: s.id, label: s.label || "", status: s.status, phase: phase(cfg, s), expires_at: s.expires_at,
    days_left: Math.ceil((new Date(s.expires_at).getTime() - Date.now()) / DAY),
    plan_id: s.plan_id || null, plan_name: s.plan_id ? payments.pick(names.get(s.plan_id), lang) : "",
    live: live ? await liveOf(db, cfg, s, { fetchImpl, fresh }) : null,
  })));
  const pays = (await payments.listPayments(db, { client_id: client.id, limit: 5 })).map((p) => ({
    id: p.id, state: p.state_effective || p.state, amount: p.amount, currency: p.currency, plan_id: p.plan_id, createdAt: p.createdAt,
    days: (p.plan_snapshot && p.plan_snapshot.duration_days) || null, period: p.period && p.period.from ? { from: p.period.from, to: p.period.to } : null,
  }));
  return {
    client: { id: client.id, name: client.name, telegram_id: client.telegram_id || null, telegram_username: client.telegram_username || "", country: client.country || "", lang: client.lang || "",
      email: client.email || "", phone: client.phone || client.whatsapp || "", state: client.state || "", registered_at: client.registered_at || null, createdAt: client.createdAt || null },
    subscriptions: list, payments: pays, pending_payments: pays.filter((p) => ["pending", "verifying"].includes(p.state)).length,
  };
}

// Quita un dispositivo de la suscripción en todos sus paneles (libera el cupo del límite de dispositivos).
async function removeDevice(db, cfg, sub, hwid, { fetchImpl } = {}) {
  let removed = 0;
  for (const acc of sub.accounts || []) {
    try { await remna.removeHwid(db, cfg, sub, acc.panel_id, hwid, { fetchImpl }); removed++; } catch { /* no estaba en ese panel o el panel no respondió */ }
  }
  forget(sub.id);
  return removed;
}

// --- Ficha para soporte (siempre en español) ---
const gb = (n) => { const v = Number(n || 0); return v >= 1024 ** 3 ? `${(v / 1024 ** 3).toFixed(v >= 10 * 1024 ** 3 ? 0 : 1)} GB` : `${Math.round(v / 1024 ** 2)} MB`; };
const rel = (iso) => {
  if (!iso) return "nunca";
  const d = (new Date(iso).getTime() - Date.now()) / 1000, a = Math.abs(d), f = new Intl.RelativeTimeFormat("es", { numeric: "auto" });
  return a < 3600 ? f.format(Math.round(d / 60), "minute") : a < 86400 ? f.format(Math.round(d / 3600), "hour") : f.format(Math.round(d / 86400), "day");
};
const ST = { active: "✅ activa", grace: "🟡 en gracia", expired: "🔴 vencida", suspended: "⛔ suspendida" };
const PAY = { pending: "⏳ pendiente", verifying: "🔎 por verificar", paid: "✅ pagado", rejected: "❌ rechazado", expired: "⌛ vencido" };
const day = (v) => { if (!v) return ""; const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v).slice(0, 10) : d.toISOString().slice(0, 10); }; // fechas de Mongo llegan como Date

/**
 * Texto para el equipo de soporte. st = clientStatus(...) o null si aún no tiene cuenta; tg = { id, username, name } de Telegram.
 */
function supportCard(st, { title, tg = {} } = {}) {
  const lines = [title || "🆘 Un cliente quiere hablar con soporte"];
  if (!st) {
    lines.push(`👤 ${[tg.name, tg.username ? `@${tg.username}` : "", tg.id ? `TG ${tg.id}` : ""].filter(Boolean).join(" · ")}`, "⚠️ Aún no tiene cuenta (no se registró en el bot).");
    return lines.join("\n");
  }
  const c = st.client;
  lines.push(`👤 ${[c.name, c.telegram_username ? `@${c.telegram_username}` : "", c.telegram_id ? `TG ${c.telegram_id}` : ""].filter(Boolean).join(" · ")}`,
    `🌍 ${c.country || "—"} · 🗣 ${c.lang || "—"} · 📧 ${c.email || "—"} · 📱 ${c.phone || "—"}`,
    `🗓 Cliente desde ${day(c.registered_at || c.createdAt) || "—"} · CRM: ${c.state || "—"}`);
  if (!st.subscriptions.length) lines.push("", "📦 Sin suscripciones.");
  else {
    lines.push("", `📦 Suscripciones (${st.subscriptions.length}):`);
    for (const s of st.subscriptions) {
      const stName = s.status === "suspended" ? ST.suspended : ST[s.phase] || s.phase;
      lines.push(`• ${s.label || s.id.slice(0, 6)}${s.plan_name ? ` — ${s.plan_name}` : ""} · ${stName} · vence ${day(s.expires_at)} (${s.days_left >= 0 ? `quedan ${s.days_left} d` : `hace ${-s.days_left} d`})`);
      const l = s.live;
      if (!l) continue;
      if (!l.available) { lines.push("   ⚠️ No se pudo leer el panel en este momento"); continue; }
      const online = l.online_at && Date.now() - new Date(l.online_at).getTime() < 3 * 60e3;
      lines.push(`   📶 ${gb(l.used_bytes)} / ${l.limit_bytes ? gb(l.limit_bytes) : "∞"} · ${online ? "🟢 conectado ahora" : `🕓 última conexión ${rel(l.online_at)}`}${l.last_node ? ` · ${l.last_node}` : ""}`,
        `   📱 ${l.devices.length}${l.hwid_limit ? `/${l.hwid_limit}` : ""} dispositivos${l.devices.length ? ` (${l.devices.map((d) => d.model || d.platform || "?").join(", ")})` : ""}`,
        `   📲 App: ${l.user_agent || "—"}${l.sub_opened_at ? ` · actualizó ${rel(l.sub_opened_at)}` : ""}${l.panel_status.some((x) => x !== "ACTIVE") ? ` · panel: ${l.panel_status.join(", ")}` : ""}${l.partial ? " · ⚠️ algún panel no respondió" : ""}`);
    }
  }
  const p = st.payments[0];
  lines.push("", p ? `💳 Último pago: ${day(p.createdAt)} · ${p.amount} ${p.currency} · ${PAY[p.state] || p.state}${st.pending_payments ? ` · pendientes: ${st.pending_payments}` : ""}` : "💳 Sin pagos.");
  return lines.join("\n");
}

module.exports = { clientStatus, liveOf, removeDevice, supportCard, forget };
