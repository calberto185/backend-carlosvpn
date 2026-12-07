// Acceso del cliente (regenerar, QR, mensaje y envío) y ⚡ Auto en el panel.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const clients = require("../src/admin/clients");
const settings = require("../src/admin/settings");
const access = require("../src/admin/access");
const notify = require("../src/notify/service");
const { dispatchEmail } = require("../src/notify/email");
const { createRepo } = require("../src/repo");
const { createBot } = require("../src/bots/telegram/bot");
const { buildSubscription } = require("../src/aggregator/service");
const rolesSvc = require("../src/auth/roles");

const PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "https://t.me/soporte", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32), graceDays: 3, allowInsecurePanelUrls: true, smtp: {} };

async function boot(t, cfg = CFG) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "soporte@test.com", password: PW, role: "support" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, cfg, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const login = async (email) => (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json.token;
  const sub = (await remna.provisionFromPlan(db, cfg, { plan_id: "mensual", label: "Ana iPhone", language: "ru" }, { publicBaseUrl: cfg.publicBaseUrl })).doc;
  const c = await clients.createClient(db, { name: "Ана", telegram_id: 555, whatsapp: "+7 (912) 345-67-89", email: "ana@test.ru" });
  await clients.linkSubscription(db, c.id, sub.id);
  return { db, stub, call, adm: await login("admin@test.com"), sup: await login("soporte@test.com"), sub, client: c };
}

test("mensaje de acceso: nombre de Ajustes, apps de Happ, pasos, enlace y QR; en el idioma del cliente", async (t) => {
  const s = await boot(t);
  await settings.updateGeneral(s.db, { sub_title: "SVION | СВИОН", apps: { android_apk: "-", windows: "https://example.com/happ.exe" } });
  const r = await s.call(`/api/subscriptions/${s.sub.id}/access`, { token: s.adm });
  assert.equal(r.status, 200);
  const url = `https://vpn.carlosvm.me/s/${s.sub.sub_token}`;
  assert.equal(r.json.url, url); assert.equal(r.json.lang, "ru");
  assert.match(r.json.qr, /^data:image\/png;base64,/);
  const txt = r.json.message.text;
  assert.match(txt, /^СВИОН — доступ/); assert.ok(txt.includes(url)); assert.ok(txt.includes(`/apps#s=${s.sub.sub_token}`), "un solo enlace: la página de apps del portal");
  assert.ok(!txt.includes(settings.DEFAULT_APPS.ios) && !txt.includes("Happ.apk"), "ya no lleva la lista de descargas");
  assert.ok(txt.includes("https://t.me/soporte"));
  assert.equal(r.json.channels.telegram.ok, true); assert.equal(r.json.channels.email.reason, "no_smtp");
  assert.match(r.json.channels.whatsapp.url, /^https:\/\/wa\.me\/79123456789\?text=/);
  const es = await s.call(`/api/subscriptions/${s.sub.id}/access?lang=es`, { token: s.adm });
  assert.match(es.json.message.text, /^SVION — acceso a tu VPN/);
  assert.ok((await s.db.collection("audit_log").find({ action: "subscription_view_link" }).toArray()).length >= 1, "ver el enlace queda registrado");
});

test("regenerar: nuevo enlace, credenciales nuevas en el panel, el viejo dice 'tu enlace cambió' y se descartan avisos con el viejo", async (t) => {
  const s = await boot(t);
  const old = s.sub.sub_token;
  await s.db.collection("outbox").insertOne({ id: "o1", key: "k1", kind: "order_delivered", channel: "telegram", to: "555", sub_id: s.sub.id, state: "pending", attempts: 0, text: old, createdAt: new Date() });
  assert.equal((await s.call(`/api/subscriptions/${s.sub.id}/regenerate`, { method: "POST", token: s.sup })).status, 403, "soporte no puede");
  const r = await s.call(`/api/subscriptions/${s.sub.id}/regenerate`, { method: "POST", token: s.adm });
  assert.equal(r.status, 200);
  const doc = await s.db.collection("subscriptions").findOne({ id: s.sub.id });
  assert.notEqual(doc.sub_token, old); assert.deepEqual(doc.old_tokens, [old]);
  assert.equal(r.json.subscription.url, `https://vpn.carlosvm.me/s/${doc.sub_token}`);
  assert.deepEqual(r.json.panel_sync.map((x) => [x.panel_id, x.ok]), [["rw1", true]]);
  assert.ok(s.stub.log.some((l) => /\/actions\/revoke$/.test(l.url)), "credenciales del panel revocadas");
  assert.match(doc.accounts[0].short_uuid, /^nuevoShort/);
  assert.equal((await s.db.collection("outbox").findOne({ id: "o1" })).state, "expired");
  const repo = createRepo(s.db);
  assert.equal((await repo.getByToken(old)).sub.status, "revoked", "el enlace viejo responde como revocado");
  assert.equal((await repo.getByToken(doc.sub_token)).sub.status, "active");
  const v = await buildSubscription({ token: old, userAgent: "Happ/3.0", headers: {}, query: {}, repo, providers: { get: () => null }, cfg: { ...CFG, expiredResponse: "notice" } });
  assert.equal(v.headers["x-sub-status"], "revoked");
  // Otra vez: el historial guarda los anteriores
  await s.call(`/api/subscriptions/${s.sub.id}/regenerate`, { method: "POST", token: s.adm });
  assert.equal((await s.db.collection("subscriptions").findOne({ id: s.sub.id })).old_tokens.length, 2);
});

test("enviar: Telegram se encola con el QR, el bot manda texto y foto; WhatsApp da wa.me; correo sin SMTP falla claro", async (t) => {
  const s = await boot(t);
  const r = await s.call(`/api/subscriptions/${s.sub.id}/send`, { method: "POST", token: s.adm, body: { channel: "telegram" } });
  assert.equal(r.status, 200); assert.ok(r.json.queued);
  assert.equal((await s.call(`/api/subscriptions/${s.sub.id}/send`, { method: "POST", token: s.adm, body: { channel: "telegram" } })).status, 400, "no se duplica mientras está pendiente");
  const wa = await s.call(`/api/subscriptions/${s.sub.id}/send`, { method: "POST", token: s.adm, body: { channel: "whatsapp", lang: "es" } });
  assert.match(wa.json.wa_url, /^https:\/\/wa\.me\/79123456789\?text=SVION|^https:\/\/wa\.me\/79123456789\?text=Carlos/);
  const em = await s.call(`/api/subscriptions/${s.sub.id}/send`, { method: "POST", token: s.adm, body: { channel: "email" } });
  assert.equal(em.status, 400); assert.match(em.json.message, /SMTP/);
  assert.equal((await s.call(`/api/subscriptions/${s.sub.id}/send`, { method: "POST", token: s.adm, body: { channel: "sms" } })).status, 400);

  // El bot entrega: texto con pasos y enlace, luego la foto del QR con el enlace como pie
  const out = [];
  const tg = { sendMessage: async (chat, text) => { out.push({ chat, text }); }, sendPhoto: async (chat, buf, caption) => { out.push({ chat, photo: buf, caption }); } };
  const api = { claim: async (ch) => ({ items: await notify.claim(s.db, { channel: ch }) }), ack: (id, b) => notify.ack(s.db, id, b) };
  const bot = createBot({ tg, api, cfg: { ...CFG, defaultLang: "es", adminIds: [] } });
  assert.equal(await bot.pump(), 1);
  const url = `https://vpn.carlosvm.me/s/${s.sub.sub_token}`;
  assert.equal(out[0].chat, "555"); assert.ok(out[0].text.includes(url)); assert.match(out[0].text, /\/apps#s=/);
  assert.ok(Buffer.isBuffer(out[1].photo) && out[1].photo.length > 100); assert.equal(out[1].caption, url);
  assert.equal((await s.db.collection("outbox").findOne({ id: r.json.queued })).state, "sent");
});

test("correo de acceso: HTML con el QR incrustado (cid:qr)", async (t) => {
  const cfg = { ...CFG, smtp: { host: "smtp.test", from: "vpn@test.com", port: 587 } };
  const s = await boot(t, cfg);
  const r = await s.call(`/api/subscriptions/${s.sub.id}/send`, { method: "POST", token: s.adm, body: { channel: "email", lang: "en" } });
  assert.equal(r.status, 200);
  const sent = [];
  const res = await dispatchEmail(s.db, cfg, { transport: { sendMail: async (m) => { sent.push(m); } } });
  assert.equal(res.sent, 1);
  assert.equal(sent[0].to, "ana@test.ru"); assert.match(sent[0].subject, /your VPN access/);
  assert.match(sent[0].html, /cid:qr/); assert.equal(sent[0].attachments[0].cid, "qr"); assert.ok(sent[0].attachments[0].content.length > 100);
  assert.ok(sent[0].text.includes(s.sub.sub_token));
});

test("mensaje por defecto de la suscripción lleva su nombre", () => {
  const d = settings.defaults(CFG, { sub_title: "SVION | СВИОН" });
  assert.equal(d.announce.es, "Gracias por elegir SVION. ¿Necesitas ayuda? Toca el icono de soporte.");
  assert.match(d.announce.ru, /^Спасибо, что выбрали СВИОН\./);
  assert.match(settings.defaults(CFG).announce.en, /Carlos VPN/, "sin nombre guardado usa el del entorno");
  assert.equal(settings.brandFor("SVION", "ru"), "SVION");
});

test("⚡ Auto: pool por etiqueta, aplicar crea plantilla y host Auto primero; repetir no cambia nada", async (t) => {
  const s = await boot(t);
  let st = await s.call("/api/remna/auto?panel=rw1", { token: s.adm });
  assert.equal(st.status, 200); assert.equal(st.json.ready, false); assert.equal(st.json.pool_count, 0);
  assert.equal((await s.call("/api/remna/auto/apply?panel=rw1", { method: "POST", token: s.adm })).status, 400, "sin pool no se aplica");
  for (const h of ["h1", "h2"]) assert.equal((await s.call("/api/remna/auto/pool?panel=rw1", { method: "POST", token: s.adm, body: { host: h, on: true } })).status, 200);
  assert.deepEqual(s.stub.hosts.find((h) => h.uuid === "h2").tags, ["DE", "POOL"], "conserva sus otras etiquetas");
  const a = await s.call("/api/remna/auto/apply?panel=rw1", { method: "POST", token: s.adm });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.deepEqual(a.json.steps, ["template_created", "template_updated", "auto_created", "auto_updated", "reordered"]);
  assert.equal(a.json.ready, true); assert.equal(a.json.auto.first, true);
  const auto = s.stub.hosts[0];
  assert.equal(auto.remark, "⚡ Auto"); assert.deepEqual(auto.tags, ["AUTO"]); assert.equal(auto.xrayJsonTemplateUuid, s.stub.templates[0].uuid);
  assert.ok(auto.excludeFromSubscriptionTypes.includes("MIHOMO") && !auto.excludeFromSubscriptionTypes.includes("XRAY_JSON"));
  assert.equal(s.stub.templates[0].templateJson.remnawave.injectHosts[0].selector.pattern, "^POOL$");
  const again = await s.call("/api/remna/auto/apply?panel=rw1", { method: "POST", token: s.adm });
  assert.deepEqual(again.json.steps, [], "idempotente");
  assert.equal((await s.call("/api/remna/auto/pool?panel=rw1", { method: "POST", token: s.adm, body: { host: auto.uuid, on: true } })).status, 400, "el Auto no entra al pool");
  st = await s.call("/api/remna/auto?panel=rw1", { token: s.sup });
  assert.equal(st.status, 403, "soporte no ve Remnawave");
});
