// Panel → Reportes (permiso "reports"). Cada fuente exige además poder ver su sección (p. ej. pagos → "payments").
const express = require("express");
const rep = require("../reports/engine");
const { makeGuard } = require("../auth/middleware");
const { roleCan } = require("../auth/roles");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};
const langOf = (req) => (req.user && req.user.language) || req.locale || "es";

function reportsRouter({ db, cfg }) {
  const r = express.Router();
  const requirePerm = makeGuard(db);
  const canSource = async (req, res, key) => {
    let src; try { src = rep.sourceOf(key); } catch (e) { fail(res, e); return null; }
    if (!(await roleCan(db, req.user.role, src.perm, "view"))) { res.status(403).json({ error: "forbidden", message: "Tu rol no puede ver esa sección" }); return null; }
    return src;
  };
  r.get("/api/reports/sources", requirePerm("reports", "view"), wrap(async (req, res) => {
    res.json({ sources: (await rep.allowed(db, req.user.role)).map((s) => rep.describe(s, langOf(req))), max_rows: rep.MAX_ROWS });
  }));
  r.post("/api/reports/run", requirePerm("reports", "view"), wrap(async (req, res) => {
    const b = req.body || {}; if (!(await canSource(req, res, b.source))) return;
    let out; try { out = await rep.run(db, cfg, b, { lang: langOf(req), user: { id: req.user.id, role: req.user.role } }); } catch (e) { if (fail(res, e)) return; throw e; }
    res.json({ ...out, rows: out.rows.slice(0, rep.PREVIEW), preview: Math.min(rep.PREVIEW, out.rows.length), in_file: out.rows.length });
  }));
  r.post("/api/reports/values", requirePerm("reports", "view"), wrap(async (req, res) => {
    const b = req.body || {}; if (!(await canSource(req, res, b.source))) return;
    try { res.json({ values: await rep.values(db, cfg, b.source, b.column, { user: { id: req.user.id, role: req.user.role } }) }); } catch (e) { if (fail(res, e)) return; throw e; }
  }));
  r.post("/api/reports/export", requirePerm("reports", "view"), wrap(async (req, res) => {
    const b = req.body || {}; const src = await canSource(req, res, b.source); if (!src) return;
    let out; try { out = await rep.run(db, cfg, b, { lang: langOf(req), user: { id: req.user.id, role: req.user.role } }); } catch (e) { if (fail(res, e)) return; throw e; }
    const title = String(b.title || "").trim().slice(0, 80);
    const stamp = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const base = `${(title || out.source.label).normalize("NFD").replace(/[^\w-]+/g, "_").replace(/_+/g, "_").slice(0, 50)}_${stamp}`;
    await audit(db, req, "report_export", src.key, { rows: out.rows.length, format: b.format === "csv" ? "csv" : "xlsx", columns: out.query.columns.length, filters: out.query.filters.length });
    if (b.format === "csv") { res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${base}.csv"` }); return res.send(rep.csv(out)); }
    const buf = await rep.xlsx(out, { by: req.user.email || req.user.id, lang: langOf(req), brand: cfg.brandName, title });
    res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${base}.xlsx"` });
    res.send(Buffer.from(buf));
  }));
  r.get("/api/reports/saved", requirePerm("reports", "view"), wrap(async (req, res) => { res.json({ reports: await rep.listSaved(db, req.user) }); }));
  r.post("/api/reports/saved", requirePerm("reports", "create"), wrap(async (req, res) => {
    const b = req.body || {}; if (!(await canSource(req, res, b.source))) return;
    let out; try { out = await rep.saveReport(db, req.user, b); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "report_save", out.id, { name: out.name, source: out.source }); res.json(out);
  }));
  r.delete("/api/reports/saved/:id", requirePerm("reports", "delete"), wrap(async (req, res) => {
    try { await rep.deleteSaved(db, req.user, req.params.id); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "report_delete", req.params.id); res.json({ ok: true });
  }));
  return r;
}

module.exports = { reportsRouter };
