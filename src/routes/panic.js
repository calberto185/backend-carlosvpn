// Panel → Reportes de falla (botón de pánico de los clientes). Permiso de Mensajes (soporte).
const express = require("express");
const panic = require("../support/panic");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function panicRouter({ db, cfg }) {
  const r = express.Router();
  const can = makeGuard(db);
  const who = (req) => (req.user ? req.user.name || req.user.email : "");
  r.get("/api/panic", can("messages", "view"), wrap(async (req, res) => {
    const rows = await panic.list(db, { state: req.query.state === "open" || req.query.state === "resolved" ? req.query.state : "" });
    res.json({ reports: rows, open: rows.filter((x) => x.state === "open").length });
  }));
  r.post("/api/panic/:id/resolve", can("messages", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    const n = await panic.resolve(db, cfg, [req.params.id], { by: who(req), message: b.message, notify: b.notify !== false });
    await audit(db, req, "panic_resolve", req.params.id, { notify: b.notify !== false });
    res.json({ resolved: n });
  }));
  // Resolver todos los abiertos (o los de un servidor) de una vez: p. ej. tras arreglar una caída.
  r.post("/api/panic/resolve-all", can("messages", "update"), wrap(async (req, res) => {
    const b = req.body || {};
    const ids = await panic.openIds(db, { node: b.node || "" });
    const n = await panic.resolve(db, cfg, ids, { by: who(req), message: b.message, notify: b.notify !== false });
    await audit(db, req, "panic_resolve_all", b.node || "all", { n });
    res.json({ resolved: n });
  }));
  return r;
}

module.exports = { panicRouter };
