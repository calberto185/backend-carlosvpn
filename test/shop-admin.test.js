// Panel → Tienda: tema, fuente, archivos, idiomas, textos, metadatos y planes; y cómo lo recibe la tienda pública.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const countries = require("../src/admin/countries");
const plans = require("../src/admin/plans");
const methods = require("../src/payments/methods");

const PW = "una-clave-larga-123";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]);
const INDEX = '<!doctype html>\n<html lang="ru">\n<head>\n  <meta charset="utf-8">\n  <title>VPN</title>\n  <meta name="description" content="x">\n</head>\n<body><app-root></app-root><script src="main-ABC.js"></script></body>\n</html>';

async function boot(t) {
  // index.html de la tienda (como el contenedor frontend)
  const idx = http.createServer((_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(INDEX); });
  await new Promise((r) => idx.listen(0, "127.0.0.1", r));
  const cfg = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me", shopUrl: "https://vpnshop.carlosvm.me",
    shopIndexUrl: `http://127.0.0.1:${idx.address().port}/index.html`, defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, encryptionKey: "ab".repeat(32), smtp: {}, adminTelegramIds: [] };
  const db = memDb(); await rolesSvc.seedRoles(db); await countries.seedCountries(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  await auth.createUser(db, { email: "soporte@test.com", password: PW, role: "support" });
  for (const [id, days, sort] of [["mensual", 30, 1], ["anual", 365, 2], ["trimestral", 90, 3]]) {
    await plans.createPlan(db, { id, names: { es: `Plan ${id}`, ru: `Тариф ${id}` }, descriptions: { es: `Desc ${id}` }, price: { amount: days / 10, currency: "PEN" }, duration_days: days, traffic: { mode: "unlimited" }, hwid_limit: 3, panel_ids: [], active: true, visible: true, sort });
  }
  await methods.createMethod(db, { id: "yape", type: "mobile_wallet", names: { es: "Yape" }, details: { account: "9" }, countries: ["PE"], active: true });
  const app = createApp({ repo: {}, providers: {}, cfg, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); idx.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, raw, token, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: raw || (body ? JSON.stringify(body) : undefined) });
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, json: ct.includes("json") ? await r.json() : null, text: ct.includes("json") ? null : await r.text() };
  };
  const login = async (email) => (await call("/api/auth/login", { method: "POST", body: { email, password: PW, mode: "token" } })).json.token;
  return { call, adm: await login("admin@test.com"), sup: await login("soporte@test.com") };
}

test("el admin ajusta la tienda y la tienda pública lo refleja (tema, idiomas, textos, planes, archivos, metadatos)", async (t) => {
  const s = await boot(t);
  const v = (await s.call("/api/shop-admin", { token: s.adm })).json;
  assert.equal(v.settings.theme.mode, "dark"); assert.equal(v.defaults.es["hero.title"], "VPN rápida, estable y privada"); assert.equal(v.plans.length, 3);
  assert.equal((await s.call("/api/shop-admin", { method: "PUT", token: s.sup, body: { brand: "X" } })).status, 403, "soporte no edita la tienda");
  assert.equal((await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { theme: { primary: "rojo" } } })).status, 400);
  assert.equal((await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { languages: { enabled: ["es"], default: "ru" } } })).status, 400);
  assert.equal((await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { texts: { es: { "no.existe": "x" } } } })).status, 400);
  assert.equal((await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { font: "custom" } })).status, 400, "sin archivo no hay fuente propia");

  const big = Object.fromEntries(Object.keys(v.defaults.es).map((k) => [k, `${k} ${"x".repeat(200)}`])); // ~11 KB por idioma
  const put = await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: {
    theme: { mode: "light", primary: "#FF0066", accent: "#00aa88", hero_from: "#111111", hero_to: "#222222", radius: "xl" }, font: "rounded",
    languages: { enabled: ["es", "ru"], default: "ru" },
    texts: { es: { ...big, "hero.title": "La VPN que sí funciona", "cart.title": "Tu carrito" }, ru: big },
    meta: { index: true },
    sections: { how: false },
    plans: { anual: { order: -1, badge: { es: "Ahorra 20%" } }, trimestral: { hidden: true } },
  } });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.settings.theme.primary, "#ff0066");
  assert.equal(put.json.settings.texts.es["cart.title"], undefined, "igual al de fábrica no se guarda");

  // Marca (nombre, logo, metadatos): panel → Marca, la tienda la usa.
  assert.equal((await s.call("/api/brand-admin", { method: "PUT", token: s.adm, body: { name: "SVION", meta: { title: { es: "SVION — VPN" }, description: { es: "VPN para Perú y Rusia" }, keywords: { es: "vpn, rusia" } } } })).status, 200);
  // Archivos: tipo real por contenido
  assert.equal((await s.call("/api/brand-admin/assets/logo", { method: "POST", token: s.adm, raw: Buffer.from("<svg onload=alert(1)>") })).status, 400, "nada de SVG");
  assert.equal((await s.call("/api/shop-admin/assets/font", { method: "POST", token: s.adm, raw: PNG })).status, 400);
  assert.equal((await s.call("/api/shop-admin/assets/logo", { method: "POST", token: s.adm, raw: PNG })).status, 404, "el logo ya no es de la tienda");
  const lg = await s.call("/api/brand-admin/assets/logo", { method: "POST", token: s.adm, raw: PNG });
  assert.equal(lg.status, 200); assert.match(lg.json.assets.logo.url, /^\/api\/brand\/assets\/logo\?v=[0-9a-f]{12}$/);
  const a = await s.call(lg.json.assets.logo.url.replace("/api/brand/", "/api/shop/brand/"));
  assert.equal(a.status, 200); assert.equal(a.headers.get("content-type"), "image/png"); assert.match(a.headers.get("cache-control"), /immutable/);

  // Lo que recibe la tienda
  const c = (await s.call("/api/shop/config?lang=es")).json;
  assert.equal(c.contact_email, "", "sin correo de contacto por defecto");
  assert.equal((await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { contact: { email: "no-es-correo" } } })).status, 400);
  await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { contact: { whatsapp: true, telegram: false, email: "Soporte@CarlosVM.me" } } });
  const cc = (await s.call("/api/shop/config?lang=es&x=1")).json;
  assert.equal(cc.contact_email, "soporte@carlosvm.me"); assert.equal(cc.bot_url, "", "Telegram desactivado en el botón de contacto");
  assert.equal(c.brand, "SVION"); assert.equal(c.lang, "es"); assert.deepEqual(c.languages, { enabled: ["es", "ru"], default: "ru" });
  assert.equal(c.strings["hero.title"], "La VPN que sí funciona"); assert.equal(c.theme.radius, "xl"); assert.match(c.font_stack, /ui-rounded/);
  assert.equal(c.sections.how, false); assert.equal(c.logo_url, lg.json.assets.logo.url.replace("/api/brand/", "/api/shop/brand/"));
  assert.equal((await s.call("/api/shop/config?lang=zh", { headers: { "accept-language": "zh-CN,en;q=0.8" } })).json.lang, "ru", "idioma no activo → el de por defecto");
  const cat = (await s.call("/api/shop/catalog?country=PE&lang=es")).json;
  assert.deepEqual(cat.plans.map((p) => [p.id, p.badge]), [["anual", "Ahorra 20%"], ["mensual", ""]], "oculto fuera, orden y etiqueta del panel");

  // Página con metadatos ya puestos (para Google y las vistas previas de Telegram/WhatsApp)
  const h = await s.call("/api/shop/html?p=/", { headers: { "x-forwarded-host": "vpnshop.carlosvm.me", "accept-language": "es-PE,es" } });
  assert.equal(h.status, 200);
  assert.equal((await s.call("/api/shop/html?p=/", { method: "HEAD", headers: { "x-forwarded-host": "vpnshop.carlosvm.me" } })).status, 200, "HEAD (monitores como UptimeRobot) también responde");
  assert.match(h.text, /<html lang="es" dir="ltr">/); assert.match(h.text, /<title>SVION — VPN<\/title>/); assert.match(h.text, /<meta name="description" content="VPN para Perú y Rusia">/);
  assert.match(h.text, /og:image" content="https:\/\/vpnshop\.carlosvm\.me\/api\/shop\/brand\/assets\/logo\?v=/); assert.match(h.text, /hreflang="ru"/); assert.match(h.text, /main-ABC\.js/);
  assert.equal((h.text.match(/<title>/g) || []).length, 1);
  const hp = await s.call("/api/shop/html?p=/plan/anual", { headers: { "x-forwarded-host": "vpnshop.carlosvm.me", "accept-language": "es" } });
  assert.match(hp.text, /<title>Plan anual · SVION<\/title>/); assert.match(hp.text, /content="Desc anual"/);
  // Escapado: nada del admin puede romper el HTML
  await s.call("/api/brand-admin", { method: "PUT", token: s.adm, body: { meta: { title: { es: '"><script>alert(1)</script>' } } } });
  await s.call("/api/shop-admin", { method: "PUT", token: s.adm, body: { meta: { index: false } } });
  const he = (await s.call("/api/shop/html?p=/", { headers: { "accept-language": "es" } })).text;
  assert.ok(!he.includes("<script>alert(1)")); assert.match(he, /noindex/);
});
