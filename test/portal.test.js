// Área de clientes (mivpn): acceso con contraseña creada desde el bot, código por Telegram en dispositivos nuevos,
// bloqueo por intentos, sesiones, datos propios (y nunca ajenos), chat y tiempo real solo de lo suyo.
const test = require("node:test");
const assert = require("node:assert/strict");
const WebSocket = require("ws");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const { stubPanel, TOKEN } = require("./helpers/rwstub");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const countries = require("../src/admin/countries");
const plans = require("../src/admin/plans");
const ops = require("../src/admin/ops");
const remna = require("../src/admin/remna");
const clients = require("../src/admin/clients");
const { attachRealtime } = require("../src/realtime/ws");
const { createApi } = require("../src/bots/telegram/backend");

const SVC = "s".repeat(40), PW = "una-clave-larga-123", CPW = "Mi-clave-segura-2026";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "https://t.me/soporte", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", defaultLocale: "es",
  sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32), serviceKey: SVC, graceDays: 3, adminTelegramIds: ["900001"], smtp: {}, allowInsecurePanelUrls: true };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db); await db.collection("settings").insertOne({ id: "portal_contacts", email: false, telegram: false, whatsapp: false }); // estas pruebas no tratan de datos obligatorios
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const stub = await stubPanel(t);
  await ops.addPanel(db, { id: "rw1", sub_url: "https://sub.test" });
  await remna.setPanelCredentials(db, CFG, "rw1", { api_url: stub.url, api_token: TOKEN });
  await plans.createPlan(db, { id: "mensual", names: { es: "Mensual" }, price: { amount: 5, currency: "USD" }, duration_days: 30, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: ["rw1"], active: true, visible: true });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  const rt = attachRealtime(server, { db, cfg: CFG });
  t.after(() => { rt.close(); server.closeAllConnections(); server.close(); });
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  const api = createApi({ baseUrl: base, serviceKey: SVC });
  for (const [id, user, name, email] of [[111, "juanvpn", "Juan", "juan@test.com"], [222, "ana_ru", "Ана", "ana@test.ru"]]) await api.register({ telegram_id: id, telegram_username: user, name, country: "PE", email, lang: "es", tc: true });
  const cl = async (tid) => db.collection("clients").findOne({ telegram_id: tid });
  for (const tid of [111, 222]) { const sub = (await remna.provisionFromPlan(db, CFG, { plan_id: "mensual", label: `sub-${tid}` }, { publicBaseUrl: CFG.publicBaseUrl })).doc; await clients.linkSubscription(db, (await cl(tid)).id, sub.id); }
  // Navegador de prueba: guarda cookies y manda la cabecera anti-CSRF.
  const browser = () => {
    const jar = {};
    const call = async (path, { method = "GET", body, csrf = true, origin } = {}) => {
      const headers = { ...(body ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-requested-with": "carlosvpn-portal" } : {}), ...(origin ? { origin } : {}) };
      const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "); if (ck) headers.cookie = ck;
      const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      for (const c of r.headers.getSetCookie()) { const [kv, ...attrs] = c.split(";"); const [k, v] = kv.split("="); if (/Max-Age=0/.test(c)) delete jar[k.trim()]; else jar[k.trim()] = v; assert.ok(/HttpOnly/.test(c) && /SameSite=Strict/.test(c) && /Secure/.test(c) && /Path=\/api\/portal/.test(c), `cookie segura: ${c}`); }
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    return { call, jar };
  };
  const codeFor = async (tid) => (await db.collection("outbox").find({ kind: "portal_code", to: String(tid) }).toArray()).pop().text;
  return { db, api, base, port, browser, cl, codeFor };
}
const tokenOf = (url) => url.split("#")[1];

test("crear contraseña con el enlace del bot, entrar con código por Telegram, sesión y dispositivo de confianza", async (t) => {
  const s = await boot(t);
  const link = await s.api.portalLink(111);
  assert.match(link.url, /^https:\/\/mivpn\.carlosvm\.me\/activar#[\w-]{40,}$/); assert.equal(link.has_password, false);
  assert.deepEqual(link.logins, ["juan@test.com", "juanvpn", "111"]);
  const b = s.browser();
  assert.equal((await b.call(`/api/portal/setup/${tokenOf(link.url)}`)).body.name, "Juan");
  assert.equal((await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: CPW }, csrf: false })).status, 403, "sin cabecera anti-CSRF no");
  assert.equal((await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: CPW }, origin: "https://evil.example" })).status, 403, "otro origen no");
  assert.equal((await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: "corta" } })).status, 400);
  assert.equal((await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: CPW } })).body.ok, true);
  assert.equal((await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: CPW } })).status, 404, "el enlace sirve una sola vez");
  const c = await s.cl(111);
  assert.ok(c.portal.password_hash.startsWith("scrypt$") && !JSON.stringify(c).includes(CPW), "la contraseña no se guarda en claro");
  // Dispositivo nuevo: contraseña correcta → código por Telegram
  assert.equal((await b.call("/api/portal/login", { method: "POST", body: { login: "juan@test.com", password: "mala-clave-123" } })).status, 401);
  const l = await b.call("/api/portal/login", { method: "POST", body: { login: "@JuanVPN", password: CPW } });
  assert.ok(l.body.challenge); assert.equal(l.body.sent_to, "Telegram @ju***n");
  const code = await s.codeFor(111); assert.match(code, /^\d{6}$/);
  const bad = await b.call("/api/portal/verify", { method: "POST", body: { challenge: l.body.challenge, code: code === "000000" ? "111111" : "000000" } });
  assert.equal(bad.status, 401); assert.equal(bad.body.left, 4);
  assert.equal((await b.call("/api/portal/me")).status, 401, "sin código no hay sesión");
  assert.equal((await b.call("/api/portal/verify", { method: "POST", body: { challenge: l.body.challenge, code } })).body.ok, true);
  assert.ok(b.jar.cvpn_portal && b.jar.cvpn_pdev);
  assert.equal(await s.codeFor(111), "", "el código se borra de la cola al usarse");
  const me = await b.call("/api/portal/me");
  assert.equal(me.body.client.name, "Juan"); assert.equal(me.body.devices.length, 1); assert.equal(me.body.devices[0].current, true);
  assert.ok((await s.db.collection("outbox").find({ kind: "portal_login", to: "111" }).toArray()).length, "aviso de nuevo inicio de sesión por Telegram");
  // Cerrar sesión y volver a entrar desde el mismo dispositivo: ya no pide código (también con el ID de Telegram)
  await b.call("/api/portal/logout", { method: "POST" });
  assert.equal((await b.call("/api/portal/me")).status, 401);
  assert.deepEqual((await b.call("/api/portal/login", { method: "POST", body: { login: "111", password: CPW } })).body, { ok: true });
  // Otro navegador (sin la cookie del dispositivo) sí pide código
  assert.ok((await s.browser().call("/api/portal/login", { method: "POST", body: { login: "juan@test.com", password: CPW } })).body.challenge);
  // «Cerrar todo»: sesiones y dispositivos fuera
  await b.call("/api/portal/logout-all", { method: "POST" });
  assert.equal((await b.call("/api/portal/me")).status, 401);
  assert.ok((await b.call("/api/portal/login", { method: "POST", body: { login: "111", password: CPW } })).body.challenge, "tras cerrar todo, el dispositivo vuelve a pedir código");
});

test("bloqueo tras 5 intentos fallidos (aunque luego la contraseña sea correcta) y aviso al cliente", async (t) => {
  const s = await boot(t);
  const link = await s.api.portalLink(222);
  const b = s.browser();
  await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: CPW } });
  for (let i = 0; i < 4; i++) assert.equal((await b.call("/api/portal/login", { method: "POST", body: { login: "ana@test.ru", password: `mal-${i}-xxxxxx` } })).status, 401);
  assert.equal((await b.call("/api/portal/login", { method: "POST", body: { login: "ana@test.ru", password: "mal-5-xxxxxx" } })).status, 423);
  assert.equal((await b.call("/api/portal/login", { method: "POST", body: { login: "ana@test.ru", password: CPW } })).status, 423, "bloqueado aunque acierte");
  assert.ok((await s.db.collection("outbox").find({ kind: "portal_locked", to: "222" }).toArray()).length);
  assert.equal((await b.call("/api/portal/login", { method: "POST", body: { login: "nadie@x.com", password: CPW } })).status, 401, "usuario inexistente: misma respuesta");
  assert.ok((await s.db.collection("audit_log").find({ action: "portal_login_failed" }).toArray()).length >= 4);
});

async function loggedIn(s, tid, login) {
  const link = await s.api.portalLink(tid);
  const b = s.browser();
  await b.call("/api/portal/setup", { method: "POST", body: { token: tokenOf(link.url), password: CPW } });
  const l = await b.call("/api/portal/login", { method: "POST", body: { login, password: CPW } });
  await b.call("/api/portal/verify", { method: "POST", body: { challenge: l.body.challenge, code: await s.codeFor(tid) } });
  return b;
}

test("mi VPN: solo mis suscripciones, mi enlace/QR, mis pagos; el chat llega a soporte; nunca datos de otro cliente", async (t) => {
  const s = await boot(t);
  const juan = await loggedIn(s, 111, "juanvpn");
  const st = await juan.call("/api/portal/status");
  assert.equal(st.status, 200); assert.deepEqual(st.body.subscriptions.map((x) => x.label), ["sub-111"]);
  assert.ok(st.body.apps.ios);
  const mine = st.body.subscriptions[0].id;
  const acc = await juan.call(`/api/portal/subscriptions/${mine}/access`);
  const sub = await s.db.collection("subscriptions").findOne({ id: mine });
  assert.equal(acc.body.url, `https://vpn.carlosvm.me/s/${sub.sub_token}`); assert.match(acc.body.qr, /^data:image\/png;base64,/);
  const other = (await s.db.collection("subscriptions").find({ label: "sub-222" }).toArray())[0].id;
  assert.equal((await juan.call(`/api/portal/subscriptions/${other}/access`)).status, 404, "el enlace de otro cliente no");
  assert.equal((await juan.call(`/api/portal/subscriptions/${other}/hwid/HW-1`, { method: "DELETE" })).status, 404);
  // Soporte por la web
  assert.equal((await juan.call("/api/portal/chat", { method: "POST", body: { text: "Hola desde la web" } })).status, 201);
  const m = (await s.db.collection("messages").find({ direction: "in" }).toArray())[0];
  assert.equal(m.channel, "web");
  assert.ok((await s.db.collection("outbox").find({ kind: "admin_message", to: "900001" }).toArray()).some((o) => /Hola desde la web/.test(o.text) && /escribió desde la web/.test(o.text)));
  assert.deepEqual((await juan.call("/api/portal/chat")).body.messages.map((x) => x.text), ["Hola desde la web"]);
  // Cambiar contraseña: exige la actual
  assert.equal((await juan.call("/api/portal/password", { method: "POST", body: { current: "mala-clave-123", password: "Otra-clave-segura-1" } })).status, 401);
  assert.equal((await juan.call("/api/portal/password", { method: "POST", body: { current: CPW, password: "Otra-clave-segura-1" } })).body.ok, true);
  assert.equal((await juan.call("/api/portal/me")).status, 200, "la sesión actual sigue");
  // Una sesión del panel de admin no sirve en el portal (y viceversa)
  const adm = (await (await fetch(s.base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@test.com", password: PW, mode: "token" }) })).json()).token;
  assert.equal((await fetch(s.base + "/api/portal/me", { headers: { cookie: `cvpn_portal=${adm}` } })).status, 401);
  assert.equal((await fetch(s.base + "/api/me", { headers: { cookie: `cvpn_session=${juan.jar.cvpn_portal}` } })).status, 401);
});

test("tiempo real del área de clientes: cada cliente solo recibe avisos de su propio chat", async (t) => {
  const s = await boot(t);
  const juan = await loggedIn(s, 111, "juanvpn");
  const origin = `http://127.0.0.1:${s.port}`;
  const open = (headers) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/api/portal/ws`, { headers }); const got = [];
    ws.on("message", (m) => got.push(JSON.parse(String(m)))); ws.on("open", () => resolve({ ws, got })); ws.on("unexpected-response", (_q, r) => resolve({ status: r.statusCode })); ws.on("error", () => {});
  });
  assert.equal((await open({ origin })).status, 401);
  assert.equal((await open({ origin: "https://evil.example", cookie: `cvpn_portal=${juan.jar.cvpn_portal}` })).status, 403);
  const w = await open({ origin, cookie: `cvpn_portal=${juan.jar.cvpn_portal}` });
  assert.equal(w.got.length >= 0, true);
  await s.api.message(222, "mensaje de Ana"); // otro cliente
  await juan.call("/api/portal/chat", { method: "POST", body: { text: "hola" } });
  await new Promise((r) => setTimeout(r, 150));
  const juanId = (await s.cl(111)).id;
  assert.ok(w.got.some((e) => e.type === "message" && e.client_id === juanId));
  assert.ok(!w.got.some((e) => e.type === "message" && e.client_id !== juanId), "nada de otros clientes");
  w.ws.close();
});
