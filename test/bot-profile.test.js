// Perfil de los bots desde el panel: nombre, descripciones y foto (Telegram) y nombre, info y foto (WhatsApp).
const test = require("node:test");
const assert = require("node:assert/strict");
const { memDb } = require("./helpers/memdb");
const bp = require("../src/admin/botProfile");
const menu = require("../src/bots/telegram/menu");

test("guardar: valida largos y una línea; cada guardado sube la versión", async () => {
  const db = memDb();
  await assert.rejects(bp.save(db, { telegram: { name: { es: "x".repeat(65) } } }), /Nombre \(es\)/);
  await assert.rejects(bp.save(db, { telegram: { short: { ru: "a\nb" } } }), /una sola línea/);
  await assert.rejects(bp.save(db, { whatsapp: { name: "x".repeat(26) } }), /WhatsApp/);
  await assert.rejects(bp.save(db, { telegram: { photo: "../etc" } }), /Foto/);
  const p = await bp.save(db, { telegram: { name: { es: "Carlos VPN", ru: "КарлосВПН", xx: "no" }, about: { es: "Hola" } }, whatsapp: { name: "Carlos VPN", about: "VPN estable" } });
  assert.equal(p.version, 1); assert.deepEqual(p.telegram.name, { es: "Carlos VPN", ru: "КарлосВПН" });
  assert.equal((await bp.save(db, { whatsapp: { about: "otro" } })).version, 2);
  const f = await bp.forBot(db, "telegram");
  assert.equal(f.version, 2); assert.equal(f.profile.name.ru, "КарлосВПН"); assert.equal(f.applied, null);
  await bp.markApplied(db, "telegram", { version: 2, account: "carlosvpn_bot", ok: true, names: "{}" });
  assert.equal((await bp.forBot(db, "telegram")).applied.account, "carlosvpn_bot");
});

test("Telegram: nombre por idioma y foto solo cuando cambian; descripciones editadas encima de las de siempre", async () => {
  const calls = [];
  const tg = { call: async (m, p) => { calls.push([m, p]); return true; }, setProfilePhoto: async (buf) => { calls.push(["photo", buf.length]); } };
  const api = { asset: async () => Buffer.alloc(10) };
  const r = await menu.setupMenu(tg, { brand: "Carlos VPN", defaultLang: "ru", about: { es: "Mi descripción" } });
  assert.equal(r.failed, 0);
  assert.equal(calls.find(([m, p]) => m === "setMyDescription" && p.language_code === "es")[1].description, "Mi descripción");
  assert.match(calls.find(([m, p]) => m === "setMyDescription" && p.language_code === "en")[1].description, /^Carlos VPN: a fast/);
  calls.length = 0;
  const p = { version: 3, profile: { name: { ru: "КарлосВПН", es: "Carlos VPN" }, photo: "abcdef123456" }, photo_url: "/api/msg-assets/abcdef123456", applied: null };
  const out = await menu.applyIdentity(tg, api, p, { defaultLang: "ru", account: "carlosvpn_bot" });
  assert.equal(out.ok, true); assert.equal(out.photo, "abcdef123456");
  assert.deepEqual(calls.filter(([m]) => m === "setMyName")[0][1], { name: "КарлосВПН" });
  assert.equal(calls.find(([m, q]) => m === "setMyName" && q.language_code === "es")[1].name, "Carlos VPN");
  assert.equal(calls.find(([m, q]) => m === "setMyName" && q.language_code === "en")[1].name, "", "sin nombre en ese idioma: el de @BotFather");
  assert.ok(calls.some(([m]) => m === "photo"));
  // Misma versión y mismo bot: nada. Cambió solo otra cosa (versión nueva): ni nombres ni foto se repiten.
  calls.length = 0;
  assert.equal(await menu.applyIdentity(tg, api, { ...p, applied: { version: 3, account: "carlosvpn_bot", names: out.names, photo: out.photo } }, { account: "carlosvpn_bot" }), null);
  const again = await menu.applyIdentity(tg, api, { ...p, version: 4, applied: { version: 3, account: "carlosvpn_bot", names: out.names, photo: out.photo } }, { account: "carlosvpn_bot" });
  assert.equal(again.ok, true); assert.equal(calls.length, 0);
});
