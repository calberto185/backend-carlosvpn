const { detectFormat, FORMAT_UA, sniffBody } = require("./detect");
const { mergeBodies } = require("./merge");
const { resolveLocale, t } = require("../i18n");
const { happRoutingHeader, isHapp } = require("./happRouting");
const { noticeTexts, placeholderBody, infoBlock, providerHeaders } = require("./notice");
const settings = require("../admin/settings");

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

// Título que ve el cliente en su app («Carlos VPN · Margarita»), para distinguir suscripciones del mismo proveedor.
//  - la etiqueta de la suscripción si la pusiste (p. ej. «Casa», «Papá»); si no, el nombre del cliente (máx. 2 palabras);
//  - si el cliente tiene varias suscripciones, se agrega el plan; si son del mismo plan, 4 caracteres de su enlace.
// Modo «brand» (Ajustes): solo la marca, como antes.
function titleFor(cfg, lang, sub, owner) {
  const full = cfg.subTitle || `${cfg.brandName} | ${cfg.brandNameRu}`;
  if (cfg.subTitleMode === "brand" || !owner) return full; // como siempre: el título tal cual está en Ajustes
  const brand = settings.brandFor(full, lang) || cfg.brandName; // en ruso, la parte rusa («КарлосВПН»)
  const who = String(owner.label && owner.label !== owner.name ? owner.label : owner.name.split(/\s+/).slice(0, 2).join(" ")).trim().slice(0, 24);
  if (!who) return full; // sin cliente ni etiqueta: el título de siempre
  const parts = [brand, who];
  if (owner.many && owner.plan) parts.push(String(owner.plan[lang] || owner.plan.es || owner.plan.en || Object.values(owner.plan)[0] || "").slice(0, 20));
  if (owner.many && owner.same_plan) parts.push(`#${String(sub.sub_token || sub.id).slice(0, 4)}`);
  return parts.filter(Boolean).join(" · ").slice(0, 60);
}

// Interpreta "upload=1; download=2; total=3; expire=4" del panel.
function parseUserInfo(v) {
  const o = { upload: 0, download: 0, total: 0, expire: 0 };
  for (const part of String(v || "").split(";")) {
    const [k, val] = part.trim().split("=");
    if (k in o && val !== undefined && !Number.isNaN(Number(val))) o[k] = Number(val);
  }
  return o;
}

/**
 * Construye la respuesta de suscripción de un cliente.
 *  - repo:      { getByToken(token) -> { sub, panels } | null }
 *  - providers: registro con get(nombre)
 */
const { graceMs } = require("../lib/lifecycle");

async function buildSubscription({ token, userAgent, headers, query, repo, providers, cfg: envCfg, locale }) {
  // Lo editado en el panel (Ajustes) manda sobre el .env. Si no se puede leer, se sirve igual con el .env.
  const st = repo.getSettings ? await repo.getSettings().catch((e) => { console.error("[sub] ajustes:", e.message); return null; }) : null;
  const cfg = settings.effective(envCfg, st);
  const found = await repo.getByToken(token);
  if (!found) return { status: 404, json: { error: "not_found" } };
  const { sub, panels, owner } = found;
  const lang = resolveLocale({ userLang: sub.language, queryLang: locale, defaultLocale: cfg.defaultLocale });

  const expiresMs = sub.expires_at ? new Date(sub.expires_at).getTime() : 0;
  const pastGrace = Boolean(expiresMs && expiresMs + graceMs(cfg, sub) < Date.now());
  if (sub.status !== "active" || pastGrace) {
    if (cfg.expiredResponse === "403") return { status: 403, json: { error: "inactive", message: t(lang, "sub.inactive") } };
    const kind = sub.status === "revoked" ? "revoked" : (pastGrace || sub.suspended_reason === "expired") ? "expired" : "suspended";
    return inactiveResponse({ kind, sub, lang, cfg, userAgent, query, expiresMs, owner });
  }

  const wanted = detectFormat(userAgent, query);
  const forced = query && query.format ? wanted : null;
  const ua = forced ? FORMAT_UA[forced] : userAgent;

  const accounts = (sub.accounts || []).filter((a) => a.status === "active");
  const settled = await Promise.allSettled(accounts.map(async (a) => {
    const panel = panels[a.panel_id];
    if (!panel) throw new Error("panel no encontrado");
    const r = await providers.get(panel.provider).fetchSubscription(panel, a, { userAgent: ua, headers, timeoutMs: cfg.upstreamTimeoutMs });
    if (r.status !== 200 || !r.body) throw new Error(`panel respondió ${r.status}`);
    return r;
  }));

  const ok = settled.filter((s) => s.status === "fulfilled").map((s) => s.value);
  const failed = settled.length - ok.length;
  if (!ok.length) return { status: 502, json: { error: "upstream_unavailable", message: t(lang, "sub.upstream_unavailable") } };

  // El cuerpo manda: se fusiona según el formato real que devolvieron los paneles.
  const kinds = ok.map((r) => sniffBody(r.body));
  const fmt = kinds.find((k) => k !== "empty" && k !== "base64") || "base64";
  const same = ok.filter((_, i) => kinds[i] === fmt || (fmt === "base64" && kinds[i] === "base64"));
  const merged = mergeBodies(fmt, same.map((r) => r.body));

  // Consumo sumado de todos los paneles.
  const info = ok.map((r) => parseUserInfo(r.headers["subscription-userinfo"]));
  const upload = info.reduce((s, i) => s + i.upload, 0);
  const download = info.reduce((s, i) => s + i.download, 0);
  const hasQuota = info.length > 0 && info.every((i) => i.total > 0);
  const total = hasQuota ? info.reduce((s, i) => s + i.total, 0) : 0; // 0 = sin cuota/ilimitado
  const expire = expiresMs ? Math.floor(expiresMs / 1000) : 0;

  const title = titleFor(cfg, lang, sub, owner);
  const out = {
    "content-type": merged.contentType,
    "profile-title": `base64:${b64(title)}`,
    "profile-update-interval": String(cfg.subUpdateIntervalHours),
    "subscription-userinfo": `upload=${upload}; download=${download}; total=${total}; expire=${expire}`,
    "cache-control": "no-store",
    "x-sub-format": fmt,
    "x-sub-nodes": String(merged.count),
  };
  if (cfg.supportUrl) out["support-url"] = cfg.supportUrl;
  if (cfg.profileWebUrl) out["profile-web-page-url"] = cfg.profileWebUrl;
  // Anuncio en el idioma del usuario (Happ muestra hasta 200 caracteres).
  // Mensaje del panel (Ajustes) en el idioma del cliente; si no hay, el texto por defecto de ese idioma.
  // Aviso de servicio activo (mantenimiento, incidencia) para este cliente: manda sobre el anuncio fijo.
  const notice = repo.noticeFor ? await repo.noticeFor(sub, cfg).catch(() => null) : null;
  const announce = notice || (cfg.announceByLang && cfg.announceByLang[lang]) || t(lang, "sub.announce", { brand: settings.brandFor(title, lang) });
  if (announce && announce !== "sub.announce") out["announce"] = `base64:${b64(announce.slice(0, 200))}`;
  // Aviso de vencimiento (Happ lo muestra solo en los últimos 3 días) con botón de renovar.
  out["sub-expire"] = "true";
  if (cfg.supportUrl) out["sub-expire-button-link"] = cfg.supportUrl;
  // Ruteo para Happ: lo ruso sale directo desde el cliente (las apps rusas no ven la IP del nodo).
  if (cfg.happRouting !== false && isHapp(userAgent)) out["routing"] = happRoutingHeader();
  // Funciones de proveedor de Happ (requieren Provider ID): config oculta, HWID obligatorio, avisos, respaldo.
  if (cfg.happProvider && isHapp(userAgent)) {
    Object.assign(out, providerHeaders({ cfg, lang, token, expiresMs }));
    if (cfg.happTheme) out["color-profile"] = cfg.happTheme; // tema de colores (Happ iOS), editable en Ajustes
    Object.assign(out, cfg.happList || {}); // lista de servidores desplegada o fija, editable en Ajustes
  }
  if (failed) out["x-sub-partial"] = `${failed}/${settled.length}`;
  return { status: 200, headers: out, body: merged.body };
}

// Suscripción que no debe dar servicio: 200 con servidores-mensaje en el formato del cliente,
// anuncio en su idioma y botón de renovar. Así la app reemplaza los servidores viejos por el aviso.
function inactiveResponse({ kind, sub, lang, cfg, userAgent, query, expiresMs, owner }) {
  const { info, names, link } = noticeTexts(kind, lang, cfg);
  const fmt = detectFormat(userAgent, query);
  const { body, contentType } = placeholderBody(fmt, names);
  const title = titleFor(cfg, lang, sub, owner);
  const out = {
    "content-type": contentType,
    "profile-title": `base64:${b64(title)}`,
    "profile-update-interval": String(cfg.subUpdateIntervalHours),
    "subscription-userinfo": `upload=0; download=0; total=0; expire=${expiresMs ? Math.floor(expiresMs / 1000) : 0}`,
    "announce": `base64:${b64(info.slice(0, 200))}`,
    "cache-control": "no-store",
    "x-sub-format": fmt,
    "x-sub-status": kind,
    "x-sub-nodes": "0",
  };
  if (cfg.supportUrl) out["support-url"] = cfg.supportUrl;
  if (kind === "expired") {
    out["sub-expire"] = "true";
    if (link) out["sub-expire-button-link"] = link;
  }
  if (cfg.happProvider && isHapp(userAgent)) {
    out["providerid"] = cfg.happProviderId;
    Object.assign(out, infoBlock("red", info, lang, link));
    out["hide-settings"] = "true";
    if (cfg.happTheme) out["color-profile"] = cfg.happTheme;
    Object.assign(out, cfg.happList || {});
  }
  return { status: 200, headers: out, body };
}

module.exports = { titleFor, buildSubscription, parseUserInfo };
