// Métodos de pago. Un método puede ser global (countries vacío) o limitado a ciertos países.
// - Manuales: el cliente paga a una cuenta que mostramos y un admin confirma (transferencia, Yape/Plin, billetera, cripto a dirección...).
// - Pasarelas (nowpayments, cryptobot): crean una factura y confirman solas por webhook. Sus claves viven en el entorno.
const { cleanNames, cleanTexts } = require("../admin/plans");
const { CODE_RE } = require("../admin/countries");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const MANUAL_TYPES = ["bank_transfer", "card", "mobile_wallet", "cash", "crypto_wallet", "binance_pay", "bybit_pay", "sbp", "other"];
const GATEWAY_TYPES = ["nowpayments", "cryptobot", "cryptomus", "binancepay", "bybitpay", "mercadopago"];
const TYPES = [...MANUAL_TYPES, ...GATEWAY_TYPES];
const isGateway = (type) => GATEWAY_TYPES.includes(type);

// ¿Está lista la pasarela? Sin sus claves en el entorno no se ofrece.
function gatewayReady(cfg, type) {
  if (type === "nowpayments") return !!(cfg.nowpayments && cfg.nowpayments.apiKey && cfg.nowpayments.ipnSecret);
  if (type === "cryptobot") return !!(cfg.cryptobot && cfg.cryptobot.token);
  if (type === "cryptomus") return !!(cfg.cryptomus && cfg.cryptomus.merchant && cfg.cryptomus.apiKey);
  if (type === "binancepay") return !!(cfg.binancepay && cfg.binancepay.apiKey && cfg.binancepay.secret);
  if (type === "bybitpay") return !!(cfg.bybitpay && cfg.bybitpay.merchantId && cfg.bybitpay.apiKey && cfg.bybitpay.secret);
  if (type === "mercadopago") return !!(cfg.mercadopago && cfg.mercadopago.accessToken);
  return true;
}

const str = (v, max) => String(v === undefined || v === null ? "" : v).trim().slice(0, max);

// Datos que el cliente necesita para pagar (son públicos para quien va a pagar).
function cleanDetails(d = {}) {
  const out = {
    account: str(d.account, 200),   // número de cuenta / teléfono / dirección de billetera / Pay ID
    holder: str(d.holder, 120),     // titular
    bank: str(d.bank, 120),         // banco o servicio
    network: str(d.network, 40),    // TRC-20, ERC-20, TON...
    currency: str(d.currency, 10).toUpperCase(), // moneda en que se paga (PEN, USDT...)
    qr_url: str(d.qr_url, 500),
  };
  if (out.qr_url && !/^https:\/\/\S+$/.test(out.qr_url)) throw err("details.qr_url debe ser una URL https://");
  return out;
}

function validateMethod(p, { partial = false } = {}) {
  const out = {};
  const has = (k) => p[k] !== undefined;
  if (!partial || has("id")) {
    if (!ID_RE.test(String(p.id || ""))) throw err("id inválido (2-32 caracteres: letras minúsculas, números, - y _)");
    out.id = p.id;
  }
  if (!partial || has("type")) {
    if (!TYPES.includes(p.type)) throw err(`type debe ser: ${TYPES.join(", ")}`);
    out.type = p.type;
  }
  if (!partial || has("names")) out.names = cleanNames(p.names);
  if (has("instructions")) out.instructions = cleanTexts(p.instructions, "instructions", 600);
  if (has("details")) out.details = cleanDetails(p.details);
  if (!partial || has("countries")) {
    const list = p.countries === undefined ? [] : p.countries;
    if (!Array.isArray(list)) throw err("countries debe ser una lista de códigos de país (vacía = todo el mundo)");
    const codes = [...new Set(list.map((c) => String(c).toUpperCase()))];
    if (codes.some((c) => !CODE_RE.test(c))) throw err("countries: códigos de 2 letras (ej. PE, RU)");
    out.countries = codes;
  }
  if (has("active")) out.active = !!p.active;
  if (has("visible")) out.visible = !!p.visible;
  if (has("sort")) { const s = Number(p.sort); if (!Number.isInteger(s)) throw err("sort debe ser entero"); out.sort = s; }
  return out;
}

async function createMethod(db, input) {
  const v = validateMethod(input);
  if (await db.collection("payment_methods").findOne({ id: v.id })) throw err(`Ya existe el método "${v.id}"`);
  const manual = !isGateway(v.type);
  if (manual && !(v.details && v.details.account)) throw err("Un método manual necesita details.account (cuenta, teléfono o dirección donde se paga)");
  const doc = { active: false, visible: true, instructions: {}, details: cleanDetails({}), sort: 0, ...v, createdAt: new Date(), updatedAt: new Date() };
  await db.collection("payment_methods").insertOne(doc);
  return doc;
}

async function updateMethod(db, id, patch) {
  const cur = await db.collection("payment_methods").findOne({ id });
  if (!cur) throw err("No existe ese método");
  if (patch.id !== undefined && patch.id !== id) throw err("el id del método no se puede cambiar");
  if (patch.type !== undefined && patch.type !== cur.type) throw err("el tipo del método no se puede cambiar (crea uno nuevo)");
  const { id: _i, type: _t, ...rest } = patch;
  const v = validateMethod(rest, { partial: true });
  const merged = { ...cur, ...v };
  if (!isGateway(cur.type) && !(merged.details && merged.details.account)) throw err("Un método manual necesita details.account");
  await db.collection("payment_methods").updateOne({ id }, { $set: { ...v, updatedAt: new Date() } });
  return db.collection("payment_methods").findOne({ id });
}

async function deleteMethod(db, id) {
  if (!(await db.collection("payment_methods").findOne({ id }))) throw err("No existe ese método");
  if (await db.collection("payments").findOne({ method_id: id })) throw err("Ese método ya tiene pagos registrados: desactívalo en lugar de borrarlo");
  await db.collection("payment_methods").deleteOne({ id });
}

async function listMethods(db) {
  return (await db.collection("payment_methods").find({}).toArray()).sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.id.localeCompare(b.id));
}
const getMethod = (db, id) => db.collection("payment_methods").findOne({ id });

// ¿Aplica este método a este país? countries vacío = global.
const appliesTo = (m, country) => !m.countries || !m.countries.length || m.countries.includes(String(country || "").toUpperCase());

// Métodos que se pueden ofrecer hoy a un país: activos, visibles y (si son pasarela) con sus claves puestas.
async function methodsFor(db, cfg, country) {
  return (await listMethods(db)).filter((m) => m.active && m.visible !== false && appliesTo(m, country) && gatewayReady(cfg, m.type));
}

const present = ({ _id, ...m }) => ({ ...m, automatic: isGateway(m.type) });

module.exports = { TYPES, MANUAL_TYPES, GATEWAY_TYPES, isGateway, gatewayReady, validateMethod, createMethod, updateMethod, deleteMethod, listMethods, getMethod, appliesTo, methodsFor, present };
