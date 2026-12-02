// Avisos dentro de la app del cliente.
//  - Suscripción vencida, suspendida o con enlace reemplazado: en vez de un error (que deja al cliente
//    viendo los servidores viejos), se responde 200 con "servidores-mensaje" que no conectan a nada
//    y explican qué pasó y dónde renovar. Funciona en Happ, v2rayN/NG, FlClashX, Hiddify, etc.
//  - Funciones de proveedor de Happ (requieren Provider ID): bloque de información con botón,
//    configuración oculta, HWID obligatorio, recordatorios de vencimiento y URL de respaldo.
const YAML = require("yaml");
const { t } = require("../i18n");

const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const DAY = 864e5;
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// "https://t.me/carlosvpn_bot" -> "t.me/carlosvpn_bot"
const shortLink = (url) => String(url || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");

// kind: "expired" | "suspended" | "revoked"
function noticeTexts(kind, lang, cfg) {
  const renew = cfg.renewUrl || cfg.supportUrl || "";
  const title = t(lang, `sub.${kind}_title`);
  const info = t(lang, `sub.${kind}_info`);
  const icon = { expired: "⏰", suspended: "⛔", revoked: "🔗" }[kind] || "❌";
  const names = [`${icon} ${title}`];
  if (kind === "suspended" && cfg.supportUrl) names.push(`💬 ${t(lang, "sub.support_at", { where: shortLink(cfg.supportUrl) })}`);
  else if (renew) names.push(`💬 ${t(lang, "sub.renew_at", { where: shortLink(renew) })}`);
  return { title, info, names, link: kind === "suspended" ? cfg.supportUrl || renew : renew };
}

// Cuerpo con servidores-mensaje en el formato que pide el cliente. Apuntan a 0.0.0.0:1: no conectan.
function placeholderBody(format, names) {
  if (format === "xray-json") {
    const body = names.map((remarks) => ({
      remarks,
      outbounds: [
        { tag: "proxy", protocol: "vless", settings: { vnext: [{ address: "0.0.0.0", port: 1, users: [{ id: NULL_UUID, encryption: "none" }] }] } },
        { tag: "direct", protocol: "freedom" },
        { tag: "block", protocol: "blackhole" },
      ],
    }));
    return { body: JSON.stringify(body), contentType: "application/json; charset=utf-8" };
  }
  if (format === "singbox") {
    const outbounds = names.map((tag) => ({ type: "vless", tag, server: "0.0.0.0", server_port: 1, uuid: NULL_UUID }));
    outbounds.push({ type: "selector", tag: "proxy", outbounds: names.slice() }, { type: "direct", tag: "direct" });
    return { body: JSON.stringify({ outbounds, route: { final: "proxy" } }), contentType: "application/json; charset=utf-8" };
  }
  if (format === "clash") {
    const proxies = names.map((name) => ({ name, type: "vless", server: "0.0.0.0", port: 1, uuid: NULL_UUID, network: "tcp", udp: false }));
    const doc = { proxies, "proxy-groups": [{ name: "VPN", type: "select", proxies: names.slice() }], rules: ["MATCH,VPN"] };
    return { body: YAML.stringify(doc), contentType: "text/yaml; charset=utf-8" };
  }
  const links = names.map((n) => `vless://${NULL_UUID}@0.0.0.0:1?encryption=none&type=tcp#${encodeURIComponent(n)}`);
  return { body: b64(links.join("\n")), contentType: "text/plain; charset=utf-8" };
}

// Bloque de información de Happ (requiere Provider ID). color: red | blue | green.
function infoBlock(color, text, lang, link) {
  const h = { "sub-info-color": color, "sub-info-text": cut(text, 200) };
  if (link) { h["sub-info-button-text"] = cut(t(lang, "sub.renew_button"), 25); h["sub-info-button-link"] = link; }
  return h;
}

// Cabeceras de proveedor de Happ para una suscripción que sí sirve servidores.
function providerHeaders({ cfg, lang, token, expiresMs, now = Date.now() }) {
  const h = {
    "providerid": cfg.happProviderId,
    "hide-settings": "true",
    "subscription-always-hwid-enable": "true",
    "notification-subs-expire": "true",
  };
  if (cfg.fallbackSubBaseUrl) h["fallback-url"] = `${cfg.fallbackSubBaseUrl}/s/${token}`;
  if (expiresMs) {
    const renew = cfg.renewUrl || cfg.supportUrl || "";
    const left = expiresMs - now;
    if (left <= 0) {
      const graceLeft = Math.max(1, Math.ceil((expiresMs + (cfg.graceDays || 0) * DAY - now) / DAY));
      Object.assign(h, infoBlock("red", t(lang, "sub.grace_info", { days: graceLeft }), lang, renew));
    } else if (left <= 3 * DAY) {
      Object.assign(h, infoBlock("blue", t(lang, "sub.expiring_info", { days: Math.ceil(left / DAY) }), lang, renew));
    }
  }
  return h;
}

module.exports = { noticeTexts, placeholderBody, infoBlock, providerHeaders, shortLink, NULL_UUID };
