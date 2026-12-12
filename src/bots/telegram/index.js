// Arranque del bot de Telegram (proceso aparte): long polling + envío de la cola de avisos.
// La configuración se hace en el panel (Ajustes → Telegram): token de @BotFather, IDs de los admins y enlace del bot.
// Lo que el panel deja vacío se toma del entorno, como antes:
//   TELEGRAM_BOT_TOKEN  ADMIN_TELEGRAM_ID  SUPPORT_URL      y siempre: BACKEND_URL (http://backend:3000)  BOT_API_KEY
// Si se cambia el token en el panel, el bot se reinicia solo con el nuevo (sin tocar el servidor).
const { createTg } = require("./tg");
const { createApi } = require("./backend");
const { createBot } = require("./bot");
const { norm } = require("./strings");
const WebSocket = require("ws");

// Tiempo real: el backend avisa por WebSocket (/api/ws, con la clave de servicio) cuando hay algo en la cola o cambió
// la configuración. Si el socket se cae, se reconecta solo; el repaso periódico queda de respaldo.
function listenBackend({ baseUrl, serviceKey, onEvent }) {
  const url = baseUrl.replace(/^http/, "ws").replace(/\/+$/, "") + "/api/ws";
  let delay = 1000, ws = null, closed = false;
  const connect = () => {
    if (closed) return;
    ws = new WebSocket(url, { headers: { "x-service-key": serviceKey }, handshakeTimeout: 10000, maxPayload: 64 * 1024 });
    let alive = true;
    const beat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; }, 75000); // el backend hace ping cada 30 s
    ws.on("ping", () => { alive = true; });
    ws.on("open", () => { delay = 1000; console.log("[bot] tiempo real conectado"); onEvent({ type: "open" }); });
    ws.on("message", (raw) => { try { onEvent(JSON.parse(String(raw))); } catch { /* ignorar */ } });
    ws.on("error", (e) => console.error("[bot] tiempo real:", e.message));
    ws.on("close", () => { clearInterval(beat); if (!closed) setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); });
  };
  connect();
  return () => { closed = true; if (ws) ws.close(); };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const env = process.env;
  if (!env.BOT_API_KEY) { console.error("[bot] falta BOT_API_KEY"); process.exit(1); }
  const BASE = env.BACKEND_URL || "http://backend:3000";
  const envAdmins = String(env.ADMIN_TELEGRAM_ID || "").split(/[\s,;]+/).filter((x) => /^[1-9]\d{4,15}$/.test(x));
  const envSupport = /^https?:\/\/\S+$/.test(env.SUPPORT_URL || "") ? env.SUPPORT_URL : "";
  const api = createApi({ baseUrl: BASE, serviceKey: env.BOT_API_KEY });

  let stop = false, cur = null, gen = 0, last = { status: "off" };
  // Nombre de la marca (panel → Marca; si falta, el .env). El bot lo lee en cada mensaje: cambia sin reiniciar.
  const brandCfg = { brandName: env.BRAND_NAME || "Carlos VPN", brandNameRu: env.BRAND_NAME_RU || "КарлосВПН" };
  const report = (st) => { last = st; api.tgState(st).catch(() => {}); };
  setInterval(() => api.tgState(last).catch(() => {}), 60000); // latido: el panel sabe que el proceso está vivo

  // Configuración actual: la del panel y, si falta algo, la del entorno. Devuelve una clave para saber si cambió.
  async function loadConf() {
    let c = {};
    try { c = await api.tgConfig(); } catch (e) { console.error("[bot] configuración:", e.message); c = null; }
    const token = (c && c.token) || env.TELEGRAM_BOT_TOKEN || "";
    return { brand: (c && c.brand) || null, token, source: c && c.token ? "panel" : token ? "env" : "", admins: [...new Set([...((c && c.admins) || []), ...envAdmins])], support: (c && c.support_url) || envSupport, terms: (c && c.terms_url) || "", ok: !!c };
  }
  async function start() {
    const my = ++gen;
    const conf = await loadConf();
    if (conf.brand && conf.brand.name) Object.assign(brandCfg, { brandName: conf.brand.name, brandNameRu: conf.brand.name_ru || conf.brand.name }); // en caliente
    const key = JSON.stringify([conf.token, conf.admins, conf.support, conf.terms]);
    if (cur && cur.key === key) return;
    cur = null;
    if (!conf.token) { report({ status: "off", error: "Falta el token del bot (ponlo en el panel → Telegram)" }); console.log("[bot] sin token: esperando a que se configure en el panel"); return; }
    const tg = createTg({ token: conf.token });
    let me;
    try { me = await tg.call("getMe"); }
    catch (e) { report({ status: "error", source: conf.source, error: e.code === 401 || e.code === 404 ? "Token inválido o revocado: revísalo en @BotFather" : e.message }); console.error("[bot] getMe:", e.message); if (e.code === 401 || e.code === 404) cur = { key, tg: null, bot: null, gen: my, broken: true }; return; } // token malo: no se reintenta hasta que cambie
    await tg.call("deleteWebhook", { drop_pending_updates: false }).catch(() => {}); // long polling no convive con un webhook
    const bot = createBot({ tg, api, cfg: Object.assign(brandCfg, { supportUrl: conf.support, termsUrl: conf.terms, defaultLang: norm(env.DEFAULT_LOCALE) || "es", adminIds: conf.admins }) });
    if (my !== gen) return; // llegó otra configuración mientras tanto
    cur = { key, tg, bot, gen: my };
    console.log(`[bot] @${me.username} en marcha (token del ${conf.source === "panel" ? "panel" : ".env"})`);
    report({ status: "connected", source: conf.source, me: { id: me.id, username: me.username, name: me.first_name } });
    cur.me = me;
    // Botón «Menú», textos del perfil y, si cambiaron en el panel, nombre y foto (en segundo plano; no detiene el bot).
    applyProfile(cur).catch((e) => console.error("[bot] perfil:", e.message));
    run();
  }
  // Perfil del bot: descripciones y comandos siempre (con lo editado en el panel encima); nombre y foto solo si cambiaron.
  async function applyProfile(c, { force = false } = {}) {
    if (!c || !c.tg || !c.me) return;
    const menu = require("./menu"), defaultLang = norm(env.DEFAULT_LOCALE) || "ru";
    let p = { profile: {}, version: 0, applied: null };
    try { p = await api.botProfile("telegram"); } catch (e) { console.error("[bot] perfil (backend):", e.message); }
    const r = await menu.setupMenu(c.tg, { brand: brandCfg.brandName, defaultLang, about: (p.profile && p.profile.about) || {}, short: (p.profile && p.profile.short) || {} });
    console.log(`[bot] menú y descripción: ${r.ok} ok, ${r.failed} con error`);
    const id = await menu.applyIdentity(c.tg, api, p, { defaultLang, force, account: c.me.username });
    if (id) {
      await api.botProfileApplied({ channel: "telegram", version: p.version, account: c.me.username, ok: id.ok && !r.failed, errors: id.errors, photo: id.photo, names: id.names }).catch(() => {});
      console.log(`[bot] perfil v${p.version}: ${id.ok ? "aplicado" : `con errores: ${id.errors.join("; ")}`}`);
    }
  }
  let starting = Promise.resolve();
  const restart = (force = false) => (starting = starting.then(async () => { if (force) cur = null; await start(); }).catch((e) => console.error("[bot] arranque:", e.message)));

  process.on("SIGTERM", () => { stop = true; }); process.on("SIGINT", () => { stop = true; });
  // Entrega de la cola: al instante cuando el backend avisa, y cada 15 s de respaldo. Nunca dos a la vez;
  // si llega un aviso durante una entrega, o el lote vino lleno (20), se repasa otra vez enseguida.
  let busy = false, again = false;
  const run = async () => {
    if (!cur || !cur.bot) return;
    if (busy) { again = true; return; }
    busy = true;
    try { let n; do { again = false; n = await cur.bot.pump(); } while (cur && cur.bot && (again || n >= 20)); } catch (e) { console.error("[bot] avisos:", e.message); } finally { busy = false; }
  };
  setInterval(run, 15000);
  setInterval(() => restart(), 5 * 60e3); // por si se perdió un aviso de cambio
  listenBackend({ baseUrl: BASE, serviceKey: env.BOT_API_KEY, onEvent: (ev) => {
    if (ev.type === "open") restart().then(run);
    else if (ev.type === "outbox" && (!ev.channel || ev.channel === "telegram")) run();
    else if (ev.type === "tg_config") restart();
    else if (ev.type === "tg_cmd" && ev.cmd === "restart") restart(true);
    else if (ev.type === "bot_profile") applyProfile(cur, { force: true }).catch((e) => console.error("[bot] perfil:", e.message));
  } });
  await restart();

  let offset = 0, backoff = 1000, polled = null;
  while (!stop) {
    const c = cur;
    if (!c || !c.tg) { await sleep(3000); continue; }
    if (polled !== c.tg) { polled = c.tg; offset = 0; } // otro bot (token nuevo): sus actualizaciones empiezan de cero
    try {
      const ups = await c.tg.getUpdates(offset, 30); backoff = 1000;
      if (c !== cur) continue; // cambió el token: las actualizaciones viejas se descartan
      for (const u of ups) { offset = u.update_id + 1; await c.bot.handleUpdate(u); }
    } catch (e) {
      if (c !== cur) continue;
      console.error("[bot]", e.message);
      if (e.code === 401) { report({ status: "error", error: "Token inválido o revocado: revísalo en @BotFather" }); cur = { ...c, tg: null, bot: null, broken: true }; continue; }
      if (e.code === 409) report({ status: "error", error: "Otro proceso está usando este mismo bot (getUpdates en conflicto)" });
      await sleep(backoff); backoff = Math.min(backoff * 2, 30000);
    }
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
