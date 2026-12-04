const http = require("node:http");

const TOKEN = "tok-secreto-de-prueba-123456";

// Panel Remnawave falso (contrato 3.x: id numérico, envoltorio { response }).
async function stubPanel(t, { failCreate: failInit = false, token = TOKEN } = {}) {
  let failCreate = failInit;
  const users = new Map(); const log = []; let nextId = 1;
  // Hosts y plantillas (para el ⚡ Auto). h1/h2 son nodos normales.
  const hosts = [{ uuid: "h1", remark: "host", address: "1.1.1.1", port: 443, tags: [], isDisabled: false, isHidden: false, viewPosition: 0, xrayJsonTemplateUuid: null, excludeFromSubscriptionTypes: [] },
    { uuid: "h2", remark: "germany", address: "2.2.2.2", port: 443, tags: ["DE"], isDisabled: false, isHidden: false, viewPosition: 1, xrayJsonTemplateUuid: null, excludeFromSubscriptionTypes: [] }];
  const templates = []; let nextHost = 3;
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
      if (req.method === "GET" && p === "/api/hosts") return send(res, 200, { response: hosts });
      if (req.method === "PATCH" && p === "/api/hosts") { const h = hosts.find((x) => x.uuid === body.uuid); if (!h) return send(res, 404, { message: "Host not found" }); Object.assign(h, body); return send(res, 200, { response: h }); }
      if (req.method === "POST" && p === "/api/hosts/actions/clone") { const src = hosts.find((x) => x.uuid === body.cloneFromUuid); if (!src) return send(res, 404, { message: "Host not found" }); const h = { ...src, tags: [...src.tags], uuid: "h" + nextHost++, remark: src.remark + " copy", viewPosition: hosts.length }; hosts.push(h); return send(res, 200, { response: h }); }
      if (req.method === "POST" && p === "/api/hosts/actions/reorder") { for (const x of body.hosts) { const h = hosts.find((y) => y.uuid === x.uuid); if (h) h.viewPosition = x.viewPosition; } hosts.sort((a, b) => a.viewPosition - b.viewPosition); return send(res, 200, { response: { isUpdated: true } }); }
      if (req.method === "GET" && p === "/api/subscription-templates") return send(res, 200, { response: { total: templates.length, templates } });
      if (req.method === "POST" && p === "/api/subscription-templates") { const t = { uuid: "t" + (templates.length + 1), name: body.name, templateType: body.templateType, templateJson: null, tags: [], viewPosition: templates.length }; templates.push(t); return send(res, 201, { response: t }); }
      if (req.method === "PATCH" && p === "/api/subscription-templates") { const t = templates.find((x) => x.uuid === body.uuid); if (!t) return send(res, 404, { message: "nope" }); Object.assign(t, body); return send(res, 200, { response: t }); }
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
  return { url: `http://127.0.0.1:${server.address().port}`, users, log, hosts, templates, setFailCreate: (v) => { failCreate = !!v; } };
}


module.exports = { stubPanel, TOKEN };
