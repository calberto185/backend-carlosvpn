// Panel → Promociones (permiso "promotions"): cupones, oferta de renovación, referidos y sus resultados.
const express = require("express");
const promo = require("../promo");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (res, e) => {
  if (e.code === "VALIDATION") { res.status(400).json({ error: e.message }); return true; }
  if (e.code === "NOT_FOUND") { res.status(404).json({ error: e.message }); return true; }
  return false;
};

function promoRouter({ db, cfg }) {
  const r = express.Router();
  const can = makeGuard(db);
  const act = (perm, fn, log) => [can("promotions", perm), wrap(async (req, res) => {
    let out; try { out = await fn(req); } catch (e) { if (fail(res, e)) return; throw e; }
    if (log) await audit(db, req, log, req.params.id || (out && out.id) || "promo");
    res.json(out);
  })];
  const who = (req) => (req.user && (req.user.email || req.user.id)) || null;

  r.get("/api/promo/coupons", ...act("view", async (req) => ({ coupons: await promo.listCoupons(db, { origin: req.query.origin || undefined }) })));
  r.post("/api/promo/coupons", ...act("create", (req) => promo.createCoupon(db, req.body || {}, { by: who(req) }), "coupon_create"));
  r.put("/api/promo/coupons/:id", ...act("update", (req) => promo.updateCoupon(db, req.params.id, req.body || {}), "coupon_update"));
  r.delete("/api/promo/coupons/:id", ...act("delete", async (req) => { await promo.deleteCoupon(db, req.params.id); return { ok: true }; }, "coupon_delete"));
  r.get("/api/promo/settings", ...act("view", () => promo.settings(db)));
  r.put("/api/promo/settings", ...act("update", (req) => promo.saveSettings(db, req.body || {}), "promo_settings"));
  r.get("/api/promo/stats", ...act("view", () => promo.stats(db)));
  r.get("/api/promo/referrals", ...act("view", async () => {
    const names = new Map((await db.collection("clients").find({}).toArray()).map((c) => [c.id, c.name]));
    const rows = (await db.collection("referrals").find({}).toArray()).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 300)
      .map(({ _id, ...x }) => ({ ...x, referrer: names.get(x.referrer_id) || x.referrer_id, referred: names.get(x.referred_id) || x.referred_id }));
    const pending = (await db.collection("clients").find({}).toArray()).filter((c) => c.referred_by && !rows.some((x) => x.referred_id === c.id)).slice(0, 300)
      .map((c) => ({ referred_id: c.id, referred: c.name, referrer_id: c.referred_by, referrer: names.get(c.referred_by) || c.referred_by, at: c.referred_at }));
    return { rewarded: rows, pending };
  }));
  return r;
}

module.exports = { promoRouter };
