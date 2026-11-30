// Regenera src/data/countries.json a partir del paquete "countries-list" (ISO 3166-1 alfa-2, moneda y prefijo telefónico).
// Uso (solo cuando se quiera actualizar el catálogo):  npm i --no-save countries-list@3 && node scripts/gen-countries.js
const { countries } = require("countries-list");
const fs = require("fs"), path = require("path");
const out = Object.entries(countries)
  .map(([code, c]) => ({
    code, name: c.name, native: c.native || c.name,
    currency: (c.currency && c.currency[0]) || "USD",
    phone: (c.phone && c.phone[0]) || null,
    continent: c.continent, languages: c.languages || [],
  }))
  .sort((a, b) => a.name.localeCompare(b.name));
fs.writeFileSync(path.join(__dirname, "..", "src", "data", "countries.json"), JSON.stringify(out) + "\n");
console.log(`${out.length} países`);
