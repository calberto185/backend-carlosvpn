// Panel → Resumen: bloques (indicadores, gráficos y listas) que se calculan en el servidor.
// Cada bloque exige el permiso de "ver" de su sección; además, el admin elige qué bloques ve cada rol y en qué orden
// (settings id "dashboard"). Un rol sin configuración ve todos los bloques que su permiso le deja ver.
const { phase, DAY } = require("../lib/lifecycle");
const { roleCan, listRoles } = require("../auth/roles");

const LIMA = 5 * 3600e3;
const dayOf = (v) => new Date(new Date(v).getTime() - LIMA).toISOString().slice(0, 10);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pick = (names, lang = "es") => (names && (names[lang] || names.es || names.en || Object.values(names)[0])) || "";
const ts = (v) => (v ? new Date(v).getTime() : 0);

// size: columnas que ocupa en pantallas grandes (de 4).
const CATALOG = [
  { id: "finance_kpis", perm: "finance", size: 4 },
  { id: "subs_kpis", perm: "subscriptions", size: 2 },
  { id: "payments_kpis", perm: "payments", size: 2 },
  { id: "clients_kpis", perm: "clients", size: 2 },
  { id: "inbox", perm: "messages", size: 2 },
  { id: "usage_kpis", perm: "usage", size: 2 },
  { id: "finance_chart", perm: "finance", size: 2 },
  { id: "sales_daily", perm: "payments", size: 2 },
  { id: "subs_status", perm: "subscriptions", size: 1 },
  { id: "clients_source", perm: "clients", size: 1 },
  { id: "top_plans", perm: "payments", size: 1 },
  { id: "clients_country", perm: "clients", size: 1 },
  { id: "pending_payments", perm: "payments", size: 2 },
  { id: "expiring_list", perm: "subscriptions", size: 2 },
  { id: "clients_daily", perm: "clients", size: 2 },
  { id: "pipeline", perm: "clients", size: 2 },
  { id: "agenda", perm: "calendar", size: 2 },
  { id: "monitor", perm: "monitor", size: 2 },
  { id: "activity", perm: "activity", size: 4 },
];
const IDS = CATALOG.map((w) => w.id);
const COLORS = { active: "#22c55e", grace: "#f59e0b", expired: "#ef4444", suspended: "#a855f7", revoked: "#64748b" };
const PALETTE = ["#3b82f6", "#22c55e", "#f59e0b", "#ef4444", "#a855f7", "#14b8a6", "#ec4899", "#64748b"];

// ---- Configuración por rol ----
async function getConfig(db) { const d = await db.collection("settings").findOne({ id: "dashboard" }); return (d && d.roles) || {}; }
// widgets = null → vuelve al valor por defecto (todos los que su permiso le deja ver).
async function setRole(db, role, widgets) {
  if (widgets !== null && !Array.isArray(widgets)) throw Object.assign(new Error("widgets debe ser una lista"), { code: "VALIDATION" });
  if (!(await db.collection("roles").findOne({ name: role }))) throw Object.assign(new Error("Rol desconocido"), { code: "VALIDATION" });
  const col = db.collection("settings"), roles = { ...(await getConfig(db)) };
  if (widgets === null) delete roles[role]; else roles[role] = [...new Set(widgets.map(String))].filter((w) => IDS.includes(w));
  if (await col.findOne({ id: "dashboard" })) await col.updateOne({ id: "dashboard" }, { $set: { roles, updatedAt: new Date() } });
  else await col.insertOne({ id: "dashboard", roles, updatedAt: new Date() });
  return roles;
}
async function allowedFor(db, role) { const out = []; for (const w of CATALOG) if (await roleCan(db, role, w.perm, "view")) out.push(w.id); return out; }
// Bloques que ve un rol: los elegidos por el admin (o todos) que además su permiso le deja ver.
async function widgetsFor(db, role) {
  const allowed = new Set(await allowedFor(db, role)), cfg = await getConfig(db);
  const chosen = Array.isArray(cfg[role]) ? cfg[role] : IDS;
  return chosen.filter((id) => allowed.has(id));
}
async function configView(db) {
  const cfg = await getConfig(db), roles = [];
  for (const r of await listRoles(db)) roles.push({ name: r.name, label: r.label || r.name, configured: Array.isArray(cfg[r.name]), widgets: Array.isArray(cfg[r.name]) ? cfg[r.name] : IDS, allowed: await allowedFor(db, r.name) });
  return { catalog: CATALOG, roles };
}

// ---- Cálculo ----
function lastDays(n, now) { const out = []; for (let i = n - 1; i >= 0; i--) out.push(dayOf(now - i * DAY)); return out; }
function countBy(list, key, top = 8) {
  const m = new Map(); for (const x of list) { const k = (typeof key === "function" ? key(x) : x[key]) || "—"; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, top);
}

async function build(db, cfg, role, { lang = "es", now = Date.now(), user = null } = {}) {
  const ids = await widgetsFor(db, role), need = new Set(ids);
  const cache = {};
  const load = (name, q = {}) => (cache[name + JSON.stringify(q)] ||= db.collection(name).find(q).toArray());
  const clientsMap = async () => (cache._cm ||= new Map((await load("clients")).map((c) => [c.id, c])));
  const today = dayOf(now), d30 = now - 30 * DAY, monthStart = today.slice(0, 8) + "01";
  const out = [];
  const meta = Object.fromEntries(CATALOG.map((w) => [w.id, w]));
  const add = (id, data) => out.push({ id, size: meta[id].size, ...data });

  for (const id of ids) {
    if (!need.has(id)) continue;
    if (id === "finance_kpis") {
      const fin = require("../finance");
      const lm = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 2, 1)).toISOString().slice(0, 10);
      const lmEnd = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, 0)).toISOString().slice(0, 10);
      const [cur, prev] = await Promise.all([fin.summary(db, cfg, { from: monthStart, lang, now }), fin.summary(db, cfg, { from: lm, to: lmEnd, lang, now })]);
      cache._fin = cur;
      const delta = (a, b) => (b ? Math.round(((a - b) / Math.abs(b)) * 100) : null);
      add(id, { kind: "kpis", currency: cur.base, link: "/finance", missing: cur.missing_rates, items: [
        { label: "dash.k.incomeMonth", money: cur.kpis.income, delta: delta(cur.kpis.income, prev.kpis.income) },
        { label: "dash.k.expensesMonth", money: r2(cur.kpis.expenses + cur.kpis.fees + cur.kpis.refunds), delta: delta(cur.kpis.expenses + cur.kpis.fees, prev.kpis.expenses + prev.kpis.fees), invert: true },
        { label: "dash.k.netMonth", money: cur.kpis.net, tone: cur.kpis.net >= 0 ? "good" : "bad", sub: `${cur.kpis.margin}%` },
        { label: "dash.k.mrr", money: cur.kpis.mrr },
      ] });
    } else if (id === "finance_chart") {
      const s = cache._fin || await require("../finance").summary(db, cfg, { lang, now });
      add(id, { kind: "bars", currency: s.base, link: "/finance", labels: s.series.map((m) => m.month.slice(2)), series: [
        { label: "dash.s.income", color: "#22c55e", values: s.series.map((m) => m.income) },
        { label: "dash.s.expenses", color: "#ef4444", values: s.series.map((m) => m.expense) }] });
    } else if (id === "subs_kpis" || id === "subs_status" || id === "expiring_list") {
      const { isCourtesy } = require("../admin/courtesy");
      const allSubs = await load("subscriptions");
      const subs = allSubs.filter((s) => !isCourtesy(s)); // las cortesías no cuentan como clientes de pago
      if (id === "subs_kpis") {
        const ph = subs.map((s) => ({ s, p: phase(cfg, s, now) }));
        const soon = ph.filter((x) => x.p === "active" && ts(x.s.expires_at) - now < 7 * DAY).length;
        add(id, { kind: "kpis", link: "/subscriptions", items: [
          { label: "dash.k.active", value: ph.filter((x) => x.p === "active").length, tone: "good" },
          { label: "dash.k.expiring7", value: soon, tone: soon ? "warn" : "" },
          { label: "dash.k.grace", value: ph.filter((x) => x.p === "grace").length, tone: "warn" },
          { label: "dash.k.suspended", value: ph.filter((x) => x.p === "suspended" || x.p === "expired").length, tone: "bad" },
          { label: "dash.k.courtesy", value: allSubs.filter((s) => isCourtesy(s) && ["active", "grace"].includes(phase(cfg, s, now))).length }] });
      } else if (id === "subs_status") {
        const c = countBy(subs, (s) => phase(cfg, s, now), 10);
        add(id, { kind: "donut", link: "/subscriptions", items: c.map(([k, v]) => ({ label: "dash.ph." + k, value: v, color: COLORS[k] || "#64748b" })) });
      } else {
        const cm = await clientsMap();
        const list = subs.filter((s) => s.status !== "revoked" && s.status !== "suspended" && s.expires_at && ts(s.expires_at) < now + 14 * DAY && ts(s.expires_at) > now - 7 * DAY)
          .sort((a, b) => ts(a.expires_at) - ts(b.expires_at)).slice(0, 8);
        add(id, { kind: "list", link: "/subscriptions", items: list.map((s) => { const c = cm.get(s.client_id), days = Math.ceil((ts(s.expires_at) - now) / DAY);
          return { text: c ? c.name : s.client_id, sub: dayOf(s.expires_at), right: `${days} d`, tone: days < 0 ? "bad" : days <= 3 ? "warn" : "", link: c ? `/clients/${c.id}` : null }; }) });
      }
    } else if (["payments_kpis", "sales_daily", "top_plans", "pending_payments"].includes(id)) {
      const pays = await load("payments");
      const paidAt = (p) => ts(p.paid_at || p.updatedAt || p.createdAt);
      const paid = pays.filter((p) => p.state === "paid");
      if (id === "payments_kpis") {
        const ver = pays.filter((p) => p.state === "verifying");
        const oldest = ver.length ? Math.round((now - Math.min(...ver.map((p) => ts(p.updatedAt || p.createdAt)))) / 3600e3) : 0;
        add(id, { kind: "kpis", link: "/payments", items: [
          { label: "dash.k.toVerify", value: ver.length, tone: ver.length ? "warn" : "", sub: ver.length ? `${oldest} h` : "" },
          { label: "dash.k.paidToday", value: paid.filter((p) => dayOf(paidAt(p)) === today).length },
          { label: "dash.k.paid30", value: paid.filter((p) => paidAt(p) >= d30).length, tone: "good" },
          { label: "dash.k.rejected30", value: pays.filter((p) => p.state === "rejected" && ts(p.updatedAt || p.createdAt) >= d30).length }] });
      } else if (id === "sales_daily") {
        const days = lastDays(30, now), m = new Map(days.map((d) => [d, 0]));
        for (const p of paid) { const d = dayOf(paidAt(p)); if (m.has(d)) m.set(d, m.get(d) + 1); }
        add(id, { kind: "bars", link: "/payments", labels: days.map((d) => d.slice(8)), series: [{ label: "dash.s.sales", color: "#3b82f6", values: days.map((d) => m.get(d)) }] });
      } else if (id === "top_plans") {
        const c = countBy(paid.filter((p) => paidAt(p) >= d30), (p) => (p.plan_snapshot ? pick(p.plan_snapshot.names, lang) : p.plan_id), 6);
        add(id, { kind: "hbars", link: "/plans", items: c.map(([k, v]) => ({ text: k, value: v })) });
      } else {
        const cm = await clientsMap();
        const ver = pays.filter((p) => p.state === "verifying").sort((a, b) => ts(a.createdAt) - ts(b.createdAt)).slice(0, 8);
        add(id, { kind: "list", link: "/payments", items: ver.map((p) => ({ text: (cm.get(p.client_id) || {}).name || p.client_id, sub: `${p.method_snapshot ? pick(p.method_snapshot.names, lang) : p.method_id} · ${dayOf(p.createdAt)}`, right: `${r2(p.amount)} ${p.currency}`, tone: "warn", link: "/payments" })) });
      }
    } else if (["clients_kpis", "clients_daily", "clients_country", "clients_source", "pipeline"].includes(id)) {
      const cl = await load("clients");
      if (id === "clients_kpis") {
        const subs = await load("subscriptions");
        const withSub = new Set(subs.filter((s) => !require("../admin/courtesy").isCourtesy(s) && ["active", "grace"].includes(phase(cfg, s, now))).map((s) => s.client_id));
        add(id, { kind: "kpis", link: "/clients", items: [
          { label: "dash.k.clients", value: cl.length },
          { label: "dash.k.new30", value: cl.filter((c) => ts(c.createdAt) >= d30).length, tone: "good" },
          { label: "dash.k.paying", value: withSub.size },
          { label: "dash.k.leads", value: cl.filter((c) => c.pipeline_stage === "lead").length }] });
      } else if (id === "clients_daily") {
        const days = lastDays(30, now), m = new Map(days.map((d) => [d, 0]));
        for (const c of cl) { const d = dayOf(c.createdAt || 0); if (m.has(d)) m.set(d, m.get(d) + 1); }
        add(id, { kind: "bars", link: "/clients", labels: days.map((d) => d.slice(8)), series: [{ label: "dash.s.newClients", color: "#14b8a6", values: days.map((d) => m.get(d)) }] });
      } else if (id === "clients_country") {
        add(id, { kind: "hbars", link: "/clients", items: countBy(cl, "country", 8).map(([k, v]) => ({ text: k, value: v })) });
      } else if (id === "clients_source") {
        add(id, { kind: "donut", link: "/clients", items: countBy(cl, "source", 8).map(([k, v], i) => ({ label: "dash.src." + k, text: k === "—" ? "—" : undefined, value: v, color: PALETTE[i % PALETTE.length] })) });
      } else {
        const order = ["lead", "contactado", "activo", "riesgo", "inactivo"], m = new Map(countBy(cl, "pipeline_stage", 10));
        add(id, { kind: "hbars", link: "/clients", items: order.map((k) => ({ label: "dash.st." + k, value: m.get(k) || 0 })) });
      }
    } else if (id === "inbox") {
      const msgs = await db.collection("messages").find({ direction: "in" }).sort({ createdAt: -1 }).limit(400).toArray();
      const unread = msgs.filter((m) => m.read === false), cm = await clientsMap();
      const seen = new Set(), last = [];
      for (const m of msgs) { if (seen.has(m.client_id)) continue; seen.add(m.client_id); last.push(m); if (last.length >= 6) break; }
      add(id, { kind: "list", link: "/inbox", badge: new Set(unread.map((m) => m.client_id)).size, items: last.map((m) => ({ text: (cm.get(m.client_id) || {}).name || "—", sub: String(m.text || (m.media ? "📎" : "")).slice(0, 80), right: dayOf(m.createdAt) === today ? new Date(m.createdAt).toISOString().slice(11, 16) + " UTC" : dayOf(m.createdAt), tone: m.read === false ? "warn" : "", link: "/inbox" })) });
    } else if (id === "agenda") {
      const cal = require("../monitor/calendar"); const ev = (await cal.list(db, user || { id: null, role })).filter((e) => !e.done && e.date);
      const over = ev.filter((e) => e.date < today), next = ev.filter((e) => e.date >= today);
      add(id, { kind: "list", link: "/calendar", badge: over.length || 0, items: [...over, ...next].slice(0, 8).map((e) => { const d = Math.round((Date.parse(e.date) - Date.parse(today)) / DAY);
        return { text: e.title, sub: e.date, right: `${d} d`, tone: d < 0 ? "bad" : d <= 7 ? "warn" : "", link: "/calendar" }; }) });
    } else if (id === "monitor") {
      const rows = await load("monitor"), bad = rows.filter((r) => r.ok === false);
      add(id, { kind: "status", link: "/monitor", ok: rows.length - bad.length, fail: bad.length, items: bad.slice(0, 8).map((r) => ({ text: r.title, sub: r.detail, tone: "bad", link: "/monitor" })) });
    } else if (id === "usage_kpis") {
      const o = await require("../usage").overview(db, cfg, { days: 1, now });
      const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
      add(id, { kind: "kpis", link: "/usage", items: [
        { label: "dash.k.onlineNow", value: o.kpis.online_now, tone: "good", sub: `${o.kpis.online_24h} / 24 h` },
        { label: "dash.k.trafficToday", value: gb(o.kpis.today) },
        { label: "dash.k.neverConnected", value: o.kpis.never + o.kpis.inactive, tone: o.kpis.never + o.kpis.inactive ? "warn" : "" },
        { label: "dash.k.usageFlags", value: o.kpis.abuse + o.kpis.devices + o.kpis.traffic, tone: o.kpis.abuse ? "bad" : "" }] });
    } else if (id === "activity") {
      const logs = await db.collection("audit_log").find({}).sort({ at: -1 }).limit(10).toArray();
      const users = new Map((await load("users")).map((u) => [u.id, u.email || u.name]));
      add(id, { kind: "list", link: "/activity", items: logs.map((l) => ({ label: "act." + l.action, raw: l.action, sub: `${users.get(l.actor_id) || l.actor_role || "sistema"} · ${l.target || ""}`.slice(0, 90), right: new Date(l.at).toISOString(), time: true })) });
    }
  }
  return { widgets: out, at: new Date(now).toISOString() };
}

module.exports = { CATALOG, IDS, build, widgetsFor, allowedFor, getConfig, setRole, configView };
