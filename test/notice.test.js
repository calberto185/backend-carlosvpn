const test = require("node:test");
const assert = require("node:assert/strict");
const YAML = require("yaml");
const { buildSubscription } = require("../src/aggregator/service");
const { placeholderBody, noticeTexts, providerHeaders } = require("../src/aggregator/notice");
const { decodeLinks } = require("../src/aggregator/merge");
const { load } = require("../src/config");

const D = 864e5;
const CFG = { brandName: "Carlos VPN", brandNameRu: "КарлосВПН", supportUrl: "https://t.me/soporte", renewUrl: "https://t.me/carlosvpn_bot", subUpdateIntervalHours: 1, graceDays: 3, defaultLocale: "es", upstreamTimeoutMs: 500 };
const providers = { get: () => ({ fetchSubscription: async () => ({ status: 200, body: "vless://x@1.2.3.4:443#DE07", headers: {} }) }) };
const run = ({ sub, ua = "Happ/3.1.0", cfg = CFG, query = {} }) => buildSubscription({ token: "TOKEN123", userAgent: ua, headers: {}, query, providers, cfg, locale: undefined,
  repo: { getByToken: async () => ({ sub: { status: "active", accounts: [{ panel_id: "p", status: "active", short_uuid: "x" }], ...sub }, panels: { p: { provider: "remnawave" } } }) } });
const exp = (days) => new Date(Date.now() + days * D).toISOString();

test("servidores-mensaje en los cuatro formatos, sin destino real", () => {
  const names = ["⏰ Suscripción vencida", "💬 Renovar: t.me/bot"];
  const l = decodeLinks(placeholderBody("base64", names).body);
  assert.equal(l.length, 2); assert.equal(decodeURIComponent(l[1].split("#")[1]), names[1]);
  const x = JSON.parse(placeholderBody("xray-json", names).body);
  assert.deepEqual(x.map((c) => c.remarks), names); assert.equal(x[0].outbounds[0].settings.vnext[0].address, "0.0.0.0");
  const sb = JSON.parse(placeholderBody("singbox", names).body);
  assert.deepEqual(sb.outbounds.filter((o) => o.type === "vless").map((o) => o.tag), names);
  const c = YAML.parse(placeholderBody("clash", names).body);
  assert.deepEqual(c.proxies.map((p) => p.name), names); assert.equal(c["proxy-groups"][0].proxies.length, 2);
});

test("textos: vencida → renovar; suspendida → soporte; enlace reemplazado → bot", () => {
  assert.match(noticeTexts("expired", "ru", CFG).names.join(" "), /Подписка истекла.*Продлить: t\.me\/carlosvpn_bot/);
  const s = noticeTexts("suspended", "es", CFG); assert.match(s.names[1], /Soporte: t\.me\/soporte/); assert.equal(s.link, CFG.supportUrl);
  assert.match(noticeTexts("revoked", "en", CFG).info, /bot/);
});

test("Mihomo vencido recibe YAML válido; enlace revocado se distingue", async () => {
  const r = await run({ sub: { expires_at: exp(-10) }, ua: "FlClashX/0.8" });
  assert.equal(r.headers["x-sub-format"], "clash"); assert.ok(YAML.parse(r.body).proxies.length >= 1);
  const v = await run({ sub: { status: "revoked" } });
  assert.equal(v.headers["x-sub-status"], "revoked"); assert.equal(v.headers["sub-expire"], undefined);
});

test("sin Provider ID no se envían cabeceras de proveedor", async () => {
  const r = await run({ sub: { expires_at: exp(1) } });
  for (const h of ["providerid", "hide-settings", "sub-info-text", "subscription-always-hwid-enable", "fallback-url"]) assert.equal(r.headers[h], undefined, h);
  const v = await run({ sub: { expires_at: exp(-10) } });
  assert.equal(v.headers["sub-info-text"], undefined);
});

test("con Provider ID: bloque azul a 3 días, rojo en gracia y vencida; config oculta, HWID y respaldo", async () => {
  const cfg = { ...CFG, happProvider: true, happProviderId: "PROV1234", fallbackSubBaseUrl: "https://vpn2.example.com" };
  const near = await run({ sub: { expires_at: exp(2.5) }, cfg });
  assert.equal(near.headers["sub-info-color"], "blue"); assert.match(near.headers["sub-info-text"], /3 día/);
  assert.equal(near.headers["sub-info-button-text"], "Renovar VPN"); assert.equal(near.headers["sub-info-button-link"], CFG.renewUrl);
  assert.equal(near.headers["hide-settings"], "true"); assert.equal(near.headers["subscription-always-hwid-enable"], "true");
  assert.equal(near.headers["fallback-url"], "https://vpn2.example.com/s/TOKEN123");
  assert.equal(near.headers["providerid"], "PROV1234");
  const far = await run({ sub: { expires_at: exp(20) }, cfg }); assert.equal(far.headers["sub-info-text"], undefined);
  const grace = await run({ sub: { expires_at: exp(-1) }, cfg });
  assert.equal(grace.headers["sub-info-color"], "red"); assert.match(grace.headers["sub-info-text"], /2 día\(s\) de gracia/);
  const dead = await run({ sub: { expires_at: exp(-10), language: "ru" }, cfg });
  assert.equal(dead.headers["sub-info-color"], "red"); assert.equal(dead.headers["sub-info-button-text"], "Продлить VPN");
  assert.match(dead.headers["sub-info-text"], /Срок вашей подписки истёк/);
  assert.equal(dead.headers["providerid"], "PROV1234");
  const other = await run({ sub: { expires_at: exp(2) }, cfg, ua: "v2rayN/7.0" });
  assert.equal(other.headers["hide-settings"], undefined, "solo para Happ");
});

test("textos de Happ respetan los límites (200 y 25 caracteres)", () => {
  const h = providerHeaders({ cfg: { ...CFG, renewUrl: "https://t.me/b" }, lang: "bn", token: "t", expiresMs: Date.now() + D });
  assert.ok(h["sub-info-text"].length <= 200); assert.ok(h["sub-info-button-text"].length <= 25);
});

test("nombre de la suscripción: SUB_TITLE o, si falta, BRAND_NAME | BRAND_NAME_RU", async () => {
  assert.equal(load({}).subTitle, "Carlos VPN | КарлосВПН");
  assert.equal(load({ BRAND_NAME: "Zeta", BRAND_NAME_RU: "Зета" }).subTitle, "Zeta | Зета");
  assert.equal(load({ SUB_TITLE: "  Mi VPN  " }).subTitle, "Mi VPN");
  const r = await run({ sub: { expires_at: exp(20) }, cfg: { ...CFG, subTitle: "Mi VPN 🚀" } });
  assert.equal(Buffer.from(r.headers["profile-title"].replace("base64:", ""), "base64").toString(), "Mi VPN 🚀");
  const v = await run({ sub: { status: "suspended" }, cfg: { ...CFG, subTitle: "Mi VPN 🚀" } });
  assert.equal(Buffer.from(v.headers["profile-title"].replace("base64:", ""), "base64").toString(), "Mi VPN 🚀");
});

test("config: placeholders por defecto, proveedor apagado, respaldo solo con URL válida", () => {
  const c = load({});
  assert.equal(c.expiredResponse, "placeholders"); assert.equal(c.happProvider, false); assert.equal(c.fallbackSubBaseUrl, "");
  const d = load({ EXPIRED_RESPONSE: "403", HAPP_PROVIDER_ID: " Ab12_cd ", FALLBACK_SUB_BASE_URL: "https://vpn2.x.com/" });
  assert.equal(d.expiredResponse, "403"); assert.equal(d.happProvider, true); assert.equal(d.happProviderId, "Ab12_cd"); assert.equal(d.fallbackSubBaseUrl, "https://vpn2.x.com");
  assert.equal(load({ HAPP_PROVIDER_ID: "x y; rm" }).happProvider, false, "un ID con caracteres raros se ignora");
  assert.equal(load({ FALLBACK_SUB_DOMAIN: "vpn.otro.com" }).fallbackSubBaseUrl, "https://vpn.otro.com");
  const two = load({ FALLBACK_SUB_DOMAIN: " extra.vimacositas.shop  extra.laesquinita.shop " });
  assert.equal(two.fallbackSubBaseUrl, "https://extra.vimacositas.shop", "el primero es el respaldo de Happ");
  assert.deepEqual(two.fallbackSubDomains, ["extra.vimacositas.shop", "extra.laesquinita.shop"]);
  assert.equal(load({ FALLBACK_SUB_DOMAIN: "no valido/x" }).fallbackSubBaseUrl, "");
});
