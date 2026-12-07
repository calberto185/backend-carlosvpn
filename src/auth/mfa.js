// Verificación en dos pasos (Google Authenticator) para usuarios del panel y para clientes del área de clientes.
// El secreto se guarda cifrado (ENCRYPTION_KEY); los códigos de recuperación, solo su hash. Datos de cada cuenta:
//   { enabled, secret, enabled_at, last_step, recovery: [hash...], pending, pending_at }
// - Panel: users.mfa      - Clientes: clients.portal.mfa (nunca sale en las vistas del admin)
const crypto = require("crypto");
const QRCode = require("qrcode");
const totp = require("../lib/totp");
const { encrypt, decrypt } = require("../lib/crypto");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const PENDING_TTL_MS = 15 * 60e3;
const TICKET_TTL_MS = 5 * 60e3;
const TICKET_ATTEMPTS = 5;
const RECOVERY_N = 10;

// Dónde vive el 2FA de cada tipo de cuenta.
const KINDS = {
  user: { col: "users", path: "mfa", get: (d) => d.mfa || null },
  client: { col: "clients", path: "portal.mfa", get: (d) => (d.portal && d.portal.mfa) || null },
};
const kindOf = (k) => { const x = KINDS[k]; if (!x) throw new Error(`tipo de cuenta desconocido: ${k}`); return x; };
const isEnabled = (kind, doc) => { const m = doc && kindOf(kind).get(doc); return !!(m && m.enabled && m.secret); };
async function setMfa(db, kind, id, mfa) {
  const k = kindOf(kind);
  await db.collection(k.col).updateOne({ id }, { $set: { [k.path]: mfa, updatedAt: new Date() } });
}

// Códigos de recuperación: 10 de un solo uso, formato xxxx-xxxx (sin letras que se confundan).
const ALPHA = "abcdefghjkmnpqrstuvwxyz23456789";
const normRecovery = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
function newRecovery() {
  const codes = Array.from({ length: RECOVERY_N }, () => {
    const s = Array.from(crypto.randomBytes(8), (b) => ALPHA[b % ALPHA.length]).join("");
    return `${s.slice(0, 4)}-${s.slice(4)}`;
  });
  return { codes, hashes: codes.map((c) => sha256(normRecovery(c))) };
}

// 1) Empezar: secreto nuevo (pendiente hasta confirmar con un código). Devuelve el QR para escanear.
async function setupStart(db, cfg, kind, doc, { account, issuer }) {
  if (isEnabled(kind, doc)) throw err("La verificación en dos pasos ya está activa", "MFA_ACTIVE");
  const secret = totp.newSecret();
  const cur = kindOf(kind).get(doc) || {};
  await setMfa(db, kind, doc.id, { ...cur, enabled: false, pending: encrypt(secret, cfg.encryptionKey), pending_at: new Date() });
  const url = totp.uri({ issuer, account, secret });
  return { secret, uri: url, qr: await QRCode.toDataURL(url, { width: 240, margin: 1 }) };
}
// 2) Confirmar con el primer código de la app: se activa y se entregan los códigos de recuperación (una sola vez).
async function setupConfirm(db, cfg, kind, doc, code, { now = Date.now() } = {}) {
  const cur = kindOf(kind).get(doc) || {};
  if (isEnabled(kind, doc)) throw err("La verificación en dos pasos ya está activa", "MFA_ACTIVE");
  if (!cur.pending || now - new Date(cur.pending_at).getTime() > PENDING_TTL_MS) throw err("Vuelve a empezar: el código QR caducó", "MFA_EXPIRED");
  let secret; try { secret = decrypt(cur.pending, cfg.encryptionKey); } catch { throw err("Vuelve a empezar", "MFA_EXPIRED"); }
  const st = totp.verify(secret, code, { now });
  if (st === null) throw err("Código incorrecto", "BAD_CODE");
  const rec = newRecovery();
  await setMfa(db, kind, doc.id, { enabled: true, secret: encrypt(secret, cfg.encryptionKey), enabled_at: new Date(now), last_step: st, recovery: rec.hashes });
  return { recovery_codes: rec.codes };
}

// Comprueba un código de la app o uno de recuperación (que se gasta). Devuelve "totp" | "recovery" | null.
async function check(db, cfg, kind, doc, code, { now = Date.now() } = {}) {
  const m = kindOf(kind).get(doc);
  if (!m || !m.enabled || !m.secret) return null;
  const raw = String(code || "").trim();
  if (/^\d{3}\s?\d{3}$/.test(raw)) {
    let secret; try { secret = decrypt(m.secret, cfg.encryptionKey); } catch { return null; }
    const st = totp.verify(secret, raw, { now, lastStep: m.last_step ?? -1 });
    if (st === null) return null;
    // Anti-reuso: solo uno puede gastar este paso (si dos llegan a la vez, el segundo no encuentra last_step < st).
    const k = kindOf(kind);
    const r = await db.collection(k.col).updateOne({ id: doc.id, [`${k.path}.last_step`]: m.last_step ?? -1 }, { $set: { [`${k.path}.last_step`]: st } });
    return r && r.matchedCount === 0 ? null : "totp";
  }
  const h = sha256(normRecovery(raw));
  if (normRecovery(raw).length !== 8 || !(m.recovery || []).includes(h)) return null;
  await setMfa(db, kind, doc.id, { ...m, recovery: m.recovery.filter((x) => x !== h) });
  return "recovery";
}
const recoveryLeft = (kind, doc) => { const m = doc && kindOf(kind).get(doc); return m && m.enabled ? (m.recovery || []).length : 0; };

async function disable(db, kind, doc) { await setMfa(db, kind, doc.id, null); }
async function regenerate(db, kind, doc) {
  const m = kindOf(kind).get(doc);
  if (!m || !m.enabled) throw err("La verificación en dos pasos no está activa");
  const rec = newRecovery();
  await setMfa(db, kind, doc.id, { ...m, recovery: rec.hashes });
  return { recovery_codes: rec.codes };
}

// Paso intermedio del inicio de sesión: la contraseña ya fue correcta; falta el código. El ticket dura 5 min
// y admite 5 intentos. En la base solo queda su hash.
async function createTicket(db, kind, subjectId, data = {}, { now = Date.now() } = {}) {
  const ticket = crypto.randomBytes(24).toString("base64url");
  await db.collection("mfa_tickets").deleteMany({ kind, subject_id: subjectId });
  await db.collection("mfa_tickets").insertOne({ id: sha256(ticket), kind, subject_id: subjectId, data, attempts: 0, expires_at: new Date(now + TICKET_TTL_MS), createdAt: new Date(now) });
  return { ticket, ttl_s: TICKET_TTL_MS / 1000 };
}
// Resuelve el ticket con el código. Errores: TICKET_EXPIRED (vuelve a escribir la contraseña) o BAD_CODE (con intentos restantes).
async function useTicket(db, cfg, kind, ticket, code, { now = Date.now() } = {}) {
  const t = typeof ticket === "string" && ticket.length <= 64 ? await db.collection("mfa_tickets").findOne({ id: sha256(ticket) }) : null;
  if (!t || t.kind !== kind || new Date(t.expires_at).getTime() <= now || t.attempts >= TICKET_ATTEMPTS) throw err("expired", "TICKET_EXPIRED");
  const doc = await db.collection(kindOf(kind).col).findOne({ id: t.subject_id });
  const how = doc ? await check(db, cfg, kind, doc, code, { now }) : null;
  if (!how) {
    const tries = t.attempts + 1;
    await db.collection("mfa_tickets").updateOne({ id: t.id }, { $set: { attempts: tries } });
    throw Object.assign(err("bad_code", tries >= TICKET_ATTEMPTS ? "TICKET_EXPIRED" : "BAD_CODE"), { left: TICKET_ATTEMPTS - tries });
  }
  await db.collection("mfa_tickets").deleteOne({ id: t.id });
  return { doc: await db.collection(kindOf(kind).col).findOne({ id: t.subject_id }), data: t.data || {}, method: how };
}

module.exports = { isEnabled, setupStart, setupConfirm, check, disable, regenerate, recoveryLeft, createTicket, useTicket, newRecovery, TICKET_TTL_MS, TICKET_ATTEMPTS };
