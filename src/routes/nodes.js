// Rotación de IPs: panel (registrar nodos, token de GoDaddy) y la API que usan los nodos (clave por nodo).
const express = require("express");
const nodes = require("../nodes");
const { makeGuard } = require("../auth/middleware");
const { audit } = require("../lib/audit");
const { createRateLimiter } = require("../lib/rateLimit");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function nodesRouter({ db, cfg, fetchImpl }) {
  const r = express.Router();
  const can = makeGuard(db);
  const fail = (res, e) => { if (e.code === "VALIDATION") return res.status(400).json({ error: e.message }); if (e.code === "NOT_FOUND") return res.status(404).json({ error: "not_found" }); if (e.code === "UPSTREAM") return res.status(502).json({ error: e.message }); throw e; };
  const who = (req) => (req.user ? req.user.email : "");

  r.get("/api/node-agents", can("settings/servers", "view"), wrap(async (_req, res) => res.json({ agents: await nodes.list(db), dns: await nodes.dnsStatus(db) })));
  r.post("/api/node-agents", can("settings/servers", "update"), wrap(async (req, res) => {
    try { const out = await nodes.create(db, req.body || {}, { by: who(req) }); await audit(db, req, "node_agent_create", out.agent.id, { name: out.agent.name }); res.status(201).json(out); } catch (e) { fail(res, e); }
  }));
  r.post("/api/node-agents/:id/key", can("settings/servers", "update"), wrap(async (req, res) => { try { const out = await nodes.rotateKey(db, req.params.id); await audit(db, req, "node_agent_key", req.params.id, {}); res.json(out); } catch (e) { fail(res, e); } }));
  r.delete("/api/node-agents/:id", can("settings/servers", "update"), wrap(async (req, res) => { await nodes.remove(db, req.params.id); await audit(db, req, "node_agent_delete", req.params.id, {}); res.json({ ok: true }); }));
  r.put("/api/node-agents/dns-token", can("settings/servers", "update"), wrap(async (req, res) => {
    try { const out = await nodes.setDnsToken(db, cfg, (req.body || {}).token); await audit(db, req, "dns_token_update", "godaddy", { configured: out.configured }); res.json(out); } catch (e) { fail(res, e); }
  }));

  // --- API de los nodos (cabecera X-Node-Key) ---
  const allow = createRateLimiter({ perMinute: 30 });
  const agentOf = async (req, res) => {
    if (!allow(`ip:${req.ip}`)) { res.status(429).json({ error: "rate_limited" }); return null; }
    const a = await nodes.byKey(db, req.get("x-node-key"));
    if (!a) { res.status(401).json({ error: "bad_key" }); return null; }
    return a;
  };
  r.post("/api/node/event", wrap(async (req, res) => { const a = await agentOf(req, res); if (!a) return; res.json(await nodes.event(db, cfg, a, req.body || {})); }));
  r.post("/api/node/ping", wrap(async (req, res) => { const a = await agentOf(req, res); if (!a) return; await nodes.touch(db, a); res.json({ ok: true, name: a.name, record: a.record, domain: a.domain }); }));
  r.post("/api/node/dns", wrap(async (req, res) => {
    const a = await agentOf(req, res); if (!a) return;
    try { const out = await nodes.setDns(db, cfg, a, (req.body || {}).ip, { fetchImpl }); await nodes.event(db, cfg, a, { type: "info", detail: `DNS ${out.fqdn} → ${out.ip}`, entry_ip: out.ip }); res.json(out); } catch (e) { fail(res, e); }
  }));
  return r;
}

module.exports = { nodesRouter };
