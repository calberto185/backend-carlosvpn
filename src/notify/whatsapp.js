// WhatsApp al admin (ADMIN_WHATSAPP) sin bot de WhatsApp, mediante CallMeBot (https://www.callmebot.com).
// Solo entrega los avisos para el admin ("admin…"); lo demás de WhatsApp sigue en cola para el bot de WhatsApp.
// Sin CALLMEBOT_APIKEY no hace nada: los avisos esperan al bot de WhatsApp (y caducan a las 36 h).
const svc = require("./service");

const KINDS = ["admin_payment", "admin"];

async function dispatchAdminWhatsapp(db, cfg, { fetchImpl = fetch } = {}) {
  if (cfg.waBotEnabled || !cfg.callmebotKey || !(cfg.adminWhatsapp || []).length) return { skipped: true, sent: 0 }; // con el bot de WhatsApp activo, entrega él
  const items = await svc.claim(db, { channel: "whatsapp", limit: 20, kinds: KINDS });
  let sent = 0;
  for (const it of items) {
    if (!(cfg.adminWhatsapp || []).includes(it.to)) { await svc.ack(db, it.id, { ok: false, error: "no es un número de admin", permanent: true }); continue; }
    try {
      const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(it.to)}&text=${encodeURIComponent(String(it.text).slice(0, 1500))}&apikey=${encodeURIComponent(cfg.callmebotKey)}`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
      const body = await res.text().catch(() => "");
      if (!res.ok || /error|invalid/i.test(body.slice(0, 300))) throw new Error(`CallMeBot ${res.status}: ${body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 120)}`);
      await svc.ack(db, it.id, { ok: true }); sent++;
    } catch (e) { await svc.ack(db, it.id, { ok: false, error: e.message }); }
    await new Promise((r) => setTimeout(r, 1500)); // CallMeBot no admite ráfagas
  }
  return { skipped: false, sent };
}

// Al instante: cada vez que entra algo en la cola de WhatsApp (y un repaso cada 5 min por si falló).
function startWhatsappAdminPump(db, cfg, bus, opts = {}) {
  if (!cfg.callmebotKey || !(cfg.adminWhatsapp || []).length) return () => {};
  let timer = null, busy = false, again = false;
  const run = async () => {
    timer = null;
    if (busy) { again = true; return; }
    busy = true;
    try { await dispatchAdminWhatsapp(db, cfg, opts); } catch (e) { console.error("[whatsapp admin]", e.message); }
    finally { busy = false; if (again) { again = false; schedule(); } }
  };
  const schedule = () => { if (!timer) { timer = setTimeout(run, 1500); timer.unref && timer.unref(); } };
  const onEvent = (ev) => { if (ev.type === "outbox" && ev.channel === "whatsapp") schedule(); };
  bus.on("event", onEvent);
  const every = setInterval(schedule, 5 * 60e3); every.unref && every.unref();
  return () => { bus.off("event", onEvent); clearInterval(every); if (timer) clearTimeout(timer); };
}

module.exports = { dispatchAdminWhatsapp, startWhatsappAdminPump };
