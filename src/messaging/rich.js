// Texto con formato de los mensajes (avisos, campañas, plantillas editadas en el panel).
// Un mensaje es texto plano (como siempre) o «rich»: HTML limitado que empieza con RICH (<!--rich-->), escrito con el
// editor del panel. De la misma fuente salen las versiones de cada canal:
//  - correo: HTML con estilos en línea (lo envuelve la plantilla de marca, ver email.js);
//  - Telegram: el subconjunto HTML que admite (b, i, u, s, a, code, blockquote) + foto + botones con enlace;
//  - WhatsApp: *negrita*, _cursiva_, ~tachado~, enlaces escritos + foto;
//  - texto plano (parte de texto del correo, vista de lista, etc.).
// El HTML se SANEA siempre (lista blanca de etiquetas y atributos): nada de scripts, estilos libres ni enlaces raros.
const RICH = "<!--rich-->";
const isRich = (s) => typeof s === "string" && s.startsWith(RICH);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const unesc = (s) => String(s).replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");

// Rellena {variables}. En un texto rich los valores se escapan (un nombre con «<» no rompe ni inyecta nada).
const fill = (s, v = {}) => {
  const rich = isRich(s);
  return Object.entries(v).reduce((a, [k, x]) => a.split(`{${k}}`).join(rich ? esc(x) : String(x ?? "")), String(s ?? ""));
};

// ---- Saneado ----
const BLOCK = new Set(["p", "h2", "h3", "ul", "ol", "li", "blockquote", "div"]);
const INLINE = new Set(["b", "strong", "i", "em", "u", "s", "strike", "code", "span", "a", "br", "img", "hr"]);
const DROP_CONTENT = new Set(["script", "style", "head", "title", "iframe", "object", "noscript", "template"]);
const RENAME = { strong: "b", em: "i", strike: "s", div: "p", h1: "h2", h4: "h3", h5: "h3", h6: "h3" };
const VOID = new Set(["br", "img", "hr"]);
const HEX = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i;
// Enlaces: http(s), mailto, tg, o una variable ({url}, {renew}…) que se rellena después.
const safeHref = (h) => { const x = String(h || "").trim(); return /^(https?:\/\/|mailto:|tg:\/\/)/i.test(x) || /^\{[a-z_]+\}$/i.test(x) ? x : ""; };
// Imágenes: https o las subidas al panel (/api/msg-assets/…).
const safeSrc = (s) => { const x = String(s || "").trim(); return /^https:\/\//i.test(x) || /^\/api\/msg-assets\/[A-Za-z0-9_-]{6,40}$/.test(x) ? x : ""; };
const attrsOf = (raw) => { const out = {}; String(raw || "").replace(/([a-zA-Z_:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g, (_, k, __, a, b, c) => { out[k.toLowerCase()] = unesc(a ?? b ?? c ?? ""); return ""; }); return out; };
const colorOf = (style) => { const m = /(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,6})\b/i.exec(String(style || "")); return m && HEX.test(m[1]) ? m[1].toLowerCase() : ""; };
const alignOf = (style) => { const m = /text-align\s*:\s*(center|right)/i.exec(String(style || "")); return m ? m[1].toLowerCase() : ""; };

// Tokens: { t: "open"|"close"|"text", name, attrs }
function tokens(html) {
  const out = [], re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)|</g;
  let m;
  while ((m = re.exec(String(html || "")))) {
    if (m[0].startsWith("<!--")) continue;
    if (m[3] != null) { out.push({ t: "text", text: unesc(m[3]) }); continue; }
    if (m[0] === "<") { out.push({ t: "text", text: "<" }); continue; }
    const name = m[1].toLowerCase(), closing = m[0].startsWith("</");
    out.push({ t: closing ? "close" : "open", name, attrs: closing ? {} : attrsOf(m[2]), self: /\/\s*>$/.test(m[0]) });
  }
  return out;
}

/** HTML saneado y normalizado (sin la marca RICH). */
function sanitize(html) {
  const out = [], stack = [];
  let skip = 0;
  for (const tk of tokens(String(html || "").replace(RICH, ""))) {
    if (tk.t === "text") {
      if (skip) continue;
      const t = tk.text;
      if (!/\S/.test(t)) { out.push(/\n/.test(t) ? "" : esc(t)); continue; } // espacios entre etiquetas del editor
      // Saltos de línea escritos (texto añadido a una plantilla) y enlaces sueltos: se respetan.
      const e = esc(t).replace(/\r?\n/g, "<br>");
      out.push(stack.includes("a") ? e : e.replace(/(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g, (u) => `<a href="${u}">${u}</a>`));
      continue;
    }
    if (DROP_CONTENT.has(tk.name)) { if (tk.t === "open" && !tk.self) skip++; else if (tk.t === "close" && skip) skip--; continue; }
    if (skip) continue;
    const name = RENAME[tk.name] || tk.name;
    if (!BLOCK.has(name) && !INLINE.has(name)) continue; // etiqueta no permitida: se queda su texto
    if (tk.t === "close") {
      if (VOID.has(name)) continue;
      const i = stack.lastIndexOf(name);
      if (i === -1) continue;
      while (stack.length > i) out.push(`</${stack.pop()}>`);
      continue;
    }
    const a = tk.attrs;
    if (name === "br" || name === "hr") { out.push(`<${name}>`); continue; }
    if (name === "img") { const src = safeSrc(a.src); if (src) out.push(`<img src="${esc(src)}" alt="${esc(String(a.alt || "").slice(0, 120))}">`); continue; }
    let attr = "";
    if (name === "a") {
      const href = safeHref(a.href);
      if (!href) continue; // enlace no permitido: queda el texto
      attr = ` href="${esc(href)}"${/\bbtn\b/.test(a.class || "") || a["data-btn"] != null ? ' class="btn"' : ""}`;
    }
    if (name === "span") { const c = colorOf(a.style); if (!c) continue; attr = ` style="color:${c}"`; }
    if (["p", "h2", "h3"].includes(name)) { const al = alignOf(a.style); if (al) attr = ` style="text-align:${al}"`; }
    out.push(`<${name}${attr}>`); stack.push(name);
  }
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join("").replace(/<p>\s*<\/p>/g, "").replace(/(<br>\s*){3,}/g, "<br><br>").trim();
}
const toRich = (html) => RICH + sanitize(html);

// Texto plano de siempre → HTML (párrafos, saltos de línea y enlaces).
const linkify = (escaped) => escaped.replace(/(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g, '<a href="$1">$1</a>');
const plainToHtml = (text) => String(text || "").replace(/\r\n?/g, "\n").trim().split(/\n{2,}/).map((p) => `<p>${linkify(esc(p)).replace(/\n/g, "<br>")}</p>`).join("");
/** Cualquier mensaje (plano o rich) → HTML saneado. */
const asHtml = (s) => (isRich(s) ? sanitize(s) : plainToHtml(s));

// ---- Recorrido común para los canales que no son HTML ----
// Devuelve { blocks: texto con marcas del canal, images: [src], buttons: [{text,url}] }.
function walk(html, mark) {
  const images = [], buttons = [];
  let out = "", list = [], btn = null, link = null;
  for (const tk of tokens(sanitize(html))) {
    if (tk.t === "text") {
      const tx = tk.text.replace(/\n/g, " ");
      if (btn) btn.text += tx; else if (link) link.text += tx; else out += mark.text(tx);
      continue;
    }
    const n = tk.name, open = tk.t === "open";
    if (n === "img") { if (tk.attrs.src) images.push(tk.attrs.src); continue; }
    if (n === "br") { out += "\n"; continue; }
    if (n === "hr") { out += "\n———\n"; continue; }
    if (n === "a") {
      if (open) { if (tk.attrs.class === "btn") btn = { text: "", url: tk.attrs.href }; else link = { text: "", url: tk.attrs.href }; }
      else if (btn) { if (btn.text.trim()) buttons.push({ text: btn.text.trim(), url: btn.url }); btn = null; }
      else if (link) { out += mark.link(link.text.trim(), link.url); link = null; }
      continue;
    }
    if (n === "p" || n === "h2" || n === "h3" || n === "blockquote") { if (open) { out = out.replace(/[ \t]+$/, ""); if (out && !out.endsWith("\n\n")) out += out.endsWith("\n") ? "\n" : "\n\n"; } out += mark.block(n, open); continue; }
    if (n === "ul" || n === "ol") { if (open) { list.push({ ol: n === "ol", i: 0 }); if (out && !out.endsWith("\n")) out += "\n"; } else { list.pop(); out += "\n"; } continue; }
    if (n === "li") { if (open) { const l = list[list.length - 1] || { ol: false, i: 0 }; l.i++; out += `${l.ol ? `${l.i}.` : "•"} `; } else out += "\n"; continue; }
    out += mark.inline(n, open);
  }
  return { text: out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), images, buttons };
}

/** Telegram (parse_mode HTML). */
function toTelegram(s) {
  const tag = { b: "b", i: "i", u: "u", s: "s", code: "code" };
  const r = walk(asHtml(s), {
    text: (t) => esc(t).replace(/&#39;/g, "'").replace(/&quot;/g, '"'),
    link: (text, url) => (text && text !== url ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(url)),
    block: (n, open) => (n === "h2" || n === "h3" ? (open ? "<b>" : "</b>") : n === "blockquote" ? (open ? "<blockquote>" : "</blockquote>") : ""),
    inline: (n, open) => (tag[n] ? `<${open ? "" : "/"}${tag[n]}>` : ""),
  });
  return { html: r.text, images: r.images, buttons: r.buttons };
}
/** WhatsApp (marcas propias; los botones van como enlaces escritos). */
function toWhatsApp(s) {
  const tag = { b: "*", i: "_", s: "~", code: "```" };
  const r = walk(asHtml(s), {
    text: (t) => t,
    link: (text, url) => (text && text !== url ? `${text}: ${url}` : url),
    block: (n, open) => (n === "h2" || n === "h3" ? "*" : n === "blockquote" && open ? "> " : ""),
    inline: (n, _open) => tag[n] || "",
  });
  const text = r.text.replace(/\*\s*\*/g, "").replace(/_\s*_/g, "");
  return { text, images: r.images, buttons: r.buttons };
}
/** Texto plano (versión de texto del correo, vistas previas cortas). */
function toPlain(s) {
  if (!isRich(s)) return String(s || "");
  const r = walk(sanitize(s), { text: (t) => t, link: (text, url) => (text && text !== url ? `${text}: ${url}` : url), block: () => "", inline: () => "" });
  return [r.text, ...r.buttons.map((b) => `👉 ${b.text}: ${b.url}`)].filter(Boolean).join("\n\n");
}
// Antepone una línea de texto (p. ej. «🧪 PRUEBA») a un mensaje plano o con formato.
const prepend = (line, s) => (isRich(s) ? `${RICH}<p>${esc(line)}</p>${String(s).slice(RICH.length)}` : `${line}\n\n${s}`);
// Avisos de texto plano de siempre → con acabado: sin el «Marca: » del principio (la marca ya va en la cabecera y la
// firma) y el enlace final («Renueva aquí: https://…») convertido en botón. Lo editado en el panel no se toca.
function enhancePlain(text, brand) {
  if (isRich(text)) return text;
  let t = String(text || "").replace(/\r\n?/g, "\n").trim();
  if (brand && t.startsWith(`${brand}: `)) t = t.slice(brand.length + 2).replace(/^([¡¿"«“]*)(\p{L})/u, (_, p, c) => p + c.toUpperCase());
  const m = /(^|\n|[.!?] )([^.!?\n:]{3,40}):\s*(https?:\/\/\S+)\s*$/.exec(t);
  let btn = "";
  // El enlace de la suscripción (/s/…) se deja escrito: el cliente lo copia en su app, no lo abre.
  if (m && !m[2].includes("(") && !/\/s\/[^/]+$/.test(m[3])) { btn = `<p><a class="btn" href="${esc(m[3])}">${esc(m[2].trim())}</a></p>`; t = t.slice(0, m.index + m[1].length).trim(); }
  return RICH + plainToHtml(t) + btn;
}
// Una línea sin formato (asuntos de correo).
const oneLine = (s) => toPlain(s).replace(/\s+/g, " ").trim();

module.exports = { RICH, isRich, prepend, enhancePlain, esc, fill, sanitize, toRich, plainToHtml, asHtml, toTelegram, toWhatsApp, toPlain, oneLine, safeHref, safeSrc };
