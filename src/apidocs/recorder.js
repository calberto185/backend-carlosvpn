// Registro de uso de la API (como las estadísticas de Remnawave o el historial de Postman), sin guardar datos:
// por ruta cuenta llamadas, errores, tiempo de respuesta, quién llama (sesión, token, bot, cliente, público) y aprende
// la FORMA de lo que se envía y se recibe (nombres de campos y tipos, nunca valores). Se guarda en Mongo cada minuto.
const { infer, merge } = require("./schema");

const FLUSH_MS = 60e3;
const SAMPLE_FIRST = 25, SAMPLE_RATE = 0.05; // las primeras 25 respuestas de cada ruta y luego 1 de cada 20
const day = (t) => new Date(t - 5 * 3600e3).toISOString().slice(0, 10); // día de Lima
const empty = () => ({ count: 0, e4: 0, e5: 0, ms: 0, max: 0, last: 0, days: {}, by: {}, statuses: {}, req: null, query: null, res: null, samples: 0 });

function createRecorder({ db, now = () => Date.now() } = {}) {
  const pending = new Map(); // cambios desde la última vez que se guardó
  const seen = new Map(); // muestras de forma por ruta (en memoria)
  let timer = null;

  function middleware(req, res, next) {
    const t0 = process.hrtime.bigint();
    const orig = res.json.bind(res);
    res.json = (body) => { res.locals.__apiBody = body; return orig(body); };
    res.on("finish", () => {
      try {
        if (!req.route || typeof req.route.path !== "string") return; // ruta inexistente
        const key = `${req.method} ${req.route.path}`;
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        const p = pending.get(key) || empty();
        const t = now(), st = res.statusCode;
        p.count++; p.ms += ms; p.max = Math.max(p.max, ms); p.last = t;
        if (st >= 500) p.e5++; else if (st >= 400) p.e4++;
        p.days[day(t)] = (p.days[day(t)] || 0) + 1;
        p.statuses[st] = (p.statuses[st] || 0) + 1;
        const who = req.user && req.user.apiToken ? "token" : req.user ? "session" : req.get("x-service-key") ? "service" : req.client ? "client" : "public";
        p.by[who] = (p.by[who] || 0) + 1;
        // Forma de lo enviado y lo recibido (solo en respuestas correctas y por muestreo).
        const n = seen.get(key) || 0;
        if (st < 400 && (n < SAMPLE_FIRST || Math.random() < SAMPLE_RATE)) {
          seen.set(key, n + 1); p.samples++;
          if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && Object.keys(req.body).length) p.req = merge(p.req, infer(req.body));
          if (req.query && Object.keys(req.query).length) p.query = merge(p.query, infer(req.query));
          if (res.locals.__apiBody !== undefined) p.res = merge(p.res, infer(res.locals.__apiBody));
        }
        pending.set(key, p);
      } catch { /* el registro nunca rompe una petición */ }
    });
    next();
  }

  async function flush() {
    if (!db || !pending.size) return 0;
    const batch = [...pending.entries()]; pending.clear();
    const col = db.collection("api_stats");
    for (const [key, p] of batch) {
      const cur = (await col.findOne({ id: key })) || { id: key, ...empty(), first: p.last };
      const days = { ...(cur.days || {}) }; for (const [d, n] of Object.entries(p.days)) days[d] = (days[d] || 0) + n;
      const keep = Object.keys(days).sort().slice(-31); // último mes
      const add = (a, b) => { const o = { ...(a || {}) }; for (const [k, v] of Object.entries(b)) o[k] = (o[k] || 0) + v; return o; };
      const doc = { count: cur.count + p.count, e4: cur.e4 + p.e4, e5: cur.e5 + p.e5, ms: cur.ms + p.ms, max: Math.max(cur.max || 0, p.max), last: Math.max(cur.last || 0, p.last),
        days: Object.fromEntries(keep.map((d) => [d, days[d]])), by: add(cur.by, p.by), statuses: add(cur.statuses, p.statuses),
        req: merge(cur.req, p.req), query: merge(cur.query, p.query), res: merge(cur.res, p.res), samples: (cur.samples || 0) + p.samples };
      if (await col.findOne({ id: key })) await col.updateOne({ id: key }, { $set: doc });
      else await col.insertOne({ id: key, first: p.last, ...doc });
    }
    return batch.length;
  }
  function start() { if (!timer) { timer = setInterval(() => flush().catch((e) => console.error("[api stats]", e.message)), FLUSH_MS); timer.unref && timer.unref(); } }
  function stop() { clearInterval(timer); timer = null; }
  // Lo guardado + lo que aún no se guardó (para ver en vivo).
  async function all() {
    const rows = db ? await db.collection("api_stats").find({}).toArray() : [];
    const map = new Map(rows.map((r) => [r.id, r]));
    for (const [k, p] of pending) {
      const c = map.get(k) || { id: k, ...empty() };
      const days = { ...(c.days || {}) }; for (const [d, n] of Object.entries(p.days)) days[d] = (days[d] || 0) + n;
      map.set(k, { ...c, count: c.count + p.count, e4: c.e4 + p.e4, e5: c.e5 + p.e5, ms: c.ms + p.ms, max: Math.max(c.max || 0, p.max), last: Math.max(c.last || 0, p.last), days,
        req: merge(c.req, p.req), query: merge(c.query, p.query), res: merge(c.res, p.res) });
    }
    return map;
  }
  async function reset() { pending.clear(); seen.clear(); if (db) for (const r of await db.collection("api_stats").find({}).toArray()) await db.collection("api_stats").deleteOne({ id: r.id }); }
  return { middleware, flush, start, stop, all, reset };
}

module.exports = { createRecorder };
