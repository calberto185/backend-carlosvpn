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
    // Área de clientes: la dirección que el bot le da al cliente. Si bloquean el dominio principal, se cambia por el de respaldo
    // (p. ej. https://mivpn.carlosvm.xyz). Caddy sirve los dos (PORTAL_DOMAINS en infra).
    portalUrl: (httpUrl(env.PORTAL_URL) || "https://mivpn.carlosvm.me").replace(/\/+$/, ""),
    botUrl: httpUrl(env.TELEGRAM_BOT_URL), // https://t.me/<bot>: botón «Renovar» y «Abrir el bot» del área de clientes
    profileWebUrl: httpUrl(env.PROFILE_WEB_URL),
    mongoUri: env.MONGO_URI || "mongodb://localhost:27017",
    mongoDb: env.MONGO_DB || "carlosvpn",
    encryptionKey: env.ENCRYPTION_KEY || "",
    upstreamTimeoutMs: num(env.UPSTREAM_TIMEOUT_MS, 8000),
    // Cada cuántas horas el cliente vuelve a pedir la suscripción: 1 = un nodo reemplazado llega en menos de una hora.
    subUpdateIntervalHours: Math.max(1, Math.trunc(num(env.SUB_UPDATE_INTERVAL_HOURS, 1)) || 1),
    happRouting: String(env.HAPP_ROUTING || "on").toLowerCase() !== "off", // cabecera "routing" para Happ (perfil en src/aggregator/happ-routing.json)
    // Suscripción vencida/suspendida: "placeholders" (200 con servidores-mensaje y botón de renovar) o "403" (error JSON).
    expiredResponse: String(env.EXPIRED_RESPONSE || "placeholders").toLowerCase() === "403" ? "403" : "placeholders",
    // Provider ID de Happ (happ-proxy.com). Con él se envía la cabecera "providerid" y se activan las funciones de
    // proveedor: bloque de información con botón, configuración oculta, HWID obligatorio, recordatorios y URL de respaldo.
    happProviderId: /^[A-Za-z0-9_-]{4,64}$/.test(String(env.HAPP_PROVIDER_ID || "").trim()) ? String(env.HAPP_PROVIDER_ID).trim() : "",
    // Segundo dominio que sirve el mismo agregador; Happ lo usa si el principal falla (requiere HAPP_PROVIDER_ID).
    // Dominios extra del agregador (FALLBACK_SUB_DOMAIN, los mismos que sirve Caddy, separados por espacio).
    // Happ acepta una sola URL de respaldo: se usa el primero; los demás quedan de reserva.
    fallbackSubDomains: String(env.FALLBACK_SUB_DOMAIN || "").split(/[\s,]+/).map((d) => d.trim().toLowerCase()).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)),
    rateLimitPerMin: num(env.RATE_LIMIT_PER_MIN, 30),
    defaultLocale: env.DEFAULT_LOCALE || "es",
    sessionTtlHours: num(env.SESSION_TTL_HOURS, 12),
    // Pagos. Los secretos de las pasarelas viven solo en el entorno (nunca en la base ni en la API).
    // Orígenes extra permitidos para el WebSocket del panel (/api/ws), separados por coma. Por defecto solo el mismo host.
    wsOrigins: String(env.WS_ORIGINS || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter((x) => /^https?:\/\/[^\s/]+$/.test(x)),
    serviceKey: String(env.BOT_API_KEY || "").trim(), // clave que usan los bots y la web de ventas para llamar a /api/bot/*
    nowpayments: { apiKey: String(env.NOWPAYMENTS_API_KEY || "").trim(), ipnSecret: String(env.NOWPAYMENTS_IPN_SECRET || "").trim() },
    cryptobot: { token: String(env.CRYPTOBOT_API_TOKEN || "").trim() },
    allowInsecurePanelUrls: env.ALLOW_INSECURE_PANEL_URLS === "1", // solo desarrollo: permite http:// y direcciones internas en la URL de la API de un panel
    // Ciclo de vida: días de gracia tras vencer (el servicio sigue activo) y avisos (días respecto al vencimiento: 3 = faltan 3, -1 = venció hace 1).
    graceDays: Math.max(0, Math.min(30, Math.trunc(num(env.GRACE_DAYS, 3)) || 0)),
    notifyDays: parseDays(env.NOTIFY_DAYS, [3, 2, 1, -1, -2, -3]),
    notifyHours: /^\d{1,2}-\d{1,2}$/.test(String(env.NOTIFY_HOURS || "")) ? env.NOTIFY_HOURS : "9-21", // hora local del cliente en que se avisa del vencimiento
    expiryChannels: env.NOTIFY_CHANNELS === "all" ? "all" : "preferred", // avisos de vencimiento: solo su canal preferido (por defecto) o por todos
    defaultTimezone: env.DEFAULT_TIMEZONE || "America/Lima", // si el cliente no tiene zona horaria ni país conocido
    lifecycleIntervalMin: Math.max(1, num(env.LIFECYCLE_INTERVAL_MIN, 60)),
    lifecycleEnabled: String(env.LIFECYCLE || "on").toLowerCase() !== "off",
    renewUrl: httpUrl(env.RENEW_URL), // enlace que aparece en los avisos para renovar (si falta, se usa SUPPORT_URL o un texto genérico)
    smtp: { host: String(env.SMTP_HOST || "").trim(), port: num(env.SMTP_PORT, 587), secure: String(env.SMTP_SECURE || "") === "1", user: String(env.SMTP_USER || "").trim(), pass: String(env.SMTP_PASS || ""), from: String(env.SMTP_FROM || "").trim() },
    // Quién atiende los pagos por Telegram (ids numéricos separados por coma). Reciben el aviso con la captura y los botones.
    adminTelegramIds: [...new Set(String(env.ADMIN_TELEGRAM_ID || "").split(/[\s,;]+/).filter((x) => /^[1-9]\d{4,15}$/.test(x)))],
    paymentHoldHours: num(env.PAYMENT_HOLD_HOURS, 24), // cuánto tiempo se reserva una orden de pago manual
    // Tienda pública (vpnshop) y panel: direcciones que van en los avisos al admin.
    shopUrl: (httpUrl(env.SHOP_URL) || "https://vpnshop.carlosvm.me").replace(/\/+$/, ""),
    // index.html de la tienda (contenedor frontend, red interna): el backend le pone título, idioma y metadatos.
    shopIndexUrl: httpUrl(env.SHOP_INDEX_URL) || "http://frontend:8082/index.html",
    panelUrl: (httpUrl(env.PANEL_URL) || "https://panelvpn.carlosvm.me").replace(/\/+$/, ""),
    // Avisos al admin de pagos por atender, además de Telegram: correo (necesita SMTP) y WhatsApp.
    adminEmails: [...new Set(String(env.ADMIN_EMAIL || "").split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(x)))],
    adminWhatsapp: [...new Set(String(env.ADMIN_WHATSAPP || "").split(/[,;]+/).map((x) => x.replace(/[^\d+]/g, "")).filter((x) => /^\+?\d{7,15}$/.test(x)).map((x) => (x.startsWith("+") ? x : `+${x}`)))],
    // CallMeBot (opcional): entrega los WhatsApp al admin sin bot de WhatsApp. Sin clave, quedan en cola para el bot de WhatsApp.
    callmebotKey: /^[A-Za-z0-9]{4,40}$/.test(String(env.CALLMEBOT_APIKEY || "").trim()) ? String(env.CALLMEBOT_APIKEY).trim() : "",
  };
  cfg.happProvider = Boolean(cfg.happProviderId);
  // Nombre de la suscripción que muestran las apps (Happ, v2rayN, FlClashX…). Por defecto "BRAND_NAME | BRAND_NAME_RU".
  cfg.subTitle = String(env.SUB_TITLE || "").trim().slice(0, 100) || `${cfg.brandName} | ${cfg.brandNameRu}`;
  // URL completa (FALLBACK_SUB_BASE_URL) o, si falta, el primer dominio extra.
  cfg.fallbackSubBaseUrl = (httpUrl(env.FALLBACK_SUB_BASE_URL) || (cfg.fallbackSubDomains[0] ? `https://${cfg.fallbackSubDomains[0]}` : "")).replace(/\/+$/, "");
  return cfg;
}

function assertProduction(cfg) {
  if (!/^[0-9a-fA-F]{64}$/.test(cfg.encryptionKey)) {
    throw new Error("ENCRYPTION_KEY debe ser 64 caracteres hexadecimales (openssl rand -hex 32)");
  }
}

module.exports = { load, assertProduction, parseDays };
