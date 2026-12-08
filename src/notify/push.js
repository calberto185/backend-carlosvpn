// Notificaciones push del navegador (web mivpn instalada o abierta): suscripciones por cliente y envío.
// Las claves VAPID se crean solas la primera vez; la privada se guarda cifrada (ENCRYPTION_KEY).
const crypto = require("crypto");
const wp = require("../lib/webpush");
const { encrypt, decrypt } = require("../lib/crypto");

const C = (db) => db.collection("push_subs");
const MAX_PER_CLIENT = 10;
const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });

async function vapid(db, cfg) {
  let k = await db.collection("settings").findOne({ id: "push_vapid" });
  if (!k) {
    const g = wp.generateVapid();
    k = { id: "push_vapid", public_key: g.public_key, private_enc: encrypt(g.private_pem, cfg.encryptionKey), createdAt: new Date() };
    try { await db.collection("settings").insertOne(k); } catch (e) { if (!(e && e.code === 11000)) throw e; k = await db.collection("settings").findOne({ id: "push_vapid" }); }
  }
  const subject = (cfg.adminEmails && cfg.adminEmails[0]) ? `mailto:${cfg.adminEmails[0]}` : String(cfg.portalUrl || cfg.publicBaseUrl || "https://localhost");
  return { public_key: k.public_key, private_pem: decrypt(k.private_enc, cfg.encryptionKey), subject };
}
async function publicKey(db, cfg) { return (await vapid(db, cfg)).public_key; }

function clean(sub) {
  const s = sub || {};
  const endpoint = String(s.endpoint || "");
  if (!/^https:\/\/[^\s]+$/.test(endpoint) || endpoint.length > 1000) throw err("endpoint inválido");
  const keys = s.keys || {};
  if (wp.unb64u(keys.p256dh).length !== 65 || wp.unb64u(keys.auth).length < 16) throw err("claves inválidas");
  return { endpoint, keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) } };
}
async function subscribe(db, clientId, sub, { ua = "", lang = "" } = {}) {
  const s = clean(sub);
  await C(db).deleteMany({ endpoint: s.endpoint });
  await C(db).insertOne({ id: crypto.randomUUID(), client_id: clientId, ...s, ua: String(ua).slice(0, 160), lang, createdAt: new Date(), last_ok: null, fails: 0 });
  const mine = (await C(db).find({ client_id: clientId }).toArray()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  for (const old of mine.slice(MAX_PER_CLIENT)) await C(db).deleteOne({ id: old.id });
  return { devices: Math.min(mine.length, MAX_PER_CLIENT) };
}
async function unsubscribe(db, clientId, endpoint) { await C(db).deleteMany({ client_id: clientId, endpoint: String(endpoint || "") }); }
async function count(db, clientId) { return (await C(db).find({ client_id: clientId }).toArray()).length; }

// msg = { title, body, url, tag }. Devuelve { sent, failed, devices }.
async function sendToClient(db, cfg, clientId, msg, { fetchImpl } = {}) {
  const subs = await C(db).find({ client_id: clientId }).toArray();
  if (!subs.length) return { sent: 0, failed: 0, devices: 0 };
  const v = await vapid(db, cfg);
  const data = { title: String(msg.title || cfg.brandName || "VPN").slice(0, 120), body: String(msg.body || "").slice(0, 600), url: msg.url || "/", tag: msg.tag || undefined };
  let sent = 0, failed = 0;
  for (const s of subs) {
    const r = await wp.send(s, data, v, { fetchImpl, topic: msg.tag });
    if (r.ok) { sent++; await C(db).updateOne({ id: s.id }, { $set: { last_ok: new Date(), fails: 0 } }); }
    else if (r.gone) { failed++; await C(db).deleteOne({ id: s.id }); }
    else { failed++; const f = Number(s.fails || 0) + 1; if (f >= 10) await C(db).deleteOne({ id: s.id }); else await C(db).updateOne({ id: s.id }, { $set: { fails: f, last_error: r.error || `HTTP ${r.status}` } }); }
  }
  return { sent, failed, devices: subs.length };
}

module.exports = { vapid, publicKey, subscribe, unsubscribe, count, sendToClient };
