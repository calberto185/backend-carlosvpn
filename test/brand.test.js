// Panel → 🎨 Marca: nombre, eslogan, descripción, logo, ícono y metadatos de todo el proyecto.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const countries = require("../src/admin/countries");
const brand = require("../src/admin/brand");
const tgSettings = require("../src/admin/telegramSettings");
const waSettings = require("../src/admin/whatsappSettings");

const PW = "una-clave-larga-123", SVC = "s".repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);

async function boot(t, { seedShop = false } = {}) {
  const cfg = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", subTitle: "Carlos VPN | КарлосВПН", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", shopUrl: "https://vpnshop.carlosvm.me",
    defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), smtp: {}, adminTelegramIds: [], serviceKey: SVC };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  if (seedShop) {
    await db.collection("settings").insertOne({ id: "shop", brand: "SVION", meta: { title: { es: "Viejo título" }, description: {}, keywords: {}, index: true } });
    await db.collection("shop_assets").insertOne({ kind: "logo", ext: "png", mime: "image/png", size: PNG.length, v: "aaaaaaaaaaaa", data: PNG });
  }
  await brand.apply(db, cfg);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "soporte@test.com", password: PW, role: "support" });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, raw, token, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: raw || (body ? JSON.stringify(body) : undefined) });
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, json: ct.includes("json") ? await r.json() : null };
  };
  const login = async (email) => (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json.token;
  return { db, cfg, call, adm: await login("admin@test.com"), sup: await login("soporte@test.com") };
}

test("Marca: el nombre del panel manda en todo (bots, portal, tienda, suscripción) y vacío vuelve al .env", async (t) => {
  const s = await boot(t);
  const v = (await s.call("/api/brand-admin", { token: s.adm })).json;
  assert.equal(v.effective.name, "Carlos VPN"); assert.equal(v.env.name, "Carlos VPN"); assert.deepEqual(v.assets.logo.types, ["png", "jpg", "webp"]);
  assert.equal((await s.call("/api/brand-admin", { method: "PUT", token: s.sup, body: { name: "X" } })).status, 403, "soporte no cambia la marca");
  assert.equal((await s.call("/api/brand-admin", { method: "PUT", token: s.adm, body: { name: "a\nb" } })).status, 400);
  assert.equal((await s.call("/api/brand-admin", { method: "PUT", token: s.adm, body: { slogan: { xx: "hola" } } })).status, 400);

  const put = await s.call("/api/brand-admin", { method: "PUT", token: s.adm, body: {
    name: "Nova VPN", name_ru: "Нова ВПН", slogan: { es: "Internet sin fronteras", ru: "Интернет без границ" },
    description: { es: "VPN rápida para Perú y Rusia.\nSoporte 24/7." }, meta: { title: { es: "Nova VPN — planes" }, keywords: { es: "vpn" } } } });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(s.cfg.brandName, "Nova VPN"); assert.equal(s.cfg.brandNameRu, "Нова ВПН"); assert.equal(s.cfg.subTitle, "Nova VPN | Нова ВПН", "nombre de la suscripción en las apps");
  assert.deepEqual((await tgSettings.botView(s.db, s.cfg)).brand, { name: "Nova VPN", name_ru: "Нова ВПН" });
  assert.deepEqual((await waSettings.botView(s.db, s.cfg)).brand, { name: "Nova VPN", name_ru: "Нова ВПН" });

  const pub = (await s.call("/api/brand?lang=ru")).json;
  assert.equal(pub.name, "Нова ВПН"); assert.equal(pub.slogan, "Интернет без границ"); assert.equal(pub.logo_url, null);
  assert.equal((await s.call("/api/portal/info", { headers: { "accept-language": "es-PE" } })).json.brand, "Nova VPN");
  const pinfo = (await s.call("/api/portal/info")).json;
  assert.match(pinfo.theme.primary, /^#[0-9a-f]{6}$/, "el área de clientes recibe el tema de la tienda"); assert.ok(pinfo.theme.font_stack); assert.equal(pinfo.theme.font_url, null);
  await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { theme: { mode: "light", primary: "#ff0066", accent: "#00aa88", hero_from: "#111111", hero_to: "#222222", radius: "sm" } } });
  assert.equal((await s.call("/api/portal/info")).json.theme.primary, "#ff0066");
  const shop = (await s.call("/api/shop/config?lang=es")).json;
  assert.equal(shop.brand, "Nova VPN"); assert.equal(shop.strings["hero.title"], "Internet sin fronteras", "el eslogan en la portada");
  assert.equal(shop.meta.title, "Nova VPN — planes"); assert.equal(shop.meta.description, "VPN rápida para Perú y Rusia. Soporte 24/7.", "sin descripción SEO: la de la marca");

  // Logo e ícono: se sirven en cada dominio bajo su API
  const up = await s.call("/api/brand-admin/assets/favicon", { method: "POST", token: s.adm, raw: PNG });
  assert.equal(up.status, 200);
  const fav = (await s.call("/api/brand")).json.favicon_url;
  assert.match(fav, /^\/api\/brand\/assets\/favicon\?v=[0-9a-f]{12}$/);
  for (const p of [fav, fav.replace("/api/brand/", "/api/portal/brand/"), fav.replace("/api/brand/", "/api/shop/brand/")]) {
    const r = await s.call(p); assert.equal(r.status, 200, p); assert.equal(r.headers.get("content-type"), "image/png");
  }
  assert.match((await s.call("/api/portal/info")).json.favicon_url, /^\/api\/portal\/brand\/assets\/favicon/);
  assert.equal((await s.call("/api/brand-admin/assets/favicon", { method: "DELETE", token: s.adm })).status, 200);
  assert.equal((await s.call(fav)).status, 404);

  // Vacío = el del .env
  await s.call("/api/brand-admin", { method: "PUT", token: s.adm, body: { name: "", name_ru: "" } });
  assert.equal(s.cfg.brandName, "Carlos VPN"); assert.equal(s.cfg.brandNameRu, "КарлосВПН");
});

test("Marca: la primera vez trae el logo y los metadatos que ya estaban en Tienda (no el nombre)", async (t) => {
  const s = await boot(t, { seedShop: true });
  const v = (await s.call("/api/brand-admin", { token: s.adm })).json;
  assert.equal(v.settings.meta.title.es, "Viejo título"); assert.equal(v.settings.name, "", "el nombre viejo de la tienda no se hereda");
  assert.equal(v.assets.logo.url, "/api/brand/assets/logo?v=aaaaaaaaaaaa");
  assert.equal((await s.call(v.assets.logo.url)).status, 200);
  assert.equal(s.cfg.brandName, "Carlos VPN");
});
