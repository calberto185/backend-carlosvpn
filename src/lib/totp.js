// Códigos de un solo uso por tiempo (TOTP, RFC 6238): los de Google Authenticator, Authy, Microsoft Authenticator…
// SHA-1, 6 dígitos, pasos de 30 s. Se acepta ±1 paso por desfase de reloj y nunca dos veces el mismo paso.
const crypto = require("crypto");

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP = 30, DIGITS = 6;

function base32(buf) {
  let bits = 0, val = 0, out = "";
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function unbase32(s) {
  const clean = String(s || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) { const i = B32.indexOf(ch); if (i < 0) throw new Error("base32 inválido"); val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
const newSecret = () => base32(crypto.randomBytes(20)); // 160 bits, como recomienda el RFC

function codeAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, "0");
}
const stepOf = (now = Date.now()) => Math.floor(now / 1000 / STEP);

// Devuelve el paso aceptado (para no aceptarlo otra vez) o null. lastStep = último paso ya usado.
function verify(secret, code, { now = Date.now(), lastStep = -1, window = 1 } = {}) {
  const c = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const cur = stepOf(now);
  for (let d = -window; d <= window; d++) {
    const st = cur + d;
    if (st <= lastStep) continue;
    const exp = codeAt(secret, st);
    if (crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(c))) return st;
  }
  return null;
}

// Enlace que lee la app al escanear el QR.
function uri({ issuer, account, secret }) {
  const iss = String(issuer || "VPN").replace(/:/g, "");
  return `otpauth://totp/${encodeURIComponent(iss)}:${encodeURIComponent(String(account || ""))}?secret=${secret}&issuer=${encodeURIComponent(iss)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;
}

module.exports = { newSecret, codeAt, stepOf, verify, uri, base32, unbase32, STEP };
