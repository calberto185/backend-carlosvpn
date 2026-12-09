// Acceso web creado por el admin: clave temporal (cambio obligatorio) o enlace, enviados por Telegram / correo / WhatsApp;
// entrar con el teléfono; la clave no queda guardada en la cola ni sale en la API del panel.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const { createApi } = require("../src/bots/telegram/backend");
const { dispatchEmail } = require("../src/notify/email");
const portal = require("../src/portal/service");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const BASE_CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", defaultLocale: "es",
  sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32), serviceKey: SVC, graceDays: 3, adminTelegramIds: ["900001"], allowInsecurePanelUrls: true };

async function boot(t, { smtp = {} } = {}) {
  const cfg = { ...BASE_CFG, smtp };
  const db = memDb(); await rolesSvc.seedRoles(db); await db.collection("settings").insertOne({ id: "portal_contacts", email: false, telegram: false, whatsapp: false }); // estas pruebas no tratan de datos obligatorios
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "soporte@test.com", password: PW, role: "support" });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const login = async (email) => (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json.token;
  // Navegador del cliente (cookies + cabecera anti-CSRF).
  const browser = () => {
    const jar = {};
    return async (path, { method = "GET", body } = {}) => {
      const headers = { ...(body ? { "content-type": "application/json" } : {}), "x-requested-with": "carlosvpn-portal" };
      const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "); if (ck) headers.cookie = ck;
      const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); const [k, v] = kv.split("="); if (/Max-Age=0/.test(c)) delete jar[k.trim()]; else jar[k.trim()] = v; }
      return { status: r.status, body: await r.json().catch(() => null) };
    };
  };
  return { db, cfg, call, browser, adm: await login("admin@test.com"), sup: await login("soporte@test.com"), bot: createApi({ baseUrl: base, serviceKey: SVC }) };
}

test("cliente solo con WhatsApp: clave temporal, entra con su teléfono y debe cambiarla antes de usar nada", async (t) => {
  const s = await boot(t);
  const c = (await s.call("/api/clients", { method: "POST", token: s.adm, body: { name: "Rosa", whatsapp: "+51 987 654 321", lang: "es" } })).json.client;
  const info = (await s.call(`/api/clients/${c.id}/portal`, { token: s.adm })).json;
  assert.equal(info.enabled, false); assert.equal(info.channels.whatsapp.ok, true); assert.equal(info.channels.telegram.ok, false); assert.equal(info.code_channel, null);
  assert.equal((await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.sup, body: { mode: "password", channels: ["whatsapp"] } })).status, 403, "soporte no crea accesos");
  assert.equal((await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "password", channels: ["telegram"] } })).status, 400, "sin Telegram no se envía por Telegram");
  assert.equal((await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "password", password: "corta" } })).status, 400);

  const r = await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "password", channels: ["whatsapp"] } });
  assert.equal(r.status, 201);
  const pw = r.json.password;
  assert.match(pw, /^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$/);
  assert.deepEqual(r.json.logins, ["+51987654321"]);
  assert.ok(r.json.sent.whatsapp.wa_url.startsWith("https://wa.me/51987654321?text=") && decodeURIComponent(r.json.sent.whatsapp.wa_url).includes(pw));
  assert.ok(r.json.message.includes("https://mivpn.carlosvm.me") && r.json.message.includes(pw));
  // El panel nunca ve el hash
  const seen = (await s.call(`/api/clients/${c.id}`, { token: s.adm })).json.client;
  assert.equal(seen.portal, undefined); assert.equal(seen.portal_keys, undefined); assert.deepEqual({ ...seen.portal_status, set_at: null }, { enabled: true, must_change: true, set_at: null, mfa: false });

  // Entra con el teléfono (sin Telegram ni correo no hay código) y queda obligado a cambiarla
  const b = s.browser();
  assert.equal((await b("/api/portal/login", { method: "POST", body: { login: "+51987654321", password: pw } })).body.ok, true);
  assert.equal((await b("/api/portal/me")).body.must_change, true);
  assert.equal((await b("/api/portal/status")).status, 403);
  assert.equal((await b("/api/portal/chat")).body.error, "must_change_password");
  assert.equal((await b("/api/portal/password", { method: "POST", body: { current: pw, password: "Mi-clave-propia-2026" } })).body.ok, true);
  assert.equal((await b("/api/portal/me")).body.must_change, false);
  assert.equal((await b("/api/portal/status")).status, 200);
  const act = await s.db.collection("audit_log").find({ target: c.id }).toArray();
  assert.ok(act.some((a) => a.action === "portal_admin_password"));
});

test("cliente de Telegram: la clave llega por el bot, se borra de la cola al entregarse y cerrar sesiones / desactivar funciona", async (t) => {
  const s = await boot(t);
  const c = (await s.call("/api/clients", { method: "POST", token: s.adm, body: { name: "Juan", telegram_id: 111, email: "juan@test.com", lang: "ru" } })).json.client;
  const r = await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "password", password: "Clave-Del-Admin-77", channels: ["telegram"] } });
  assert.equal(r.status, 201); assert.equal(r.json.password, "Clave-Del-Admin-77"); assert.equal(r.json.lang, "ru");
  const { items } = await s.bot.claim("telegram");
  const it = items.find((x) => x.kind === "portal_access");
  assert.ok(it.text.includes("Временный пароль: Clave-Del-Admin-77") && it.url === "https://mivpn.carlosvm.me");
  await s.bot.ack(it.id, { ok: true });
  const row = await s.db.collection("outbox").findOne({ id: it.id });
  assert.equal(row.state, "sent"); assert.equal(row.text, "", "la clave no queda guardada");
  assert.equal((await s.call(`/api/clients/${c.id}/portal/deliveries?ids=${it.id}`, { token: s.adm })).json.deliveries[0].state, "sent");

  // Con Telegram, un dispositivo nuevo pide código por el bot
  const b = s.browser();
  const l = await b("/api/portal/login", { method: "POST", body: { login: "111", password: "Clave-Del-Admin-77" } });
  assert.equal(l.body.channel, "telegram"); assert.ok(l.body.challenge);
  // Renovar la clave cierra lo anterior; desactivar quita el acceso
  await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "password", channels: [] } });
  assert.equal((await b("/api/portal/login", { method: "POST", body: { login: "111", password: "Clave-Del-Admin-77" } })).status, 401, "la clave vieja ya no vale");
  assert.equal((await s.call(`/api/clients/${c.id}/portal`, { method: "DELETE", token: s.adm })).json.ok, true);
  assert.equal((await s.call(`/api/clients/${c.id}/portal`, { token: s.adm })).json.enabled, false);
});

test("enlace para que el cliente cree su contraseña, por correo en el momento (sin cambio obligatorio)", async (t) => {
  const sentMail = [];
  const s = await boot(t, { smtp: { host: "smtp.test", from: "vpn@test.com" } });
  const c = (await s.call("/api/clients", { method: "POST", token: s.adm, body: { name: "Ana", email: "ana@test.ru", lang: "es" } })).json.client;
  const info = (await s.call(`/api/clients/${c.id}/portal`, { token: s.adm })).json;
  assert.equal(info.channels.email.ok, true); assert.equal(info.code_channel, "email");
  const r = await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "link", channels: ["email"] } });
  assert.equal(r.status, 201); assert.equal(r.json.password, null);
  assert.match(r.json.link, /^https:\/\/mivpn\.carlosvm\.me\/activar#[\w-]{40,}$/);
  await dispatchEmail(s.db, s.cfg, { transport: { sendMail: async (m) => { sentMail.push(m); } } });
  assert.equal(sentMail.length, 1);
  assert.ok(sentMail[0].text.includes(r.json.link) && sentMail[0].html.includes("activar#") && !sentMail[0].attachments, "HTML sin QR");
  assert.equal((await s.db.collection("outbox").findOne({ kind: "portal_access" })).text, "");

  const b = s.browser(), token = r.json.link.split("#")[1];
  assert.equal((await b("/api/portal/setup", { method: "POST", body: { token, password: "Clave-De-Ana-2026" } })).body.ok, true);
  // Sin Telegram: el código de dispositivo nuevo llega por correo
  const l = await b("/api/portal/login", { method: "POST", body: { login: "ana@test.ru", password: "Clave-De-Ana-2026" } });
  assert.equal(l.body.channel, "email"); assert.equal(l.body.sent_to, "a***@test.ru");
  await dispatchEmail(s.db, s.cfg, { transport: { sendMail: async (m) => { sentMail.push(m); } } });
  const code = sentMail[1].text.match(/\b(\d{6})\b/)[1];
  assert.equal((await b("/api/portal/verify", { method: "POST", body: { challenge: l.body.challenge, code } })).body.ok, true);
  assert.equal((await b("/api/portal/me")).body.must_change, false);
  assert.equal((await s.db.collection("outbox").findOne({ kind: "portal_code" })).text, "", "el código tampoco queda en la cola");
});

test("si el admin cambia el correo o el teléfono, el cliente entra con los nuevos", async (t) => {
  const s = await boot(t);
  const c = (await s.call("/api/clients", { method: "POST", token: s.adm, body: { name: "Luis", email: "luis@viejo.com", whatsapp: "+51911111111" } })).json.client;
  const pw = (await s.call(`/api/clients/${c.id}/portal`, { method: "POST", token: s.adm, body: { mode: "password", channels: [] } })).json.password;
  await s.call(`/api/clients/${c.id}`, { method: "PATCH", token: s.adm, body: { email: "luis@nuevo.com", whatsapp: "+51922222222" } });
  const b = s.browser();
  assert.equal((await b("/api/portal/login", { method: "POST", body: { login: "luis@viejo.com", password: pw } })).status, 401);
  assert.equal((await b("/api/portal/login", { method: "POST", body: { login: "LUIS@nuevo.com", password: pw } })).body.ok, true);
  assert.deepEqual(portal.loginKeys(await s.db.collection("clients").findOne({ id: c.id })), ["luis@nuevo.com", "+51922222222"]);
});

test("registro desde la web: la cuenta se crea solo al confirmar el correo; con un correo ya cliente, se le pone la clave", async (t) => {
  const mails = [];
  const s = await boot(t, { smtp: { host: "smtp.test", from: "vpn@test.com" } });
  await require("../src/admin/countries").seedCountries(s.db);
  const send = () => dispatchEmail(s.db, s.cfg, { transport: { sendMail: async (m) => { mails.push(m); } } });
  const b = s.browser();
  assert.deepEqual((await b("/api/portal/info")).body.signup, { email: true, telegram: false });
  assert.ok((await b("/api/portal/countries")).body.countries.some((c) => c.code === "PE"));
  assert.equal((await b("/api/portal/signup", { method: "POST", body: { name: "Olga", email: "no-es-correo", country: "RU", password: "Clave-De-Olga-2026" } })).body.field, "email");
  assert.equal((await b("/api/portal/signup", { method: "POST", body: { name: "Olga", email: "olga@test.ru", country: "XX", password: "Clave-De-Olga-2026" } })).body.field, "country");
  const r = await b("/api/portal/signup", { method: "POST", body: { name: "Olga", email: "Olga@Test.ru", country: "RU", lang: "ru", password: "Clave-De-Olga-2026" } });
  assert.ok(r.body.signup); assert.equal(r.body.sent_to, "ol***a@test.ru");
  assert.equal(await s.db.collection("clients").findOne({ email: "olga@test.ru" }), null, "sin confirmar no hay cliente");
  await send();
  assert.match(mails[0].subject, /подтвердите почту/);
  const code = mails[0].text.match(/\b(\d{6})\b/)[1];
  assert.equal((await b("/api/portal/signup/verify", { method: "POST", body: { signup: r.body.signup, code: code === "000000" ? "111111" : "000000" } })).body.left, 4);
  const v = await b("/api/portal/signup/verify", { method: "POST", body: { signup: r.body.signup, code } });
  assert.equal(v.body.ok, true); assert.equal(v.body.created, true);
  const me = (await b("/api/portal/me")).body;
  assert.equal(me.client.name, "Olga"); assert.equal(me.must_change, false);
  const c = await s.db.collection("clients").findOne({ email: "olga@test.ru" });
  assert.equal(c.source, "web"); assert.ok(c.registered_at);
  assert.ok((await s.db.collection("outbox").find({ kind: "admin" }).toArray()).some((o) => o.text.includes("Nuevo cliente registrado en la web")));
  // Mismo correo otra vez (otro navegador): no duplica el cliente, le cambia la clave (recuperación por correo)
  const b2 = s.browser();
  const r2 = await b2("/api/portal/signup", { method: "POST", body: { name: "Otra", email: "olga@test.ru", country: "PE", password: "Nueva-Clave-De-Olga-1" } });
  await send();
  const code2 = mails[1].text.match(/\b(\d{6})\b/)[1];
  assert.equal((await b2("/api/portal/signup/verify", { method: "POST", body: { signup: r2.body.signup, code: code2 } })).body.created, false);
  assert.equal((await s.db.collection("clients").find({ email: "olga@test.ru" }).toArray()).length, 1);
  assert.equal((await b("/api/portal/me")).status, 401, "las sesiones anteriores se cierran");
  assert.equal((await s.browser()("/api/portal/login", { method: "POST", body: { login: "olga@test.ru", password: "Nueva-Clave-De-Olga-1" } })).body.channel, "email");
});

test("sin correo (SMTP) el registro web está apagado", async (t) => {
  const s = await boot(t);
  const b = s.browser();
  assert.equal((await b("/api/portal/info")).body.signup.email, false);
  assert.equal((await b("/api/portal/signup", { method: "POST", body: { name: "X", email: "x@test.com", country: "PE", password: "Clave-Larga-2026" } })).status, 503);
});

test("olvidé mi contraseña por correo: cambia la clave de una cuenta existente y no crea cuentas nuevas", async (t) => {
  const mails = [];
  const s = await boot(t, { smtp: { host: "smtp.test", from: "vpn@test.com" } });
  const send = () => dispatchEmail(s.db, s.cfg, { transport: { sendMail: async (m) => { mails.push(m); } } });
  await s.call("/api/clients", { method: "POST", token: s.adm, body: { name: "Pedro", email: "pedro@test.com" } });
  const b = s.browser();
  const r = await b("/api/portal/signup", { method: "POST", body: { recover: true, email: "pedro@test.com", password: "Clave-Recuperada-9" } });
  await send();
  const v = await b("/api/portal/signup/verify", { method: "POST", body: { signup: r.body.signup, code: mails[0].text.match(/\b(\d{6})\b/)[1] } });
  assert.equal(v.body.created, false); assert.equal((await b("/api/portal/me")).body.client.name, "Pedro");
  const r2 = await b("/api/portal/signup", { method: "POST", body: { recover: true, email: "nadie@test.com", password: "Clave-Recuperada-9" } });
  assert.ok(r2.body.signup, "misma respuesta aunque no exista");
  await send();
  assert.equal((await b("/api/portal/signup/verify", { method: "POST", body: { signup: r2.body.signup, code: mails[1].text.match(/\b(\d{6})\b/)[1] } })).body.error, "no_account");
  assert.equal(await s.db.collection("clients").findOne({ email: "nadie@test.com" }), null);
});
