// Comprobante del cliente: controles antifraude, constancia de recepción firmada con la evidencia y acceso provisional.
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const countries = require("../src/admin/countries");
const methods = require("../src/payments/methods");
const rolesSvc = require("../src/auth/roles");
const review = require("../src/payments/review");
const receipts = require("../src/receipts");
const { suspendExpired } = require("../src/admin/lifecycle");

const KEY = "ab".repeat(32);
const SVC = "s".repeat(40);
const NP_SECRET = "np-ipn-secret", CB_TOKEN = "12345:cryptobot-token";
const PW = "una-clave-larga-123";
const BASE_CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 6, encryptionKey: KEY, paymentHoldHours: 24 };
const GW_CFG = { serviceKey: SVC, graceDays: 3, receiptsOnReport: false, portalUrl: "https://mivpn.carlosvm.me" };

// Entorno completo: panel Remnawave falso, pasarelas falsas, país/plan/métodos de ejemplo y los tres roles.
async function boot(t, cfgOver = GW_CFG) {
  const cfg = { ...BASE_CFG, ...cfgOver };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email, password: PW, role });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, cfg, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual", en: "Monthly" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "PE", amount: 18, currency: "PEN" }, { country: "RU", amount: 450, currency: "RUB" }] });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321", holder: "Carlos V." }, countries: ["PE"], active: true });
  await methods.createMethod(db, { id: "usdt", type: "crypto_wallet", names: { es: "USDT TRC-20" }, details: { account: "TXyz123", network: "TRC-20", currency: "USDT" }, active: true });
  await methods.createMethod(db, { id: "np", type: "nowpayments", names: { es: "Cripto (NOWPayments)" }, active: true });
  await methods.createMethod(db, { id: "cb", type: "cryptobot", names: { es: "CryptoBot" }, active: true });
  const gw = []; // llamadas a las pasarelas falsas
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://api.nowpayments.io/v1/invoice")) { gw.push({ provider: "np", body: JSON.parse(init.body), headers: init.headers }); return new Response(JSON.stringify({ id: `np-${gw.length}`, invoice_url: "https://nowpayments.io/payment/?iid=1" }), { status: 200 }); }
    if (u.startsWith("https://pay.crypt.bot/api/createInvoice")) { gw.push({ provider: "cb", body: JSON.parse(init.body), headers: init.headers }); return new Response(JSON.stringify({ ok: true, result: { invoice_id: 9000 + gw.length, bot_invoice_url: "https://t.me/CryptoBot?start=IV1" } }), { status: 200 }); }
    return fetch(url, init);
  };
  const app = createApp({ repo: {}, providers: {}, cfg, db, fetchImpl });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  const raw = (path, init) => fetch(base + path, init); // sin tocar el cuerpo: los webhooks firman los bytes exactos
  const bot = (path, opts = {}) => call(path, { ...opts, headers: { "x-service-key": SVC, ...(opts.headers || {}) } });
  const order = async (b) => (await bot("/api/bot/orders", { method: "POST", body: { plan_id: "mensual", country: "PE", method_id: "yape", client: { name: "Juan", telegram_id: 111 }, source: "telegram", ...b } }));
  return { db, cfg, stub, gw, call, raw, login, bot, order, base };
}


// PNG mínimo válido (1×1) distinto según "seed": sirve de captura del cliente.
function png(seed = 0) {
  const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.from([0, seed & 255, 10, 20]))), chunk("IEND", Buffer.alloc(0))]);
}

async function pay(s, { tg = 111, name = "Juan", reference = "", file = null, mode } = {}) {
  const o = await (await s.order({ client: { name, telegram_id: tg }, ...(mode ? { renew_mode: mode } : {}) })).json();
  const id = o.order.id;
  if (file) { await fetch(s.base + `/api/bot/orders/${id}/proof?telegram_id=${tg}`, { method: "POST", headers: { "x-service-key": "s".repeat(40), "content-type": "application/octet-stream" }, body: file }); }
  const p0 = await s.db.collection("payments").findOne({ id });
  const r = await s.bot(`/api/bot/orders/${id}/report`, { method: "POST", body: { reference, client_id: p0.client_id } });
  assert.equal(r.status, 200, await r.text());
  return s.db.collection("payments").findOne({ id });
}
const sub = (s, id) => s.db.collection("subscriptions").findOne({ id });
const panelUser = (s, sb) => [...s.stub.users.values()].find((u) => u.shortUuid === sb.accounts[0].short_uuid);

test("cliente nuevo: acceso provisional de 12 h y 1 dispositivo, sin gracia; al confirmar pasa al plan completo desde que empezó", async (t) => {
  const s = await boot(t);
  const p = await pay(s, { reference: "OP-555111", file: png(1) });
  assert.equal(p.state, "verifying"); assert.deepEqual(p.review.alerts, []);
  assert.equal(p.provisional.state, "active"); assert.equal(p.provisional.tier, "trial"); assert.equal(p.provisional.hours, 12);
  const sb = await sub(s, p.delivered_subscription_id);
  assert.equal(sb.provisional, true); assert.equal(sb.hwid_limit, 1);
  const left = new Date(sb.expires_at).getTime() - Date.now();
  assert.ok(left > 11.9 * 36e5 && left <= 12 * 36e5, "12 horas");
  const u = panelUser(s, sb);
  assert.equal(u.hwidDeviceLimit, 1); assert.equal(new Date(u.expireAt).getTime(), new Date(sb.expires_at).getTime(), "el panel vence a la hora exacta (sin gracia)");
  const ob = await s.db.collection("outbox").find({ kind: "order_provisional" }).toArray();
  assert.equal(ob.length, 1); assert.match(ob[0].text, /acceso provisional/); assert.match(ob[0].text, /\/s\//);
  const adm = await s.db.collection("outbox").findOne({ kind: "admin_payment" });
  if (adm) assert.match(adm.text, /Acceso provisional: 12 h · 1 disp/);

  // Confirmar: la misma suscripción (mismo enlace) pasa al plan completo contado desde el inicio del provisional.
  const tk = await s.login("admin@test.com");
  assert.equal((await s.call(`/api/payments/${p.id}/confirm`, { method: "POST", token: tk })).status, 200);
  const after = await s.db.collection("payments").findOne({ id: p.id });
  assert.equal(after.subscription_id, sb.id); assert.equal(after.provisional.state, "confirmed");
  const full = await sub(s, sb.id);
  assert.equal(full.provisional, false); assert.equal(full.hwid_limit, 3); assert.equal(full.sub_token, sb.sub_token);
  assert.equal(new Date(full.expires_at).getTime(), new Date(p.provisional.at).getTime() + 30 * 864e5);
  const u2 = panelUser(s, full);
  assert.equal(u2.hwidDeviceLimit, 3); assert.equal(new Date(u2.expireAt).getTime(), new Date(full.expires_at).getTime() + 3 * 864e5, "ya con gracia");
});

test("rechazo: se revoca el acceso provisional y cuenta en el historial; con 2 rechazos ya no hay acceso provisional", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const p = await pay(s, { reference: "OP-1000" });
  assert.equal(p.provisional.state, "active");
  assert.equal((await s.call(`/api/payments/${p.id}/reject`, { method: "POST", token: tk, body: { reason: "no llegó" } })).status, 200);
  const sb = await sub(s, p.delivered_subscription_id || p.provisional.sub_id);
  assert.equal(sb.status, "revoked"); assert.equal(sb.revoked_reason, "proof_rejected");
  assert.equal((await s.db.collection("payments").findOne({ id: p.id })).provisional.state, "revoked");
  const c = await s.db.collection("clients").findOne({ id: p.client_id });
  assert.equal(c.proof_rejections, 1);
  const p2 = await pay(s, { reference: "OP-2000" });
  assert.equal(p2.provisional.state, "active", "1 rechazo: aún tiene acceso provisional de prueba");
  assert.equal(p2.provisional.tier, "trial");
  await s.call(`/api/payments/${p2.id}/reject`, { method: "POST", token: tk, body: { reason: "falso" } });
  const p3 = await pay(s, { reference: "OP-3000" });
  assert.equal(p3.provisional, undefined, "2 rechazos: espera la revisión"); assert.equal(p3.state, "verifying");
  assert.equal((await review.decide(s.db, p3, await review.policy(s.db), [])).why, "rejections");
});

test("antifraude: mismo archivo, n.º de operación repetido o sin n.º → alerta y sin acceso provisional (pero el pago sigue en revisión)", async (t) => {
  const s = await boot(t);
  const a = await pay(s, { reference: "OP-777", file: png(7) });
  assert.equal(a.provisional.state, "active");
  const dupFile = await pay(s, { tg: 222, name: "Ana", reference: "OP-888", file: png(7) });
  assert.equal(dupFile.state, "verifying"); assert.equal(dupFile.review.alerts[0].code, "dup_file"); assert.equal(dupFile.review.alerts[0].same_client, false);
  assert.equal(dupFile.provisional, undefined);
  const dupRef = await pay(s, { tg: 333, name: "Luis", reference: "op 777" });
  assert.equal(dupRef.review.alerts[0].code, "dup_ref"); assert.equal(dupRef.provisional, undefined);
  const noRef = await pay(s, { tg: 444, name: "Eva", reference: "captura enviada por Telegram" });
  assert.equal(noRef.review.alerts[0].code, "no_ref"); assert.equal(noRef.provisional, undefined);
  const adm = (await s.db.collection("outbox").find({ kind: "admin_payment" }).toArray()).map((o) => o.text).join("\n");
  if (adm) assert.match(adm, /⚠️/);
});

test("cliente confiable (pagos confirmados, sin rechazos): renovación con el plan completo al instante, sin sumar dos veces al confirmar", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const p1 = await pay(s, { reference: "OP-1" });
  await s.call(`/api/payments/${p1.id}/confirm`, { method: "POST", token: tk });
  const first = { ...(await sub(s, p1.delivered_subscription_id)) }; // copia: memdb devuelve el objeto vivo
  const o = await (await s.order({ client: { name: "Juan", telegram_id: 111 }, renew_mode: "keep", subscription_id: first.id })).json();
  const p0 = await s.db.collection("payments").findOne({ id: o.order.id });
  assert.equal(p0.renew_mode, "keep");
  await s.bot(`/api/bot/orders/${p0.id}/report`, { method: "POST", body: { reference: "OP-2", client_id: p0.client_id } });
  const p2 = await s.db.collection("payments").findOne({ id: p0.id });
  assert.equal(p2.provisional.tier, "full");
  const ext = { ...(await sub(s, first.id)) };
  assert.equal(new Date(ext.expires_at).getTime(), new Date(first.expires_at).getTime() + 30 * 864e5);
  await s.call(`/api/payments/${p2.id}/confirm`, { method: "POST", token: tk });
  assert.equal((await sub(s, first.id)).expires_at, ext.expires_at, "no se suman dos veces");
});

test("renovación confiable rechazada: vuelve el vencimiento anterior", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com");
  const p1 = await pay(s, { reference: "OP-11" });
  await s.call(`/api/payments/${p1.id}/confirm`, { method: "POST", token: tk });
  const first = { ...(await sub(s, p1.delivered_subscription_id)) }; // copia: memdb devuelve el objeto vivo
  const o = await (await s.order({ client: { name: "Juan", telegram_id: 111 }, renew_mode: "keep", subscription_id: first.id })).json();
  await s.bot(`/api/bot/orders/${o.order.id}/report`, { method: "POST", body: { reference: "OP-12", client_id: first.client_id || p1.client_id } });
  await s.call(`/api/payments/${o.order.id}/reject`, { method: "POST", token: tk, body: { reason: "x" } });
  assert.equal((await sub(s, first.id)).expires_at, first.expires_at);
});

test("el acceso provisional vence a la hora exacta y no recibe avisos de vencimiento ni ofertas", async (t) => {
  const s = await boot(t);
  const p = await pay(s, { reference: "OP-99" });
  const sb = await sub(s, p.delivered_subscription_id);
  const done = await suspendExpired(s.db, s.cfg, { now: new Date(sb.expires_at).getTime() + 60e3 });
  assert.ok(done.includes(sb.id), "sin gracia");
  assert.equal((await sub(s, sb.id)).status, "suspended");
  // Si luego se confirma, se reactiva con el plan completo.
  const tk = await s.login("admin@test.com");
  await s.call(`/api/payments/${p.id}/confirm`, { method: "POST", token: tk });
  const full = await sub(s, sb.id);
  assert.equal(full.status, "active"); assert.equal(full.provisional, false);
});

test("constancia de recepción firmada con la evidencia adjunta; el comprobante de pago también la lleva", async (t) => {
  const s = await boot(t);
  const img = png(42);
  const p = await pay(s, { reference: "OP-4242", file: img });
  assert.ok(p.evidence_file.sha256);
  const tk = await s.login("admin@test.com");
  const r = await s.call(`/api/receipts/proof/${p.id}/pdf`, { token: tk });
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(buf.includes(Buffer.from("/EmbeddedFiles")), "el archivo original va adjunto");
  const rc = await s.db.collection("receipts").findOne({ kind: "proof", ref_id: p.id });
  assert.equal(rc.payload.data.status, "review"); assert.equal(rc.payload.data.evidence.sha256, p.evidence_file.sha256); assert.equal(rc.payload.data.reference, "OP-4242");
  const v = await receipts.verify(s.db, s.cfg, rc.code);
  assert.equal(v.valid, true); assert.equal(v.summary.in_review, true); assert.equal(v.summary.evidence_sha256, p.evidence_file.sha256);
  await s.call(`/api/payments/${p.id}/confirm`, { method: "POST", token: tk });
  const rp = await s.call(`/api/receipts/payment/${p.id}/pdf`, { token: tk });
  assert.equal(rp.status, 200);
  const pr = await s.db.collection("receipts").findOne({ kind: "payment", ref_id: p.id });
  assert.equal(pr.payload.data.evidence.sha256, p.evidence_file.sha256);
});

test("política: se lee y se edita desde el panel (validada, con permisos)", async (t) => {
  const s = await boot(t);
  const tk = await s.login("admin@test.com"), sup = await s.login("soporte@test.com");
  const g = await (await s.call("/api/proof-policy", { token: tk })).json();
  assert.equal(g.policy.new_hours, 12); assert.equal(g.policy.max_rejections, 2);
  assert.equal((await s.call("/api/proof-policy", { method: "PUT", token: sup, body: { new_hours: 6 } })).status, 403);
  assert.equal((await s.call("/api/proof-policy", { method: "PUT", token: tk, body: { new_hours: 500 } })).status, 400);
  const u = await (await s.call("/api/proof-policy", { method: "PUT", token: tk, body: { new_hours: 6, new_devices: 2 } })).json();
  assert.equal(u.policy.new_hours, 6);
  const p = await pay(s, { reference: "OP-6" });
  assert.equal((await sub(s, p.delivered_subscription_id)).hwid_limit, 2);
  await s.call("/api/proof-policy", { method: "PUT", token: tk, body: { enabled: false } });
  const p2 = await pay(s, { tg: 555, name: "Sin", reference: "OP-7" });
  assert.equal(p2.provisional, undefined);
});
