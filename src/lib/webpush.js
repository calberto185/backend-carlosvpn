// Web Push (RFC 8030/8291/8292) sin dependencias: cifrado aes128gcm + VAPID (JWT ES256) con el crypto de Node.
// Funciona con los servicios push de Chrome/Android (FCM), Firefox, Edge y Safari (macOS e iOS ≥ 16.4 con la web instalada).
const crypto = require("crypto");

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(String(s || ""), "base64url");

// Par de claves VAPID nuevo. public = punto sin comprimir (65 bytes, base64url) que usa el navegador (applicationServerKey).
function generateVapid() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]);
  return { public_key: b64u(raw), private_pem: privateKey.export({ type: "pkcs8", format: "pem" }) };
}

function vapidHeader(endpoint, { public_key, private_pem, subject }, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject || "mailto:soporte@example.com" }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: private_pem, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${public_key}`;
}

// Cifra el mensaje para una suscripción { endpoint, keys: { p256dh, auth } } (un solo registro, aes128gcm).
function encrypt(sub, payload, { salt = crypto.randomBytes(16), ecdh = null } = {}) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error("Suscripción push inválida");
  const as = ecdh || crypto.createECDH("prime256v1");
  if (!ecdh) as.generateKeys();
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]); // 0x02 = último registro
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const enc = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, enc]);
}

// Envía. Devuelve { ok, status, gone } — gone = la suscripción ya no existe (borrarla).
async function send(sub, data, vapid, { ttl = 86400, urgency = "high", topic, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const body = encrypt(sub, typeof data === "string" ? data : JSON.stringify(data));
  const headers = { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: urgency, Authorization: vapidHeader(sub.endpoint, vapid) };
  if (topic) headers.Topic = String(topic).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  try {
    const r = await fetchImpl(sub.endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: r.status >= 200 && r.status < 300, status: r.status, gone: r.status === 404 || r.status === 410 };
  } catch (e) { return { ok: false, status: 0, gone: false, error: e.message }; }
}

module.exports = { generateVapid, vapidHeader, encrypt, send, b64u, unb64u };
