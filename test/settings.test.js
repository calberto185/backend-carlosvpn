const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const settings = require("../src/admin/settings");
const { buildSubscription } = require("../src/aggregator/service");

const PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", subTitle: "Carlos VPN | КарлосВПН", supportUrl: "https://t.me/soporte_env", profileWebUrl: "", publicBaseUrl: "https://vpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 100, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32) };
const title = (h) => Buffer.from(h["profile-title"].replace("base64:", ""), "base64").toString();

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  for (const [email, role] of [["admin@test.com", "admin"], ["gerente@test.com", "manager"], ["soporte@test.com", "support"]]) await auth.createUser(db, { email, password: PW, role });
  const app = createApp({ repo: {}, providers: {}, cfg: CFG, db });
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = "GET", body, token } = {}) => fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const login = async (email) => (await (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json()).token;
  return { db, call, login };
}

test("ajustes: el admin ve los valores del .env y guarda nombre y enlaces; vacío vuelve al .env", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  let r = await (await s.call("/api/settings/general", { token: adm })).json();
  assert.deepEqual(r.settings.sub_title, ""); assert.equal(r.defaults.sub_title, "Carlos VPN | КарлосВПН"); assert.equal(r.defaults.support_url, "https://t.me/soporte_env");
  const p = await s.call("/api/settings/general", { method: "PATCH", token: adm, body: { sub_title: "  Zorro VPN 🦊  ", support_url: "https://t.me/zorro_help", profile_web_url: "https://t.me/zorro_bot" } });
  assert.equal(p.status, 200); r = await p.json();
  assert.equal(r.settings.sub_title, "Zorro VPN 🦊"); assert.equal(r.settings.profile_web_url, "https://t.me/zorro_bot"); assert.equal(r.settings.updatedBy, "admin@test.com");
  assert.ok(await s.db.collection("audit_log").findOne({ action: "settings_update", target: "general" }));
  r = await (await s.call("/api/settings/general", { method: "PATCH", token: adm, body: { sub_title: "" } })).json();
  assert.equal(r.settings.sub_title, ""); assert.equal(r.settings.support_url, "https://t.me/zorro_help", "solo cambia lo enviado");
  assert.equal(settings.effective(CFG, r.settings).subTitle, "Carlos VPN | КарлосВПН");
  r = await (await s.call("/api/settings/general", { method: "PATCH", token: adm, body: { announce: { es: "  Línea 1\r\nLínea 2  ", ru: "   ", en: "Hi" } } })).json();
  assert.deepEqual(r.settings.announce, { es: "Línea 1\nLínea 2", en: "Hi" }, "recorta y quita idiomas vacíos");
  assert.match(r.defaults.announce.ru, /КарлосВПН/); assert.equal(r.limits.announce, 200);
});

test("ajustes: validación y permisos (gerente solo ve, soporte no entra)", async (t) => {
  const s = await boot(t); const adm = await s.login("admin@test.com");
  const bad = async (body) => (await s.call("/api/settings/general", { method: "PATCH", token: adm, body })).status;
  assert.equal(await bad({ sub_title: "x".repeat(61) }), 400);
  assert.equal(await bad({ sub_title: "dos\nlíneas" }), 400);
  assert.equal(await bad({ support_url: "t.me/sin_https" }), 400);
  assert.equal(await bad({ profile_web_url: "javascript:alert(1)" }), 400);
  assert.equal(await bad({ otro: 1 }), 400);
  assert.equal(await bad({ sub_title: "ñ".repeat(60) }), 200, "60 caracteres sí");
  assert.equal(await bad({ announce: { es: "x".repeat(201) } }), 400);
  assert.equal(await bad({ announce: { xx: "hola" } }), 400);
  assert.equal(await bad({ announce: "texto suelto" }), 400);
  assert.equal(await bad({ announce: { es: "a\u0007b" } }), 400);
  const mgr = await s.login("gerente@test.com"), sup = await s.login("soporte@test.com");
  assert.equal((await s.call("/api/settings/general", { token: mgr })).status, 200);
  assert.equal((await s.call("/api/settings/general", { method: "PATCH", token: mgr, body: { sub_title: "X" } })).status, 403);
  assert.equal((await s.call("/api/settings/general", { token: sup })).status, 403);
  assert.equal((await s.call("/api/settings/general")).status, 401);
});

test("ajustes: los roles existentes reciben la pantalla nueva sin perder lo editado", async () => {
  const db = memDb(); await rolesSvc.seedRoles(db);
  const admin = await db.collection("roles").findOne({ name: "admin" });
  assert.equal(admin.routePermissions["settings/general"].update, true);
  const mgr = await db.collection("roles").findOne({ name: "manager" });
  assert.equal(mgr.routePermissions["settings/general"].view, true); assert.equal(mgr.routePermissions["settings/general"].update, false);
});

test("agregador: usa el nombre y los enlaces del panel; si fallan los ajustes, sirve con el .env", async () => {
  const providers = { get: () => ({ fetchSubscription: async () => ({ status: 200, body: "vless://x@1.2.3.4:443#DE07", headers: {} }) }) };
  const sub = { status: "active", expires_at: new Date(Date.now() + 20 * 864e5).toISOString(), accounts: [{ panel_id: "p", status: "active", short_uuid: "x" }] };
  const run = (getSettings, extra = {}) => buildSubscription({ token: "t", userAgent: "Happ/3.1", headers: {}, query: {}, providers, cfg: CFG, locale: "es",
    repo: { getSettings, getByToken: async () => ({ sub: { ...sub, ...extra }, panels: { p: { provider: "remnawave" } } }) } });
  let r = await run(async () => ({ sub_title: "Zorro VPN 🦊", support_url: "https://t.me/zorro_help", profile_web_url: "https://t.me/zorro_bot" }));
  assert.equal(title(r.headers), "Zorro VPN 🦊"); assert.equal(r.headers["support-url"], "https://t.me/zorro_help"); assert.equal(r.headers["profile-web-page-url"], "https://t.me/zorro_bot");
  r = await run(async () => ({ sub_title: "", support_url: "", profile_web_url: "" }));
  assert.equal(title(r.headers), "Carlos VPN | КарлосВПН"); assert.equal(r.headers["support-url"], "https://t.me/soporte_env"); assert.equal(r.headers["profile-web-page-url"], undefined);
  r = await run(async () => { throw new Error("mongo caído"); });
  assert.equal(r.status, 200); assert.equal(title(r.headers), "Carlos VPN | КарлосВПН");
  const ann = (h) => Buffer.from(h.announce.replace("base64:", ""), "base64").toString();
  r = await run(async () => ({ announce: { es: "¡Hola!\nServidores nuevos en Finlandia", ru: "Привет!" } }));
  assert.equal(ann(r.headers), "¡Hola!\nServidores nuevos en Finlandia");
  r = await run(async () => ({ announce: { ru: "Привет!" } }));
  assert.match(ann(r.headers), /Gracias por elegir/, "idioma sin texto propio: el de siempre");
  r = await run(async () => ({ sub_title: "Zorro VPN 🦊" }), { status: "suspended" });
  assert.equal(r.headers["x-sub-status"], "suspended"); assert.equal(title(r.headers), "Zorro VPN 🦊", "también en el aviso de suspendida");
});

test("tema de colores de Happ: se valida, se envía solo a Happ con Provider ID, y 'reset' restablece", async () => {
  const db = memDb();
  const THEME = { backgroundColors: ["#21003D67", "#5A4BB0FF"], backgroundGradientRotationAngle: 37.1, buttonColor: "#FFFFFFFF", buttonImageType: "light" };
  await assert.rejects(settings.updateGeneral(db, { happ_theme_mode: "custom" }), /Pega el tema/);
  await assert.rejects(settings.updateGeneral(db, { happ_theme: "{no es json" }), /JSON válido/);
  await assert.rejects(settings.updateGeneral(db, { happ_theme: { a: { anidado: 1 } } }), /no válido/);
  await assert.rejects(settings.updateGeneral(db, { happ_theme: { "<script>": "x" } }), /no válido/);
  await assert.rejects(settings.updateGeneral(db, { happ_theme_mode: "rosado" }), /Modo de tema/);
  let s = await settings.updateGeneral(db, { happ_theme_mode: "custom", happ_theme: JSON.stringify(THEME) });
  assert.deepEqual(s.happ_theme, THEME);
  const providers = { get: () => ({ fetchSubscription: async () => ({ status: 200, body: "vless://x@1.2.3.4:443#DE07", headers: {} }) }) };
  const sub = { status: "active", expires_at: new Date(Date.now() + 20 * 864e5).toISOString(), accounts: [{ panel_id: "p", status: "active", short_uuid: "x" }] };
  const run = (st, { ua = "Happ/3.1", cfg = { ...CFG, happProvider: true, happProviderId: "PROV1234" } } = {}) => buildSubscription({ token: "t", userAgent: ua, headers: {}, query: {}, providers, cfg, locale: "es",
    repo: { getSettings: async () => st, getByToken: async () => ({ sub, panels: { p: { provider: "remnawave" } } }) } });
  let r = await run(s); assert.deepEqual(JSON.parse(r.headers["color-profile"]), THEME);
  assert.equal((await run(s, { ua: "FlClashX/0.8" })).headers["color-profile"], undefined, "solo Happ");
  assert.equal((await run(s, { cfg: CFG })).headers["color-profile"], undefined, "sin Provider ID no se envía");
  s = await settings.updateGeneral(db, { happ_theme_mode: "reset" }); assert.equal((await run(s)).headers["color-profile"], "resetcolors");
  s = await settings.updateGeneral(db, { happ_theme_mode: "none" }); assert.equal((await run(s)).headers["color-profile"], undefined);
  // Lista de servidores
  assert.equal((await run(s)).headers["subscriptions-expand-now"], undefined, "por defecto decide el cliente");
  s = await settings.updateGeneral(db, { happ_list: "expanded" }); r = await run(s);
  assert.equal(r.headers["subscriptions-expand-now"], "true"); assert.equal(r.headers["subscriptions-collapse"], undefined);
  s = await settings.updateGeneral(db, { happ_list: "locked" }); r = await run(s);
  assert.equal(r.headers["subscriptions-expand-now"], "true"); assert.equal(r.headers["subscriptions-collapse"], "false");
  assert.equal((await run(s, { cfg: CFG })).headers["subscriptions-collapse"], undefined, "sin Provider ID no se envía");
  await assert.rejects(settings.updateGeneral(db, { happ_list: "a veces" }), /Modo de lista/);
});

test("ajustes: la caché del agregador se renueva al guardar", async () => {
  const db = memDb();
  assert.equal((await settings.getGeneral(db)).sub_title, "");
  await settings.updateGeneral(db, { sub_title: "Nuevo" });
  assert.equal((await settings.getGeneral(db)).sub_title, "Nuevo");
});
