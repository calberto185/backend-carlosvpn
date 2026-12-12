// Lógica del bot de Telegram. Recibe `tg` y `api` por parámetro para poder probarla sin red.
const QRCode = require("qrcode");
const { t, norm, LANGS } = require("./strings");
const { CMD_KEYS } = require("./menu");

const TTL_MS = 24 * 3600e3;
// Idioma de Telegram -> país que se sugiere al registrarse (el cliente lo confirma o elige otro; NUNCA se deduce del teléfono).
const DETECT = { ru: "RU", es: "ES", en: "GB", zh: "CN", ar: "SA", de: "DE", fr: "FR", it: "IT", pt: "BR", tr: "TR", uk: "UA", kk: "KZ", uz: "UZ", be: "BY", hy: "AM", ka: "GE", az: "AZ", ro: "RO", pl: "PL", cs: "CZ", sk: "SK", hu: "HU", nl: "NL", sv: "SE", no: "NO", da: "DK", fi: "FI", el: "GR", he: "IL", fa: "IR", hi: "IN", id: "ID", ms: "MY", th: "TH", vi: "VN", ja: "JP", ko: "KR", bn: "BD" };
const KB_KEYS = ["kb_plans", "kb_support", "kb_payments", "kb_vpn", "kb_renew", "kb_config", "kb_manage", "kb_register", "kb_lang", "kb_admin", "kb_endchat", "kb_web", "kb_invite", "kb_panic", "kb_trial"];
// Teclado del admin mientras conversa con un cliente (siempre en español, como el resto del modo admin).
const ADM_CLOSE = "❌ Cerrar comunicación con cliente", ADM_HIST = "📜 Historial de la conversación";
const ADMIN_CHAT_KB = [[ADM_CLOSE], [ADM_HIST]];
const flag = (c) => /^[A-Z]{2}$/.test(c) ? String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65)) : "🌍";
const fold = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, PHONE = /^\+?\d{6,16}$/;
const PAY_ICON = { pending: "⏳", verifying: "🔎", paid: "✅", rejected: "❌", expired: "⌛" };
const PER_PAGE = 20;
const money = (p) => `${Number(p.amount).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${p.currency}`;
const day = (iso) => String(iso || "").slice(0, 10);

// cfg.channel = "telegram" (por defecto) o "whatsapp": el bot de WhatsApp reutiliza esta misma lógica con otro transporte.
// hooks.proof(m, orderId): guarda la foto/PDF que el cliente mandó como comprobante (WhatsApp no puede «copiar» mensajes).
function createBot({ tg, api, cfg, hooks = {} }) {
  const WA = cfg.channel === "whatsapp";
  const sessions = new Map(); // chat_id -> estado de la conversación (en memoria; si se reinicia, el cliente vuelve al menú)
  const brand = (lang) => (lang === "ru" ? cfg.brandNameRu : cfg.brandName) || "Carlos VPN";
  const sess = (chat, from) => {
    let s = sessions.get(chat);
    if (!s || Date.now() - s.ts > TTL_MS) { s = { lang: norm(from && from.language_code) || cfg.defaultLang || "es", ts: Date.now(), ...(from && from.phone ? { phone: from.phone } : {}) }; sessions.set(chat, s); }
    s.ts = Date.now(); return s;
  };
  const reset = (s) => { for (const k of Object.keys(s)) if (!["lang", "ts", "country", "chat", "phone", "prof", "coupon", "refCode"].includes(k)) delete s[k]; }; // "chat": conversación del admin con un cliente
  const btn = (text, data) => ({ text, callback_data: data });
  const labelMap = new Map(); for (const l of LANGS) for (const k of KB_KEYS) labelMap.set(t(l, k), k);
  let allCache = null;
  const allCountries = async () => { if (!allCache || Date.now() - allCache.at > 600e3) allCache = { at: Date.now(), list: (await api.countriesAll()).countries.slice().sort((a, b) => a.name.localeCompare(b.name)) }; return allCache.list; };
  const backRow = (L) => [btn(t(L, "back"), "m:menu")];
  const send = (chat, text, rows) => tg.sendMessage(chat, text, { rows });

  const isAdmin = (id) => (cfg.adminIds || []).includes(String(id));
  const cardText = (p) => [`👤 ${p.client ? [p.client.name, p.client.telegram_username ? "@" + p.client.telegram_username : "", p.client.telegram_id ? "TG " + p.client.telegram_id : "", p.client.country].filter(Boolean).join(" · ") : "?"}`,
    `📦 ${p.plan_id} · ${p.renew_mode}`, `💰 ${money({ amount: p.amount, currency: p.currency })} · ${p.method}`, p.reference ? `🧾 ${p.reference}` : "", `🆔 ${p.id}`].filter(Boolean).join("\n");
  const adminRows = (id) => [[btn("✅ Confirmar", `ap:c:${id}`), btn("❌ Rechazar", `ap:r:${id}`)]];

  async function adminList(chat, from) {
    const { payments } = await api.adminPayments(String(from.id));
    if (!payments.length) return send(chat, "✅ No hay pagos por atender.");
    await send(chat, `⏳ Pagos por atender: ${payments.length}`);
    for (const p of payments.slice(0, 8)) await send(chat, cardText(p), adminRows(p.id));
    if (payments.length > 8) await send(chat, `… y ${payments.length - 8} más (están en el panel).`);
  }

  async function adminAction(cb, kind, id) {
    const chat = cb.message.chat.id, from = cb.from;
    if (!isAdmin(from.id)) return;
    if (kind === "c") {
      const out = await api.adminConfirm(id, String(from.id));
      await tg.clearButtons(chat, cb.message.message_id);
      const f = out.fulfillment || {};
      return send(chat, `${out.first === false ? "ℹ️ Ya estaba confirmado" : "✅ Pago confirmado"}: ${out.payment.client ? out.payment.client.name : ""}\n${f.ok ? "Entregado al cliente." : "⚠️ La entrega falló y se reintentará: " + String(f.error || "").slice(0, 150)}`);
    }
    if (kind === "r") { const s = sess(chat, from); s.step = "rejreason"; s.rejId = id; s.rejMsg = cb.message.message_id; return send(chat, "Escribe el motivo del rechazo (el cliente lo verá) o envía /skip para rechazar sin motivo."); }
  }

  // Perfil del cliente: decide qué teclado fijo ve (nuevo / registrado sin VPN / con VPN), igual que el bot anterior.
  async function profile(s, from) {
    try {
      const r = await api.subscriptions(from.id, s.lang);
      const subs = r.subscriptions.filter((x) => x.status !== "revoked");
      s.prof = { client: r.client, subs, registered: !!(r.client && r.client.registered), hasVpn: subs.length > 0, chatOpen: !!(r.client && r.client.chat_open), trial: !!(r.client && r.client.trial) };
    } catch { s.prof = s.prof || { client: null, subs: [], registered: false, hasVpn: false }; }
    return s.prof;
  }
  const kbRows = (L, p, admin) => {
    const b = (k) => t(L, k);
    const rows = !p.registered ? [[b("kb_plans"), b("kb_support")], [b("kb_register"), b("kb_lang")]]
      : !p.hasVpn ? [...(p.trial ? [[b("kb_trial")]] : []), [b("kb_plans"), b("kb_payments")], [b("kb_support"), b("kb_lang")], [b("kb_web"), b("kb_invite")]]
      : [[b("kb_panic")], [b("kb_config"), b("kb_vpn")], [b("kb_renew"), b("kb_manage")], [b("kb_payments"), b("kb_support")], [b("kb_lang"), b("kb_web")], [b("kb_invite")]];
    if (admin) rows.push([b("kb_admin")]);
    if (p.chatOpen) rows.unshift([b("kb_endchat")]); // en conversación con soporte: puede cancelarla desde su teclado
    return rows;
  };
  async function menu(chat, s, from, text) {
    reset(s);
    if (isAdmin(from.id) && s.chat) return tg.sendMessage(chat, text || `💬 Sigues en conversación con ${s.chat.name}. Lo que escribas le llega a él.`, { keyboard: ADMIN_CHAT_KB });
    const p = await profile(s, from);
    return tg.sendMessage(chat, text || t(s.lang, "welcome", { brand: brand(s.lang) }), { keyboard: kbRows(s.lang, p, isAdmin(from.id)) });
  }

  // ---- Comprar (exige registro, como el bot anterior; el país sale del registro, no del teléfono) ----
  async function startBuy(chat, s, from, { change } = {}) {
    reset(s); if (change) delete s.country;
    const p = await profile(s, from);
    if (!p.registered) { s.afterReg = "buy"; return startReg(chat, s, from); }
    if (!change && !s.country && p.client && p.client.country) s.country = p.client.country;
    return s.country ? showPlans(chat, s, from) : showCountries(chat, s);
  }

  // ---- Registro: nombre -> país (detectado por idioma, lista completa o búsqueda) -> correo -> teléfono -> confirmar ----
  async function startReg(chat, s, from) {
    s.reg = {}; s.step = "reg_name";
    const nm = [from.first_name, from.last_name].filter(Boolean).join(" ").trim().slice(0, 100);
    return send(chat, `${t(s.lang, "regStart")}${cfg.termsUrl ? `\n📄 ${cfg.termsUrl}?lang=${s.lang}` : ""}\n\n${t(s.lang, "askName")}`, nm ? [[btn(t(s.lang, "useName", { name: nm }), "rg:name")]] : undefined);
  }
  async function regCountry(chat, s, from) {
    s.step = "reg_country";
    const list = await allCountries();
    let sell = []; try { sell = (await api.countries()).countries; } catch { /* sin lista de ventas: se ofrece la lista completa */ }
    const guess = DETECT[String(from.language_code || "").toLowerCase().split(/[-_]/)[0]];
    const hit = guess && sell.find((c) => c.code === guess) && list.find((c) => c.code === guess);
    if (hit) return send(chat, t(s.lang, "askCountryIs", { flag: flag(hit.code), country: hit.name }), [[btn(t(s.lang, "yes"), `rg:cy:${hit.code}`), btn(t(s.lang, "other"), "rg:cl:0")]]);
    if (!sell.length) return regCountryList(chat, s, 0);
    // Su idioma no dice dónde vendemos: se muestran primero los países donde sí atendemos.
    const rows = []; const top = sell.slice(0, 10);
    for (let i = 0; i < top.length; i += 2) rows.push(top.slice(i, i + 2).map((c) => btn(`${flag(c.code)} ${c.name}`, `rg:cy:${c.code}`)));
    rows.push([btn(t(s.lang, "moreCountries"), "rg:cl:0")]);
    return send(chat, t(s.lang, "pickSelling"), rows);
  }
  async function regCountryList(chat, s, page) {
    const list = await allCountries(), total = Math.max(1, Math.ceil(list.length / PER_PAGE));
    const pg = Math.min(Math.max(0, page), total - 1), slice = list.slice(pg * PER_PAGE, pg * PER_PAGE + PER_PAGE), rows = [];
    for (let i = 0; i < slice.length; i += 2) rows.push(slice.slice(i, i + 2).map((c) => btn(`${flag(c.code)} ${c.name}`, `rg:cy:${c.code}`)));
    rows.push([...(pg > 0 ? [btn("◀️", `rg:cl:${pg - 1}`)] : []), btn(t(s.lang, "page", { n: pg + 1, total }), "rg:noop"), ...(pg < total - 1 ? [btn("▶️", `rg:cl:${pg + 1}`)] : [])]);
    return send(chat, t(s.lang, "pickCountry"), rows);
  }
  async function regCountrySearch(chat, s, text) {
    const q = fold(text), list = await allCountries();
    const found = list.filter((c) => fold(c.name).includes(q) || fold(c.native).includes(q) || c.code.toLowerCase() === q).slice(0, 10);
    if (!found.length) return send(chat, t(s.lang, "noMatch"));
    return send(chat, t(s.lang, "pickCountry"), [...found.map((c) => [btn(`${flag(c.code)} ${c.name}`, `rg:cy:${c.code}`)]), [btn(t(s.lang, "other"), "rg:cl:0")]]);
  }
  const askEmail = (chat, s) => { s.step = "reg_email"; return send(chat, t(s.lang, "askEmail"), [[btn(t(s.lang, "skip"), "rg:skip:email")]]); };
  const askPhone = (chat, s) => { if (s.phone) { s.reg.phone = s.phone; return regSummary(chat, s); } // WhatsApp: el número ya se conoce
    s.step = "reg_phone"; return tg.sendMessage(chat, t(s.lang, "askPhone"), { keyboard: [[{ text: t(s.lang, "sharePhone"), request_contact: true }], [t(s.lang, "skip")]] }); };
  async function regSummary(chat, s) {
    s.step = "reg_confirm";
    const list = await allCountries(), c = list.find((x) => x.code === s.reg.country), N = t(s.lang, "none");
    await tg.sendMessage(chat, t(s.lang, "regSaved"), { removeKeyboard: true });
    // Consentimiento: términos y privacidad (enlaces) al confirmar; las ofertas son opcionales (botón que alterna).
    if (s.reg.marketing === undefined) s.reg.marketing = true;
    const terms = cfg.termsUrl ? `\n${cfg.termsUrl}?lang=${s.lang}${/\/legal\/terms\/?$/.test(cfg.termsUrl) ? `\n${cfg.termsUrl.replace(/\/legal\/terms\/?$/, "/legal/privacy")}?lang=${s.lang}` : ""}` : "";
    const txt = `${t(s.lang, "regSummary", { name: s.reg.name, country: c ? `${flag(c.code)} ${c.name}` : s.reg.country, email: s.reg.email || N, phone: s.reg.phone || N })}\n\n${t(s.lang, "mkHint")}\n\n${t(s.lang, "regTerms")}${terms}`;
    return send(chat, txt, [[btn(t(s.lang, "confirm"), "rg:ok"), btn(t(s.lang, "redo"), "rg:redo")], [btn(t(s.lang, s.reg.marketing ? "mkYes" : "mkNo"), "rg:mk")]]);
  }
  async function regFinish(chat, s, from) {
    const r = s.reg, after = s.afterReg;
    try {
      await api.register({ telegram_id: from.id, telegram_username: from.username || "", name: r.name, country: r.country, email: r.email || "", phone: r.phone || "", lang: s.lang, tc: true, marketing: r.marketing !== false, ref: s.refCode || undefined });
      delete s.refCode;
    } catch (e) {
      // Ese correo ya es de otro cliente: se pide otro (o seguir sin correo) y se vuelve al resumen.
      if (e.status === 409 && e.body && e.body.field === "email") {
        r.email = ""; r.fixEmail = true; s.step = "reg_email";
        return send(chat, t(s.lang, "dupEmail"), [[btn(t(s.lang, "skip"), "rg:skip:email")]]);
      }
      throw e;
    }
    s.country = r.country;
    await menu(chat, s, from, t(s.lang, "regDone"));
    if (after === "buy") return startBuy(chat, s, from);
    if (after === "web") return webAccess(chat, s, from);
  }

  // ---- Pantallas del cliente ----
  async function myPayments(chat, s, from) {
    const { payments } = await api.payments(from.id);
    if (!payments.length) return send(chat, t(s.lang, "noPayments"));
    const lines = payments.map((p) => t(s.lang, "payLine", { icon: PAY_ICON[p.state] || "•", date: day(p.createdAt), amount: money(p), state: t(s.lang, `st_${p.state}`) }));
    return send(chat, `${t(s.lang, "payTitle")}\n\n${lines.join("\n")}`);
  }
  const subLabel = (x) => x.label || x.plan_name || x.id.slice(0, 6);
  const statusOf = (L, x) => t(L, `s_${x.status === "suspended" ? "suspended" : x.phase === "grace" ? "grace" : x.phase === "expired" ? "expired" : "active"}`);
  const daysText = (L, iso) => { const n = Math.ceil((new Date(iso) - Date.now()) / 86400e3); return n > 0 ? t(L, "daysLeft", { n }) : n === 0 ? t(L, "today") : t(L, "daysOver", { n: -n }); };
  // «Mi VPN»: por suscripción, estado y vencimiento + datos en vivo del panel (consumo, conexión, nodo, dispositivos, app).
  const gb = (n) => { const v = Number(n || 0); return v >= 1024 ** 3 ? `${(v / 1024 ** 3).toFixed(v >= 10 * 1024 ** 3 ? 0 : 1)} GB` : `${Math.round(v / 1024 ** 2)} MB`; };
  const rel = (L, iso) => {
    if (!iso) return "—";
    const d = (new Date(iso).getTime() - Date.now()) / 1000, a = Math.abs(d);
    let f; try { f = new Intl.RelativeTimeFormat(L, { numeric: "auto" }); } catch { f = new Intl.RelativeTimeFormat("en", { numeric: "auto" }); }
    return a < 3600 ? f.format(Math.round(d / 60), "minute") : a < 86400 ? f.format(Math.round(d / 3600), "hour") : f.format(Math.round(d / 86400), "day");
  };
  const ONLINE_MS = 3 * 60e3;
  const appName = (ua) => { const [n, v, os] = String(ua || "").split("/"); return [n, v].filter(Boolean).join(" ") + (os ? ` (${os})` : ""); };
  function vpnBlock(L, x) {
    const lines = [t(L, "vHead", { label: subLabel(x), plan: x.plan_name && x.plan_name !== subLabel(x) ? ` — ${x.plan_name}` : "" }),
      t(L, "vStatus", { status: statusOf(L, x), date: day(x.expires_at), days: daysText(L, x.expires_at) })];
    const l = x.live;
    if (!l || !l.available) { lines.push(t(L, "vNoLive")); return lines.join("\n"); }
    lines.push(l.limit_bytes ? t(L, "vTraffic", { used: gb(l.used_bytes), limit: gb(l.limit_bytes), pct: Math.min(100, Math.round((l.used_bytes * 100) / l.limit_bytes)) }) : t(L, "vTrafficUnl", { used: gb(l.used_bytes) }));
    const node = l.last_node ? ` · ${l.last_node}` : "";
    const online = l.online_at && Date.now() - new Date(l.online_at).getTime() < ONLINE_MS;
    lines.push(online ? t(L, "vOnline", { node }) : l.online_at ? t(L, "vLast", { when: rel(L, l.online_at), node }) : t(L, "vNever"));
    lines.push(l.hwid_limit ? t(L, "vDevices", { n: l.devices.length, max: l.hwid_limit }) : t(L, "vDevicesNoMax", { n: l.devices.length }));
    if (l.user_agent) lines.push(t(L, "vApp", { app: appName(l.user_agent), when: rel(L, l.sub_opened_at) }));
    return lines.join("\n");
  }
  async function myVpn(chat, s, from, { fresh = false } = {}) {
    const L = s.lang;
    const st = await api.status(from.id, L, fresh);
    if (!st.subscriptions.length) return send(chat, t(L, "noVpn"), [[btn(t(L, "kb_plans"), "m:buy")]]);
    const rows = st.subscriptions.map((x) => [btn(`📲 ${subLabel(x)}`, `qr:${x.id}`), btn(t(L, "btnDevices"), `dv:${x.id}`)]);
    rows.push([btn(t(L, "btnRefresh"), "vp:r"), btn(t(L, "renewBtn"), "m:buy")]);
    return send(chat, `${t(L, "vpnTitle")}\n\n${st.subscriptions.map((x) => vpnBlock(L, x)).join("\n\n")}`, rows);
  }
  // Dispositivos de una suscripción: el cliente puede quitar los que ya no usa para liberar cupo.
  async function devicesScreen(chat, s, from, subId, { fresh = false, note = "" } = {}) {
    const L = s.lang;
    const st = await api.status(from.id, L, fresh);
    const x = st.subscriptions.find((y) => y.id === subId);
    if (!x) return myVpn(chat, s, from);
    const l = x.live;
    if (!l || !l.available) return send(chat, t(L, "vNoLive"), [[btn(t(L, "btnBackVpn"), "vp:r")]]);
    s.devs = { subId, ids: l.devices.map((d) => d.id) }; // el HWID no cabe en el botón (64 bytes): va por posición
    const lines = l.devices.map((d, i) => t(L, "devLine", { i: i + 1, model: d.model || d.platform || "?", os: [d.platform, d.os_version].filter(Boolean).join(" ") || "—", date: day(d.created_at) || "—" }));
    const text = [note, t(L, "devTitle", { label: subLabel(x), n: l.devices.length, max: l.hwid_limit ?? "∞" }), "", l.devices.length ? lines.join("\n") : t(L, "devNone"), "", t(L, "devHint")].filter((v, i) => i > 0 || v).join("\n");
    const rows = l.devices.map((d, i) => [btn(t(L, "devRemove", { i: i + 1 }), `dx:${i}`)]);
    rows.push([btn(t(L, "btnBackVpn"), "vp:r")]);
    return send(chat, text, rows);
  }
  async function removeDevice(chat, s, from, idx) {
    const d = s.devs, hwid = d && d.ids[Number(idx)];
    if (!hwid) return myVpn(chat, s, from);
    await api.removeDevice(d.subId, from.id, hwid);
    return devicesScreen(chat, s, from, d.subId, { fresh: true, note: t(s.lang, "devRemoved") + "\n" });
  }
  async function sendConfig(chat, s, from, id) {
    const { url } = await api.link(id, from.id);
    const caption = `${t(s.lang, "configCaption")}\n\n${url}`;
    try { return await tg.sendPhoto(chat, await api.qr(id, from.id), caption); }
    catch { return send(chat, caption); }
  }
  async function configFlow(chat, s, from) {
    const p = await profile(s, from);
    if (!p.subs.length) return send(chat, t(s.lang, "noVpn"), [[btn(t(s.lang, "kb_plans"), "m:buy")]]);
    if (p.subs.length === 1) return sendConfig(chat, s, from, p.subs[0].id);
    return send(chat, t(s.lang, "configPick"), p.subs.map((x) => [btn(`📲 ${subLabel(x)} · ${day(x.expires_at)}`, `qr:${x.id}`)]));
  }
  // «Contactar a soporte» ya no abre el chat directo: primero el bot le manda a soporte la ficha del cliente
  // (cuenta, plan, estado, consumo, dispositivos, pagos) y luego le da al cliente el enlace para escribir.
  const supportScreen = (chat, s) => send(chat, t(s.lang, "supportText", { support: "" }),
    [[btn(t(s.lang, "faqBtn"), "fq:list")], [btn(t(s.lang, "guideBtn"), "sp:guide")], ...(cfg.supportUrl ? [[btn(t(s.lang, "supportBtn"), "sp:ct")]] : []), ...((cfg.adminIds || []).length ? [[btn(t(s.lang, "supportMsg"), "sp:msg")]] : [])]);
  async function contactSupport(chat, s, from) {
    let ok = false;
    try { ok = (await api.supportContact({ telegram_id: from.id, telegram_username: from.username || "", name: [from.first_name, from.last_name].filter(Boolean).join(" ") })).notified > 0; }
    catch (e) { console.error("[bot] ficha a soporte:", e.message); } // si falla, el cliente igual puede escribir
    return send(chat, t(s.lang, ok ? "supportContacted" : "supportDirect"), [[{ text: t(s.lang, "supportOpen"), url: cfg.supportUrl }]]);
  }
  const guideScreen = (chat, s, os) => os
    ? send(chat, t(s.lang, `guide_${os}`), [[btn(t(s.lang, "kb_config"), "m:cfg")], [btn(t(s.lang, "guideBtn"), "sp:guide")]])
    : send(chat, t(s.lang, "guidePick"), ["android", "ios", "windows", "macos"].map((o) => [btn(t(s.lang, `os_${o}`), `gd:${o}`)]));
  const manageScreen = (chat, s) => send(chat, t(s.lang, "manageText"), [[btn(t(s.lang, "manageRenew"), "m:buy")], [btn(t(s.lang, "manageConfig"), "m:cfg")], [btn(t(s.lang, "manageHelp"), "m:help")]]);
  // «🔐 Acceso web»: enlace de un solo uso para crear o cambiar la contraseña del área de clientes, y cómo entrar.
  async function webAccess(chat, s, from) {
    let r;
    try { r = await api.portalLink(from.id); } catch (e) { if (e.status === 404) return send(chat, t(s.lang, "msgNeedReg")); throw e; }
    const logins = r.logins.map((x) => (/^\+?\d+$/.test(x) || x.includes("@") ? x : `@${x}`)).join(" · ");
    return send(chat, t(s.lang, r.has_password ? "webAccessChange" : "webAccessNew", { portal: r.portal_url, logins }),
      [[{ text: t(s.lang, r.has_password ? "webBtnChange" : "webBtnCreate"), url: r.url }], [{ text: t(s.lang, "webBtnOpen"), url: r.portal_url }]]);
  }
  const langScreen = (chat, s) => send(chat, t(s.lang, "chooseLang"), [LANGS.map((l) => btn(l.toUpperCase(), `l:${l}`))]);

  async function adminMenu(chat, s, from) {
    if (!isAdmin(from.id)) return send(chat, t(s.lang, "notAdmin"));
    const st = await api.adminStats(String(from.id));
    return send(chat, t(s.lang, "adminTitle"), [
      [btn(t(s.lang, "adminPending", { n: st.pending_payments }), "ap:list")],
      [btn("👥 Clientes activos", "ap:cl:active:0"), btn("🔴 Suspendidos", "ap:cl:suspended:0")],
      [btn("⌛ Vencidos", "ap:cl:expired:0"), btn("📋 Todos", "ap:cl:all:0")],
      [btn("🔍 Buscar cliente", "ap:cs")],
      [btn(t(s.lang, "adminStats"), "ap:stats")],
    ]);
  }
  const STAND = { active: "✅ activo", grace: "⏳ en gracia", expired: "⌛ vencido", suspended: "⏸ suspendido", none: "— sin VPN" };
  const FILTERS = { active: "activos", suspended: "suspendidos", expired: "vencidos", all: "todos" };
  async function adminClients(chat, s, from, filter, page, q) {
    const r = await api.adminClients(String(from.id), filter, page, q);
    if (!r.clients.length) return send(chat, q ? `Sin resultados para «${q}».` : `No hay clientes ${FILTERS[filter]}.`, [[btn("⬅️ Admin", "ap:menu")]]);
    const rows = r.clients.map((c) => [btn(`${c.name}${c.telegram_username ? " @" + c.telegram_username : ""} · ${STAND[c.standing]}`.slice(0, 60), `ap:cv:${c.id}`)]);
    if (!q) rows.push([...(r.page > 0 ? [btn("◀️", `ap:cl:${filter}:${r.page - 1}`)] : []), btn(`${r.page + 1}/${r.pages}`, "rg:noop"), ...(r.page < r.pages - 1 ? [btn("▶️", `ap:cl:${filter}:${r.page + 1}`)] : [])]);
    rows.push([btn("⬅️ Admin", "ap:menu")]);
    return send(chat, `👥 Clientes ${q ? `con «${q}»` : FILTERS[filter]}: ${r.total}`, rows);
  }
  async function adminClientCard(chat, s, from, id) {
    const { client: c } = await api.adminClient(String(from.id), id);
    const lines = [`👤 ${c.name}${c.telegram_username ? " @" + c.telegram_username : ""}`, `🌍 ${c.country || "—"} · 📧 ${c.email || "—"} · 📱 ${c.phone || "—"}`, `🆔 TG ${c.telegram_id || "—"}${c.whatsapp ? ` · WA ${c.whatsapp}` : ""} · ${c.registered ? "registrado" : "sin registro"}`, `Estado: ${STAND[c.standing]}`];
    const rows = [];
    for (const x of c.subscriptions) {
      lines.push("", `🔗 ${x.label || x.plan || x.id.slice(0, 6)} · ${STAND[x.status === "suspended" ? "suspended" : x.phase] || x.phase} · vence ${day(x.expires_at)}`);
      rows.push([btn(x.status === "suspended" ? "▶️ Reactivar" : "⏸ Suspender", `ap:${x.status === "suspended" ? "sr" : "ss"}:${x.id}`), btn("+7", `ap:ex:${x.id}:7`), btn("+30", `ap:ex:${x.id}:30`), btn("+90", `ap:ex:${x.id}:90`)]);
    }
    if (c.can_chat ?? c.telegram_id) rows.push([btn("✉️ Escribirle", `ap:cm:${c.id}`), btn("📜 Conversaciones", `ap:hl:${c.id}`)]);
    rows.push([btn("⬅️ Admin", "ap:menu")]);
    return send(chat, lines.join("\n"), rows);
  }
  // ---- Conversación directa con un cliente ----
  // Mientras está abierta, todo lo que el admin escribe (texto, fotos, audios, archivos) le llega al cliente,
  // y tras cada envío el bot ofrece cerrarla para volver a las funciones normales.
  const chatRows = (c, msgId) => [[btn("❌ Cerrar comunicación", `ap:cx:${c.clientId}`), ...(msgId ? [btn("🗑 Borrar este mensaje", `ap:dm:${msgId}`)] : [btn("👤 Ficha", `ap:cv:${c.clientId}`)])]];
  async function openChat(chat, s, from, ref) {
    let r;
    try { r = await api.adminChatOpen(String(from.id), ref); }
    catch (e) { return send(chat, e.status === 409 ? "⚠️ Ese cliente no tiene Telegram ni WhatsApp: no se le puede escribir por el bot." : "⚠️ No encontré ese cliente."); }
    const prev = s.chat && s.chat.clientId !== r.client.id ? s.chat.name : null;
    s.step = null;
    s.chat = { clientId: r.client.id, convId: r.conversation_id, name: `${r.client.name}${r.client.telegram_username ? ` (@${r.client.telegram_username})` : r.client.whatsapp ? ` (${r.client.whatsapp})` : ""}` };
    const hist = r.history.length ? `\n\nÚltimos mensajes:\n${r.history.map((m) => `${m.direction === "in" ? "👤" : "🛠"} ${m.text || "📎 archivo"}`).join("\n")}` : "";
    return tg.sendMessage(chat, [`💬 Conversación ${r.created ? "abierta" : "retomada"} con ${s.chat.name}. Se guarda en el historial.`,
      WA ? "Todo lo que escribas aquí le llegará por el bot, y sus respuestas te llegarán a ti (por WhatsApp solo se reenvía texto)." : "Todo lo que escribas aquí (texto, fotos, audios, archivos) le llegará por el bot, y sus respuestas te llegarán a ti.",
      `Para terminar pulsa «${ADM_CLOSE}» en el teclado.`,
      ...(r.taken_from ? ["(La llevaba otro administrador; ahora la llevas tú.)"] : []),
      ...(prev ? [`(Dejaste de escribirle a ${prev}; su conversación sigue abierta.)`] : [])].join("\n") + hist, { keyboard: ADMIN_CHAT_KB });
  }
  async function closeChat(chat, s, from, clientId) {
    const id = clientId || (s.chat && s.chat.clientId);
    if (!id) return menu(chat, s, from);
    const r = await api.adminChatClose(String(from.id), id);
    if (s.chat && s.chat.clientId === id) delete s.chat;
    return menu(chat, s, from, r.closed ? `✅ Comunicación con ${r.client.name} cerrada (se le avisó al cliente). Quedó guardada en el historial. Vuelves al modo normal.` : `La comunicación con ${r.client.name} ya estaba cerrada. Vuelves al modo normal.`);
  }
  async function chatSend(chat, s, from, m, text) {
    const c = s.chat;
    if (text === ADM_CLOSE || /^\/(cancel|cerrar|close)\b/i.test(text)) return closeChat(chat, s, from);
    if (text === ADM_HIST) return conversationScreen(chat, s, from, c.convId);
    // Respuestas rápidas: /atajos las lista; /atajo envía la plantilla (en el idioma del cliente y con su nombre).
    if (/^\/atajos\b/i.test(text)) {
      const { replies } = await api.quickReplies().catch(() => ({ replies: [] }));
      return tg.sendMessage(chat, replies.length ? `⚡ Respuestas rápidas:\n${replies.map((x) => `/${x.shortcut} — ${x.title}`).join("\n")}` : "⚡ Aún no hay respuestas rápidas: créalas en el panel → Respuestas rápidas.", { keyboard: ADMIN_CHAT_KB });
    }
    const qm = /^\/([a-z0-9_]{2,24})$/i.exec(text);
    if (qm && !/^(cancel|cerrar|close|start|menu|admin)$/i.test(qm[1])) {
      const q = await api.quickReply(qm[1].toLowerCase(), c.clientId).catch(() => null);
      if (q && q.text) text = q.text;
    }
    if (labelMap.get(text) || text.startsWith("/")) return tg.sendMessage(chat, `Estás en conversación con ${c.name}: lo que escribas le llega a él. Ciérrala con «${ADM_CLOSE}» para usar el menú.`, { keyboard: ADMIN_CHAT_KB });
    const copy_from = m.text === undefined ? { chat_id: chat, message_id: m.message_id } : null; // foto, audio, archivo… se copia tal cual
    let r;
    try { r = await api.adminClientMsg(String(from.id), c.clientId, copy_from ? String(m.caption || "").trim() : text, { copy_from, tg_msg: { chat_id: chat, message_id: m.message_id }, in_chat: true }); }
    catch (e) {
      if (e.status === 409 && e.body && e.body.error === "chat_closed") { delete s.chat; return menu(chat, s, from, `La comunicación con ${c.name} ya estaba cerrada (la cerró el cliente o pasó un día sin mensajes). No se envió. Vuelves al modo normal.`); }
      return send(chat, `⚠️ No se pudo enviar: ${e.message}`, chatRows(c));
    }
    return send(chat, `✅ Enviado a ${c.name}.\n¿Terminaste? Cierra la comunicación para volver al modo normal; si no, sigue escribiendo.`, chatRows(c, r.id));
  }

  // ---- Historial de conversaciones (solo admins; solo ellos pueden borrar) ----
  const hhmm = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? "" : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`; };
  async function conversationsScreen(chat, s, from, clientId) {
    const r = await api.adminConversations(String(from.id), clientId);
    if (!r.conversations.length) return send(chat, `📜 ${r.client.name} no tiene conversaciones guardadas.`, [[btn("👤 Ficha", `ap:cv:${clientId}`)]]);
    const lines = r.conversations.map((x, i) => `${i + 1}. ${hhmm(x.opened_at)} UTC · ${x.open ? "🟢 abierta" : "cerrada"} · ${x.count} mensajes`);
    const rows = []; const btns = r.conversations.map((x, i) => btn(`📜 ${i + 1}`, `ap:hc:${x.id}`));
    for (let i = 0; i < btns.length; i += 5) rows.push(btns.slice(i, i + 5));
    rows.push([btn("💬 Escribirle", `ap:cm:${clientId}`), btn("👤 Ficha", `ap:cv:${clientId}`)]);
    return send(chat, [`📜 Conversaciones con ${r.client.name}:`, "", ...lines].join("\n"), rows);
  }
  async function conversationScreen(chat, s, from, convId) {
    if (!convId) return send(chat, "No hay una conversación abierta.");
    let r; try { r = await api.adminConversation(String(from.id), convId); } catch { return send(chat, "Esa conversación ya no existe (se borró)."); }
    const msgs = r.messages.slice(-20);
    const first = r.messages.length - msgs.length;
    const lines = msgs.map((m, i) => `${first + i + 1}. ${hhmm(m.at).slice(11)} ${m.direction === "in" ? "👤" : "🛠"} ${(m.text || "📎 archivo").slice(0, 160)}`);
    s.hist = { convId, ids: msgs.map((m) => m.id), first };
    const rows = []; const btns = msgs.map((m, i) => btn(`🗑${first + i + 1}`, `ap:dm:${m.id}`));
    for (let i = 0; i < btns.length; i += 5) rows.push(btns.slice(i, i + 5));
    rows.push([btn("🗑 Borrar toda la conversación", `ap:dc:${convId}`)]);
    if (r.client) rows.push([btn("⬅️ Conversaciones", `ap:hl:${r.client.id}`)]);
    const head = `📜 ${r.client ? r.client.name : "Cliente"} · ${hhmm(r.conversation.opened_at)} UTC · ${r.conversation.open ? "🟢 abierta" : "cerrada"} · ${r.messages.length} mensajes`;
    return send(chat, [head, ...(first ? [`(se muestran los últimos ${msgs.length})`] : []), "", ...(lines.length ? lines : ["(sin mensajes)"]), "", "🗑N borra ese mensaje del historial y, si tiene menos de 48 h, también del chat del cliente."].join("\n").slice(0, 4000), rows);
  }
  // Borra en Telegram las copias que aún se puedan (el bot puede borrar mensajes de menos de 48 h en chats privados).
  async function wipe(list) {
    let n = 0;
    for (const x of list || []) { try { await tg.deleteMessage(x.chat_id, x.message_id); n++; } catch { /* más de 48 h o ya borrado */ } }
    return n;
  }
  async function deleteMessageFlow(chat, s, from, id, confirmed) {
    if (!confirmed) return send(chat, "¿Borrar este mensaje del historial (y del chat, si tiene menos de 48 h)? No se puede deshacer.", [[btn("🗑 Sí, borrar", `ap:dmy:${id}`), btn("Cancelar", "ap:noop")]]);
    let r; try { r = await api.adminDeleteMessage(String(from.id), id); } catch { return send(chat, "Ese mensaje ya no existe."); }
    const n = await wipe(r.telegram);
    return send(chat, `🗑 Mensaje borrado del historial${n ? ` y de ${n} chat${n > 1 ? "s" : ""} de Telegram` : ""}.`, r.conversation_id ? [[btn("📜 Ver conversación", `ap:hc:${r.conversation_id}`)]] : undefined);
  }
  async function deleteConversationFlow(chat, s, from, id, confirmed) {
    if (!confirmed) return send(chat, "¿Borrar TODA esta conversación del historial? También se borran del chat de Telegram los mensajes de menos de 48 h. No se puede deshacer.", [[btn("🗑 Sí, borrar todo", `ap:dcy:${id}`), btn("Cancelar", `ap:hc:${id}`)]]);
    let r; try { r = await api.adminDeleteConversation(String(from.id), id); } catch { return send(chat, "Esa conversación ya no existe."); }
    const n = await wipe(r.telegram);
    const text = `🗑 Conversación borrada: ${r.count} mensajes del historial${n ? `, ${n} también del chat` : ""}.${r.was_open ? " Estaba abierta: quedó cerrada y se avisó al cliente." : ""}`;
    if (s.chat && s.chat.convId === id) { delete s.chat; return menu(chat, s, from, `${text} Vuelves al modo normal.`); }
    return send(chat, text, [[btn("📜 Conversaciones", `ap:hl:${r.client_id}`)]]);
  }

  async function adminSubAction(chat, s, from, kind, id, days) {
    const by = String(from.id);
    if (kind === "ss") { const r = await api.adminSub(by, id, "suspend"); return send(chat, `⏸ Suspendida.${(r.panel_sync || []).some((x) => !x.ok) ? " ⚠️ El panel VPN no respondió; se reintentará al sincronizar." : ""}`); }
    if (kind === "sr") { const r = await api.adminSub(by, id, "resume"); return send(chat, `▶️ Reactivada.${(r.panel_sync || []).some((x) => !x.ok) ? " ⚠️ El panel VPN no respondió." : ""}`); }
    const r = await api.adminSub(by, id, "extend", Number(days));
    return send(chat, `➕ +${days} días. Vence ${day(r.expires_at)}${r.reactivated ? " (reactivada)" : ""}.`);
  }
  async function adminStats(chat, s, from) {
    const st = await api.adminStats(String(from.id)), ph = st.phases || {};
    return send(chat, t(s.lang, "statsText", { clients: st.clients, registered: st.registered, subs: st.subscriptions, active: ph.active || 0, grace: ph.grace || 0, expired: ph.expired || 0, suspended: ph.suspended || 0, pending: st.pending_payments }));
  }

  async function runKey(key, chat, s, from) {
    reset(s);
    switch (key) {
      case "kb_plans": case "kb_renew": return startBuy(chat, s, from);
      case "kb_support": return supportScreen(chat, s);
      case "kb_payments": return myPayments(chat, s, from);
      case "kb_vpn": return myVpn(chat, s, from);
      case "kb_config": return configFlow(chat, s, from);
      case "kb_manage": return manageScreen(chat, s);
      case "kb_register": s.afterReg = null; return startReg(chat, s, from);
      case "kb_lang": return langScreen(chat, s);
      case "kb_web": return webAccess(chat, s, from);
      case "kb_endchat": { const r = await api.clientChatClose(from.id).catch(() => ({ closed: false })); return menu(chat, s, from, t(s.lang, r.closed ? "chatEnded" : "chatNone")); }
      case "kb_admin": return adminMenu(chat, s, from);
      case "kb_invite": return inviteScreen(chat, s, from);
      case "kb_trial": {
        let r;
        try { r = await api.trial({ telegram_id: from.id }); }
        catch (e) { const why = e.body && e.body.error; return send(chat, t(s.lang, `trialNo_${["used", "busy", "register"].includes(why) ? why : "disabled"}`), [[btn(t(s.lang, "kb_plans"), "m:buy")]]); }
        await send(chat, t(s.lang, "trialOk", { days: r.days }));
        return configFlow(chat, s, from); // su enlace y QR, igual que «Config y QR»
      }
      case "kb_panic": return send(chat, t(s.lang, "panicAsk"), [["nothing"], ["one_server"], ["slow"], ["drops"], ["app"]].map(([k]) => [btn(t(s.lang, `pk_${k}`), `pn:${k}`)]));
    }
  }

  async function showCountries(chat, s) {
    s.step = "country";
    const { countries } = await api.countries();
    s.countryList = new Set(countries.map((c) => c.code));
    const shown = countries.slice(0, 24), rows = [];
    for (let i = 0; i < shown.length; i += 3) rows.push(shown.slice(i, i + 3).map((c) => btn(`${c.name}`, `c:${c.code}`)));
    rows.push(backRow(s.lang));
    return send(chat, t(s.lang, "chooseCountry"), rows);
  }

  const noMethodsScreen = (chat, s, country) => send(chat, t(s.lang, "noMethods", { country: `${flag(country.code)} ${country.name}` }), [[btn(t(s.lang, "chooseOtherCountry"), "m:buy2")], [btn(t(s.lang, "contactSupport"), "m:help")], backRow(s.lang)]);
  async function showPlans(chat, s, from) {
    let cat;
    try { cat = await api.catalog(s.country, s.lang); }
    catch (e) {
      if (e.status !== 404) throw e; // país donde aún no vendemos
      const c = (await allCountries()).find((x) => x.code === s.country) || { code: s.country, name: s.country };
      s.step = null; return noMethodsScreen(chat, s, c);
    }
    if (!cat.plans.length) { s.step = null; return send(chat, t(s.lang, "noPlans"), [[btn(t(s.lang, "chooseOtherCountry"), "m:buy2")], backRow(s.lang)]); }
    if (!cat.methods.length) { s.step = null; return noMethodsScreen(chat, s, cat.country); } // sin métodos de pago no tiene sentido elegir plan
    s.cat = cat; s.step = "plan";
    const rows = cat.plans.map((p) => [btn(`${p.name} — ${money(p.price)}`, `p:${p.id}`)]);
    rows.push([btn(s.coupon ? t(s.lang, "couponActive", { code: s.coupon.code, off: s.coupon.label }) : t(s.lang, "haveCoupon"), "cp:ask")]);
    rows.push([btn(t(s.lang, "changeCountry", { country: `${flag(cat.country.code)} ${cat.country.name}` }), "m:buy2")], backRow(s.lang));
    return send(chat, t(s.lang, "stepPlan", { country: `${flag(cat.country.code)} ${cat.country.name}` }), rows);
  }

  async function createOrder(chat, s, from) {
    const body = { dedupe: true, plan_id: s.plan, country: s.country, method_id: s.method, lang: s.lang, source: "telegram", client: { name: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "Telegram", telegram_id: from.id, telegram_username: from.username || "" } };
    if (s.mode && s.mode !== "new") { body.renew_mode = s.mode; body.subscription_id = s.subId; } else if (s.mode === "new") body.renew_mode = "new";
    if (s.coupon) body.coupon = s.coupon.code;
    let order;
    try { ({ order } = await api.createOrder(body)); }
    catch (e) { if (e.status === 400 && s.coupon) { const c = s.coupon; delete s.coupon; return send(chat, t(s.lang, "couponBad", { reason: e.message || c.code }), [[btn(t(s.lang, "buy"), "m:buy")], backRow(s.lang)]); } throw e; }
    delete s.coupon;
    s.orderId = order.id; s.step = null;
    const L = s.lang, lines = [t(L, "stepPay"), "", t(L, "payStep1", { amount: money({ amount: order.amount, currency: order.currency }), method: order.method.name })];
    if (order.discount) lines.push(t(L, "discountLine", { off: money({ amount: order.discount.off, currency: order.currency }), why: t(L, `why_${order.discount.origin}`) }));
    // Qué periodo cubre este pago (antes de pagar, como en la web).
    if (order.coverage && order.coverage.from) {
      lines.push(t(L, "coverLine", { from: day(order.coverage.from), to: day(order.coverage.to), days: order.duration_days || Math.round((new Date(order.coverage.to) - new Date(order.coverage.from)) / 864e5) }));
      if (order.coverage.used_days > 0) lines.push(t(L, "coverUsed", { n: order.coverage.used_days }));
      else if (order.coverage.reason === "suspended") lines.push(t(L, "coverSusp"));
    }
    for (const [k, v] of Object.entries(order.method.details || {})) if (v) lines.push(`   ${k}: ${v}`);
    if (order.method.instructions) lines.push("", order.method.instructions);
    lines.push("", order.automatic && order.payment_url ? "" : t(L, "payStep2"));
    if (order.expires_at) lines.push(`${t(L, "orderExpires")}: ${day(order.expires_at)}`);
    const rows = [];
    if (order.automatic && order.payment_url) rows.push([{ text: t(L, "payNow"), url: order.payment_url }]); else rows.push([btn(t(L, "paid"), `paid:${order.id}`)]);
    rows.push([btn(t(L, "status"), `st:${order.id}`)], backRow(L));
    return send(chat, lines.join("\n"), rows);
  }

  // Si tiene suscripciones, ofrece mantener / reemplazar / adicional; si no, crea la orden directo.
  async function afterMethod(chat, s, from) {
    const { subscriptions } = await api.subscriptions(from.id, s.lang);
    const usable = subscriptions.filter((x) => x.status !== "revoked");
    s.subs = usable;
    if (!usable.length) { s.mode = "new"; return createOrder(chat, s, from); }
    s.step = "mode";
    return send(chat, t(s.lang, "chooseMode"), [[btn(t(s.lang, "modeKeep"), "r:keep")], [btn(t(s.lang, "modeReplace"), "r:replace")], [btn(t(s.lang, "modeNew"), "r:new")], backRow(s.lang)]);
  }

  // «Invita y gana»: su código, sus enlaces y cómo le va.
  async function inviteScreen(chat, s, from) {
    const p = await profile(s, from);
    if (!p.registered) { s.afterReg = null; return startReg(chat, s, from); }
    const r = await api.referral(from.id, s.lang);
    if (!r.enabled) return send(chat, t(s.lang, "inviteOff"), [backRow(s.lang)]);
    const links = [r.links.telegram && `✈️ ${r.links.telegram}`, r.links.whatsapp && `🟢 ${r.links.whatsapp}`, r.links.shop && `🌐 ${r.links.shop}`].filter(Boolean).join("\n");
    return send(chat, t(s.lang, "inviteText", { off: r.invitee_value, days: r.referrer_days, code: r.code, links, invited: r.invited, converted: r.converted, earned: r.days_earned, credit: r.credit_days ? t(s.lang, "inviteCredit", { days: r.credit_days }) : "" }), [backRow(s.lang)]);
  }

  async function mySubs(chat, s, from) {
    const { subscriptions } = await api.subscriptions(from.id, s.lang);
    if (!subscriptions.length) return send(chat, t(s.lang, "noSubs"), [[btn(t(s.lang, "buy"), "m:buy")], backRow(s.lang)]);
    const stName = (x) => t(s.lang, `s_${x.status === "suspended" ? "suspended" : x.phase === "grace" ? "grace" : x.phase === "expired" ? "expired" : "active"}`);
    const lines = subscriptions.map((x) => t(s.lang, "subLine", { label: x.label || x.plan_name || x.id.slice(0, 6), status: stName(x), date: day(x.expires_at) }));
    const rows = subscriptions.map((x) => [btn(t(s.lang, "myLink", { label: x.label || x.plan_name || x.id.slice(0, 6) }), `ln:${x.id}`)]);
    rows.push(backRow(s.lang));
    return send(chat, lines.join("\n"), rows);
  }

  async function orderStatus(chat, s, id) {
    const { order } = await api.order(id, s.lang);
    const eff = order.state_effective || order.state;
    let text = t(s.lang, `st_${eff}`);
    if (eff === "paid") text += `\n${order.fulfillment === "done" ? t(s.lang, "ful_done") : t(s.lang, "ful_failed")}`;
    if (eff === "rejected" && order.reject_reason) text += `\n${order.reject_reason}`;
    return send(chat, text, [[btn(t(s.lang, "status"), `st:${id}`)], backRow(s.lang)]);
  }

  async function onCallback(cb) {
    const chat = cb.message && cb.message.chat.id, from = cb.from;
    if (!chat) return;
    const s = sess(chat, from), [k, ...r] = String(cb.data || "").split(":"), v = r.join(":");
    await tg.answerCallback(cb.id);
    const L = s.lang;
    if (k === "ap") {
      if (!isAdmin(from.id)) return;
      const [kind, ...rest] = v.split(":");
      if (kind === "list") return adminList(chat, from);
      if (kind === "stats") return adminStats(chat, s, from);
      if (kind === "menu") return adminMenu(chat, s, from);
      if (kind === "cl") { const [f, pg] = rest; return adminClients(chat, s, from, f, Number(pg) || 0); }
      if (kind === "cs") { s.step = "csearch"; return send(chat, "Escribe nombre, @usuario, correo, teléfono o ID de Telegram del cliente."); }
      if (kind === "cv") return adminClientCard(chat, s, from, rest.join(":"));
      if (kind === "ss" || kind === "sr") return adminSubAction(chat, s, from, kind, rest[0]);
      if (kind === "ex") return adminSubAction(chat, s, from, "ex", rest[0], rest[1]);
      if (kind === "cm") return openChat(chat, s, from, { client_id: rest.join(":") });
      if (kind === "m") return openChat(chat, s, from, { message_id: rest.join(":") }); // avisos viejos con «Responder»
      if (kind === "cx") return closeChat(chat, s, from, rest.join(":"));
      if (kind === "hl") return conversationsScreen(chat, s, from, rest.join(":"));
      if (kind === "hc") return conversationScreen(chat, s, from, rest.join(":"));
      if (kind === "dm" || kind === "dmy") return deleteMessageFlow(chat, s, from, rest.join(":"), kind === "dmy");
      if (kind === "dc" || kind === "dcy") return deleteConversationFlow(chat, s, from, rest.join(":"), kind === "dcy");
      if (kind === "noop") return;
      return adminAction(cb, kind, rest.join(":"));
    }
    switch (k) {
      case "m":
        if (v === "menu") return menu(chat, s, from);
        if (v === "buy" || v === "buy2") return startBuy(chat, s, from, { change: v === "buy2" });
        if (v === "subs") return myVpn(chat, s, from);
        if (v === "cfg") return configFlow(chat, s, from);
        if (v === "help") return supportScreen(chat, s);
        if (v === "lang") return langScreen(chat, s);
        break;
      case "rg": {
        const [a, b] = v.split(":");
        if (a === "noop") return;
        if (a === "name" && s.step === "reg_name") { s.reg.name = [from.first_name, from.last_name].filter(Boolean).join(" ").trim().slice(0, 100); return regCountry(chat, s, from); }
        if (a === "cl" && s.reg) return regCountryList(chat, s, Number(b) || 0);
        if (a === "cy" && s.reg) { s.reg.country = b; return askEmail(chat, s); }
        if (a === "skip" && s.reg && s.step === "reg_email") { s.reg.email = ""; if (s.reg.fixEmail) { s.reg.fixEmail = false; return regSummary(chat, s); } return askPhone(chat, s); }
        if (a === "redo") return startReg(chat, s, from);
        if (a === "ok" && s.reg && s.step === "reg_confirm") return regFinish(chat, s, from);
        if (a === "mk" && s.reg && s.step === "reg_confirm") { s.reg.marketing = s.reg.marketing === false; return regSummary(chat, s); }
        return menu(chat, s, from);
      }
      case "pn": { // botón de pánico: «el VPN no me funciona»
        let r;
        try { r = await api.panic({ telegram_id: from.id, kind: v }); } catch (e) { console.error("[bot] pánico:", e.message); return send(chat, t(L, "error")); }
        return send(chat, `${t(L, r.duplicate ? "panicDup" : "panicSent")}\n\n${t(L, `dg_${r.diagnosis}`)}`, r.diagnosis === "expired" || r.diagnosis === "no_sub" || r.diagnosis === "traffic" ? [[btn(t(L, "kb_renew"), "m:buy")]] : undefined);
      }
      case "mk": { // «No recibir más promociones»
        try { await api.marketingOptOut(from.id); } catch (e) { console.error("[bot] baja de promociones:", e.message); return send(chat, t(L, "error")); }
        return send(chat, t(L, "promoOff"));
      }
      case "qr": return sendConfig(chat, s, from, v);
      case "vp": return myVpn(chat, s, from, { fresh: true });
      case "dv": return devicesScreen(chat, s, from, v);
      case "dx": return removeDevice(chat, s, from, v);
      case "gd": return guideScreen(chat, s, v);
      case "sp":
        if (v === "guide") return guideScreen(chat, s);
        if (v === "ct" && cfg.supportUrl) return contactSupport(chat, s, from);
        if (v === "msg") { const p = await profile(s, from); if (!p.registered) return send(chat, t(L, "msgNeedReg")); s.step = "msg"; return send(chat, t(L, "askMsg")); }
        break;
      case "l": if (norm(v)) { s.lang = v; return menu(chat, s, from); } break;
      case "c": s.country = v; return showPlans(chat, s, from);
      case "p": {
        const plan = s.cat && s.cat.plans.find((x) => x.id === v); if (!plan) return menu(chat, s, from);
        s.plan = v; s.step = "method";
        return send(chat, t(L, "stepMethod", { plan: plan.name, price: money(plan.price) }), [...s.cat.methods.map((m) => [btn(m.name, `y:${m.id}`)]), [btn(t(L, "backPlans"), "m:buy")]]);
      }
      case "y": if (!s.plan) return menu(chat, s, from); s.method = v; return afterMethod(chat, s, from);
      case "r":
        if (!s.method) return menu(chat, s, from);
        s.mode = v;
        if (v === "new") return createOrder(chat, s, from);
        if (s.subs.length === 1) { s.subId = s.subs[0].id; return createOrder(chat, s, from); }
        return send(chat, t(L, "chooseSub"), [...s.subs.map((x) => [btn(`${x.label || x.plan_name || x.id.slice(0, 6)} · ${day(x.expires_at)}`, `s:${x.id}`)]), backRow(L)]);
      case "s": if (!s.mode) return menu(chat, s, from); s.subId = v; return createOrder(chat, s, from);
      case "fq": {
        const { faq } = await api.faq(s.lang).catch(() => ({ faq: [] }));
        if (!faq.length) return send(chat, t(L, "faqNone"), [backRow(L)]);
        if (v === "list") return send(chat, t(L, "faqTitle"), [...faq.slice(0, 20).map((f, i) => [btn(`❓ ${f.q}`.slice(0, 60), `fq:${i}`)]), backRow(L)]);
        const f = faq[Number(v)]; if (!f) return menu(chat, s, from);
        return send(chat, `❓ ${f.q}\n\n${f.a}`, [[btn(t(L, "faqMore"), "fq:list")], backRow(L)]);
      }
      case "cp": s.step = "coupon"; return send(chat, t(L, "askCoupon"), [[btn(t(L, "backPlans"), "m:buy")]]);
      case "paid": s.orderId = v; s.step = "ref"; return send(chat, t(L, "sendRef"), [backRow(L)]);
      case "st": return orderStatus(chat, s, v);
      case "ln": {
        const { url } = await api.link(v, from.id);
        return send(chat, `${t(L, "linkIs")}\n${url}`, [backRow(L)]);
      }
    }
    return menu(chat, s, from);
  }

  async function onMessage(m) {
    if (!m.chat || m.chat.type !== "private" || !m.from || m.from.is_bot) return;
    const chat = m.chat.id, from = m.from, s = sess(chat, from), L = s.lang;
    const text = String(m.text || "").trim();
    if (/^\/id\b/.test(text)) return send(chat, WA ? `Tu número de WhatsApp: +${from.id}` : `Tu ID de Telegram: ${from.id}`);
    if (isAdmin(from.id)) {
      if (s.step === "rejreason" && s.rejId) {
        const id = s.rejId, mid = s.rejMsg; reset(s);
        const out = await api.adminReject(id, String(from.id), /^\/skip\b/.test(text) ? "" : text.slice(0, 200));
        if (mid) await tg.clearButtons(chat, mid);
        return send(chat, `❌ Pago rechazado${out.payment.client ? ": " + out.payment.client.name : ""}. Se avisó al cliente.`);
      }
      if (s.step === "csearch") { reset(s); return adminClients(chat, s, from, "all", 0, text.slice(0, 60)); }
      if (s.chat) return chatSend(chat, s, from, m, text);
      if (/^\/pendientes\b/.test(text)) return adminList(chat, from);
      if (/^\/admin\b/.test(text)) return adminMenu(chat, s, from);
    }
    // Viene del portal web («Regístrate con Telegram»): si ya está registrado, su enlace para crear la clave; si no, primero el registro.
    // Vincular Telegram/WhatsApp a su cuenta de mivpn (t.me/bot?start=link_XXXX o «VINCULAR link_XXXX» en WhatsApp).
    const lk = /^\/start\s+link_([A-Za-z0-9]{6,20})\b/.exec(text);
    if (lk) {
      let r = { ok: false, reason: "expired" };
      try { r = await api.linkContact(from.id, lk[1], from.username || ""); } catch { /* se informa como vencido */ }
      if (r.ok && r.lang) s.lang = r.lang;
      await send(chat, t(s.lang, r.ok ? "linkOk" : r.reason === "in_use" ? "linkInUse" : "linkExpired", { name: r.name || "" }));
      // Incentivo por vincular (panel → Clientes → ⚙ Datos obligatorios): a su VPN activa o a favor para la próxima compra.
      if (r.ok && r.bonus_days) await send(chat, t(s.lang, r.bonus_where === "subscription" ? "linkBonus" : "linkBonusLater", { days: r.bonus_days }));
      return r.ok ? menu(chat, s, from) : undefined;
    }
    // Enlace de invitación (t.me/bot?start=ref_CODIGO o «Hola ref_CODIGO» en WhatsApp).
    const refm = /^\/start\s+ref_([A-Za-z0-9]{4,12})\b/.exec(text);
    if (refm) {
      s.refCode = refm[1].toUpperCase();
      const p = await profile(s, from);
      if (p.registered) { try { const r = await api.refAttach(from.id, s.refCode); if (r.ok) await send(chat, t(s.lang, "refWelcome", { name: r.referrer || "" })); } catch { /* */ } delete s.refCode; }
      return menu(chat, s, from);
    }
    if (/^\/start\s+web\b/.test(text)) {
      const p = await profile(s, from);
      if (!p.registered) { s.afterReg = "web"; return startReg(chat, s, from); }
      await menu(chat, s, from);
      return webAccess(chat, s, from);
    }
    if (/^\/(start|menu)\b/.test(text)) return menu(chat, s, from);
    if (/^\/lang\b/.test(text)) return langScreen(chat, s);
    // Comandos del botón «Menú» de Telegram (/buy, /myvpn, /sos…): hacen lo mismo que los botones del teclado.
    const cmd = /^\/([a-z]+)(?:@\w+)?\s*$/.exec(text);
    if (cmd && CMD_KEYS[cmd[1]]) return runKey(CMD_KEYS[cmd[1]], chat, s, from);
    const key = labelMap.get(text);
    if (key) return runKey(key, chat, s, from);
    if (s.step === "msg") {
      reset(s);
      if (!text) return send(chat, t(L, "askMsg"));
      try { await api.message(from.id, text); } catch (e) { return send(chat, e.status === 429 ? t(L, "msgLimit") : e.status === 404 ? t(L, "msgNeedReg") : t(L, "error")); }
      return send(chat, t(L, "msgSent"));
    }
    if (s.step === "reg_name") {
      if (text.length < 2 || text.length > 100 || text.startsWith("/")) return send(chat, t(L, "badName"));
      s.reg.name = text; return regCountry(chat, s, from);
    }
    if (s.step === "reg_country" && text) return regCountrySearch(chat, s, text);
    if (s.step === "reg_email") {
      if (!EMAIL.test(text)) return send(chat, t(L, "badEmail"), [[btn(t(L, "skip"), "rg:skip:email")]]);
      s.reg.email = text.toLowerCase();
      if (s.reg.fixEmail) { s.reg.fixEmail = false; return regSummary(chat, s); } // corrigiendo un correo repetido: el resto ya está
      return askPhone(chat, s);
    }
    if (s.step === "reg_phone") {
      if (text === t(L, "skip")) { s.reg.phone = ""; return regSummary(chat, s); }
      const ph = String((m.contact && m.contact.phone_number) || text).replace(/[^\d+]/g, "");
      if (!PHONE.test(ph)) return send(chat, t(L, "badPhone"));
      s.reg.phone = ph.startsWith("+") ? ph : `+${ph}`; return regSummary(chat, s);
    }
    if (s.step === "coupon") {
      const code = text.trim().toUpperCase().slice(0, 24); s.step = "plan";
      try {
        const c = await api.checkCoupon(from.id, code, s.plan);
        s.coupon = { code: c.code, label: c.kind === "percent" ? `${c.value}%` : money({ amount: c.value, currency: c.currency }) };
        await send(chat, t(L, "couponOk", { code: c.code, off: s.coupon.label }));
      } catch (e) { await send(chat, t(L, "couponBad", { reason: (e.body && e.body.message) || code })); }
      return s.country ? showPlans(chat, s, from) : startBuy(chat, s, from);
    }
    if (s.step === "ref" && s.orderId) {
      let ref = text, evidence_msg;
      if ((m.photo || m.document) && hooks.proof) { // WhatsApp: el archivo se guarda como comprobante de la orden
        try { await hooks.proof(m, s.orderId); } catch (e) { return send(chat, e.status === 400 ? t(L, "refNeedText") : t(L, "error")); }
        ref = String(m.caption || "").trim() || "comprobante enviado por WhatsApp";
      } else if (m.photo || m.document) {
        if ((cfg.adminIds || []).length) { evidence_msg = { chat_id: chat, message_id: m.message_id }; ref = ref || "captura enviada por Telegram"; }
        else if (!ref) return send(chat, t(L, "refNeedText"));
      }
      if (!ref) return send(chat, t(L, "refNeedText"));
      await api.report(s.orderId, { reference: ref.slice(0, 200), evidence_msg });
      const id = s.orderId; reset(s);
      return send(chat, t(L, "refThanks"), [[btn(t(L, "status"), `st:${id}`)]]);
    }
    // Fuera de cualquier paso: si soporte tiene una conversación abierta con él, su mensaje (o foto, audio…) va a soporte.
    if (!s.step && (text || m.text === undefined)) {
      const copy_from = m.text === undefined ? { chat_id: chat, message_id: m.message_id } : null;
      try { await api.message(from.id, copy_from ? String(m.caption || "").trim() : text, { only_chat: true, copy_from, tg_msg: { chat_id: chat, message_id: m.message_id } }); return; }
      catch (e) { if (e.status === 429) return send(chat, t(L, "msgLimit")); if (e.status !== 409 && e.status !== 404) throw e; }
    }
    if (s.step === "country" && /^[A-Za-z]{2}$/.test(text)) {
      const code = text.toUpperCase();
      if (!(await allCountries()).some((c) => c.code === code)) return send(chat, t(L, "badCountry")); // código válido aunque aún no vendamos allí: se explica en la pantalla siguiente
      s.country = code; return showPlans(chat, s, from);
    }
    if (["plan", "method", "mode", "country"].includes(s.step)) return send(chat, t(L, "useButtons")); // a mitad de la compra no se pierde el progreso
    return menu(chat, s, from, t(L, "unknown"));
  }

  // Cada actualización se maneja aislada: un error nunca tumba el bot ni deja al cliente sin respuesta.
  async function handleUpdate(u) {
    const chat = (u.message && u.message.chat && u.message.chat.id) || (u.callback_query && u.callback_query.message && u.callback_query.message.chat.id);
    try {
      if (u.callback_query) return await onCallback(u.callback_query);
      if (u.message) return await onMessage(u.message);
    } catch (e) {
      console.error("[bot] error:", e.message);
      if (chat) { const s = sessions.get(chat); try { await tg.sendMessage(chat, t((s && s.lang) || "es", "error"), { rows: [[btn(t((s && s.lang) || "es", "back"), "m:menu")]] }); } catch { /* sin chat */ } }
    }
  }

  // Envía los avisos pendientes (vencimientos, pago entregado/rechazado) y confirma cada uno al backend.
  // Teclado de un cliente según su perfil (con «Cancelar comunicación» si está hablando con soporte).
  async function clientKb(to, lang) { const p = await profile({ lang }, { id: Number(to) }); return kbRows(lang, p, isAdmin(to)); }
  const ref = (to, r) => (r && r.message_id ? { chat_id: String(to), message_id: r.message_id } : r && r.wa_id ? { wa_id: r.wa_id } : null); // WhatsApp: su id (para ✓✓)

  // Aviso con el diseño de la marca (it.fmt, ver messaging/chat.js): imagen arriba, texto con formato, botones con
  // enlace (+ los propios del bot) y firma. Si Telegram no acepta el formato o la imagen, se manda lo más simple que funcione.
  async function sendFmt(it, extraRows = []) {
    const f = it.fmt;
    const rows = [...(f.buttons || []).map((b) => [{ text: String(b.text).slice(0, 60), url: b.url }]), ...extraRows];
    const parseMode = f.mode === "html" ? "HTML" : undefined;
    if (f.photo) {
      try {
        const res = await fetch(f.photo, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`imagen ${res.status}`);
        const type = res.headers.get("content-type") || "image/png", buf = Buffer.from(await res.arrayBuffer());
        const name = `imagen.${type.split("/")[1] || "png"}`;
        if (f.text.length <= 1000) return await tg.sendPhoto(it.to, buf, f.text, rows.length ? rows : undefined, { type, name, parseMode });
        await tg.sendPhoto(it.to, buf, "", undefined, { type, name });
      } catch (e) { console.error("[bot] imagen del aviso:", e.message); /* sigue solo con el texto */ }
    }
    try { return await tg.sendMessage(it.to, f.text, { rows: rows.length ? rows : undefined, parseMode }); }
    catch (e) { if (!parseMode || e.blocked || e.retryAfter) throw e; return tg.sendMessage(it.to, f.plain || f.text, { rows: rows.length ? rows : undefined }); }
  }

  // Envía los avisos pendientes (vencimientos, pagos, conversaciones…) y confirma cada uno al backend.
  async function pump() {
    const { items } = await api.claim(cfg.channel || "telegram", 20);
    let sent = 0;
    for (const it of items) {
      try {
        const L = norm(it.lang) || "es";
        let out = null; // mensaje entregado: en conversaciones se guarda para poder borrarlo luego
        if (it.kind === "tg_delete") { try { await tg.deleteMessage(it.to, it.del); } catch { /* más de 48 h o ya borrado */ } } // borrado pedido desde la web
        else if (it.kind === "admin_chat_closed") {
          // El cliente cerró: el admin sale del modo conversación y recupera su teclado normal.
          const as = sessions.get(Number(it.to)) || sessions.get(it.to);
          const was = as && as.chat && as.chat.clientId === it.client_id;
          if (was) delete as.chat;
          await tg.sendMessage(it.to, it.text, { rows: (it.actions || []).length ? [it.actions.map((a) => btn(a.text, a.data))] : undefined });
          if (was) await tg.sendMessage(it.to, "Vuelves al modo normal.", { keyboard: kbRows(as.lang || "es", as.prof || { registered: false, hasVpn: false }, true) });
        } else if (String(it.kind || "").startsWith("admin")) {
          const rows = (it.actions || []).length ? [(it.actions).map((a) => btn(a.text, a.data))] : undefined;
          let done = false;
          // Comprobante subido desde la web: se envía la imagen o el PDF con el aviso como pie y los botones.
          if (it.file) {
            try {
              const f = await api.paymentProof(it.file);
              const name = `comprobante-${String(it.file).slice(0, 8)}.${f.type === "application/pdf" ? "pdf" : f.type.split("/")[1] || "jpg"}`;
              out = ref(it.to, f.type === "application/pdf" ? await tg.sendDocument(it.to, f.buf, it.text, rows, { type: f.type, name }) : await tg.sendPhoto(it.to, f.buf, it.text, rows, { type: f.type, name }));
              done = true;
            } catch (e) { console.error("[bot] comprobante:", e.message); /* se manda solo el texto */ }
          }
          if (!done && it.copy_from) { try { out = ref(it.to, await tg.copyMessage(it.to, it.copy_from.chat_id, it.copy_from.message_id, it.text, rows)); done = true; } catch { /* el mensaje original ya no existe: se manda solo el texto */ } }
          if (!done) out = ref(it.to, await tg.sendMessage(it.to, it.text, { rows }));
        } else if (it.kind === "client_message") {
          out = ref(it.to, it.copy_from ? await tg.copyMessage(it.to, it.copy_from.chat_id, it.copy_from.message_id) : await tg.sendMessage(it.to, it.text)); // foto/audio/archivo del admin, o texto
          if (it.hint) await tg.sendMessage(it.to, t(L, "chatHint"), { keyboard: await clientKb(it.to, L) });
        } else if (it.kind === "client_chat_closed") await tg.sendMessage(it.to, t(L, "chatClosed"), { keyboard: await clientKb(it.to, L) });
        else if (it.kind === "portal_code") { if (it.text) await tg.sendMessage(it.to, t(L, "portalCode", { code: it.text, device: (it.meta && it.meta.device) || "—" })); } // vacío = ya se usó
        else if (["portal_login", "portal_locked", "portal_password"].includes(it.kind)) await tg.sendMessage(it.to, t(L, it.kind, { device: (it.meta && it.meta.device) || "—" }));
        else if (it.kind === "portal_access") { if (it.text) await tg.sendMessage(it.to, it.text, { rows: it.url ? [[{ text: t(L, "webBtnOpen"), url: it.url }]] : undefined }); } // datos de la cuenta web enviados por el admin (vacío = ya caducó)
        else if (it.kind === "plain" || it.kind === "notice") { if (it.fmt) await sendFmt(it); else await tg.sendMessage(it.to, it.text); } // prueba desde el panel / aviso de servicio (mantenimiento…)
        else if (it.kind === "promo") { const off = it.meta && it.meta.test ? [] : [[btn(t(L, "promoOffBtn"), "mk:off")]]; if (it.fmt) await sendFmt(it, off); else await tg.sendMessage(it.to, it.text, { rows: off.length ? off : undefined }); } // campaña
        else if (it.kind === "access") {
          // Acceso enviado desde el panel: los pasos y el enlace, y luego el QR con el enlace como pie.
          if (it.fmt) await sendFmt(it); else await tg.sendMessage(it.to, it.text);
          // Si solo falla la foto no se reintenta todo (el texto ya llegó y ya lleva el enlace).
          if (it.url) { try { await tg.sendPhoto(it.to, await QRCode.toBuffer(it.url, { width: 512, margin: 2 }), it.url); } catch (e) { console.error("[bot] QR de acceso:", e.message); } }
        }
        else if (it.fmt) await sendFmt(it, [[btn(t(L, "buy"), "m:buy")]]);
        else await tg.sendMessage(it.to, it.text, { rows: [[btn(t(L, "buy"), "m:buy")]] });
        await api.ack(it.id, { ok: true, sent: out }); sent++;
      }
      catch (e) {
        await api.ack(it.id, { ok: false, error: e.message, permanent: !!e.blocked }).catch(() => {});
        if (e.retryAfter) await new Promise((r) => setTimeout(r, Math.min(e.retryAfter, 30) * 1000));
      }
    }
    return sent;
  }

  return { handleUpdate, pump, sessions };
}
module.exports = { createBot };
