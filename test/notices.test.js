// Avisos de servicio: a quién llegan, por qué medios (push, bots, correo, Happ, mivpn) y cierre con «servicio restablecido».
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { memDb } = require("./helpers/memdb");
const wp = require("../src/lib/webpush");
const push = require("../src/notify/push");
const notices = require("../src/notices");
const { createApp } = require("../src/app");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");

const KEY = "ab".repeat(32);
const DAY = 864e5;
const cfg = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", portalUrl: "https://mivpn.test", publicBaseUrl: "https://vpn.test", encryptionKey: KEY, graceDays: 3, waBotEnabled: true, defaultLocale: "es", smtp: {} };

// Navegador simulado: claves del suscriptor y descifrado RFC 8291 para comprobar lo que recibe.
function fakeBrowser(endpoint) {
  const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub = { endpoint, keys: { p256dh: wp.b64u(ecdh.getPublicKey()), auth: wp.b64u(auth) } };
  const decrypt = (body) => {
    const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
    const shared = ecdh.computeSecret(asPub);
    const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPub]), 32));
    const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
  };
  return { sub, decrypt };
}

test("web push: cifrado aes128gcm que el navegador descifra y firma VAPID válida", async () => {
  const v = wp.generateVapid();
  const b = fakeBrowser("https://fcm.googleapis.com/fcm/send/abc");
  const body = wp.encrypt(b.sub, JSON.stringify({ title: "Hola", body: "Mantenimiento" }));
  assert.deepEqual(b.decrypt(body), { title: "Hola", body: "Mantenimiento" });
  const h = wp.vapidHeader(b.sub.endpoint, { ...v, subject: "mailto:a@b.c" });
  const [, jwt, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, v.public_key);
  const [hd, pl, sg] = jwt.split(".");
  assert.equal(JSON.parse(Buffer.from(pl, "base64url")).aud, "https://fcm.googleapis.com");
  const raw = wp.unb64u(v.public_key);
  const pub = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: wp.b64u(raw.subarray(1, 33)), y: wp.b64u(raw.subarray(33)) }, format: "jwk" });
  assert.equal(crypto.verify("sha256", Buffer.from(`${hd}.${pl}`), { key: pub, dsaEncoding: "ieee-p1363" }, wp.unb64u(sg)), true);
});

async function world() {
  const db = memDb();
  const now = Date.now(), iso = (t) => new Date(t).toISOString();
  const C = [
    { id: "c1", name: "Iván", lang: "ru", telegram_id: 111, whatsapp: "+79990001111", preferred_channel: "whatsapp", marketing_opt_out: true, timezone: "Europe/Moscow" },
    { id: "c2", name: "Ana", lang: "es", telegram_id: 222 },
    { id: "c3", name: "Inactivo", lang: "es", telegram_id: 333 },
    { id: "c4", name: "Bloqueado", lang: "es", telegram_id: 444, state: "bloqueado" },
    { id: "c5", name: "Otro server", lang: "en", telegram_id: 555 },
  ];
  for (const c of C) await db.collection("clients").insertOne(c);
  const sub = (id, client_id, panel, exp, extra = {}) => db.collection("subscriptions").insertOne({ id, client_id, status: "active", expires_at: iso(exp), plan_id: "mensual", sub_token: id + "tok", accounts: [{ panel_id: panel, short_uuid: id }], ...extra });
  await sub("s1", "c1", "rw1", now + 10 * DAY);
  await sub("s2", "c2", "rw1", now - DAY); // en gracia: sigue con servicio
  await sub("s3", "c3", "rw1", now - 30 * DAY, { status: "suspended", suspended_reason: "expired" });
  await sub("s4", "c4", "rw1", now + 10 * DAY);
  await sub("s5", "c5", "rw2", now + 10 * DAY);
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response("", { status: String(url).includes("gone") ? 410 : 201 }); };
  return { db, calls, fetchImpl };
}

test("aviso de mantenimiento a un servidor: llega por push y por su canal preferido (aunque no quiera promociones), con horario en su zona", async () => {
  const { db, calls, fetchImpl } = await world();
  const b1 = fakeBrowser("https://push.test/ok1"), b2 = fakeBrowser("https://push.test/gone2");
  await push.subscribe(db, "c1", b1.sub); await push.subscribe(db, "c2", b2.sub);
  const start = new Date(Date.UTC(2026, 11, 10, 2, 0)), end = new Date(Date.UTC(2026, 11, 10, 4, 0));
  const n = await notices.create(db, { kind: "maintenance", title: { es: "Mantenimiento", ru: "Техработы" }, text: { es: "Reiniciamos el servidor.", ru: "Перезапускаем сервер." },
    audience: { mode: "servers", panel_ids: ["rw1"] }, starts_at: start, ends_at: end, channels: ["push", "telegram", "whatsapp", "email", "happ", "portal"] });
  const pv = await notices.preview(db, cfg, n.id);
  assert.equal(pv.clients, 2, "c1 y c2: c3 suspendido, c4 bloqueado, c5 en otro servidor");
  const sent = await notices.send(db, cfg, n.id, { fetchImpl, wait: true });
  assert.equal(sent.state, "sent"); assert.deepEqual(sent.recipients.sort(), ["c1", "c2"]);
  const ob = await db.collection("outbox").find({ notice_id: n.id }).toArray();
  assert.equal(ob.length, 2, "un solo chat por cliente (preferido)");
  const iv = ob.find((o) => o.client_id === "c1");
  assert.equal(iv.channel, "whatsapp"); assert.equal(iv.kind, "notice"); assert.match(iv.text, /Техработы/); assert.match(iv.text, /05:00/); assert.match(iv.text, /Europe\/Moscow/);
  assert.equal(ob.find((o) => o.client_id === "c2").channel, "telegram");
  // Push: al de c1 le llega descifrable; el de c2 ya no existe (410) y se borra.
  const okCall = calls.find((c) => String(c.url).includes("ok1"));
  assert.equal(b1.decrypt(Buffer.from(okCall.init.body)).title, "🛠 Техработы");
  assert.match(okCall.init.headers.Authorization, /^vapid t=/);
  assert.equal((await db.collection("push_subs").find({ client_id: "c2" }).toArray()).length, 0);
  const st = (await notices.get(db, n.id)).stats;
  assert.equal(st.push.sent, 1); assert.equal(st.push.failed, 1);
  // Banner en Happ y en mivpn mientras dure
  const during = start.getTime() + 30 * 60e3; // dentro de la ventana del aviso (no depende del día en que se corre)
  const ann = await notices.announceFor(db, cfg, { client_id: "c1" }, { now: during });
  assert.match(ann, /^🛠 Техработы: Перезапускаем сервер\./); assert.ok(ann.length <= 200);
  assert.equal(await notices.announceFor(db, cfg, { client_id: "c5" }, { now: during }), null);
  const mine = await notices.forClient(db, cfg, { id: "c2", lang: "es" }, { now: during });
  assert.equal(mine.length, 1); assert.equal(mine[0].title, "🛠 Mantenimiento");
  // «Ya terminó»: deja de verse y los mismos clientes reciben «servicio restablecido» (en su idioma)
  const f = await notices.resolve(db, cfg, n.id, {}, { fetchImpl, wait: true });
  assert.equal(f.kind, "resolved"); assert.deepEqual(f.recipients.sort(), ["c1", "c2"]);
  assert.equal(await notices.announceFor(db, cfg, { client_id: "c1" }), null);
  assert.equal((await notices.forClient(db, cfg, { id: "c2", lang: "es" })).length, 0);
  const r1 = await db.collection("outbox").findOne({ notice_id: f.id, client_id: "c1" });
  assert.match(r1.text, /Сервис восстановлен/);
  const hist = await notices.historyFor(db, cfg, { id: "c2", lang: "es" });
  assert.equal(hist.length, 2);
  await assert.rejects(notices.resolve(db, cfg, n.id, {}, { fetchImpl }), /ya se cerró/);
});

test("a todos con servicio, a clientes concretos, con todos los canales y programado", async () => {
  const { db, fetchImpl } = await world();
  const a = await notices.create(db, { kind: "info", text: { es: "Nueva app disponible" }, audience: { mode: "active" }, channels: ["telegram", "whatsapp"], chat_mode: "all" });
  await notices.send(db, cfg, a.id, { fetchImpl, wait: true });
  const rows = await db.collection("outbox").find({ notice_id: a.id }).toArray();
  assert.deepEqual([...new Set(rows.map((r) => r.client_id))].sort(), ["c1", "c2", "c5"]);
  assert.equal(rows.filter((r) => r.client_id === "c1").length, 2, "c1 por Telegram y WhatsApp");
  assert.match(rows.find((r) => r.client_id === "c5").text, /Nueva app disponible/, "sin texto en inglés: usa el español");
  const b = await notices.create(db, { kind: "incident", text: { es: "Revisamos tu conexión" }, audience: { mode: "clients", client_ids: ["c3"] }, channels: ["telegram"] });
  await notices.schedule(db, b.id, new Date(Date.now() + 60e3));
  assert.equal(await notices.runDue(db, cfg), 0);
  assert.equal(await notices.runDue(db, cfg, { now: Date.now() + 120e3 }), 1);
  assert.equal((await db.collection("outbox").find({ notice_id: b.id }).toArray())[0].to, "333");
  await assert.rejects(notices.create(db, { text: {} }), /mensaje/);
  await assert.rejects(notices.create(db, { text: { es: "x" }, audience: { mode: "servers" } }), /servidor/);
});

test("panel: crear, previsualizar, enviar y cerrar por la API; mivpn: suscribirse a push y ver el aviso", async (t) => {
  const { db, fetchImpl } = await world();
  await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: "una-clave-larga-123", role: "admin" });
  const app = createApp({ repo: {}, providers: {}, cfg: { ...cfg, sessionTtlHours: 12, rateLimitPerMin: 1000 }, db, fetchImpl });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = "GET", body, token } = {}) => { const r = await fetch(base + p, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => null) }; };
  const tk = (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: "una-clave-larga-123", mode: "token" } })).json.token;
  const c = await call("/api/notices", { method: "POST", token: tk, body: { kind: "maintenance", text: { es: "Corte breve" }, audience: { mode: "active" } } });
  assert.equal(c.status, 201);
  const id = c.json.notice.id;
  assert.equal((await call(`/api/notices/${id}/preview`, { token: tk })).json.clients, 3);
  assert.equal((await call(`/api/notices/${id}/send`, { method: "POST", token: tk })).json.notice.state, "sent");
  assert.equal((await call(`/api/notices/${id}`, { method: "DELETE", token: tk })).status, 400);
  const k = await call("/api/portal/push/key");
  assert.equal(wp.unb64u(k.json.key).length, 65);
  const m = await fetch(base + "/api/portal/manifest.webmanifest"); assert.equal(m.status, 200); assert.equal((await m.json()).display, "standalone");
  const rs = await call(`/api/notices/${id}/resolve`, { method: "POST", token: tk, body: {} });
  assert.equal(rs.status, 200); assert.ok(rs.json.follow.id);
  assert.ok((await call("/api/notices", { token: tk })).json.notices.length >= 2);
  assert.ok(!JSON.stringify(await db.collection("settings").findOne({ id: "push_vapid" })).includes("PRIVATE KEY"), "clave privada cifrada");
});
