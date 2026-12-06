// Forma de un JSON (tipos y nombres de campos, NUNCA valores) y su mezcla con las vistas antes.
// Así la documentación aprende sola qué se envía y qué se recibe en cada ruta sin guardar datos de nadie.
const MAX_NODES = 1500, MAX_PROPS = 80, MAX_DEPTH = 6, ARRAY_SAMPLE = 5;

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (v instanceof Date) return "string";
  const t = typeof v;
  if (t === "number") return Number.isInteger(v) ? "integer" : "number";
  return t === "string" || t === "boolean" || t === "object" ? t : "string";
}
// Formatos que se reconocen por la forma del texto (sin guardar el texto).
function formatOf(s) {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return "date-time";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return "date";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return "uuid";
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return "email";
  if (/^https?:\/\//.test(s)) return "uri";
  return undefined;
}

function infer(v, budget = { n: 0 }, depth = 0) {
  if (++budget.n > MAX_NODES || depth > MAX_DEPTH) return {};
  const type = typeOf(v);
  if (type === "object") {
    const properties = {};
    for (const k of Object.keys(v).slice(0, MAX_PROPS)) properties[k] = infer(v[k], budget, depth + 1);
    return { type, properties, required: Object.keys(properties) };
  }
  if (type === "array") {
    let items = null;
    for (const x of v.slice(0, ARRAY_SAMPLE)) items = merge(items, infer(x, budget, depth + 1));
    return items ? { type, items } : { type };
  }
  if (type === "string") { const f = formatOf(v); return f ? { type, format: f } : { type }; }
  return { type };
}

// Une dos formas: tipos distintos → varios tipos; campos que no siempre aparecen dejan de ser "required".
function merge(a, b) {
  if (!a) return b; if (!b) return a;
  const types = new Set([...(a.anyOf ? a.anyOf.map((x) => x.type) : [a.type]), ...(b.anyOf ? b.anyOf.map((x) => x.type) : [b.type])].filter(Boolean));
  if (a.type && a.type === b.type) {
    if (a.type === "object") {
      const properties = { ...(a.properties || {}) };
      for (const [k, s] of Object.entries(b.properties || {})) properties[k] = merge(properties[k], s);
      const keys = Object.keys(properties).slice(0, MAX_PROPS * 2);
      const req = (a.required || []).filter((k) => (b.required || []).includes(k));
      return { type: "object", properties: Object.fromEntries(keys.map((k) => [k, properties[k]])), required: req };
    }
    if (a.type === "array") return a.items || b.items ? { type: "array", items: merge(a.items, b.items) } : { type: "array" };
    if (a.type === "string") return a.format && a.format === b.format ? { type: "string", format: a.format } : { type: "string" };
    return { type: a.type };
  }
  if (types.has("null") && types.size === 2) { const other = a.type === "null" ? b : a; return { ...other, nullable: true }; }
  if (types.has("integer") && types.has("number") && types.size === 2) return { type: "number" };
  const flat = [...(a.anyOf || [a]), ...(b.anyOf || [b])];
  const seen = new Map(); for (const s of flat) seen.set(s.type, seen.has(s.type) ? merge(seen.get(s.type), s) : s);
  return { anyOf: [...seen.values()].slice(0, 6) };
}

// Ejemplo de cuerpo a partir de la forma (para «Probar»).
function example(s, depth = 0) {
  if (!s || depth > 6) return null;
  if (s.anyOf) return example(s.anyOf[0], depth);
  switch (s.type) {
    case "object": return Object.fromEntries(Object.entries(s.properties || {}).map(([k, v]) => [k, example(v, depth + 1)]));
    case "array": return s.items ? [example(s.items, depth + 1)] : [];
    case "integer": case "number": return 0;
    case "boolean": return false;
    case "null": return null;
    default: return s.format === "date-time" ? new Date(0).toISOString() : s.format === "email" ? "user@example.com" : s.format === "uuid" ? "00000000-0000-0000-0000-000000000000" : "";
  }
}

module.exports = { infer, merge, example };
