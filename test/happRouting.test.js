const test = require("node:test");
const assert = require("node:assert/strict");
const { happRoutingProfile, happRoutingHeader, isHapp } = require("../src/aggregator/happRouting");
const { load } = require("../src/config");

test("LastUpdated cambia solo de semana en semana", () => {
  const t0 = Date.UTC(2026, 11, 1, 10);
  assert.equal(happRoutingProfile(t0).LastUpdated, happRoutingProfile(t0 + 3600e3).LastUpdated);
  assert.notEqual(happRoutingProfile(t0).LastUpdated, happRoutingProfile(t0 + 8 * 864e5).LastUpdated);
});

test("la cabecera es un deeplink onadd con el perfil en base64", () => {
  const h = happRoutingHeader(Date.UTC(2026, 11, 1));
  const p = JSON.parse(Buffer.from(h.split("/onadd/")[1], "base64").toString("utf8"));
  assert.equal(p.RouteOrder, "block-proxy-direct");
  assert.ok(p.DirectIp.includes("geoip:direct"));
});

test("detección de Happ por User-Agent", () => {
  assert.equal(isHapp("Happ/3.1.0/ios"), true);
  assert.equal(isHapp("FlClashX/0.8"), false);
  assert.equal(isHapp(undefined), false);
});

test("config: actualización cada 1 h por defecto y mínimo 1; ruteo de Happ activo salvo off", () => {
  assert.equal(load({}).subUpdateIntervalHours, 1);
  assert.equal(load({ SUB_UPDATE_INTERVAL_HOURS: "0" }).subUpdateIntervalHours, 1);
  assert.equal(load({ SUB_UPDATE_INTERVAL_HOURS: "6" }).subUpdateIntervalHours, 6);
  assert.equal(load({}).happRouting, true);
  assert.equal(load({ HAPP_ROUTING: "off" }).happRouting, false);
});
