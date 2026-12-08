// Uso por cliente: cada hora se leen los paneles VPN (tráfico acumulado, última conexión, nodo, app) y se guarda el
// consumo por día de cada suscripción. Cada pocas horas se cuentan sus dispositivos (HWID).
// Con eso: ranking de consumo, clientes que pagan y no se conectan, al límite de dispositivos o de tráfico, y
// posibles abusos (consumo diario muy alto). Los avisos van a los administradores (una vez al día por motivo).
const crypto = require("crypto");
const remna = require("../admin/remna");
const { phase } = require("../lib/lifecycle");

const DAY = 864e5, GB = 1024 ** 3;
const C = (db, n) => db.collection(n);
const dayOf = (v) => new Date(new Date(v).getTime() - 5 * 3600e3).toISOString().slice(0, 10); // Lima
const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });

const DEF = { enabled: true, interval_min: 60, abuse_gb_day: 50, near_limit_pct: 90, inactive_days: 7, devices_hours: 6, alerts: true };
async function settings(db) { const d = await C(db, "settings").findOne({ id: "usage" }); return { ...DEF, ...(d || {}) }; }
async function saveSettings(db, b = {}) {
  const n = (k, min, max) => { if (b[k] === undefined) return undefined; const v = Number(b[k]); if (!Number.isFinite(v) || v < min || v > max) throw err(`${k}: entre ${min} y ${max}`); return v; };
  const set = {};
  for (const [k, min, max] of [["interval_min", 15, 1440], ["abuse_gb_day", 1, 10000], ["near_limit_pct", 50, 100], ["inactive_days", 1, 90], ["devices_hours", 1, 72]]) { const v = n(k, min, max); if (v !== undefined) set[k] = v; }
  for (const k of ["enabled", "alerts"]) if (b[k] !== undefined) set[k] = b[k] === true;
  const col = C(db, "settings");
  if (await col.findOne({ id: "usage" })) await col.updateOne({ id: "usage" }, { $set: set }); else await col.insertOne({ id: "usage", ...DEF, ...set });
  return settings(db);
}

// Una vuelta: lee los paneles y anota lo consumido desde la vuelta anterior.
async function collect(db, cfg, { fetchImpl, now = Date.now() } = {}) {
  const s = await settings(db);
  const live = await remna.liveSubscriptions(db, cfg, { fetchImpl, fresh: true });
  const subs = new Map((await C(db, "subscriptions").find({}).toArray()).map((x) => [x.id, x]));
  const today = dayOf(now);
  let n = 0;
  for (const [subId, L] of Object.entries(live.subs || {})) {
    const sub = subs.get(subId); if (!sub) continue;
    const found = (L.accounts || []).filter((a) => a.found);
    if (!found.length) continue; // panel caído o usuario ausente: no se anota nada (no se inventan ceros)
    const lifetime = found.reduce((a, x) => a + (x.lifetime_bytes || x.used_bytes || 0), 0);
    const st = (await C(db, "usage_state").findOne({ id: subId })) || null;
    let delta = 0;
    if (st && st.lifetime != null) delta = lifetime >= st.lifetime ? lifetime - st.lifetime : lifetime; // si el panel reinició el contador
    const set = { client_id: sub.client_id || null, lifetime, used_bytes: L.used_bytes || 0, limit_bytes: L.limit_bytes || 0, online_at: L.online_at || null, last_node: L.last_node || null,
      user_agent: L.user_agent || null, checked_at: new Date(now) };
    if (st) await C(db, "usage_state").updateOne({ id: subId }, { $set: set }); else await C(db, "usage_state").insertOne({ id: subId, devices: null, devices_at: null, ...set });
    if (delta > 0) {
      const id = `${subId}|${today}`, d = await C(db, "usage_daily").findOne({ id });
      if (d) await C(db, "usage_daily").updateOne({ id }, { $set: { bytes: d.bytes + delta } });
      else await C(db, "usage_daily").insertOne({ id, sub_id: subId, client_id: sub.client_id || null, day: today, bytes: delta });
    }
    n++;
  }
  // Dispositivos: solo suscripciones activas, cada `devices_hours`.
  for (const sub of subs.values()) {
    if (!["active", "grace"].includes(phase(cfg, sub, now))) continue;
    const st = await C(db, "usage_state").findOne({ id: sub.id }); if (!st) continue;
    if (st.devices_at && now - new Date(st.devices_at).getTime() < s.devices_hours * 3600e3) continue;
    try {
      const r = await remna.listHwid(db, cfg, sub, { fetchImpl });
      if (r.some((x) => x.error)) continue;
      await C(db, "usage_state").updateOne({ id: sub.id }, { $set: { devices: r.reduce((a, x) => a + (x.total || 0), 0), devices_at: new Date(now) } });
    } catch { /* se reintenta en la próxima vuelta */ }
  }
  // Limpieza: el consumo diario se guarda 400 días.
  const old = dayOf(now - 400 * DAY);
  for (const d of await C(db, "usage_daily").find({}).toArray()) if (d.day < old) await C(db, "usage_daily").deleteOne({ id: d.id });
  return { subs: n, panels: live.panels };
}

// Vista del panel: cada suscripción con su consumo y sus banderas.
async function overview(db, cfg, { days = 30, now = Date.now() } = {}) {
  const s = await settings(db);
  const subs = await C(db, "subscriptions").find({}).toArray();
  const clients = new Map((await C(db, "clients").find({}).toArray()).map((c) => [c.id, c]));
  const states = new Map((await C(db, "usage_state").find({}).toArray()).map((x) => [x.id, x]));
  const plans = new Map((await C(db, "plans").find({}).toArray()).map((p) => [p.id, p]));
  const from = dayOf(now - (days - 1) * DAY), today = dayOf(now), d7 = dayOf(now - 6 * DAY);
  const daily = (await C(db, "usage_daily").find({}).toArray()).filter((d) => d.day >= from);
  const bySub = new Map(); const series = new Map();
  for (const d of daily) {
    const x = bySub.get(d.sub_id) || { period: 0, today: 0, week: 0 };
    x.period += d.bytes; if (d.day === today) x.today += d.bytes; if (d.day >= d7) x.week += d.bytes;
    bySub.set(d.sub_id, x); series.set(d.day, (series.get(d.day) || 0) + d.bytes);
  }
  const rows = [];
  for (const sub of subs) {
    const ph = phase(cfg, sub, now);
    if (!["active", "grace"].includes(ph)) continue;
    const st = states.get(sub.id) || {}, u = bySub.get(sub.id) || { period: 0, today: 0, week: 0 }, c = clients.get(sub.client_id) || {};
    const plan = plans.get(sub.plan_id), limitDev = require("../admin/remna").customLimits(sub).hwid_limit || sub.hwid_limit || (plan && plan.hwid_limit) || null;
    const lastSeen = st.online_at ? new Date(st.online_at).getTime() : 0;
    const age = now - new Date(sub.createdAt || sub.created_at || now).getTime();
    const flags = [];
    if (!lastSeen && age > DAY) flags.push("never");
    else if (lastSeen && now - lastSeen > s.inactive_days * DAY) flags.push("inactive");
    if (limitDev && st.devices != null && st.devices >= limitDev) flags.push("devices");
    if (st.limit_bytes > 0 && st.used_bytes >= (st.limit_bytes * s.near_limit_pct) / 100) flags.push("traffic");
    if (u.today >= s.abuse_gb_day * GB) flags.push("abuse");
    rows.push({ sub_id: sub.id, client_id: sub.client_id, client: c.name || "—", country: c.country || "", label: sub.label || "", plan: plan ? (plan.names && (plan.names.es || Object.values(plan.names)[0])) || plan.id : sub.plan_id,
      phase: ph, expires_at: sub.expires_at, today: u.today, week: u.week, period: u.period, used_bytes: st.used_bytes || 0, limit_bytes: st.limit_bytes || 0, online_at: st.online_at || null,
      last_node: st.last_node || null, app: st.user_agent || null, devices: st.devices ?? null, devices_limit: limitDev, flags, checked_at: st.checked_at || null });
  }
  rows.sort((a, b) => b.period - a.period);
  const ser = []; for (let i = days - 1; i >= 0; i--) { const d = dayOf(now - i * DAY); ser.push({ day: d, bytes: series.get(d) || 0 }); }
  const count = (f) => rows.filter((r) => r.flags.includes(f)).length;
  const lastCheck = [...states.values()].map((x) => x.checked_at).filter(Boolean).sort().pop() || null;
  return {
    settings: s, last_check: lastCheck, series: ser,
    kpis: { active: rows.length, online_now: rows.filter((r) => r.online_at && now - new Date(r.online_at).getTime() < 10 * 60e3).length, online_24h: rows.filter((r) => r.online_at && now - new Date(r.online_at).getTime() < DAY).length,
      today: rows.reduce((a, r) => a + r.today, 0), week: rows.reduce((a, r) => a + r.week, 0), period: rows.reduce((a, r) => a + r.period, 0),
      never: count("never"), inactive: count("inactive"), devices: count("devices"), traffic: count("traffic"), abuse: count("abuse") },
    rows,
  };
}

// Detalle de un cliente: consumo diario de sus suscripciones.
async function clientUsage(db, clientId, { days = 30, now = Date.now() } = {}) {
  const from = dayOf(now - (days - 1) * DAY);
  const rows = (await C(db, "usage_daily").find({ client_id: clientId }).toArray()).filter((d) => d.day >= from);
  const m = new Map(); for (const d of rows) m.set(d.day, (m.get(d.day) || 0) + d.bytes);
  const series = []; for (let i = days - 1; i >= 0; i--) { const d = dayOf(now - i * DAY); series.push({ day: d, bytes: m.get(d) || 0 }); }
  const subs = (await C(db, "subscriptions").find({ client_id: clientId }).toArray()).map((s) => s.id);
  const states = (await C(db, "usage_state").find({}).toArray()).filter((x) => subs.includes(x.id)).map(({ _id, ...x }) => x);
  return { series, total: rows.reduce((a, d) => a + d.bytes, 0), states };
}

// Avisos a los admins (una vez por día y motivo): abuso, límite de tráfico y de dispositivos. Los inactivos van en un resumen semanal.
async function alerts(db, cfg, { now = Date.now() } = {}) {
  const s = await settings(db); if (!s.alerts) return 0;
  const o = await overview(db, cfg, { days: 1, now });
  const today = dayOf(now), lines = [];
  const once = async (key) => { const id = `${key}|${today}`; if (await C(db, "usage_alerts").findOne({ id })) return false; await C(db, "usage_alerts").insertOne({ id, at: new Date(now) }); return true; };
  const gb = (b) => `${(b / GB).toFixed(1)} GB`;
  for (const r of o.rows) {
    if (r.flags.includes("abuse") && await once(`abuse|${r.sub_id}`)) lines.push(`🚨 Consumo muy alto: ${r.client} — ${gb(r.today)} hoy (umbral ${s.abuse_gb_day} GB). ¿Comparte su acceso?`);
    if (r.flags.includes("traffic") && await once(`traffic|${r.sub_id}`)) lines.push(`📶 ${r.client} usó ${gb(r.used_bytes)} de ${gb(r.limit_bytes)} de su plan.`);
    if (r.flags.includes("devices") && await once(`devices|${r.sub_id}`)) lines.push(`📱 ${r.client} está en el límite de dispositivos (${r.devices}/${r.devices_limit}).`);
  }
  const monday = new Date(now - 5 * 3600e3).getUTCDay() === 1;
  if (monday && (o.kpis.never || o.kpis.inactive) && await once("inactive-summary")) lines.push(`💤 ${o.kpis.never} clientes con plan activo nunca se conectaron y ${o.kpis.inactive} llevan más de ${s.inactive_days} días sin conectarse: escríbeles para ayudarles a configurar.`);
  if (!lines.length) return 0;
  await require("../notify/admin").enqueueAlert(db, cfg, { key: `usage|${crypto.randomUUID().slice(0, 8)}`, subject: `📊 Uso: ${lines[0].replace(/^\S+\s/, "").slice(0, 80)}`,
    text: [`📊 ${cfg.brandName || "Carlos VPN"} · Uso de clientes`, "", ...lines.slice(0, 20), lines.length > 20 ? `…y ${lines.length - 20} más` : "", "", `${cfg.panelUrl || ""}/usage`].filter((x) => x !== "").join("\n").slice(0, 3800) });
  return lines.length;
}

function startUsageRunner(db, cfg, opts = {}) {
  let timer = null, stopped = false;
  const loop = async () => {
    let s = DEF;
    try { s = await settings(db); if (s.enabled) { await collect(db, cfg, opts); await alerts(db, cfg); } } catch (e) { console.error("[uso]", e.message); }
    if (!stopped) { timer = setTimeout(loop, Math.max(15, s.interval_min) * 60e3); timer.unref && timer.unref(); }
  };
  timer = setTimeout(loop, 3 * 60e3); timer.unref && timer.unref();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { settings, saveSettings, collect, overview, clientUsage, alerts, startUsageRunner, GB };
