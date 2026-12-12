// WhatsApp por la API oficial de Meta (Cloud API). Envía con el token de acceso; lo que llega lo recibe el backend por
// webhook (/api/webhooks/whatsapp) y el bot lo reclama. Fuera de la ventana de 24 h desde el último mensaje del cliente,
// WhatsApp solo deja enviar plantillas aprobadas: se usa la plantilla configurada con el aviso en su variable {{1}}.
const { WaError } = require("./errors");

const RETRY = new Set([4, 80007, 130429, 131056, 131048, 2]); // límites de envío / servicio no disponible
const BLOCK = new Set([131026, 131021, 131030, 131051, 100, 470]); // no se puede entregar a ese número (o petición inválida)
const OUT_OF_WINDOW = new Set([131047, 470]);

// Texto de una variable de plantilla: sin saltos de línea ni más de 4 espacios seguidos (regla de Meta), máx. 1000.
const flat = (s) => String(s || "").replace(/\s*\n+\s*/g, " · ").replace(/\t/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, 1000) || "—";

function createCloud({ phoneId, token, version = "v25.0", template = {}, window: win = async () => true, fetchImpl = fetch }) {
  if (!phoneId || !token) throw new Error("Faltan el Phone number ID o el token de acceso");
  const base = `https://graph.facebook.com/${version}`;
  const auth = { authorization: `Bearer ${token}` };
  const recent = new Map(); // número -> último mensaje suyo visto por este proceso (ventana abierta sin preguntar)

  async function graph(method, path, body, { form } = {}) {
    let res;
    try {
      res = await fetchImpl(`${base}/${path}`, { method, headers: { ...auth, ...(body && !form ? { "content-type": "application/json" } : {}) }, body: form || (body ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(30000) });
    } catch (e) { throw new WaError(`WhatsApp API: ${e.name === "TimeoutError" ? "tiempo agotado" : "sin conexión"}`); }
    const j = await res.json().catch(() => null);
    if (!res.ok || !j || j.error) {
      const e = (j && j.error) || {}, code = Number(e.code) || res.status;
      const msg = `WhatsApp API ${code}: ${String(e.error_user_msg || e.message || "error").slice(0, 200)}`; // el token nunca aparece aquí
      throw new WaError(msg, { code, blocked: BLOCK.has(code), retryAfter: RETRY.has(code) ? 30 : 0 });
    }
    return j;
  }
  const send = (to, payload) => graph("POST", `${phoneId}/messages`, { messaging_product: "whatsapp", recipient_type: "individual", to, ...payload });

  // ¿Ventana de 24 h abierta? Si no, se manda la plantilla (o se descarta el aviso si no hay plantilla).
  async function open(to) {
    const t = recent.get(to);
    if (t && Date.now() - t < 23 * 3600e3) return true;
    try { return await win(to); } catch { return true; } // si no se puede saber, se intenta y Meta dirá
  }
  async function viaTemplate(to, text) {
    if (!template.name) throw new WaError("Fuera de la ventana de 24 h de WhatsApp y sin plantilla configurada", { blocked: true });
    await send(to, { type: "template", template: { name: template.name, language: { code: template.lang || "es" }, components: [{ type: "body", parameters: [{ type: "text", text: flat(text) }] }] } });
  }
  async function guarded(to, text, fn) {
    if (!(await open(to))) return viaTemplate(to, text);
    try { return await fn(); } catch (e) { if (OUT_OF_WINDOW.has(e.code) && template.name) return viaTemplate(to, text); throw e; }
  }

  async function sendText(to, text) {
    const body = String(text || "").slice(0, 4096);
    const r = await guarded(to, body, () => send(to, { type: "text", text: { body, preview_url: false } }));
    return r && r.messages && r.messages[0] ? r.messages[0].id : null; // id del mensaje (sus confirmaciones llegan por el webhook)
  }
  // Botones (hasta 3, títulos de 20) o lista (hasta 10, títulos de 24 + descripción de 72). Más opciones: false (texto numerado).
  async function sendInteractive(to, body, options, { button = "Opciones" } = {}) {
    if (options.length > 10) return false;
    const flatText = `${body}\n${options.map((o, i) => `${i + 1}) ${o.title}`).join(" ")}`;
    return guarded(to, flatText, async () => {
      let text = String(body);
      if (text.length > 1024) { await send(to, { type: "text", text: { body: text.slice(0, 4096), preview_url: false } }); text = "👇"; }
      const cut = (s, n) => ([...s].length > n ? [...s].slice(0, n - 1).join("") + "…" : s);
      let interactive;
      if (options.length <= 3 && options.every((o) => [...o.title].length <= 20)) {
        interactive = { type: "button", body: { text }, action: { buttons: options.map((o) => ({ type: "reply", reply: { id: o.id, title: o.title } })) } };
      } else {
        interactive = { type: "list", body: { text }, action: { button: cut(button, 20), sections: [{ rows: options.map((o) => ({ id: o.id, title: cut(o.title, 24), ...([...o.title].length > 24 ? { description: cut(o.title, 72) } : {}) })) }] } };
      }
      await send(to, { type: "interactive", interactive });
      return true;
    });
  }
  async function upload(buf, mime, name) {
    const f = new FormData();
    f.append("messaging_product", "whatsapp"); f.append("type", mime); f.append("file", new Blob([buf], { type: mime }), name);
    return (await graph("POST", `${phoneId}/media`, null, { form: f })).id;
  }
  const sendImage = (to, buf, mime, caption) => guarded(to, caption || "📷", async () => { const id = await upload(buf, mime, mime === "image/png" ? "imagen.png" : "imagen.jpg"); await send(to, { type: "image", image: { id, ...(caption ? { caption: String(caption).slice(0, 1024) } : {}) } }); });
  const sendDocument = (to, buf, mime, name, caption) => guarded(to, caption || `📄 ${name}`, async () => { const id = await upload(buf, mime, name); await send(to, { type: "document", document: { id, filename: name, ...(caption ? { caption: String(caption).slice(0, 1024) } : {}) } }); });

  // Archivo que mandó el cliente (para guardar su comprobante). Máx. 6 MB.
  async function download(mediaId) {
    const meta = await graph("GET", encodeURIComponent(mediaId));
    if (!meta.url || !/^https:\/\//.test(meta.url)) throw new WaError("WhatsApp: archivo sin URL");
    let res; try { res = await fetchImpl(meta.url, { headers: auth, signal: AbortSignal.timeout(60000) }); } catch { throw new WaError("WhatsApp: no se pudo bajar el archivo"); }
    if (!res.ok) throw new WaError(`WhatsApp: archivo ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 6 * 1024 * 1024) throw new WaError("archivo demasiado grande");
    return buf;
  }
  // Comprueba las credenciales y devuelve el número del bot.
  async function check() {
    const j = await graph("GET", `${phoneId}?fields=display_phone_number,verified_name`);
    return { id: String(j.display_phone_number || "").replace(/\D/g, ""), name: String(j.verified_name || "") };
  }
  const seen = (from) => recent.set(String(from), Date.now());
  const markRead = (wamid) => graph("POST", `${phoneId}/messages`, { messaging_product: "whatsapp", status: "read", message_id: wamid }).catch(() => {}); // doble check azul

  // Perfil con la API oficial: aquí solo el «info» (about). El nombre lo aprueba Meta y la foto se cambia en el
  // Administrador de WhatsApp de Meta.
  async function setProfile({ name, about, photo } = {}) {
    const errors = [];
    if (about != null) { try { await graph("POST", `${phoneId}/whatsapp_business_profile`, { messaging_product: "whatsapp", about: String(about).slice(0, 139) }); } catch (e) { errors.push(`info: ${e.message}`); } }
    if (name) errors.push("nombre: con la API oficial lo cambia y aprueba Meta (Administrador de WhatsApp)");
    if (photo) errors.push("foto: con la API oficial se cambia en el Administrador de WhatsApp de Meta");
    return errors;
  }
  return { interactive: true, sendText, sendInteractive, sendImage, sendDocument, download, check, seen, markRead, flat, setProfile, account: phoneId };
}

module.exports = { createCloud, flat };
