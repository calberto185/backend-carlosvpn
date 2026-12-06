// Panel → API: catálogo de rutas con su uso y las formas aprendidas, OpenAPI para Postman/Swagger y tokens de API.
// Permiso "apidocs". Los tokens no pueden crear ni borrar tokens (solo una persona con sesión en el panel).
const express = require("express");
const catalog = require("../apidocs/catalog");
const tokens = require("../apidocs/tokens");
const { build } = require("../apidocs/openapi");
const { example } = require("../apidocs/schema");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};
const humanOnly = (req, res, next) => (req.user && req.user.apiToken ? res.status(403).json({ error: "forbidden", message: "Un token de API no puede gestionar tokens" }) : next());

function apidocsRouter({ db, cfg, recorder }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);

  r.get("/api/apidocs", requirePerm("apidocs", "view"), wrap(async (req, res) => {
    const stats = await recorder.all();
    const list = catalog.routes(req.app).map((x) => {
      const s = stats.get(x.key) || {};
      return { ...x, tag_label: catalog.TAGS[x.tag] || x.tag, auth_label: catalog.AUTH[x.auth],
        stats: { count: s.count || 0, e4: s.e4 || 0, e5: s.e5 || 0, avg_ms: s.count ? Math.round((s.ms / s.count) * 10) / 10 : 0, max_ms: Math.round(s.max || 0), last: s.last ? new Date(s.last) : null, days: s.days || {}, by: s.by || {}, statuses: s.statuses || {} },
        schema: { query: s.query || null, req: s.req || null, res: s.res || null }, example: s.req ? example(s.req) : null };
    });
    const days = {}; for (const x of list) for (const [d, n] of Object.entries(x.stats.days)) days[d] = (days[d] || 0) + n;
    res.json({ routes: list, totals: { routes: list.length, calls: list.reduce((a, x) => a + x.stats.count, 0), errors: list.reduce((a, x) => a + x.stats.e5, 0), days },
      base_url: cfg.panelUrl || "", token_prefix: tokens.PREFIX });
  }));
  r.get("/api/apidocs/openapi.json", requirePerm("apidocs", "view"), wrap(async (req, res) => {
    const doc = build({ routes: catalog.routes(req.app), stats: await recorder.all(), cfg });
    res.set("Content-Disposition", 'attachment; filename="carlosvpn-openapi.json"').json(doc);
  }));
  r.post("/api/apidocs/stats/reset", requirePerm("apidocs", "delete"), humanOnly, wrap(async (req, res) => {
    await recorder.reset(); await audit(db, req, "apidocs_reset", "api"); res.json({ ok: true });
  }));

  r.get("/api/apidocs/tokens", requirePerm("apidocs", "view"), wrap(async (_req, res) => {
    res.json({ tokens: await tokens.list(db), roles: (await db.collection("roles").find({}).toArray()).map((x) => ({ name: x.name, label: x.label })) });
  }));
  r.post("/api/apidocs/tokens", requirePerm("apidocs", "create"), humanOnly, wrap(async (req, res) => {
    let t; try { t = await tokens.create(db, req.body || {}, { by: req.user.email || req.user.id }); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "api_token_create", t.id, { name: t.name, role: t.role }); // sin el token
    res.status(201).json(t);
  }));
  r.post("/api/apidocs/tokens/:id/revoke", requirePerm("apidocs", "update"), humanOnly, wrap(async (req, res) => {
    let t; try { t = await tokens.revoke(db, req.params.id); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "api_token_revoke", t.id, { name: t.name }); res.json(t);
  }));
  r.delete("/api/apidocs/tokens/:id", requirePerm("apidocs", "delete"), humanOnly, wrap(async (req, res) => {
    try { await tokens.remove(db, req.params.id); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "api_token_delete", req.params.id); res.json({ ok: true });
  }));
  return r;
}

module.exports = { apidocsRouter };
