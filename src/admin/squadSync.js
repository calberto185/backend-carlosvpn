// Squads del servidor → usuarios que YA existen en Remnawave.
// En el panel (Servidores → Editar) se eligen los squads «para los clientes nuevos». Al cambiarlos, también se aplican
// a los clientes que ya tienen cuenta en ese servidor: los squads AÑADIDOS se agregan y los QUITADOS se retiran.
// Los squads que alguien puso a mano en Remnawave a un usuario concreto (y que no están en la lista del servidor) se respetan.
// Solo se tocan usuarios de nuestras suscripciones vigentes (no revocadas) de ese servidor.
const { clientFor } = require("./remna");

const uuidOf = (x) => (x && typeof x === "object" ? x.uuid : x);
const squadsOf = (u) => (u.activeInternalSquads || u.internalSquads || []).map(uuidOf).filter(Boolean);
const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// added/removed: listas de UUID. Sin ellas = asegura que todos tengan los squads actuales del servidor (no quita nada).
async function syncSquads(db, cfg, panelId, { added = null, removed = [], fetchImpl } = {}) {
  const panel = await db.collection("panels").findOne({ id: panelId });
  if (!panel) throw Object.assign(new Error(`No existe el servidor "${panelId}"`), { code: "NOT_FOUND" });
  const add = added == null ? panel.squad_uuids || [] : added;
  const out = { panel_id: panelId, users: 0, updated: 0, unchanged: 0, missing: 0, failed: 0, errors: [] };
  if (!add.length && !removed.length) return out;
  const { rw } = await clientFor(db, cfg, panelId, { fetchImpl });
  // Todos los usuarios del panel de una vez (por páginas), indexados por username y shortUuid.
  const byName = new Map(), byShort = new Map();
  for (let start = 0; start < 20000;) {
    const page = await rw.listUsers(start, 500);
    const list = (page && (page.users || (Array.isArray(page) ? page : []))) || [];
    for (const u of list) { if (u.username) byName.set(u.username, u); if (u.shortUuid) byShort.set(u.shortUuid, u); }
    start += list.length;
    if (!list.length || list.length < 500 || (page && page.total != null && start >= page.total)) break;
  }
  const subs = (await db.collection("subscriptions").find({}).toArray()).filter((s) => s.status !== "revoked" && !s.erased);
  for (const s of subs) {
    for (const acc of (s.accounts || []).filter((a) => a.panel_id === panelId)) {
      out.users++;
      const u = (acc.rw_username && byName.get(acc.rw_username)) || byShort.get(acc.short_uuid);
      if (!u) { out.missing++; continue; }
      const cur = squadsOf(u);
      const next = [...new Set([...cur.filter((x) => !removed.includes(x)), ...add])];
      if (same(cur, next)) { out.unchanged++; continue; }
      try {
        await rw.updateUser({ ...(u.id != null ? { id: u.id } : { username: u.username }), activeInternalSquads: next });
        out.updated++;
      } catch (e) { out.failed++; if (out.errors.length < 5) out.errors.push(`${u.username}: ${e.message}`); }
    }
  }
  return out;
}

module.exports = { syncSquads };
