// Datos de contacto: regla «al menos uno» / «solo correo», incentivo por vincular y «Reenviar código».
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const rolesSvc = require("../src/auth/roles");
const portal = require("../src/portal/service");
const contacts = require("../src/portal/contacts");
const signup = require("../src/portal/signup");

const SVC = "s".repeat(40);
const CFG = { brandName: "Carlos VPN", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.test", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000,
  upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), serviceKey: SVC, botUrl: "https://t.me/carlosvpn_bot", smtp: { host: "smtp.test", from: "no-reply@test" } };

async function boot(t, rules) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  if (rules) await db.collection("settings").insertOne({ id: "portal_contacts", ...rules });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await db.collection("clients").insertOne({ id: "web", name: "Yadir", email: "yadir@test.com", whatsapp: "", telegram_id: null, lang: "es", state: "activo", portal: { password_hash: "x" }, createdAt: new Date() });
  const { token } = await portal.createSession(db, await db.collection("clients").findOne({ id: "web" }), { ua: "x" });
  const call = async (path, { method = "GET", body, bot } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(bot ? { "x-service-key": SVC, ...(bot === "wa" ? { "x-bot-channel": "whatsapp" } : {}) } : { cookie: `cvpn_portal=${token}`, "x-requested-with": "carlosvpn-portal" }) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const tgToken = async () => /link_(\w+)$/.exec((await call("/api/portal/contacts")).body.items.find((i) => i.k === "telegram").link)[1];
  return { db, call, tgToken };
}

test("por defecto: correo + al menos uno; o «No uso Telegram ni WhatsApp» (solo correo); vincular después lo quita", async (t) => {
  const s = await boot(t);
  let st = (await s.call("/api/portal/contacts")).body;
  assert.match(st.items.find((i) => i.k === "telegram").qr, /^data:image\/png;base64,/, "QR para escanear desde la computadora");
  assert.equal(st.rule, "one_or_email"); assert.equal(st.complete, false); assert.equal(st.email_only_allowed, true); assert.equal(st.bonus_days, 3);
  assert.deepEqual(st.items.map((i) => [i.k, i.need]), [["email", "required"], ["telegram", "one_of"], ["whatsapp", "one_of"]]);
  assert.equal((await s.call("/api/portal/status")).status, 428);
  st = (await s.call("/api/portal/contacts/email-only", { method: "POST", body: { on: true } })).body;
  assert.equal(st.complete, true); assert.equal(st.email_only, true); assert.equal(st.items[1].need, "optional");
  assert.equal((await s.db.collection("clients").findOne({ id: "web" })).contact_pref, "email_only");
  assert.equal((await s.call("/api/portal/status")).status, 200);
  // Si luego vincula Telegram, deja de ser «solo correo» y recibe el incentivo (sin VPN: queda a favor).
  const r = (await s.call("/api/bot/contact-link", { method: "POST", bot: "tg", body: { telegram_id: 777, token: await s.tgToken() } })).body;
  assert.equal(r.ok, true); assert.equal(r.bonus_days, 3); assert.equal(r.bonus_where, "credit");
  const c = await s.db.collection("clients").findOne({ id: "web" });
  assert.equal(c.contact_pref, null); assert.equal(c.ref_credit_days, 3); assert.ok(c.contact_bonus_at);
});

test("sin correo no puede elegir «solo correo»; con la regla «one» tampoco existe esa opción", async (t) => {
  const s = await boot(t, { rule: "one" });
  await s.db.collection("clients").updateOne({ id: "web" }, { $set: { email: "" } });
  let st = (await s.call("/api/portal/contacts")).body;
  assert.equal(st.email_only_allowed, false);
  assert.equal((await s.call("/api/portal/contacts/email-only", { method: "POST", body: {} })).status, 400);
  // Con «one»: correo + Telegram basta (WhatsApp queda opcional).
  await s.db.collection("clients").updateOne({ id: "web" }, { $set: { email: "yadir@test.com" } });
  await s.call("/api/bot/contact-link", { method: "POST", bot: "tg", body: { telegram_id: 778, token: await s.tgToken() } });
  st = (await s.call("/api/portal/contacts")).body;
  assert.equal(st.complete, true); assert.equal(st.items.find((i) => i.k === "whatsapp").need, "optional");
});

test("regla «both»: hacen falta los dos; el incentivo se da una sola vez y va a la VPN activa", async (t) => {
  const s = await boot(t, { rule: "both", bonus_days: 5 });
  const exp = new Date(Date.now() + 10 * 864e5).toISOString();
  await s.db.collection("subscriptions").insertOne({ id: "sub1", client_id: "web", status: "active", expires_at: exp, accounts: [], sub_token: "t".repeat(20) });
  assert.equal((await s.call("/api/portal/contacts")).body.email_only_allowed, false);
  const r = (await s.call("/api/bot/contact-link", { method: "POST", bot: "tg", body: { telegram_id: 779, token: await s.tgToken() } })).body;
  assert.equal(r.bonus_days, 5); assert.equal(r.bonus_where, "subscription");
  const sub = await s.db.collection("subscriptions").findOne({ id: "sub1" });
  assert.equal(Math.round((new Date(sub.expires_at) - new Date(exp)) / 864e5), 5);
  let st = (await s.call("/api/portal/contacts")).body;
  assert.equal(st.complete, false, "falta WhatsApp"); assert.equal(st.bonus_days, 0, "ya recibió el incentivo");
  await s.call("/api/portal/contacts/whatsapp", { method: "POST", body: { whatsapp: "+51987654321" } });
  st = (await s.call("/api/portal/contacts")).body;
  assert.equal(st.complete, true);
});

test("ajustes: regla y días validados", async () => {
  const db = memDb();
  assert.deepEqual(await contacts.settings(db), { email: true, telegram: true, whatsapp: true, rule: "one_or_email", bonus_days: 3 });
  await assert.rejects(contacts.save(db, { rule: "x" }), /rule/);
  await assert.rejects(contacts.save(db, { bonus_days: 31 }), /bonus_days/);
  assert.deepEqual(await contacts.save(db, { rule: "both", bonus_days: 0 }), { email: true, telegram: true, whatsapp: true, rule: "both", bonus_days: 0 });
});

test("reenviar código del registro: espera 60 s, código nuevo (el viejo ya no vale), máximo 4 envíos cada 15 min", async () => {
  const db = memDb();
  await db.collection("countries").insertOne({ code: "PE", name: "Perú", enabled: true });
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  const body = { name: "Ana", email: "ana@test.com", country: "PE", password: "Clave-Segura-123", terms: true };
  const out = await signup.start(db, CFG, body, { now: t0 });
  assert.equal(out.wait_s, 60);
  await assert.rejects(signup.resend(db, CFG, out.id, { now: t0 + 30e3 }), (e) => e.code === "RESEND_WAIT" && e.wait_s === 30);
  const r1 = await signup.resend(db, CFG, out.id, { now: t0 + 61e3 });
  assert.equal(r1.left, 2);
  const mails = (await db.collection("outbox").find({ kind: "portal_code", to: "ana@test.com" }).toArray()).filter((o) => o.text);
  assert.equal(mails.length, 1, "solo el código vigente queda guardado");
  const code = /(\d{6})/.exec(mails[0].text)[1];
  await signup.resend(db, CFG, out.id, { now: t0 + 122e3 });
  await signup.resend(db, CFG, out.id, { now: t0 + 183e3 });
  await assert.rejects(signup.resend(db, CFG, out.id, { now: t0 + 244e3 }), (e) => e.code === "TOO_MANY" && e.wait_s > 0);
  const d = await db.collection("portal_signups").findOne({ id: out.id });
  assert.notEqual(d.code_hash, portal.sha256(`${out.id}:${code}`), "el código anterior ya no vale");
  // Pasados 15 min se puede de nuevo.
  assert.equal((await signup.resend(db, CFG, out.id, { now: t0 + 16 * 60e3 })).left, 3);
});

test("registro: volver atrás y pedirlo otra vez también cuenta para el límite", async () => {
  const db = memDb();
  await db.collection("countries").insertOne({ code: "PE", name: "Perú", enabled: true });
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  const body = { name: "Ana", email: "ana@test.com", country: "PE", password: "Clave-Segura-123", terms: true };
  for (let i = 0; i < 4; i++) await signup.start(db, CFG, body, { now: t0 + i * 61e3 });
  await assert.rejects(signup.start(db, CFG, body, { now: t0 + 4 * 61e3 }), (e) => e.code === "TOO_MANY");
});

test("reenviar código del inicio de sesión: mismos canales, código nuevo, límites", async () => {
  const db = memDb();
  const c = { id: "c1", name: "Ana", telegram_id: 111, email: "ana@test.com", lang: "es", portal: { password_hash: "x" } };
  await db.collection("clients").insertOne(c);
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  const ch = await portal.createChallenge(db, CFG, c, { now: t0 });
  await assert.rejects(portal.resendChallenge(db, CFG, ch.id, { now: t0 + 10e3 }), (e) => e.code === "RESEND_WAIT");
  const r = await portal.resendChallenge(db, CFG, ch.id, { now: t0 + 60e3 });
  assert.deepEqual(r.channels, ["telegram", "email"]);
  const live = (await db.collection("outbox").find({ kind: "portal_code" }).toArray()).filter((o) => o.text);
  assert.equal(live.length, 2);
  const code = live.find((o) => o.channel === "telegram").text;
  const out = await portal.verifyChallenge(db, ch.id, code, { now: t0 + 70e3 });
  assert.equal(out.client.id, "c1");
  await assert.rejects(portal.resendChallenge(db, CFG, "nope"), (e) => e.code === "CODE_EXPIRED");
});

test("código del correo en /completar: máximo 4 envíos cada 15 min", async () => {
  const db = memDb();
  const c = { id: "c2", name: "Bo", email: "", lang: "es" };
  await db.collection("clients").insertOne(c);
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  assert.equal((await contacts.emailStart(db, CFG, c, "bo@test.com", { now: t0 })).left, 3);
  assert.equal((await contacts.emailStart(db, CFG, c, "bo@test.com", { now: t0 + 5e3 })).resent, false);
  await contacts.emailStart(db, CFG, c, "bo@test.com", { now: t0 + 61e3 });
  await contacts.emailStart(db, CFG, c, "bo@test.com", { now: t0 + 122e3 });
  await contacts.emailStart(db, CFG, c, "bo@test.com", { now: t0 + 183e3 });
  await assert.rejects(contacts.emailStart(db, CFG, c, "bo@test.com", { now: t0 + 244e3 }), (e) => e.code === "TOO_MANY");
});
