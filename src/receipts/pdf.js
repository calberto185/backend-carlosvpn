// Dibuja el comprobante en PDF (pdfkit + DejaVu Sans: latín y cirílico). El QR se dibuja como vector (nítido al imprimir).
// Dentro del PDF (metadatos) van también los datos firmados, la firma y la clave: se puede verificar sin conexión.
const path = require("path");
const PDFDocument = require("pdfkit");
const QRCode = require("qrcode");

const FONT = path.join(__dirname, "..", "assets", "fonts", "DejaVuSans.ttf");
const BOLD = path.join(__dirname, "..", "assets", "fonts", "DejaVuSans-Bold.ttf");

const L = {
  es: { periodLbl: "Periodo cubierto", usedLbl: "Incluye {n} día(s) usados después del vencimiento", cashBy: "Recibido en efectivo por", proof: "Constancia de recepción", review: "EN REVISIÓN", reportedAt: "Recibido", evidence: "Evidencia de pago enviada por el cliente", fileHash: "Huella del archivo (SHA-256)", attached: "El archivo original va adjunto dentro de este PDF (panel «Adjuntos» de tu lector).", noPreview: "Vista previa no disponible para este formato; el archivo está adjunto.", missing: "Archivo no disponible; su huella queda registrada y firmada.", proofNote: "Esta constancia acredita que recibimos tu comprobante; el pago está en revisión. Al confirmarlo se emite el comprobante de pago.", payment: "Comprobante de pago", entry: "Comprobante de movimiento", number: "N.º", issued: "Emitido", status: "Estado", paid: "PAGADO", client: "Cliente", contact: "Contacto",
    paidAt: "Fecha de pago", concept: "Concepto", amount: "Importe", days: "días", discount: "Descuento", total: "Total", method: "Método de pago", reference: "Referencia", order: "Pedido",
    type: "Tipo", income: "Ingreso", expense: "Gasto", refund: "Reembolso", transfer: "Traspaso", date: "Fecha", category: "Categoría", account: "Cuenta", toAccount: "Cuenta destino",
    counterparty: "Tercero", description: "Descripción", by: "Registrado por", verify: "Verifica la autenticidad de este comprobante", code: "Código de verificación",
    signed: "Firmado digitalmente por el sistema", key: "Clave", signature: "Firma (Ed25519)", hash: "Huella de los datos (SHA-256)",
    note: "Documento emitido electrónicamente por el sistema y firmado digitalmente; no requiere firma manuscrita. No reemplaza una boleta ni una factura electrónica.",
    renew: { new: "Suscripción nueva", keep: "Renovación (se suman los días)", replace: "Renovación (suscripción nueva)" } },
  en: { periodLbl: "Period covered", usedLbl: "Includes {n} day(s) used after the expiry date", cashBy: "Received in cash by", proof: "Proof-of-payment receipt", review: "UNDER REVIEW", reportedAt: "Received", evidence: "Payment evidence sent by the client", fileHash: "File fingerprint (SHA-256)", attached: "The original file is attached inside this PDF (see your reader's «Attachments» panel).", noPreview: "Preview not available for this format; the file is attached.", missing: "File not available; its fingerprint is recorded and signed.", proofNote: "This acknowledges that we received your proof of payment; the payment is under review. A payment receipt is issued once it is confirmed.", payment: "Payment receipt", entry: "Transaction voucher", number: "No.", issued: "Issued", status: "Status", paid: "PAID", client: "Client", contact: "Contact",
    paidAt: "Payment date", concept: "Description", amount: "Amount", days: "days", discount: "Discount", total: "Total", method: "Payment method", reference: "Reference", order: "Order",
    type: "Type", income: "Income", expense: "Expense", refund: "Refund", transfer: "Transfer", date: "Date", category: "Category", account: "Account", toAccount: "Destination account",
    counterparty: "Counterparty", description: "Description", by: "Recorded by", verify: "Verify the authenticity of this receipt", code: "Verification code",
    signed: "Digitally signed by the system", key: "Key", signature: "Signature (Ed25519)", hash: "Data fingerprint (SHA-256)",
    note: "Document issued electronically by the system and digitally signed; no handwritten signature required. It does not replace a tax invoice.",
    renew: { new: "New subscription", keep: "Renewal (days added)", replace: "Renewal (new subscription)" } },
  ru: { periodLbl: "Оплаченный период", usedLbl: "Включая {n} дн., использованных после окончания срока", cashBy: "Наличными получил", proof: "Подтверждение получения чека", review: "НА ПРОВЕРКЕ", reportedAt: "Получено", evidence: "Подтверждение оплаты от клиента", fileHash: "Отпечаток файла (SHA-256)", attached: "Исходный файл вложен в этот PDF (панель «Вложения» в программе просмотра).", noPreview: "Предпросмотр для этого формата недоступен; файл вложен.", missing: "Файл недоступен; его отпечаток записан и подписан.", proofNote: "Подтверждаем получение вашего чека; оплата на проверке. После подтверждения будет выдана квитанция об оплате.", payment: "Квитанция об оплате", entry: "Документ об операции", number: "№", issued: "Выдана", status: "Статус", paid: "ОПЛАЧЕНО", client: "Клиент", contact: "Контакт",
    paidAt: "Дата оплаты", concept: "Назначение", amount: "Сумма", days: "дн.", discount: "Скидка", total: "Итого", method: "Способ оплаты", reference: "Референс", order: "Заказ",
    type: "Тип", income: "Доход", expense: "Расход", refund: "Возврат", transfer: "Перевод", date: "Дата", category: "Категория", account: "Счёт", toAccount: "Счёт получателя",
    counterparty: "Контрагент", description: "Описание", by: "Записал", verify: "Проверьте подлинность этой квитанции", code: "Код проверки",
    signed: "Подписано цифровой подписью системы", key: "Ключ", signature: "Подпись (Ed25519)", hash: "Отпечаток данных (SHA-256)",
    note: "Документ сформирован системой в электронном виде и подписан цифровой подписью; собственноручная подпись не требуется. Не заменяет фискальный чек или счёт-фактуру.",
    renew: { new: "Новая подписка", keep: "Продление (дни добавлены)", replace: "Продление (новая подписка)" } },
};
// Categorías de Finanzas con su nombre (el dato firmado guarda la clave; aquí solo se muestra legible).
const CATS = {"es": {"sales": "Ventas VPN", "servers": "Servidores / VPS", "domains": "Dominios y DNS", "software": "Software y servicios", "marketing": "Publicidad / marketing", "payment_fees": "Comisiones de pago", "email_sms": "Correo / SMS / WhatsApp", "staff": "Personal / ayudantes", "taxes": "Impuestos", "bank": "Gastos bancarios", "other": "Otros", "other_sales": "Otras ventas", "adjustment": "Ajuste", "investment": "Aporte / inversión", "refund": "Reembolso a cliente", "transfer": "Traspaso entre cuentas"}, "en": {"sales": "VPN sales", "servers": "Servers / VPS", "domains": "Domains and DNS", "software": "Software and services", "marketing": "Advertising / marketing", "payment_fees": "Payment fees", "email_sms": "Email / SMS / WhatsApp", "staff": "Staff / helpers", "taxes": "Taxes", "bank": "Bank charges", "other": "Other", "other_sales": "Other sales", "adjustment": "Adjustment", "investment": "Capital contribution", "refund": "Customer refund", "transfer": "Transfer between accounts"}, "ru": {"sales": "Продажи VPN", "servers": "Серверы / VPS", "domains": "Домены и DNS", "software": "ПО и сервисы", "marketing": "Реклама / маркетинг", "payment_fees": "Комиссии платежей", "email_sms": "Почта / SMS / WhatsApp", "staff": "Персонал / помощники", "taxes": "Налоги", "bank": "Банковские расходы", "other": "Прочее", "other_sales": "Прочие продажи", "adjustment": "Корректировка", "investment": "Взнос / инвестиции", "refund": "Возврат клиенту", "transfer": "Перевод между счетами"}};
const T = (lang) => L[lang] || L.en;
const catName = (k, lang) => (CATS[lang] || CATS.en)[k] || k;
const money = (n, cur) => `${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ""}`.trim();
const when = (d, lang) => { try { return new Date(d).toLocaleString(lang === "ru" ? "ru-RU" : lang === "en" ? "en-GB" : "es-PE", { timeZone: "America/Lima", dateStyle: "medium", timeStyle: "short" }) + " (GMT-5)"; } catch { return String(d); } };

// Devuelve el PDF (Buffer). r = { number, code, kind, issued_at, payload, signature, key_id, data_hash, verify_url, brand, logo }
async function render(r, lang) {
  const t = T(lang), d = r.payload.data;
  const doc = new PDFDocument({ size: "A4", margin: 48, info: {
    Title: `${t[r.kind] || t.payment} ${r.number}`, Author: r.brand, Creator: `${r.brand} — sistema`, Producer: r.brand, CreationDate: new Date(r.issued_at), ModDate: new Date(r.issued_at),
    // Datos firmados + firma: verificables sin conexión con la clave pública del sistema.
    ReceiptPayload: Buffer.from(r.canonical, "utf8").toString("base64"), ReceiptSignature: r.signature, ReceiptKeyId: r.key_id, ReceiptAlgorithm: "Ed25519" } });
  doc.registerFont("r", FONT); doc.registerFont("b", BOLD);
  const chunks = []; doc.on("data", (c) => chunks.push(c));
  const done = new Promise((res) => doc.on("end", () => res(Buffer.concat(chunks))));
  const W = doc.page.width - 96, X = 48, PRIMARY = "#4f46e5";

  // Cabecera
  doc.rect(0, 0, doc.page.width, 96).fill(PRIMARY);
  let tx = X;
  if (r.logo) { try { doc.image(r.logo, X, 22, { fit: [52, 52] }); tx = X + 64; } catch { /* logo no compatible */ } }
  doc.fill("#ffffff").font("b").fontSize(20).text(r.brand, tx, 28, { width: W - (tx - X) - 160 });
  doc.font("r").fontSize(10).text(t[r.kind] || t.payment, tx, 56);
  doc.font("b").fontSize(11).text(`${t.number} ${r.number}`, X + W - 170, 30, { width: 170, align: "right" });
  doc.font("r").fontSize(9).text(`${t.issued}: ${when(r.issued_at, lang)}`, X + W - 210, 50, { width: 210, align: "right" });

  doc.fill("#111827");
  let y = 120;
  const row = (k, v, opts = {}) => {
    doc.font("r").fontSize(9).fill("#6b7280").text(k, X, y, { width: 150 });
    doc.font(opts.bold ? "b" : "r").fontSize(opts.size || 10).fill("#111827").text(String(v ?? "—"), X + 155, y, { width: W - 155 });
    y = Math.max(doc.y, y + 14) + 6;
  };

  if (r.kind === "payment") {
    doc.roundedRect(X + W - 110, y - 4, 110, 24, 6).fill("#059669");
    doc.fill("#ffffff").font("b").fontSize(11).text(t.paid, X + W - 110, y + 2, { width: 110, align: "center" }); doc.fill("#111827");
    row(t.client, d.client.name, { bold: true });
    if (d.client.contact) row(t.contact, d.client.contact);
    row(t.paidAt, when(d.paid_at, lang));
    row(t.order, d.order);
    y += 8;
    // Tabla
    doc.rect(X, y, W, 22).fill("#f3f4f6"); doc.fill("#374151").font("b").fontSize(9).text(t.concept, X + 8, y + 7).text(t.amount, X + W - 158, y + 7, { width: 150, align: "right" });
    y += 30;
    const line = (a, b, bold) => { doc.font(bold ? "b" : "r").fontSize(bold ? 12 : 10).fill("#111827").text(a, X + 8, y, { width: W - 180 }); const yy = doc.y; doc.text(b, X + W - 158, y, { width: 150, align: "right" }); y = Math.max(yy, doc.y) + 8; };
    // Concepto con los días del plan, el tipo de compra y el periodo que cubre (del … al …).
    const dd = (v) => { try { return new Date(v).toLocaleDateString(lang === "ru" ? "ru-RU" : lang === "en" ? "en-GB" : "es-PE", { timeZone: "America/Lima", day: "2-digit", month: "short", year: "numeric" }); } catch { return String(v).slice(0, 10); } };
    line(`${d.concept}${d.duration_days ? ` — ${d.duration_days} ${t.days}` : ""}${d.mode ? `\n${t.renew[d.mode] || ""}` : ""}${d.period ? `\n${t.periodLbl}: ${dd(d.period.from)} → ${dd(d.period.to)}` : ""}`, money(d.list_amount ?? d.amount, d.currency));
    if (d.discount) line(`${t.discount}${d.discount.label ? ` (${d.discount.label})` : ""}`, `− ${money(d.discount.amount, d.currency)}`);
    doc.moveTo(X, y).lineTo(X + W, y).strokeColor("#d1d5db").stroke(); y += 8;
    line(t.total, money(d.amount, d.currency), true);
    y += 6;
    row(t.method, d.method);
    if (d.reference) row(t.reference, d.reference);
    if (d.received && d.received.how === "cash") row(t.cashBy, `${d.received.by || "—"}${d.received.note ? ` — ${d.received.note}` : ""}`);
    if (d.period) {
      row(t.periodLbl, `${dd(d.period.from)} → ${dd(d.period.to)}`, { bold: true });
      if (d.period.used_days > 0) row("", t.usedLbl.replace("{n}", d.period.used_days));
    }
  } else if (r.kind === "proof") {
    doc.roundedRect(X + W - 130, y - 4, 130, 24, 6).fill("#d97706");
    doc.fill("#ffffff").font("b").fontSize(11).text(t.review, X + W - 130, y + 2, { width: 130, align: "center" }); doc.fill("#111827");
    row(t.client, d.client.name, { bold: true });
    if (d.client.contact) row(t.contact, d.client.contact);
    row(t.reportedAt, when(d.reported_at, lang));
    row(t.order, d.order);
    row(t.concept, d.concept);
    row(t.amount, money(d.amount, d.currency), { bold: true, size: 13 });
    row(t.method, d.method);
    row(t.reference, d.reference || "—");
  } else {
    row(t.type, t[d.type] || d.type, { bold: true });
    row(t.date, d.date);
    row(t.amount, money(d.amount, d.currency), { bold: true, size: 13 });
    row(t.category, catName(d.category, lang));
    if (d.account) row(t.account, d.account);
    if (d.to_account) row(t.toAccount, d.to_account);
    if (d.counterparty) row(t.counterparty, d.counterparty);
    if (d.description) row(t.description, d.description);
    if (d.reference) row(t.reference, d.reference);
    if (d.by) row(t.by, d.by);
  }

  // Evidencia del cliente: huella firmada, miniatura (JPG/PNG) y el archivo original adjunto al PDF.
  if (d.evidence) {
    y += 14;
    // La miniatura se ajusta al espacio libre (dejando sitio a la verificación y la firma); si no cabe ni pequeña, va en otra página.
    const room = () => doc.page.height - 80 - 240 - y - 70;
    if (room() < 120) { doc.addPage(); y = 60; }
    doc.font("b").fontSize(11).fill("#111827").text(t.evidence, X, y, { width: W }); y = doc.y + 6;
    row(t.fileHash, d.evidence.sha256);
    const ev = r.evidence;
    if (ev && ["image/jpeg", "image/png"].includes(ev.mime)) {
      const ih = Math.max(120, Math.min(260, room()));
      try { doc.image(ev.data, X, y, { fit: [W, ih], align: "center" }); y += ih + 8; } catch { doc.font("r").fontSize(9).fill("#6b7280").text(t.noPreview, X, y, { width: W }); y = doc.y + 6; }
    } else if (ev) { doc.font("r").fontSize(9).fill("#6b7280").text(t.noPreview, X, y, { width: W }); y = doc.y + 6; }
    if (ev) {
      try { doc.file(ev.data, { name: `evidencia-${d.order}.${ev.ext || "bin"}`, type: ev.mime, description: t.evidence, creationDate: new Date(ev.createdAt || r.issued_at) }); } catch { /* adjunto: mejor esfuerzo */ }
      doc.font("r").fontSize(8.5).fill("#4b5563").text(`📎 ${t.attached}`.replace("📎 ", ""), X, y, { width: W }); y = doc.y + 4;
    } else { doc.font("r").fontSize(8.5).fill("#6b7280").text(t.missing, X, y, { width: W }); y = doc.y + 4; }
  }
  if (r.kind === "proof") { y += 8; doc.font("r").fontSize(9).fill("#92400e").text(t.proofNote, X, y, { width: W }); y = doc.y; }

  // Verificación: QR + enlace + código
  y += 20;
  if (y + 150 + 70 > doc.page.height - 80) { doc.addPage(); y = 60; }
  doc.roundedRect(X, y, W, 150, 8).lineWidth(1).strokeColor("#c7d2fe").stroke();
  const qr = QRCode.create(r.verify_url, { errorCorrectionLevel: "M" }), n = qr.modules.size, cell = 120 / n;
  doc.fill("#000000");
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (qr.modules.get(i, j)) doc.rect(X + 15 + j * cell, y + 15 + i * cell, cell + 0.05, cell + 0.05).fill();
  const vx = X + 150, vw = W - 165;
  doc.fill("#111827").font("b").fontSize(11).text(t.verify, vx, y + 16, { width: vw });
  doc.font("r").fontSize(9).fill(PRIMARY).text(r.verify_url, vx, doc.y + 4, { width: vw, link: r.verify_url, underline: false });
  doc.fill("#6b7280").fontSize(9).text(t.code, vx, doc.y + 8, { width: vw });
  doc.fill("#111827").font("b").fontSize(16).text(r.code, vx, doc.y + 2, { width: vw, characterSpacing: 2 });
  y += 166;

  // Firma
  doc.font("b").fontSize(9).fill("#111827").text(`🔏 ${t.signed}: ${r.brand}`.replace("🔏 ", ""), X, y, { width: W });
  doc.font("r").fontSize(7.5).fill("#4b5563")
    .text(`${t.key}: ${r.key_id} · ${t.hash}: ${r.data_hash}`, X, doc.y + 3, { width: W })
    .text(`${t.signature}: ${r.signature}`, X, doc.y + 2, { width: W });
  doc.font("r").fontSize(7.5).fill("#6b7280").text(t.note, X, doc.page.height - 70, { width: W, align: "center" });
  doc.end();
  return done;
}

module.exports = { render, labels: T };
