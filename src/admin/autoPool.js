// Servidor "⚡ Auto" en Happ/INCY: un host virtual que mide la latencia de los nodos del pool y usa el más rápido
// (balanceador leastPing de Xray). Si un nodo cae, el cliente pasa solo al siguiente sin tocar nada.
//  - Pool: hosts con la etiqueta POOL (se marcan desde el panel admin, pantalla Servidores → ⚡ Auto).
//  - Plantilla XRAY_JSON "CarlosVPN Auto" (remna-templates/xray-json-auto.json) que inyecta los hosts POOL como salidas.
//  - Host "⚡ Auto" (etiqueta AUTO) con esa plantilla, primero en la lista y solo en suscripciones JSON (Happ, INCY).
const AUTO_TEMPLATE = require("./remna-templates/xray-json-auto.json");
const { clientFor } = require("./remna");

const TEMPLATE_NAME = "CarlosVPN Auto";
const POOL_TAG = "POOL";
const AUTO_TAG = "AUTO";
const AUTO_REMARK = "⚡ Auto";
// Tipos de suscripción donde el host Auto NO aparece (solo tiene sentido en JSON de Xray; Mihomo ya trae su grupo AUTO).
const EXCLUDE_TYPES = ["XRAY_BASE64", "MIHOMO", "STASH", "CLASH", "SINGBOX"];

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const tagsOf = (h) => (Array.isArray(h.tags) ? h.tags : h.tag ? [h.tag] : []);
const canon = (o) => JSON.stringify(o, (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));

const findTemplate = (list) => (list || []).find((t) => t.name === TEMPLATE_NAME && t.templateType === "XRAY_JSON") || null;
const findAuto = (hosts) => hosts.find((h) => tagsOf(h).includes(AUTO_TAG)) || null;

function view(hosts, tpl) {
  const auto = findAuto(hosts);
  const tplOk = !!tpl && canon(tpl.templateJson) === canon(AUTO_TEMPLATE);
  const autoOk = !!auto && !!tpl && auto.xrayJsonTemplateUuid === tpl.uuid && !auto.isDisabled && !auto.isHidden;
  const pool = hosts.filter((h) => tagsOf(h).includes(POOL_TAG));
  return {
    hosts: hosts.filter((h) => h !== auto).map((h) => ({ uuid: h.uuid, remark: h.remark, address: h.address, port: h.port, tags: tagsOf(h), disabled: !!h.isDisabled, hidden: !!h.isHidden, pool: tagsOf(h).includes(POOL_TAG) })),
    pool_count: pool.filter((h) => !h.isDisabled).length,
    template: { exists: !!tpl, up_to_date: tplOk },
    auto: { exists: !!auto, ok: autoOk && tplOk, remark: auto ? auto.remark : null, first: !!auto && hosts.every((h) => h === auto || (h.viewPosition ?? 0) >= (auto.viewPosition ?? 0)) },
    ready: autoOk && tplOk && pool.some((h) => !h.isDisabled),
  };
}

async function load(rw) {
  const [hosts, t] = await Promise.all([rw.hosts(), rw.templates()]);
  return { hosts: [...(hosts || [])].sort((a, b) => (a.viewPosition ?? 0) - (b.viewPosition ?? 0)), tpl: findTemplate(t && t.templates) };
}

async function status(db, cfg, panelId, { fetchImpl } = {}) {
  const { rw } = await clientFor(db, cfg, panelId, { fetchImpl });
  const { hosts, tpl } = await load(rw);
  return view(hosts, tpl);
}

// Mete o saca un host del pool (etiqueta POOL), sin tocar sus otras etiquetas.
async function setPool(db, cfg, panelId, hostUuid, on, { fetchImpl } = {}) {
  const { rw } = await clientFor(db, cfg, panelId, { fetchImpl });
  const { hosts, tpl } = await load(rw);
  const h = hosts.find((x) => x.uuid === hostUuid);
  if (!h) throw err("No existe ese host en el panel");
  if (tagsOf(h).includes(AUTO_TAG)) throw err("El host ⚡ Auto no puede estar en el pool");
  const rest = tagsOf(h).filter((x) => x !== POOL_TAG);
  const tags = on ? [...rest, POOL_TAG] : rest;
  if (tags.length > 10) throw err("Ese host ya tiene el máximo de etiquetas (10)");
  await rw.updateHost({ uuid: h.uuid, tags });
  h.tags = tags;
  return view(hosts, tpl);
}

/**
 * Deja el ⚡ Auto listo en un panel (se puede repetir: corrige lo que falte):
 * plantilla creada y al día, host Auto creado (clonando un host del pool) con esa plantilla, visible, solo en JSON y primero.
 */
async function apply(db, cfg, panelId, { fetchImpl } = {}) {
  const { rw } = await clientFor(db, cfg, panelId, { fetchImpl });
  let { hosts, tpl } = await load(rw);
  const pool = hosts.filter((h) => tagsOf(h).includes(POOL_TAG) && !h.isDisabled);
  if (!pool.length) throw err("Marca al menos un servidor activo para el pool antes de crear el ⚡ Auto");
  const steps = [];

  if (!tpl) { tpl = await rw.createTemplate(TEMPLATE_NAME, "XRAY_JSON"); steps.push("template_created"); }
  if (canon(tpl.templateJson) !== canon(AUTO_TEMPLATE)) { tpl = await rw.updateTemplate({ uuid: tpl.uuid, templateJson: AUTO_TEMPLATE }); steps.push("template_updated"); }

  let auto = findAuto(hosts);
  if (!auto) { auto = await rw.cloneHost(pool[0].uuid); hosts.push(auto); steps.push("auto_created"); }
  const want = { remark: AUTO_REMARK, tags: [AUTO_TAG], xrayJsonTemplateUuid: tpl.uuid, isHidden: false, isDisabled: false, excludeFromSubscriptionTypes: EXCLUDE_TYPES };
  const cur = { remark: auto.remark, tags: tagsOf(auto), xrayJsonTemplateUuid: auto.xrayJsonTemplateUuid, isHidden: !!auto.isHidden, isDisabled: !!auto.isDisabled, excludeFromSubscriptionTypes: [...(auto.excludeFromSubscriptionTypes || [])].sort() };
  if (canon(cur) !== canon({ ...want, excludeFromSubscriptionTypes: [...EXCLUDE_TYPES].sort() })) {
    const upd = await rw.updateHost({ uuid: auto.uuid, ...want });
    Object.assign(auto, upd && upd.uuid ? upd : want); steps.push("auto_updated");
  }

  // Primero en la lista: el cliente lo ve arriba y Happ lo elige por defecto.
  const order = [auto, ...hosts.filter((h) => h.uuid !== auto.uuid)];
  if (order.some((h, i) => (h.viewPosition ?? i) !== i) || hosts[0] !== auto) {
    await rw.reorderHosts(order.map((h, i) => ({ uuid: h.uuid, viewPosition: i })));
    order.forEach((h, i) => { h.viewPosition = i; }); steps.push("reordered");
  }
  return { ...view(order, tpl), steps };
}

module.exports = { status, setPool, apply, TEMPLATE_NAME, POOL_TAG, AUTO_TAG, AUTO_REMARK, EXCLUDE_TYPES };
