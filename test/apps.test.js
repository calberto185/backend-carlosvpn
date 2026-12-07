// Panel → 📲 Apps: agregar, editar, deshabilitar, ocultar y eliminar; la lista pública de mivpn…/apps.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const apps = require("../src/admin/apps");

const PW = "una-clave-larga-123";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)]);

async function boot(t) {
  const cfg = { brandName: "Carlos VPN", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), smtp: {}, adminTelegramIds: [] };
  const db = memDb(); await rolesSvc.seedRoles(db);
  await apps.seed(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "sop@test.com", password: PW, role: "support" });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, raw, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined) });
    return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
  };
  const login = async (e) => (await call("/api/auth/login", { method: "POST", body: { email: e, password: PW, mode: "token" } })).json.token;
  return { db, call, adm: await login("admin@test.com"), sup: await login("sop@test.com") };
}

test("apps: las de fábrica, lista pública (activas y no ocultas), agregar/editar/ocultar/deshabilitar/eliminar", async (t) => {
  const s = await boot(t);
  assert.equal(await apps.seed(s.db), 0, "la semilla corre una sola vez");
  let pub = (await s.call("/api/portal/apps?lang=es")).json;
  assert.equal(pub.sub_base, "https://vpn.carlosvm.me/s/");
  assert.deepEqual(pub.apps.map((a) => a.id).slice(0, 2), ["happ", "flclashx"]);
  assert.ok(!pub.apps.some((a) => a.id === "hiddify"), "deshabilitada: no sale");
  const happ = pub.apps[0];
  assert.ok(happ.guide.length >= 3 && /Happ/.test(happ.guide[0]), "con su tutorial (un paso por línea)");
  assert.equal((await s.call("/api/portal/apps?lang=zh")).json.apps[0].guide[0], (await s.call("/api/portal/apps?lang=en")).json.apps[0].guide[0], "sin traducción: el inglés");
  assert.equal(await apps.seedGuides(s.db), 0, "los tutoriales de fábrica se cargan una vez");
  assert.equal(happ.deeplink, "happ://add/{url}"); assert.ok(happ.links.some((l) => l.platform === "ios" && l.recommended)); assert.match(happ.description, /sencilla/);

  // Permisos: soporte no gestiona apps
  assert.equal((await s.call("/api/apps-admin", { method: "POST", token: s.sup, body: { name: "X" } })).status, 403);
  // Validación
  assert.equal((await s.call("/api/apps-admin", { method: "POST", token: s.adm, body: { name: "Mala", links: [{ platform: "ios", url: "http://inseguro.com" }] } })).status, 400);
  assert.equal((await s.call("/api/apps-admin", { method: "POST", token: s.adm, body: { name: "Mala", links: [], deeplink: "javascript://alert(1){url}" } })).status, 400);
  assert.equal((await s.call("/api/apps-admin", { method: "POST", token: s.adm, body: { name: "Mala", links: [{ platform: "ps5", url: "https://x.com" }] } })).status, 400);
  assert.equal((await s.call("/api/apps-admin", { method: "POST", token: s.adm, body: { name: "Mala", links: [], video_url: "javascript:alert(1)" } })).status, 400);
  // Agregar una nueva
  const nueva = await s.call("/api/apps-admin", { method: "POST", token: s.adm, body: { name: "Mi App Ñandú", emoji: "🚀", description: { es: "La nuestra", ru: "Наша" },
    links: [{ platform: "android", url: "https://example.com/app.apk", label: "APK", recommended: true }, { platform: "appletv", url: "https://apps.apple.com/app/id1" }], deeplink: "miapp://import?u={url_enc}", sort: 0,
    guide: { es: "Instálala\r\n\n  Pega el enlace  \nConecta" }, video_url: "https://youtu.be/abc" } });
  assert.equal(nueva.status, 201, JSON.stringify(nueva.json)); assert.equal(nueva.json.id, "mi-app-nandu");
  assert.equal((await s.call("/api/apps-admin", { method: "POST", token: s.adm, body: { name: "Mi App Ñandú", links: [] } })).status, 400, "nombre repetido");
  pub = (await s.call("/api/portal/apps?lang=ru")).json;
  assert.equal(pub.apps[0].id, "mi-app-nandu", "orden 0: primera"); assert.equal(pub.apps[0].description, "Наша");
  assert.deepEqual(pub.apps[0].guide, ["Instálala", "Pega el enlace", "Conecta"], "pasos limpios; sin ruso usa el español"); assert.equal(pub.apps[0].video_url, "https://youtu.be/abc");
  // Ícono
  assert.equal((await s.call("/api/apps-admin/mi-app-nandu/icon", { method: "POST", token: s.adm, raw: Buffer.from("<svg/>") })).status, 400);
  const ic = await s.call("/api/apps-admin/mi-app-nandu/icon", { method: "POST", token: s.adm, raw: PNG });
  assert.equal(ic.status, 200);
  const iconUrl = (await s.call("/api/portal/apps")).json.apps.find((a) => a.id === "mi-app-nandu").icon_url;
  assert.match(iconUrl, /^\/api\/portal\/apps\/mi-app-nandu\/icon\?v=/);
  assert.equal((await s.call(iconUrl)).headers.get("content-type"), "image/png");
  // Ocultar: fuera de la lista, pero con su enlace directo sí
  await s.call("/api/apps-admin/mi-app-nandu", { method: "PUT", token: s.adm, body: { hidden: true } });
  assert.ok(!(await s.call("/api/portal/apps")).json.apps.some((a) => a.id === "mi-app-nandu"));
  assert.deepEqual((await s.call("/api/portal/apps?app=mi-app-nandu")).json.apps.map((a) => a.id), ["mi-app-nandu"]);
  // Deshabilitar: ni con enlace directo
  await s.call("/api/apps-admin/mi-app-nandu", { method: "PUT", token: s.adm, body: { enabled: false } });
  assert.deepEqual((await s.call("/api/portal/apps?app=mi-app-nandu")).json.apps, []);
  assert.equal((await s.call("/api/apps-admin", { token: s.adm })).json.apps.find((a) => a.id === "mi-app-nandu").enabled, false, "sigue guardada");
  // Eliminar
  assert.equal((await s.call("/api/apps-admin/mi-app-nandu", { method: "DELETE", token: s.adm })).status, 200);
  assert.equal((await s.call("/api/apps-admin/mi-app-nandu", { method: "DELETE", token: s.adm })).status, 404);
  assert.equal((await s.call(iconUrl)).status, 404, "su ícono también");
  assert.equal(await apps.seed(s.db), 0, "las borradas no vuelven");
});
