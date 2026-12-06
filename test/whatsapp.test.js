const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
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
const wa = require("../src/admin/whatsappSettings");
const { createBot } = require("../src/bots/telegram/bot");
const { createWaApi } = require("../src/bots/whatsapp/api");
const { createTransport, langOf } = require("../src/bots/whatsapp/transport");
const { createCloud, flat } = require("../src/bots/whatsapp/cloud");

const SVC = "s".repeat(40), PW = "una-clave-larga-123", KEY = "ab".repeat(32), APPSECRET = "0123456789abcdef0123456789abcdef";
const BASE = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY, paymentHoldHours: 24, serviceKey: SVC, graceDays: 3, notifyDays: [3, 2, 1, -1, -2, -3], smtp: {}, adminTelegramIds: [], adminWhatsapp: [] };
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const CLIENT = "51987654321", ADMIN = "51911222333";

async function boot(t) {
  const CFG = { ...BASE };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "PE", amount: 18, currency: "PEN" }] });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321" }, instructions: { es: "Envía al número." }, countries: ["PE"], active: true });
  await wa.save(db, CFG, { enabled: true, provider: "qr", admins: [ADMIN] });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); wa.resetState(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = createWaApi({ baseUrl: base, serviceKey: SVC });
  const out = []; // lo que el bot "envía" por WhatsApp
  const adapter = { interactive: false, ready: true, sendText: async (to, text) => { out.push({ to, text }); }, sendImage: async (to, buf, mime, caption) => { out.push({ to, image: buf, caption }); }, sendDocument: async (to, buf, mime, name, caption) => { out.push({ to, doc: name, caption }); } };
  let bot = null;
  const T = createTransport({ adapter, defaultLang: "es", getSession: (c) => bot.sessions.get(c) });
  bot = createBot({ tg: T.tg, api, cfg: { ...CFG, channel: "whatsapp", defaultLang: "es", adminIds: [ADMIN] }, hooks: { proof: async (m, id) => api.uploadProof(id, m.chat.id, await m.wa_media.fetch(), m.wa_media.mime) } });
  T.onUpdate = (u) => bot.handleUpdate(u);
  const say = (from, text, extra = {}) => T.handle({ from, name: from === ADMIN ? "Carlos" : "María Pérez", text, ...extra });
  const last = (to) => [...out].reverse().find((x) => !to || x.to === to);
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body && typeof body === "object" && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? (typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined });
  const adm = async () => (await (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json()).token;
  return { db, cfg: CFG, bot, out, say, last, call, adm, api, base };
}

test("idioma por prefijo y texto de plantilla sin saltos de línea", () => {
  assert.equal(langOf("79161234567"), "ru"); assert.equal(langOf("51987654321"), "es"); assert.equal(langOf("8613800000000"), "zh"); assert.equal(langOf("44700"), "en"); assert.equal(langOf("999", "es"), "es");
  assert.equal(flat("Hola\n\nmundo\t   x      y"), "Hola · mundo   x   y");
});

test("WhatsApp: registro, compra con números, comprobante por foto, el admin confirma desde WhatsApp y el cliente recibe el enlace", async (t) => {
  const s = await boot(t);
  await s.say(CLIENT, "hola");
  assert.match(s.last(CLIENT).text, /1️⃣ /, "el menú sale numerado");
  assert.match(s.last(CLIENT).text, /Responde con el número/);
  // 1 = Ver planes (sin cuenta pide registro)
  await s.say(CLIENT, "1"); assert.match(s.last(CLIENT).text, /nombre/i);
  await s.say(CLIENT, "1"); // «usar María Pérez»
  assert.match(s.last(CLIENT).text, /Perú|Peru/);
  await s.say(CLIENT, "1"); // sí, Perú
  await s.say(CLIENT, "maria@test.com"); // correo → el teléfono ya se conoce: resumen directo
  assert.match(s.last(CLIENT).text, /\+51987654321/);
  await s.say(CLIENT, "1"); // confirmar
  const c = await s.db.collection("clients").findOne({ whatsapp: "+51987654321" });
  assert.ok(c && c.registered_at, "cliente registrado por su WhatsApp"); assert.equal(c.source, "whatsapp"); assert.equal(c.last_bot, "whatsapp"); assert.equal(c.telegram_id, null);
  assert.match(s.last(CLIENT).text, /Mensual — 18 PEN/, "después del registro sigue con la compra");
  await s.say(CLIENT, "1"); // plan mensual
  await s.say(CLIENT, "1"); // Yape → crea la orden
  const p0 = (await s.db.collection("payments").find({}).toArray())[0];
  assert.equal(p0.source, "whatsapp"); assert.equal(p0.client_id, c.id);
  assert.match(s.last(CLIENT).text, /987654321/);
  await s.say(CLIENT, "1"); // «ya pagué»
  await s.say(CLIENT, "", { media: { kind: "image", mime: "image/jpeg", caption: "", fetch: async () => JPG } });
  const p = await s.db.collection("payments").findOne({ id: p0.id });
  assert.equal(p.state, "verifying"); assert.ok(p.evidence_file, "la foto quedó como comprobante");
  const adminItems = await s.db.collection("outbox").find({ channel: "whatsapp", to: ADMIN, kind: "admin_payment" }).toArray();
  assert.equal(adminItems.length, 1, "el admin de WhatsApp recibe el aviso"); assert.equal(adminItems[0].file, p.id); assert.equal(adminItems[0].actions.length, 2);
  // el bot entrega la cola: al admin le llega la foto y luego las opciones Confirmar / Rechazar
  await s.bot.pump();
  const img = s.out.find((x) => x.to === ADMIN && x.image); assert.ok(img, "foto del comprobante al admin");
  assert.match(s.last(ADMIN).text, /1️⃣ ✅ Confirmar/);
  await s.say(ADMIN, "1");
  assert.match(s.last(ADMIN).text, /Pago confirmado/);
  assert.equal((await s.db.collection("payments").findOne({ id: p.id })).state, "paid");
  await s.bot.pump();
  assert.match(s.last(CLIENT).text, /\/s\//, "el cliente recibe su enlace por WhatsApp");
  // Mi VPN por número: el menú de cliente con VPN, opción «Mi VPN»
  await s.say(CLIENT, "menu");
  const menu = s.last(CLIENT).text; const n = (menu.match(/(\d)️⃣ 🛡/) || menu.match(/(\d)️⃣ [^\n]*VPN/) || [])[1];
  assert.ok(n, "el menú tiene Mi VPN");
});

test("soporte por WhatsApp: el admin abre la conversación, un número suelto es texto y #N elige opción", async (t) => {
  const s = await boot(t);
  await s.api.register({ telegram_id: CLIENT, name: "María", country: "PE", email: "", lang: "es", tc: true });
  const c = await s.db.collection("clients").findOne({ whatsapp: "+51987654321" });
  await s.say(ADMIN, "/admin"); assert.match(s.last(ADMIN).text, /Pagos por atender|pendientes|Admin/i);
  await s.bot.handleUpdate({ update_id: 999, callback_query: { id: "x", data: `ap:cm:${c.id}`, from: { id: Number(ADMIN), first_name: "Carlos" }, message: { message_id: 1, chat: { id: ADMIN } } } });
  assert.match(s.last(ADMIN).text, /#1/, "en conversación las opciones llevan #");
  await s.say(ADMIN, "1"); // texto literal para el cliente
  const m = await s.db.collection("messages").findOne({ client_id: c.id, direction: "out" });
  assert.equal(m.text, "1"); assert.equal(m.channel, "whatsapp");
  const conv = await s.db.collection("conversations").findOne({ client_id: c.id, open: true });
  assert.equal(conv.admin, `wa:${ADMIN}`);
  await s.bot.pump();
  assert.ok(s.out.some((x) => x.to === CLIENT && /💬 1/.test(x.text || "")), "la respuesta llega al cliente por WhatsApp");
  assert.match(s.last(CLIENT).text, /#1 ❌ Cancelar comunicación/, "el cliente en conversación también elige con #");
  await s.say(CLIENT, "gracias");
  const inq = await s.db.collection("outbox").findOne({ kind: "admin_chat", channel: "whatsapp", to: ADMIN }); assert.ok(inq, "el mensaje del cliente va al admin que lleva la conversación");
  await s.say(ADMIN, "#1"); // ❌ Cerrar comunicación
  assert.match(s.last(ADMIN).text, /cerrada/);
});

test("ajustes de WhatsApp en el panel: secretos cifrados y ocultos, validación, prueba y permisos", async (t) => {
  const s = await boot(t);
  const tk = await s.adm();
  let r = await s.call("/api/whatsapp-admin", { token: tk }); assert.equal(r.status, 200);
  let j = await r.json(); assert.equal(j.settings.provider, "qr"); assert.equal(j.webhook_url, "https://vpn.carlosvm.me/api/webhooks/whatsapp"); assert.ok(j.settings.cloud.verify_token.length >= 16);
  r = await s.call("/api/whatsapp-admin", { method: "PUT", token: tk, body: { provider: "cloud", cloud: { phone_number_id: "1234567890", access_token: "EAAG-secreto", app_secret: "zzz" } } });
  assert.equal(r.status, 400, "app secret inválido");
  r = await s.call("/api/whatsapp-admin", { method: "PUT", token: tk, body: { provider: "cloud", cloud: { phone_number_id: "1234567890", access_token: "EAAGsecreto", app_secret: APPSECRET, template_name: "aviso_carlos" } } });
  j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.settings.cloud.has_access_token, true); assert.equal(JSON.stringify(j).includes("EAAGsecreto"), false, "el token nunca vuelve al panel");
  const raw = await s.db.collection("settings").findOne({ id: "whatsapp" }); assert.match(raw.cloud.access_token, /^v1:/, "cifrado en la base");
  const bc = await (await s.call("/api/bot/wa/config", { headers: { "x-service-key": SVC } })).json(); assert.equal(bc.cloud.access_token, "EAAGsecreto", "el bot sí lo recibe (clave de servicio)");
  assert.equal((await s.call("/api/bot/wa/config")).status, 401);
  r = await s.call("/api/whatsapp-admin/test", { method: "POST", token: tk, body: { to: "+51 999 888 777" } }); assert.equal(r.status, 200);
  const it = await s.db.collection("outbox").findOne({ kind: "plain", channel: "whatsapp" }); assert.equal(it.to, "51999888777");
  // estado y QR que informa el bot
  await s.call("/api/bot/wa/state", { method: "POST", headers: { "x-service-key": SVC }, body: { status: "qr", qr: "2@abc,def", provider: "qr" } });
  j = await (await s.call("/api/whatsapp-admin", { token: tk })).json(); assert.equal(j.state.status, "qr"); assert.match(j.state.qr, /^data:image\/png;base64,/);
  // soporte no puede
  await auth.createUser(s.db, { email: "sop@test.com", password: PW, role: "support" });
  const st = (await (await s.call("/api/auth/login", { method: "POST", body: { email: "sop@test.com", password: PW, mode: "token" } })).json()).token;
  assert.equal((await s.call("/api/whatsapp-admin", { token: st })).status, 403);
});

test("webhook de la API oficial: verificación, firma, mensajes sin duplicar y ventana de 24 h", async (t) => {
  const s = await boot(t);
  await wa.save(s.db, s.cfg, { provider: "cloud", cloud: { phone_number_id: "1234567890", access_token: "EAAGsecreto", app_secret: APPSECRET, verify_token: "token-de-verificacion-123" } });
  let r = await s.call("/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=token-de-verificacion-123&hub.challenge=4242"); assert.equal(await r.text(), "4242");
  r = await s.call("/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=otro-token-xxxxxxxxxxx&hub.challenge=4242"); assert.equal(r.status, 403);
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { metadata: { phone_number_id: "1234567890" }, contacts: [{ wa_id: CLIENT, profile: { name: "María" } }],
    messages: [{ from: CLIENT, id: "wamid.1", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "o:2", title: "Soporte" } } }, { from: CLIENT, id: "wamid.2", type: "image", image: { id: "MEDIA1", mime_type: "image/jpeg", caption: "pago" } }] } }] }] });
  const sig = "sha256=" + crypto.createHmac("sha256", APPSECRET).update(body).digest("hex");
  r = await s.call("/api/webhooks/whatsapp", { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=00" } }); assert.equal(r.status, 401, "firma falsa");
  r = await s.call("/api/webhooks/whatsapp", { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": sig } }); assert.equal(r.status, 200);
  await s.call("/api/webhooks/whatsapp", { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": sig } }); // Meta reintenta
  const { items } = await s.api.waInbound(); assert.equal(items.length, 2, "sin duplicados");
  assert.deepEqual([items[0].msg.type, items[0].msg.reply_id, items[1].msg.media_id, items[1].name], ["reply", "o:2", "MEDIA1", "María"]);
  assert.equal((await s.api.waInbound()).items.length, 0, "ya reclamados");
  assert.equal(await s.api.waWindow(CLIENT), true); assert.equal(await s.api.waWindow("51900000000"), false);
});

test("API oficial: fuera de la ventana de 24 h usa la plantilla; sin plantilla no reintenta", async () => {
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push({ url, body: JSON.parse(o.body) }); return { ok: true, status: 200, json: async () => ({ messages: [{ id: "x" }] }) }; };
  const c = createCloud({ phoneId: "123", token: "tok", template: { name: "aviso", lang: "es" }, window: async () => false, fetchImpl });
  await c.sendText("51900000000", "Tu VPN vence\nmañana");
  assert.equal(calls[0].body.type, "template"); assert.equal(calls[0].body.template.components[0].parameters[0].text, "Tu VPN vence · mañana");
  assert.match(calls[0].url, /graph\.facebook\.com\/v25\.0\/123\/messages/);
  c.seen("51900000000"); await c.sendInteractive("51900000000", "Elige", [{ id: "o:1", title: "Ver planes" }, { id: "o:2", title: "Soporte" }]);
  assert.equal(calls[1].body.type, "interactive"); assert.equal(calls[1].body.interactive.type, "button");
  const c2 = createCloud({ phoneId: "123", token: "tok", window: async () => false, fetchImpl });
  await assert.rejects(c2.sendText("51911111111", "x"), (e) => e.blocked === true);
});

test("WhatsApp: el mensaje inicial configurado (y el código de invitación) abren el menú", async () => {
  const seen = [];
  const T = createTransport({ adapter: { sendText: async () => ({}) }, defaultLang: "es", greetings: ["Hola, quiero información sobre el servicio VPN"], log: { error() {}, log() {} } });
  T.onUpdate = async (u) => { seen.push(u.message.text); };
  await T.handle({ from: "51900000001", name: "Ana", text: "hola quiero informacion sobre el servicio vpn!" });
  await T.handle({ from: "51900000001", name: "Ana", text: "Hola, quiero información sobre el servicio VPN (ref_ABC123)" });
  await T.handle({ from: "51900000001", name: "Ana", text: "Tengo un problema con la app" });
  assert.deepEqual(seen, ["/start", "/start ref_ABC123", "Tengo un problema con la app"]);
});

test("WhatsApp: mensaje inicial editable desde el panel, con texto por defecto y enlace con referido", async () => {
  const wa = require("../src/admin/whatsappSettings");
  const db = memDb();
  const cfg = { encryptionKey: "ab".repeat(32), shopUrl: "https://vpnshop.carlosvm.me", adminWhatsapp: [] };
  await wa.save(db, cfg, { enabled: true, provider: "qr", greeting: { es: "Buenas, deseo contratar el VPN", ru: "" } });
  await db.collection("settings").updateOne({ id: "whatsapp" }, { $set: { public_number: "51937502770" } });
  assert.equal(await wa.waLink(db, "es"), `https://wa.me/51937502770?text=${encodeURIComponent("Buenas, deseo contratar el VPN")}`);
  assert.equal(await wa.waLink(db, "ru"), `https://wa.me/51937502770?text=${encodeURIComponent(wa.GREETING.ru)}`, "vacío = texto por defecto");
  assert.match(await wa.waLink(db, "es", { ref: "ABC123" }), /ref_ABC123/);
  assert.ok((await wa.botView(db, cfg)).greetings.includes("Buenas, deseo contratar el VPN"), "el bot lo reconoce");
  assert.equal((await wa.save(db, cfg, { greeting: { es: "x".repeat(121) } }).catch((e) => e)).code, "VALIDATION");
});
