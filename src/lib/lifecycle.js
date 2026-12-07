// Ciclo de vida de una suscripción: vencimiento real + días de gracia.
//   - Para avisos y para el cliente, el vencimiento es expires_at.
//   - El servicio (enlace /s/<token> y usuario en el panel VPN) funciona hasta expires_at + gracia.
//   - Pasada la gracia, el sistema la suspende (suspended_reason: "expired") y se reactiva sola al pagar.
const DAY = 864e5;
// El acceso provisional (comprobante en revisión) no tiene gracia: vence a la hora exacta.
const graceMs = (cfg, sub) => (sub && sub.provisional ? 0 : Math.max(0, Number((cfg && cfg.graceDays) || 0)) * DAY);
const panelExpiry = (cfg, expiresIso, sub) => new Date(new Date(expiresIso).getTime() + graceMs(cfg, sub)).toISOString();

// "active" (vigente) | "grace" (vencida, aún con servicio) | "expired" (pasó la gracia, pendiente de suspender)
// | "suspended" | "revoked"
function phase(cfg, sub, now = Date.now()) {
  if (sub.status === "revoked") return "revoked";
  if (sub.status === "suspended") return "suspended";
  const exp = sub.expires_at ? new Date(sub.expires_at).getTime() : 0;
  if (!exp) return "active";
  if (now > exp + graceMs(cfg, sub)) return "expired";
  return now > exp ? "grace" : "active";
}

module.exports = { DAY, graceMs, panelExpiry, phase };
