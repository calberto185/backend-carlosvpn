const { MongoClient } = require("mongodb");
const { load, assertProduction } = require("./config");
const { createApp } = require("./app");
const { createRepo } = require("./repo");
const { createRegistry } = require("./providers");
const { seedRoles } = require("./auth/roles");
const { startRunner } = require("./notify/runner");
const { seedCountries } = require("./admin/countries");
const { attachRealtime } = require("./realtime/ws");

async function main() {
  const cfg = load();
  assertProduction(cfg);
  const client = new MongoClient(cfg.mongoUri);
  await client.connect();
  const db = client.db(cfg.mongoDb);
  await db.collection("subscriptions").createIndex({ sub_token: 1 }, { unique: true, partialFilterExpression: { sub_token: { $type: "string" } } });
  await db.collection("subscriptions").createIndex({ old_tokens: 1 }); // enlaces anteriores (regenerados)
  await db.collection("panels").createIndex({ id: 1 }, { unique: true });
  await db.collection("subscriptions").createIndex({ id: 1 }, { unique: true });
  await db.collection("users").createIndex({ email: 1 }, { unique: true });
  await db.collection("coupons").createIndex({ code: 1 }, { unique: true });
  await db.collection("usage_daily").createIndex({ id: 1 }, { unique: true });
  await db.collection("usage_daily").createIndex({ client_id: 1, day: 1 });
  await db.collection("coupons").createIndex({ client_id: 1 });
  await db.collection("referrals").createIndex({ referred_id: 1 }, { unique: true });
  await db.collection("clients").createIndex({ ref_code: 1 }, { unique: true, partialFilterExpression: { ref_code: { $type: "string" } } });
  await db.collection("users").createIndex({ id: 1 }, { unique: true });
  // Comprobantes firmados: número y código únicos; uno vigente por transacción.
  await db.collection("receipts").createIndex({ number: 1 }, { unique: true });
  await db.collection("receipts").createIndex({ code: 1 }, { unique: true });
  await db.collection("receipts").createIndex({ kind: 1, ref_id: 1 });
  await db.collection("receipt_files").createIndex({ receipt_id: 1 }, { unique: true });
  await db.collection("plans").createIndex({ id: 1 }, { unique: true });
  await db.collection("sessions").createIndex({ token_hash: 1 }, { unique: true });
  await db.collection("sessions").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }); // MongoDB borra las sesiones vencidas
  await db.collection("audit_log").createIndex({ at: -1 });
  await db.collection("roles").createIndex({ name: 1 }, { unique: true });
  await db.collection("roles").createIndex({ id: 1 }, { unique: true });
  await db.collection("clients").createIndex({ id: 1 }, { unique: true });
  await db.collection("countries").createIndex({ code: 1 }, { unique: true });
  await db.collection("payment_methods").createIndex({ id: 1 }, { unique: true });
  await db.collection("payments").createIndex({ id: 1 }, { unique: true });
  await db.collection("payments").createIndex({ gateway_ref: 1 }, { sparse: true });
  await db.collection("payments").createIndex({ client_id: 1, createdAt: -1 });
  await db.collection("payments").createIndex({ state: 1, createdAt: -1 });
  await db.collection("outbox").createIndex({ key: 1 }, { unique: true });
  await db.collection("outbox").createIndex({ channel: 1, state: 1, createdAt: 1 });
  await db.collection("subscriptions").createIndex({ expires_at: 1 });
  await seedCountries(db); // catálogo mundial; lo editado no se pisa
  await seedRoles(db); // crea admin/manager/support si faltan y añade pantallas nuevas sin tocar lo editado
  const app = createApp({ repo: createRepo(db), providers: createRegistry(), cfg, db });
  app.locals.recorder.start(); // guarda el uso de la API cada minuto
  await db.collection("api_tokens").createIndex({ hash: 1 }, { unique: true });
  await db.collection("api_stats").createIndex({ id: 1 }, { unique: true });
  startRunner(db, cfg);
  require("./notify/email").startEmailPump(db, cfg, require("./lib/events").bus); // correos al instante
  require("./notify/whatsapp").startWhatsappAdminPump(db, cfg, require("./lib/events").bus); // WhatsApp al admin (CallMeBot), si está configurado
  await db.collection("conversations").createIndex({ client_id: 1, open: 1 });
  await db.collection("messages").createIndex({ client_id: 1, createdAt: -1 });
  await db.collection("messages").createIndex({ conversation_id: 1 });
  // Área de clientes: sesiones, enlaces y códigos caducan solos (TTL de MongoDB).
  await db.collection("clients").createIndex({ portal_keys: 1 });
  await db.collection("portal_sessions").createIndex({ token_hash: 1 }, { unique: true });
  await db.collection("portal_signups").createIndex({ id: 1 });
  await db.collection("payment_files").createIndex({ payment_id: 1, createdAt: -1 });
  await db.collection("wa_inbound").createIndex({ id: 1 }, { unique: true });
  await db.collection("wa_inbound").createIndex({ createdAt: 1 }, { expireAfterSeconds: 3 * 86400 }); // mensajes de WhatsApp ya procesados
  await db.collection("wa_contacts").createIndex({ id: 1 }, { unique: true });
  await require("./admin/whatsappSettings").apply(db, cfg); // números de admin y si el bot de WhatsApp está activo
  await require("./admin/apps").seed(db); // apps recomendadas por defecto (solo la primera vez)
  await require("./admin/apps").seedGuides(db); // tutoriales de las apps de fábrica (una vez)
  await require("./admin/brand").apply(db, cfg); // nombre del proyecto (panel → Marca; vacío = .env)
  await require("./messaging/templates").reload(db); // textos de los avisos editados en el panel (Mensajes → Plantillas)
  await require("./payments/gatewaySettings").apply(db, cfg); // claves de pasarelas (panel + .env)
  await require("./admin/telegramSettings").apply(db, cfg); // IDs de admins de Telegram y enlace del bot (panel + .env)
  await require("./admin/emailSettings").apply(db, cfg); // servidor SMTP y correos de admins (panel + .env)
  await db.collection("monitor").createIndex({ id: 1 }, { unique: true });
  await db.collection("calendar_events").createIndex({ id: 1 }, { unique: true });
  await require("./monitor/calendar").seed(db); // eventos pendientes iniciales (una sola vez)
  await require("./support").seedFaq(db); // preguntas frecuentes iniciales (una sola vez)
  require("./monitor").startMonitor(db, cfg); // vigilancia y alertas a los admins
  await db.collection("campaigns").createIndex({ id: 1 }, { unique: true });
  await db.collection("outbox").createIndex({ campaign_id: 1 }, { sparse: true });
  require("./campaigns").startCampaignRunner(db, cfg); // campañas programadas
  require("./notices").startNoticeRunner(db, cfg); // avisos de servicio programados
  require("./payments/period").backfill(db).then((n) => n && console.log(`[pagos] periodo completado en ${n} pagos antiguos`)).catch((e) => console.error("[pagos] periodo:", e.message));
  await db.collection("finance_entries").createIndex({ id: 1 }, { unique: true });
  await db.collection("finance_entries").createIndex({ date: -1 });
  require("./finance").startFinanceRunner(db); // gastos fijos y tipos de cambio automáticos
  require("./usage").startUsageRunner(db, cfg); // consumo por cliente (cada hora) y avisos de uso
  await db.collection("portal_signups").createIndex({ email: 1 });
  await db.collection("portal_signups").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
  await db.collection("portal_sessions").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
  await db.collection("portal_tokens").createIndex({ hash: 1 }, { unique: true });
  await db.collection("portal_tokens").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
  await db.collection("portal_challenges").createIndex({ id: 1 }, { unique: true });
  await db.collection("portal_challenges").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
  const server = app.listen(cfg.port, () => console.log(`${cfg.brandName} backend en :${cfg.port}`));
  attachRealtime(server, { db, cfg }); // tiempo real en /api/ws (mensajes del panel y aviso a los bots)
}
main().catch((e) => { console.error(e); process.exit(1); });
