// Panel → Finanzas (permiso "finance"): resumen, libro de movimientos con su historial, egresos/ingresos manuales,
// gastos fijos, cuentas, tipos de cambio y comisiones. Todo cambio queda además en la Actividad del panel.
const express = require("express");
const fin = require("../finance");
const proof = require("../payments/proof");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};
const who = (req) => (req.user && (req.user.email || req.user.id)) || null;
const lang = (req) => (req.user && req.user.language) || req.locale || "es";
const range = (q) => ({ from: /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : undefined, to: /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : undefined });

function financeRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const can = makeGuard(db);
  const act = (perm, fn, log) => [can("finance", perm), wrap(async (req, res) => {
    let out; try { out = await fn(req); } catch (e) { if (fail(res, e)) return; throw e; }
    if (log) await audit(db, req, log, req.params.id || (out && out.id) || "finance", typeof log === "string" ? {} : {});
    res.json(out);
  })];

  r.get("/api/finance/summary", ...act("view", (req) => fin.summary(db, cfg, { ...range(req.query), lang: lang(req) })));
  r.get("/api/finance/ledger", ...act("view", async (req) => {
    const q = req.query; const { rows, base } = await fin.ledger(db, { ...range(q), lang: lang(req) });
    const s = String(q.q || "").trim().toLowerCase();
    const list = rows.filter((x) => (!q.type || x.type === q.type) && (!q.category || x.category === q.category) && (!q.account || x.account_id === q.account || x.to_account_id === q.account) && (!q.currency || x.currency === q.currency)
      && (q.void === "1" || x.status !== "void") && (!s || [x.description, x.counterparty, x.reference, x.account, x.id].some((v) => String(v || "").toLowerCase().includes(s))));
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 2000), offset = Math.max(Number(q.offset) || 0, 0);
    return { base, total: list.length, rows: list.slice(offset, offset + limit) };
  }));
  r.get("/api/finance/entries/:id", ...act("view", async (req) => {
    const e = await db.collection("finance_entries").findOne({ id: req.params.id }); if (!e) throw Object.assign(new Error("No existe ese movimiento"), { code: "NOT_FOUND" });
    const { _id, ...x } = e; return x;
  }));
  r.post("/api/finance/entries", ...act("create", (req) => fin.createEntry(db, req.body || {}, { by: who(req) }), "finance_entry_create"));
  r.put("/api/finance/entries/:id", ...act("update", (req) => fin.updateEntry(db, req.params.id, req.body || {}, { by: who(req) }), "finance_entry_update"));
  r.post("/api/finance/entries/:id/void", ...act("update", (req) => fin.voidEntry(db, req.params.id, (req.body || {}).reason, { by: who(req) }), "finance_entry_void"));
  r.post("/api/finance/entries/:id/file", can("finance", "update"), express.raw({ type: () => true, limit: proof.MAX_BYTES + 1024 }), wrap(async (req, res) => {
    let f; try { f = await fin.attachFile(db, req.params.id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { by: who(req) }); } catch (e) { if (fail(res, e)) return; throw e; }
    await audit(db, req, "finance_entry_file", req.params.id); res.json(f);
  }));
  r.get("/api/finance/entries/:id/file", can("finance", "view"), wrap(async (req, res) => {
    const f = await fin.getFile(db, req.params.id); if (!f) return res.status(404).json({ error: "not_found" });
    proof.send(res, f, `movimiento-${req.params.id.slice(0, 8)}`);
  }));

  r.get("/api/finance/accounts", ...act("view", async () => ({ accounts: await fin.accounts(db) })));
  r.post("/api/finance/accounts", ...act("update", (req) => fin.saveAccount(db, req.body || {}, { by: who(req) }), "finance_account"));
  r.get("/api/finance/recurring", ...act("view", async () => ({ recurring: await fin.recurring(db) })));
  r.post("/api/finance/recurring", ...act("update", (req) => fin.saveRecurring(db, req.body || {}, { by: who(req) }), "finance_recurring"));
  r.delete("/api/finance/recurring/:id", ...act("delete", async (req) => { await fin.deleteRecurring(db, req.params.id); return { ok: true }; }, "finance_recurring_delete"));

  r.get("/api/finance/settings", ...act("view", async () => {
    const s = await fin.settings(db);
    const methods = (await db.collection("payment_methods").find({}).toArray()).map((m) => ({ id: m.id, name: (m.names && (m.names.es || Object.values(m.names)[0])) || m.id, type: m.type }));
    return { ...s, currencies: await fin.usedCurrencies(db), methods, categories: fin.CATEGORIES };
  }));
  r.put("/api/finance/settings", ...act("update", (req) => fin.saveSettings(db, req.body || {}), "finance_settings"));
  r.post("/api/finance/rates", ...act("update", async (req) => ({ rates: await fin.addRate(db, req.body || {}) }), "finance_rate"));
  r.post("/api/finance/rates/delete", ...act("delete", async (req) => { await fin.deleteRate(db, req.body || {}); return { ok: true }; }, "finance_rate"));
  r.post("/api/finance/rates/refresh", ...act("update", async () => ({ updated: await fin.refreshRates(db, { fetchImpl }) }), "finance_rate"));
  return r;
}

module.exports = { financeRouter };
