// Acceso a datos del agregador. `db` es un Db de MongoDB (o un doble con collection().findOne()).
const settings = require("./admin/settings");

function createRepo(db) {
  return {
    // Ajustes del panel (nombre de la suscripción, enlaces de los botones). Con caché corta.
    getSettings: () => settings.getGeneral(db),
    // Aviso de servicio activo para el dueño de la suscripción (se muestra en Happ en lugar del anuncio fijo).
    noticeFor: (sub, cfg) => require("./notices").announceFor(db, cfg, sub),
    async getByToken(token) {
      let sub = await db.collection("subscriptions").findOne({ sub_token: token });
      // Enlace anterior a una regeneración: responde "tu enlace cambió" (sin servidores) en vez de 404,
      // así la app del cliente borra los servidores viejos y le dice que pida el nuevo.
      if (!sub) {
        const old = await db.collection("subscriptions").findOne({ old_tokens: token });
        if (!old) return null;
        sub = { ...old, status: "revoked" };
      }
      const panels = {};
      for (const a of sub.accounts || []) {
        if (!panels[a.panel_id]) {
          const p = await db.collection("panels").findOne({ id: a.panel_id });
          if (p) panels[a.panel_id] = p;
        }
      }
      return { sub, panels };
    },
  };
}
module.exports = { createRepo };
