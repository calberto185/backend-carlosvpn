const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const tgs = require("../src/admin/telegramSettings");
const mail = require("../src/admin/emailSettings");
const { testEmail, smtpReady } = require("../src/notify/email");
const adminNotify = require("../src/notify/admin");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const TOKEN = "123456789:AAH-un-token-de-prueba-largo_0123456789";
const env = () => ({ brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), serviceKey: SVC, supportUrl: "https://t.me/carlosvm182",
  smtp: { host: "smtp.env.test", port: 587, secure: false, user: "envuser", pass: "envpass", from: "env@carlosvm.me" }, adminEmails: ["env@carlosvm.me"], adminTelegramIds: ["11111"], botUrl: "", adminWhatsapp: [] });

async function boot(t) {
  const cfg = env(), db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "sop@test.com", password: PW, role: "support" });
  await tgs.apply(db, cfg); await mail.apply(db, cfg);
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); tgs.resetState(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { cfg, db, call, adm: await login("admin@test.com"), sop: await login("sop@test.com") };
}

test("Telegram desde el panel: token cifrado y oculto, admins sumados a los del .env, enlace del bot y prueba", async (t) => {
  const s = await boot(t);
  let r = await s.call("/api/telegram-admin", { method: "PUT", token: s.adm, body: { token: "nope" } }); assert.equal(r.status, 400);
  r = await s.call("/api/telegram-admin", { method: "PUT", token: s.adm, body: { token: TOKEN, admins: "22222, 33333" } });
  let j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.settings.has_token, true); assert.equal(JSON.stringify(j).includes(TOKEN), false, "el token nunca vuelve al panel");
  assert.match((await s.db.collection("settings").findOne({ id: "telegram" })).token, /^v1:/);
  assert.deepEqual(s.cfg.adminTelegramIds, ["11111", "22222", "33333"], "los del .env se mantienen y se suman los del panel");
  assert.deepEqual(adminNotify.staff(s.cfg).map((x) => x.to), ["11111", "22222", "33333"]);
  const conf = await (await s.call("/api/bot/tg/config", { headers: { "x-service-key": SVC } })).json();
  assert.equal(conf.token, TOKEN); assert.equal(conf.support_url, "https://t.me/carlosvm182");
  assert.equal((await s.call("/api/bot/tg/config")).status, 401);
  // el bot informa que está conectado: su @usuario pasa a ser el enlace del bot
  await s.call("/api/bot/tg/state", { method: "POST", headers: { "x-service-key": SVC }, body: { status: "connected", source: "panel", me: { id: 123456789, username: "CarlosVpnBot", name: "Carlos VPN" } } });
  j = await (await s.call("/api/telegram-admin", { token: s.adm })).json();
  assert.equal(j.state.status, "connected"); assert.equal(j.state.me.username, "CarlosVpnBot"); assert.equal(s.cfg.botUrl, "https://t.me/CarlosVpnBot");
  await s.call("/api/telegram-admin", { method: "PUT", token: s.adm, body: { bot_url: "https://t.me/OtroBot" } }); assert.equal(s.cfg.botUrl, "https://t.me/OtroBot");
  r = await s.call("/api/telegram-admin/test", { method: "POST", token: s.adm, body: { to: "22222" } }); assert.equal(r.status, 200);
  assert.equal((await s.db.collection("outbox").findOne({ kind: "plain", channel: "telegram" })).to, "22222");
  r = await s.call("/api/telegram-admin", { method: "PUT", token: s.adm, body: { clear_token: true } }); assert.equal((await r.json()).settings.has_token, false);
  assert.equal((await (await s.call("/api/bot/tg/config", { headers: { "x-service-key": SVC } })).json()).token, "", "sin token del panel el bot usa el del .env");
  assert.equal((await s.call("/api/telegram-admin", { token: s.sop })).status, 403);
});

test("Correo desde el panel: cada campo vacío usa el .env, contraseña cifrada y oculta, prueba de envío", async (t) => {
  const s = await boot(t);
  let j = await (await s.call("/api/email-admin", { token: s.adm })).json();
  assert.equal(j.env.host, "smtp.env.test"); assert.equal(j.env.has_pass, true); assert.equal(JSON.stringify(j).includes("envpass"), false);
  let r = await s.call("/api/email-admin", { method: "PUT", token: s.adm, body: { from: "no es correo" } }); assert.equal(r.status, 400);
  r = await s.call("/api/email-admin", { method: "PUT", token: s.adm, body: { host: "smtp-relay.brevo.com", port: 587, user: "9b1@smtp-brevo.com", pass: "xsmtpsib-secreta", from: "Carlos VPN <no-reply@carlosvm.me>", admins: "yo@carlosvm.me" } });
  j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.has_pass, true); assert.equal(JSON.stringify(j).includes("xsmtpsib-secreta"), false);
  assert.match((await s.db.collection("settings").findOne({ id: "email" })).pass, /^v1:/);
  assert.deepEqual(s.cfg.smtp, { host: "smtp-relay.brevo.com", port: 587, secure: false, user: "9b1@smtp-brevo.com", pass: "xsmtpsib-secreta", from: "Carlos VPN <no-reply@carlosvm.me>" });
  assert.deepEqual(s.cfg.adminEmails, ["env@carlosvm.me", "yo@carlosvm.me"]);
  // sin la contraseña del panel vuelve a la del .env
  await s.call("/api/email-admin", { method: "PUT", token: s.adm, body: { clear_pass: true } }); assert.equal(s.cfg.smtp.pass, "envpass");
  // vaciar el servidor del panel: vuelve al del .env
  await s.call("/api/email-admin", { method: "PUT", token: s.adm, body: { host: "" } }); assert.equal(s.cfg.smtp.host, "smtp.env.test");
  const sent = []; await testEmail(s.cfg, "a@b.com", { transport: { verify: async () => true, sendMail: async (m) => sent.push(m) } });
  assert.equal(sent[0].to, "a@b.com"); assert.equal(sent[0].from, "Carlos VPN <no-reply@carlosvm.me>");
  await assert.rejects(testEmail({ ...s.cfg, smtp: { host: "", from: "" } }, "a@b.com"), /SMTP/);
  assert.ok(smtpReady(s.cfg));
  assert.equal((await s.call("/api/email-admin", { method: "PUT", token: s.sop, body: { host: "x.com" } })).status, 403);
});
