// Comprobantes firmados: PDF por cada transacción de dinero, firma Ed25519 y verificación pública.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const fin = require("../src/finance");
const receipts = require("../src/receipts");

const PW = "una-clave-larga-123";
async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), smtp: {}, adminTelegramIds: [] };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin", name: "Carlos" });
  await auth.createUser(db, { email: "sop@test.com", password: PW, role: "support" });
  await db.collection("clients").insertOne({ id: "c1", name: "Iván Petrov", email: "ivan@test.ru", lang: "ru" });
  const base = { client_id: "c1", amount: 4.5, list_amount: 5, discount: { code: "R7XK", off: 0.5 }, currency: "USD", lang: "ru", plan_id: "mensual",
    plan_snapshot: { names: { es: "Mensual", ru: "Месячный" }, duration_days: 30 }, method_type: "cryptobot", method_snapshot: { names: { es: "CryptoBot" } }, renew_mode: "keep", gateway_ref: "INV-99" };
  await db.collection("payments").insertOne({ id: "pay-paid-1", ...base, state: "paid", paid_at: new Date("2026-12-07T15:00:00Z") });
  await db.collection("payments").insertOne({ id: "pay-pend-1", ...base, state: "pending" });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { token, method = "GET", body } = {}) => {
    const r = await fetch(url + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, buf: ct.includes("pdf") ? Buffer.from(await r.arrayBuffer()) : null, json: ct.includes("json") ? await r.json() : null };
  };
  const login = async (e) => (await call("/api/auth/login", { method: "POST", body: { email: e, password: PW, mode: "token" } })).json.token;
  return { db, cfg, call, adm: await login("admin@test.com"), sup: await login("sop@test.com") };
}

test("pago confirmado: PDF firmado, siempre el mismo archivo, verificable; alterado → firma inválida", async (t) => {
  const s = await boot(t);
  assert.equal((await s.call("/api/receipts/payment/pay-pend-1/pdf", { token: s.adm })).status, 409, "sin pagar no hay comprobante");
  assert.equal((await s.call("/api/receipts/payment/nada/pdf", { token: s.adm })).status, 404);
  const d1 = await s.call("/api/receipts/payment/pay-paid-1/pdf", { token: s.adm });
  assert.equal(d1.status, 200); assert.equal(d1.buf.subarray(0, 5).toString(), "%PDF-");
  const number = d1.headers.get("x-receipt-number");
  assert.match(number, /^CV-\d{4}-000001$/); assert.match(d1.headers.get("content-disposition"), /comprobante-CV-/);
  const d2 = await s.call("/api/receipts/payment/pay-paid-1/pdf", { token: s.adm });
  assert.equal(d2.headers.get("x-receipt-number"), number, "no se emite otro si nada cambió");
  assert.ok(d1.buf.equals(d2.buf), "el mismo archivo");

  const rc = await s.db.collection("receipts").findOne({ number });
  assert.ok(!JSON.stringify(await s.db.collection("settings").findOne({ id: "receipt_keys" })).includes("PRIVATE KEY"), "clave privada cifrada");
  // Verificación pública
  const v = await s.call(`/api/portal/receipts/verify/${rc.code.toLowerCase().replace("-", "")}`);
  assert.equal(v.status, 200); assert.equal(v.json.valid, true); assert.equal(v.json.number, number);
  assert.equal(v.json.summary.client, "I**n P****v", "nombre enmascarado"); assert.equal(v.json.summary.amount, 4.5);
  assert.equal(v.json.pdf_sha256, crypto.createHash("sha256").update(d1.buf).digest("hex"), "la huella del archivo descargado coincide");
  assert.equal((await s.call("/api/portal/receipts/verify/AAAAA-AAAAA")).status, 404);
  // Firma comprobable por cuenta propia con la clave pública
  const key = (await s.call("/api/portal/receipts/key")).json;
  assert.equal(crypto.verify(null, Buffer.from(receipts.canonical(rc.payload)), crypto.createPublicKey(key.public_key_pem), Buffer.from(rc.signature, "base64")), true);
  // Datos alterados en la base → la firma ya no cuadra
  await s.db.collection("receipts").updateOne({ id: rc.id }, { $set: { payload: { ...rc.payload, data: { ...rc.payload.data, amount: 0.01 } } } });
  const bad = (await s.call(`/api/portal/receipts/verify/${rc.code}`)).json;
  assert.equal(bad.signature_ok, false); assert.equal(bad.valid, false);
});

test("Finanzas: comprobante por movimiento; editado → reemplazado; anulado → anulado; permisos", async (t) => {
  const s = await boot(t);
  const e = await fin.createEntry(s.db, { type: "expense", date: "2026-12-07", amount: 20, currency: "USD", category: (fin.CATEGORIES || { expense: ["other"] }).expense[0], description: "Servidor" }, { by: null });
  assert.equal((await s.call(`/api/receipts/entry/${e.id}/pdf`, { token: s.sup })).status, 403, "soporte no ve Finanzas");
  const a = await s.call(`/api/receipts/entry/${e.id}/pdf`, { token: s.adm });
  assert.equal(a.status, 200);
  await fin.updateEntry(s.db, e.id, { amount: 25 });
  const b = await s.call(`/api/receipts/entry/${e.id}/pdf`, { token: s.adm });
  assert.notEqual(b.headers.get("x-receipt-number"), a.headers.get("x-receipt-number"), "datos nuevos → comprobante nuevo");
  const old = await s.db.collection("receipts").findOne({ number: a.headers.get("x-receipt-number") });
  const vOld = (await s.call(`/api/portal/receipts/verify/${old.code}`)).json;
  assert.equal(vOld.status, "replaced"); assert.equal(vOld.valid, false); assert.equal(vOld.replaced_by, b.headers.get("x-receipt-number"));
  await fin.voidEntry(s.db, e.id, "error de carga");
  const cur = await s.db.collection("receipts").findOne({ number: b.headers.get("x-receipt-number") });
  const vVoid = (await s.call(`/api/portal/receipts/verify/${cur.code}`)).json;
  assert.equal(vVoid.status, "void"); assert.equal(vVoid.void_reason, "error de carga"); assert.equal(vVoid.signature_ok, true);
  const c = await s.call(`/api/receipts/entry/${e.id}/pdf`, { token: s.adm });
  assert.equal(c.headers.get("x-receipt-status"), "void", "anulado: se puede bajar el último, marcado como anulado");
});
