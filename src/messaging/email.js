// Plantilla de marca para TODOS los correos: cabecera con el logo (o el nombre) sobre el color de la marca,
// el mensaje con estilos en línea (Gmail, Outlook, Mail.ru, Yandex, Apple Mail; celular y modo oscuro),
// botones «a prueba de Outlook», firma, enlaces y pie (con «darse de baja» en las promociones).
const rich = require("./rich");

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif";
const UNSUB = { es: "Darse de baja de las promociones", en: "Unsubscribe from promotions", ru: "Отписаться от акций", zh: "退订促销信息", ar: "إلغاء الاشتراك في العروض", hi: "प्रमोशन से सदस्यता हटाएँ", bn: "প্রচার থেকে সদস্যতা বাতিল" };
const abs = (ctx, u) => (String(u).startsWith("/") ? `${ctx.publicBase}${u}` : u);

// Botón que se ve igual en todos los programas de correo (incluido Outlook).
const button = (ctx, text, url) => `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0"><tr><td style="border-radius:8px;background:${ctx.accent}">
<a style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:8px" href="${rich.esc(url)}">${text}</a></td></tr></table>`;

/** Fragmento saneado → HTML con estilos en línea. */
function styleBody(ctx, html) {
  return html
    .replace(/<p><a href="([^"]*)" class="btn">([\s\S]*?)<\/a><\/p>/g, (_, u, t) => button(ctx, t, u.replace(/&amp;/g, "&")))
    .replace(/<a href="([^"]*)" class="btn">([\s\S]*?)<\/a>/g, (_, u, t) => button(ctx, t, u.replace(/&amp;/g, "&")))
    .replace(/<p( style="text-align:(?:center|right)")?>/g, (_, a) => `<p style="margin:0 0 14px;line-height:1.6;font-size:15px${a ? `;${a.slice(8, -1)}` : ""}">`)
    .replace(/<h2( style="[^"]*")?>/g, (_, a) => `<h2 style="margin:0 0 12px;font-size:21px;line-height:1.3;color:#111827${a ? `;${a.slice(8, -1)}` : ""}">`)
    .replace(/<h3( style="[^"]*")?>/g, (_, a) => `<h3 style="margin:0 0 10px;font-size:17px;line-height:1.35;color:#111827${a ? `;${a.slice(8, -1)}` : ""}">`)
    .replace(/<a href="/g, `<a style="color:${ctx.accent};text-decoration:underline" href="`)
    .replace(/<img src="([^"]*)" alt="([^"]*)">/g, (_, src, alt) => `<img src="${rich.esc(abs(ctx, src.replace(/&amp;/g, "&")))}" alt="${alt}" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:8px;margin:0 0 16px">`)
    .replace(/<ul>/g, '<ul style="margin:0 0 14px;padding-inline-start:22px;line-height:1.6;font-size:15px">')
    .replace(/<ol>/g, '<ol style="margin:0 0 14px;padding-inline-start:22px;line-height:1.6;font-size:15px">')
    .replace(/<blockquote>/g, `<blockquote style="margin:0 0 14px;padding:10px 14px;border-inline-start:4px solid ${ctx.accent};background:#f5f5fa;border-radius:6px">`)
    .replace(/<hr>/g, '<hr style="border:0;border-top:1px solid #e5e7eb;margin:18px 0">')
    .replace(/<code>/g, '<code style="font-family:Consolas,Menlo,monospace;background:#f3f4f6;padding:1px 5px;border-radius:4px">');
}

/**
 * Correo completo. body: texto plano, rich, o un fragmento HTML ya armado (accesos con QR).
 * opts: { subject, preheader, unsub, admin (sin firma), cta: {text,url} }
 * Devuelve { html, attachments } (el logo va incrustado: se ve aunque el programa bloquee imágenes externas).
 */
function render(ctx, body, { subject = "", preheader = "", unsub = null, admin = false, fragment = false, cta = null } = {}) {
  const inner = fragment ? String(body || "") : styleBody(ctx, rich.asHtml(body));
  const pre = rich.esc((preheader || rich.toPlain(body).replace(/\s+/g, " ")).slice(0, 140));
  const head = ctx.logo
    ? `<img src="cid:brandlogo" alt="${rich.esc(ctx.brand)}" height="44" style="display:block;height:44px;width:auto;max-width:220px;border:0">`
    : `<span style="font-family:${FONT};font-size:22px;font-weight:800;color:#ffffff;letter-spacing:.3px">${rich.esc(ctx.brand)}</span>`;
  const links = (ctx.links || []).map((l) => `<a href="${rich.esc(l.url)}" style="color:${ctx.accent};text-decoration:none;font-weight:600">${rich.esc(l.label)}</a>`).join(' <span style="color:#c4c4cc">&nbsp;·&nbsp;</span> ');
  const sign = admin ? "" : `<tr><td style="padding:4px 32px 24px;font-family:${FONT}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td style="border-top:1px solid #ececf2;padding-top:16px">
<div style="font-size:15px;font-weight:700;color:#111827">${rich.esc(ctx.sign_off)}</div>
${links ? `<div style="margin-top:6px;font-size:13px;line-height:1.8">${links}</div>` : ""}
</td></tr></table></td></tr>`;
  const html = `<!doctype html><html lang="${ctx.lang}" dir="${ctx.rtl ? "rtl" : "ltr"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${rich.esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f1f6;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${pre}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f1f1f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 2px 10px rgba(20,20,60,.06)">
<tr><td style="background:${ctx.color};padding:22px 32px" align="${ctx.rtl ? "right" : "left"}">${head}</td></tr>
<tr><td style="padding:28px 32px 8px;font-family:${FONT};color:#1f2937;font-size:15px;line-height:1.6">${inner}${cta ? button(ctx, rich.esc(cta.text), cta.url) : ""}</td></tr>
${sign}
</table>
<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px"><tr><td style="padding:16px 24px;font-family:${FONT};font-size:12px;line-height:1.6;color:#8a8a99;text-align:center">
${rich.esc(ctx.footer)}${unsub ? `<br><a href="${rich.esc(unsub)}" style="color:#8a8a99;text-decoration:underline">${UNSUB[ctx.lang] || UNSUB.en}</a>` : ""}
</td></tr></table>
</td></tr></table></body></html>`;
  const attachments = ctx.logo ? [{ filename: `logo.${ctx.logo.mime === "image/jpeg" ? "jpg" : ctx.logo.mime.split("/")[1] || "png"}`, content: ctx.logo.data, cid: "brandlogo", contentType: ctx.logo.mime }] : [];
  return { html, attachments };
}

module.exports = { render, styleBody, button };
