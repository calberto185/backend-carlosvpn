// Mongo mínimo en memoria para pruebas (igualdad simple, elemento de array, $set, sort/limit; rutas "a.b" como Mongo).
const getPath = (d, k) => (k.includes(".") ? k.split(".").reduce((o, p) => (o == null ? undefined : o[p]), d) : d[k]);
function setPath(d, k, v) {
  if (!k.includes(".")) { d[k] = v; return; }
  const parts = k.split("."); let o = d;
  for (const p of parts.slice(0, -1)) { if (o[p] == null || typeof o[p] !== "object") o[p] = {}; o = o[p]; }
  o[parts[parts.length - 1]] = v;
}
function memDb() {
  const data = {};
  const col = (n) => {
    const arr = (data[n] = data[n] || []);
    const ok = (d0, k, v) => {
      const d = k.includes(".") ? { [k]: getPath(d0, k) } : d0;
      if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && Object.keys(v).some((x) => x[0] === "$")) {
        return Object.entries(v).every(([op, x]) => (op === "$in" ? x.includes(d[k]) : op === "$ne" ? d[k] !== x : op === "$gte" ? d[k] >= x : op === "$lt" ? d[k] < x : op === "$lte" ? d[k] <= x : op === "$gt" ? d[k] > x : false));
      }
      return Array.isArray(d[k]) && !Array.isArray(v) ? d[k].includes(v) : d[k] === v; // como Mongo: un array "contiene" el valor
    };
    const match = (f) => (d) => Object.entries(f || {}).every(([k, v]) => ok(d, k, v));
    return {
      insertOne: async (d) => { arr.push({ ...d }); },
      findOne: async (f) => arr.find(match(f)) || null,
      find: (f) => {
        let rows = arr.filter(match(f)); const c = {
          sort: (s) => { const [[k, dir]] = Object.entries(s); rows = [...rows].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * dir); return c; },
          limit: (n) => { rows = rows.slice(0, n); return c; },
          toArray: async () => rows.map((r) => ({ ...r })),
        }; return c;
      },
      updateOne: async (f, u) => {
        const d = arr.find(match(f));
        if (d) { for (const [k, v] of Object.entries(u.$set || {})) setPath(d, k, v); for (const [k, v] of Object.entries(u.$push || {})) d[k] = [...(d[k] || []), v]; }
        return { matchedCount: d ? 1 : 0 };
      },
      deleteOne: async (f) => { const i = arr.findIndex(match(f)); if (i >= 0) arr.splice(i, 1); },
      deleteMany: async (f) => { for (let i = arr.length - 1; i >= 0; i--) if (match(f)(arr[i])) arr.splice(i, 1); },
    };
  };
  return { collection: col, _data: data };
}
module.exports = { memDb };
