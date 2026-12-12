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
const countries = require("../src/admin/countries");
const methods = require("../src/payments/methods");
const rolesSvc = require("../src/auth/roles");
const { createApi } = require("../src/bots/telegram/backend");
const { createBot } = require("../src/bots/telegram/bot");
const { createTg } = require("../src/bots/telegram/tg");
const { S, LANGS } = require("../src/bots/telegram/strings");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const BASE = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), paymentHoldHours: 24, serviceKey: SVC, graceDays: 3, notifyDays: [3, 2, 1, -1, -2, -3], smtp: {} };

async function boot(t, botCfg = {}, { admins = [], register = true } = {}) {
  const CFG = { ...BASE, adminTelegramIds: admins };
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
  const tg = { sendMessage: async (chat, text, o = {}) => { if (tg.fail) throw tg.fail; out.push({ chat, text, rows: o.rows || [], keyboard: o.keyboard || null, removeKeyboard: !!o.removeKeyboard }); return {}; }, sendPhoto: async (chat, buf, caption) => { out.push({ chat, text: caption, rows: [], photo: buf }); return {}; }, answerCallback: async () => {}, clearButtons: async () => {}, copyMessage: async (...a) => { out.push({ copy: a }); } };
  if (register) await api.register({ telegram_id: 111, telegram_username: "juanvpn", name: "Juan", country: "PE", email: "juan@test.com", lang: "es", tc: true });
  const bot = createBot({ tg, api, cfg: { ...CFG, defaultLang: "es", adminIds: admins, ...botCfg } });
  const U = { id: 111, first_name: "Juan", username: "juanvpn", language_code: "es" };
  let n = 0;
  const say = (text, extra = {}) => bot.handleUpdate({ update_id: ++n, message: { message_id: n, chat: { id: 111, type: "private" }, from: U, text, ...extra } });
  const tap = (data) => bot.handleUpdate({ update_id: ++n, callback_query: { id: String(n), from: U, data, message: { chat: { id: 111, type: "private" }, message_id: 1 } } });
  const A = { id: 900001, first_name: "Carlos" };
  const adminSay = (text) => bot.handleUpdate({ update_id: ++n, message: { message_id: n, chat: { id: A.id, type: "private" }, from: A, text } });
  const adminTap = (data, from = A) => bot.handleUpdate({ update_id: ++n, callback_query: { id: String(n), from, data, message: { chat: { id: from.id, type: "private" }, message_id: 7 } } });
  const last = () => out[out.length - 1];
  const buttons = () => last().rows.flat().map((b) => b.callback_data || b.url);
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const adm = async () => (await (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json()).token;
  return { db, bot, tg, out, say, tap, adminSay, adminTap, last, buttons, call, adm, api, cfg: CFG, stub };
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
  await s.say("/start"); assert.ok(s.last().keyboard, "el menú es un teclado fijo");
  await s.say("🌐 Ver planes"); assert.ok(s.buttons().includes("p:mensual"), "ya registrado: va directo a los planes de su país"); assert.match(s.last().rows[0][0].text, /18 PEN/);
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
  // Cliente nuevo con n.º de operación y sin alertas: acceso provisional mientras se revisa.
  assert.equal(await s.bot.pump(), 1); assert.match(s.last().text, /revisión/); assert.match(s.last().text, /acceso provisional/); assert.match(s.last().text, /\/s\//);
  await s.call(`/api/payments/${orderId}/confirm`, { method: "POST", token: await s.adm() });
  const before = s.out.length;
  assert.equal(await s.bot.pump(), 1);
  assert.equal(s.out.length, before + 1); assert.match(s.last().text, /pago confirmado/i); assert.match(s.last().text, /\/s\//);
  assert.equal(s.last().chat, "111");
  assert.equal(await s.bot.pump(), 0, "ya confirmado, no se repite");
  assert.equal((await s.db.collection("outbox").find({}).toArray())[0].state, "sent");
  // ya tiene suscripción: "Mis suscripciones" y su enlace
  await s.tap("m:subs"); assert.match(s.last().text, /activa/); const qr = s.buttons().find((b) => b.startsWith("qr:"));
  await s.tap(qr); assert.match(s.last().text, /\/s\//); assert.ok(s.last().photo && s.last().photo.length > 100, "manda el QR como imagen");
});

test("con una suscripción previa ofrece mantener / reemplazar / adicional y manda el modo al backend", async (t) => {
  const s = await boot(t);
  const buy = async () => { await s.tap("m:buy"); if (s.buttons().includes("c:PE")) await s.tap("c:PE"); await s.tap("p:mensual"); await s.tap("y:yape"); };
  await buy(); const id1 = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.call(`/api/payments/${id1}/confirm`, { method: "POST", token: await s.adm() });
  await buy(); assert.deepEqual(s.buttons().filter((b) => b.startsWith("r:")), ["r:keep", "r:replace", "r:new"]);
  await s.tap("r:keep"); // una sola suscripción: no pregunta cuál
  assert.match(s.last().text, /📅 Este pago cubre: \d{4}-\d{2}-\d{2} → \d{4}-\d{2}-\d{2} \(30 días\)/, "antes de pagar dice qué periodo cubre");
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
  await s.tap("p:mensual"); assert.ok(s.last().keyboard, "sin contexto vuelve al menú");
  await s.tap("m:buy2"); assert.ok(s.buttons().includes("c:PE"), "ofrece países"); await s.say("zz"); assert.match(s.last().text, /no está disponible/);
  await s.say("pe"); assert.ok(s.buttons().includes("p:mensual"), "acepta el código escrito");
  await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.tap(`paid:${id}`); await s.say("", { photo: [{}] });
  assert.match(s.last().text, /texto/, "sin chat de admin no se puede aceptar solo una foto");
});

test("atención de pagos: el admin recibe la captura con botones, confirma o rechaza desde Telegram y el cliente recibe su aviso", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  const order = async () => { await s.tap("m:buy"); await s.tap("c:PE"); await s.tap("p:mensual"); await s.tap("y:yape"); if (s.buttons().includes("r:new")) await s.tap("r:new"); const rows = await s.db.collection("payments").find({}).toArray(); const id = rows[rows.length - 1].id; await s.tap(`paid:${id}`); return id; };
  const id1 = await order(); await s.say("", { photo: [{}], message_id: 55 });
  const p1 = await s.db.collection("payments").findOne({ id: id1 });
  assert.equal(p1.state, "verifying"); assert.deepEqual(p1.evidence_msg, { chat_id: 111, message_id: 55 });
  assert.equal(await s.bot.pump(), 1);
  const cp = s.out.find((o) => o.copy); assert.deepEqual(cp.copy.slice(0, 3), ["900001", 111, 55]);
  assert.match(cp.copy[3], /Pago por atender/); assert.match(cp.copy[3], /Juan/); assert.match(cp.copy[3], new RegExp(id1));
  assert.deepEqual(cp.copy[4][0].map((b) => b.callback_data), [`ap:c:${id1}`, `ap:r:${id1}`]);
  // alguien que no es admin no puede usar los botones
  await s.adminTap(`ap:c:${id1}`, { id: 555 }); assert.equal((await s.db.collection("payments").findOne({ id: id1 })).state, "verifying");
  // confirmar
  await s.adminTap(`ap:c:${id1}`); assert.match(s.last().text, /Pago confirmado/); assert.match(s.last().text, /Entregado/);
  assert.equal((await s.db.collection("payments").findOne({ id: id1 })).confirmed_by, "telegram:900001");
  await s.bot.pump(); assert.ok(s.out.some((o) => o.chat === "111" && /pago confirmado/i.test(o.text)), "el cliente recibe su enlace");
  await s.adminTap(`ap:c:${id1}`); assert.match(s.last().text, /Ya estaba confirmado/, "doble clic no entrega dos veces");
  // rechazar con motivo
  const id2 = await order(); await s.say("OP-999");
  await s.bot.pump(); assert.match(s.last().text, /OP-999/);
  await s.adminTap(`ap:r:${id2}`); assert.match(s.last().text, /motivo/);
  await s.adminSay("monto incorrecto"); assert.match(s.last().text, /rechazado/);
  const p2 = await s.db.collection("payments").findOne({ id: id2 }); assert.equal(p2.state, "rejected"); assert.equal(p2.reject_reason, "monto incorrecto");
  await s.bot.pump(); assert.ok(s.out.some((o) => o.chat === "111" && /monto incorrecto/.test(o.text)), "el cliente ve el motivo");
  // /pendientes y /id
  const id3 = await order(); await s.say("OP-3");
  await s.adminSay("/pendientes"); assert.ok(s.out.some((o) => o.chat === 900001 && o.text.includes(id3) && o.rows.flat().some((b) => b.callback_data === `ap:c:${id3}`)));
  await s.say("/id"); assert.match(s.last().text, /111/);
  await s.adminSay("/skip"); // sin paso pendiente no hace nada raro
});

test("el backend exige que quien confirma sea admin y la alerta de pendientes viejos sale una vez por hora", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  const adminSvc = require("../src/notify/admin");
  await s.tap("m:buy"); await s.tap("c:PE"); await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id; await s.tap(`paid:${id}`); await s.say("OP-1");
  await assert.rejects(s.api.adminConfirm(id, "123456"), (e) => e.status === 403);
  await assert.rejects(s.api.adminPayments(""), (e) => e.status === 403);
  assert.equal((await s.db.collection("payments").findOne({ id })).state, "verifying");
  const now = Date.now();
  assert.deepEqual(await adminSvc.enqueueStaleSummary(s.db, s.cfg, { now }), [], "recién reportado: aún no es viejo");
  // Ancla a mitad de una hora UTC para que "misma hora" no dependa del reloj al correr el test.
  const later = Math.floor((now + 31 * 60e3) / 3600e3) * 3600e3 + 3600e3 + 20 * 60e3;
  assert.equal((await adminSvc.enqueueStaleSummary(s.db, s.cfg, { now: later })).length, 1);
  assert.equal((await adminSvc.enqueueStaleSummary(s.db, s.cfg, { now: later + 60e3 })).length, 0, "misma hora: no repite");
  assert.equal((await adminSvc.enqueueStaleSummary(s.db, s.cfg, { now: later + 3600e3 })).length, 1, "a la hora siguiente vuelve a avisar");
  const item = (await s.db.collection("outbox").find({ kind: "admin_stale" }).toArray())[0];
  assert.match(item.text, /Pagos sin atender: 1/); assert.match(item.text, /Juan/);
});

test("panel: contador 'por atender' y cada pago trae quién es el cliente", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  const adm = await s.adm();
  assert.deepEqual(await (await s.call("/api/payments/summary", { token: adm })).json(), { attention: 0, oldest_minutes: 0 });
  await s.tap("m:buy"); await s.tap("c:PE"); await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id; await s.tap(`paid:${id}`); await s.say("OP-1");
  const sum = await (await s.call("/api/payments/summary", { token: adm })).json(); assert.equal(sum.attention, 1);
  const list = await (await s.call("/api/payments?state=verifying", { token: adm })).json();
  assert.equal(list.payments[0].client.name, "Juan"); assert.equal(list.payments[0].client.telegram_id, 111);
  assert.equal((await s.call("/api/payments/summary")).status, 401);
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

test("registro en el bot: país sugerido por idioma (no por teléfono), lista completa y búsqueda, datos al CRM, y teclado según perfil", async (t) => {
  const s = await boot(t, {}, { register: false });
  await s.say("/start");
  assert.deepEqual(s.last().keyboard, [["🌐 Ver planes", "🆘 Soporte"], ["📝 Crear cuenta", "🌍 Idioma"]], "usuario nuevo: menú mínimo");
  await s.say("🌐 Ver planes"); assert.match(s.last().text, /nombre/i, "comprar exige registro: empieza por el nombre");
  await s.tap("rg:name"); assert.match(s.last().text, /países donde atendemos/, "su idioma (España) no es un país donde vendemos: muestra primero los que sí");
  assert.ok(s.buttons().includes("rg:cy:PE") && s.buttons().includes("rg:cl:0"));
  await s.tap("rg:cl:0"); assert.ok(s.buttons().some((b) => b.startsWith("rg:cy:")) && s.buttons().includes("rg:cl:1"), "lista paginada con todos los países");
  await s.say("peru"); assert.ok(s.buttons().includes("rg:cy:PE"), "búsqueda por nombre");
  await s.tap("rg:cy:PE"); assert.match(s.last().text, /correo/);
  await s.say("no-es-correo"); assert.match(s.last().text, /no parece válido/);
  await s.say("Juan@Test.com"); assert.match(s.last().text, /teléfono/); assert.ok(s.last().keyboard[0][0].request_contact, "pide compartir el contacto");
  await s.say("", { contact: { phone_number: "51987654321" } }); assert.match(s.last().text, /Revisa tus datos/); assert.match(s.last().text, /Peru|Perú/); assert.match(s.last().text, /\+51987654321/);
  await s.tap("rg:ok");
  const c = await s.db.collection("clients").findOne({ telegram_id: 111 });
  assert.equal(c.country, "PE"); assert.equal(c.email, "juan@test.com"); assert.equal(c.phone, "+51987654321"); assert.equal(c.source, "telegram"); assert.ok(c.registered_at && c.tc_accepted_at);
  assert.ok(s.out.some((o) => o.keyboard && o.text.includes("Cuenta creada")), "tras registrarse muestra el menú");
  assert.ok(s.buttons().includes("p:mensual"), "y sigue directo a los planes de su país");
  // un teclado fijo cancela cualquier paso a medias
  await s.say("📝 Crear cuenta"); await s.say("🆘 Soporte"); assert.match(s.last().text, /Soporte/);
  await s.say("/start"); assert.deepEqual(s.last().keyboard, [["🌐 Ver planes", "💰 Mis pagos"], ["🆘 Soporte", "🌍 Idioma"], ["🔐 Acceso web", "🎁 Invita y gana"]], "registrado sin VPN");
});

test("cliente con VPN: teclado completo, Mi VPN, Mis pagos, Config y QR; el admin ve su panel con contadores", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  await s.say("💰 Mis pagos"); assert.match(s.last().text, /no tienes pagos/);
  await s.say("🌐 Ver planes"); await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.say("📊 Mi VPN").catch(() => {});
  await s.tap(`paid:${id}`); await s.say("OP-1");
  await s.say("💰 Mis pagos"); assert.match(s.last().text, /🔎/); assert.match(s.last().text, /18 PEN/);
  await s.call(`/api/payments/${id}/confirm`, { method: "POST", token: await s.adm() });
  await s.say("/start");
  assert.deepEqual(s.last().keyboard, [["🚨 No funciona el VPN"], ["📲 Config y QR", "📊 Mi VPN"], ["🔄 Renovar", "⚙️ Gestionar"], ["💰 Mis pagos", "🆘 Soporte"], ["🌍 Idioma", "🔐 Acceso web"], ["🎁 Invita y gana"]], "con VPN: menú completo");
  await s.say("📊 Mi VPN"); assert.match(s.last().text, /Estado: activa/); assert.match(s.last().text, /quedan \d+ días/);
  await s.say("📲 Config y QR"); assert.ok(s.last().photo, "una sola suscripción: manda enlace + QR directo"); assert.match(s.last().text, /\/s\//);
  await s.say("⚙️ Gestionar"); assert.deepEqual(s.buttons(), ["m:buy", "m:cfg", "m:help"]);
  await s.say("🛠 Admin"); assert.match(s.last().text, /No tienes acceso/, "un cliente no ve el panel de admin");
  await s.adminSay("/admin"); assert.match(s.last().text, /Panel de administración/); assert.ok(s.buttons().includes("ap:list") && s.buttons().includes("ap:stats") && s.buttons().includes("ap:cl:active:0"));
  await s.adminTap("ap:stats"); assert.match(s.last().text, /Clientes: 1/); assert.match(s.last().text, /Activas: 1/);
});

test("registro por la API: país obligatorio y válido, no duplica clientes, el teléfono se valida", async (t) => {
  const s = await boot(t, {}, { register: false });
  const post = (b) => s.api.register(b).then((x) => ({ ok: true, x }), (e) => ({ ok: false, status: e.status }));
  assert.equal((await post({ telegram_id: 5, name: "Ana", country: "ZZ" })).status, 400);
  assert.equal((await post({ telegram_id: 5, name: "Ana", country: "PE", phone: "abc" })).status, 400);
  assert.equal((await post({ name: "Ana", country: "PE" })).status, 400);
  assert.equal((await post({ telegram_id: 5, name: "Ana", country: "RU", phone: "+7 999 123-45-67" })).ok, true);
  assert.equal((await post({ telegram_id: 5, name: "Ana B", country: "PE" })).ok, true);
  const all = await s.db.collection("clients").find({ telegram_id: 5 }).toArray();
  assert.equal(all.length, 1); assert.equal(all[0].name, "Ana B"); assert.equal(all[0].country, "PE");
});

test("soporte: guía por sistema, mensaje al admin con botón Responder, respuesta al cliente, límite por hora y orden duplicada reutilizada", async (t) => {
  const s = await boot(t, { supportUrl: "https://t.me/soporte" }, { admins: ["900001"] });
  await s.say("🆘 Soporte"); assert.deepEqual(s.buttons(), ["fq:list", "sp:guide", "sp:ct", "sp:msg"], "contactar pasa por el bot (ficha previa a soporte)");
  await s.tap("sp:guide"); assert.deepEqual(s.buttons(), ["gd:android", "gd:ios", "gd:windows", "gd:macos"]);
  await s.tap("gd:ios"); assert.match(s.last().text, /Streisand/);
  await s.tap("sp:msg"); await s.say("Mi VPN no conecta en Wi-Fi");
  assert.match(s.last().text, /Mensaje enviado/);
  assert.equal(await s.bot.pump(), 1);
  const adminMsg = s.out.find((o) => o.chat === "900001" && /Mi VPN no conecta/.test(o.text)); assert.ok(adminMsg, "el admin recibe el mensaje");
  assert.match(adminMsg.text, /Juan/); const reply = adminMsg.rows[0][0].callback_data; assert.match(reply, /^ap:cm:/, "Responder abre la conversación");
  await s.adminTap("not-a-reply"); // botón desconocido: no rompe
  await s.adminTap(reply); assert.match(s.last().text, /Conversación abierta con Juan/); assert.match(s.last().text, /Mi VPN no conecta/, "muestra los últimos mensajes");
  await s.adminSay("Prueba con otro servidor, por favor");
  assert.match(s.last().text, /Enviado a Juan/); assert.ok(s.buttons().some((b) => b.startsWith("ap:cx:")), "ofrece cerrar la conversación");
  await s.bot.pump(); const toClient = s.out.filter((o) => o.chat === "111"); assert.ok(toClient.some((o) => /otro servidor/.test(o.text)));
  assert.match(toClient.pop().text, /responder aquí mismo/, "al cliente se le dice que puede responder ahí");
  await s.adminTap(`ap:cx:${(await s.db.collection("clients").findOne({ telegram_id: 111 })).id}`); assert.match(s.out.filter((o) => String(o.chat) === "900001").map((o) => o.text).join("\n"), /cerrada/);
  await s.bot.pump(); assert.match(s.out.filter((o) => o.chat === "111").pop().text, /cerró la conversación/);
  // un no-admin no puede responder por la API
  const msgId = (await s.db.collection("messages").find({ direction: "in" }).toArray())[0].id;
  assert.equal((await s.call(`/api/bot/admin/messages/${msgId}/reply`, { method: "POST", body: { by: "555", text: "x" } }).catch(() => ({ status: 0 }))).status, 401, "sin clave de servicio no entra");
  for (let i = 0; i < 4; i++) { await s.tap("sp:msg"); await s.say("otro " + i); }
  await s.tap("sp:msg"); await s.say("demasiados"); assert.match(s.last().text, /muchos mensajes/);
  // orden duplicada: la misma compra reciente devuelve la misma orden
  await s.say("🌐 Ver planes"); await s.tap("p:mensual"); await s.tap("y:yape");
  await s.say("🌐 Ver planes"); await s.tap("p:mensual"); await s.tap("y:yape");
  assert.equal((await s.db.collection("payments").find({}).toArray()).length, 1, "no crea una segunda orden idéntica");
});

test("admin en el bot: clientes por estado con paginación y búsqueda, ficha, suspender/reactivar/extender y escribirle al cliente", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  await s.say("🌐 Ver planes"); await s.tap("p:mensual"); await s.tap("y:yape");
  const id = (await s.db.collection("payments").find({}).toArray())[0].id;
  await s.tap(`paid:${id}`); await s.say("OP-1");
  await s.call(`/api/payments/${id}/confirm`, { method: "POST", token: await s.adm() });
  await s.adminTap("ap:cl:active:0"); assert.match(s.last().text, /activos: 1/); assert.match(s.last().rows[0][0].text, /Juan.*juanvpn.*activo/);
  await s.adminTap("ap:cl:suspended:0"); assert.match(s.last().text, /No hay clientes suspendidos/);
  await s.adminTap("ap:cs"); await s.adminSay("juan@test"); assert.match(s.last().text, /con «juan@test»: 1/);
  const cid = (await s.db.collection("clients").findOne({ telegram_id: 111 })).id, sub = (await s.db.collection("subscriptions").find({}).toArray())[0];
  await s.adminTap(`ap:cv:${cid}`); assert.match(s.last().text, /Juan/); assert.ok(s.buttons().includes(`ap:ss:${sub.id}`) && s.buttons().includes(`ap:ex:${sub.id}:30`));
  await s.adminTap(`ap:ss:${sub.id}`); assert.match(s.last().text, /Suspendida/);
  assert.equal((await s.db.collection("subscriptions").findOne({ id: sub.id })).status, "suspended"); assert.equal((await s.db.collection("subscriptions").findOne({ id: sub.id })).suspended_reason, "manual");
  await s.adminTap("ap:cl:suspended:0"); assert.match(s.last().text, /suspendidos: 1/);
  await s.adminTap(`ap:sr:${sub.id}`); assert.match(s.last().text, /Reactivada/); assert.equal((await s.db.collection("subscriptions").findOne({ id: sub.id })).status, "active");
  const before = new Date((await s.db.collection("subscriptions").findOne({ id: sub.id })).expires_at).getTime();
  await s.adminTap(`ap:ex:${sub.id}:30`); assert.match(s.last().text, /\+30 días/);
  assert.equal(Math.round((new Date((await s.db.collection("subscriptions").findOne({ id: sub.id })).expires_at).getTime() - before) / 864e5), 30);
  await s.adminTap(`ap:cm:${cid}`); await s.adminSay("Hola Juan, tu pago está al día"); assert.match(s.last().text, /Enviado a Juan/);
  await s.bot.pump(); assert.ok(s.out.filter((o) => o.chat === "111").some((o) => /pago está al día/.test(o.text)));
  await s.adminSay("/cerrar"); assert.ok(s.out.some((o) => o.chat === 900001 && /cerrada/.test(o.text)) || s.out.some((o) => String(o.chat) === "900001" && /cerrada/.test(o.text)));
  // un Telegram que no es admin no puede usar estas rutas ni los botones
  await s.adminTap(`ap:ss:${sub.id}`, { id: 555 }); assert.equal((await s.db.collection("subscriptions").findOne({ id: sub.id })).status, "active");
  await assert.rejects(s.api.adminSub("555", sub.id, "suspend"), (e) => e.status === 403);
  await assert.rejects(s.api.adminClients("555", "all", 0), (e) => e.status === 403);
  await assert.rejects(s.api.adminSub("900001", sub.id, "extend", 5), (e) => e.status === 400, "solo 7/30/90/365 días");
});

test("flujo de compra guiado: pasos numerados, sin callejón sin salida si no hay métodos o país, y el texto suelto no reinicia la compra", async (t) => {
  const s = await boot(t, { supportUrl: "https://t.me/soporte" });
  await s.say("🌐 Ver planes"); assert.match(s.last().text, /Paso 1 de 3/); assert.match(s.last().text, /Perú|Peru/);
  assert.ok(s.buttons().includes("m:buy2"), "se puede cambiar el país");
  await s.say("efectivo"); assert.match(s.last().text, /botones del mensaje anterior/, "no reinicia ni pierde el progreso");
  await s.tap("p:mensual"); assert.match(s.last().text, /Paso 2 de 3/); assert.match(s.last().text, /Mensual/); assert.ok(s.buttons().includes("y:yape") && s.buttons().includes("m:buy"));
  await s.tap("y:yape"); assert.match(s.last().text, /Paso 3 de 3/); assert.match(s.last().text, /1️⃣ Paga 18 PEN con Yape/); assert.match(s.last().text, /2️⃣/);
  // país donde no vendemos: explica y ofrece salidas
  await s.tap("m:buy2"); await s.say("ru");
  assert.match(s.last().text, /no tenemos métodos de pago disponibles/); assert.deepEqual(s.buttons(), ["m:buy2", "m:help", "m:menu"]);
});

test("registro con un correo que ya tiene otro cliente: el bot pide otro (o seguir sin correo), vuelve al resumen y el admin recibe aviso", async (t) => {
  const s = await boot(t, {}, { register: false, admins: [900001] });
  await clients.createClient(s.db, { name: "Juan (panel)", email: "juan@test.com" }, "admin");
  await s.say("/start"); await s.say("📝 Crear cuenta"); await s.tap("rg:name"); await s.tap("rg:cy:PE");
  await s.say("juan@test.com"); await s.say("⏭ Omitir"); assert.match(s.last().text, /Revisa tus datos/);
  await s.tap("rg:ok");
  assert.match(s.last().text, /ya está registrado en otra cuenta/); assert.ok(s.buttons().includes("rg:skip:email"));
  assert.equal(await s.db.collection("clients").findOne({ telegram_id: 111 }), null, "no se creó nada todavía");
  const notice = (await s.db.collection("outbox").find({ kind: "admin_duplicate" }).toArray())[0];
  assert.equal(notice.to, "900001"); assert.match(notice.text, /juan@test\.com/); assert.match(notice.text, /Telegram ID 111/); assert.match(notice.text, /Juan \(panel\)/);
  await s.say("juan.nuevo@test.com"); assert.match(s.last().text, /Revisa tus datos/, "con otro correo vuelve directo al resumen");
  assert.match(s.last().text, /juan\.nuevo@test\.com/);
  await s.tap("rg:ok");
  const c = await s.db.collection("clients").findOne({ telegram_id: 111 });
  assert.equal(c.email, "juan.nuevo@test.com"); assert.ok(c.registered_at);
});

// Suscripción del cliente de prueba (TG 111) con datos en vivo en el panel falso.
async function withSub(s) {
  const c = await s.db.collection("clients").findOne({ telegram_id: 111 });
  const sub = (await remna.provisionFromPlan(s.db, s.cfg, { plan_id: "mensual", label: "Juan iPhone" }, { publicBaseUrl: s.cfg.publicBaseUrl })).doc;
  await clients.linkSubscription(s.db, c.id, sub.id);
  const u = [...s.stub.users.values()][0];
  Object.assign(u, { trafficLimitBytes: 50 * 1024 ** 3, hwidDeviceLimit: 3, subLastUserAgent: "Happ/3.1.0/ios", subLastOpenedAt: new Date(Date.now() - 300e3).toISOString(),
    userTraffic: { usedTrafficBytes: 3.2 * 1024 ** 3, onlineAt: new Date(Date.now() - 30e3).toISOString(), lastConnectedNodeUuid: "n1" } });
  return { c, sub };
}

test("Mi VPN: consumo, conexión, nodo, dispositivos y app en vivo; el cliente puede quitar un dispositivo", async (t) => {
  const s = await boot(t);
  const { sub } = await withSub(s);
  await s.say("/start"); await s.say("📊 Mi VPN");
  const txt = s.last().text;
  assert.match(txt, /Juan iPhone — Mensual/); assert.match(txt, /3\.2 GB de 50 GB \(6%\)/); assert.match(txt, /Conectado ahora · ru-1/);
  assert.match(txt, /Dispositivos: 1 de 3/); assert.match(txt, /Happ 3\.1\.0 \(ios\)/);
  assert.ok(s.buttons().includes(`dv:${sub.id}`) && s.buttons().includes("vp:r") && s.buttons().includes(`qr:${sub.id}`));
  await s.tap(`dv:${sub.id}`);
  assert.match(s.last().text, /Dispositivos de Juan iPhone \(1 de 3\)/); assert.match(s.last().text, /Pixel · android 14/);
  assert.ok(!s.last().text.includes("HW-1"), "el HWID no se muestra al cliente");
  await s.tap("dx:0");
  assert.ok(s.stub.log.some((l) => l.url === "/api/hwid/devices/delete" && l.body.hwid === "HW-1"), "se quitó en el panel");
  assert.match(s.last().text, /Dispositivo quitado/);
  // Otro cliente no puede quitar dispositivos ajenos
  const r = await s.call(`/api/bot/subscriptions/${sub.id}/hwid/HW-1?telegram_id=999`, { method: "DELETE" });
  assert.notEqual(r.status, 200);
});

test("Contactar a soporte: la ficha del cliente (plan, estado, consumo, pagos) llega a soporte antes de que escriba", async (t) => {
  const s = await boot(t, { supportUrl: "https://t.me/soporte_vpn" }, { admins: [900001] });
  await withSub(s);
  await s.say("/start"); await s.say("🆘 Soporte");
  assert.ok(s.buttons().includes("sp:ct"), "el botón ya no abre el chat directo");
  await s.tap("sp:ct");
  assert.match(s.last().text, /Ya le enviamos a soporte tus datos/); assert.equal(s.last().rows[0][0].url, "https://t.me/soporte_vpn");
  const card = (await s.db.collection("outbox").find({ kind: "admin_support" }).toArray());
  assert.equal(card.length, 1); assert.equal(card[0].to, "900001");
  assert.match(card[0].text, /Juan · @juanvpn · TG 111/); assert.match(card[0].text, /Cliente desde \d{4}-\d{2}-\d{2}/); assert.match(card[0].text, /Juan iPhone — Mensual · ✅ activa/);
  assert.match(card[0].text, /3\.2 GB \/ 50 GB · 🟢 conectado ahora · ru-1/); assert.match(card[0].text, /1\/3 dispositivos \(Pixel\)/); assert.match(card[0].text, /App: Happ\/3\.1\.0\/ios/);
  assert.deepEqual(card[0].actions.map((a) => a.data), [`ap:cm:${card[0].client_id}`, `ap:cv:${card[0].client_id}`]);
  await s.tap("sp:ct");
  assert.equal((await s.db.collection("outbox").find({ kind: "admin_support" }).toArray()).length, 1, "no repite la ficha en 10 minutos");
  // El mensaje por el bot también lleva la ficha
  await s.tap("sp:msg"); await s.say("No me conecta desde ayer");
  const m = (await s.db.collection("outbox").find({ kind: "admin_message" }).toArray())[0];
  assert.match(m.text, /No me conecta desde ayer/); assert.match(m.text, /Datos del cliente/); assert.match(m.text, /50 GB/);
});

test("Contactar a soporte sin cuenta: soporte sabe que aún no se registró", async (t) => {
  const s = await boot(t, { supportUrl: "https://t.me/soporte_vpn" }, { admins: [900001], register: false });
  await s.say("/start"); await s.say("🆘 Soporte"); await s.tap("sp:ct");
  const card = (await s.db.collection("outbox").find({ kind: "admin_support" }).toArray())[0];
  assert.match(card.text, /Aún no tiene cuenta/); assert.match(card.text, /TG 111/);
});

test("conversación admin ↔ cliente: el admin escribe (texto y fotos), el cliente responde ahí mismo, y tras cada envío se ofrece cerrar", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  const cid = (await s.db.collection("clients").findOne({ telegram_id: 111 })).id;
  await s.adminTap(`ap:cm:${cid}`); assert.match(s.last().text, /Conversación abierta con Juan \(@juanvpn\)/);
  // el menú no se mezcla: un botón del teclado no se le envía al cliente
  await s.adminSay("🛠 Admin"); assert.match(s.last().text, /Estás en conversación con Juan/);
  assert.equal((await s.db.collection("messages").find({ direction: "out" }).toArray()).length, 0);
  await s.adminSay("Hola, ¿sigues con el problema?"); assert.match(s.last().text, /Enviado a Juan/); assert.match(s.last().text, /Terminaste/);
  // una foto del admin se copia tal cual
  await s.bot.handleUpdate({ update_id: 9001, message: { message_id: 77, chat: { id: 900001, type: "private" }, from: { id: 900001, first_name: "Carlos" }, photo: [{ file_id: "x" }], caption: "Mira esta config" } });
  assert.match(s.last().text, /Enviado a Juan/);
  const sent = []; s.tg.copyMessage = async (...a) => { sent.push(a); };
  await s.bot.pump();
  assert.deepEqual(sent[0].slice(0, 3), ["111", 900001, 77], "foto del admin copiada al cliente");
  assert.ok(s.out.some((o) => o.chat === "111" && /responder aquí mismo/.test(o.text)), "solo el primer mensaje lleva la pista");
  assert.equal(s.out.filter((o) => o.chat === "111" && /responder aquí mismo/.test(o.text)).length, 1);
  // el cliente responde con texto libre: le llega a ese admin
  await s.say("Sí, sigue sin conectar"); 
  const n = s.out.length; await s.bot.pump();
  const toAdmin = s.out.slice(n).find((o) => o.chat === "900001");
  assert.match(toAdmin.text, /💬 Juan: Sí, sigue sin conectar/); assert.ok(toAdmin.rows[0][0].callback_data.startsWith("ap:dm:"), "cada mensaje del cliente se puede borrar");
  // y una foto del cliente también
  await s.bot.handleUpdate({ update_id: 9002, message: { message_id: 88, chat: { id: 111, type: "private" }, from: { id: 111, first_name: "Juan", username: "juanvpn", language_code: "es" }, photo: [{ file_id: "y" }] } });
  await s.bot.pump(); assert.ok(s.out.some((o) => o.copy && o.copy[0] === "900001" && o.copy[2] === 88) || sent.some((a) => a[0] === "900001" && a[2] === 88), "foto del cliente copiada al admin");
  // cerrar: el admin vuelve a lo normal y el cliente deja de estar en conversación
  await s.adminSay("/cerrar"); assert.ok(s.out.some((o) => String(o.chat) === "900001" && /cerrada/.test(o.text)));
  await s.adminSay("/admin"); assert.doesNotMatch(s.last().text, /Estás en conversación/);
  await s.say("hola?"); assert.match(s.last().text, /entend|menú|menu/i, "sin conversación, el texto libre vuelve a ser 'no entendí'");
});

test("comunicación con teclados: el admin tiene «Cerrar comunicación con cliente», el cliente «Cancelar comunicación con soporte»; todo queda en el historial y solo el admin borra", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  let k = 1000; const orig = s.tg.sendMessage; s.tg.sendMessage = async (...a) => { await orig(...a); return { message_id: ++k }; };
  const deleted = []; s.tg.deleteMessage = async (chat, id) => { deleted.push([String(chat), id]); };
  const cid = (await s.db.collection("clients").findOne({ telegram_id: 111 })).id;
  const kbOf = (chat) => s.out.filter((o) => String(o.chat) === String(chat) && o.keyboard).pop().keyboard;
  // Admin abre: su teclado pasa a ser el de la conversación
  await s.adminTap(`ap:cm:${cid}`);
  assert.deepEqual(kbOf(900001), [["❌ Cerrar comunicación con cliente"], ["📜 Historial de la conversación"]]);
  await s.adminSay("Hola Juan"); await s.bot.pump();
  // El cliente recibe la pista con su teclado + «Cancelar comunicación»
  assert.equal(kbOf(111)[0][0], "❌ Cancelar comunicación con soporte");
  await s.say("/start"); assert.equal(s.last().keyboard[0][0], "❌ Cancelar comunicación con soporte", "su menú lo sigue mostrando mientras dure");
  await s.say("Gracias, ya funciona"); await s.bot.pump();
  // Historial guardado con los dos lados
  const conv = (await s.db.collection("conversations").find({ client_id: cid }).toArray())[0];
  const msgs = await s.db.collection("messages").find({ conversation_id: conv.id }).toArray();
  assert.deepEqual(msgs.map((m) => [m.direction, m.text]), [["out", "Hola Juan"], ["in", "Gracias, ya funciona"]]);
  assert.ok(msgs[0].tg_admin && msgs[0].tg_client, "se guardan las copias en Telegram del mensaje del admin");
  assert.ok(msgs[1].tg_client && msgs[1].tg_admin, "y las del mensaje del cliente");
  // Ver el historial desde el teclado del admin
  await s.adminSay("📜 Historial de la conversación");
  assert.match(s.last().text, /1\. .*🛠 Hola Juan/); assert.match(s.last().text, /2\. .*👤 Gracias, ya funciona/);
  // El cliente no puede borrar: no hay ruta para él
  assert.notEqual((await s.call(`/api/bot/admin/messages/${msgs[1].id}/delete`, { method: "POST", body: { by: "111" } })).status, 200);
  // El admin borra un mensaje concreto (con confirmación): del historial y de los dos chats
  await s.adminTap(`ap:dm:${msgs[1].id}`); assert.match(s.last().text, /No se puede deshacer/);
  await s.adminTap(`ap:dmy:${msgs[1].id}`); assert.match(s.last().text, /Mensaje borrado del historial y de 2 chats/);
  assert.equal(await s.db.collection("messages").findOne({ id: msgs[1].id }), null);
  assert.ok(deleted.some(([c]) => c === "111") && deleted.some(([c]) => c === "900001"));
  // El cliente cancela desde su teclado: el admin sale del modo conversación
  await s.say("❌ Cancelar comunicación con soporte"); assert.match(s.last().text, /Cerraste la comunicación/);
  assert.notEqual(s.last().keyboard[0][0], "❌ Cancelar comunicación con soporte");
  await s.bot.pump();
  assert.ok(s.out.some((o) => String(o.chat) === "900001" && /cerró la comunicación con soporte/.test(o.text)));
  assert.notDeepEqual(kbOf(900001), [["❌ Cerrar comunicación con cliente"], ["📜 Historial de la conversación"]], "el admin recupera su teclado normal");
  // Lo conversado sigue guardado y se puede ver desde la ficha
  await s.adminTap(`ap:hl:${cid}`); assert.match(s.last().text, /1\. .* · cerrada · 1 mensajes/);
  // Nueva conversación = nuevo registro en el historial
  await s.adminTap(`ap:cm:${cid}`); await s.adminSay("Una cosa más"); await s.adminSay("❌ Cerrar comunicación con cliente");
  assert.match(s.last().text, /cerrada .*historial/i);
  assert.equal((await s.db.collection("conversations").find({ client_id: cid }).toArray()).length, 2);
  // Borrar toda una conversación (con confirmación)
  await s.adminTap(`ap:dc:${conv.id}`); assert.match(s.last().text, /TODA/);
  await s.adminTap(`ap:dcy:${conv.id}`); assert.match(s.last().text, /Conversación borrada: 1 mensajes/);
  assert.equal(await s.db.collection("conversations").findOne({ id: conv.id }), null);
  assert.equal((await s.db.collection("messages").find({ conversation_id: conv.id }).toArray()).length, 0);
});

test("chat desde la web: el panel escribe por Telegram, ve las respuestas, se pasa la conversación con el bot, cierra y borra (solo con permiso)", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  let k = 2000; const orig = s.tg.sendMessage; s.tg.sendMessage = async (...a) => { await orig(...a); return { message_id: ++k }; };
  const deleted = []; s.tg.deleteMessage = async (chat, id) => { deleted.push([String(chat), id]); };
  await auth.createUser(s.db, { email: "soporte@test.com", password: PW, role: "support" });
  const login = async (email) => (await (await s.call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const adm = await login("admin@test.com"), sup = await login("soporte@test.com");
  const j = async (path, o = {}) => { const r = await s.call(path, o); return { status: r.status, body: await r.json().catch(() => null) }; };
  const cid = (await s.db.collection("clients").findOne({ telegram_id: 111 })).id;
  let c = await j(`/api/clients/${cid}/chat`, { token: sup });
  assert.equal(c.status, 200); assert.equal(c.body.can_chat, true); assert.equal(c.body.open, null);
  // Soporte escribe desde la web: se abre la conversación y le llega al cliente por el bot (con su teclado de cancelar)
  const w = await j(`/api/clients/${cid}/chat`, { method: "POST", token: sup, body: { text: "Hola Juan, te escribe soporte" } });
  assert.equal(w.status, 201);
  await s.bot.pump();
  assert.ok(s.out.some((o) => o.chat === "111" && /te escribe soporte/.test(o.text)));
  assert.equal(s.out.filter((o) => o.chat === "111" && o.keyboard).pop().keyboard[0][0], "❌ Cancelar comunicación con soporte");
  // El cliente responde: aparece en la bandeja sin leer y, aunque la lleve la web, el equipo también lo recibe por Telegram
  await s.say("Hola, no me conecta"); const n = s.out.length; await s.bot.pump();
  assert.ok(s.out.slice(n).some((o) => String(o.chat) === "900001" && /Hola, no me conecta/.test(o.text)), "aviso al equipo por Telegram");
  let inbox = await j("/api/inbox", { token: sup });
  assert.equal(inbox.body.items[0].client.name, "Juan"); assert.equal(inbox.body.items[0].unread, 1); assert.equal(inbox.body.items[0].owner.mine, true);
  assert.equal((await j("/api/inbox/unread", { token: sup })).body.unread, 1);
  c = await j(`/api/clients/${cid}/chat`, { token: sup });
  assert.deepEqual(c.body.messages.map((m) => [m.direction, m.text]), [["out", "Hola Juan, te escribe soporte"], ["in", "Hola, no me conecta"]]);
  assert.match(c.body.messages[0].by_name, /soporte@test\.com \(web\)/);
  assert.equal((await j("/api/inbox/unread", { token: sup })).body.unread, 0, "al abrir el chat queda leído");
  // Un admin la toma desde Telegram; luego la web la recupera y al admin del bot se le avisa y sale del modo conversación
  await s.adminTap(`ap:cm:${cid}`); assert.match(s.last().text, /Conversación retomada con Juan/);
  c = await j(`/api/clients/${cid}/chat`, { token: sup }); assert.match(c.body.open.name, /Telegram 900001/);
  await j(`/api/clients/${cid}/chat`, { method: "POST", token: sup, body: { text: "Sigo yo desde la web" } });
  await s.bot.pump();
  assert.ok(s.out.some((o) => String(o.chat) === "900001" && /tomó desde la web/.test(o.text)));
  await s.adminSay("hola?"); assert.doesNotMatch(s.last().text, /Enviado a Juan/, "el admin del bot ya no está en la conversación");
  // Cerrar desde la web: el cliente recibe el aviso y pierde el botón de cancelar
  assert.equal((await j(`/api/clients/${cid}/chat/close`, { method: "POST", token: sup })).body.closed, true);
  await s.bot.pump(); assert.match(s.out.filter((o) => o.chat === "111").pop().text, /cerró la conversación/);
  // Borrar: soporte no puede; el admin sí, y se borra también del chat de Telegram
  const inMsg = (await s.db.collection("messages").find({ direction: "in" }).toArray())[0];
  assert.ok(inMsg.tg_client, "se guardó la copia del mensaje del cliente");
  assert.equal((await j(`/api/messages/${inMsg.id}`, { method: "DELETE", token: sup })).status, 403);
  assert.equal((await j(`/api/messages/${inMsg.id}`, { method: "DELETE", token: adm })).status, 200);
  await s.bot.pump(); assert.ok(deleted.some(([chat, id]) => chat === "111" && id === inMsg.tg_client.message_id));
  const convId = (await s.db.collection("conversations").find({ client_id: cid }).toArray())[0].id;
  assert.equal((await j(`/api/conversations/${convId}`, { method: "DELETE", token: adm })).status, 200);
  assert.equal((await s.db.collection("messages").find({ conversation_id: convId }).toArray()).length, 0);
  // Ficha 360°: perfil, pagos, actividad (abrir/cerrar/borrar) y resumen de mensajes
  const ov = await j(`/api/clients/${cid}/overview`, { token: sup });
  assert.equal(ov.status, 200); assert.equal(ov.body.client.name, "Juan");
  assert.ok(ov.body.activity.some((e) => e.action === "chat_close") && ov.body.activity.some((e) => e.action === "chat_delete"));
  assert.ok(Array.isArray(ov.body.subscriptions) && Array.isArray(ov.body.payments));
});

test("bot: «🔐 Acceso web» da un enlace de un solo uso y los códigos/avisos del área de clientes llegan en su idioma", async (t) => {
  const s = await boot(t, {}, { admins: [] });
  s.cfg.portalUrl = "https://mivpn.carlosvm.me";
  await s.say("/start"); await s.say("🔐 Acceso web");
  assert.match(s.last().text, /Tu cuenta web: https:\/\/mivpn\.carlosvm\.me/); assert.match(s.last().text, /juan@test\.com · @juanvpn · 111/);
  const [create, open] = s.last().rows.map((r) => r[0]);
  assert.match(create.url, /^https:\/\/mivpn\.carlosvm\.me\/activar#[\w-]{40,}$/); assert.equal(open.url, "https://mivpn.carlosvm.me");
  const c = await s.db.collection("clients").findOne({ telegram_id: 111 });
  await s.db.collection("outbox").insertOne({ id: "pc1", key: "pcode|x", kind: "portal_code", channel: "telegram", to: "111", lang: "ru", text: "123456", meta: { device: "Chrome · Android" }, client_id: c.id, state: "pending", attempts: 0, createdAt: new Date() });
  await s.bot.pump();
  assert.match(s.out.filter((o) => o.chat === "111").pop().text, /Код для входа в личный кабинет: 123456\nУстройство: Chrome · Android/);
});

test("bot: cupón al comprar e «Invita y gana» con enlace de referido", async (t) => {
  const s = await boot(t, {}, {});
  await s.call("/api/promo/coupons", { method: "POST", token: await s.adm(), body: { code: "BOT20", kind: "percent", value: 20 } });
  await s.say("🌐 Ver planes"); assert.ok(s.buttons().includes("cp:ask"), "botón de cupón en los planes");
  await s.tap("cp:ask"); await s.say("noexiste"); assert.ok(s.out.some((m) => /❌/.test(m.text)));
  await s.tap("cp:ask"); await s.say("bot20"); assert.ok(s.out.some((m) => /BOT20.*20%/.test(m.text)));
  await s.tap("p:mensual"); await s.tap("y:yape");
  const p = (await s.db.collection("payments").find({}).toArray())[0];
  assert.equal(p.amount, 14.4); assert.equal(p.discount.code, "BOT20"); assert.match(s.last().text, /Descuento aplicado: −3\.6 PEN \(cupón\)/);
  await s.say("🎁 Invita y gana");
  const me = await s.db.collection("clients").findOne({ telegram_id: 111 });
  assert.match(s.last().text, new RegExp(`Tu código: ${me.ref_code}`));
  // Abrir el propio enlace no hace nada raro (no puede invitarse a sí mismo).
  await s.say(`/start ref_${me.ref_code}`); assert.equal((await s.db.collection("clients").findOne({ telegram_id: 111 })).referred_by, undefined);
});

test("bot: preguntas frecuentes en Soporte y respuestas rápidas del admin con /atajo", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  await require("../src/support").seedFaq(s.db);
  await s.say("🆘 Soporte"); await s.tap("fq:list");
  assert.match(s.last().text, /Preguntas frecuentes/); assert.equal(s.buttons()[0], "fq:0");
  await s.tap("fq:0"); assert.match(s.last().text, /¿Cómo me conecto\?/);
  await s.call("/api/quick-replies", { method: "POST", token: await s.adm(), body: { shortcut: "hola", title: "Saludo", texts: { es: "Hola {name}, ¿en qué te ayudo?" } } });
  const c = await s.db.collection("clients").findOne({ telegram_id: 111 });
  await s.adminTap(`ap:cm:${c.id}`);
  await s.adminSay("/atajos"); assert.match(s.last().text, /\/hola — Saludo/);
  await s.adminSay("/hola");
  const sent = await s.db.collection("messages").findOne({ client_id: c.id, direction: "out" });
  assert.equal(sent.text, `Hola ${c.name}, ¿en qué te ayudo?`);
  assert.equal((await s.call("/api/shop/faq?lang=ru")).status, 200);
  assert.match((await (await s.call("/api/shop/faq?lang=ru")).json()).faq[0].q, /Как подключиться/);
});

test("registro por el bot: acepta términos al confirmar y puede no querer ofertas", async (t) => {
  const s = await boot(t, {}, { register: false });
  await s.say("/start"); await s.say("📝 Crear cuenta"); await s.tap("rg:name"); await s.tap("rg:cy:PE");
  await s.say("pedro@test.com");
  await s.say("", { contact: { phone_number: "51911111111" } });
  assert.match(s.last().text, /Revisa tus datos/); assert.match(s.last().text, /Términos del servicio/); assert.match(s.last().text, /ofertas/);
  assert.ok(s.buttons().includes("rg:mk"), "botón de ofertas en el resumen");
  await s.tap("rg:mk"); assert.ok(s.last().rows.flat().some((b) => /Recibir ofertas: No/.test(b.text)));
  await s.tap("rg:ok");
  const c = await s.db.collection("clients").findOne({ email: "pedro@test.com" });
  assert.ok(c.terms_accepted_at); assert.equal(c.terms_via, "telegram"); assert.equal(c.marketing_opt_out, true);
});

test("botón de pánico en el bot: avisa al admin al instante, diagnostica la cuenta y no duplica", async (t) => {
  const s = await boot(t, {}, { admins: ["900001"] });
  await s.say("/start");
  const c = await s.db.collection("clients").findOne({ telegram_id: 111 });
  await s.db.collection("subscriptions").insertOne({ id: "sp1", client_id: c.id, status: "active", expires_at: new Date(Date.now() - 30 * 864e5).toISOString(), sub_token: "tokp", accounts: [] });
  await s.say("🚨 No funciona el VPN");
  assert.ok(s.buttons().includes("pn:nothing"));
  await s.tap("pn:nothing");
  assert.match(s.last().text, /Recibimos tu reporte/); assert.match(s.last().text, /vencida/, "diagnóstico: suscripción vencida");
  const r = await s.db.collection("panic_reports").find({}).toArray();
  assert.equal(r.length, 1); assert.equal(r[0].diagnosis, "expired"); assert.equal(r[0].via, "telegram");
  const al = await s.db.collection("outbox").findOne({ kind: "admin_alert", to: "900001" });
  assert.match(al.text, /VPN NO FUNCIONA/); assert.match(al.text, /vencida/);
  await s.tap("pn:slow");
  assert.match(s.last().text, /Ya tenemos tu reporte/);
  assert.equal((await s.db.collection("panic_reports").find({}).toArray()).length, 1);
});

test("botón «Menú» de Telegram: comandos y descripción en cada idioma; /sos y /buy funcionan como los botones", async (t) => {
  const { setupMenu } = require("../src/bots/telegram/menu");
  const calls = [];
  const r = await setupMenu({ call: async (m, p) => { calls.push([m, p]); return true; } }, { brand: "Carlos VPN", defaultLang: "ru" });
  assert.equal(r.failed, 0);
  assert.ok(calls.some(([m, p]) => m === "setChatMenuButton" && p.menu_button.type === "commands"));
  const ru = calls.find(([m, p]) => m === "setMyCommands" && !p.language_code)[1];
  assert.ok(ru.commands.some((c) => c.command === "sos" && /не работает/.test(c.description)), "por defecto en ruso");
  assert.ok(calls.some(([m, p]) => m === "setMyCommands" && p.language_code === "es" && p.commands.some((c) => c.command === "buy")));
  assert.match(calls.find(([m, p]) => m === "setMyDescription" && p.language_code === "es")[1].description, /Carlos VPN/);
  const s = await boot(t);
  await s.say("/sos"); assert.ok(s.buttons().includes("pn:nothing"), "/sos abre el botón de pánico");
  await s.say("/buy"); assert.ok(s.buttons().some((b) => b.startsWith("p:")), "/buy muestra los planes");
});
