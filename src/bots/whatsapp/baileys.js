// WhatsApp vinculado por QR (como WhatsApp Web), con la librería Baileys. La sesión se guarda en una carpeta (volumen
// wa_session) para no escanear en cada reinicio. El QR y el estado se informan al backend, que los muestra en el panel.
// Nota: WhatsApp no permite oficialmente bots en cuentas normales; usa un número dedicado y no envíes en masa.
const fs = require("fs");
const path = require("path");
const { WaError } = require("./errors");

const silent = { level: "silent", child() { return silent; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
const digits = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const SKIP = /@(g\.us|broadcast|newsletter)$/;

function unwrap(msg) {
  let c = msg || {};
  for (let i = 0; i < 4; i++) {
    const k = ["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension", "documentWithCaptionMessage", "editedMessage"].find((x) => c[x] && c[x].message);
    if (!k) break;
    c = c[k].message;
  }
  return c;
}

async function createBaileys({ dir, onState = () => {}, onMessage = () => {}, onReceipt = null, log = console, browserName = "Carlos VPN" }) {
  const B = await import("baileys");
  const makeWASocket = typeof B.default === "function" ? B.default : (B.default && B.default.default) || B.makeWASocket;
  const { useMultiFileAuthState, DisconnectReason, Browsers, downloadMediaMessage, fetchLatestBaileysVersion } = B;
  fs.mkdirSync(dir, { recursive: true });
  let sock = null, ready = false, stopped = false, delay = 2000, timer = null;
  const jids = new Map(); // número -> JID por el que escribió (puede ser @lid)
  const exists = new Map(); // número -> ¿tiene WhatsApp? (para avisos a quien nunca escribió)
  let lastSend = 0;
  const pace = async () => { const wait = lastSend + 700 - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); lastSend = Date.now(); }; // sin ráfagas

  const wipe = () => { try { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) { log.error("[wa] no se pudo borrar la sesión:", e.message); } };
  const later = (ms) => { if (stopped) return; clearTimeout(timer); timer = setTimeout(() => connect().catch((e) => { log.error("[wa] conexión:", e.message); onState({ status: "error", error: e.message }); later(Math.min((delay *= 2), 60000)); }), ms); };

  async function connect() {
    if (stopped) return;
    onState({ status: "starting" });
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* se usa la que trae la librería */ }
    const s = makeWASocket({ auth: state, ...(version ? { version } : {}), browser: Browsers.ubuntu(browserName), logger: silent, markOnlineOnConnect: false, syncFullHistory: false, generateHighQualityLinkPreview: false });
    sock = s;
    s.ev.on("creds.update", saveCreds);
    s.ev.on("connection.update", (u) => {
      if (s !== sock) return;
      if (u.qr) { ready = false; onState({ status: "qr", qr: u.qr }); }
      if (u.connection === "connecting" && !u.qr) onState({ status: "connecting" });
      if (u.connection === "open") { ready = true; delay = 2000; onState({ status: "connected", me: { id: digits(s.user && s.user.id), name: (s.user && (s.user.name || s.user.verifiedName)) || "" } }); }
      if (u.connection === "close") {
        ready = false;
        const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode;
        if (stopped) return;
        if (code === DisconnectReason.loggedOut) { // se desvinculó desde el teléfono: sesión nueva y QR nuevo
          wipe(); onState({ status: "logged_out", error: "Se cerró la sesión de WhatsApp; escanea el QR otra vez" }); later(2000); return;
        }
        onState({ status: "connecting", error: `desconectado (${code || "?"})` });
        later(code === DisconnectReason.restartRequired ? 500 : Math.min((delay *= 2), 60000));
      }
    });
    // Confirmaciones de lo que enviamos: 3 = entregado en su teléfono, 4/5 = leído (si tiene activadas las confirmaciones).
    s.ev.on("messages.update", (ups) => {
      if (!onReceipt) return;
      const rec = { delivered: [], read: [] };
      for (const u of ups || []) {
        if (!u || !u.key || !u.key.fromMe || !u.update || u.update.status == null) continue;
        const st = Number(u.update.status);
        if (st >= 4) rec.read.push(u.key.id); else if (st === 3) rec.delivered.push(u.key.id);
      }
      for (const k of ["delivered", "read"]) if (rec[k].length) Promise.resolve(onReceipt(rec[k], k)).catch(() => {});
    });
    s.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const m of messages || []) {
        try {
          if (!m.message || !m.key || m.key.fromMe) continue;
          const jid = String(m.key.remoteJid || "");
          if (!jid || SKIP.test(jid)) continue;
          // Número real: con los JID @lid (privacidad de WhatsApp) viene aparte.
          let pn = [m.key.remoteJidAlt, m.key.senderPn, jid].find((x) => /@s\.whatsapp\.net$/.test(String(x || "")));
          if (!pn && s.signalRepository && s.signalRepository.lidMapping && s.signalRepository.lidMapping.getPNForLID) { try { pn = await s.signalRepository.lidMapping.getPNForLID(jid); } catch { /* sin mapeo */ } }
          const from = digits(pn || jid);
          if (!from) continue;
          if (!pn) log.error("[wa] mensaje sin número real (solo LID); se responde igual");
          jids.set(from, jid); exists.set(from, true);
          const c = unwrap(m.message);
          let text = c.conversation || (c.extendedTextMessage && c.extendedTextMessage.text) || (c.buttonsResponseMessage && c.buttonsResponseMessage.selectedDisplayText) || (c.listResponseMessage && c.listResponseMessage.title) || "";
          let media = null;
          for (const kind of ["image", "document", "audio", "video", "sticker"]) {
            const x = c[`${kind}Message`];
            if (!x) continue;
            media = { kind, mime: x.mimetype || "", filename: x.fileName || "", caption: x.caption || "", fetch: () => downloadMediaMessage(m, "buffer", {}, { logger: silent, reuploadRequest: s.updateMediaMessage }) };
            text = x.caption || "";
            break;
          }
          if (!text && !media) continue; // reacciones, encuestas, ubicaciones…
          s.readMessages([m.key]).catch(() => {});
          await onMessage({ from, name: m.pushName || "", text, media });
        } catch (e) { log.error("[wa] mensaje entrante:", e.message); }
      }
    });
  }

  async function target(to) {
    if (!ready || !sock) throw new WaError("WhatsApp no está conectado");
    const d = String(to).replace(/\D/g, "");
    if (jids.has(d)) return jids.get(d);
    const jid = `${d}@s.whatsapp.net`;
    if (!exists.has(d)) {
      try { const [r] = await sock.onWhatsApp(jid); exists.set(d, !!(r && r.exists)); if (r && r.jid) jids.set(d, r.jid); } catch { exists.set(d, true); } // si no se puede comprobar, se intenta
    }
    if (!exists.get(d)) throw new WaError("Ese número no tiene WhatsApp", { blocked: true });
    return jids.get(d) || jid;
  }
  async function out(to, content) {
    const jid = await target(to);
    await pace();
    let r; try { r = await sock.sendMessage(jid, content); } catch (e) { throw new WaError(`WhatsApp: ${String(e.message || e).slice(0, 150)}`); }
    return r && r.key ? r.key.id : null; // id del mensaje en WhatsApp (para sus confirmaciones ✓✓)
  }

  await connect();
  return {
    interactive: false,
    get ready() { return ready; },
    sendText: (to, text) => out(to, { text: String(text || "").slice(0, 4096) }),
    sendImage: (to, buf, mime, caption) => out(to, { image: buf, mimetype: mime, ...(caption ? { caption } : {}) }),
    sendDocument: (to, buf, mime, name, caption) => out(to, { document: buf, mimetype: mime, fileName: name, ...(caption ? { caption } : {}) }),
    // Perfil de la cuenta vinculada (panel → Mensajes → Perfil de los bots): nombre, info y foto (JPG).
    get account() { return sock && sock.user ? digits(String(sock.user.id).split(":")[0].split("@")[0]) : ""; },
    async setProfile({ name, about, photo } = {}) {
      if (!ready || !sock) throw new WaError("WhatsApp no está conectado");
      const errors = [];
      if (name) { try { await sock.updateProfileName(name); } catch (e) { errors.push(`nombre: ${String(e.message || e).slice(0, 120)}`); } }
      if (about != null) { try { await sock.updateProfileStatus(about); } catch (e) { errors.push(`info: ${String(e.message || e).slice(0, 120)}`); } }
      if (photo) { try { await sock.updateProfilePicture(`${this.account}@s.whatsapp.net`, photo); } catch (e) { errors.push(`foto: ${String(e.message || e).slice(0, 120)}`); } }
      return errors;
    },
    async logout() { ready = false; try { if (sock) await sock.logout(); } catch { /* ya estaba cerrada */ } wipe(); onState({ status: "logged_out" }); later(1500); },
    async restart() { ready = false; try { sock && sock.end(undefined); } catch { /* nada */ } later(500); },
    async stop() { stopped = true; clearTimeout(timer); ready = false; try { sock && sock.end(undefined); } catch { /* nada */ } },
  };
}

module.exports = { createBaileys, unwrap, digits };
