// Tiempo real por WebSocket (/api/ws): autenticación, origen, qué recibe cada uno y que no viaja contenido.
const test = require("node:test");
const assert = require("node:assert/strict");
const WebSocket = require("ws");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const countries = require("../src/admin/countries");
const { attachRealtime } = require("../src/realtime/ws");
const { createApi } = require("../src/bots/telegram/backend");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32), serviceKey: SVC, graceDays: 3, adminTelegramIds: ["900001"], smtp: {} };

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "soporte@test.com", password: PW, role: "support" });
  await auth.createUser(db, { email: "cliente@test.com", password: PW, role: "client" });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  const rt = attachRealtime(server, { db, cfg: CFG });
  t.after(() => { rt.close(); server.closeAllConnections(); server.close(); });
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  const login = async (email) => (await (await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PW, mode: "token" }) })).json()).token;
  const api = createApi({ baseUrl: base, serviceKey: SVC });
  await api.register({ telegram_id: 111, telegram_username: "juanvpn", name: "Juan", country: "PE", email: "juan@test.com", lang: "es", tc: true });
  return { db, base, port, login, api };
}
// Abre un socket y junta lo que recibe. Resuelve con el código HTTP si el servidor lo rechaza.
function connect(port, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers });
    const got = [];
    ws.on("message", (m) => got.push(JSON.parse(String(m))));
    ws.on("open", () => resolve({ ws, got, ok: true }));
    ws.on("unexpected-response", (_req, res) => resolve({ ok: false, status: res.statusCode }));
    ws.on("error", () => {});
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("WebSocket: solo con sesión y desde el mismo origen; el panel recibe avisos sin contenido y el bot el aviso de cola", async (t) => {
  const s = await boot(t);
  const sup = await s.login("soporte@test.com"), cli = await s.login("cliente@test.com");
  const origin = `http://127.0.0.1:${s.port}`;
  assert.equal((await connect(s.port, { origin })).status, 401, "sin sesión no entra");
  assert.equal((await connect(s.port, { origin: "https://evil.example", cookie: `cvpn_session=${sup}` })).status, 403, "otro origen no entra (CSWSH)");
  assert.equal((await connect(s.port, { cookie: `cvpn_session=${sup}` })).status, 403, "sin Origin no entra");
  assert.equal((await connect(s.port, { "x-service-key": "x".repeat(40) })).status, 401, "clave de servicio falsa");
  const panel = await connect(s.port, { origin, cookie: `cvpn_session=${sup}` });
  const noPerm = await connect(s.port, { origin, cookie: `cvpn_session=${cli}` });
  const bot = await connect(s.port, { "x-service-key": SVC });
  assert.ok(panel.ok && noPerm.ok && bot.ok);
  await wait(50);
  assert.equal(panel.got[0].type, "hello");
  // El cliente escribe por el bot (sin conversación abierta: aviso a los admins por Telegram)
  await s.api.message(111, "Hola, necesito ayuda");
  await wait(100);
  const ev = panel.got.find((e) => e.type === "message");
  assert.ok(ev, "el panel se entera al instante"); assert.equal(ev.direction, "in"); assert.ok(ev.client_id);
  assert.ok(!JSON.stringify(panel.got).includes("necesito ayuda"), "el evento no lleva el texto: se pide por la API");
  assert.ok(!noPerm.got.some((e) => e.type === "message"), "un rol sin permiso de mensajes no recibe nada");
  assert.ok(bot.got.some((e) => e.type === "outbox" && e.channel === "telegram"), "el bot sabe que hay algo que entregar");
  assert.ok(!bot.got.some((e) => e.type === "message"), "el bot no recibe eventos del panel");
  // El navegador no puede mandar nada útil ni grande
  panel.ws.send("x".repeat(2048)); await wait(100);
  assert.equal(panel.ws.readyState, WebSocket.CLOSED, "más de 1 KB cierra el socket");
  for (const c of [noPerm, bot]) c.ws.close();
});
