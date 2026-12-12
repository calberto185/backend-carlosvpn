// Mensajes con acabado profesional: texto con formato saneado, plantilla de marca en el correo, Telegram/WhatsApp con
// formato, imagen, botones y firma; plantillas editables desde el panel (historial, restaurar) y vista previa / prueba.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { memDb } = require("./helpers/memdb");
const auth = require("../src/auth/service");
const rolesSvc = require("../src/auth/roles");
const rich = require("../src/messaging/rich");
const brandkit = require("../src/messaging/brandkit");
const emailTpl = require("../src/messaging/email");
const tpl = require("../src/messaging/templates");
const { render } = require("../src/notify/templates");
const { compose, dispatchEmail } = require("../src/notify/email");

const SVC = "s".repeat(40), PW = "una-clave-larga-123";
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "https://t.me/soporte", botUrl: "https://t.me/carlosvpn_bot", publicBaseUrl: "https://vpn.carlosvm.me", portalUrl: "https://mivpn.carlosvm.me",
  defaultLocale: "es", sessionTtlHours: 12, rateLimitPerMin: 1000, upstreamTimeoutMs: 500, subUpdateIntervalHours: 1, encryptionKey: "ab".repeat(32), serviceKey: SVC,
  adminEmails: ["jefe@test.com"], adminTelegramIds: ["900001"], smtp: { host: "smtp.test", from: "no-reply@test" } };

test("saneado: fuera scripts, estilos y enlaces raros; quedan formato, botones e imágenes del panel", () => {
  const h = rich.toRich('<h1 onclick="x">Hola</h1><p style="text-align:center">a <script>alert(1)</script><a href="javascript:alert(1)">mal</a> <a href="https://ok.com" onclick="x">bien</a></p><img src="http://inseguro/x.png"><img src="/api/msg-assets/abcdef12"><a class="btn" href="{url}">Pagar</a><iframe>no</iframe>');
  assert.equal(h, '<!--rich--><h2>Hola</h2><p style="text-align:center">a mal <a href="https://ok.com">bien</a></p><img src="/api/msg-assets/abcdef12" alt=""><a href="{url}" class="btn">Pagar</a>');
  // Variables: en un texto con formato se escapan.
  assert.match(rich.fill(h, { url: 'https://x.com/?a=1&b="2"' }), /href="https:\/\/x\.com\/\?a=1&amp;b=&quot;2&quot;"/);
  assert.equal(rich.fill("Hola {n}", { n: "<b>" }), "Hola <b>", "texto plano: igual que antes");
});

test("Telegram, WhatsApp y texto plano salen de la misma fuente", () => {
  const s = rich.fill(rich.toRich('<h2>Tu VPN</h2><p>Vence el <b>{date}</b>. <a href="https://w.com">Web</a></p><ul><li>uno</li></ul><img src="/api/msg-assets/abcdef12"><p><a class="btn" href="https://pay.com">Renovar</a></p>'), { date: "1 ene" });
  const tg = rich.toTelegram(s);
  assert.equal(tg.html, '<b>Tu VPN</b>\n\nVence el <b>1 ene</b>. <a href="https://w.com">Web</a>\n• uno');
  assert.deepEqual(tg.buttons, [{ text: "Renovar", url: "https://pay.com" }]); assert.deepEqual(tg.images, ["/api/msg-assets/abcdef12"]);
  assert.equal(rich.toWhatsApp(s).text, "*Tu VPN*\n\nVence el *1 ene*. Web: https://w.com\n• uno");
  assert.equal(rich.toPlain(s), "Tu VPN\n\nVence el 1 ene. Web: https://w.com\n• uno\n\n👉 Renovar: https://pay.com");
});

test("correo: plantilla de marca con logo incrustado, firma, enlaces, versión de texto y baja en promociones", async () => {
  const db = memDb();
  await require("../src/admin/brand").putAsset(db, "logo", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]));
  await brandkit.save(db, { sign_off: { es: "Equipo {brand} 💜" }, color: "#112233" });
  const ctx = await brandkit.context(db, CFG, "es");
  const m = await compose(CFG, ctx, { kind: "promo", to: "ana@test.com", lang: "es", subject: "Oferta", text: "Hola Ana\n\nMira https://mivpn.carlosvm.me", meta: { unsub: "https://mivpn.carlosvm.me/api/portal/unsubscribe?c=1&t=x" } });
  assert.equal(m.subject, "Oferta"); assert.equal(m.text, "Hola Ana\n\nMira https://mivpn.carlosvm.me");
  assert.match(m.html, /cid:brandlogo/); assert.equal(m.attachments[0].cid, "brandlogo");
  assert.match(m.html, /background:#112233/); assert.match(m.html, /Equipo Carlos VPN 💜/);
  assert.match(m.html, /href="https:\/\/t\.me\/soporte"[^>]*>Soporte/); assert.match(m.html, /Darse de baja/);
  assert.match(m.html, /<a style="[^"]*" href="https:\/\/mivpn\.carlosvm\.me">/, "enlace del texto");
  // Aviso al admin: sin firma. Un documento HTML completo (versiones anteriores) se envía igual.
  assert.doesNotMatch((await compose(CFG, ctx, { kind: "admin", to: "x@y.com", subject: "s", text: "t" })).html, /Equipo Carlos VPN/);
  assert.equal((await compose(CFG, ctx, { kind: "x", to: "x@y.com", subject: "s", text: "t", html: "<!doctype html><p>viejo</p>" })).html, "<!doctype html><p>viejo</p>");
  // Botón con formato: tabla «a prueba de Outlook».
  const b = emailTpl.render(ctx, rich.toRich('<p><a class="btn" href="https://pay.com">Pagar</a></p>'));
  assert.match(b.html, /<td style="border-radius:8px;background:#[0-9a-f]{6}">\s*<a style="display:inline-block[^"]*" href="https:\/\/pay\.com">Pagar<\/a>/);
});

test("plantilla editada: se usa en los avisos (escapando variables), con historial y restaurar el original", async () => {
  const db = memDb();
  const before = render("es", "pre", { brand: "Carlos VPN", label: "A<b>", date: "1 ene", n: 3 }, "https://pay");
  assert.match(before.text, /^Carlos VPN: tu suscripción «A<b>» vence el 1 ene/);
  await tpl.save(db, "expiry.pre", "es", { body: "<h2>¡Hola!</h2><p>«{label}» vence el <b>{date}</b>.</p><p>{renew}</p>", subject: "Se acaba tu VPN" }, { by: "admin" });
  const after = render("es", "pre", { brand: "Carlos VPN", label: "A<b>", date: "1 ene", n: 3 }, "https://pay");
  assert.ok(rich.isRich(after.text));
  assert.match(after.text, /«A&lt;b&gt;» vence el <b>1 ene<\/b>/); assert.equal(after.subject, "Carlos VPN: Se acaba tu VPN");
  assert.equal(render("en", "pre", { brand: "B", label: "L", date: "d", n: 1 }, null).text.startsWith("B: your"), true, "los otros idiomas siguen igual");
  await tpl.save(db, "expiry.pre", "es", { body: "<p>Versión 2</p>", subject: "" });
  const one = await tpl.getOne(db, "expiry.pre", "es");
  assert.equal(one.edited, true); assert.equal(one.history.length, 1); assert.match(one.body, /Versión 2/);
  assert.match((await tpl.restore(db, "expiry.pre", "es", { version: 0 })).body, /¡Hola!/, "volver a una versión anterior");
  const orig = await tpl.restore(db, "expiry.pre", "es");
  assert.equal(orig.edited, false); assert.doesNotMatch(render("es", "pre", { brand: "C", label: "L", date: "d", n: 1 }, null).text, /rich/);
  await assert.rejects(tpl.save(db, "expiry.pre", "es", { body: "<p> </p>" }), /vacío/);
  assert.ok((await tpl.list(db)).some((x) => x.id === "sub.extend"), "catálogo con los avisos de cambios de suscripción");
});

async function boot(t) {
  const db = memDb(); await rolesSvc.seedRoles(db);
  await auth.createUser(db, { email: "admin@test.com", password: PW, role: "admin" });
  const app = createApp({ repo: {}, providers: {}, cfg: { ...CFG }, db });
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, token, raw, bot } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(raw ? { "content-type": "application/octet-stream" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(bot ? { "x-service-key": SVC } : {}) },
      body: raw || (body ? JSON.stringify(body) : undefined) });
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, json: ct.includes("json") ? await r.json() : null, buf: ct.includes("json") ? null : Buffer.from(await r.arrayBuffer()), ct };
  };
  const adm = (await call("/api/auth/login", { method: "POST", body: { email: "admin@test.com", password: PW, mode: "token" } })).json.token;
  return { db, call, adm };
}

test("panel: imágenes, diseño, plantillas, vista previa y prueba; el bot recibe el aviso ya formateado", async (t) => {
  const s = await boot(t);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30, 1)]);
  assert.equal((await s.call("/api/msg-design/assets", { method: "POST", raw: png })).status, 401);
  const up = (await s.call("/api/msg-design/assets", { method: "POST", raw: png, token: s.adm })).json;
  assert.match(up.url, /^\/api\/msg-assets\/[\w-]{16}$/);
  const img = await s.call(up.url);
  assert.equal(img.status, 200); assert.equal(img.ct, "image/png"); assert.equal(img.buf.length, png.length);
  assert.equal((await s.call("/api/msg-design/assets", { method: "POST", raw: Buffer.from("hola"), token: s.adm })).status, 400);

  assert.equal((await s.call("/api/msg-design/brand", { method: "PUT", token: s.adm, body: { color: "rojo" } })).status, 400);
  assert.equal((await s.call("/api/msg-design/brand", { method: "PUT", token: s.adm, body: { links: [{ label: "Web", url: "javascript:x" }] } })).status, 400);
  assert.equal((await s.call("/api/msg-design/brand", { method: "PUT", token: s.adm, body: { sign_off: { es: "Equipo {brand}" }, links: [{ label: "Web", url: "https://carlosvm.me" }] } })).json.settings.links.length, 1);

  const body = `<h2>Hola</h2><p>Vence el {date}</p><img src="${up.url}"><p><a class="btn" href="{url}">Renovar</a></p>`;
  const pv = (await s.call("/api/msg-design/preview", { method: "POST", token: s.adm, body: { body: rich.RICH + body, subject: "Vence {date}", lang: "es" } })).json;
  assert.equal(pv.email.subject, "Vence 15 ene 2027"); assert.match(pv.email.html, /Vence el 15 ene 2027/); assert.match(pv.email.html, /Equipo Carlos VPN/);
  assert.equal(pv.telegram.photo, up.url, "en el panel, por su propio dominio"); assert.deepEqual(pv.telegram.buttons, [{ text: "Renovar", url: "https://mivpn.carlosvm.me" }]);
  assert.match(pv.telegram.text, /^<b>Hola<\/b>\n\nVence el 15 ene 2027\n\n— <i>Equipo Carlos VPN<\/i>$/);
  assert.match(pv.whatsapp.text, /^\*Hola\*\n\nVence el 15 ene 2027\n\n_— Equipo Carlos VPN_$/);

  const list = (await s.call("/api/msg-design/templates", { token: s.adm })).json.templates;
  assert.ok(list.find((x) => x.id === "expiry.pre"));
  const one = (await s.call("/api/msg-design/templates/expiry.pre/ru", { token: s.adm })).json;
  assert.equal(one.edited, false); assert.match(one.body, /^<p>\{brand\}:/);
  assert.equal((await s.call("/api/msg-design/templates/expiry.pre/ru", { method: "PUT", token: s.adm, body: { body: "<p>Привет {label}</p>", subject: "Скоро" } })).json.edited, true);
  assert.equal((await s.call("/api/msg-design/templates/nope/es", { token: s.adm })).status, 404);
  assert.equal((await s.call("/api/msg-design/templates/expiry.pre/ru/restore", { method: "POST", token: s.adm, body: {} })).json.edited, false);

  const tst = (await s.call("/api/msg-design/test", { method: "POST", token: s.adm, body: { body: rich.RICH + body, subject: "Hola", lang: "es" } })).json;
  assert.deepEqual(tst.sent.map((x) => x.channel).sort(), ["email", "telegram"]);
  // El bot de Telegram recibe el aviso de prueba con formato, imagen, botón y firma.
  const items = (await s.call("/api/bot/outbox/claim", { method: "POST", bot: true, body: { channel: "telegram" } })).json.items;
  assert.equal(items.length, 1); assert.equal(items[0].fmt.mode, "html"); assert.match(items[0].fmt.text, /^🧪 PRUEBA\n\n<b>Hola<\/b>/); assert.ok(items[0].fmt.photo);
  // Correo de la prueba: plantilla de marca.
  const sent = []; await dispatchEmail(s.db, CFG, { transport: { sendMail: async (m) => sent.push(m) } });
  assert.equal(sent.length, 1); assert.equal(sent[0].subject, "[PRUEBA] Hola"); assert.match(sent[0].html, /Equipo Carlos VPN/); assert.match(sent[0].text, /^🧪 PRUEBA/);
});

test("avisos de texto plano: sin «Marca: » al inicio y el enlace final como botón (el de la suscripción queda escrito)", () => {
  assert.equal(rich.enhancePlain("Carlos VPN: tu VPN vence el 1 ene. Renueva aquí: https://mivpn.x/comprar?a=1&b=2", "Carlos VPN"),
    '<!--rich--><p>Tu VPN vence el 1 ene.</p><p><a class="btn" href="https://mivpn.x/comprar?a=1&amp;b=2">Renueva aquí</a></p>');
  assert.equal(rich.enhancePlain("Carlos VPN: ¡pago confirmado!\nTu enlace (cópialo en tu app): https://vpn.x/s/abc", "Carlos VPN"),
    "<!--rich--><p>¡Pago confirmado!<br>Tu enlace (cópialo en tu app): <a href=\"https://vpn.x/s/abc\">https://vpn.x/s/abc</a></p>");
  const edited = rich.toRich("<p>Mío</p>");
  assert.equal(rich.enhancePlain(edited, "Carlos VPN"), edited, "lo editado en el panel no se toca");
});

test("campañas: {name} y {link} (comprar en mivpn) se rellenan, también en texto con formato", () => {
  const { messageFor } = require("../src/campaigns");
  const camp = { default_lang: "es", messages: { es: { subject: "Hola {name}", text: rich.toRich('<p>Hola {name}</p><p><a class="btn" href="{link}">Ver la oferta</a></p>') } } };
  const m = messageFor(camp, { lang: "ru", name: "Ana <x> Pérez" }, { portalUrl: "https://mivpn.carlosvm.me/" });
  assert.equal(m.subject, "Hola Ana");
  assert.match(m.text, /Hola Ana<\/p>/); assert.match(m.text, /href="https:\/\/mivpn\.carlosvm\.me\/comprar" class="btn"/);
});
