// Código de inicio de sesión de mivpn: llega por todos los canales del cliente (Telegram, WhatsApp y correo).
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const portal = require("../src/portal/service");

const CFG = { brandName: "Carlos VPN", defaultLocale: "es", portalUrl: "https://mivpn.test", waBotEnabled: true, smtp: { host: "smtp.test", from: "no-reply@test" } };

test("el mismo código va por Telegram, WhatsApp y correo; al usarlo se borra de los tres", async () => {
  const db = memDb();
  const c = { id: "c1", name: "Ana", telegram_id: 111, whatsapp: "+51 999 888 777", email: "ana@test.com", lang: "es", portal: { password_hash: "x" } };
  await db.collection("clients").insertOne(c);
  const ch = await portal.createChallenge(db, CFG, c, { ua: "Mozilla/5.0 (Windows NT 10.0) Chrome/120" });
  assert.deepEqual(ch.channels, ["telegram", "whatsapp", "email"]);
  const out = await db.collection("outbox").find({ kind: "portal_code" }).toArray();
  assert.deepEqual(out.map((o) => [o.channel, o.to]), [["telegram", "111"], ["whatsapp", "51999888777"], ["email", "ana@test.com"]]);
  const code = out[0].text;
  assert.match(code, /^\d{6}$/); assert.equal(out[1].text, code); assert.match(out[2].text, new RegExp(code));
  // Reenvío antes de 1 minuto: no se manda otro.
  const again = await portal.createChallenge(db, CFG, c);
  assert.equal(again.resent, false); assert.equal((await db.collection("outbox").find({ kind: "portal_code" }).toArray()).length, 3);
  await portal.verifyChallenge(db, ch.id, code);
  assert.ok((await db.collection("outbox").find({ kind: "portal_code" }).toArray()).every((o) => o.text === ""), "el código no queda guardado en ningún canal");
  // Solo con los canales que tenga y que estén disponibles.
  assert.deepEqual(portal.codeChannels({ ...CFG, waBotEnabled: false, smtp: null }, c).map((x) => x.channel), ["telegram"]);
  assert.deepEqual(portal.codeChannels(CFG, { email: "x@y.com" }).map((x) => x.channel), ["email"]);
});
