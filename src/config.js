// "3,2,1,-1,-2,-3" → [3,2,1,-1,-2,-3]; ignora lo que no sea un entero en [-60, 60].
function parseDays(v, def) {
  if (v === undefined || String(v).trim() === "") return def;
  const l = [...new Set(String(v).split(/[\s,;]+/).filter(Boolean).map(Number))].filter((n) => Number.isInteger(n) && Math.abs(n) <= 60);
  return l.length ? l : def;
}

// Lee la configuración del entorno. Falla pronto si falta algo crítico.
function load(env = process.env) {
  const num = (v, d) => (v === undefined || v === "" ? d : Number(v));
  // Solo URLs http(s) válidas: cualquier otra cosa (vacío, comentarios, texto) se ignora.
  const httpUrl = (v) => (/^https?:\/\/\S+$/.test(String(v || "").trim()) ? String(v).trim() : "");
  const cfg = {
    port: num(env.PORT, 3000),
    publicBaseUrl: (env.PUBLIC_BASE_URL || "https://vpn.carlosvm.me").replace(/\/+$/, ""),
    brandName: env.BRAND_NAME || "Carlos VPN",
    brandNameRu: env.BRAND_NAME_RU || "КарлосВПН",
    supportUrl: httpUrl(env.SUPPORT_URL),
    profileWebUrl: httpUrl(env.PROFILE_WEB_URL),
    mongoUri: env.MONGO_URI || "mongodb://localhost:27017",
    mongoDb: env.MONGO_DB || "carlosvpn",
    encryptionKey: env.ENCRYPTION_KEY || "",
    upstreamTimeoutMs: num(env.UPSTREAM_TIMEOUT_MS, 8000),
    subUpdateIntervalHours: num(env.SUB_UPDATE_INTERVAL_HOURS, 6),
    rateLimitPerMin: num(env.RATE_LIMIT_PER_MIN, 30),
    defaultLocale: env.DEFAULT_LOCALE || "es",
    sessionTtlHours: num(env.SESSION_TTL_HOURS, 12),
    // Pagos. Los secretos de las pasarelas viven solo en el entorno (nunca en la base ni en la API).
    serviceKey: String(env.BOT_API_KEY || "").trim(), // clave que usan los bots y la web de ventas para llamar a /api/bot/*
    nowpayments: { apiKey: String(env.NOWPAYMENTS_API_KEY || "").trim(), ipnSecret: String(env.NOWPAYMENTS_IPN_SECRET || "").trim() },
    cryptobot: { token: String(env.CRYPTOBOT_API_TOKEN || "").trim() },
    allowInsecurePanelUrls: env.ALLOW_INSECURE_PANEL_URLS === "1", // solo desarrollo: permite http:// y direcciones internas en la URL de la API de un panel
    // Ciclo de vida: días de gracia tras vencer (el servicio sigue activo) y avisos (días respecto al vencimiento: 3 = faltan 3, -1 = venció hace 1).
    graceDays: Math.max(0, Math.min(30, Math.trunc(num(env.GRACE_DAYS, 3)) || 0)),
    notifyDays: parseDays(env.NOTIFY_DAYS, [3, 2, 1, -1, -2, -3]),
    lifecycleIntervalMin: Math.max(1, num(env.LIFECYCLE_INTERVAL_MIN, 60)),
    lifecycleEnabled: String(env.LIFECYCLE || "on").toLowerCase() !== "off",
    renewUrl: httpUrl(env.RENEW_URL), // enlace que aparece en los avisos para renovar (si falta, se usa SUPPORT_URL o un texto genérico)
    smtp: { host: String(env.SMTP_HOST || "").trim(), port: num(env.SMTP_PORT, 587), secure: String(env.SMTP_SECURE || "") === "1", user: String(env.SMTP_USER || "").trim(), pass: String(env.SMTP_PASS || ""), from: String(env.SMTP_FROM || "").trim() },
    // Quién atiende los pagos por Telegram (ids numéricos separados por coma). Reciben el aviso con la captura y los botones.
    adminTelegramIds: [...new Set(String(env.ADMIN_TELEGRAM_ID || "").split(/[\s,;]+/).filter((x) => /^[1-9]\d{4,15}$/.test(x)))],
    paymentHoldHours: num(env.PAYMENT_HOLD_HOURS, 24), // cuánto tiempo se reserva una orden de pago manual
  };
  return cfg;
}

function assertProduction(cfg) {
  if (!/^[0-9a-fA-F]{64}$/.test(cfg.encryptionKey)) {
    throw new Error("ENCRYPTION_KEY debe ser 64 caracteres hexadecimales (openssl rand -hex 32)");
  }
}

module.exports = { load, assertProduction, parseDays };
