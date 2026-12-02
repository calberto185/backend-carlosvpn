// Arranque del bot de Telegram (proceso aparte): long polling + envío de la cola de avisos.
//   TELEGRAM_BOT_TOKEN  token de @BotFather          BACKEND_URL  (http://backend:3000)      BOT_API_KEY  clave de servicio
//   ADMIN_TELEGRAM_ID (ids separados por coma) quienes atienden pagos     SUPPORT_URL (opcional)
const { createTg } = require("./tg");
const { createApi } = require("./backend");
const { createBot } = require("./bot");
const { norm } = require("./strings");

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
  let busy = false;
  const timer = setInterval(async () => { if (busy) return; busy = true; try { await bot.pump(); } catch (e) { console.error("[bot] avisos:", e.message); } finally { busy = false; } }, 10000);
  let offset = 0, backoff = 1000;
  while (!stop) {
    try {
      const ups = await tg.getUpdates(offset, 30); backoff = 1000;
      for (const u of ups) { offset = u.update_id + 1; await bot.handleUpdate(u); }
    } catch (e) { console.error("[bot]", e.message); await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 30000); }
  }
  clearInterval(timer);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
