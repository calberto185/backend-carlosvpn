const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const countries = require("../src/admin/countries");
const methods = require("../src/payments/methods");
const rolesSvc = require("../src/auth/roles");
const { createApi } = require("../src/bots/telegram/backend");
const { createBot } = require("../src/bots/telegram/bot");
const { createTg } = require("../src/bots/telegram/tg");
const { S, LANGS } = require("../src/bots/telegram/strings");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), paymentHoldHours: 24, serviceKey: SVC, graceDays: 3, notifyDays: [3, 2, 1, -1, -2, -3], smtp: {} };

async function boot(t, botCfg = {}) {
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual", en: "Monthly" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "PE", amount: 18, currency: "PEN" }] });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321" }, instructions: { es: "Envía al número." }, countries: ["PE"], active: true });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = createApi({ baseUrl: base, serviceKey: SVC });
  const out = []; // lo que el bot "envía" a Telegram
  const tg = { sendMessage: async (chat, text, o = {}) => { if (tg.fail) throw tg.fail; out.push({ chat, text, rows: o.rows || [] }); return {}; }, answerCallback: async () => {}, copyMessage: async (...a) => { out.push({ copy: a }); } };
  const bot = createBot({ tg, api, cfg: { ...CFG, defaultLang: "es", ...botCfg } });
  const U = { id: 111, first_name: "Juan", language_code: "es" };
  let n = 0;
  const say = (text, extra = {}) => bot.handleUpdate({ update_id: ++n, message: { message_id: n, chat: { id: 111, type: "private" }, from: U, text, ...extra } });
  const tap = (data) => bot.handleUpdate({ update_id: ++n, callback_query: { id: String(n), from: U, data, message: { chat: { id: 111, type: "private" }, message_id: 1 } } });
  const last = () => out[out.length - 1];
  const buttons = () => last().rows.flat().map((b) => b.callback_data || b.url);
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const adm = async () => (await (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json()).token;
  return { db, bot, tg, out, say, tap, last, buttons, call, adm, api };
}

test("cadenas del bot: los 7 idiomas tienen las mismas claves y ninguna variable rota", () => {
  const keys = Object.keys(S.es).sort();
  for (const l of LANGS) {
    assert.deepEqual(Object.keys(S[l]).sort(), keys, l);
    for (const [k, v] of Object.entries(S[l])) assert.equal((v.match(/\{[a-z]+\}/g) || []).sort().join(), (S.es[k].match(/\{[a-z]+\}/g) || []).sort().join(), `${l}.${k} variables`);
  }
});

test("compra completa por Telegram: país → plan → método → orden → 'ya pagué' → admin confirma → el aviso con el enlace sale por la cola", async (t) => {
  const s = await boot(t);
  await s.say("/start"); assert.ok(s.buttons().includes("m:buy"));
  await s.tap("m:buy"); assert.ok(s.buttons().includes("c:PE"), "ofrece países");
  await s.tap("c:PE"); assert.ok(s.buttons().includes("p:mensual")); assert.match(s.last().rows[0][0].text, /18 PEN/);
  await s.tap("p:mensual"); assert.ok(s.buttons().includes("y:yape"));
  await s.tap("y:yape"); // sin suscripciones previas → crea la orden directo
  assert.match(s.last().text, /18 PEN/); assert.match(s.last().text, /987654321/);
  const orderId = (await s.db.collection("payments").find({}).toArray())[0].id;
  assert.equal((await s.db.collection("payments").find({}).toArray())[0].source, "telegram");
  await s.tap(`paid:${orderId}`); assert.match(s.last().text, /operación/);
  await s.say("OP-123456");
  assert.match(s.last().text, /Recibido/);
  const p = await s.db.collection("payments").findOne({ id: orderId }); assert.equal(p.state, "verifying"); assert.equal(p.reference, "OP-123456");
  await s.tap(`st:${orderId}`); assert.match(s.last().text, /Verificando/);
  await s.call(`/api/payments/${orderId}/confirm`, { method: "POST", token: await s.adm() });
  const before = s.out.length;
  assert.equal(await s.bot.pump(), 1);
  assert.equal(s.out.length, before + 1); assert.match(s.last().text, /pago confirmado/); assert.match(s.last().text, /\/s\//);
  assert.equal(s.last().chat, "111");
  assert.equal(await s.bot.pump(), 0, "ya confirmado, no se repite");
  assert.equal((await s.db.collection("outbox").find({}).toArray())[0].state, "sent");
  // ya tiene suscripción: "Mis suscripciones" y su enlace
  await s.tap("m:subs"); assert.match(s.last().text, /activa/); const ln = s.buttons().find((b) => b.startsWith("ln:"));
  await s.tap(ln); assert.match(s.last().text, /\/s\//);
});

test("con una suscripción previa ofrece mantener / reemplazar / adicional y manda el modo al backend", async (t) => {
  const s = await boot(t);
  const buy = async () => { await s.tap("m:buy"); if (s.buttons().includes("c:PE")) await s.tap("c:PE"); await s.tap("p:mensual"); await s.tap("y:yape"); };
  await buy(); const id1 = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.call(`/api/payments/${id1}/confirm`, { method: "POST", token: await s.adm() });
  await buy(); assert.deepEqual(s.buttons().filter((b) => b.startsWith("r:")), ["r:keep", "r:replace", "r:new"]);
  await s.tap("r:keep"); // una sola suscripción: no pregunta cuál
  const keep = (await s.db.collection("payments").find({}).toArray())[1];
  assert.equal(keep.renew_mode, "keep"); assert.ok(keep.subscription_id);
  await buy(); await s.tap("r:replace");
  assert.equal((await s.db.collection("payments").find({}).toArray())[2].renew_mode, "replace");
  await buy(); await s.tap("r:new");
  assert.equal((await s.db.collection("payments").find({}).toArray())[3].renew_mode, "new");
});

test("seguridad y robustez: no cae ante errores, solo chats privados, enlace solo propio, país inválido, foto sin admin", async (t) => {
  const s = await boot(t);
  await s.bot.handleUpdate({ update_id: 1, message: { chat: { id: -5, type: "group" }, from: { id: 9 }, text: "/start" } });
  assert.equal(s.out.length, 0, "ignora grupos");
  await s.tap("ln:no-existe"); assert.match(s.last().text, /Algo salió mal/);
  await s.tap("p:mensual"); assert.ok(s.buttons().includes("m:buy"), "sin contexto vuelve al menú");
  await s.tap("m:buy"); await s.say("zz"); assert.match(s.last().text, /no está disponible/);
  await s.say("pe"); assert.ok(s.buttons().includes("p:mensual"), "acepta el código escrito");
  await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.tap(`paid:${id}`); await s.say("", { photo: [{}] });
  assert.match(s.last().text, /texto/, "sin chat de admin no se puede aceptar solo una foto");
});

test("capturas: con TELEGRAM_ADMIN_CHAT_ID se copian al admin y la orden pasa a verificación", async (t) => {
  const s = await boot(t, { adminChatId: "777" });
  await s.tap("m:buy"); await s.tap("c:PE"); await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.tap(`paid:${id}`); await s.say("", { photo: [{}], message_id: 55 });
  assert.ok(s.out.some((o) => o.copy && o.copy[0] === "777"));
  assert.equal((await s.db.collection("payments").findOne({ id })).state, "verifying");
});

test("cola de avisos: bloqueado por el usuario = permanente; error temporal = reintento", async (t) => {
  const s = await boot(t);
  const mk = async (k) => s.db.collection("outbox").insertOne({ id: "o" + k, key: "k" + k, channel: "telegram", to: "111", lang: "es", text: "hola", state: "pending", attempts: 0, createdAt: new Date(Date.now() - k) });
  await mk(1);
  s.tg.fail = Object.assign(new Error("403 bot was blocked"), { blocked: true });
  assert.equal(await s.bot.pump(), 0); assert.equal((await s.db.collection("outbox").findOne({ id: "o1" })).state, "failed");
  await mk(2); s.tg.fail = new Error("timeout");
  assert.equal(await s.bot.pump(), 0); assert.equal((await s.db.collection("outbox").findOne({ id: "o2" })).state, "pending");
  s.tg.fail = null; assert.equal(await s.bot.pump(), 1); assert.equal((await s.db.collection("outbox").findOne({ id: "o2" })).state, "sent");
});

test("cliente de Telegram: el token no aparece en los errores y 403 se marca como bloqueado", async () => {
  const f = async () => new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }), { status: 403 });
  const tg = createTg({ token: "123:SECRETO", fetchImpl: f });
  await assert.rejects(tg.sendMessage(1, "x"), (e) => e.blocked === true && !e.message.includes("SECRETO"));
  const down = createTg({ token: "123:SECRETO", fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND api.telegram.org/bot123:SECRETO"); } });
  await assert.rejects(down.call("getMe"), (e) => !e.message.includes("SECRETO"));
});
