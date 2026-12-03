const http = require("node:http");

const TOKEN = "tok-secreto-de-prueba-123456";

// Panel Remnawave falso (contrato 3.x: id numérico, envoltorio { response }).
async function stubPanel(t, { failCreate: failInit = false, token = TOKEN } = {}) {
  let failCreate = failInit;
  const users = new Map(); const log = []; let nextId = 1;
  const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      log.push({ method: req.method, url: req.url, body, auth: req.headers.authorization, apiKey: req.headers["x-api-key"] });
      if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { message: "Unauthorized" });
      const u = new URL(req.url, "http://x"); const p = u.pathname; let m;
      if (req.method === "GET" && p === "/api/system/health") return send(res, 200, { response: { pm2Stats: [] } });
      if (req.method === "GET" && p === "/api/system/stats") return send(res, 200, { response: { users: { totalUsers: users.size } } });
      if (req.method === "GET" && p === "/api/nodes") return send(res, 200, { response: [{ uuid: "n1", name: "ru-1", isConnected: true }] });
      if (req.method === "GET" && p === "/api/hosts") return send(res, 200, { response: [{ uuid: "h1", remark: "host" }] });
      if (req.method === "GET" && p === "/api/internal-squads") return send(res, 200, { response: { total: 1, internalSquads: [{ uuid: "s1" }] } });
      if (req.method === "POST" && (m = p.match(/^\/api\/nodes\/([^/]+)\/actions\/(enable|disable|restart)$/))) return send(res, 200, { response: { uuid: m[1] } });
      if (req.method === "POST" && p === "/api/users") {
        if (failCreate) return send(res, 500, { message: "boom" });
        const user = { id: nextId++, shortUuid: `short${nextId}abcdefgh`, status: "ACTIVE", ...body };
        users.set(user.username, user); return send(res, 201, { response: user });
      }
      if (req.method === "GET" && p === "/api/users") {
        const start = Number(u.searchParams.get("start") || 0), size = Number(u.searchParams.get("size") || 25);
        const all = [...users.values()];
        return send(res, 200, { response: { users: all.slice(start, start + size), total: all.length } });
      }
      if (req.method === "GET" && (m = p.match(/^\/api\/users\/by-username\/(.+)$/))) { const x = users.get(decodeURIComponent(m[1])); return x ? send(res, 200, { response: x }) : send(res, 404, { message: "User not found" }); }
      if (req.method === "GET" && (m = p.match(/^\/api\/users\/by-short-uuid\/(.+)$/))) { const x = [...users.values()].find((q) => q.shortUuid === m[1]); return x ? send(res, 200, { response: x }) : send(res, 404, { message: "User not found" }); }
      if (req.method === "POST" && (m = p.match(/^\/api\/users\/(\d+)\/actions\/(enable|disable|reset-traffic|revoke|extend)$/))) {
        const x = [...users.values()].find((q) => q.id === Number(m[1])); if (!x) return send(res, 404, { message: "nope" });
        if (m[2] === "disable") x.status = "DISABLED"; if (m[2] === "enable") x.status = "ACTIVE";
        if (m[2] === "revoke") x.shortUuid = "nuevoShort" + x.id + "xxxxxxxx";
        return send(res, 200, { response: x });
      }
      if (req.method === "PATCH" && p === "/api/users") {
        const x = [...users.values()].find((q) => q.id === body.id || q.username === body.username); if (!x) return send(res, 404, { message: "nope" });
        Object.assign(x, body); if (body.expireAt && new Date(body.expireAt) > new Date() && x.status === "EXPIRED") x.status = "ACTIVE";
        return send(res, 200, { response: x });
      }
      if (req.method === "DELETE" && (m = p.match(/^\/api\/users\/(\d+)$/))) { for (const [k, v] of users) if (v.id === Number(m[1])) users.delete(k); return send(res, 200, { response: { isDeleted: true } }); }
      if (req.method === "GET" && (m = p.match(/^\/api\/hwid\/devices\/(\d+)$/))) return send(res, 200, { response: { total: 1, devices: [{ hwid: "HW-1", userId: Number(m[1]), platform: "android", osVersion: "14", deviceModel: "Pixel", createdAt: "2026-01-01T00:00:00.000Z" }] } });
      if (req.method === "POST" && p === "/api/hwid/devices/delete") return send(res, 200, { response: { total: 0, devices: [] } });
      send(res, 404, { message: "no route " + p });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, users, log, setFailCreate: (v) => { failCreate = !!v; } };
}


module.exports = { stubPanel, TOKEN };
