// Comprobantes firmados por el sistema: cada transacción de dinero (pago de un cliente, movimiento de Finanzas) tiene un PDF
// con número correlativo, firma digital Ed25519 de sus datos y un código/QR para verificarlo en mivpn…/verificar.
// - La clave privada se crea sola la primera vez y se guarda cifrada (ENCRYPTION_KEY); la pública es pública.
// - El PDF se genera una vez y se guarda: su SHA-256 permite comprobar que un archivo no fue alterado.
// - Si un movimiento de Finanzas se edita, el comprobante anterior queda «reemplazado»; si se anula, «anulado».
const crypto = require("crypto");
const { encrypt, decrypt } = require("../lib/crypto");
const pdf = require("./pdf");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const C = (db, n) => db.collection(n);
const KINDS = ["payment", "entry", "proof"]; // proof = constancia de recepción del comprobante (pago en revisión)
const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// JSON canónico (claves ordenadas): lo que se firma, byte a byte igual siempre.
function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

// ---- Claves del sistema ----
async function keys(db, cfg) {
  let k = await C(db, "settings").findOne({ id: "receipt_keys" });
  if (!k) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pub = publicKey.export({ type: "spki", format: "pem" });
    k = { id: "receipt_keys", alg: "Ed25519", public_pem: pub, private_enc: encrypt(privateKey.export({ type: "pkcs8", format: "pem" }), cfg.encryptionKey),
      key_id: sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16), createdAt: new Date() };
    try { await C(db, "settings").insertOne(k); } catch (e) { if (!(e && e.code === 11000)) throw e; k = await C(db, "settings").findOne({ id: "receipt_keys" }); }
  }
  return k;
}
async function publicKey(db, cfg) { const k = await keys(db, cfg); return { alg: "Ed25519", key_id: k.key_id, public_key_pem: k.public_pem }; }
const signWith = (k, cfg, text) => crypto.sign(null, Buffer.from(text, "utf8"), crypto.createPrivateKey(decrypt(k.private_enc, cfg.encryptionKey))).toString("base64");
const verifyWith = (pem, text, sig) => { try { return crypto.verify(null, Buffer.from(text, "utf8"), crypto.createPublicKey(pem), Buffer.from(String(sig), "base64")); } catch { return false; } };

// Número correlativo por año: CV-2026-000001 (sin $inc: se reserva con una actualización condicionada y se reintenta).
async function nextNumber(db, year) {
  const id = `receipt_seq_${year}`;
  for (let i = 0; i < 20; i++) {
    const cur = await C(db, "settings").findOne({ id });
    if (!cur) { try { await C(db, "settings").insertOne({ id, n: 1 }); return 1; } catch (e) { if (e && e.code === 11000) continue; throw e; } }
    const r = await C(db, "settings").updateOne({ id, n: cur.n }, { $set: { n: cur.n + 1 } });
    if (r && r.matchedCount) return cur.n + 1;
  }
  throw new Error("No se pudo reservar el número del comprobante");
}
const newCode = () => Array.from(crypto.randomBytes(10), (b) => B32[b % B32.length]).join("").replace(/(.{5})(.{5})/, "$1-$2");

// ---- Datos de cada tipo de transacción ----
const pick = (m, lang) => (m && (m[lang] || m.es || m.en || Object.values(m)[0])) || "";
const contactOf = (c) => (c ? c.email || (c.telegram_username ? `@${c.telegram_username}` : "") || c.whatsapp || "" : "");
async function paymentData(db, p) {
  if (!p || p.state !== "paid") throw err("Solo los pagos confirmados tienen comprobante", "NOT_PAID");
  const c = p.client_id ? await C(db, "clients").findOne({ id: p.client_id }) : null;
  const lang = p.lang || (c && c.lang) || "es";
  const d = p.discount || null;
  return { lang, client_id: p.client_id || null, data: {
    client: { name: (c && c.name) || "—", contact: contactOf(c) }, order: String(p.id).slice(0, 8).toUpperCase(), paid_at: new Date(p.paid_at).toISOString(),
    concept: pick(p.plan_snapshot && p.plan_snapshot.names, lang) || p.plan_id, duration_days: (p.plan_snapshot && p.plan_snapshot.duration_days) || null, mode: p.renew_mode || "new",
    amount: Number(p.amount), currency: p.currency, list_amount: p.list_amount != null ? Number(p.list_amount) : Number(p.amount),
    discount: d && Number(d.off || (p.list_amount - p.amount)) > 0 ? { label: d.code || d.kind || "", amount: Number(d.off ?? (p.list_amount - p.amount)) } : null,
    method: pick(p.method_snapshot && p.method_snapshot.names, lang) || p.method_type, reference: p.gateway_ref || p.reference || "",
    ...(evidenceOf(p) ? { evidence: evidenceOf(p) } : {}),
    // Pago en mano: quién lo recibió. Periodo cubierto (pagos desde esta versión): del … al …, y días usados después del vencimiento.
    ...(p.received ? { received: { how: p.received.how, by: p.received.by || "", note: p.received.note || "" } } : {}),
    ...((() => { const per = p.period && p.period.from ? p.period : require("../payments/period").derive(p); return per ? { period: { from: new Date(per.from).toISOString(), to: new Date(per.to).toISOString(), used_days: Number(per.used_days || 0) } } : {}; })()),
  } };
}
// Evidencia (archivo subido por el cliente): su huella va firmada dentro del comprobante. Solo archivos con huella guardada.
const evidenceOf = (p) => (p.evidence_file && p.evidence_file.sha256 ? { file_id: p.evidence_file.id, sha256: p.evidence_file.sha256, mime: p.evidence_file.mime, size: p.evidence_file.size } : null);
// Constancia de recepción: el cliente envió su comprobante; el pago queda «en revisión» (no es un comprobante de pago).
async function proofData(db, p) {
  if (!p || !["verifying", "paid", "rejected"].includes(p.state) || (!p.reference && !evidenceOf(p))) throw err("Esta orden no tiene comprobante enviado", "NOT_FOUND");
  const c = p.client_id ? await C(db, "clients").findOne({ id: p.client_id }) : null;
  const lang = p.lang || (c && c.lang) || "es";
  const rep = [...(p.states || [])].reverse().find((s) => s.state === "verifying");
  return { lang, client_id: p.client_id || null, data: {
    client: { name: (c && c.name) || "—", contact: contactOf(c) }, order: String(p.id).slice(0, 8).toUpperCase(), reported_at: new Date((rep && rep.at) || p.updatedAt || Date.now()).toISOString(),
    concept: pick(p.plan_snapshot && p.plan_snapshot.names, lang) || p.plan_id, amount: Number(p.amount), currency: p.currency,
    method: pick(p.method_snapshot && p.method_snapshot.names, lang) || p.method_type, reference: p.reference || "", evidence: evidenceOf(p), status: "review",
  } };
}
async function entryData(db, e) {
  if (!e) throw err("No existe ese movimiento", "NOT_FOUND");
  const acc = async (id) => (id ? ((await C(db, "finance_accounts").findOne({ id })) || {}).name || "" : "");
  // created_by guarda el correo (o el id) de quien lo registró.
  const u = e.created_by ? (await C(db, "users").findOne({ id: e.created_by })) || (await C(db, "users").findOne({ email: String(e.created_by).toLowerCase() })) : null;
  const by = u ? { name: u.name, email: u.email } : { name: e.created_by ? String(e.created_by) : "" };
  return { lang: "es", client_id: null, data: {
    type: e.type, date: e.date, amount: Number(e.amount), currency: e.currency, category: e.category || "", account: await acc(e.account_id), to_account: await acc(e.to_account_id),
    counterparty: e.counterparty || "", description: e.description || "", reference: e.reference || "", by: by.name || by.email || "",
  } };
}

// ---- Emisión ----
// Devuelve el comprobante vigente de esa transacción; si no hay (o sus datos cambiaron), emite uno nuevo.
async function ensure(db, cfg, kind, ref, { now = Date.now() } = {}) {
  if (!KINDS.includes(kind)) throw err("Tipo de comprobante desconocido", "NOT_FOUND");
  const src = kind === "entry" ? await C(db, "finance_entries").findOne({ id: ref }) : await C(db, "payments").findOne({ id: ref });
  if (!src) throw err("No existe esa transacción", "NOT_FOUND");
  const cur = (await C(db, "receipts").find({ kind, ref_id: ref }).toArray()).filter((r) => r.status !== "replaced").sort((a, b) => new Date(b.issued_at) - new Date(a.issued_at))[0] || null;
  if (kind === "entry" && src.status === "void") { if (cur) return cur; throw err("Este movimiento está anulado", "VOID"); }
  const { lang, client_id, data } = kind === "payment" ? await paymentData(db, src) : kind === "proof" ? await proofData(db, src) : await entryData(db, src);
  const data_hash = sha256(canonical(data));
  if (cur && cur.data_hash === data_hash) return cur;

  const k = await keys(db, cfg), issued = new Date(now), year = issued.getUTCFullYear();
  // El índice único de «number» es la última garantía: si dos emisiones chocaran, se reintenta con el siguiente número.
  for (let attempt = 0; ; attempt++) {
    try { return await issue(db, cfg, { k, kind, ref, cur, lang, client_id, data, data_hash, issued, year }); }
    catch (e) { if (!(e && e.code === 11000) || attempt >= 4) throw e; }
  }
}
async function issue(db, cfg, { k, kind, ref, cur, lang, client_id, data, data_hash, issued, year }) {
  const number = `CV-${year}-${String(await nextNumber(db, year)).padStart(6, "0")}`, code = newCode();
  const brand = cfg.brandName || "VPN";
  const payload = { v: 1, number, code, kind, ref_id: ref, issued_at: issued.toISOString(), issuer: brand, data };
  const text = canonical(payload), signature = signWith(k, cfg, text);
  const verify_url = `${String(cfg.portalUrl || cfg.publicBaseUrl).replace(/\/+$/, "")}/verificar?c=${code}`;
  let logo = null;
  try { const a = await require("../admin/brand").getAsset(db, "logo"); if (a && ["image/png", "image/jpeg"].includes(a.mime)) logo = a.data; } catch { /* sin logo */ }
  // La evidencia va dentro del PDF: miniatura (si es imagen) y el archivo original adjunto, con la huella firmada.
  let evidence = null;
  if (data.evidence) { try { const f = await require("../payments/proof").byId(db, data.evidence.file_id); if (f && sha256(f.data) === data.evidence.sha256) evidence = f; } catch { /* sin archivo: queda la huella */ } }
  const file = await pdf.render({ number, code, kind, issued_at: issued, payload, canonical: text, signature, key_id: k.key_id, data_hash: sha256(text), verify_url, brand, logo, evidence }, lang);
  const doc = { id: crypto.randomUUID(), number, code, kind, ref_id: ref, client_id, lang, issued_at: issued, payload, signature, key_id: k.key_id, data_hash,
    pdf_sha256: sha256(file), size: file.length, status: "valid", replaces: cur ? cur.number : null };
  await C(db, "receipts").insertOne(doc);
  await C(db, "receipt_files").insertOne({ receipt_id: doc.id, data: file, createdAt: issued });
  if (cur) await C(db, "receipts").updateOne({ id: cur.id }, { $set: { status: "replaced", replaced_by: number, replaced_at: issued } });
  return doc;
}
// Al confirmar un pago: se emite sin frenar la confirmación si algo falla (se vuelve a intentar al descargarlo).
async function issueForPayment(db, cfg, paymentId) { try { return await ensure(db, cfg, "payment", paymentId); } catch (e) { console.error("[comprobante] pago:", e.message); return null; } }
// Al recibir el comprobante del cliente: constancia de recepción firmada (pago en revisión).
async function issueForProof(db, cfg, paymentId) { try { return await ensure(db, cfg, "proof", paymentId); } catch (e) { console.error("[comprobante] constancia:", e.message); return null; } }
async function voidFor(db, kind, ref, reason, { now = Date.now() } = {}) {
  for (const r of await C(db, "receipts").find({ kind, ref_id: ref }).toArray()) if (r.status === "valid") await C(db, "receipts").updateOne({ id: r.id }, { $set: { status: "void", void_reason: String(reason || "").slice(0, 200), voided_at: new Date(now) } });
}
async function file(db, receipt) {
  const f = await C(db, "receipt_files").findOne({ receipt_id: receipt.id });
  if (!f) return null;
  return Buffer.isBuffer(f.data) ? f.data : f.data && f.data.buffer ? Buffer.from(f.data.buffer) : Buffer.from(f.data || []);
}

// ---- Verificación pública ----
const mask = (s) => String(s || "").split(/\s+/).filter(Boolean).map((w) => (w.length <= 2 ? w[0] + "*" : w[0] + "*".repeat(Math.min(4, w.length - 2)) + w[w.length - 1])).join(" ");
async function verify(db, cfg, code) {
  const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (c.length !== 10) return null;
  const r = await C(db, "receipts").findOne({ code: `${c.slice(0, 5)}-${c.slice(5)}` });
  if (!r) return null;
  const k = await keys(db, cfg);
  const signature_ok = r.key_id === k.key_id && verifyWith(k.public_pem, canonical(r.payload), r.signature);
  const d = r.payload.data;
  // Lo justo para reconocerlo, sin datos personales completos.
  const summary = r.kind === "payment" || r.kind === "proof"
    ? { client: mask(d.client.name), concept: d.concept, amount: d.amount, currency: d.currency, date: d.paid_at || d.reported_at, method: d.method, ...(r.kind === "proof" ? { in_review: true } : {}), ...(d.evidence ? { evidence_sha256: d.evidence.sha256 } : {}) }
    : { type: d.type, amount: d.amount, currency: d.currency, date: d.date, category: d.category };
  return { valid: signature_ok && r.status === "valid", signature_ok, status: r.status, number: r.number, kind: r.kind, issued_at: r.issued_at, issuer: r.payload.issuer,
    summary, pdf_sha256: r.pdf_sha256, key_id: r.key_id, replaced_by: r.replaced_by || null, void_reason: r.status === "void" ? r.void_reason || "" : null };
}

module.exports = { ensure, issueForPayment, issueForProof, voidFor, file, verify, publicKey, canonical, KINDS };
