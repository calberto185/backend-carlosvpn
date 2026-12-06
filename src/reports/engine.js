// Motor de reportes: elige la fuente, aplica filtros (todas o alguna condición), búsqueda de texto, orden,
// límite de filas, agrupación con totales, y arma el Excel (hoja de datos + hoja de resumen con los filtros usados).
const crypto = require("crypto");
const { SOURCES } = require("./sources");
const { roleCan } = require("../auth/roles");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const MAX_ROWS = 50000, PREVIEW = 200;
const OPS = {
  string: ["contains", "ncontains", "eq", "neq", "starts", "in", "empty", "nempty"],
  number: ["eq", "neq", "gt", "gte", "lt", "lte", "between", "empty", "nempty"],
  date: ["today", "last_days", "next_days", "this_month", "last_month", "this_year", "on", "before", "after", "between", "empty", "nempty"],
  boolean: ["true", "false"],
  enum: ["in", "nin", "empty", "nempty"],
  array: ["has", "nhas", "empty", "nempty"],
};
const LIMA = 5 * 3600e3;
const dayOf = (v) => new Date(new Date(v).getTime() - LIMA).toISOString().slice(0, 10);
const startOfDay = (s) => Date.parse(`${s}T00:00:00Z`) + LIMA;
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const isEmpty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);

const sourceOf = (key) => { const s = SOURCES.find((x) => x.key === key); if (!s) throw err("Fuente desconocida", "NOT_FOUND"); return s; };
async function allowed(db, role) {
  const out = [];
  for (const s of SOURCES) if (await roleCan(db, role, s.perm, "view")) out.push(s);
  return out;
}
const labelOf = (lbl, lang) => (lbl && (lbl[lang] || lbl.en || lbl.es)) || "";
function describe(s, lang) {
  return { key: s.key, icon: s.icon, label: labelOf(s.label, lang), sort: s.sort,
    columns: s.columns.map((c) => ({ key: c.key, type: c.type, label: labelOf(c.label, lang), default: !!c.default, values: c.values || null, ops: OPS[c.type] })),
    presets: (s.presets || []).map((p) => ({ id: p.id, label: labelOf(p.label, lang), filters: p.filters })) };
}

function test(v, f, type, now) {
  const val = f.value, val2 = f.value2;
  switch (f.op) {
    case "empty": return isEmpty(v);
    case "nempty": return !isEmpty(v);
    case "true": return v === true;
    case "false": return v !== true;
  }
  if (type === "array") { const has = (Array.isArray(v) ? v : []).map(fold); const want = (Array.isArray(val) ? val : [val]).map(fold).filter(Boolean);
    return f.op === "has" ? want.some((w) => has.includes(w)) : !want.some((w) => has.includes(w)); }
  if (type === "enum") { const list = (Array.isArray(val) ? val : String(val ?? "").split(",")).map((x) => String(x).trim()); const hit = list.includes(String(v ?? ""));
    return f.op === "nin" ? !hit : hit; }
  if (type === "number") {
    if (isEmpty(v)) return false; const n = Number(v), a = Number(val), b = Number(val2);
    return { eq: n === a, neq: n !== a, gt: n > a, gte: n >= a, lt: n < a, lte: n <= a, between: n >= Math.min(a, b) && n <= Math.max(a, b) }[f.op] ?? true;
  }
  if (type === "date") {
    if (isEmpty(v)) return false;
    const t = new Date(v).getTime(), d = dayOf(t), today = dayOf(now);
    const ym = today.slice(0, 7), lastM = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
    switch (f.op) {
      case "today": return d === today;
      case "last_days": return t <= now && t >= now - Number(val || 0) * 86400e3;
      case "next_days": return t >= now && t <= now + Number(val || 0) * 86400e3;
      case "this_month": return d.slice(0, 7) === ym;
      case "last_month": return d.slice(0, 7) === lastM;
      case "this_year": return d.slice(0, 4) === today.slice(0, 4);
      case "on": return d === String(val);
      case "before": return t < startOfDay(String(val));
      case "after": return t >= startOfDay(String(val)) + 86400e3;
      case "between": { const a = startOfDay(String(val)), b = startOfDay(String(val2)) + 86400e3; return t >= Math.min(a, b) && t < Math.max(a, b); }
    }
    return true;
  }
  const s = fold(v), q = fold(Array.isArray(val) ? val.join(",") : val);
  switch (f.op) {
    case "contains": return s.includes(q);
    case "ncontains": return !s.includes(q);
    case "eq": return s === q;
    case "neq": return s !== q;
    case "starts": return s.startsWith(q);
    case "in": return (Array.isArray(val) ? val : String(val ?? "").split(",")).map((x) => fold(x).trim()).includes(s);
  }
  return true;
}

function validate(src, b) {
  const cols = new Map(src.columns.map((c) => [c.key, c]));
  const columns = (Array.isArray(b.columns) && b.columns.length ? b.columns : src.columns.filter((c) => c.default).map((c) => c.key)).filter((k) => cols.has(k));
  if (!columns.length) throw err("Elige al menos una columna");
  const filters = (Array.isArray(b.filters) ? b.filters : []).slice(0, 30).map((f) => {
    const c = cols.get(f && f.col); if (!c) throw err("Filtro sobre una columna desconocida");
    if (!OPS[c.type].includes(f.op)) throw err(`Operación no válida para «${labelOf(c.label, "es")}»`);
    return { col: c.key, op: f.op, value: f.value ?? null, value2: f.value2 ?? null };
  });
  const sort = b.sort && cols.has(b.sort.col) ? { col: b.sort.col, dir: b.sort.dir === "asc" ? "asc" : "desc" } : src.sort || null;
  const sort2 = b.sort2 && cols.has(b.sort2.col) ? { col: b.sort2.col, dir: b.sort2.dir === "asc" ? "asc" : "desc" } : null;
  const limit = b.limit === "all" || b.limit === 0 || b.limit == null ? MAX_ROWS : Math.min(MAX_ROWS, Math.max(1, Number(b.limit) || 100));
  const group = b.group && cols.has(b.group) ? b.group : null;
  return { columns, filters, match: b.match === "any" ? "any" : "all", search: String(b.search || "").trim().slice(0, 100), sort, sort2, limit, group };
}
function cmp(a, b) {
  if (isEmpty(a) && isEmpty(b)) return 0; if (isEmpty(a)) return 1; if (isEmpty(b)) return -1;
  if (a instanceof Date || b instanceof Date) return new Date(a) - new Date(b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean") return a === b ? 0 : a ? -1 : 1;
  return String(Array.isArray(a) ? a.join(",") : a).localeCompare(String(Array.isArray(b) ? b.join(",") : b), "es", { numeric: true, sensitivity: "base" });
}

async function run(db, cfg, b = {}, { now = Date.now(), lang = "es", user = null } = {}) {
  const src = sourceOf(b.source);
  const q = validate(src, b);
  const types = new Map(src.columns.map((c) => [c.key, c.type]));
  let rows = await src.load(db, cfg, { now, user });
  const scanned = rows.length;
  if (q.filters.length) rows = rows.filter((r) => (q.match === "all" ? q.filters.every((f) => test(r[f.col], f, types.get(f.col), now)) : q.filters.some((f) => test(r[f.col], f, types.get(f.col), now))));
  if (q.search) { const s = fold(q.search); rows = rows.filter((r) => q.columns.some((k) => fold(Array.isArray(r[k]) ? r[k].join(" ") : r[k] instanceof Date ? dayOf(r[k]) : r[k]).includes(s))); }
  if (q.sort) rows.sort((a, b2) => { const x = cmp(a[q.sort.col], b2[q.sort.col]) * (q.sort.dir === "asc" ? 1 : -1); if (x || !q.sort2) return x; return cmp(a[q.sort2.col], b2[q.sort2.col]) * (q.sort2.dir === "asc" ? 1 : -1); });
  const matched = rows.length;
  rows = rows.slice(0, q.limit);
  // Totales de las columnas numéricas y agrupación (cuántos y sumas por cada valor de la columna elegida).
  const numeric = q.columns.filter((k) => types.get(k) === "number");
  const totals = Object.fromEntries(numeric.map((k) => { const v = rows.map((r) => Number(r[k])).filter((n) => Number.isFinite(n)); const sum = v.reduce((a, n) => a + n, 0);
    return [k, { sum: Math.round(sum * 100) / 100, avg: v.length ? Math.round((sum / v.length) * 100) / 100 : 0, min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null }]; }));
  let groups = null;
  if (q.group) {
    const m = new Map();
    for (const r of rows) {
      const raw = r[q.group]; const keys = Array.isArray(raw) ? (raw.length ? raw : [""]) : [types.get(q.group) === "date" && raw ? dayOf(raw).slice(0, 7) : raw ?? ""];
      for (const k of keys) { const g = m.get(String(k)) || { value: String(k), count: 0, sums: Object.fromEntries(numeric.map((n) => [n, 0])) }; g.count++; for (const n of numeric) g.sums[n] += Number(r[n]) || 0; m.set(String(k), g); }
    }
    groups = [...m.values()].sort((a, b2) => b2.count - a.count).map((g) => ({ ...g, sums: Object.fromEntries(Object.entries(g.sums).map(([k, v]) => [k, Math.round(v * 100) / 100])) }));
  }
  return { source: describe(src, lang), query: q, scanned, matched, rows, totals, groups };
}

// Valores distintos de una columna (para sugerir en los filtros), con cuántas veces aparece cada uno.
async function values(db, cfg, source, column, { now = Date.now(), user = null } = {}) {
  const src = sourceOf(source); const c = src.columns.find((x) => x.key === column); if (!c) throw err("Columna desconocida");
  const m = new Map();
  for (const r of await src.load(db, cfg, { now, user })) { const vs = Array.isArray(r[column]) ? r[column] : [r[column]]; for (const v of vs) { if (isEmpty(v) || v instanceof Date) continue; const k = String(v); m.set(k, (m.get(k) || 0) + 1); } }
  const known = c.values || [];
  for (const k of known) if (!m.has(k)) m.set(k, 0);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 100).map(([value, count]) => ({ value, count }));
}

// ---- Excel ----
const OPNAME = { contains: "contiene", ncontains: "no contiene", eq: "=", neq: "≠", starts: "empieza por", in: "es uno de", nin: "no es", empty: "vacío", nempty: "con valor", gt: ">", gte: "≥", lt: "<", lte: "≤", between: "entre",
  today: "hoy", last_days: "últimos N días", next_days: "próximos N días", this_month: "este mes", last_month: "mes pasado", this_year: "este año", on: "el día", before: "antes de", after: "después de", true: "sí", false: "no", has: "incluye", nhas: "no incluye" };
async function xlsx(result, { by = "", lang = "es", brand = "Carlos VPN", title = "" } = {}) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook(); wb.creator = brand; wb.created = new Date();
  const cols = result.query.columns.map((k) => result.source.columns.find((c) => c.key === k));
  const ws = wb.addWorksheet((title || result.source.label).slice(0, 31).replace(/[\\/?*[\]:]/g, " "), { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ header: c.label, key: c.key, width: Math.min(60, Math.max(10, c.label.length + 2, c.type === "date" ? 18 : c.type === "string" ? 24 : 12)) }));
  for (const r of result.rows) ws.addRow(Object.fromEntries(cols.map((c) => { const v = r[c.key];
    return [c.key, Array.isArray(v) ? v.join(", ") : c.type === "boolean" ? (v ? "Sí" : "No") : v instanceof Date ? v : v ?? ""]; })));
  const head = ws.getRow(1); head.font = { bold: true, color: { argb: "FFFFFFFF" } }; head.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2563EB" } }; head.alignment = { vertical: "middle" };
  cols.forEach((c, i) => { const colx = ws.getColumn(i + 1); if (c.type === "date") colx.numFmt = "yyyy-mm-dd hh:mm"; if (c.type === "number") colx.numFmt = "#,##0.##"; });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  // Fila de totales para columnas numéricas.
  if (Object.keys(result.totals).length && result.rows.length) {
    const tr = ws.addRow(Object.fromEntries(cols.map((c, i) => [c.key, i === 0 && c.type !== "number" ? "TOTAL" : c.type === "number" && result.totals[c.key] ? result.totals[c.key].sum : ""])));
    tr.font = { bold: true }; tr.border = { top: { style: "thin" } };
  }
  // Hoja de resumen: qué se pidió, quién, cuándo y los grupos.
  const sum = wb.addWorksheet("Resumen");
  sum.columns = [{ width: 32 }, { width: 50 }, { width: 18 }, { width: 18 }];
  const add = (a, b) => sum.addRow([a, b]);
  sum.addRow([`${brand} · ${title || result.source.label}`]).font = { bold: true, size: 14 };
  add("Generado", new Date()); add("Por", by); add("Fuente", result.source.label);
  add("Registros que cumplen", result.matched); add("Registros en el archivo", result.rows.length); add("Registros revisados", result.scanned);
  const colName = (k) => (result.source.columns.find((c) => c.key === k) || {}).label || k;
  add("Condiciones", result.query.filters.length ? `${result.query.match === "all" ? "Todas" : "Alguna"} de:` : "Ninguna");
  for (const f of result.query.filters) add("", `${colName(f.col)} ${OPNAME[f.op] || f.op} ${Array.isArray(f.value) ? f.value.join(", ") : f.value ?? ""}${f.value2 != null && f.value2 !== "" ? ` y ${f.value2}` : ""}`);
  if (result.query.search) add("Búsqueda", result.query.search);
  if (result.query.sort) add("Orden", `${colName(result.query.sort.col)} (${result.query.sort.dir === "asc" ? "ascendente" : "descendente"})`);
  for (const [k, t] of Object.entries(result.totals)) add(`Total · ${colName(k)}`, `suma ${t.sum} · promedio ${t.avg} · mín ${t.min ?? "—"} · máx ${t.max ?? "—"}`);
  if (result.groups) {
    sum.addRow([]);
    const nums = Object.keys(result.totals);
    const h = sum.addRow([`Agrupado por ${colName(result.query.group)}`, "Cantidad", ...nums.map((k) => `Suma · ${colName(k)}`)]); h.font = { bold: true };
    for (const g of result.groups) sum.addRow([g.value || "(vacío)", g.count, ...nums.map((k) => g.sums[k])]);
  }
  sum.getColumn(2).numFmt = "@";
  return wb.xlsx.writeBuffer();
}
function csv(result) {
  const cols = result.query.columns.map((k) => result.source.columns.find((c) => c.key === k));
  const esc = (v) => { const s = v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.join(", ") : v === true ? "Sí" : v === false ? "No" : String(v ?? ""); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return "﻿" + [cols.map((c) => esc(c.label)).join(","), ...result.rows.map((r) => cols.map((c) => esc(r[c.key])).join(","))].join("\r\n");
}

// ---- Reportes guardados ----
const saved = (db) => db.collection("reports_saved");
async function listSaved(db, user) { return (await saved(db).find({}).toArray()).filter((r) => r.shared || r.owner === user.id).sort((a, b) => String(a.name).localeCompare(String(b.name))).map(({ _id, ...r }) => r); }
async function saveReport(db, user, b) {
  const name = String(b.name || "").trim(); if (!name || name.length > 80) throw err("Nombre obligatorio (máx. 80)");
  const src = sourceOf(b.source); const q = validate(src, b);
  const doc = { name, source: src.key, columns: q.columns, filters: q.filters, match: q.match, search: q.search, sort: q.sort, sort2: q.sort2, limit: b.limit === "all" ? "all" : q.limit, group: q.group, shared: b.shared === true, updatedAt: new Date() };
  if (b.id) {
    const cur = await saved(db).findOne({ id: String(b.id) }); if (!cur) throw err("No existe ese reporte", "NOT_FOUND");
    if (cur.owner !== user.id && user.role !== "admin") throw err("Solo quien lo creó puede cambiarlo");
    await saved(db).updateOne({ id: cur.id }, { $set: doc }); return { ...cur, ...doc };
  }
  const full = { id: crypto.randomUUID(), owner: user.id, owner_email: user.email || "", createdAt: new Date(), ...doc };
  await saved(db).insertOne(full); return full;
}
async function deleteSaved(db, user, id) {
  const cur = await saved(db).findOne({ id }); if (!cur) throw err("No existe ese reporte", "NOT_FOUND");
  if (cur.owner !== user.id && user.role !== "admin") throw err("Solo quien lo creó puede borrarlo");
  await saved(db).deleteOne({ id });
}

module.exports = { run, values, xlsx, csv, allowed, describe, sourceOf, listSaved, saveReport, deleteSaved, OPS, PREVIEW, MAX_ROWS };
