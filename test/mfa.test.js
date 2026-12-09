// Verificación en dos pasos (Google Authenticator) para el panel y el área de clientes;
// recuperar la contraseña del panel por correo y cambiarla desde la cuenta.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const countries = require("../src/admin/countries");
const clients = require("../src/admin/clients");
const portal = require("../src/portal/service");
const totp = require("../src/lib/totp");

const PW = "una-clave-larga-123", CPW = "Mi-clave-segura-2026";

async function boot(t) {
  const cfg = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", panelUrl: "https://panelvpn.carlosvm.me",
    defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), smtp: { host: "smtp.test", port: 587, from: "no-reply@carlosvm.me" }, adminTelegramIds: [] };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db); await db.collection("settings").insertOne({ id: "portal_contacts", email: false, telegram: false, whatsapp: false }); // estas pruebas no tratan de datos obligatorios
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin", name: "Carlos" });
  await auth.createUser(db, { email: "asis@test.com", password: PW, role: "support" });
  const c = await clients.createClient(db, { name: "Iván", email: "ivan@test.ru", country: "RU", lang: "ru" }, "test");
  const link = await portal.createSetupLink(db, c);
  await portal.completeSetup(db, link.token, CPW);
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  // Navegador del área de clientes (cookies + cabecera anti-CSRF).
  const browser = () => {
    const jar = {};
    const go = async (path, { method = "GET", body } = {}) => {
      const headers = { "x-requested-with": "carlosvpn-portal", ...(body ? { "content-type": "application/json" } : {}) };
      const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "); if (ck) headers.cookie = ck;
      const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      for (const ck2 of r.headers.getSetCookie()) { const [kv] = ck2.split(";"); const [k, v] = kv.split("="); if (/Max-Age=0/.test(ck2)) delete jar[k.trim()]; else jar[k.trim()] = v; }
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    return { go, jar };
  };
  return { db, cfg, call, browser, client: c };
}
// Código de la app: el del paso actual o el de N pasos después (para no repetir uno ya usado).
const codeFor = (secret, ahead = 0) => totp.codeAt(secret, totp.stepOf() + ahead);

test("TOTP: vectores del RFC 6238 y tolerancia de ±30 s", () => {
  const s = totp.base32(Buffer.from("12345678901234567890"));
  assert.equal(totp.codeAt(s, 1), "287082"); assert.equal(totp.codeAt(s, Math.floor(1111111109 / 30)), "081804");
  const now = Date.now(), st = totp.stepOf(now);
  assert.equal(totp.verify(s, totp.codeAt(s, st - 1), { now }), st - 1);
  assert.equal(totp.verify(s, totp.codeAt(s, st - 2), { now }), null, "más de 30 s de desfase: no");
  assert.equal(totp.verify(s, totp.codeAt(s, st), { now, lastStep: st }), null, "el mismo paso no vale dos veces");
  assert.match(totp.uri({ issuer: "Carlos VPN", account: "a@b.com", secret: s }), /^otpauth:\/\/totp\/Carlos%20VPN:a%40b\.com\?secret=[A-Z2-7]+&issuer=Carlos%20VPN/);
});

test("panel: activar 2FA, entrar con código o de recuperación, sin reuso, y desactivar con contraseña + código", async (t) => {
  const s = await boot(t);
  let tok = (await s.call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json.token;
  assert.ok(tok, "sin 2FA entra directo");
  const st = await s.call("/api/auth/mfa/setup", { method: "POST", token: tok });
  assert.equal(st.status, 200); assert.match(st.json.qr, /^data:image\/png;base64,/); assert.match(st.json.uri, /^otpauth:\/\/totp\/Carlos%20VPN%20Panel:admin%40test\.com/);
  assert.equal((await s.call("/api/auth/mfa/enable", { method: "POST", token: tok, body: { code: "000000" } })).status, 400);
  const en = await s.call("/api/auth/mfa/enable", { method: "POST", token: tok, body: { code: codeFor(st.json.secret) } });
  assert.equal(en.status, 200); assert.equal(en.json.recovery_codes.length, 10); assert.match(en.json.recovery_codes[0], /^[a-z2-9]{4}-[a-z2-9]{4}$/);
  const raw = await s.db.collection("users").findOne({ email: "admin@test.com" });
  assert.ok(!JSON.stringify(raw).includes(st.json.secret), "el secreto se guarda cifrado");
  assert.ok(!JSON.stringify(raw).includes(en.json.recovery_codes[0]), "los códigos de recuperación, solo su hash");
  const meU = (await s.call("/api/me", { token: tok })).json.user;
  assert.equal(meU.mfa_enabled, true); assert.equal(meU.mfa, undefined, "el 2FA nunca sale en la API");
  assert.ok((await s.db.collection("outbox").find({ kind: "account", to: "admin@test.com" }).toArray()).some((o) => /activó/.test(o.text)), "aviso por correo");

  // Inicio de sesión: la contraseña ya no basta
  const login = async () => (await s.call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json;
  let l = await login();
  assert.equal(l.mfa_required, true); assert.equal(l.token, undefined);
  let r = await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: "123456" } });
  assert.equal(r.status, 401); assert.equal(r.json.left, 4);
  r = await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: codeFor(st.json.secret, 1) } });
  assert.equal(r.status, 200); assert.ok(r.json.token); tok = r.json.token;
  assert.equal((await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: codeFor(st.json.secret, 1) } })).status, 410, "el ticket es de un solo uso");
  l = await login();
  assert.equal((await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: codeFor(st.json.secret, 1) } })).status, 401, "el mismo código no vale dos veces");
  // Código de recuperación: entra una vez
  r = await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: en.json.recovery_codes[0].toUpperCase() } });
  assert.equal(r.status, 200);
  l = await login();
  assert.equal((await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: en.json.recovery_codes[0] } })).status, 401, "ya gastado");
  assert.equal((await s.call("/api/auth/mfa", { token: tok })).json.recovery_left, 9);
  // 5 intentos y el ticket muere
  for (let i = 0; i < 4; i++) await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: "111111" } });
  assert.equal((await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: codeFor(st.json.secret) } })).status, 410);

  // Desactivar: contraseña + código
  assert.equal((await s.call("/api/auth/mfa/disable", { method: "POST", token: tok, body: { password: "mala-clave-123", code: codeFor(st.json.secret) } })).status, 400, "400: la sesión sigue");
  assert.equal((await s.call("/api/auth/mfa/disable", { method: "POST", token: tok, body: { password: PW, code: en.json.recovery_codes[1] } })).status, 200);
  assert.ok((await login()).token, "sin 2FA otra vez");
});

test("panel: olvidé mi contraseña (enlace de un solo uso, 30 min) y cambiarla desde la cuenta; el 2FA se mantiene", async (t) => {
  const s = await boot(t);
  assert.deepEqual((await s.call("/api/auth/forgot", { method: "POST", body: { email: "nadie@test.com" } })).json, { ok: true }, "no revela si existe");
  assert.equal((await s.db.collection("outbox").find({ kind: "account" }).toArray()).length, 0);
  await s.call("/api/auth/forgot", { method: "POST", body: { email: "Admin@Test.com" } });
  const mail = (await s.db.collection("outbox").find({ kind: "account", to: "admin@test.com" }).toArray()).pop();
  const token = /\/reset\?token=([\w-]+)/.exec(mail.text)[1];
  assert.match(mail.text, /https:\/\/panelvpn\.carlosvm\.me\/reset\?token=/);
  assert.ok(!JSON.stringify(await s.db.collection("password_resets").find({}).toArray()).includes(token), "solo el hash");
  assert.equal((await s.call(`/api/auth/reset/${token}`)).json.email, "a***@test.com");
  assert.equal((await s.call("/api/auth/reset", { method: "POST", body: { token, password: "corta" } })).status, 400);
  // Con 2FA activo, recuperar la clave no lo quita
  const tok0 = (await s.call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json.token;
  const st = (await s.call("/api/auth/mfa/setup", { method: "POST", token: tok0 })).json;
  await s.call("/api/auth/mfa/enable", { method: "POST", token: tok0, body: { code: codeFor(st.secret) } });
  const NEW = "Otra-clave-larga-2026";
  assert.equal((await s.call("/api/auth/reset", { method: "POST", body: { token, password: NEW } })).status, 200);
  assert.equal((await s.call("/api/me", { token: tok0 })).status, 401, "se cerraron las sesiones");
  assert.equal((await s.call("/api/auth/reset", { method: "POST", body: { token, password: NEW } })).status, 404, "un solo uso");
  assert.equal((await s.call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW } })).status, 401);
  const l = (await s.call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: NEW, mode: "token" } })).json;
  assert.equal(l.mfa_required, true, "sigue pidiendo el código");
  const tok = (await s.call("/api/auth/login/mfa", { method: "POST", body: { ticket: l.ticket, code: codeFor(st.secret, 1) } })).json.token;
  // Cambiar contraseña desde la cuenta
  assert.equal((await s.call("/api/auth/password", { method: "POST", token: tok, body: { current: "no-es-esta-123", password: "Nueva-clave-larga-1" } })).status, 400);
  assert.equal((await s.call("/api/auth/password", { method: "POST", token: tok, body: { current: NEW, password: "Nueva-clave-larga-1" } })).status, 200);
  assert.equal((await s.call("/api/me", { token: tok })).status, 200, "la sesión actual sigue");
  // El admin puede quitarle el 2FA a otro usuario (perdió el teléfono); soporte no
  const asis = (await s.call("/api/auth/login", { method: "POST", body: { email: "asis@test.com", password: PW, mode: "token" } })).json.token;
  const adminId = (await s.db.collection("users").findOne({ email: "admin@test.com" })).id;
  assert.equal((await s.call(`/api/users/${adminId}/mfa-reset`, { method: "POST", token: asis })).status, 403);
  assert.equal((await s.call(`/api/users/${adminId}/mfa-reset`, { method: "POST", token: tok })).status, 200);
  assert.equal((await s.db.collection("users").findOne({ id: adminId })).mfa, null);
});

test("área de clientes: activar 2FA desde la cuenta y entrar con el código; una clave nueva no lo quita", async (t) => {
  const s = await boot(t);
  s.cfg.smtp = {}; // sin correo: el cliente sin Telegram entra solo con la contraseña (sin código de dispositivo)
  const b = s.browser();
  assert.deepEqual((await b.go("/api/portal/login", { method: "POST", body: { login: "ivan@test.ru", password: CPW } })).json, { ok: true });
  assert.deepEqual((await b.go("/api/portal/me")).json.mfa, { enabled: false, recovery_left: 0 });
  const st = (await b.go("/api/portal/mfa/setup", { method: "POST" })).json;
  assert.match(st.uri, /^otpauth:\/\/totp\/Carlos%20VPN:ivan%40test\.ru/);
  const en = await b.go("/api/portal/mfa/enable", { method: "POST", body: { code: codeFor(st.secret) } });
  assert.equal(en.status, 200); assert.equal(en.json.recovery_codes.length, 10);
  const view = (await s.call(`/api/clients/${s.client.id}`, { token: (await s.call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json.token })).json;
  assert.ok(!JSON.stringify(view).includes("secret"), "el admin no ve el secreto");

  const b2 = s.browser();
  const l = (await b2.go("/api/portal/login", { method: "POST", body: { login: "ivan@test.ru", password: CPW } })).json;
  assert.equal(l.mfa, true); assert.ok(l.ticket);
  assert.equal((await b2.go("/api/portal/me")).status, 401, "sin código no hay sesión");
  assert.equal((await b2.go("/api/portal/login/mfa", { method: "POST", body: { ticket: l.ticket, code: "000000" } })).status, 401);
  assert.equal((await b2.go("/api/portal/login/mfa", { method: "POST", body: { ticket: l.ticket, code: codeFor(st.secret, 1) } })).status, 200);
  assert.equal((await b2.go("/api/portal/me")).json.mfa.enabled, true);

  // El admin le pone una clave nueva: el 2FA sigue
  const c = await s.db.collection("clients").findOne({ id: s.client.id });
  await portal.adminSetPassword(s.db, c, "Clave-Temporal-2026");
  assert.equal((await s.db.collection("clients").findOne({ id: s.client.id })).portal.mfa.enabled, true);
  assert.equal((await b2.go("/api/portal/me")).status, 401, "la clave nueva cerró las sesiones");
  const b3 = s.browser();
  const l2 = (await b3.go("/api/portal/login", { method: "POST", body: { login: "ivan@test.ru", password: "Clave-Temporal-2026" } })).json;
  assert.equal(l2.mfa, true);
  assert.equal((await b3.go("/api/portal/login/mfa", { method: "POST", body: { ticket: l2.ticket, code: en.json.recovery_codes[9] } })).status, 200, "con un código de recuperación");

  assert.equal((await b3.go("/api/portal/mfa/disable", { method: "POST", body: { password: "x", code: "1" } })).status, 403, "primero cambia la clave temporal");
  assert.equal((await b3.go("/api/portal/password", { method: "POST", body: { current: "Clave-Temporal-2026", password: "Otra-Clave-Cliente-26" } })).status, 200);
  // Desactivar: contraseña + código (400 si falla: la sesión sigue)
  assert.equal((await b3.go("/api/portal/mfa/disable", { method: "POST", body: { password: "mala", code: en.json.recovery_codes[0] } })).status, 400);
  assert.equal((await b3.go("/api/portal/mfa/disable", { method: "POST", body: { password: "Otra-Clave-Cliente-26", code: en.json.recovery_codes[0] } })).status, 200);
  assert.equal((await b3.go("/api/portal/me")).json.mfa.enabled, false);
});
