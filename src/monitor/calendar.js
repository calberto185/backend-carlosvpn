// Agenda del panel: renovaciones (tokens, claves, dominios), comprobaciones pendientes y tareas.
// Cada evento puede avisar a los admins N días antes (por Telegram, WhatsApp y correo, como las alertas).
// Visibilidad de cada evento: "private" (solo quien lo creó), "roles" (los roles elegidos + quien lo creó) o "shared"
// (todos los que tienen acceso a la Agenda). Los eventos antiguos sin visibilidad quedan como "solo administradores".
const crypto = require("crypto");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const CATEGORIES = ["renewal", "check", "task", "other"];
const VISIBILITY = ["private", "roles", "shared"];
const LEGACY = { visibility: "roles", roles: ["admin"] };
const vis = (e) => (VISIBILITY.includes(e.visibility) ? { visibility: e.visibility, roles: e.roles || [] } : LEGACY);
// ¿Puede este usuario ver el evento? Sin usuario = el propio sistema (avisos, pruebas): ve todo.
function canSee(e, user) {
  if (!user) return true;
  if (e.by && e.by === user.id) return true;
  const v = vis(e);
  return v.visibility === "shared" || (v.visibility === "roles" && v.roles.includes(user.role));
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const col = (db) => db.collection("calendar_events");
const today = (now = Date.now()) => new Date(now - 5 * 3600e3).toISOString().slice(0, 10); // día en Lima (UTC-5)
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400e3);

// Lo que ya teníamos pendiente al crear la agenda (se carga una sola vez; luego se edita o borra libremente).
const SEED = [
  { key: "godaddy-pat", date: "2027-12-05", category: "renewal", remind: [30, 7, 1], title: "Renovar el token de GoDaddy (DNS)",
    notes: "Vence el token personal de GoDaddy que usa /usr/local/sbin/ip-flotante para mover los registros A cuando cambia la IP flotante. Crea uno nuevo en developer.godaddy.com (permisos domains.domain:read y domains.dns:update) y ponlo en /etc/carlosvpn/ip-flotante.conf (GODADDY_TOKEN). Prueba: sudo ip-flotante estado." },
  { key: "brevo-smtp", date: "2027-12-05", category: "renewal", remind: [30, 7, 1], title: "Renovar la clave SMTP de Brevo",
    notes: "Brevo → SMTP y API → genera una clave SMTP nueva (restringida a la IP del VPS) y pégala en el panel → Comunicación → Correo. Envía un correo de prueba." },
  { key: "wa-graph-version", date: "2028-07-29", category: "renewal", remind: [60, 14], title: "API de WhatsApp: deja de funcionar la versión v25.0",
    notes: "Solo si usas la API oficial de Meta. En el panel → Comunicación → WhatsApp cambia la «Versión de la API» por la vigente (developers.facebook.com → Graph API changelog)." },
  { key: "tg-sin-conexion", date: "2026-12-07", category: "task", remind: [0], title: "Revisar los «sin conexión» del bot de Telegram",
    notes: "En el VPS: docker compose logs --since 24h bot-telegram | grep -c \"sin conexión\". De 0 a 5 es normal; decenas indican un problema de red con api.telegram.org." },
  { key: "restore-test", category: "check", title: "Probar restaurar una copia de seguridad (R2)", notes: "Restaurar la última copia cifrada en un Mongo temporal (sin tocar producción) y comprobar que está completa." },
  { key: "russia-dns", category: "check", title: "Prueba desde Rusia: dominios en la IP flotante", notes: "Comprobar que vpn, mivpn, vpnshop y panelvpn (.carlosvm.me) responden en 145.225.95.89 desde Rusia (check-host.net)." },
  { key: "exit-node", category: "check", title: "Probar el nodo de salida con un usuario ruso", notes: "Conectar con un cliente real en Rusia y verificar que sale por la IP correcta." },
  { key: "e2e-purchase", category: "check", title: "Compra completa de prueba", notes: "Tienda → pago → comprobante → confirmación del admin → el cliente recibe el enlace y se conecta con la app." },
  { key: "whatsapp-qr", category: "task", title: "Activar el bot de WhatsApp (chip nuevo)", notes: "Panel → Comunicación → WhatsApp: activar, modo QR, número de admin, guardar y escanear el QR con el teléfono del bot." },
  { key: "env-secrets", category: "task", title: "Pasar el token de Telegram y la clave SMTP al panel", notes: "Pegarlos en el panel (Telegram y Correo), probar, y luego borrar TELEGRAM_BOT_TOKEN y SMTP_PASS del .env del VPS." },
  { key: "domains", category: "task", title: "Anotar en la agenda la renovación de los dominios", notes: "carlosvm.me, carlosvm.xyz, vimacositas.shop y laesquinita.shop: mira en GoDaddy la fecha de vencimiento de cada uno y crea un evento de renovación." },
];

function clean(b, cur = {}) {
  const out = {};
  if (b.title !== undefined || !cur.title) { const v = String(b.title || "").trim(); if (!v || v.length > 120) throw err("Título obligatorio (máx. 120)"); out.title = v; }
  if (b.date !== undefined) { const v = b.date ? String(b.date).slice(0, 10) : null; if (v && (!DATE.test(v) || Number.isNaN(Date.parse(v)))) throw err("Fecha inválida (AAAA-MM-DD)"); out.date = v; }
  if (b.notes !== undefined) { const v = String(b.notes || "").trim(); if (v.length > 2000) throw err("Notas: máx. 2000 caracteres"); out.notes = v; }
  if (b.category !== undefined) { if (!CATEGORIES.includes(b.category)) throw err("Categoría inválida"); out.category = b.category; }
  if (b.remind !== undefined) {
    const list = (Array.isArray(b.remind) ? b.remind : String(b.remind).split(/[\s,;]+/)).filter((x) => x !== "" && x !== null).map(Number);
    if (list.some((n) => !Number.isInteger(n) || n < 0 || n > 365) || list.length > 6) throw err("Avisos: días antes, de 0 a 365 (máx. 6)");
    out.remind = [...new Set(list)].sort((a, b2) => b2 - a);
  }
  if (b.done !== undefined) out.done = b.done === true;
  if (b.visibility !== undefined) {
    if (!VISIBILITY.includes(b.visibility)) throw err("Visibilidad inválida");
    out.visibility = b.visibility;
    const roles = b.visibility === "roles" ? [...new Set((Array.isArray(b.roles) ? b.roles : []).map((x) => String(x).toLowerCase()))].filter((x) => /^[a-z0-9_]{1,32}$/.test(x)).slice(0, 20) : [];
    if (b.visibility === "roles" && !roles.length) throw err("Elige al menos un rol que pueda ver el evento");
    out.roles = roles;
  }
  return out;
}
const view = (e) => ({ id: e.id, ...vis(e), owner: e.by || null, title: e.title, date: e.date || null, notes: e.notes || "", category: e.category || "other", remind: e.remind || [], done: !!e.done, done_at: e.done_at || null, seed: e.seed_key || null, createdAt: e.createdAt, updatedAt: e.updatedAt });

async function list(db, user = null) {
  const rows = (await col(db).find({}).toArray()).filter((e) => canSee(e, user));
  return rows.map(view).sort((a, b) => (a.date || "9999") < (b.date || "9999") ? -1 : (a.date || "9999") > (b.date || "9999") ? 1 : String(a.title).localeCompare(String(b.title)));
}
async function create(db, b, { by = null, now = Date.now() } = {}) {
  const v = clean(b || {});
  if (!v.visibility) Object.assign(v, by ? { visibility: "private", roles: [] } : { ...LEGACY }); // sin usuario (sistema): solo admins
  const doc = { id: crypto.randomUUID(), date: null, notes: "", category: "other", remind: [], done: false, done_at: null, reminded: [], ...v, by, createdAt: new Date(now), updatedAt: new Date(now) };
  await col(db).insertOne(doc);
  return view(doc);
}
// user: quien edita (null = sistema). manage: puede cambiar la visibilidad de eventos ajenos (admin).
async function update(db, id, b, { now = Date.now(), user = null, manage = false } = {}) {
  const cur = await col(db).findOne({ id });
  if (!cur || !canSee(cur, user)) throw err("No existe ese evento", "NOT_FOUND");
  const v = clean(b || {}, cur);
  if (v.visibility !== undefined && user && !manage && cur.by !== user.id) {
    const same = v.visibility === vis(cur).visibility && JSON.stringify(v.roles) === JSON.stringify(vis(cur).roles);
    if (!same) throw err("Solo quien creó el evento (o un administrador) puede cambiar quién lo ve");
    delete v.visibility; delete v.roles;
  }
  if (v.done !== undefined) v.done_at = v.done ? new Date(now) : null;
  if (v.date !== undefined && v.date !== cur.date) v.reminded = []; // fecha nueva: los avisos vuelven a salir
  await col(db).updateOne({ id }, { $set: { ...v, updatedAt: new Date(now) } });
  return view(await col(db).findOne({ id }));
}
async function remove(db, id, { user = null } = {}) {
  const cur = await col(db).findOne({ id });
  if (!cur || !canSee(cur, user)) throw err("No existe ese evento", "NOT_FOUND");
  await col(db).deleteOne({ id });
}
// Carga los eventos iniciales una sola vez (si luego se borran, no vuelven).
async function seed(db, { now = Date.now() } = {}) {
  // Eventos anteriores a la visibilidad: quedan como "solo administradores" (se puede cambiar en cada evento).
  for (const e of await col(db).find({}).toArray()) if (!VISIBILITY.includes(e.visibility)) await col(db).updateOne({ id: e.id }, { $set: { ...LEGACY } });
  const s = db.collection("settings");
  if (await s.findOne({ id: "calendar" })) return 0;
  let n = 0;
  for (const e of SEED) {
    if (await col(db).findOne({ seed_key: e.key })) continue;
    const { key, ...rest } = e;
    await col(db).insertOne({ id: crypto.randomUUID(), date: null, remind: [], done: false, done_at: null, reminded: [], ...rest, ...LEGACY, seed_key: key, by: "sistema", createdAt: new Date(now), updatedAt: new Date(now) });
    n++;
  }
  await s.insertOne({ id: "calendar", seeded_at: new Date(now) });
  return n;
}

// Avisos que tocan hoy: «faltan N días» (y el mismo día con 0). Si el servidor estuvo apagado ese día, sale al volver
// mientras la fecha no haya pasado. Devuelve [{ event, days }] y los marca como enviados.
// Los avisos llegan a los canales de los administradores: un evento privado de otro usuario (o de roles sin admin)
// no se avisa por ahí, para no revelarlo; se ve igual en su Agenda.
async function due(db, { now = Date.now() } = {}) {
  const t = today(now), out = [];
  const admins = new Map((await db.collection("users").find({}).toArray()).map((u) => [u.id, u.role]));
  for (const e of await col(db).find({ done: false }).toArray()) {
    if (!e.date) continue;
    if (!canSee(e, { id: e.by && admins.get(e.by) === "admin" ? e.by : "__", role: "admin" })) continue;
    const left = daysBetween(t, e.date);
    if (left < 0) continue;
    const sent = new Set(e.reminded || []);
    const hit = (e.remind || []).filter((d) => left <= d && !sent.has(`${e.date}|${d}`));
    if (!hit.length) continue;
    for (const d of hit) sent.add(`${e.date}|${d}`); // varios avisos atrasados: sale uno solo
    await col(db).updateOne({ id: e.id }, { $set: { reminded: [...sent] } });
    out.push({ event: view(e), days: left });
  }
  return out;
}

module.exports = { list, create, update, remove, seed, due, today, daysBetween, canSee, SEED, CATEGORIES, VISIBILITY };
