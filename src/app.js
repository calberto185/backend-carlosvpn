const express = require("express");
const { subscriptionRouter } = require("./routes/subscription");
const { createRateLimiter } = require("./lib/rateLimit");
const { i18nRouter } = require("./routes/i18n");
const { attachUser } = require("./auth/middleware");
const { authRouter } = require("./routes/auth");
const { managementRouter } = require("./routes/management");
const { remnaRouter } = require("./routes/remna");
const { webhooksRouter } = require("./routes/webhooks");
const { botRouter } = require("./routes/bot");
const { notificationsRouter } = require("./routes/notifications");
const { paymentsRouter } = require("./routes/payments");
const { settingsRouter } = require("./routes/settings");
const { messagesRouter } = require("./routes/messages");
const { portalRouter } = require("./routes/portal");
const { portalAdminRouter } = require("./routes/portalAdmin");
const { msgDesignRouter } = require("./routes/msgDesign");
const { shopRouter } = require("./routes/shop");
const { shopAdminRouter } = require("./routes/shopAdmin");
const { whatsappAdminRouter } = require("./routes/whatsappAdmin");
const { channelsAdminRouter } = require("./routes/channelsAdmin");
const { monitorRouter } = require("./routes/monitor");
const { legalRouter } = require("./routes/legal");
const { campaignsRouter, unsubRouter } = require("./routes/campaigns");
const { noticesRouter } = require("./routes/notices");
const { panicRouter } = require("./routes/panic");
const { nodesRouter } = require("./routes/nodes");
const { apidocsRouter } = require("./routes/apidocs");
const { reportsRouter } = require("./routes/reports");
const { financeRouter } = require("./routes/finance");
const { dashboardRouter } = require("./routes/dashboard");
const { promoRouter } = require("./routes/promo");
const { supportRouter } = require("./routes/support");
const { usageRouter } = require("./routes/usage");
const { gatewaysRouter } = require("./routes/gateways");
const { brandRouter } = require("./routes/brand");
const { appsRouter } = require("./routes/apps");
const { receiptsRouter } = require("./routes/receipts");
const { createRecorder } = require("./apidocs/recorder");

function createApp({ repo, providers, cfg, db, fetchImpl }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // detrás de nginx/caddy
  const recorder = createRecorder({ db }); // uso de cada ruta y forma de lo que se envía y recibe (panel → API)
  app.locals.recorder = recorder;
  if (db) app.use(recorder.middleware);
  app.get("/health", (_req, res) => res.json({ ok: true, name: cfg.brandName }));
  const allow = createRateLimiter({ perMinute: cfg.rateLimitPerMin });
  app.use(i18nRouter());
  app.use(subscriptionRouter({ repo, providers, cfg, allow }));
  if (db) {
    app.use(webhooksRouter({ db, cfg, fetchImpl: fetchImpl || fetch })); // antes del parser JSON: firman el cuerpo exacto
    // JSON pequeño en toda la API; los ajustes de la tienda (textos en 7 idiomas) admiten más.
    const jsonSmall = express.json({ limit: "20kb" }), jsonShop = express.json({ limit: "300kb" });
    app.use("/api", (req, res, next) => (["/shop-admin", "/brand-admin", "/legal-admin", "/campaigns"].includes(req.path) || req.path.startsWith("/campaigns/") || req.path === "/notices" || req.path.startsWith("/notices/") || req.path.startsWith("/apps-admin") ? jsonShop : jsonSmall)(req, res, next), attachUser(db, cfg));
    app.use(authRouter({ db, cfg }));
    app.use(managementRouter({ db, cfg, fetchImpl }));
    app.use(remnaRouter({ db, cfg, fetchImpl }));
    app.use(notificationsRouter({ db, cfg, fetchImpl }));
    app.use(botRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(paymentsRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(settingsRouter({ db, cfg }));
    app.use(messagesRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(unsubRouter({ db, cfg })); // antes del área de clientes (sin sesión ni CSRF: lo protege el token del enlace)
    app.use(portalRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(portalAdminRouter({ db, cfg, fetchImpl }));
    app.use(msgDesignRouter({ db, cfg }));
    app.use(shopRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(shopAdminRouter({ db, cfg }));
    app.use(whatsappAdminRouter({ db, cfg }));
    app.use(channelsAdminRouter({ db, cfg }));
    app.use(monitorRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(legalRouter({ db, cfg }));
    app.use(campaignsRouter({ db, cfg }));
    app.use(noticesRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(panicRouter({ db, cfg }));
    app.use(nodesRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(apidocsRouter({ db, cfg, recorder }));
    app.use(reportsRouter({ db, cfg }));
    app.use(financeRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(dashboardRouter({ db, cfg }));
    app.use(promoRouter({ db, cfg }));
    app.use(supportRouter({ db, cfg }));
    app.use(usageRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(gatewaysRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(brandRouter({ db, cfg }));
    app.use(appsRouter({ db, cfg }));
    app.use(receiptsRouter({ db, cfg }));
  }
  app.use((e, req, res, _next) => {
    if (e && e.code === "VALIDATION") return res.status(400).json({ error: "validation", message: e.message });
    if (e && e.code === "GATEWAY") return res.status(502).json({ error: "gateway", message: e.message });
    if (e && e.type === "entity.parse.failed") return res.status(400).json({ error: "bad_json" });
    if (e && e.type === "entity.too.large") return res.status(413).json({ error: "too_large" });
    console.error("[api] error:", e && e.message);
    res.status(500).json({ error: "internal" });
  });
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  return app;
}
module.exports = { createApp };
