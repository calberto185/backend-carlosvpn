const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const clients = require("../src/admin/clients");
const svc = require("../src/notify/service");
const { tick } = require("../src/notify/runner");
const { render, LANGS } = require("../src/notify/templates");

const D = 864e5, PW = "una-clave-larga-123", SK = "s".repeat(40);
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", renewUrl: "https://t.me/carlosvpn_bot", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: "ab".repeat(32), graceDays: 3, notifyDays: [3, 2, 1, -1, -2, -3], serviceKey: SK, smtp: { host: "", from: "" }, lifecycleEnabled: true, expiryChannels: "all", notifyHours: "0-24" };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  await db.collection("settings").insertOne({ id: "promo", renewal: { enabled: false } }); // aquí se prueban solo los avisos de vencimiento
  for (const [e, r] of [["admin@test.com", "admin"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email: e, password: PW, role: r });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, key } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(key ? { "x-service-key": key } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const client = await clients.createClient(db, { name: "Ana", email: "ana@x.com", whatsapp: "+51987654321", telegram_id: 555, lang: "ru" }, null);
  const mk = async (daysLeft, extra = {}) => {
    const id = crypto.randomUUID();
    await db.collection("subscriptions").insertOne({ id, sub_token: id, label: "Móvil", status: "active", client_id: client.id, expires_at: new Date(Date.now() + daysLeft * D).toISOString(), accounts: [], ...extra });
    return id;
  };
  return { db, call, login, client, mk };
}

test("plantillas: los 7 idiomas, con y sin enlace de renovación, sin variables sin resolver", () => {
  assert.equal(LANGS.length, 7);
  for (const l of LANGS) for (const k of ["pre", "post", "final"]) for (const url of ["https://x.y", ""]) {
    const m = render(l, k, { brand: "B", label: "L", date: "2026-01-01", until: "2026-01-04", n: 2 }, url);
    assert.ok(m.text.length > 20 && !/[{}]/.test(m.text), `${l}/${k}`);
    assert.equal(m.text.includes("https://x.y"), !!url);
  }
});

test("dueOffset: elige el offset vigente, ignora lo atrasado y lo que no corresponde al estado", () => {
  const at = (d, o = {}) => ({ status: "active", expires_at: new Date(Date.now() + d * D).toISOString(), ...o });
  assert.equal(svc.dueOffset(CFG, at(2.9)), 3); assert.equal(svc.dueOffset(CFG, at(1.9)), 2); assert.equal(svc.dueOffset(CFG, at(0.5)), 1);
  assert.equal(svc.dueOffset(CFG, at(-1.2)), -1); assert.equal(svc.dueOffset(CFG, at(-2.2)), -2); assert.equal(svc.dueOffset(CFG, at(-3.2)), -3);
  assert.equal(svc.dueOffset(CFG, at(-6)), null, "muy atrasado: no se manda en ráfaga");
  assert.equal(svc.dueOffset(CFG, at(10)), null, "aún falta");
  assert.equal(svc.dueOffset(CFG, at(-3.2, { status: "suspended", suspended_reason: "expired" })), -3, "último aviso tras suspender");
  assert.equal(svc.dueOffset(CFG, at(2.9, { status: "suspended", suspended_reason: "manual" })), null);
  assert.equal(svc.dueOffset(CFG, at(2.9, { status: "revoked" })), null);
});

test("enqueueDue: un aviso por canal, en el idioma del cliente, una sola vez por ciclo; al renovar vuelve a avisar", async (t) => {
  const s = await boot(t);
  const id = await s.mk(2.9);
  const first = await svc.enqueueDue(s.db, CFG);
  assert.equal(first.length, 3);
  const items = await s.db.collection("outbox").find({}).toArray();
  assert.deepEqual(items.map((i) => i.channel).sort(), ["email", "telegram", "whatsapp"]);
  assert.ok(items.every((i) => i.lang === "ru" && i.text.includes("КарлосВПН") && i.text.includes("https://t.me/carlosvpn_bot")));
  assert.deepEqual(await svc.enqueueDue(s.db, CFG), [], "no se repite");
  await s.db.collection("subscriptions").updateOne({ id }, { $set: { expires_at: new Date(Date.now() + 2.9 * D + 1000).toISOString() } });
  assert.equal((await svc.enqueueDue(s.db, CFG)).length, 3, "otro vencimiento = otro ciclo");
});

test("enqueueDue: sin cliente, bloqueado o sin contactos no genera avisos", async (t) => {
  const s = await boot(t);
  await s.mk(2.9, { client_id: null });
  assert.equal((await svc.enqueueDue(s.db, CFG)).length, 0);
  await s.db.collection("clients").updateOne({ id: s.client.id }, { $set: { state: "bloqueado" } });
  await s.mk(2.9);
  assert.equal((await svc.enqueueDue(s.db, CFG)).length, 0);
});

test("claim/ack: reclamo único, reintento tras vencer el arrendamiento, 5 intentos y permanentes", async (t) => {
  const s = await boot(t); await s.mk(2.9); await svc.enqueueDue(s.db, CFG);
  const now = Date.now();
  const a = await svc.claim(s.db, { channel: "telegram", now });
  assert.equal(a.length, 1); assert.equal(a[0].to, "555");
  assert.deepEqual(await svc.claim(s.db, { channel: "telegram", now }), [], "ya reclamado");
  const b = await svc.claim(s.db, { channel: "telegram", now: now + 6 * 60e3 });
  assert.equal(b.length, 1, "arrendamiento vencido: se reintenta");
  assert.equal((await svc.ack(s.db, a[0].id, { ok: false, error: "x", now })).state, "pending");
  assert.equal((await svc.ack(s.db, a[0].id, { ok: false, error: "bloqueado", permanent: true })).state, "failed");
  await svc.retry(s.db, a[0].id);
  assert.equal((await svc.ack(s.db, (await svc.claim(s.db, { channel: "telegram" }))[0].id, { ok: true })).state, "sent");
  await assert.rejects(svc.retry(s.db, a[0].id), /fallidos/);
});

test("correo: se envía con el transporte, queda pendiente sin SMTP, y rechazo 5xx es permanente", async (t) => {
  const s = await boot(t); await s.mk(2.9);
  const sent = []; const ok = { sendMail: async (m) => { sent.push(m); } };
  let r = await tick(s.db, CFG);
  assert.equal(r.email.skipped, true); assert.equal(r.queued.length, 3);
  assert.equal((await s.db.collection("outbox").find({ channel: "email", state: "pending" }).toArray()).length, 1);
  r = await tick(s.db, { ...CFG, smtp: { host: "h", from: "Carlos VPN <a@b.c>" } }, { transport: ok });
  assert.equal(r.email.sent, 1); assert.equal(sent[0].to, "ana@x.com"); assert.ok(sent[0].subject.includes("КарлосВПН"));
  await s.mk(0.9); await tick(s.db, CFG);
  const bad = { sendMail: async () => { throw Object.assign(new Error("550 no such user"), { responseCode: 550 }); } };
  await tick(s.db, { ...CFG, smtp: { host: "h", from: "a@b.c" } }, { transport: bad });
  assert.equal((await s.db.collection("outbox").find({ channel: "email", state: "failed" }).toArray()).length, 1);
});

test("descarta lo pendiente de hace más de 36 h", async (t) => {
  const s = await boot(t); await s.mk(2.9); await svc.enqueueDue(s.db, CFG);
  assert.equal(await svc.expireStale(s.db, { now: Date.now() + 37 * 3600e3 }), 3);
  assert.equal((await s.db.collection("outbox").find({ state: "expired" }).toArray()).length, 3);
});

test("API: el bot reclama y confirma con la clave de servicio; el panel lista, reintenta y ejecuta; permisos", async (t) => {
  const s = await boot(t); await s.mk(2.9);
  const admin = await s.login("admin@test.com"), sup = await s.login("soporte@test.com");
  let r = await s.call("/api/notifications/run", { method: "POST", token: admin });
  assert.equal(r.status, 200); assert.equal((await r.json()).queued, 3);
  assert.equal((await s.call("/api/notifications/run", { method: "POST", token: sup })).status, 403);
  r = await s.call("/api/notifications", { token: sup }); assert.equal(r.status, 200);
  const j = await r.json(); assert.equal(j.notifications.length, 3); assert.equal(j.config.email_configured, false);
  assert.equal((await s.call("/api/bot/outbox/claim", { method: "POST", body: { channel: "telegram" } })).status, 401);
  r = await (await s.call("/api/bot/outbox/claim", { method: "POST", key: SK, body: { channel: "telegram" } })).json();
  assert.equal(r.items.length, 1); assert.equal(r.items[0].to, "555");
  const ack = await (await s.call(`/api/bot/outbox/${r.items[0].id}/ack`, { method: "POST", key: SK, body: { ok: true } })).json();
  assert.equal(ack.state, "sent");
  assert.equal((await s.call("/api/bot/outbox/claim", { method: "POST", key: SK, body: { channel: "sms" } })).status, 400);
  const failed = (await s.db.collection("outbox").find({ channel: "whatsapp" }).toArray())[0];
  await s.db.collection("outbox").updateOne({ id: failed.id }, { $set: { state: "failed" } });
  assert.equal((await s.call(`/api/notifications/${failed.id}/retry`, { method: "POST", token: sup })).status, 403);
  assert.equal((await s.call(`/api/notifications/${failed.id}/retry`, { method: "POST", token: admin })).status, 200);
});

test("vencimiento: solo por su canal preferido, a una hora razonable en su zona, con lo que cubrirá el pago y enlace directo", async (t) => {
  const s = await boot(t);
  await s.db.collection("plans").insertOne({ id: "p30", duration_days: 30 });
  await s.db.collection("clients").updateOne({ id: s.client.id }, { $set: { preferred_channel: "whatsapp", timezone: "Europe/Moscow" } });
  const id = await s.mk(2.9, { plan_id: "p30" });
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Moscow", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  const base = { ...CFG, expiryChannels: "preferred", portalUrl: "https://mivpn.test" };
  assert.deepEqual(await svc.enqueueDue(s.db, { ...base, notifyHours: `${(h + 1) % 24}-${(h + 2) % 24 || 24}` }), [], "fuera de su horario: espera");
  assert.equal((await svc.enqueueDue(s.db, { ...base, notifyHours: "0-24" })).length, 1);
  const items = await s.db.collection("outbox").find({ kind: "expiry" }).toArray();
  assert.deepEqual(items.map((i) => i.channel), ["whatsapp"], "solo su canal preferido");
  assert.match(items[0].text, /mivpn\.test\/comprar\?plan=p30&renew=/);
  assert.match(items[0].text, /30 дн\./);
  const sub = await s.db.collection("subscriptions").findOne({ id });
  const exp = new Date(sub.expires_at).getTime();
  const m = svc.message(base, sub, { lang: "es" }, -3, exp + 2.5 * D, { planDays: 30, tz: "America/Lima" });
  assert.equal(m.kind, "final"); assert.match(m.text, /Al renovar, tu pago cubrirá del/);
});
