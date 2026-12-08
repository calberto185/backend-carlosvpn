// Cortesías: sin avisos de cobro al amigo, aviso al admin con botones, «sin vencimiento» y fuera de promociones.
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const svc = require("../src/notify/service");
const courtesy = require("../src/admin/courtesy");
const campaigns = require("../src/campaigns");

const DAY = 864e5;
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", defaultLocale: "es", graceDays: 3, notifyDays: [3, 2, 1, -1, -2, -3], notifyHours: "0-24", expiryChannels: "all",
  portalUrl: "https://mivpn.test", panelUrl: "https://panel.test", adminTelegramIds: ["900001"], waBotEnabled: false };
const iso = (ms) => new Date(ms).toISOString();

async function seed(now) {
  const db = memDb();
  await db.collection("clients").insertOne({ id: "amigo", name: "Pepe", telegram_id: 111, lang: "es", state: "activo", registered_at: new Date() });
  await db.collection("clients").insertOne({ id: "cliente", name: "Ana", telegram_id: 222, lang: "es", state: "activo", registered_at: new Date() });
  await db.collection("subscriptions").insertOne({ id: "s-amigo", client_id: "amigo", status: "active", label: "Pepe", expires_at: iso(now + 3 * DAY - 60e3), accounts: [], origin: { reason: "courtesy", note: "amigo del cole" } });
  await db.collection("subscriptions").insertOne({ id: "s-cliente", client_id: "cliente", status: "active", label: "Ana", plan_id: "m", expires_at: iso(now + 3 * DAY - 60e3), accounts: [] });
  return db;
}
const outbox = async (db, filter = {}) => db.collection("outbox").find(filter).toArray();

test("cortesía: un solo aviso amable al amigo, sin enlace de pago; el cliente normal sí recibe el de renovar", async () => {
  const now = Date.now(); const db = await seed(now);
  await svc.enqueueDue(db, CFG, { now });
  const toFriend = await outbox(db, { to: "111" });
  assert.equal(toFriend.length, 1);
  assert.match(toFriend[0].text, /cortesía/); assert.doesNotMatch(toFriend[0].text, /comprar|renov/i);
  const toClient = await outbox(db, { to: "222" });
  assert.match(toClient[0].text, /mivpn\.test\/comprar/);
  // Días después (venció, en gracia): al amigo no le llega nada más; al cliente sí.
  const later = now + 4 * DAY;
  await svc.enqueueDue(db, CFG, { now: later });
  assert.equal((await outbox(db, { to: "111" })).length, 1, "sin avisos de cobro tras vencer");
  assert.ok((await outbox(db, { to: "222" })).length > 1);
});

test("cortesía: aviso al admin 5 días antes con botones para extender; «sin vencimiento» se renueva sola y no avisa", async () => {
  const now = Date.now(); const db = await seed(now);
  await db.collection("subscriptions").insertOne({ id: "s-yo", client_id: "cliente", status: "active", label: "yo", no_expiry: true, expires_at: iso(now + 100 * DAY), accounts: [], origin: { reason: "courtesy" } });
  const r = await courtesy.run(db, CFG, { now });
  assert.deepEqual(r.alerted, ["s-amigo"]); assert.deepEqual(r.topped, ["s-yo"]);
  const a = (await outbox(db, { kind: "admin_alert" }))[0];
  assert.equal(a.to, "900001"); assert.match(a.text, /Pepe/);
  assert.deepEqual(a.actions.map((x) => x.data), ["ap:ex:s-amigo:90", "ap:ex:s-amigo:180", "ap:cv:amigo"]);
  await courtesy.run(db, CFG, { now: now + 3600e3 });
  assert.equal((await outbox(db, { kind: "admin_alert" })).length, 1, "una vez por vencimiento");
  const yo = await db.collection("subscriptions").findOne({ id: "s-yo" });
  assert.ok(new Date(yo.expires_at).getTime() > now + 3000 * DAY, "se renovó sola a ~10 años");
  // «Sin vencimiento»: nunca recibe avisos de vencimiento.
  await db.collection("subscriptions").updateOne({ id: "s-yo" }, { $set: { expires_at: iso(now + 3 * DAY - 60e3) } });
  await svc.enqueueDue(db, CFG, { now });
  assert.equal((await outbox(db, { sub_id: "s-yo" })).length, 0);
  // Pasar a «sin vencimiento» después.
  const n = await courtesy.setNoExpiry(db, CFG, "s-amigo", true, { now });
  assert.equal(n.no_expiry, true);
  await assert.rejects(courtesy.setNoExpiry(db, CFG, "nada", true), (e) => e.code === "NOT_FOUND");
});

test("cortesía: fuera de campañas y de ofertas de renovación", async () => {
  const now = Date.now(); const db = await seed(now);
  const { stats, targets } = await campaigns.audience(db, { ...CFG, telegramBotToken: "x" }, { segment: { status: "all", countries: [], langs: [], sources: [], registered_only: true }, channels: ["telegram"], mode: "preferred" }, { now });
  assert.equal(stats.courtesy, 1);
  assert.deepEqual(targets.map((t) => t.client.id), ["cliente"]);
  const promo = require("../src/promo");
  await db.collection("settings").insertOne({ id: "promo", renewal: { enabled: true, days_before: 5, value: 10, valid_hours: 48 } });
  await promo.runRenewalOffers(db, CFG, { now }).catch(() => 0);
  const coupons = await db.collection("coupons").find({}).toArray();
  assert.ok(!coupons.some((c) => c.sub_id === "s-amigo"), "al amigo no se le ofrece descuento para pagar");
});
