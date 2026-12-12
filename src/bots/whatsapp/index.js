// Arranque del bot de WhatsApp (proceso aparte, servicio bot-whatsapp). Toda la configuración se hace en el panel
// (Ajustes → WhatsApp): modo QR o API oficial, claves y números de los admins. Aquí solo hace falta:
//   BACKEND_URL (http://backend:3000)   BOT_API_KEY (clave de servicio)   WA_SESSION_DIR (/data/wa_session, volumen)
//   BRAND_NAME, BRAND_NAME_RU, SUPPORT_URL, DEFAULT_LOCALE (opcionales, como el bot de Telegram)
// Reutiliza la lógica del bot de Telegram (menús, registro, compras, Mi VPN, soporte, funciones de admin) con un
// transporte que la traduce a WhatsApp.
const WebSocket = require("ws");
const { createBot } = require("../telegram/bot");
const { norm } = require("../telegram/strings");
const { createWaApi } = require("./api");
const { createTransport } = require("./transport");
const { createCloud } = require("./cloud");

const env = process.env;
const log = console;
const BASE = env.BACKEND_URL || "http://backend:3000";
const SESSION_DIR = env.WA_SESSION_DIR || "/data/wa_session";

// Avisos del backend en tiempo real (cola, cambios de configuración, órdenes y mensajes entrantes de la API oficial).
function listenBackend({ serviceKey, onEvent }) {
  const url = BASE.replace(/^http/, "ws").replace(/\/+$/, "") + "/api/ws";
  let delay = 1000, ws = null;
  const connect = () => {
    ws = new WebSocket(url, { headers: { "x-service-key": serviceKey }, handshakeTimeout: 10000, maxPayload: 64 * 1024 });
    let alive = true;
    const beat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; }, 75000);
    ws.on("ping", () => { alive = true; });
    ws.on("open", () => { delay = 1000; log.log("[wa] tiempo real conectado"); onEvent({ type: "open" }); });
    ws.on("message", (raw) => { try { onEvent(JSON.parse(String(raw))); } catch { /* ignorar */ } });
    ws.on("error", (e) => log.error("[wa] tiempo real:", e.message));
    ws.on("close", () => { clearInterval(beat); setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); });
  };
  connect();
}

async function main() {
  if (!env.BOT_API_KEY) { log.error("[wa] falta BOT_API_KEY"); process.exit(1); }
  const api = createWaApi({ baseUrl: BASE, serviceKey: env.BOT_API_KEY });
  const baseCfg = { channel: "whatsapp", brandName: env.BRAND_NAME || "Carlos VPN", brandNameRu: env.BRAND_NAME_RU || "КарлосВПН", supportUrl: /^https?:\/\/\S+$/.test(env.SUPPORT_URL || "") ? env.SUPPORT_URL : "", defaultLang: norm(env.DEFAULT_LOCALE) || "es" };

  let cur = null; // { key, conf, adapter, bot, botCfg, transport }
  // Nombre de la marca (panel → Marca): cambia en caliente, no reinicia la sesión de WhatsApp.
  const setBrand = (b) => { if (b && b.name) { baseCfg.brandName = b.name; baseCfg.brandNameRu = b.name_ru || b.name; } };
  const confKey = (c) => JSON.stringify({ ...c, brand: undefined });
  let last = { status: "off" };
  const report = (st) => { last = { ...st, provider: cur ? cur.conf.provider : "" }; api.waState(last).catch((e) => log.error("[wa] estado:", e.message)); };
  setInterval(() => api.waState(last).catch(() => {}), 60000); // latido: el panel sabe que el proceso está vivo

  async function stop() {
    if (!cur) return;
    const c = cur; cur = null;
    try { if (c.adapter && c.adapter.stop) await c.adapter.stop(); } catch (e) { log.error("[wa] parar:", e.message); }
  }
  async function start(conf) {
    const transport = createTransport({ defaultLang: baseCfg.defaultLang, log, greetings: conf.greetings || [] });
    // API oficial: una promoción solo puede ir dentro de la ventana de 24 h (fuera de ella haría falta una plantilla de
    // marketing aprobada); las que no caben se descartan con el motivo, sin intentar.
    const botApi = conf.provider !== "cloud" ? api : { ...api, claim: async (ch, n) => {
      const r = await api.claim(ch, n), keep = [];
      for (const it of r.items) {
        if (it.kind === "promo" && !(it.meta && it.meta.test) && !(await api.waWindow(it.to).catch(() => false))) {
          await api.ack(it.id, { ok: false, permanent: true, error: "Fuera de la ventana de 24 h: por la API oficial las promociones necesitan una plantilla de marketing" }).catch(() => {});
          continue;
        }
        keep.push(it);
      }
      return { items: keep };
    } };
    const botCfg = { ...baseCfg, adminIds: conf.admins || [], supportUrl: conf.support_url || baseCfg.supportUrl, termsUrl: conf.terms_url || "" };
    const bot = createBot({ tg: transport.tg, api: botApi, cfg: botCfg, hooks: {
      // Foto o PDF que el cliente manda como comprobante: se baja de WhatsApp y se guarda en la orden.
      proof: async (m, orderId) => { const buf = await m.wa_media.fetch(); await api.uploadProof(orderId, m.chat.id, buf, m.wa_media.mime); },
    } });
    transport.onUpdate = (u) => bot.handleUpdate(u);
    const me = { key: confKey(conf), conf, transport, bot, botCfg, adapter: null };
    cur = me;
    if (conf.provider === "cloud") {
      const c = conf.cloud || {};
      const adapter = createCloud({ phoneId: c.phone_number_id, token: c.access_token, version: c.api_version, template: { name: c.template_name, lang: c.template_lang }, window: (to) => api.waWindow(to) });
      adapter.ready = false;
      me.adapter = adapter; transport.adapter = adapter;
      try { const who = await adapter.check(); adapter.ready = true; report({ status: "connected", me: who }); setTimeout(() => applyProfile(), 5000); }
      catch (e) { report({ status: "error", error: e.message }); }
    } else {
      const { createBaileys } = require("./baileys");
      me.adapter = await createBaileys({ dir: SESSION_DIR, log, browserName: baseCfg.brandName,
        onState: (st) => { if (cur === me) { report(st); if (st.status === "connected") { run(); setTimeout(() => applyProfile(), 5000); } } },
        onMessage: (ev) => transport.handle(ev),
        onReceipt: (ids, status) => api.waReceipts(ids, status) });
      transport.adapter = me.adapter;
    }
    log.log(`[wa] bot en marcha (${conf.provider === "cloud" ? "API oficial" : "WhatsApp vinculado por QR"})`);
  }
  let reloading = Promise.resolve();
  const reload = () => (reloading = reloading.then(async () => {
    let conf;
    try { conf = await api.waConfig(); } catch (e) { log.error("[wa] configuración:", e.message); return; }
    setBrand(conf.brand);
    if (cur) Object.assign(cur.botCfg, { brandName: baseCfg.brandName, brandNameRu: baseCfg.brandNameRu });
    const key = confKey(conf);
    if (cur && cur.key === key) return;
    await stop();
    if (!conf.enabled) { report({ status: "off" }); log.log("[wa] desactivado en el panel"); return; }
    try { await start(conf); } catch (e) { log.error("[wa] arranque:", e.message); report({ status: "error", error: e.message }); }
  }).catch((e) => log.error("[wa]", e.message)));

  // Entrega de la cola (avisos de vencimiento, pagos, respuestas de soporte, accesos…): solo con WhatsApp conectado.
  let busy = false, again = false;
  async function run() {
    if (!cur || !cur.adapter || !cur.adapter.ready) return;
    if (busy) { again = true; return; }
    busy = true;
    try { let n; do { again = false; n = await cur.bot.pump(); } while (cur && (again || n >= 20)); } catch (e) { log.error("[wa] avisos:", e.message); } finally { busy = false; }
  }
  // Mensajes recibidos por la API oficial (llegan al webhook del backend).
  let pulling = false;
  async function pull() {
    if (!cur || cur.conf.provider !== "cloud" || !cur.adapter || pulling) return;
    pulling = true;
    try {
      for (;;) {
        const { items } = await api.waInbound(20);
        for (const it of items) {
          const m = it.msg || {}, ad = cur && cur.adapter;
          if (!ad) break;
          ad.seen(it.from); if (m.wamid) ad.markRead(m.wamid);
          const media = ["image", "document", "audio", "video", "sticker"].includes(m.type) ? { kind: m.type, mime: m.mime, filename: m.filename, caption: m.text, fetch: () => ad.download(m.media_id) } : null;
          cur.transport.handle({ from: it.from, name: it.name, text: media ? "" : m.text, reply_id: m.reply_id, media });
        }
        if (items.length < 20) break;
      }
    } catch (e) { log.error("[wa] entrantes:", e.message); } finally { pulling = false; }
  }

  // Perfil (panel → Mensajes → Perfil de los bots): se aplica lo que cambió desde la última vez, con la cuenta conectada.
  let profiling = false;
  async function applyProfile({ force = false } = {}) {
    const ad = cur && cur.adapter;
    if (!ad || !ad.ready || !ad.setProfile || profiling) return;
    profiling = true;
    try {
      const p = await api.botProfile("whatsapp");
      const pr = p.profile || {}, prev = p.applied || {}, account = String(ad.account || "");
      if (!force && prev.version === p.version && prev.account === account) return;
      let before = {}; try { before = JSON.parse(prev.names || "{}"); } catch { /* nada */ }
      const other = prev.account !== account;
      const want = { name: pr.name && (other || pr.name !== before.name) ? pr.name : null, about: pr.about !== undefined && (other || pr.about !== (before.about ?? "")) && (pr.about || before.about) ? pr.about : null,
        photo: pr.photo && (other || pr.photo !== prev.photo) ? await api.asset(p.photo_url) : null };
      if (!want.name && want.about == null && !want.photo && !force) return;
      const errors = await ad.setProfile(want);
      await api.botProfileApplied({ channel: "whatsapp", version: p.version, account, ok: !errors.length, errors, photo: want.photo && !errors.some((e) => e.startsWith("foto")) ? pr.photo : prev.photo || "",
        names: JSON.stringify({ name: errors.some((e) => e.startsWith("nombre")) ? before.name || "" : pr.name || before.name || "", about: errors.some((e) => e.startsWith("info")) ? before.about || "" : pr.about || "" }) });
      log.log(`[wa] perfil v${p.version}: ${errors.length ? `con avisos: ${errors.join("; ")}` : "aplicado"}`);
    } catch (e) { log.error("[wa] perfil:", e.message); } finally { profiling = false; }
  }
  setInterval(() => applyProfile(), 10 * 60e3); // al conectarse (o si se perdió el aviso)

  listenBackend({ serviceKey: env.BOT_API_KEY, onEvent: (ev) => {
    if (ev.type === "bot_profile") { applyProfile({ force: true }); return; }
    if (ev.type === "open") { reload().then(() => { run(); pull(); }); return; }
    if (ev.type === "outbox" && (!ev.channel || ev.channel === "whatsapp")) run();
    else if (ev.type === "wa_config") reload();
    else if (ev.type === "wa_inbound") pull();
    else if (ev.type === "wa_cmd" && cur && cur.adapter) {
      if (ev.cmd === "logout" && cur.adapter.logout) cur.adapter.logout().catch((e) => log.error("[wa] desvincular:", e.message));
      if (ev.cmd === "restart") { if (cur.adapter.restart) cur.adapter.restart().catch(() => {}); else { const c = cur; cur = null; reload(); void c; } }
    }
  } });
  setInterval(run, 20000);
  setInterval(pull, 15000);
  setInterval(reload, 5 * 60e3); // por si se perdió un aviso de cambio
  await reload();
  const bye = async () => { await stop(); process.exit(0); };
  process.on("SIGTERM", bye); process.on("SIGINT", bye);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
