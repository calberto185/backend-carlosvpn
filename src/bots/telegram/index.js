// Arranque del bot de Telegram (proceso aparte): long polling + envío de la cola de avisos.
//   TELEGRAM_BOT_TOKEN  token de @BotFather          BACKEND_URL  (http://backend:3000)      BOT_API_KEY  clave de servicio
//   ADMIN_TELEGRAM_ID (ids separados por coma) quienes atienden pagos     SUPPORT_URL (opcional)
const { createTg } = require("./tg");
const { createApi } = require("./backend");
const { createBot } = require("./bot");
const { norm } = require("./strings");
const WebSocket = require("ws");

// Tiempo real: el backend avisa por WebSocket (/api/ws, con la clave de servicio) cuando hay algo en la cola,
// y el bot lo entrega al instante. Si el socket se cae, se reconecta solo; el repaso periódico queda de respaldo.
function listenBackend({ baseUrl, serviceKey, onOutbox }) {
  const url = baseUrl.replace(/^http/, "ws").replace(/\/+$/, "") + "/api/ws";
  let delay = 1000, ws = null, closed = false;
  const connect = () => {
    if (closed) return;
    ws = new WebSocket(url, { headers: { "x-service-key": serviceKey }, handshakeTimeout: 10000, maxPayload: 64 * 1024 });
    let alive = true;
    const beat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; }, 75000); // el backend hace ping cada 30 s
    ws.on("ping", () => { alive = true; });
    ws.on("open", () => { delay = 1000; console.log("[bot] tiempo real conectado"); onOutbox(); });
    ws.on("message", (raw) => { try { const ev = JSON.parse(String(raw)); if (ev.type === "outbox" && (!ev.channel || ev.channel === "telegram")) onOutbox(); } catch { /* ignorar */ } });
    ws.on("error", (e) => console.error("[bot] tiempo real:", e.message));
    ws.on("close", () => { clearInterval(beat); if (!closed) setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); });
  };
  connect();
  return () => { closed = true; if (ws) ws.close(); };
}

async function main() {
  const env = process.env;
  for (const k of ["TELEGRAM_BOT_TOKEN", "BOT_API_KEY"]) if (!env[k]) { console.error(`[bot] falta ${k}`); process.exit(1); }
  const cfg = { brandName: env.BRAND_NAME || "Carlos VPN", brandNameRu: env.BRAND_NAME_RU || "КарлосВПН", supportUrl: /^https?:\/\/\S+$/.test(env.SUPPORT_URL || "") ? env.SUPPORT_URL : "", defaultLang: norm(env.DEFAULT_LOCALE) || "es", adminIds: String(env.ADMIN_TELEGRAM_ID || "").split(/[\s,;]+/).filter((x) => /^[1-9]\d{4,15}$/.test(x)) };
  const tg = createTg({ token: env.TELEGRAM_BOT_TOKEN });
  const api = createApi({ baseUrl: env.BACKEND_URL || "http://backend:3000", serviceKey: env.BOT_API_KEY });
  const bot = createBot({ tg, api, cfg });
  const me = await tg.call("getMe"); console.log(`[bot] @${me.username} en marcha`);
  await tg.call("deleteWebhook", { drop_pending_updates: false }).catch(() => {}); // long polling no convive con un webhook

  let stop = false; process.on("SIGTERM", () => { stop = true; }); process.on("SIGINT", () => { stop = true; });
  // Entrega de la cola: al instante cuando el backend avisa, y cada 15 s de respaldo. Nunca dos a la vez;
  // si llega un aviso durante una entrega, o el lote vino lleno (20), se repasa otra vez enseguida.
  let busy = false, again = false;
  const run = async () => {
    if (busy) { again = true; return; }
    busy = true;
    try { let n; do { again = false; n = await bot.pump(); } while (again || n >= 20); } catch (e) { console.error("[bot] avisos:", e.message); } finally { busy = false; }
  };
  const timer = setInterval(run, 15000);
  const stopRt = listenBackend({ baseUrl: env.BACKEND_URL || "http://backend:3000", serviceKey: env.BOT_API_KEY, onOutbox: run });
  let offset = 0, backoff = 1000;
  while (!stop) {
    try {
      const ups = await tg.getUpdates(offset, 30); backoff = 1000;
      for (const u of ups) { offset = u.update_id + 1; await bot.handleUpdate(u); }
    } catch (e) { console.error("[bot]", e.message); await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 30000); }
  }
  clearInterval(timer); stopRt();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
