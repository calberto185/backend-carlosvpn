const { panelExpiry } = require("../lib/lifecycle");
// Operaciones sobre los paneles Remnawave: credenciales, comprobación, aprovisionamiento por plan
// y propagación de suspender/reanudar/extender al panel (si no, el enlace directo del panel seguiría funcionando).
const crypto = require("crypto");
const { encrypt, decrypt } = require("../lib/crypto");
const { createRwClient, RwError } = require("../providers/remnawaveClient");
const { generateSubToken } = require("../lib/token");
const { getPlan } = require("./plans");
const ops = require("./ops");

const err = (m) => Object.assign(new Error(m), { code: "VALIDATION" });
const isHttpUrl = (u) => /^https?:\/\/[^\s/]+/i.test(String(u || ""));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GB = 1024 ** 3;

// Quita secretos antes de mostrar un panel por API o CLI.
function publicPanel(p) {
  const { _id, api_token, caddy_key, ...rest } = p;
  return { ...rest, has_token: !!api_token };
}

async function setPanelCredentials(db, cfg, panelId, { api_url, api_token, caddy_key, squad_uuids }) {
  const panel = await db.collection("panels").findOne({ id: panelId });
  if (!panel) throw err(`No existe el panel "${panelId}"`);
  const set = { api_ok: null, api_checked_at: null };
  if (api_url !== undefined) {
    if (!isHttpUrl(api_url)) throw err("api_url debe empezar por http:// o https://");
    set.api_url = String(api_url).replace(/\/+$/, "");
  }
  if (api_token !== undefined) {
    if (String(api_token).length < 16) throw err("El token de API parece demasiado corto");
    set.api_token = encrypt(String(api_token).trim(), cfg.encryptionKey);
  }
  if (caddy_key !== undefined) set.caddy_key = caddy_key ? encrypt(String(caddy_key).trim(), cfg.encryptionKey) : "";
  if (squad_uuids !== undefined) {
    const l = [].concat(squad_uuids).map(String).filter(Boolean);
    if (l.some((u) => !UUID_RE.test(u))) throw err("squad_uuids debe contener UUID válidos");
    set.squad_uuids = l;
  }
  await db.collection("panels").updateOne({ id: panelId }, { $set: set });
  return publicPanel(await db.collection("panels").findOne({ id: panelId }));
}

async function clientFor(db, cfg, panelId, { fetchImpl } = {}) {
  const panel = await db.collection("panels").findOne({ id: panelId });
  if (!panel) throw err(`No existe el panel "${panelId}"`);
  if (panel.provider !== "remnawave") throw err(`El panel "${panelId}" no es Remnawave`);
  if (!panel.api_url || !panel.api_token) throw err(`El panel "${panelId}" no tiene api_url/token (usa panel:set-token)`);
  const rw = createRwClient({
    baseUrl: panel.api_url,
    token: decrypt(panel.api_token, cfg.encryptionKey),
    caddyKey: panel.caddy_key ? decrypt(panel.caddy_key, cfg.encryptionKey) : undefined,
    fetchImpl,
  });
  return { rw, panel };
}

// Proveedores de panel: solo los "available" pueden crearse desde el navegador (el resto aún no tiene adaptador).
const PROVIDERS_META = [
  { id: "remnawave", available: true, provision: true },
  { id: "pasarguard", available: false, provision: false },
  { id: "sui", available: false, provision: false },
];

// La URL de la API la escribe un admin y el servidor la consulta: en producción exige https y rechaza direcciones internas
// (localhost, redes privadas) para que no sirva de puente hacia servicios del propio servidor.
const PRIVATE_HOST = /^(localhost$|.*\.(local|internal|localdomain)$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i;
function assertPanelUrl(u, cfg = {}) {
  let url; try { url = new URL(String(u || "").trim()); } catch { throw err("api_url no es una URL válida"); }
  if (!/^https?:$/.test(url.protocol)) throw err("api_url debe empezar por http:// o https://");
  if (!cfg.allowInsecurePanelUrls) {
    if (url.protocol !== "https:") throw err("api_url debe usar https://");
    if (PRIVATE_HOST.test(url.hostname)) throw err("api_url no puede apuntar a una dirección interna");
  }
  return String(u).trim().replace(/\/+$/, "");
}

const squadList = (s) => ((s && s.internalSquads) || (Array.isArray(s) ? s : [])).map((x) => ({
  uuid: x.uuid, name: x.name || "",
  inbounds: Number((x.info && x.info.inboundsCount) ?? (x.inbounds || []).length ?? 0) || 0,
  members: Number((x.info && x.info.membersCount) ?? 0) || 0,
}));

async function runChecks(rw) {
  const out = { ok: false, checks: {}, squads: [] };
  for (const [name, fn] of [["health", () => rw.health()], ["stats", () => rw.stats()], ["nodes", async () => (await rw.nodes()).length], ["squads", async () => { out.squads = squadList(await rw.squads()); return out.squads.length; }]]) {
    try { out.checks[name] = { ok: true, value: await fn() }; } catch (e) { out.checks[name] = { ok: false, error: e.message, status: e.status || 0 }; }
  }
  out.ok = Object.values(out.checks).every((c) => c.ok);
  return out;
}

// Comprobación de solo lectura: no crea ni modifica nada en el panel.
async function checkPanel(db, cfg, panelId, opts = {}) {
  const { rw } = await clientFor(db, cfg, panelId, opts);
  const out = { panel_id: panelId, ...(await runChecks(rw)) };
  await db.collection("panels").updateOne({ id: panelId }, { $set: { api_ok: out.ok, api_checked_at: new Date() } });
  return out;
}

// Prueba unas credenciales SIN guardarlas (formulario "Probar conexión"). Si se da panelId y falta el token, usa el guardado.
async function probePanel(db, cfg, input, { fetchImpl } = {}) {
  let { api_url, api_token, caddy_key } = input;
  if (input.panel_id) {
    const saved = await db.collection("panels").findOne({ id: input.panel_id });
    if (!saved) throw err(`No existe el panel "${input.panel_id}"`);
    if (!api_url) api_url = saved.api_url;
    if (!api_token && saved.api_token) api_token = decrypt(saved.api_token, cfg.encryptionKey);
    if (caddy_key === undefined && saved.caddy_key) caddy_key = decrypt(saved.caddy_key, cfg.encryptionKey);
  }
  const base = assertPanelUrl(api_url, cfg);
  const token = String(api_token || "").trim();
  if (token.length < 16) throw err("El token de API parece demasiado corto");
  const rw = createRwClient({ baseUrl: base, token, caddyKey: caddy_key ? String(caddy_key).trim() : undefined, fetchImpl });
  return runChecks(rw);
}

const cleanSquads = (v) => {
  const l = [].concat(v || []).map(String).filter(Boolean);
  if (l.some((u) => !UUID_RE.test(u))) throw err("squad_uuids debe contener UUID válidos");
  return [...new Set(l)];
};

// Alta de un panel desde el navegador. Comprueba la conexión antes de guardar (salvo skip_check).
async function createPanel(db, cfg, input, { fetchImpl } = {}) {
  const meta = PROVIDERS_META.find((p) => p.id === input.provider);
  if (!meta) throw err(`provider debe ser: ${PROVIDERS_META.map((p) => p.id).join(" | ")}`);
  if (!meta.available) throw err("Ese proveedor todavía no está disponible");
  const sub_url = String(input.sub_url || "").trim();
  if (!isHttpUrl(sub_url)) throw err("sub_url debe empezar por http:// o https://");
  const squads = cleanSquads(input.squad_uuids);
  const api_url = assertPanelUrl(input.api_url, cfg);
  if (String(input.api_token || "").trim().length < 16) throw err("El token de API parece demasiado corto");
  if (!input.skip_check) {
    const r = await probePanel(db, cfg, { api_url, api_token: input.api_token, caddy_key: input.caddy_key }, { fetchImpl });
    if (!r.ok) throw Object.assign(err("No se pudo verificar el panel: revisa la URL y el token (o guarda sin verificar)"), { checks: r.checks });
  }
  await ops.addPanel(db, { id: input.id, provider: input.provider, name: input.name, sub_url });
  try {
    return await setPanelCredentials(db, cfg, input.id, { api_url, api_token: input.api_token, caddy_key: input.caddy_key || undefined, squad_uuids: squads });
  } catch (e) { await db.collection("panels").deleteOne({ id: input.id }); throw e; } // no dejar un panel a medias
}

async function updatePanel(db, cfg, id, input) {
  const panel = await db.collection("panels").findOne({ id });
  if (!panel) throw err(`No existe el panel "${id}"`);
  const set = {};
  if (input.name !== undefined) { const n = String(input.name).trim(); if (!n) throw err("El nombre no puede estar vacío"); set.name = n.slice(0, 80); }
  if (input.sub_url !== undefined) { if (!isHttpUrl(input.sub_url)) throw err("sub_url debe empezar por http:// o https://"); set.sub_url = String(input.sub_url).trim().replace(/\/+$/, ""); }
  const cred = {};
  if (input.api_url !== undefined) cred.api_url = assertPanelUrl(input.api_url, cfg);
  if (input.api_token) cred.api_token = input.api_token; // vacío = conservar el guardado
  if (input.clear_caddy) cred.caddy_key = ""; else if (input.caddy_key) cred.caddy_key = input.caddy_key;
  if (input.squad_uuids !== undefined) cred.squad_uuids = cleanSquads(input.squad_uuids);
  if (Object.keys(set).length) await db.collection("panels").updateOne({ id }, { $set: set });
  if (Object.keys(cred).length) return setPanelCredentials(db, cfg, id, cred);
  return publicPanel(await db.collection("panels").findOne({ id }));
}

// No se borra un panel que algún plan o suscripción todavía usa.
async function deletePanel(db, id) {
  const panel = await db.collection("panels").findOne({ id });
  if (!panel) throw err(`No existe el panel "${id}"`);
  const usedBy = (await db.collection("plans").find({}).toArray()).filter((p) => (p.panel_ids || []).includes(id)).map((p) => p.id);
  if (usedBy.length) throw err(`No se puede eliminar: lo usan los planes ${usedBy.join(", ")}`);
  const subs = (await db.collection("subscriptions").find({}).toArray()).filter((s) => (s.accounts || []).some((a) => a.panel_id === id)).length;
  if (subs) throw err(`No se puede eliminar: ${subs} suscripción(es) tienen cuenta en este servidor`);
  await db.collection("panels").deleteOne({ id });
}

// Busca al usuario en el panel con el dato que tengamos de la cuenta.
async function resolveRwUser(rw, account) {
  const r = account.rw_username ? await rw.getByUsername(account.rw_username) : await rw.getByShortUuid(account.short_uuid);
  const user = Array.isArray(r) ? r[0] : r; // algunas versiones devuelven lista
  if (!user) throw new RwError("Usuario no encontrado en el panel", { status: 404, code: "RW_NOT_FOUND" });
  return user;
}

// Crea la suscripción y sus usuarios en cada panel del plan. Si algún panel falla, deshace los ya creados.
async function provisionFromPlan(db, cfg, input, { fetchImpl, publicBaseUrl }) {
  const plan = await getPlan(db, input.plan_id);
  if (!plan) throw err("No existe ese plan");
  if (!plan.panel_ids || !plan.panel_ids.length) throw err("El plan no tiene paneles asignados");
  const now = Date.now();
  const extra = Number(input.extra_days || 0); // días trasladados de una suscripción anterior (se suman a los del plan)
  if (!Number.isInteger(extra) || extra < 0 || extra > 3650) throw err("extra_days debe ser un entero entre 0 y 3650");
  // Ajustes solo para esta suscripción (alta manual): otra duración, otro límite de dispositivos u otro tráfico.
  const days = input.days == null || input.days === "" ? plan.duration_days : Number(input.days);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw err("La duración debe ser de 1 a 3650 días");
  const hwid = input.hwid_limit == null || input.hwid_limit === "" ? plan.hwid_limit : Number(input.hwid_limit);
  if (!Number.isInteger(hwid) || hwid < 0 || hwid > 100) throw err("Límite de dispositivos: 0 a 100 (0 = sin límite)");
  const traffic = input.traffic_gb == null || input.traffic_gb === "" ? plan.traffic : Number(input.traffic_gb) === 0 ? { mode: "unlimited" } : { mode: "quota", gb: Number(input.traffic_gb) };
  if (traffic.mode === "quota" && !(traffic.gb > 0 && traffic.gb <= 100000)) throw err("Tráfico: GB entre 1 y 100000 (0 = ilimitado)");
  // Acceso provisional: horas exactas (sin gracia) mientras se revisa el comprobante.
  const hours = input.hours == null ? null : Number(input.hours);
  if (hours != null && !(Number.isInteger(hours) && hours >= 1 && hours <= 720)) throw err("Horas: 1 a 720");
  const expires_at = new Date(now + (hours != null ? hours * 36e5 : (days + extra) * 864e5)).toISOString();
  const panelExpireAt = panelExpiry(cfg, expires_at, { provisional: !!input.provisional }); // el panel conserva el servicio durante la gracia
  const created = []; // { rw, user, panel_id }
  const accounts = [];
  try {
    for (const panelId of plan.panel_ids) {
      const { rw, panel } = await clientFor(db, cfg, panelId, { fetchImpl });
      const username = require("./panelLabels").username(input.name_hint || input.label);
      const body = {
        username,
        expireAt: panelExpireAt,
        trafficLimitBytes: traffic.mode === "quota" ? Math.round(traffic.gb * GB) : 0,
        hwidDeviceLimit: hwid,
        description: String(input.label || "").slice(0, 120) || undefined,
      };
      if (traffic.mode === "quota") body.trafficLimitStrategy = "NO_RESET";
      if (panel.squad_uuids && panel.squad_uuids.length) body.activeInternalSquads = panel.squad_uuids;
      if (input.email) body.email = String(input.email).slice(0, 200);
      if (input.telegram_id) body.telegramId = Number(input.telegram_id);
      const user = await rw.createUser(body);
      created.push({ rw, user });
      if (!user || !user.shortUuid) throw new RwError("El panel no devolvió shortUuid", { code: "RW_ERROR" });
      accounts.push({ panel_id: panelId, short_uuid: user.shortUuid, rw_username: user.username || username, status: "active" });
    }
  } catch (e) {
    for (const c of created) { try { await c.rw.deleteUser(c.user); } catch { /* mejor esfuerzo */ } }
    throw e;
  }
  const doc = {
    id: crypto.randomUUID(), sub_token: generateSubToken(), label: input.label || "", status: "active",
    language: input.language || undefined, expires_at, plan_id: plan.id, accounts, createdAt: new Date(),
    ...(input.provisional ? { provisional: true, hwid_limit: hwid } : {}),
    // Límites propios de esta suscripción (distintos del plan): se conservan al renovarla con una nueva.
    ...(!input.provisional && ((input.hwid_limit != null && input.hwid_limit !== "") || (input.traffic_gb != null && input.traffic_gb !== ""))
      ? { limits: { hwid_limit: input.hwid_limit != null && input.hwid_limit !== "" ? hwid : null, traffic_gb: input.traffic_gb != null && input.traffic_gb !== "" ? Number(input.traffic_gb) : null } } : {}),
    ...(input.meta ? { origin: input.meta } : {}), // alta manual: motivo, pago, nota, quién y ajustes sobre el plan
  };
  if (!doc.language) delete doc.language;
  await db.collection("subscriptions").insertOne(doc);
  return { doc, url: `${publicBaseUrl}/s/${doc.sub_token}` };
}

// Límites propios de una suscripción (alta manual con ajustes o heredados al renovar): { hwid_limit?, traffic_gb? }.
function customLimits(sub) {
  const src = (sub && (sub.limits || (sub.origin && sub.origin.overrides))) || {};
  const out = {};
  if (src.hwid_limit != null && src.hwid_limit !== "") out.hwid_limit = Number(src.hwid_limit);
  if (src.traffic_gb != null && src.traffic_gb !== "") out.traffic_gb = Number(src.traffic_gb);
  return out;
}

const ACTIONS = {
  suspend: (rw, u) => rw.disable(u),
  resume: (rw, u) => rw.enable(u),
  extend: (rw, u, arg) => rw.extend(u, arg.days),
  // Vencimiento absoluto (real + gracia): evita que se acumulen diferencias entre nuestra base y el panel.
  set_expiry: (rw, u, arg) => rw.updateUser({ id: u.id, expireAt: arg.expireAt }),
  reset_traffic: (rw, u) => rw.resetTraffic(u),
  set_hwid: (rw, u, arg) => rw.updateUser({ id: u.id, hwidDeviceLimit: arg.limit }),
  set_traffic: (rw, u, arg) => rw.updateUser({ id: u.id, trafficLimitBytes: arg.bytes, ...(arg.bytes ? { trafficLimitStrategy: "NO_RESET" } : {}) }),
};

// Aplica la acción en todos los paneles de la suscripción. Nunca lanza: devuelve el resultado por panel.
async function propagate(db, cfg, sub, action, arg = {}, { fetchImpl } = {}) {
  const fn = ACTIONS[action];
  if (!fn) throw err(`acción desconocida: ${action}`);
  const results = [];
  for (const acc of sub.accounts || []) {
    try {
      const panel = await db.collection("panels").findOne({ id: acc.panel_id });
      if (!panel || !panel.api_token) { results.push({ panel_id: acc.panel_id, ok: false, skipped: true, error: "panel sin token de API" }); continue; }
      const { rw } = await clientFor(db, cfg, acc.panel_id, { fetchImpl });
      const user = await resolveRwUser(rw, acc);
      await fn(rw, user, arg);
      results.push({ panel_id: acc.panel_id, ok: true });
    } catch (e) {
      results.push({ panel_id: acc.panel_id, ok: false, error: e.message });
    }
  }
  return results;
}

// Sincroniza el vencimiento (real + gracia) en los paneles y, si se reactivó, vuelve a habilitar al usuario.
// Devuelve { results, failed }: failed = paneles con error real (los "sin token" no cuentan).
async function syncExpiry(db, cfg, sub, { reactivated = false, fetchImpl } = {}) {
  const results = await propagate(db, cfg, sub, "set_expiry", { expireAt: panelExpiry(cfg, sub.expires_at, sub) }, { fetchImpl });
  if (reactivated) results.push(...(await propagate(db, cfg, sub, "resume", {}, { fetchImpl })));
  return { results, failed: results.filter((r) => !r.ok && !r.skipped) };
}

// Revoca el enlace del panel: genera nuevo shortUuid y lo guarda. El enlace público /s/<token> NO cambia.
async function revokeAccounts(db, cfg, sub, { fetchImpl } = {}) {
  const results = [];
  const accounts = [...(sub.accounts || [])];
  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    try {
      const { rw } = await clientFor(db, cfg, acc.panel_id, { fetchImpl });
      const user = await resolveRwUser(rw, acc);
      const updated = await rw.revoke(user);
      if (updated && updated.shortUuid) accounts[i] = { ...acc, short_uuid: updated.shortUuid };
      results.push({ panel_id: acc.panel_id, ok: true });
    } catch (e) { results.push({ panel_id: acc.panel_id, ok: false, error: e.message }); }
  }
  await db.collection("subscriptions").updateOne({ id: sub.id }, { $set: { accounts } });
  return results;
}

// Dispositivos (HWID) de la suscripción, agrupados por panel.
async function listHwid(db, cfg, sub, { fetchImpl } = {}) {
  const out = [];
  for (const acc of sub.accounts || []) {
    try {
      const { rw } = await clientFor(db, cfg, acc.panel_id, { fetchImpl });
      const user = await resolveRwUser(rw, acc);
      const r = await rw.hwidList(user);
      out.push({ panel_id: acc.panel_id, total: r.total ?? (r.devices || []).length, devices: (r.devices || []).map((d) => ({ hwid: d.hwid, platform: d.platform, os_version: d.osVersion, model: d.deviceModel, created_at: d.createdAt })) });
    } catch (e) { out.push({ panel_id: acc.panel_id, error: e.message }); }
  }
  return out;
}

async function removeHwid(db, cfg, sub, panelId, hwid, { fetchImpl } = {}) {
  const acc = (sub.accounts || []).find((a) => a.panel_id === panelId);
  if (!acc) throw err("Esa suscripción no tiene ese panel");
  const { rw } = await clientFor(db, cfg, panelId, { fetchImpl });
  await rw.hwidDelete(await resolveRwUser(rw, acc), String(hwid));
  return true;
}

// ---------- Datos en vivo de los paneles (tráfico, conexión, app) ----------
// Remnawave 2.x/3.x guarda el tráfico y la última conexión en user.userTraffic; versiones anteriores, en el propio usuario.
function liveUser(u, nodeNames) {
  const t = u.userTraffic || {};
  const node = t.lastConnectedNodeUuid ?? u.lastConnectedNodeUuid ?? null;
  return {
    status: u.status || null,
    used_bytes: Number(t.usedTrafficBytes ?? u.usedTrafficBytes ?? 0) || 0,
    lifetime_bytes: Number(t.lifetimeUsedTrafficBytes ?? u.lifetimeUsedTrafficBytes ?? 0) || 0,
    limit_bytes: Number(u.trafficLimitBytes || 0) || 0,
    online_at: t.onlineAt ?? u.onlineAt ?? null,
    first_connected_at: t.firstConnectedAt ?? u.firstConnectedAt ?? null,
    last_node: node ? nodeNames[node] || null : null,
    user_agent: u.subLastUserAgent || null,
    sub_opened_at: u.subLastOpenedAt || null,
    hwid_limit: u.hwidDeviceLimit ?? null,
    expire_at: u.expireAt || null,
  };
}

const LIVE_TTL_MS = 10 * 1000; // la pantalla consulta cada pocos segundos: caché corta para no saturar los paneles
const MAX_USERS = 20000;
const liveCache = new WeakMap(); // db -> { at, value }

// Lee todos los usuarios de cada panel (por páginas) y los asocia a nuestras suscripciones.
async function liveSubscriptions(db, cfg, { fetchImpl, fresh = false } = {}) {
  const c = liveCache.get(db);
  if (!fresh && c && Date.now() - c.at < LIVE_TTL_MS) return c.value;
  const subs = await db.collection("subscriptions").find({}).toArray();
  const panelIds = [...new Set(subs.flatMap((s) => (s.accounts || []).map((a) => a.panel_id)))];
  const panels = []; const byPanel = {};
  for (const panelId of panelIds) {
    try {
      const p = await db.collection("panels").findOne({ id: panelId });
      if (!p || !p.api_token) { panels.push({ panel_id: panelId, ok: false, error: "panel sin token de API" }); continue; }
      const { rw } = await clientFor(db, cfg, panelId, { fetchImpl });
      const nodeNames = {};
      try { for (const n of (await rw.nodes()) || []) nodeNames[n.uuid] = n.name; } catch { /* sin nombres de nodo */ }
      const users = { byName: new Map(), byShort: new Map() };
      for (let start = 0; start < MAX_USERS;) {
        const page = await rw.listUsers(start, 500);
        const list = (page && (page.users || (Array.isArray(page) ? page : []))) || [];
        for (const u of list) { const x = liveUser(u, nodeNames); if (u.username) users.byName.set(u.username, x); if (u.shortUuid) users.byShort.set(u.shortUuid, x); }
        start += list.length;
        if (!list.length || list.length < 500 || (page && page.total != null && start >= page.total)) break;
      }
      byPanel[panelId] = users;
      panels.push({ panel_id: panelId, ok: true, users: users.byName.size || users.byShort.size });
    } catch (e) { panels.push({ panel_id: panelId, ok: false, error: e.message }); }
  }
  const out = {};
  for (const s of subs) {
    const accounts = (s.accounts || []).map((a) => {
      const pu = byPanel[a.panel_id];
      const x = pu && ((a.rw_username && pu.byName.get(a.rw_username)) || pu.byShort.get(a.short_uuid));
      return x ? { panel_id: a.panel_id, found: true, ...x } : { panel_id: a.panel_id, found: false, unavailable: !pu };
    });
    const found = accounts.filter((a) => a.found);
    const last = (k) => found.map((a) => a[k]).filter(Boolean).sort().pop() || null;
    out[s.id] = {
      accounts,
      used_bytes: found.reduce((n, a) => n + a.used_bytes, 0),
      limit_bytes: found.length && found.every((a) => a.limit_bytes > 0) ? found.reduce((n, a) => n + a.limit_bytes, 0) : 0,
      online_at: last("online_at"),
      sub_opened_at: last("sub_opened_at"),
      user_agent: (found.find((a) => a.sub_opened_at === last("sub_opened_at")) || {}).user_agent || null,
      last_node: (found.find((a) => a.online_at === last("online_at")) || {}).last_node || null,
      // Vencimiento en el panel (Remnawave «Expiry date») = el nuestro + días de gracia. Si no cuadra (>1 h), se avisa.
      panel_expire_at: found.map((a) => a.expire_at).filter(Boolean).sort()[0] || null,
      panel_expire_expected: s.expires_at ? panelExpiry(cfg, s.expires_at, s) : null,
      expire_mismatch: s.status !== "revoked" && !!s.expires_at && found.some((a) => a.expire_at && Math.abs(new Date(a.expire_at).getTime() - new Date(panelExpiry(cfg, s.expires_at, s)).getTime()) > 3600e3),
    };
  }
  const value = { at: new Date().toISOString(), panels, subs: out };
  liveCache.set(db, { at: Date.now(), value });
  return value;
}

// Borra los usuarios de la suscripción en cada panel. Un usuario que ya no existe cuenta como borrado.
async function deleteAccounts(db, cfg, sub, { fetchImpl } = {}) {
  const results = [];
  for (const acc of sub.accounts || []) {
    try {
      const { rw } = await clientFor(db, cfg, acc.panel_id, { fetchImpl });
      let user;
      try { user = await resolveRwUser(rw, acc); } catch (e) { if (e && e.code === "RW_NOT_FOUND") { results.push({ panel_id: acc.panel_id, ok: true, already_gone: true }); continue; } throw e; }
      await rw.deleteUser(user);
      results.push({ panel_id: acc.panel_id, ok: true });
    } catch (e) { results.push({ panel_id: acc.panel_id, ok: false, error: e.message }); }
  }
  liveCache.delete(db);
  return results;
}

module.exports = {
  liveSubscriptions, deleteAccounts, liveUser, resolveRwUser,
  syncExpiry, PROVIDERS_META, assertPanelUrl, probePanel, createPanel, updatePanel, deletePanel, publicPanel, setPanelCredentials, clientFor, checkPanel, provisionFromPlan, propagate, revokeAccounts, listHwid, removeHwid, customLimits };
