const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const camps = require("../src/campaigns");
const { createApi } = require("../src/bots/telegram/backend");
const { createBot } = require("../src/bots/telegram/bot");

const SVC = "s".repeat(40), PW = "una-clave-larga-123", DAY = 86400e3;
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", shopUrl: "https://vpnshop.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: SVC, graceDays: 3,
    smtp: { host: "smtp.test", port: 587, from: "no-reply@carlosvm.me" }, adminTelegramIds: ["900001"], adminEmails: ["yo@carlosvm.me"], adminWhatsapp: [], waBotEnabled: false };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "ayuda@test.com", password: PW, role: "assistant" });
  const now = Date.now(), reg = new Date(now - 30 * DAY);
  const C = (id, x) => db.collection("clients").insertOne({ id, name: id, state: "activo", registered_at: reg, lang: "es", country: "PE", source: "telegram", email: "", whatsapp: "", telegram_id: null, ...x });
  await C("ana", { name: "Ana López", telegram_id: 111, email: "ana@x.com", lang: "ru", country: "RU" });
  await C("beto", { name: "Beto", telegram_id: 222 });
  await C("caro", { name: "Caro", email: "caro@x.com" });
  await C("dani", { name: "Dani", telegram_id: 444, marketing_opt_out: true });
  await C("eva", { name: "Eva", telegram_id: 555, state: "bloqueado" });
  await C("fede", { name: "Fede", whatsapp: "+51911111111" }); // solo WhatsApp y el bot de WhatsApp está apagado
  const S = (client_id, days, status = "active") => db.collection("subscriptions").insertOne({ id: `s-${client_id}`, client_id, status, expires_at: new Date(now + days * DAY), sub_token: `tok-${client_id}` });
  await S("ana", 20); await S("beto", -10); await S("caro", -60);
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, redirect: "manual", headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { cfg, db, call, base, adm: await login("admin@test.com"), help: await login("ayuda@test.com") };
}

test("campañas: grupos, idiomas, canales, baja, prueba, envío único y cancelar", async (t) => {
  const s = await boot(t);
  let r = await s.call("/api/campaigns", { method: "POST", token: s.adm, body: { name: "Vuelve", segment: { status: "expired", expired_within_days: 30 }, channels: ["telegram", "email"], messages: { es: { text: "Hola {name}, vuelve con 20% de descuento", subject: "Te extrañamos" } } } });
  const c = await r.json(); assert.equal(r.status, 200, JSON.stringify(c));
  let p = await (await s.call(`/api/campaigns/${c.id}/preview`, { method: "POST", token: s.adm })).json();
  assert.equal(p.reachable, 1, "solo Beto venció hace menos de 30 días"); assert.deepEqual(p.sample.map((x) => x.name), ["Beto"]);
  // todos: Ana (ru, sin texto ru → es), Beto, Caro; Dani se dio de baja; Eva bloqueada; Fede sin canal disponible
  await s.call(`/api/campaigns/${c.id}`, { method: "PUT", token: s.adm, body: { segment: { status: "all" } } });
  p = await (await s.call(`/api/campaigns/${c.id}/preview`, { method: "POST", token: s.adm })).json();
  assert.equal(p.reachable, 3); assert.equal(p.optout, 1); assert.equal(p.unreachable, 1); assert.deepEqual(p.by_channel, { telegram: 2, whatsapp: 0, email: 1 });
  // prueba a los admins
  r = await s.call(`/api/campaigns/${c.id}/test`, { method: "POST", token: s.adm }); assert.equal((await r.json()).queued, 2, "Telegram del admin + su correo");
  // envío
  r = await s.call(`/api/campaigns/${c.id}/send`, { method: "POST", token: s.adm }); const sent = await r.json();
  assert.equal(sent.state, "sent"); assert.equal(sent.targets, 3);
  const items = await s.db.collection("outbox").find({ campaign_id: c.id }).toArray();
  const ana = items.find((x) => x.client_id === "ana");
  assert.equal(ana.channel, "telegram", "modo «primero disponible»: solo por Telegram"); assert.equal(ana.text, "Hola Ana, vuelve con 20% de descuento");
  const caro = items.find((x) => x.client_id === "caro"); assert.equal(caro.channel, "email"); assert.match(caro.meta.unsub, /unsubscribe\?c=caro&t=/); assert.equal(caro.html, null, "la plantilla de marca se pone al enviar"); assert.equal(caro.subject, "Te extrañamos");
  assert.equal((await s.call(`/api/campaigns/${c.id}/send`, { method: "POST", token: s.adm })).status, 400, "no se envía dos veces");
  assert.equal((await s.call(`/api/campaigns/${c.id}`, { method: "PUT", token: s.adm, body: { name: "x" } })).status, 400);
  r = await s.call(`/api/campaigns/${c.id}/cancel`, { method: "POST", token: s.adm }); const can = await r.json();
  assert.equal(can.state, "cancelled"); assert.equal(can.delivery.expired, 3, "lo pendiente ya no sale");
  // duplicar y programar
  const dup = await (await s.call(`/api/campaigns/${c.id}/duplicate`, { method: "POST", token: s.adm })).json();
  r = await s.call(`/api/campaigns/${dup.id}`, { method: "PUT", token: s.adm, body: { scheduled_at: new Date(Date.now() + 3600e3).toISOString() } });
  assert.equal((await r.json()).state, "scheduled");
  assert.equal(await camps.runDue(s.db, s.cfg), 0);
  assert.equal(await camps.runDue(s.db, s.cfg, { now: Date.now() + 2 * 3600e3 }), 1);
  assert.equal((await camps.get(s.db, dup.id)).state, "sent");
  // el asistente no tiene campañas
  assert.equal((await s.call("/api/campaigns", { token: s.help })).status, 403);
});

test("baja de promociones: enlace del correo (firmado) y botón del bot", async (t) => {
  const s = await boot(t);
  const url = new URL(camps.unsubUrl(s.cfg, "caro"));
  assert.equal(url.origin, "https://mivpn.carlosvm.me");
  assert.equal((await s.call(`/api/portal/unsubscribe?c=caro&t=falso`)).status, 400);
  let r = await s.call(`/api/portal/unsubscribe${url.search}`, { method: "POST" }); // baja en un clic (sin CSRF)
  assert.equal(r.status, 200); assert.match(await r.text(), /Listo/);
  assert.equal((await s.db.collection("clients").findOne({ id: "caro" })).marketing_opt_out, true);
  // bot de Telegram: la promo lleva el botón y al tocarlo se da de baja
  const out = [];
  const tg = { sendMessage: async (chat, text, o = {}) => { out.push({ chat, text, rows: o.rows || [] }); return {}; }, answerCallback: async () => {}, clearButtons: async () => {} };
  const api = createApi({ baseUrl: s.base, serviceKey: SVC });
  const bot = createBot({ tg, api, cfg: { ...s.cfg, defaultLang: "es", adminIds: [] } });
  const c = await camps.create(s.db, { name: "Promo", segment: { status: "active" }, channels: ["telegram"], messages: { es: { text: "Oferta" } } });
  await camps.launch(s.db, s.cfg, c.id);
  await bot.pump();
  const msg = out.find((x) => String(x.chat) === "111"); assert.equal(msg.text, "Oferta\n\n— <i>Equipo Carlos VPN</i>", "con la firma de la marca"); assert.equal(msg.rows[0][0].callback_data, "mk:off");
  await bot.handleUpdate({ update_id: 1, callback_query: { id: "1", data: "mk:off", from: { id: 111, first_name: "Ana", language_code: "ru" }, message: { message_id: 1, chat: { id: 111, type: "private" } } } });
  assert.match(out[out.length - 1].text, /акции/); assert.equal((await s.db.collection("clients").findOne({ id: "ana" })).marketing_opt_out, true);
});

test("textos legales: ejemplo por idioma, edición en el panel y rol Asistente sin ajustes", async (t) => {
  const s = await boot(t);
  let j = await (await s.call("/api/shop/legal/terms?lang=ru")).json(); assert.equal(j.lang, "ru"); assert.match(j.body, /Условия обслуживания/); assert.match(j.body, /Carlos VPN/);
  j = await (await s.call("/api/portal/legal/privacy?lang=zh")).json(); assert.equal(j.lang, "en", "sin texto en chino: inglés");
  assert.equal((await s.call("/api/shop/legal/otro")).status, 404);
  let r = await s.call("/api/legal-admin", { method: "PUT", token: s.adm, body: { docs: { refunds: { es: "# Reembolsos\n\nHasta **7 días**. {brand}" } } } }); assert.equal(r.status, 200);
  j = await (await s.call("/api/shop/legal/refunds?lang=es")).json(); assert.equal(j.body, "# Reembolsos\n\nHasta **7 días**. Carlos VPN"); assert.equal(j.updated, new Date().toISOString().slice(0, 10));
  assert.equal((await s.call("/api/legal-admin", { method: "PUT", token: s.adm, body: { docs: { refunds: { es: "<script>x</script>" } } } })).status, 400);
  // el Asistente: pagos, clientes, mensajes sí; claves, ajustes y legal no
  for (const [path, code] of [["/api/clients", 200], ["/api/payments", 200], ["/api/calendar", 200], ["/api/monitor", 200], ["/api/telegram-admin", 403], ["/api/email-admin", 403], ["/api/whatsapp-admin", 403], ["/api/legal-admin", 403], ["/api/users", 403], ["/api/roles", 403]]) {
    assert.equal((await s.call(path, { token: s.help })).status, code, path);
  }
});
