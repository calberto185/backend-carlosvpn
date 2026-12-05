// Tienda pública (vpnshop) + compra desde el área de clientes: catálogo por país sin sesión, orden con su cuenta,
// comprobante (imagen/PDF validado por contenido), avisos al admin por Telegram (con el archivo), correo y WhatsApp,
// tiempo real y alta del servicio al confirmar.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const countries = require("../src/admin/countries");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const methods = require("../src/payments/methods");
const portal = require("../src/portal/service");
const { createApi } = require("../src/bots/telegram/backend");
const { dispatchEmail } = require("../src/notify/email");
const { dispatchAdminWhatsapp } = require("../src/notify/whatsapp");
const { portalFor } = require("../src/routes/shop");
const { bus } = require("../src/lib/events");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me", defaultLocale: "es",
  sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32), serviceKey: SVC, graceDays: 3, adminTelegramIds: ["900001"],
  adminEmails: ["admin@carlosvm.me"], adminWhatsapp: ["+51999888777"], callmebotKey: "123456", smtp: { host: "smtp.test", from: "vpn@test.com" }, allowInsecurePanelUrls: true, paymentHoldHours: 24 };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from("%PDF-1.4\n" + "x".repeat(100));

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual", ru: "Месяц" }, descriptions: { es: "Todo ilimitado" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true, country_prices: [{ country: "PE", amount: 18, currency: "PEN" }] });
  await plans.createPlan(db, { id: "oculto", names: { es: "Oculto" }, price: { amount: 1, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 1, panel_ids: ["rw1"], active: true, visible: false });
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "987654321", holder: "Carlos V." }, instructions: { es: "Yapea al número" }, countries: ["PE"], active: true });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, json: ct.includes("json") ? await r.json() : null, buf: ct.includes("json") ? null : Buffer.from(await r.arrayBuffer()) };
  };
  const adm = (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json.token;
  // Cliente con cuenta web
  const c = (await call("/api/clients", { method: "POST", token: adm, body: { name: "Lucía", email: "lucia@test.pe", whatsapp: "+51911222333", country: "PE" } })).json.client;
  await portal.adminSetPassword(s0(db), c, "Clave-Temporal-11"); // se cambia abajo
  const jar = {};
  const web = async (path, { method = "GET", body, raw, type } = {}) => {
    const headers = { "x-requested-with": "carlosvpn-portal", ...(raw ? { "content-type": type } : body ? { "content-type": "application/json" } : {}) };
    const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "); if (ck) headers.cookie = ck;
    const r = await fetch(base + path, { method, headers, body: raw || (body ? JSON.stringify(body) : undefined) });
    for (const x of r.headers.getSetCookie()) { const [kv] = x.split(";"); const [k, v] = kv.split("="); jar[k.trim()] = v; }
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, body: ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()), headers: r.headers };
  };
  // Entra (sin Telegram: código por correo) y cambia la clave temporal
  const l = await web("/api/portal/login", { method: "POST", body: { login: "lucia@test.pe", password: "Clave-Temporal-11" } });
  await dispatchEmail(db, CFG, { transport: { sendMail: async (m) => { jar.__code = m.text.match(/\b(\d{6})\b/)[1]; } } });
  await web("/api/portal/verify", { method: "POST", body: { challenge: l.body.challenge, code: jar.__code } }); delete jar.__code;
  await web("/api/portal/password", { method: "POST", body: { current: "Clave-Temporal-11", password: "Clave-De-Lucia-2026" } });
  return { db, call, adm, web, client: c, bot: createApi({ baseUrl: base, serviceKey: SVC }) };
}
const s0 = (db) => db;

test("tienda pública: países, catálogo sin datos de cuentas, sin sesión y solo lectura", async (t) => {
  const s = await boot(t);
  const info = (await s.call("/api/shop/info", { headers: { "x-forwarded-host": "vpnshop.carlosvm.xyz", "cf-ipcountry": "PE" } })).json;
  assert.equal(info.portal_url, "https://mivpn.carlosvm.xyz", "el respaldo lleva al área de clientes del respaldo");
  assert.equal(info.country_hint, "PE");
  assert.equal(portalFor(CFG, "vpnshop.carlosvm.me"), "https://mivpn.carlosvm.me");
  const cs = (await s.call("/api/shop/countries")).json.countries;
  assert.ok(cs.some((c) => c.code === "PE"));
  const cat = (await s.call("/api/shop/catalog?country=PE&lang=es")).json;
  assert.deepEqual(cat.plans.map((p) => [p.id, p.price.amount, p.price.currency]), [["mensual", 18, "PEN"]], "solo planes visibles, con precio local");
  assert.equal(cat.plans[0].description, "Todo ilimitado");
  assert.deepEqual(cat.methods, [{ id: "yape", type: "mobile_wallet", automatic: false, name: "Yape" }], "sin número de cuenta en la tienda pública");
  assert.equal((await s.call("/api/shop/catalog?country=ZZ")).status, 404);
  assert.equal((await s.call("/api/shop/catalog", { method: "POST", body: {} })).status, 405);
});

test("compra desde el área de clientes: orden, comprobante, avisos al admin por todos los canales y alta al confirmar", async (t) => {
  const s = await boot(t);
  const events = []; const on = (e) => events.push(e); bus.on("event", on); t.after(() => bus.off("event", on));
  assert.equal((await s.web("/api/portal/shop/catalog?country=PE")).body.plans.length, 1);
  const o = await s.web("/api/portal/orders", { method: "POST", body: { plan_id: "mensual", country: "PE", method_id: "yape" } });
  assert.equal(o.status, 201);
  const order = o.body.order;
  assert.equal(order.amount, 18); assert.equal(order.method.details.account, "987654321"); assert.equal(order.method.instructions, "Yapea al número"); assert.equal(order.plan_name, "Mensual");
  assert.equal((await s.web("/api/portal/orders", { method: "POST", body: { plan_id: "mensual", country: "PE", method_id: "yape" } })).body.reused, true, "doble clic no crea otra");
  // Comprobante: se valida por contenido
  assert.equal((await s.web(`/api/portal/orders/${order.id}/proof`, { method: "POST", raw: Buffer.from("<html>no soy imagen</html>"), type: "image/png" })).body.error, "bad_type");
  assert.equal((await s.web(`/api/portal/orders/${order.id}/proof`, { method: "POST", raw: Buffer.alloc(5 * 1024 * 1024 + 10, 1), type: "image/png" })).body.error, "too_large");
  assert.equal((await s.web(`/api/portal/orders/${order.id}/proof`, { method: "POST", raw: Buffer.alloc(6 * 1024 * 1024, 1), type: "image/png" })).status, 413);
  const up = await s.web(`/api/portal/orders/${order.id}/proof?reference=OP-123`, { method: "POST", raw: PNG, type: "image/png" });
  assert.equal(up.status, 200); assert.equal(up.body.order.state, "verifying"); assert.equal(up.body.order.evidence_file.mime, "image/png"); assert.equal(up.body.order.reference, "OP-123");
  await new Promise((r) => setImmediate(r));
  assert.ok(events.some((e) => e.type === "payment" && e.action === "reported" && e.client_id === s.client.id), "aviso en tiempo real al panel y al cliente");

  // Telegram: el bot recibe el aviso con el archivo y lo descarga con la clave de servicio
  const tgItem = (await s.bot.claim("telegram")).items.find((x) => x.kind === "admin_payment");
  assert.equal(tgItem.file, order.id); assert.match(tgItem.text, /🌐 Web/); assert.match(tgItem.text, /OP-123/);
  const f = await s.bot.paymentProof(order.id);
  assert.equal(f.type, "image/png"); assert.ok(f.buf.equals(PNG));
  // Correo al admin con el comprobante adjunto
  const mails = [];
  await dispatchEmail(s.db, CFG, { transport: { sendMail: async (m) => { mails.push(m); } } });
  const am = mails.find((m) => m.to === "admin@carlosvm.me");
  assert.match(am.subject, /Pago por atender: mensual · 18 PEN/); assert.equal(am.attachments[0].contentType, "image/png"); assert.match(am.text, /panelvpn\.carlosvm\.me\/payments/);
  // WhatsApp al admin por CallMeBot
  const calls = [];
  const wa = await dispatchAdminWhatsapp(s.db, CFG, { fetchImpl: async (u) => { calls.push(u); return { ok: true, status: 200, text: async () => "Message queued" }; } });
  assert.equal(wa.sent, 1); assert.match(calls[0], /^https:\/\/api\.callmebot\.com\/whatsapp\.php\?phone=%2B51999888777&text=.*&apikey=123456$/);
  // Panel: ver el comprobante (seguro: nosniff + sandbox)
  const pv = await s.call(`/api/payments/${order.id}/proof`, { token: s.adm });
  assert.equal(pv.status, 200); assert.equal(pv.headers.get("x-content-type-options"), "nosniff"); assert.match(pv.headers.get("content-security-policy"), /sandbox/); assert.ok(pv.buf.equals(PNG));
  assert.equal((await s.call(`/api/payments/${order.id}/proof`)).status, 401);
  // Cambiar el comprobante (PDF) mientras está en revisión: vuelve a avisar
  const up2 = await s.web(`/api/portal/orders/${order.id}/proof`, { method: "POST", raw: PDF, type: "application/pdf" });
  assert.equal(up2.body.order.evidence_file.mime, "application/pdf");
  assert.ok((await s.bot.claim("telegram")).items.some((x) => x.kind === "admin_payment" && /Comprobante actualizado/.test(x.text)));
  // Confirma el admin → alta del servicio; el cliente ve su enlace
  assert.equal((await s.call(`/api/payments/${order.id}/confirm`, { method: "POST", token: s.adm, body: {} })).status, 200);
  const done = (await s.web(`/api/portal/orders/${order.id}`)).body.order;
  assert.equal(done.state, "paid"); assert.equal(done.fulfillment, "done"); assert.match(done.subscription_url, /^https:\/\/vpn\.carlosvm\.me\/s\//);
  assert.equal((await s.web(`/api/portal/orders/${order.id}/proof`, { method: "POST", raw: PNG, type: "image/png" })).status, 409, "orden cerrada");
});

test("las órdenes de otro cliente no se ven ni se tocan", async (t) => {
  const s = await boot(t);
  const other = (await s.call("/api/clients", { method: "POST", token: s.adm, body: { name: "Otro", email: "otro@test.pe", country: "PE" } })).json.client;
  const p = (await s.call("/api/payments", { method: "POST", token: s.adm, body: { client_id: other.id, plan_id: "mensual", country: "PE", method_id: "yape" } })).json;
  const id = (p.payment || p.order || p).id;
  assert.equal((await s.web(`/api/portal/orders/${id}`)).status, 404);
  assert.equal((await s.web(`/api/portal/orders/${id}/proof`, { method: "POST", raw: PNG, type: "image/png" })).status, 404);
});
