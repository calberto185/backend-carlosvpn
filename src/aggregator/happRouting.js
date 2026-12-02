// Perfil de ruteo para Happ, entregado en la cabecera "routing" de la suscripción.
//  - Con suscripción JSON (Xray JSON), Happ solo usa de aquí los archivos geo y el DNS del túnel;
//    las reglas viajan dentro del propio JSON (plantillas de Remnawave en infra-carlosvpn/remnawave).
//  - Con suscripción base64, Happ aplica además estas listas (Direct/Proxy/Block).
// Mismas listas que las plantillas: lo ruso directo, lo bloqueado en Rusia y el resto por el VPN.
const PROFILE = require("./happ-routing.json");

const WEEK_S = 7 * 24 * 3600;

// LastUpdated cambia una vez por semana: Happ vuelve a bajar los archivos geo sin hacerlo en cada actualización.
function happRoutingProfile(nowMs = Date.now()) {
  const week = Math.floor(nowMs / 1000 / WEEK_S) * WEEK_S;
  return { ...PROFILE, LastUpdated: String(week) };
}

function happRoutingHeader(nowMs = Date.now()) {
  const json = JSON.stringify(happRoutingProfile(nowMs));
  return `happ://routing/onadd/${Buffer.from(json, "utf8").toString("base64")}`;
}

const isHapp = (userAgent) => /happ/i.test(String(userAgent || ""));

module.exports = { happRoutingProfile, happRoutingHeader, isHapp };
