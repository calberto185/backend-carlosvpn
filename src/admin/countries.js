// Catálogo mundial de países (ISO 3166-1 alfa-2). Viene de src/data/countries.json y se copia a la base al arrancar;
// después el admin solo activa/desactiva países y puede cambiar la moneda de cada uno. Lo editado nunca se pisa.
const CATALOG = require("../data/countries.json");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const CODE_RE = /^[A-Z]{2}$/;

// Monedas válidas para precios: todas las del catálogo + USDT (cripto).
const CURRENCIES = [...new Set([...CATALOG.map((c) => c.currency), "USD", "USDT"])].sort();

// Inserta los países que falten. No toca los que ya existen (conserva active/visible/moneda editados).
async function seedCountries(db) {
  const have = new Set((await db.collection("countries").find({}).toArray()).map((c) => c.code));
  let added = 0;
  for (const c of CATALOG) {
    if (have.has(c.code)) continue;
    await db.collection("countries").insertOne({ ...c, active: true, visible: true, createdAt: new Date(), updatedAt: new Date() });
    added++;
  }
  return added;
}

async function listCountries(db, { activeOnly = false, q } = {}) {
  let rows = await db.collection("countries").find(activeOnly ? { active: true } : {}).toArray();
  if (q) { const n = String(q).toLowerCase(); rows = rows.filter((c) => [c.code, c.name, c.native].some((x) => String(x || "").toLowerCase().includes(n))); }
  return rows.sort((a, b) => a.name.localeCompare(b.name)).map(({ _id, ...c }) => c);
}

const getCountry = (db, code) => db.collection("countries").findOne({ code: String(code || "").toUpperCase() });

async function updateCountry(db, code, patch) {
  const c = String(code || "").toUpperCase();
  if (!CODE_RE.test(c)) throw err("código de país inválido");
  const cur = await getCountry(db, c);
  if (!cur) throw err("No existe ese país");
  const set = {};
  if (patch.active !== undefined) set.active = !!patch.active;
  if (patch.visible !== undefined) set.visible = !!patch.visible;
  if (patch.currency !== undefined) {
    const cur2 = String(patch.currency).toUpperCase();
    if (!CURRENCIES.includes(cur2)) throw err(`currency inválida (ej. USD, PEN, RUB)`);
    set.currency = cur2;
  }
  await db.collection("countries").updateOne({ code: c }, { $set: { ...set, updatedAt: new Date() } });
  const { _id, ...out } = await getCountry(db, c);
  return out;
}

// Un país es vendible si existe y está activo.
async function isSellable(db, code) {
  const c = await getCountry(db, code);
  return !!(c && c.active);
}

module.exports = { CATALOG, CURRENCIES, CODE_RE, seedCountries, listCountries, getCountry, updateCountry, isSellable };
