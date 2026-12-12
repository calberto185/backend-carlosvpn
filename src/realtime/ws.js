// Tiempo real por WebSocket (librería ws) en /api/ws, sobre el mismo servidor HTTP del backend.
//  - Panel web: se autentica con la cookie de sesión (HttpOnly) y solo desde el mismo origen (protección CSWSH).
//    Recibe avisos de mensajes y conversaciones si su rol puede ver «messages»; luego pide los datos por la API.
//  - Bots: se autentican con la cabecera X-Service-Key y reciben «outbox» para entregar al instante lo encolado.
//  - Área de clientes (/api/portal/ws): cookie de sesión del cliente, mismo origen; solo recibe avisos de SU chat.
// El servidor solo emite: lo que mande el navegador se ignora (y no puede pasar de 1 KB).
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { bus } = require("../lib/events");
const { userFromToken } = require("../auth/service");
const { roleCan } = require("../auth/roles");
const { COOKIE } = require("../auth/middleware");
const portal = require("../portal/service");
const { SESSION: PORTAL_COOKIE } = require("../routes/portal");

const PATH = "/api/ws";
const PORTAL_PATH = "/api/portal/ws";
const PING_MS = 30e3;          // latido: un socket que no responde se cierra
const RECHECK_MS = 60e3;       // se revalida la sesión y el permiso (cierre de sesión, rol cambiado)
const MAX_PER_USER = 10;
const USER_TYPES = new Set(["panic", "message", "conversation"]);
const CLIENT_TYPES = new Set(["message", "conversation", "payment"]);
const SERVICE_TYPES = new Set(["outbox", "wa_cmd", "wa_config", "wa_inbound", "tg_config", "tg_cmd", "bot_profile"]); // los bots: cola de avisos y órdenes al bot de WhatsApp

function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Origen permitido: el mismo host al que se conecta (Caddy conserva el Host) o los de WS_ORIGINS.
function originOk(req, cfg) {
  const origin = req.headers.origin;
  if (!origin) return false;
  let host; try { host = new URL(origin).host; } catch { return false; }
  if ((cfg.wsOrigins || []).includes(origin)) return true;
  const target = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  return !!target && host === target;
}

function reject(socket, code, text) {
  try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* ya cerrado */ }
  socket.destroy();
}

function attachRealtime(server, { db, cfg }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const perUser = new Map();

  async function identify(req, path) {
    if (path === PORTAL_PATH) {
      if (!originOk(req, cfg)) return { denied: 403 };
      const token = readCookie(req.headers.cookie, PORTAL_COOKIE);
      const s = token && await portal.clientFromSession(db, token, { touch: false });
      return s ? { kind: "client", client_id: s.client.id, token, key: `c:${s.client.id}` } : null;
    }
    const key = req.headers["x-service-key"];
    if (key) return cfg.serviceKey && cfg.serviceKey.length >= 32 && same(key, cfg.serviceKey) ? { kind: "service" } : null;
    if (!originOk(req, cfg)) return { denied: 403 };
    const token = readCookie(req.headers.cookie, COOKIE);
    const user = token && await userFromToken(db, token);
    if (!user) return null;
    return { kind: "user", user, token, key: `u:${user.id}`, canMessages: await roleCan(db, user.role, "messages", "view"), canPayments: await roleCan(db, user.role, "payments", "view"), canWa: await roleCan(db, user.role, "settings/whatsapp", "view"), canTg: await roleCan(db, user.role, "settings/telegram", "view"), canMon: await roleCan(db, user.role, "monitor", "view") };
  }

  server.on("upgrade", async (req, socket, head) => {
    let path; try { path = new URL(req.url, "http://x").pathname; } catch { path = ""; }
    if (path !== PATH && path !== PORTAL_PATH) return reject(socket, 404, "Not Found");
    try {
      const who = await identify(req, path);
      if (!who) return reject(socket, 401, "Unauthorized");
      if (who.denied) return reject(socket, 403, "Forbidden");
      if (who.key && (perUser.get(who.key) || 0) >= MAX_PER_USER) return reject(socket, 429, "Too Many Requests");
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.who = who; ws.alive = true;
        if (who.key) perUser.set(who.key, (perUser.get(who.key) || 0) + 1);
        ws.on("pong", () => { ws.alive = true; });
        ws.on("message", () => { /* solo servidor → cliente */ });
        ws.on("error", () => {});
        ws.on("close", () => { if (who.key) { const n = (perUser.get(who.key) || 1) - 1; if (n > 0) perUser.set(who.key, n); else perUser.delete(who.key); } });
        ws.send(JSON.stringify({ type: "hello", kind: who.kind }));
      });
    } catch (e) { console.error("[ws]", e.message); reject(socket, 500, "Internal Server Error"); }
  });

  // Reparte cada evento a quien le corresponde.
  const onEvent = (ev) => {
    const data = JSON.stringify(ev);
    for (const ws of wss.clients) {
      if (ws.readyState !== ws.OPEN) continue;
      const w = ws.who;
      // El panel cerró la sesión del cliente: su pestaña abierta vuelve al inicio de sesión al instante.
      if (ev.type === "session") {
        if (w.kind === "client" && ev.client_id === w.client_id && (!ev.ref || portal.sha256(w.token).slice(0, 16) === ev.ref)) ws.close(4001, "session");
        continue;
      }
      const ok = w.kind === "service" ? SERVICE_TYPES.has(ev.type)
        : w.kind === "client" ? CLIENT_TYPES.has(ev.type) && ev.client_id === w.client_id // el cliente solo se entera de lo suyo
        : ev.type === "payment" ? w.canPayments
        : ev.type === "wa_state" ? w.canWa
        : ev.type === "tg_state" ? w.canTg
        : ev.type === "monitor" ? w.canMon
        : USER_TYPES.has(ev.type) && w.canMessages;
      if (ok) ws.send(data);
    }
  };
  bus.on("event", onEvent);

  const ping = setInterval(() => {
    for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch { /* cerrado */ } }
  }, PING_MS);
  const recheck = setInterval(async () => {
    for (const ws of wss.clients) {
      const w = ws.who;
      if (w.kind === "client") { try { if (!(await portal.clientFromSession(db, w.token, { touch: false }))) ws.close(4001, "session"); } catch { /* reintento */ } continue; }
      if (w.kind !== "user") continue;
      try {
        const user = await userFromToken(db, w.token);
        if (!user) { ws.close(4001, "session"); continue; }
        w.canMessages = await roleCan(db, user.role, "messages", "view"); w.canPayments = await roleCan(db, user.role, "payments", "view"); w.canWa = await roleCan(db, user.role, "settings/whatsapp", "view"); w.canTg = await roleCan(db, user.role, "settings/telegram", "view"); w.canMon = await roleCan(db, user.role, "monitor", "view");
      } catch { /* se reintenta en la próxima vuelta */ }
    }
  }, RECHECK_MS);
  ping.unref(); recheck.unref();

  return { wss, close: () => { clearInterval(ping); clearInterval(recheck); bus.off("event", onEvent); for (const ws of wss.clients) ws.terminate(); wss.close(); } };
}

module.exports = { attachRealtime, PATH, PORTAL_PATH };
