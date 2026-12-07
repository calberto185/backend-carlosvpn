// Finanzas: ingresos (ventas confirmadas + otros ingresos), egresos, reembolsos y traspasos entre cuentas, con
// trazabilidad completa: cada movimiento manual guarda quién lo creó, cada cambio (antes → después) y, si se anula,
// el motivo (nunca se borra). Las ventas salen directo de los pagos confirmados (no se copian: siempre coinciden).
// Todo se puede ver en la moneda de cada movimiento o consolidado en la moneda base con el tipo de cambio de su fecha.
const crypto = require("crypto");
const proof = require("../payments/proof");
const { phase } = require("../lib/lifecycle");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const TYPES = ["income", "expense", "refund", "transfer"];
const CATEGORIES = {
  expense: ["servers", "domains", "software", "marketing", "payment_fees", "email_sms", "staff", "taxes", "bank", "other"],
  income: ["other_sales", "adjustment", "investment", "other"],
  refund: ["refund"], transfer: ["transfer"],
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CUR = /^[A-Z]{3,5}$/;
const LIMA = 5 * 3600e3;
const dayOf = (v) => new Date(new Date(v).getTime() - LIMA).toISOString().slice(0, 10);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pick = (names, lang = "es") => (names && (names[lang] || names.es || names.en || Object.values(names)[0])) || "";
const C = (db, n) => db.collection(n);

// ---- Ajustes: moneda base, tipos de cambio, comisiones por método, cuenta de cada método ----
const DEF = { base: "USD", auto_rates: false, fees: {}, method_accounts: {}, rates: [] };
async function settings(db) { const d = await C(db, "settings").findOne({ id: "finance" }); return { ...DEF, ...(d || {}) }; }
async function writeSettings(db, set) {
  const col = C(db, "settings");
  if (await col.findOne({ id: "finance" })) await col.updateOne({ id: "finance" }, { $set: { ...set, updatedAt: new Date() } });
  else await col.insertOne({ id: "finance", ...DEF, ...set, updatedAt: new Date() });
}
async function saveSettings(db, b = {}) {
  const set = {};
  if (b.base !== undefined) { const v = String(b.base).toUpperCase(); if (!CUR.test(v)) throw err("Moneda base inválida (ej. USD, PEN)"); set.base = v; }
  if (b.auto_rates !== undefined) set.auto_rates = b.auto_rates === true;
  if (b.fees !== undefined) {
    const fees = {};
    for (const [m, f] of Object.entries(b.fees || {})) {
      const pct = Number(f && f.pct) || 0, fixed = Number(f && f.fixed) || 0;
      if (pct < 0 || pct > 50 || fixed < 0 || fixed > 1e6) throw err(`Comisión inválida (${m})`);
      if (pct || fixed) fees[m] = { pct: r2(pct), fixed: r2(fixed) };
    }
    set.fees = fees;
  }
  if (b.method_accounts !== undefined) {
    const ids = new Set((await C(db, "finance_accounts").find({}).toArray()).map((a) => a.id));
    const out = {}; for (const [m, a] of Object.entries(b.method_accounts || {})) { if (!a) continue; if (!ids.has(a)) throw err("Cuenta desconocida"); out[m] = a; }
    set.method_accounts = out;
  }
  await writeSettings(db, set);
  return settings(db);
}
// Tipos de cambio: unidades de la moneda por 1 USD, con fecha (se usa el vigente en la fecha de cada movimiento).
async function addRate(db, { date, currency, per_usd, source = "manual" }) {
  const cur = String(currency || "").toUpperCase(), d = String(date || dayOf(Date.now())), v = Number(per_usd);
  if (!CUR.test(cur) || cur === "USD") throw err("Moneda inválida");
  if (!DATE.test(d)) throw err("Fecha inválida");
  if (!(v > 0 && v < 1e9)) throw err("Tipo de cambio inválido");
  const s = await settings(db);
  const rates = (s.rates || []).filter((x) => !(x.currency === cur && x.date === d));
  rates.push({ date: d, currency: cur, per_usd: v, source });
  rates.sort((a, b) => (a.currency + a.date).localeCompare(b.currency + b.date));
  await writeSettings(db, { rates: rates.slice(-3000) });
  return rates;
}
async function deleteRate(db, { date, currency }) { const s = await settings(db); await writeSettings(db, { rates: (s.rates || []).filter((x) => !(x.currency === currency && x.date === date)) }); }
// Trae los tipos de cambio del día (open.er-api.com, gratis y sin clave) para las monedas que se usan.
async function refreshRates(db, { fetchImpl = fetch, currencies } = {}) {
  const res = await fetchImpl("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(15000) });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || j.result !== "success" || !j.rates) throw err("No se pudieron obtener los tipos de cambio ahora");
  const want = currencies || await usedCurrencies(db);
  const d = dayOf(Date.now()), got = [];
  for (const c of want) { const v = c === "USDT" ? 1 : j.rates[c]; if (c !== "USD" && v) { await addRate(db, { date: d, currency: c, per_usd: v, source: "open.er-api.com" }); got.push(c); } }
  return got;
}
async function usedCurrencies(db) {
  const s = new Set(["USD"]);
  for (const p of await C(db, "payments").find({}).toArray()) if (p.currency) s.add(p.currency);
  for (const e of await C(db, "finance_entries").find({}).toArray()) s.add(e.currency);
  for (const a of await C(db, "finance_accounts").find({}).toArray()) s.add(a.currency);
  const st = await settings(db); s.add(st.base);
  return [...s].filter((c) => CUR.test(c)).sort();
}
function converter(s) {
  const by = new Map(); for (const x of s.rates || []) (by.get(x.currency) || by.set(x.currency, []).get(x.currency)).push(x);
  const rate = (cur, date) => {
    if (cur === "USD") return 1;
    const list = by.get(cur); if (!list || !list.length) return cur === "USDT" ? 1 : null;
    let best = list[0]; for (const x of list) if (x.date <= date) best = x; else break;
    return best.per_usd;
  };
  return (amount, cur, date, to = s.base) => { if (cur === to) return r2(amount); const a = rate(cur, date), b = rate(to, date); return a && b ? r2((Number(amount) / a) * b) : null; };
}

// ---- Cuentas (dónde está el dinero: Yape, BCP, Binance, efectivo…) ----
async function accounts(db) { return (await C(db, "finance_accounts").find({}).toArray()).map(({ _id, ...a }) => a).sort((a, b) => String(a.name).localeCompare(String(b.name))); }
async function saveAccount(db, b = {}, { by = null } = {}) {
  const name = String(b.name || "").trim(); if (!name || name.length > 60) throw err("Nombre de la cuenta obligatorio");
  const currency = String(b.currency || "").toUpperCase(); if (!CUR.test(currency)) throw err("Moneda inválida");
  const doc = { name, currency, kind: ["bank", "wallet", "crypto", "cash", "gateway", "other"].includes(b.kind) ? b.kind : "other", initial: r2(b.initial), initial_date: DATE.test(String(b.initial_date || "")) ? b.initial_date : dayOf(Date.now()), active: b.active !== false, notes: String(b.notes || "").slice(0, 300) };
  if (b.id) { const cur = await C(db, "finance_accounts").findOne({ id: b.id }); if (!cur) throw err("No existe esa cuenta", "NOT_FOUND"); await C(db, "finance_accounts").updateOne({ id: b.id }, { $set: { ...doc, updated_by: by, updatedAt: new Date() } }); return { ...cur, ...doc }; }
  const full = { id: crypto.randomUUID(), ...doc, created_by: by, createdAt: new Date() }; await C(db, "finance_accounts").insertOne(full); return full;
}

// ---- Movimientos manuales ----
function clean(b, cur = {}) {
  const type = b.type !== undefined ? b.type : cur.type;
  if (!TYPES.includes(type)) throw err("Tipo de movimiento inválido");
  const o = { type };
  const date = b.date !== undefined ? String(b.date) : cur.date; if (!DATE.test(date || "")) throw err("Fecha inválida"); o.date = date;
  const amount = b.amount !== undefined ? Number(b.amount) : cur.amount; if (!(amount > 0 && amount < 1e9)) throw err("Importe inválido"); o.amount = r2(amount);
  const currency = String(b.currency !== undefined ? b.currency : cur.currency || "").toUpperCase(); if (!CUR.test(currency)) throw err("Moneda inválida"); o.currency = currency;
  const category = b.category !== undefined ? b.category : cur.category || CATEGORIES[type][0]; if (!CATEGORIES[type].includes(category)) throw err("Categoría inválida"); o.category = category;
  for (const k of ["description", "counterparty", "reference"]) { const v = String(b[k] !== undefined ? b[k] : cur[k] || "").trim(); if (v.length > (k === "description" ? 300 : 120)) throw err(`${k}: demasiado largo`); o[k] = v; }
  o.account_id = b.account_id !== undefined ? b.account_id || null : cur.account_id || null;
  o.to_account_id = type === "transfer" ? (b.to_account_id !== undefined ? b.to_account_id || null : cur.to_account_id || null) : null;
  o.payment_id = b.payment_id !== undefined ? b.payment_id || null : cur.payment_id || null;
  if (type === "transfer" && (!o.account_id || !o.to_account_id || o.account_id === o.to_account_id)) throw err("Un traspaso necesita cuenta de origen y de destino distintas");
  return o;
}
async function checkRefs(db, o) {
  for (const k of ["account_id", "to_account_id"]) if (o[k] && !(await C(db, "finance_accounts").findOne({ id: o[k] }))) throw err("Cuenta desconocida");
  if (o.payment_id) { const p = await C(db, "payments").findOne({ id: o.payment_id }); if (!p) throw err("No existe ese pago"); o.client_id = p.client_id || null; }
}
const view = ({ _id, ...e }) => e;
async function createEntry(db, b, { by = null, now = Date.now() } = {}) {
  const o = clean(b || {}); await checkRefs(db, o);
  const doc = { id: crypto.randomUUID(), ...o, status: "active", file: null, recurring_id: b.recurring_id || null, created_by: by, created_at: new Date(now), history: [{ at: new Date(now), by, action: "create" }] };
  await C(db, "finance_entries").insertOne(doc); return view(doc);
}
async function updateEntry(db, id, b, { by = null, now = Date.now() } = {}) {
  const cur = await C(db, "finance_entries").findOne({ id }); if (!cur) throw err("No existe ese movimiento", "NOT_FOUND");
  if (cur.status === "void") throw err("Un movimiento anulado no se puede cambiar");
  const o = clean(b || {}, cur); await checkRefs(db, o);
  const changes = {}; for (const [k, v] of Object.entries(o)) if (JSON.stringify(v) !== JSON.stringify(cur[k] ?? null)) changes[k] = [cur[k] ?? null, v];
  if (!Object.keys(changes).length) return view(cur);
  await C(db, "finance_entries").updateOne({ id }, { $set: { ...o, updated_by: by, updated_at: new Date(now), history: [...(cur.history || []), { at: new Date(now), by, action: "update", changes }] } });
  return view(await C(db, "finance_entries").findOne({ id }));
}
async function voidEntry(db, id, reason, { by = null, now = Date.now() } = {}) {
  const cur = await C(db, "finance_entries").findOne({ id }); if (!cur) throw err("No existe ese movimiento", "NOT_FOUND");
  const why = String(reason || "").trim(); if (why.length < 3) throw err("Escribe el motivo de la anulación");
  await require("../receipts").voidFor(db, "entry", id, why); // su comprobante pasa a «anulado» en la verificación
  await C(db, "finance_entries").updateOne({ id }, { $set: { status: "void", void_reason: why.slice(0, 300), voided_by: by, voided_at: new Date(now), history: [...(cur.history || []), { at: new Date(now), by, action: "void", reason: why.slice(0, 300) }] } });
  return view(await C(db, "finance_entries").findOne({ id }));
}
async function attachFile(db, id, buf, { by = null, now = Date.now() } = {}) {
  const cur = await C(db, "finance_entries").findOne({ id }); if (!cur) throw err("No existe ese movimiento", "NOT_FOUND");
  const f = await proof.save(db, { id: `fin:${id}`, client_id: null }, buf, { by: by || "admin" }); // misma validación que los comprobantes (imagen o PDF, 5 MB)
  await C(db, "finance_entries").updateOne({ id }, { $set: { file: f, history: [...(cur.history || []), { at: new Date(now), by, action: "file", mime: f.mime }] } });
  return f;
}
const getFile = (db, id) => proof.latest(db, `fin:${id}`);

// ---- Gastos fijos (se registran solos cada mes/año/semana) ----
function nextDate(d, every) {
  const [y, m, dd] = d.split("-").map(Number);
  if (every === "weekly") return new Date(Date.UTC(y, m - 1, dd + 7)).toISOString().slice(0, 10);
  if (every === "yearly") return new Date(Date.UTC(y + 1, m - 1, Math.min(dd, 28))).toISOString().slice(0, 10);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(dd, last))).toISOString().slice(0, 10);
}
async function recurring(db) { return (await C(db, "finance_recurring").find({}).toArray()).map(view).sort((a, b) => String(a.next_date).localeCompare(String(b.next_date))); }
async function saveRecurring(db, b = {}, { by = null } = {}) {
  const base = clean({ ...b, type: "expense", date: b.next_date }); await checkRefs(db, base);
  const every = ["weekly", "monthly", "yearly"].includes(b.every) ? b.every : "monthly";
  const name = String(b.name || base.description || "").trim(); if (!name) throw err("Nombre obligatorio");
  const doc = { name: name.slice(0, 80), amount: base.amount, currency: base.currency, category: base.category, account_id: base.account_id, counterparty: base.counterparty, description: base.description, every, next_date: base.date, active: b.active !== false };
  if (b.id) { if (!(await C(db, "finance_recurring").findOne({ id: b.id }))) throw err("No existe", "NOT_FOUND"); await C(db, "finance_recurring").updateOne({ id: b.id }, { $set: { ...doc, updated_by: by, updatedAt: new Date() } }); return { id: b.id, ...doc }; }
  const full = { id: crypto.randomUUID(), ...doc, created_by: by, createdAt: new Date() }; await C(db, "finance_recurring").insertOne(full); return view(full);
}
async function deleteRecurring(db, id) { if (!(await C(db, "finance_recurring").findOne({ id }))) throw err("No existe", "NOT_FOUND"); await C(db, "finance_recurring").deleteOne({ id }); }
async function runRecurring(db, { now = Date.now() } = {}) {
  const today = dayOf(now); let n = 0;
  for (const r of await C(db, "finance_recurring").find({ active: true }).toArray()) {
    let d = r.next_date, guard = 0;
    while (d && d <= today && guard++ < 60) {
      if (!(await C(db, "finance_entries").findOne({ recurring_id: r.id, date: d }))) {
        await createEntry(db, { type: "expense", date: d, amount: r.amount, currency: r.currency, category: r.category, account_id: r.account_id, counterparty: r.counterparty, description: r.description || r.name, recurring_id: r.id }, { by: "automático", now });
        n++;
      }
      d = nextDate(d, r.every);
    }
    if (d !== r.next_date) await C(db, "finance_recurring").updateOne({ id: r.id }, { $set: { next_date: d } });
  }
  return n;
}

// ---- Libro de movimientos (ventas + manuales), en el periodo ----
async function ledger(db, { from, to, lang = "es" } = {}) {
  const s = await settings(db), conv = converter(s);
  const accs = new Map((await C(db, "finance_accounts").find({}).toArray()).map((a) => [a.id, a]));
  const clients = new Map((await C(db, "clients").find({}).toArray()).map((c) => [c.id, c]));
  const users = new Map((await C(db, "users").find({}).toArray()).map((u) => [u.id, u.email]));
  const inRange = (d) => (!from || d >= from) && (!to || d <= to);
  const rows = [];
  for (const p of await C(db, "payments").find({ state: "paid" }).toArray()) {
    const d = dayOf(p.paid_at || p.updatedAt || p.createdAt); if (!inRange(d)) continue;
    const fee = s.fees[p.method_id] ? r2((p.amount * s.fees[p.method_id].pct) / 100 + s.fees[p.method_id].fixed) : 0;
    const acc = accs.get(s.method_accounts[p.method_id]);
    const c = clients.get(p.client_id);
    rows.push({ id: p.id, kind: "sale", type: "income", category: "sales", date: d, at: p.paid_at, amount: r2(p.amount), currency: p.currency, base: conv(p.amount, p.currency, d), fee, fee_base: fee ? conv(fee, p.currency, d) : 0,
      description: `${p.plan_snapshot ? pick(p.plan_snapshot.names, lang) : p.plan_id} · ${p.method_snapshot ? pick(p.method_snapshot.names, lang) : p.method_id}`, counterparty: c ? c.name : "", client_id: p.client_id || null,
      account_id: acc ? acc.id : null, account: acc ? acc.name : "", method_id: p.method_id, country: p.country || "", plan_id: p.plan_id, source: p.source || "", reference: p.reference || "",
      by: users.get(p.confirmed_by) || p.confirmed_by || "", status: "active", has_file: !!p.evidence_file, renew_mode: p.renew_mode || "new" });
  }
  for (const e of await C(db, "finance_entries").find({}).toArray()) {
    if (!inRange(e.date)) continue;
    const a = accs.get(e.account_id), b = accs.get(e.to_account_id), c = e.client_id ? clients.get(e.client_id) : null;
    rows.push({ id: e.id, kind: "entry", type: e.type, category: e.category, date: e.date, at: e.created_at, amount: e.amount, currency: e.currency, base: conv(e.amount, e.currency, e.date), fee: 0, fee_base: 0,
      description: e.description, counterparty: e.counterparty || (c ? c.name : ""), client_id: e.client_id || null, account_id: e.account_id, account: a ? a.name : "", to_account_id: e.to_account_id, to_account: b ? b.name : "",
      payment_id: e.payment_id, reference: e.reference, by: users.get(e.created_by) || e.created_by || "", status: e.status, void_reason: e.void_reason || "", has_file: !!e.file, recurring_id: e.recurring_id || null });
  }
  rows.sort((a, b) => (b.date + String(b.at || "")).localeCompare(a.date + String(a.at || "")));
  return { rows, base: s.base };
}

// ---- Resumen del periodo ----
async function summary(db, cfg, { from, to, lang = "es", now = Date.now() } = {}) {
  const s = await settings(db), conv = converter(s);
  const { rows } = await ledger(db, { from, to, lang });
  const act = rows.filter((r) => r.status !== "void");
  const missing = new Set();
  const sumBase = (list, f = (r) => r.base) => r2(list.reduce((a, r) => { const v = f(r); if (v == null) { missing.add(r.currency); return a; } return a + v; }, 0));
  const sales = act.filter((r) => r.kind === "sale"), otherInc = act.filter((r) => r.kind === "entry" && r.type === "income");
  const exp = act.filter((r) => r.type === "expense"), refunds = act.filter((r) => r.type === "refund");
  const k = { sales: sumBase(sales), other_income: sumBase(otherInc), expenses: sumBase(exp), refunds: sumBase(refunds), fees: sumBase(sales, (r) => (r.fee ? r.fee_base : 0)) };
  k.income = r2(k.sales + k.other_income);
  k.net = r2(k.income - k.expenses - k.refunds - k.fees);
  k.margin = k.income ? r2((k.net / k.income) * 100) : 0;
  k.sales_count = sales.length; k.avg_ticket = sales.length ? r2(k.sales / sales.length) : 0;
  k.new_sales = sales.filter((r) => r.renew_mode === "new").length; k.renewals = sales.length - k.new_sales;
  // Por moneda (sin convertir): lo que realmente entró y salió en cada moneda.
  const byCur = {}; for (const r of act) { if (r.type === "transfer") continue; const c = (byCur[r.currency] ||= { income: 0, expense: 0, refund: 0, fees: 0 });
    if (r.type === "income") c.income = r2(c.income + r.amount); else if (r.type === "expense") c.expense = r2(c.expense + r.amount); else if (r.type === "refund") c.refund = r2(c.refund + r.amount); c.fees = r2(c.fees + (r.fee || 0)); }
  const group = (list, key, label) => { const m = new Map(); for (const r of list) { const g = r[key] || "—"; const x = m.get(g) || { key: g, label: label ? label(g, r) : g, count: 0, base: 0 }; x.count++; x.base = r2(x.base + (r.base || 0)); m.set(g, x); } return [...m.values()].sort((a, b) => b.base - a.base); };
  const methods = new Map((await C(db, "payment_methods").find({}).toArray()).map((m) => [m.id, pick(m.names, lang)]));
  const plans = new Map((await C(db, "plans").find({}).toArray()).map((p) => [p.id, p]));
  // Serie mensual (12 meses hasta el fin del periodo).
  const end = to || dayOf(now); const months = [];
  for (let i = 11; i >= 0; i--) { const d = new Date(Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 1 - i, 1)); months.push(d.toISOString().slice(0, 7)); }
  const all = (await ledger(db, { from: `${months[0]}-01`, to: end, lang })).rows.filter((r) => r.status !== "void");
  const series = months.map((m) => { const l = all.filter((r) => r.date.startsWith(m)); const inc = sumBase(l.filter((r) => r.type === "income")), out = sumBase(l.filter((r) => r.type === "expense" || r.type === "refund")) + sumBase(l.filter((r) => r.kind === "sale"), (r) => (r.fee ? r.fee_base : 0));
    return { month: m, income: inc, expense: r2(out), net: r2(inc - out) }; });
  // Saldos de cada cuenta (inicial + ventas que entran a ella + ingresos − egresos − reembolsos ± traspasos), en su moneda.
  const accs = await accounts(db);
  const everything = (await ledger(db, { lang })).rows.filter((r) => r.status !== "void");
  const unconverted = new Set();
  const balances = accs.map((a) => {
    let bal = a.initial || 0;
    for (const r of everything) {
      if (r.date < (a.initial_date || "0000")) continue;
      // Si el movimiento está en otra moneda que la cuenta, se convierte con el tipo de cambio de su fecha.
      const fx = (v) => (r.currency === a.currency ? v : conv(v, r.currency, r.date, a.currency));
      const amt = fx(r.amount); if (amt == null) { unconverted.add(a.id); continue; }
      if (r.type === "transfer") { if (r.account_id === a.id) bal -= amt; if (r.to_account_id === a.id) bal += amt; continue; }
      if (r.account_id !== a.id) continue;
      if (r.type === "income") bal += amt - (fx(r.fee || 0) || 0); else bal -= amt;
    }
    return { id: a.id, name: a.name, currency: a.currency, kind: a.kind, balance: r2(bal), base: conv(bal, a.currency, dayOf(now)), active: a.active, incomplete: unconverted.has(a.id) };
  });
  // MRR estimado: suscripciones activas × precio base de su plan llevado a 30 días.
  let mrr = 0, payingActive = 0;
  for (const sub of await C(db, "subscriptions").find({}).toArray()) {
    if (sub.status === "revoked" || !["active", "grace"].includes(phase(cfg, sub, now))) continue;
    payingActive++;
    const p = plans.get(sub.plan_id); if (!p || !p.price || !p.duration_days) continue;
    const v = conv((p.price.amount * 30) / p.duration_days, p.price.currency, dayOf(now)); if (v != null) mrr += v; else missing.add(p.price.currency);
  }
  const verifying = await C(db, "payments").find({ state: "verifying" }).toArray();
  return { base: s.base, from: from || null, to: to || null, kpis: { ...k, mrr: r2(mrr), active_subscriptions: payingActive, pending_count: verifying.length, pending_base: sumBase(verifying.map((p) => ({ base: conv(p.amount, p.currency, dayOf(p.updatedAt || now)), currency: p.currency }))) },
    by_currency: byCur, series, balances,
    breakdown: { by_method: group(sales, "method_id", (g) => methods.get(g) || g), by_country: group(sales, "country"), by_plan: group(sales, "plan_id", (g) => (plans.get(g) ? pick(plans.get(g).names, lang) : g)), by_source: group(sales, "source"),
      expenses_by_category: group(exp, "category"), income_by_category: group(otherInc, "category") },
    missing_rates: [...missing].filter(Boolean).sort() };
}

function startFinanceRunner(db, { fetchImpl = fetch } = {}) {
  let lastRates = "";
  const tick = async () => {
    try { await runRecurring(db); } catch (e) { console.error("[finanzas] gastos fijos:", e.message); }
    try { const s = await settings(db); const d = dayOf(Date.now()); if (s.auto_rates && lastRates !== d) { lastRates = d; await refreshRates(db, { fetchImpl }); } } catch (e) { console.error("[finanzas] tipos de cambio:", e.message); }
  };
  const t = setInterval(tick, 3600e3); t.unref && t.unref(); setTimeout(tick, 90e3).unref?.();
  return () => clearInterval(t);
}

module.exports = { settings, saveSettings, addRate, deleteRate, refreshRates, usedCurrencies, converter, accounts, saveAccount, createEntry, updateEntry, voidEntry, attachFile, getFile,
  recurring, saveRecurring, deleteRecurring, runRecurring, nextDate, ledger, summary, startFinanceRunner, TYPES, CATEGORIES, dayOf };
