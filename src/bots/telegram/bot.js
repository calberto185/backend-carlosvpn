// Lógica del bot de Telegram. Recibe `tg` y `api` por parámetro para poder probarla sin red.
const { t, norm, LANGS } = require("./strings");

const TTL_MS = 24 * 3600e3;
const money = (p) => `${Number(p.amount).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${p.currency}`;
const day = (iso) => String(iso || "").slice(0, 10);

function createBot({ tg, api, cfg }) {
  const sessions = new Map(); // chat_id -> estado de la conversación (en memoria; si se reinicia, el cliente vuelve al menú)
  const brand = (lang) => (lang === "ru" ? cfg.brandNameRu : cfg.brandName) || "Carlos VPN";
  const sess = (chat, from) => {
    let s = sessions.get(chat);
    if (!s || Date.now() - s.ts > TTL_MS) { s = { lang: norm(from && from.language_code) || cfg.defaultLang || "es", ts: Date.now() }; sessions.set(chat, s); }
    s.ts = Date.now(); return s;
  };
  const reset = (s) => { for (const k of Object.keys(s)) if (!["lang", "ts", "country"].includes(k)) delete s[k]; };
  const btn = (text, data) => ({ text, callback_data: data });
  const menuRows = (L) => [[btn(t(L, "buy"), "m:buy")], [btn(t(L, "subs"), "m:subs")], [btn(t(L, "help"), "m:help"), btn(t(L, "lang"), "m:lang")]];
  const backRow = (L) => [btn(t(L, "back"), "m:menu")];
  const send = (chat, text, rows) => tg.sendMessage(chat, text, { rows });

  const menu = (chat, s) => { reset(s); return send(chat, t(s.lang, "welcome", { brand: brand(s.lang) }), menuRows(s.lang)); };

  async function showCountries(chat, s) {
    s.step = "country";
    const { countries } = await api.countries();
    s.countryList = new Set(countries.map((c) => c.code));
    const shown = countries.slice(0, 24), rows = [];
    for (let i = 0; i < shown.length; i += 3) rows.push(shown.slice(i, i + 3).map((c) => btn(`${c.name}`, `c:${c.code}`)));
    rows.push(backRow(s.lang));
    return send(chat, t(s.lang, "chooseCountry"), rows);
  }

  async function showPlans(chat, s, from) {
    const cat = await api.catalog(s.country, s.lang);
    if (!cat.plans.length) { s.step = null; return send(chat, t(s.lang, "noPlans"), [[btn(t(s.lang, "back"), "m:menu")]]); }
    s.cat = cat; s.step = "plan";
    const rows = cat.plans.map((p) => [btn(`${p.name} — ${money(p.price)}`, `p:${p.id}`)]);
    rows.push([btn(`🌍 ${cat.country.name}`, "m:buy2")], backRow(s.lang));
    return send(chat, t(s.lang, "choosePlan"), rows);
  }

  async function createOrder(chat, s, from) {
    const body = { plan_id: s.plan, country: s.country, method_id: s.method, lang: s.lang, source: "telegram", client: { name: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "Telegram", telegram_id: from.id } };
    if (s.mode && s.mode !== "new") { body.renew_mode = s.mode; body.subscription_id = s.subId; } else if (s.mode === "new") body.renew_mode = "new";
    const { order } = await api.createOrder(body);
    s.orderId = order.id; s.step = null;
    const L = s.lang, lines = [t(L, "orderTitle"), `${t(L, "amount")}: ${money({ amount: order.amount, currency: order.currency })}`, `${t(L, "method")}: ${order.method.name}`];
    for (const [k, v] of Object.entries(order.method.details || {})) if (v) lines.push(`${k}: ${v}`);
    if (order.method.instructions) lines.push("", order.method.instructions);
    if (order.expires_at) lines.push("", `${t(L, "orderExpires")}: ${day(order.expires_at)}`);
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
    switch (k) {
      case "m":
        if (v === "menu") return menu(chat, s);
        if (v === "buy" || v === "buy2") {
          reset(s); if (v === "buy2") delete s.country;
          if (!s.country) { try { const { client } = await api.subscriptions(from.id, L); if (client && client.country) s.country = client.country; } catch { /* sin cliente */ } }
          return s.country ? showPlans(chat, s, from) : showCountries(chat, s);
        }
        if (v === "subs") return mySubs(chat, s, from);
        if (v === "help") return send(chat, t(L, "helpText", { support: cfg.supportUrl ? `: ${cfg.supportUrl}` : "" }), [backRow(L)]);
        if (v === "lang") return send(chat, t(L, "chooseLang"), [LANGS.map((l) => btn(l.toUpperCase(), `l:${l}`))]);
        break;
      case "l": if (norm(v)) { s.lang = v; return menu(chat, s); } break;
      case "c": s.country = v; return showPlans(chat, s, from);
      case "p": {
        const plan = s.cat && s.cat.plans.find((x) => x.id === v); if (!plan) return menu(chat, s);
        s.plan = v; s.step = "method";
        return send(chat, t(L, "chooseMethod"), [...s.cat.methods.map((m) => [btn(m.name, `y:${m.id}`)]), backRow(L)]);
      }
      case "y": if (!s.plan) return menu(chat, s); s.method = v; return afterMethod(chat, s, from);
      case "r":
        if (!s.method) return menu(chat, s);
        s.mode = v;
        if (v === "new") return createOrder(chat, s, from);
        if (s.subs.length === 1) { s.subId = s.subs[0].id; return createOrder(chat, s, from); }
        return send(chat, t(L, "chooseSub"), [...s.subs.map((x) => [btn(`${x.label || x.plan_name || x.id.slice(0, 6)} · ${day(x.expires_at)}`, `s:${x.id}`)]), backRow(L)]);
      case "s": if (!s.mode) return menu(chat, s); s.subId = v; return createOrder(chat, s, from);
      case "paid": s.orderId = v; s.step = "ref"; return send(chat, t(L, "sendRef"), [backRow(L)]);
      case "st": return orderStatus(chat, s, v);
      case "ln": {
        const { url } = await api.link(v, from.id);
        return send(chat, `${t(L, "linkIs")}\n${url}`, [backRow(L)]);
      }
    }
    return menu(chat, s);
  }

  async function onMessage(m) {
    if (!m.chat || m.chat.type !== "private" || !m.from || m.from.is_bot) return;
    const chat = m.chat.id, s = sess(chat, m.from), L = s.lang;
    const text = String(m.text || "").trim();
    if (/^\/(start|menu)\b/.test(text)) return menu(chat, s);
    if (/^\/lang\b/.test(text)) return send(chat, t(L, "chooseLang"), [LANGS.map((l) => btn(l.toUpperCase(), `l:${l}`))]);
    if (s.step === "ref" && s.orderId) {
      let ref = text;
      if (m.photo || m.document) {
        if (cfg.adminChatId) { try { await tg.copyMessage(cfg.adminChatId, chat, m.message_id, `Orden ${s.orderId} · ${m.from.id}`); } catch { /* el admin no recibió la copia */ } ref = ref || "captura enviada por Telegram"; }
        else if (!ref) return send(chat, t(L, "refNeedText"));
      }
      if (!ref) return send(chat, t(L, "refNeedText"));
      await api.report(s.orderId, { reference: ref.slice(0, 200) });
      const id = s.orderId; reset(s);
      return send(chat, t(L, "refThanks"), [[btn(t(L, "status"), `st:${id}`)], backRow(L)]);
    }
    if (s.step === "country" && /^[A-Za-z]{2}$/.test(text)) {
      const code = text.toUpperCase();
      if (s.countryList && !s.countryList.has(code)) return send(chat, t(L, "badCountry"));
      s.country = code; return showPlans(chat, s, m.from);
    }
    return send(chat, t(L, "unknown"), menuRows(L));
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
  async function pump() {
    const { items } = await api.claim("telegram", 20);
    let sent = 0;
    for (const it of items) {
      try { await tg.sendMessage(it.to, it.text, { rows: [[btn(t(norm(it.lang) || "es", "buy"), "m:buy")]] }); await api.ack(it.id, { ok: true }); sent++; }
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
