// Editar una suscripción ya creada: nombre, dispositivos, tráfico y nota interna.
// Los límites se aplican en el panel VPN al instante y se guardan como «límites propios» (se mantienen al renovar).
// El plan y el vencimiento NO se editan aquí: para eso están renovar con una nueva, Extender y Días a cuenta.
const ops = require("./ops");
const remna = require("./remna");
const { getPlan } = require("./plans");

const err = (m, code = "VALIDATION") => Object.assign(new Error(m), { code });
const GB = 1024 ** 3;

async function editSubscription(db, cfg, id, b = {}, { by = "", fetchImpl, now = Date.now() } = {}) {
  const s = await ops.getSubscriptionById(db, id);
  if (!s) throw err("No existe esa suscripción", "NOT_FOUND");
  if (s.status === "revoked") throw err("Esta suscripción está revocada");
  const plan = (s.plan_id && (await getPlan(db, s.plan_id))) || {};
  const cur = remna.customLimits(s);
  const curHwid = cur.hwid_limit != null ? cur.hwid_limit : s.hwid_limit != null ? s.hwid_limit : plan.hwid_limit != null ? plan.hwid_limit : null;
  const planGb = plan.traffic ? (plan.traffic.mode === "quota" ? plan.traffic.gb : 0) : null;
  const curGb = cur.traffic_gb != null ? cur.traffic_gb : planGb;
  const set = {}, changes = [];
  if (b.label !== undefined) {
    const label = String(b.label || "").trim().slice(0, 120);
    if (label !== (s.label || "")) { set.label = label; changes.push({ field: "name", from: s.label || "", to: label }); }
  }
  let hwid = curHwid, gb = curGb;
  if (b.hwid_limit !== undefined && b.hwid_limit !== "" && b.hwid_limit !== null) {
    hwid = Number(b.hwid_limit);
    if (!Number.isInteger(hwid) || hwid < 0 || hwid > 100) throw err("Dispositivos: 0 a 100 (0 = sin límite)");
    if (hwid !== curHwid) changes.push({ field: "devices", from: curHwid, to: hwid });
  }
  if (b.traffic_gb !== undefined && b.traffic_gb !== "" && b.traffic_gb !== null) {
    gb = Number(b.traffic_gb);
    if (!(Number.isFinite(gb) && gb >= 0 && gb <= 100000)) throw err("Tráfico: 0 a 100000 GB (0 = ilimitado)");
    if (gb !== curGb) changes.push({ field: "traffic", from: curGb, to: gb });
  }
  const note = b.note !== undefined ? String(b.note || "").trim().slice(0, 300) : undefined;
  if (note !== undefined && note !== (s.admin_note || "")) set.admin_note = note;
  const limitChanged = changes.some((c) => c.field === "devices" || c.field === "traffic");
  if (limitChanged) set.limits = { hwid_limit: hwid, traffic_gb: gb };
  if (!Object.keys(set).length) return { subscription: s, changes: [], panel_sync: [] };
  // Primero el panel VPN: si falla, no se guarda nada aquí.
  const panel_sync = [];
  if (changes.some((c) => c.field === "devices")) panel_sync.push(...(await remna.propagate(db, cfg, s, "set_hwid", { limit: hwid }, { fetchImpl })));
  if (changes.some((c) => c.field === "traffic")) panel_sync.push(...(await remna.propagate(db, cfg, s, "set_traffic", { bytes: gb ? Math.round(gb * GB) : 0 }, { fetchImpl })));
  const bad = panel_sync.filter((r) => !r.ok && !r.skipped);
  if (bad.length) throw err(`El panel VPN no aceptó el cambio: ${bad.map((r) => r.error).join("; ").slice(0, 200)}`, "UPSTREAM");
  const hist = [{ at: new Date(now), by, changes, note: note !== undefined && note !== (s.admin_note || "") }, ...(s.edits || [])].slice(0, 30);
  await db.collection("subscriptions").updateOne({ id }, { $set: { ...set, edits: hist } });
  return { subscription: await ops.getSubscriptionById(db, id), changes, panel_sync };
}

module.exports = { editSubscription };
