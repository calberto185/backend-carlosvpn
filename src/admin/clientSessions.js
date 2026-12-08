// Sesiones de los clientes en mivpn y control en tiempo real desde el panel:
//  - ver quién tiene sesión abierta (dispositivo, IP, desde cuándo, última actividad);
//  - cerrar una sesión, todas las de un cliente o las de todos los clientes;
//  - bloquear / suspender / reactivar al cliente con efecto inmediato en mivpn y en su VPN.
// El cierre es instantáneo: se borra la sesión y se avisa por WebSocket a la pestaña abierta, que vuelve al inicio de sesión.
const portal = require("../portal/service");
const remna = require("./remna");
const ops = require("./ops");
const { emit } = require("../lib/events");

const ONLINE_MS = 5 * 60e3; // «en línea»: usó mivpn en los últimos 5 minutos (la sesión se refresca cada minuto de uso)
const sid = (s) => String(s.token_hash).slice(0, 16);
const alive = (s, now) => new Date(s.expires_at).getTime() > now && now - new Date(s.last_seen).getTime() <= portal.SESSION_IDLE_MS;
const kick = (clientId, ref = "") => { try { emit("session", { client_id: clientId, action: "kick", ref }); } catch { /* sin tiempo real: la sesión ya no vale igual */ } };

async function sessions(db, clientId, { now = Date.now() } = {}) {
  const rows = (await db.collection("portal_sessions").find({ client_id: clientId }).toArray()).filter((s) => alive(s, now));
  return rows.sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen)).map((s) => ({
    id: sid(s), device: portal.deviceLabel(s.ua), ip: s.ip || "", created_at: s.createdAt, last_seen: s.last_seen, online: now - new Date(s.last_seen).getTime() <= ONLINE_MS }));
}
// Resumen para la lista de clientes: { client_id: { sessions, online, last_seen } }.
async function overview(db, { now = Date.now() } = {}) {
  const out = {};
  for (const s of await db.collection("portal_sessions").find({}).toArray()) {
    if (!alive(s, now)) continue;
    const o = out[s.client_id] || (out[s.client_id] = { sessions: 0, online: false, last_seen: null });
    o.sessions++;
    if (now - new Date(s.last_seen).getTime() <= ONLINE_MS) o.online = true;
    if (!o.last_seen || new Date(s.last_seen) > new Date(o.last_seen)) o.last_seen = s.last_seen;
  }
  return out;
}

async function closeOne(db, clientId, id) {
  const s = (await db.collection("portal_sessions").find({ client_id: clientId }).toArray()).find((x) => sid(x) === id);
  if (!s) throw Object.assign(new Error("Esa sesión ya no existe"), { code: "NOT_FOUND" });
  await db.collection("portal_sessions").deleteOne({ token_hash: s.token_hash });
  kick(clientId, id);
  return 1;
}
// Todas las de un cliente (y sus dispositivos de confianza: la próxima vez pedirá código).
async function closeClient(db, clientId) {
  const c = await db.collection("clients").findOne({ id: clientId });
  if (!c) throw Object.assign(new Error("No existe ese cliente"), { code: "NOT_FOUND" });
  const n = (await db.collection("portal_sessions").find({ client_id: clientId }).toArray()).length;
  if (c.portal) await portal.revokeAll(db, c); else await db.collection("portal_sessions").deleteMany({ client_id: clientId });
  kick(clientId);
  return n;
}
// Todas las de todos los clientes (incidente de seguridad, cambio importante…).
async function closeAll(db) {
  const all = await db.collection("portal_sessions").find({}).toArray();
  const ids = [...new Set(all.map((s) => s.client_id))];
  await db.collection("portal_sessions").deleteMany({});
  for (const id of ids) kick(id);
  return { sessions: all.length, clients: ids.length };
}

// Bloquear / suspender / reactivar con efecto en la VPN.
//  suspendido: la VPN se pausa; puede entrar a mivpn (para pagar o escribir a soporte).
//  bloqueado:  la VPN se pausa y no puede entrar a mivpn; se cierran sus sesiones al instante.
//  activo:     se reanudan las suscripciones que se pausaron por esto (las vencidas siguen su curso normal).
const BY_STATE = { suspendido: "client_suspended", bloqueado: "client_blocked" };
async function applyState(db, cfg, clientId, prevState, nextState, { fetchImpl, now = Date.now() } = {}) {
  if (prevState === nextState) return { suspended: [], resumed: [], sessions: 0 };
  const subs = await db.collection("subscriptions").find({ client_id: clientId }).toArray();
  const out = { suspended: [], resumed: [], sessions: 0, panel_failed: 0 };
  const reason = BY_STATE[nextState];
  if (reason) {
    for (const s of subs) {
      if (s.status === "active") {
        await ops.setStatusById(db, s.id, "suspended", reason);
        const r = await remna.propagate(db, cfg, s, "suspend", {}, { fetchImpl });
        out.panel_failed += r.filter((x) => !x.ok && !x.skipped).length;
        out.suspended.push(s.id);
      } else if (s.status === "suspended" && Object.values(BY_STATE).includes(s.suspended_reason)) {
        await db.collection("subscriptions").updateOne({ id: s.id }, { $set: { suspended_reason: reason } }); // de suspendido a bloqueado (o al revés)
      }
    }
    if (nextState === "bloqueado") out.sessions = await closeClient(db, clientId);
  } else if (nextState === "activo" || nextState === "pendiente") {
    for (const s of subs) {
      if (s.status !== "suspended" || !Object.values(BY_STATE).includes(s.suspended_reason)) continue;
      if (new Date(s.expires_at).getTime() <= now) { // venció mientras estaba pausada: queda como vencida (se reactiva al pagar)
        await db.collection("subscriptions").updateOne({ id: s.id }, { $set: { suspended_reason: "expired" } });
        continue;
      }
      await ops.setStatusById(db, s.id, "active");
      const r = await remna.propagate(db, cfg, s, "resume", {}, { fetchImpl });
      out.panel_failed += r.filter((x) => !x.ok && !x.skipped).length;
      out.resumed.push(s.id);
    }
  }
  return out;
}

module.exports = { sessions, overview, closeOne, closeClient, closeAll, applyState, ONLINE_MS };
