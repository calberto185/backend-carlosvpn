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
const { shopRouter } = require("./routes/shop");

function createApp({ repo, providers, cfg, db, fetchImpl }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // detrás de nginx/caddy
  app.get("/health", (_req, res) => res.json({ ok: true, name: cfg.brandName }));
  const allow = createRateLimiter({ perMinute: cfg.rateLimitPerMin });
  app.use(i18nRouter());
  app.use(subscriptionRouter({ repo, providers, cfg, allow }));
  if (db) {
    app.use(webhooksRouter({ db, cfg, fetchImpl: fetchImpl || fetch })); // antes del parser JSON: firman el cuerpo exacto
    app.use("/api", express.json({ limit: "20kb" }), attachUser(db, cfg));
    app.use(authRouter({ db, cfg }));
    app.use(managementRouter({ db, cfg, fetchImpl }));
    app.use(remnaRouter({ db, cfg, fetchImpl }));
    app.use(notificationsRouter({ db, cfg, fetchImpl }));
    app.use(botRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(paymentsRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(settingsRouter({ db, cfg }));
    app.use(messagesRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(portalRouter({ db, cfg, fetchImpl: fetchImpl || fetch }));
    app.use(portalAdminRouter({ db, cfg }));
    app.use(shopRouter({ db, cfg }));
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
