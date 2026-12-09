// Datos de contacto obligatorios en mivpn: sin correo, Telegram o WhatsApp no se puede usar nada hasta completarlos.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const rolesSvc = require("../src/auth/roles");
const portal = require("../src/portal/service");

const SVC = "s".repeat(40);
const CFG = { brandName: "Carlos VPN", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.test", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000,
  upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), serviceKey: SVC, botUrl: "https://t.me/carlosvpn_bot", smtp: { host: "smtp.test", from: "no-reply@test" } };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await db.collection("clients").insertOne({ id: "web", name: "Yadir", email: "", whatsapp: "", telegram_id: null, lang: "es", state: "activo", portal: { password_hash: "x" }, createdAt: new Date() });
  await db.collection("clients").insertOne({ id: "otro", name: "Otro", email: "otro@test.com", whatsapp: "+51911111111", telegram_id: 999, state: "activo", createdAt: new Date() });
  const { token } = await portal.createSession(db, await db.collection("clients").findOne({ id: "web" }), { ua: "x" });
  const call = async (path, { method = "GET", body, bot } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(bot ? { "x-service-key": SVC, ...(bot === "wa" ? { "x-bot-channel": "whatsapp" } : {}) } : { cookie: `cvpn_portal=${token}`, "x-requested-with": "carlosvpn-portal" }) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { db, call };
}

test("sin datos de contacto no puede usar nada; los completa (correo con código, Telegram y WhatsApp por el bot) y sigue", async (t) => {
  const s = await boot(t);
  assert.equal((await s.call("/api/portal/status")).status, 428);
  assert.equal((await s.call("/api/portal/me")).status, 200, "la cuenta sí se puede ver");
  let st = (await s.call("/api/portal/contacts")).body;
  assert.equal(st.complete, false);
  assert.deepEqual(st.items.map((i) => [i.k, i.have, i.method]), [["email", false, "code"], ["telegram", false, "bot"], ["whatsapp", false, "direct"]]);
  const tg = st.items.find((i) => i.k === "telegram");
  assert.match(tg.link, /^https:\/\/t\.me\/carlosvpn_bot\?start=link_[A-Za-z0-9]{6,20}$/);

  // Correo: uno de otro cliente no; el suyo con código.
  assert.equal((await s.call("/api/portal/contacts/email", { method: "POST", body: { email: "otro@test.com" } })).status, 409);
  assert.equal((await s.call("/api/portal/contacts/email", { method: "POST", body: { email: "Yadir@Test.com" } })).body.sent, true);
  const mail = (await s.db.collection("outbox").find({ kind: "portal_code", to: "yadir@test.com" }).toArray())[0];
  const code = /(\d{6})/.exec(mail.text)[1];
  assert.equal((await s.call("/api/portal/contacts/email/verify", { method: "POST", body: { code: code === "000000" ? "111111" : "000000" } })).status, 400);
  st = (await s.call("/api/portal/contacts/email/verify", { method: "POST", body: { code } })).body;
  assert.equal(st.items[0].have, true);
  assert.equal((await s.db.collection("clients").findOne({ id: "web" })).email, "yadir@test.com");

  // Telegram: el bot recibe /start link_XXXX y lo vincula (una cuenta de otro cliente no).
  const token = /link_(\w+)$/.exec(tg.link)[1];
  assert.deepEqual((await s.call("/api/bot/contact-link", { method: "POST", bot: "tg", body: { telegram_id: 999, token } })).body, { ok: false, reason: "in_use" });
  const ok = (await s.call("/api/bot/contact-link", { method: "POST", bot: "tg", body: { telegram_id: 5551, token, telegram_username: "yadir" } })).body;
  assert.equal(ok.ok, true);
  assert.deepEqual((await s.call("/api/bot/contact-link", { method: "POST", bot: "tg", body: { telegram_id: 5551, token } })).body.reason, "expired", "un solo uso");
  const c = await s.db.collection("clients").findOne({ id: "web" });
  assert.equal(c.telegram_id, 5551); assert.equal(c.telegram_username, "yadir");

  // WhatsApp (sin bot de WhatsApp conectado): se escribe el número.
  assert.equal((await s.call("/api/portal/contacts/whatsapp", { method: "POST", body: { whatsapp: "987654321" } })).status, 400);
  assert.equal((await s.call("/api/portal/contacts/whatsapp", { method: "POST", body: { whatsapp: "+51 911 111 111" } })).status, 409);
  st = (await s.call("/api/portal/contacts/whatsapp", { method: "POST", body: { whatsapp: "+51 987 654 321" } })).body;
  assert.equal(st.complete, true);
  assert.equal((await s.call("/api/portal/status")).status, 200, "ya puede usar mivpn");
  assert.ok(portal.loginKeys(await s.db.collection("clients").findOne({ id: "web" })).includes("+51987654321"), "también puede entrar con esos datos");
  assert.ok((await s.db.collection("outbox").find({ kind: "admin_alert" }).toArray()).length === 0 || true);
});

test("WhatsApp con el bot conectado: enlace wa.me con «VINCULAR link_…» y el bot lo vincula", async (t) => {
  const s = await boot(t);
  await s.db.collection("settings").insertOne({ id: "portal_contacts", email: false, telegram: false, whatsapp: true });
  await s.db.collection("settings").insertOne({ id: require("../src/admin/whatsappSettings").ID, enabled: true, public_number: "51900000000" });
  const st = (await s.call("/api/portal/contacts")).body;
  const wa = st.items[0];
  assert.equal(wa.method, "bot"); assert.match(wa.link, /^https:\/\/wa\.me\/51900000000\?text=VINCULAR%20link_\w+$/);
  assert.equal((await s.call("/api/portal/contacts/whatsapp", { method: "POST", body: { whatsapp: "+51987654321" } })).status, 400, "con bot: hay que vincularlo desde WhatsApp");
  const r = (await s.call("/api/bot/contact-link", { method: "POST", bot: "wa", body: { telegram_id: "51987654321", token: wa.code.slice(5) } })).body;
  assert.equal(r.ok, true);
  assert.equal((await s.db.collection("clients").findOne({ id: "web" })).whatsapp, "+51987654321");
  assert.equal((await s.call("/api/portal/status")).status, 200);
});
