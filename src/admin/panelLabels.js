// Nombres legibles en Remnawave, para saber quién es quién en el panel.
//  - Usuarios nuevos: username «cv-<nombre>-<6 hex>» (p. ej. cv-pepe-perez-23f701). Rusos: transliterado.
//  - Todos (nuevos y viejos): la descripción lleva nombre, contacto, plan y tipo; y la etiqueta (tag) el tipo:
//    VENTA, CORTESIA, PRUEBA, COMPENSACION, REPOSICION, PROVISIONAL. El username de los ya creados no se cambia
//    (en Remnawave identifica al usuario; cambiarlo obligaría a recrearlo y perdería dispositivos y consumo).
//  - Se mantiene al día sola: al crear, al editar la ficha y en cada vuelta del ciclo (solo lo que cambió).
const crypto = require("crypto");
const { clientFor, resolveRwUser } = require("./remna");

const CYR = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya" };
function slug(name, max = 20) {
  const s = String(name || "").toLowerCase().split("").map((ch) => (CYR[ch] ?? ch)).join("")
    .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, max).replace(/-+$/g, "");
}
// Username para un usuario nuevo (3–36 caracteres, solo a-z 0-9 y guiones).
const username = (name) => { const s = slug(name); return `cv-${s ? s + "-" : ""}${crypto.randomBytes(3).toString("hex")}`; };

const TAGS = { sale: "VENTA", trial: "PRUEBA", courtesy: "CORTESIA", compensation: "COMPENSACION", replacement: "REPOSICION" };
function tagFor(sub) {
  if (sub.provisional) return "PROVISIONAL";
  if (sub.no_expiry || (sub.origin && sub.origin.reason === "courtesy")) return "CORTESIA";
  const r = sub.origin && sub.origin.reason;
  if (r && TAGS[r]) return TAGS[r];
  return "VENTA"; // las creadas al confirmar un pago no traen origin
}
const TAG_TEXT = { VENTA: "venta", PRUEBA: "prueba", CORTESIA: "cortesía", COMPENSACION: "compensación", REPOSICION: "reposición", PROVISIONAL: "provisional" };

function describe(sub, client, plan) {
  const name = (client && client.name) || sub.label || "sin cliente";
  const bits = [name];
  if (client) {
    if (client.telegram_username) bits.push(`@${client.telegram_username}`); else if (client.telegram_id) bits.push(`TG ${client.telegram_id}`);
    if (client.whatsapp) bits.push(client.whatsapp);
    if (client.email) bits.push(client.email);
    if (client.country) bits.push(client.country);
  }
  const tag = tagFor(sub);
  const planName = plan ? (plan.names && (plan.names.es || plan.names.en)) || plan.id : sub.plan_id || "";
  bits.push(`${planName ? planName + " · " : ""}${TAG_TEXT[tag]}${sub.no_expiry ? " ♾" : ""}`);
  bits.push(`#${String(sub.id).slice(0, 8)}`);
  return { description: bits.join(" · ").slice(0, 250), tag };
}

const noTag = new Set(); // paneles cuya versión no acepta «tag»: se manda solo la descripción
async function pushOne(db, cfg, sub, want, { fetchImpl } = {}) {
  const res = [];
  for (const acc of sub.accounts || []) {
    try {
      const { rw } = await clientFor(db, cfg, acc.panel_id, { fetchImpl });
      const u = await resolveRwUser(rw, acc);
      const ref = u.id != null ? { id: u.id } : { username: u.username };
      if (!noTag.has(acc.panel_id)) {
        try { await rw.updateUser({ ...ref, description: want.description, tag: want.tag }); res.push({ panel_id: acc.panel_id, ok: true }); continue; }
        catch (e) { if (!/tag/i.test(e.message)) throw e; noTag.add(acc.panel_id); }
      }
      await rw.updateUser({ ...ref, description: want.description });
      res.push({ panel_id: acc.panel_id, ok: true });
    } catch (e) { res.push({ panel_id: acc.panel_id, ok: false, error: e.message }); }
  }
  return res;
}

// Sincroniza una suscripción (o todas las vigentes si no se indica). Solo toca las que cambiaron.
async function sync(db, cfg, { subId = null, clientId = null, force = false, fetchImpl, limit = 300 } = {}) {
  let subs = subId ? [await db.collection("subscriptions").findOne({ id: subId })].filter(Boolean)
    : clientId ? await db.collection("subscriptions").find({ client_id: clientId }).toArray()
    : await db.collection("subscriptions").find({}).toArray();
  subs = subs.filter((s) => s.status !== "revoked" && !s.erased && (s.accounts || []).length);
  const clients = new Map(), plans = new Map();
  const out = { updated: 0, failed: 0, skipped: 0 };
  for (const s of subs) {
    if (out.updated + out.failed >= limit) break;
    if (s.client_id && !clients.has(s.client_id)) clients.set(s.client_id, await db.collection("clients").findOne({ id: s.client_id }));
    if (s.plan_id && !plans.has(s.plan_id)) plans.set(s.plan_id, await db.collection("plans").findOne({ id: s.plan_id }));
    const want = describe(s, clients.get(s.client_id), plans.get(s.plan_id));
    const hash = crypto.createHash("sha1").update(want.description + "|" + want.tag).digest("hex").slice(0, 16);
    if (!force && s.panel_label === hash) { out.skipped++; continue; }
    const r = await pushOne(db, cfg, s, want, { fetchImpl });
    if (r.every((x) => x.ok)) { await db.collection("subscriptions").updateOne({ id: s.id }, { $set: { panel_label: hash } }); out.updated++; } else out.failed++;
  }
  return out;
}
// Sin esperar (tras crear o editar): si falla, la próxima vuelta del ciclo lo reintenta.
const soon = (db, cfg, opts) => { setImmediate(() => sync(db, cfg, opts).catch((e) => console.error("[panel] nombres:", e.message))); };

module.exports = { username, slug, describe, tagFor, sync, soon };
