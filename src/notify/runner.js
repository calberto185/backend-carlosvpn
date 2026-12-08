// Tarea periódica del ciclo de vida: suspende vencidas, encola avisos, descarta los viejos y envía correos.
const { suspendExpired } = require("../admin/lifecycle");
const svc = require("./service");
const admin = require("./admin");
const { dispatchEmail } = require("./email");

async function tick(db, cfg, { fetchImpl, transport, now } = {}) {
  const out = { suspended: [], queued: [], expired: 0, email: null, errors: [] };
  const step = async (name, fn) => { try { return await fn(); } catch (e) { out.errors.push(`${name}: ${e.message}`); console.error(`[lifecycle] ${name}:`, e.message); return null; } };
  out.suspended = (await step("suspender", () => suspendExpired(db, cfg, { fetchImpl, now }))) || [];
  out.queued = (await step("avisos", () => svc.enqueueDue(db, cfg, { now }))) || [];
  await step("pendientes", () => admin.enqueueStaleSummary(db, cfg, { now }));
  out.courtesy = (await step("cortesías", () => require("../admin/courtesy").run(db, cfg, { fetchImpl, now }))) || null;
  out.labels = (await step("nombres en el panel", () => require("../admin/panelLabels").sync(db, cfg, { fetchImpl }))) || null;
  out.traffic = (await step("tráfico mensual", () => require("../admin/trafficCycle").runMonthlyResets(db, cfg, { fetchImpl, now }))) || [];
  out.offers = (await step("ofertas", () => require("../promo").runRenewalOffers(db, cfg, { now }))) || 0;
  out.expired = (await step("descartar", () => svc.expireStale(db, { now }))) || 0;
  out.email = await step("correo", () => dispatchEmail(db, cfg, { transport }));
  return out;
}

function startRunner(db, cfg, opts = {}) {
  if (!cfg.lifecycleEnabled) return () => {};
  let busy = false;
  const run = async () => { if (busy) return; busy = true; try { await tick(db, cfg, opts); } finally { busy = false; } };
  const first = setTimeout(run, 30e3), timer = setInterval(run, cfg.lifecycleIntervalMin * 60e3);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

module.exports = { tick, startRunner };
