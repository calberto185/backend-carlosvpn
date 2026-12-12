// Chat de soporte al estilo WhatsApp: a todos los canales del cliente y ✓ / ✓✓ / ✓✓ azul en los dos lados.
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const st = require("../src/admin/msgStatus");
const adminNotify = require("../src/notify/admin");
const notify = require("../src/notify/service");

const CFG = { waBotEnabled: true, defaultLocale: "es", adminTelegramIds: ["900001"], adminWhatsapp: ["+51900000001"] };
const out = (id, at) => ({ id, client_id: "c1", direction: "out", text: "hola", read: true, createdAt: new Date(at) });

test("la respuesta del equipo va por Telegram y por WhatsApp; Telegram la entrega, WhatsApp confirma con su recibo", async () => {
  const db = memDb();
  const c = { id: "c1", name: "Ana", telegram_id: 111, whatsapp: "+51 999 888 777", lang: "es" };
  await db.collection("clients").insertOne(c);
  const m = out("m1", Date.now()); await db.collection("messages").insertOne(m);
  await adminNotify.enqueueReply(db, CFG, m, c, "Hola Ana");
  const q = await db.collection("outbox").find({ msg_id: "m1" }).toArray();
  assert.deepEqual(q.map((x) => [x.channel, x.to]).sort(), [["telegram", "111"], ["whatsapp", "51999888777"]]);
  assert.equal(st.state(await db.collection("messages").findOne({ id: "m1" })), "sent");
  // WhatsApp: se guarda su id; aún no «entregado».
  const wa = q.find((x) => x.channel === "whatsapp");
  await notify.ack(db, wa.id, { ok: true, sent: { wa_id: "WAID1" } });
  assert.equal(st.state(await db.collection("messages").findOne({ id: "m1" })), "sent");
  assert.equal(await st.waReceipt(db, ["WAID1"], "delivered"), 1);
  assert.equal(st.state(await db.collection("messages").findOne({ id: "m1" })), "delivered");
  assert.equal(await st.waReceipt(db, ["WAID1"], "read"), 1);
  assert.equal(st.state(await db.collection("messages").findOne({ id: "m1" })), "read");
  // Telegram aceptó: entregado.
  const m2 = out("m2", Date.now() + 1); await db.collection("messages").insertOne(m2);
  await adminNotify.enqueueReply(db, CFG, m2, c, "¿Algo más?");
  const tg = (await db.collection("outbox").find({ msg_id: "m2" }).toArray()).find((x) => x.channel === "telegram");
  await notify.ack(db, tg.id, { ok: true, sent: { chat_id: "111", message_id: 55 } });
  assert.equal(st.state(await db.collection("messages").findOne({ id: "m2" })), "delivered");
});

test("leído: el cliente abre el chat o vuelve a escribir; el admin abre, toma la conversación o responde", async () => {
  const db = memDb();
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  await db.collection("messages").insertOne(out("o1", t0));
  await db.collection("messages").insertOne(out("o2", t0 + 60e3));
  // Escribe el cliente después del primero: solo hasta ese momento se da por leído.
  assert.equal(await st.clientRead(db, "c1", { upTo: new Date(t0 + 30e3) }), 1);
  assert.equal(st.state(await db.collection("messages").findOne({ id: "o2" })), "sent");
  assert.equal(await st.clientRead(db, "c1"), 1, "abrió el chat en mivpn");
  await db.collection("messages").insertOne({ id: "i1", client_id: "c1", direction: "in", text: "x", read: false, createdAt: new Date() });
  assert.equal(st.state(await db.collection("messages").findOne({ id: "i1" })), "delivered");
  assert.equal(await st.adminRead(db, "c1"), 1);
  const i1 = await db.collection("messages").findOne({ id: "i1" });
  assert.equal(st.state(i1), "read"); assert.ok(i1.read_at);
});
