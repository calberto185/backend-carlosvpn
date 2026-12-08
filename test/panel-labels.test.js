// Nombres legibles en Remnawave: username con el nombre y descripción con contacto, plan y tipo.
const test = require("node:test");
const assert = require("node:assert/strict");
const pl = require("../src/admin/panelLabels");

test("username legible (también en ruso) y descripción con contacto, plan y tipo", () => {
  assert.match(pl.username("Pepe Pérez"), /^cv-pepe-perez-[0-9a-f]{6}$/);
  assert.match(pl.username("Дмитрий Иванов"), /^cv-dmitriy-ivanov-[0-9a-f]{6}$/);
  assert.match(pl.username(""), /^cv-[0-9a-f]{6}$/);
  assert.ok(pl.username("María José de la Fuente Rodríguez Ñúñez").length <= 36);
  const c = { name: "Pepe Pérez", telegram_username: "pepe", whatsapp: "+51999888777", email: "p@x.com", country: "PE" };
  const d = pl.describe({ id: "abcdef12-3456", plan_id: "personal", origin: { reason: "courtesy" } }, c, { id: "personal", names: { es: "Personal" } });
  assert.equal(d.tag, "CORTESIA");
  assert.equal(d.description, "Pepe Pérez · @pepe · +51999888777 · p@x.com · PE · Personal · cortesía · #abcdef12");
  assert.equal(pl.tagFor({ provisional: true }), "PROVISIONAL");
  assert.equal(pl.tagFor({}), "VENTA");
  assert.equal(pl.tagFor({ no_expiry: true }), "CORTESIA");
  assert.match(pl.describe({ id: "x1", label: "Sin ficha" }, null, null).description, /^Sin ficha · venta · #x1$/);
});
