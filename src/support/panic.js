// Botón de pánico: «el VPN no me funciona». El cliente lo reporta en un toque (mivpn o bot) y el admin se entera al instante.
//  - Diagnóstico automático: muchas «caídas» son suscripciones vencidas, sin tráfico o con el límite de dispositivos lleno.
//    Eso se le dice al cliente en el momento (con qué hacer) y el admin lo ve marcado.
//  - Si varios clientes reportan en pocos minutos (o el mismo servidor), se avisa al admin de una posible caída general.
//  - Al resolverlo, el cliente recibe la respuesta por su canal.
const crypto = require("crypto");
const status = require("../admin/clientStatus");
const adminNotify = require("../notify/admin");
const { normalize } = require("../i18n");
const { emit } = require("../lib/events");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const col = (db) => db.collection("panic_reports");
const KINDS = ["nothing", "one_server", "slow", "drops", "app"];
const KIND_ES = { nothing: "No conecta ningún servidor", one_server: "Un servidor no funciona", slow: "Muy lento", drops: "Se corta", app: "La app da error" };
const DIAG_ES = { ok: "sin problemas en su cuenta (posible falla del servicio)", no_sub: "no tiene suscripción", expired: "suscripción vencida", suspended: "suscripción suspendida", traffic: "se acabó su tráfico", devices: "límite de dispositivos lleno" };
const SURGE_WINDOW = 15 * 60e3, REPEAT_MS = 10 * 60e3;
const RESOLVED = {
  es: "✅ Revisamos tu reporte: {msg}\nSi aún no conecta, actualiza la suscripción en tu app y vuelve a intentarlo.",
  en: "✅ We checked your report: {msg}\nIf it still doesn't connect, update the subscription in your app and try again.",
  ru: "✅ Мы проверили ваше обращение: {msg}\nЕсли всё ещё не подключается, обновите подписку в приложении и попробуйте снова.",
  zh: "✅ 我们已处理您的报告：{msg}\n如仍无法连接，请在应用中更新订阅后重试。",
  ar: "✅ راجعنا بلاغك: {msg}\nإذا لم يتصل بعد، حدّث الاشتراك في تطبيقك وحاول مجددًا.",
  hi: "✅ हमने आपकी रिपोर्ट देख ली: {msg}\nअगर अब भी कनेक्ट न हो, तो ऐप में सदस्यता अपडेट करके फिर कोशिश करें।",
  bn: "✅ আমরা আপনার রিপোর্ট দেখেছি: {msg}\nএখনও সংযোগ না হলে অ্যাপে সাবস্ক্রিপশন আপডেট করে আবার চেষ্টা করুন।",
};
const FIXED = { es: "ya está solucionado.", en: "it's fixed now.", ru: "всё исправлено.", zh: "问题已解决。", ar: "تم الحل.", hi: "समस्या हल हो गई है।", bn: "সমস্যার সমাধান হয়েছে।" };

// Qué le pasa a su cuenta (lo primero que se revisa).
function diagnose(st) {
  const subs = (st && st.subscriptions) || [];
  if (!subs.length) return "no_sub";
  const live = subs.filter((s) => s.status === "active" && (s.phase === "active" || s.phase === "grace"));
  if (!live.length) return subs.some((s) => s.status === "suspended" && s.phase !== "expired") && !subs.some((s) => s.phase === "expired") ? "suspended" : "expired";
  const l = live.map((s) => s.live).filter((x) => x && x.available);
  if (l.length && l.every((x) => x.limit_bytes > 0 && x.used_bytes >= x.limit_bytes)) return "traffic";
  if (l.length && l.every((x) => x.hwid_limit && x.devices && x.devices.length >= x.hwid_limit)) return "devices";
  return "ok";
}
const cardOf = (st) => { try { return status.supportCard(st, { title: "📋 Cuenta del cliente" }); } catch { return ""; } };
const who = (c) => [c.name, c.telegram_username ? `@${c.telegram_username}` : "", c.telegram_id ? `TG ${c.telegram_id}` : "", c.whatsapp ? `WA ${c.whatsapp}` : "", c.email].filter(Boolean).join(" · ");

async function report(db, cfg, client, b = {}, { via = "web", fetchImpl, now = Date.now() } = {}) {
  if (!client) throw err("Sin cliente", "NOT_FOUND");
  const kind = KINDS.includes(b.kind) ? b.kind : "nothing";
  const note = String(b.note || "").trim().slice(0, 500), app = String(b.app || "").trim().slice(0, 60);
  // Repetido en pocos minutos: se suma al mismo reporte (no se avisa dos veces).
  const recent = (await col(db).find({ client_id: client.id, state: "open" }).toArray()).find((r) => now - new Date(r.createdAt).getTime() < REPEAT_MS);
  if (recent) {
    await col(db).updateOne({ id: recent.id }, { $set: { repeats: Number(recent.repeats || 0) + 1, ...(note ? { note: `${recent.note ? recent.note + "\n" : ""}${note}`.slice(0, 1500) } : {}), updatedAt: new Date(now) } });
    return { id: recent.id, diagnosis: recent.diagnosis, duplicate: true };
  }
  let st = null;
  try { st = await status.clientStatus(db, cfg, client, { lang: normalize(client.lang) || "es", fetchImpl, fresh: true }); } catch (e) { console.error("[pánico] estado:", e.message); }
  const diagnosis = st ? diagnose(st) : "ok";
  const nodes = st ? [...new Set(st.subscriptions.map((s) => s.live && s.live.last_node).filter(Boolean))] : [];
  const node = String(b.node || "").trim().slice(0, 80) || nodes[0] || "";
  const doc = { id: crypto.randomUUID(), client_id: client.id, kind, node, app, note, via, diagnosis, state: "open", repeats: 0,
    last_online: st ? st.subscriptions.map((s) => s.live && s.live.online_at).filter(Boolean).sort().pop() || null : null, createdAt: new Date(now), updatedAt: new Date(now) };
  await col(db).insertOne(doc);
  emit("panic", { client_id: client.id, action: "new" });
  // Aviso inmediato al admin (Telegram / WhatsApp / correo)
  const text = [`🆘 VPN NO FUNCIONA — ${KIND_ES[kind]}`, `👤 ${who(client)}`, node ? `🖥 Servidor: ${node}` : "", app ? `📱 App: ${app}` : "", note ? `📝 ${note}` : "",
    `🔎 Diagnóstico: ${DIAG_ES[diagnosis]}`, doc.last_online ? `⏱ Última conexión: ${new Date(doc.last_online).toISOString().replace("T", " ").slice(0, 16)} UTC` : "", `🌐 Vía: ${via}`,
    "", cardOf(st)].filter((x) => x !== "").join("\n");
  try { await adminNotify.enqueueAlert(db, cfg, { key: `panic|${doc.id}`, text, subject: `🆘 VPN no funciona: ${client.name || ""}` }, { now }); } catch (e) { console.error("[pánico] aviso:", e.message); }
  // ¿Caída general? N clientes distintos (con la cuenta en regla) en 15 min, en total o en el mismo servidor.
  if (diagnosis === "ok") {
    const win = (await col(db).find({ state: "open" }).toArray()).filter((r) => r.diagnosis === "ok" && now - new Date(r.createdAt).getTime() < SURGE_WINDOW);
    const n = Number(cfg.panicSurge || 3);
    const byNode = node ? new Set(win.filter((r) => r.node === node).map((r) => r.client_id)).size : 0;
    const all = new Set(win.map((r) => r.client_id)).size;
    const slot = Math.floor(now / (30 * 60e3));
    if (byNode >= n) await adminNotify.enqueueAlert(db, cfg, { key: `panic-surge|${node}|${slot}`, text: `🚨 POSIBLE CAÍDA: ${byNode} clientes reportan fallas en «${node}» en los últimos 15 min. Revisa el nodo (y si está bloqueado desde Rusia).`, subject: `🚨 Posible caída: ${node}` }, { now }).catch(() => null);
    else if (all >= n) await adminNotify.enqueueAlert(db, cfg, { key: `panic-surge|all|${slot}`, text: `🚨 POSIBLE CAÍDA GENERAL: ${all} clientes reportan fallas en los últimos 15 min.`, subject: "🚨 Posible caída general" }, { now }).catch(() => null);
  }
  return { id: doc.id, diagnosis, duplicate: false };
}

async function list(db, { state = "", limit = 200 } = {}) {
  const rows = (await col(db).find(state ? { state } : {}).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit);
  const ids = [...new Set(rows.map((r) => r.client_id))];
  const cs = new Map((await Promise.all(ids.map((id) => db.collection("clients").findOne({ id })))).filter(Boolean).map((c) => [c.id, c]));
  return rows.map(({ _id, ...r }) => { const c = cs.get(r.client_id); return { ...r, client: c ? { id: c.id, name: c.name, telegram_username: c.telegram_username || "", whatsapp: c.whatsapp || "", email: c.email || "", country: c.country || "" } : null }; });
}
async function mine(db, clientId) { return (await col(db).find({ client_id: clientId }).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 10).map(({ _id, client_id, ...r }) => r); }

// Resolver (uno, o todos los abiertos de un servidor) y responder al cliente por su canal.
async function resolve(db, cfg, ids, { by = "", message = "", notify = true, now = Date.now() } = {}) {
  let n = 0;
  for (const id of ids) {
    const r = await col(db).findOne({ id });
    if (!r || r.state !== "open") continue;
    await col(db).updateOne({ id }, { $set: { state: "resolved", resolved_at: new Date(now), resolved_by: by, answer: String(message || "").slice(0, 500), updatedAt: new Date(now) } });
    n++;
    if (!notify) continue;
    const c = await db.collection("clients").findOne({ id: r.client_id });
    const t = c && adminNotify.clientTarget(cfg, c);
    if (!t) continue;
    const lang = normalize(c.lang) || cfg.defaultLocale || "es";
    const text = (RESOLVED[lang] || RESOLVED.en).replace("{msg}", String(message || "").trim() || FIXED[lang] || FIXED.en);
    try { await db.collection("outbox").insertOne({ id: crypto.randomUUID(), key: `panic-ok|${id}`, kind: "notice", k: 0, channel: t.channel, to: String(t.to), lang, subject: "", text, sub_id: null, client_id: c.id, state: "pending", attempts: 0, error: "", createdAt: new Date(now), updatedAt: new Date(now) }); emit("outbox", { channel: t.channel }); } catch (e) { if (e && e.code !== 11000) throw e; }
  }
  if (n) emit("panic", { action: "resolved" });
  return n;
}
async function openIds(db, { node } = {}) { return (await col(db).find({ state: "open" }).toArray()).filter((r) => !node || r.node === node).map((r) => r.id); }

module.exports = { KINDS, diagnose, report, list, mine, resolve, openIds };
