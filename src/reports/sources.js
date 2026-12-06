// Qué se puede sacar en un reporte: cada fuente es una sección del sistema con sus columnas (incluidas columnas
// calculadas y datos de otras colecciones, p. ej. el nombre del cliente en un pago). Nunca se exportan secretos:
// contraseñas, tokens, enlaces de suscripción, claves ni archivos.
const { phase } = require("../lib/lifecycle");

const L = (es, en, ru) => ({ es, en, ru: ru || en });
const col = (key, type, label, extra = {}) => ({ key, type, label, ...extra });
const pick = (names, lang = "es") => (names && (names[lang] || names.es || names.en || Object.values(names)[0])) || "";
const iso = (v) => (v ? new Date(v) : null);
const DAY = 86400e3;

async function maps(db) {
  const clients = await db.collection("clients").find({}).toArray();
  const plans = await db.collection("plans").find({}).toArray();
  const users = await db.collection("users").find({}).toArray();
  return { clients: new Map(clients.map((c) => [c.id, c])), plans: new Map(plans.map((p) => [p.id, p])), users: new Map(users.map((u) => [u.id, u])), clientList: clients, planList: plans };
}
const subPhase = (cfg, s, now) => (s.status === "revoked" ? "revoked" : s.status === "suspended" ? "suspended" : phase(cfg, s, now));

const SOURCES = [
  {
    key: "clients", perm: "clients", icon: "👥", label: L("Clientes", "Clients", "Клиенты"),
    columns: [
      col("name", "string", L("Nombre", "Name", "Имя"), { default: true }),
      col("email", "string", L("Correo", "Email", "Почта"), { default: true }),
      col("whatsapp", "string", L("WhatsApp", "WhatsApp")),
      col("phone", "string", L("Teléfono", "Phone", "Телефон")),
      col("telegram_id", "string", L("Telegram ID", "Telegram ID")),
      col("telegram_username", "string", L("Usuario de Telegram", "Telegram username", "Имя в Telegram"), { default: true }),
      col("country", "enum", L("País", "Country", "Страна"), { default: true }),
      col("lang", "enum", L("Idioma", "Language", "Язык")),
      col("source", "enum", L("Origen", "Source", "Источник")),
      col("state", "enum", L("Estado de la ficha", "Record state", "Статус записи")),
      col("pipeline_stage", "enum", L("Etapa", "Pipeline stage", "Этап")),
      col("tags", "array", L("Etiquetas", "Tags", "Метки")),
      col("service", "enum", L("Servicio", "Service", "Сервис"), { default: true, values: ["active", "expired", "suspended", "never"] }),
      col("subs_active", "number", L("Suscripciones activas", "Active subscriptions", "Активные подписки"), { default: true }),
      col("subs_total", "number", L("Suscripciones (total)", "Subscriptions (total)", "Подписки (всего)")),
      col("next_expiry", "date", L("Próximo vencimiento", "Next expiry", "Ближайшее окончание"), { default: true }),
      col("last_expiry", "date", L("Último vencimiento", "Last expiry", "Последнее окончание")),
      col("payments_paid", "number", L("Pagos confirmados", "Paid payments", "Оплаченные платежи")),
      col("last_payment", "date", L("Último pago", "Last payment", "Последний платёж")),
      col("registered", "boolean", L("Registrado", "Registered", "Зарегистрирован")),
      col("registered_at", "date", L("Fecha de registro", "Registered at", "Дата регистрации")),
      col("web_access", "boolean", L("Acceso web", "Web access", "Веб-доступ")),
      col("marketing_opt_out", "boolean", L("Sin promociones", "No promotions", "Без акций")),
      col("last_bot", "enum", L("Último bot usado", "Last bot used", "Последний бот")),
      col("createdAt", "date", L("Creado", "Created", "Создан"), { default: true }),
    ],
    presets: [
      { id: "active", label: L("Con VPN activa", "With active VPN", "С активным VPN"), filters: [{ col: "service", op: "in", value: ["active"] }] },
      { id: "lapsed30", label: L("Vencieron en los últimos 30 días", "Expired in the last 30 days", "Истекли за 30 дней"), filters: [{ col: "service", op: "in", value: ["expired"] }, { col: "last_expiry", op: "last_days", value: 30 }] },
      { id: "expiring7", label: L("Vencen en 7 días", "Expiring in 7 days", "Истекают через 7 дней"), filters: [{ col: "next_expiry", op: "next_days", value: 7 }] },
      { id: "never", label: L("Nunca compraron", "Never bought", "Не покупали"), filters: [{ col: "service", op: "in", value: ["never"] }] },
      { id: "newMonth", label: L("Nuevos este mes", "New this month", "Новые за месяц"), filters: [{ col: "createdAt", op: "this_month" }] },
    ],
    sort: { col: "createdAt", dir: "desc" },
    async load(db, cfg, { now }) {
      const subs = await db.collection("subscriptions").find({}).toArray();
      const pays = await db.collection("payments").find({}).toArray();
      const by = new Map(); for (const s of subs) if (s.client_id) (by.get(s.client_id) || by.set(s.client_id, []).get(s.client_id)).push(s);
      const pb = new Map(); for (const p of pays) if (p.client_id && p.state === "paid") (pb.get(p.client_id) || pb.set(p.client_id, []).get(p.client_id)).push(p);
      return (await db.collection("clients").find({}).toArray()).map((c) => {
        const ss = (by.get(c.id) || []).filter((s) => s.status !== "revoked");
        const ph = ss.map((s) => subPhase(cfg, s, now));
        const live = ss.filter((s, i) => ph[i] === "active" || ph[i] === "grace");
        const service = !ss.length ? "never" : live.length ? "active" : ph.every((p) => p === "suspended") ? "suspended" : "expired";
        const exp = ss.map((s) => new Date(s.expires_at).getTime()).filter(Boolean);
        const paid = pb.get(c.id) || [];
        return { id: c.id, name: c.name, email: c.email || "", whatsapp: c.whatsapp || "", phone: c.phone || "", telegram_id: c.telegram_id ? String(c.telegram_id) : "", telegram_username: c.telegram_username || "",
          country: c.country || "", lang: c.lang || "", source: c.source || "", state: c.state || "", pipeline_stage: c.pipeline_stage || "", tags: c.tags || [],
          service, subs_active: live.length, subs_total: ss.length, next_expiry: live.length ? new Date(Math.min(...live.map((s) => new Date(s.expires_at).getTime()))) : null,
          last_expiry: exp.length ? new Date(Math.max(...exp)) : null, payments_paid: paid.length, last_payment: paid.length ? new Date(Math.max(...paid.map((p) => new Date(p.paid_at || p.updatedAt).getTime()))) : null,
          registered: !!c.registered_at, registered_at: iso(c.registered_at), web_access: !!(c.portal && c.portal.password_hash), marketing_opt_out: !!c.marketing_opt_out, last_bot: c.last_bot || "", createdAt: iso(c.createdAt) };
      });
    },
  },
  {
    key: "subscriptions", perm: "subscriptions", icon: "🔑", label: L("Suscripciones", "Subscriptions", "Подписки"),
    columns: [
      col("label", "string", L("Etiqueta", "Label", "Метка"), { default: true }),
      col("client", "string", L("Cliente", "Client", "Клиент"), { default: true }),
      col("client_email", "string", L("Correo del cliente", "Client email", "Почта клиента")),
      col("client_country", "enum", L("País del cliente", "Client country", "Страна клиента")),
      col("plan", "enum", L("Plan", "Plan", "Тариф"), { default: true }),
      col("status", "enum", L("Estado", "Status", "Статус"), { default: true, values: ["active", "grace", "expired", "suspended", "revoked"] }),
      col("expires_at", "date", L("Vence", "Expires", "Истекает"), { default: true }),
      col("days_left", "number", L("Días restantes", "Days left", "Осталось дней"), { default: true }),
      col("panels", "array", L("Servidores", "Servers", "Серверы")),
      col("createdAt", "date", L("Creada", "Created", "Создана")),
    ],
    presets: [
      { id: "expiring7", label: L("Vencen en 7 días", "Expiring in 7 days", "Истекают через 7 дней"), filters: [{ col: "expires_at", op: "next_days", value: 7 }, { col: "status", op: "in", value: ["active", "grace"] }] },
      { id: "grace", label: L("En periodo de gracia", "In grace period", "В льготном периоде"), filters: [{ col: "status", op: "in", value: ["grace"] }] },
      { id: "expired", label: L("Vencidas", "Expired", "Истёкшие"), filters: [{ col: "status", op: "in", value: ["expired"] }] },
    ],
    sort: { col: "expires_at", dir: "asc" },
    async load(db, cfg, { now }) {
      const m = await maps(db);
      return (await db.collection("subscriptions").find({}).toArray()).map((s) => {
        const c = m.clients.get(s.client_id), p = m.plans.get(s.plan_id);
        const st = subPhase(cfg, s, now);
        return { id: s.id, label: s.label || "", client: c ? c.name : "", client_email: c ? c.email || "" : "", client_country: c ? c.country || "" : "", plan: p ? pick(p.names) : s.plan_id || "",
          status: st, expires_at: iso(s.expires_at), days_left: s.expires_at ? Math.ceil((new Date(s.expires_at).getTime() - now) / DAY) : null, panels: (s.accounts || []).map((a) => a.panel_id), createdAt: iso(s.createdAt) };
      });
    },
  },
  {
    key: "payments", perm: "payments", icon: "💳", label: L("Pagos", "Payments", "Платежи"),
    columns: [
      col("createdAt", "date", L("Fecha", "Date", "Дата"), { default: true }),
      col("client", "string", L("Cliente", "Client", "Клиент"), { default: true }),
      col("client_email", "string", L("Correo del cliente", "Client email", "Почта клиента")),
      col("country", "enum", L("País", "Country", "Страна"), { default: true }),
      col("plan", "enum", L("Plan", "Plan", "Тариф"), { default: true }),
      col("amount", "number", L("Importe", "Amount", "Сумма"), { default: true }),
      col("currency", "enum", L("Moneda", "Currency", "Валюта"), { default: true }),
      col("method", "enum", L("Método", "Method", "Способ"), { default: true }),
      col("state", "enum", L("Estado", "State", "Статус"), { default: true, values: ["pending", "verifying", "paid", "rejected", "expired"] }),
      col("source", "enum", L("Canal de compra", "Sales channel", "Канал продажи")),
      col("renew_mode", "enum", L("Tipo", "Type", "Тип"), { values: ["new", "keep", "replace"] }),
      col("reference", "string", L("Referencia", "Reference", "Номер операции")),
      col("has_proof", "boolean", L("Con comprobante", "With receipt", "С чеком")),
      col("paid_at", "date", L("Confirmado", "Confirmed at", "Подтверждён")),
      col("confirmed_by", "string", L("Confirmado por", "Confirmed by", "Кем подтверждён")),
      col("reject_reason", "string", L("Motivo de rechazo", "Reject reason", "Причина отказа")),
    ],
    presets: [
      { id: "paidMonth", label: L("Pagados este mes", "Paid this month", "Оплачено за месяц"), filters: [{ col: "state", op: "in", value: ["paid"] }, { col: "paid_at", op: "this_month" }] },
      { id: "paidLastMonth", label: L("Pagados el mes pasado", "Paid last month", "Оплачено в прошлом месяце"), filters: [{ col: "state", op: "in", value: ["paid"] }, { col: "paid_at", op: "last_month" }] },
      { id: "verifying", label: L("Por verificar", "To verify", "Ждут проверки"), filters: [{ col: "state", op: "in", value: ["verifying"] }] },
      { id: "rejected", label: L("Rechazados", "Rejected", "Отклонённые"), filters: [{ col: "state", op: "in", value: ["rejected"] }] },
    ],
    sort: { col: "createdAt", dir: "desc" },
    async load(db) {
      const m = await maps(db);
      const now = new Date();
      return (await db.collection("payments").find({}).toArray()).map((p) => {
        const c = m.clients.get(p.client_id);
        const state = p.state === "pending" && p.expires_at && new Date(p.expires_at) < now ? "expired" : p.state;
        const by = p.confirmed_by && m.users.get(p.confirmed_by);
        return { id: p.id, createdAt: iso(p.createdAt), client: c ? c.name : "", client_email: c ? c.email || "" : "", country: p.country || "", plan: p.plan_snapshot ? pick(p.plan_snapshot.names) : p.plan_id || "",
          amount: Number(p.amount) || 0, currency: p.currency || "", method: p.method_snapshot ? pick(p.method_snapshot.names) : p.method_id || "", state, source: p.source || "", renew_mode: p.renew_mode || "new",
          reference: p.reference || "", has_proof: !!(p.evidence_file || p.evidence_msg || p.evidence_url), paid_at: iso(p.paid_at), confirmed_by: by ? by.email : p.confirmed_by || "", reject_reason: p.reject_reason || "" };
      });
    },
  },
  {
    key: "plans", perm: "settings/plans", icon: "📦", label: L("Planes", "Plans", "Тарифы"),
    columns: [
      col("id", "string", L("Código", "Code", "Код"), { default: true }),
      col("name", "string", L("Nombre", "Name", "Название"), { default: true }),
      col("price", "number", L("Precio base", "Base price", "Базовая цена"), { default: true }),
      col("currency", "enum", L("Moneda", "Currency", "Валюта"), { default: true }),
      col("duration_days", "number", L("Días", "Days", "Дней"), { default: true }),
      col("traffic", "string", L("Tráfico", "Traffic", "Трафик"), { default: true }),
      col("hwid_limit", "number", L("Dispositivos", "Devices", "Устройства"), { default: true }),
      col("country_prices", "number", L("Países con precio propio", "Countries with own price", "Страны со своей ценой")),
      col("active", "boolean", L("Activo", "Active", "Активен"), { default: true }),
      col("visible", "boolean", L("Visible", "Visible", "Виден")),
      col("subs_active", "number", L("Suscripciones activas", "Active subscriptions", "Активные подписки"), { default: true }),
      col("revenue_paid", "number", L("Pagos confirmados", "Paid payments", "Оплаченные платежи")),
    ],
    presets: [{ id: "active", label: L("Planes activos", "Active plans", "Активные тарифы"), filters: [{ col: "active", op: "true" }] }],
    sort: { col: "name", dir: "asc" },
    async load(db, cfg, { now }) {
      const subs = await db.collection("subscriptions").find({}).toArray();
      const pays = await db.collection("payments").find({ state: "paid" }).toArray();
      return (await db.collection("plans").find({}).toArray()).map((p) => ({ id: p.id, name: pick(p.names), price: Number(p.price && p.price.amount) || 0, currency: (p.price && p.price.currency) || "", duration_days: p.duration_days,
        traffic: p.traffic && p.traffic.mode === "limited" ? `${p.traffic.gb} GB` : "∞", hwid_limit: p.hwid_limit ?? null, country_prices: (p.country_prices || []).length, active: !!p.active, visible: p.visible !== false,
        subs_active: subs.filter((s) => s.plan_id === p.id && ["active", "grace"].includes(subPhase(cfg, s, now))).length, revenue_paid: pays.filter((x) => x.plan_id === p.id).length }));
    },
  },
  {
    key: "methods", perm: "settings/payment-methods", icon: "🏦", label: L("Métodos de pago", "Payment methods", "Способы оплаты"),
    columns: [col("id", "string", L("Código", "Code", "Код"), { default: true }), col("name", "string", L("Nombre", "Name", "Название"), { default: true }), col("type", "enum", L("Tipo", "Type", "Тип"), { default: true }),
      col("countries", "array", L("Países", "Countries", "Страны"), { default: true }), col("active", "boolean", L("Activo", "Active", "Активен"), { default: true }), col("paid", "number", L("Pagos confirmados", "Paid payments", "Оплаченные платежи"), { default: true })],
    sort: { col: "name", dir: "asc" },
    async load(db) {
      const pays = await db.collection("payments").find({ state: "paid" }).toArray();
      return (await db.collection("payment_methods").find({}).toArray()).map((m) => ({ id: m.id, name: pick(m.names), type: m.type, countries: m.countries || [], active: !!m.active, paid: pays.filter((p) => p.method_id === m.id).length }));
    },
  },
  {
    key: "countries", perm: "settings/countries", icon: "🌍", label: L("Países", "Countries", "Страны"),
    columns: [col("code", "string", L("Código", "Code", "Код"), { default: true }), col("name", "string", L("Nombre", "Name", "Название"), { default: true }), col("currency", "enum", L("Moneda", "Currency", "Валюта"), { default: true }),
      col("active", "boolean", L("Se vende", "Selling", "Продаём"), { default: true }), col("visible", "boolean", L("Visible", "Visible", "Видна")), col("clients", "number", L("Clientes", "Clients", "Клиенты"), { default: true })],
    presets: [{ id: "selling", label: L("Donde se vende", "Where we sell", "Где продаём"), filters: [{ col: "active", op: "true" }] }],
    sort: { col: "clients", dir: "desc" },
    async load(db) {
      const cl = await db.collection("clients").find({}).toArray();
      return (await db.collection("countries").find({}).toArray()).map((c) => ({ code: c.code, name: c.name, currency: c.currency || "", active: !!c.active, visible: c.visible !== false, clients: cl.filter((x) => x.country === c.code).length }));
    },
  },
  {
    key: "messages", perm: "messages", icon: "💬", label: L("Mensajes de soporte", "Support messages", "Сообщения поддержки"),
    columns: [col("createdAt", "date", L("Fecha", "Date", "Дата"), { default: true }), col("client", "string", L("Cliente", "Client", "Клиент"), { default: true }),
      col("direction", "enum", L("Sentido", "Direction", "Направление"), { default: true, values: ["in", "out"] }), col("channel", "enum", L("Canal", "Channel", "Канал"), { default: true }),
      col("text", "string", L("Texto", "Text", "Текст"), { default: true }), col("read", "boolean", L("Leído", "Read", "Прочитано")), col("by", "string", L("Respondió", "Answered by", "Ответил"))],
    presets: [{ id: "unread", label: L("Sin leer", "Unread", "Непрочитанные"), filters: [{ col: "direction", op: "in", value: ["in"] }, { col: "read", op: "false" }] }],
    sort: { col: "createdAt", dir: "desc" },
    async load(db) {
      const m = await maps(db);
      return (await db.collection("messages").find({}).toArray()).map((x) => ({ createdAt: iso(x.createdAt), client: (m.clients.get(x.client_id) || {}).name || "", direction: x.direction, channel: x.channel || "",
        text: String(x.text || "").slice(0, 1000), read: !!x.read, by: x.by_name || (x.by && m.users.get(x.by) ? m.users.get(x.by).email : x.by || "") }));
    },
  },
  {
    key: "notifications", perm: "notifications", icon: "📨", label: L("Avisos enviados", "Sent notices", "Отправленные уведомления"),
    columns: [col("createdAt", "date", L("Fecha", "Date", "Дата"), { default: true }), col("kind", "enum", L("Tipo", "Type", "Тип"), { default: true }), col("channel", "enum", L("Canal", "Channel", "Канал"), { default: true }),
      col("client", "string", L("Cliente", "Client", "Клиент"), { default: true }), col("state", "enum", L("Estado", "State", "Статус"), { default: true, values: ["pending", "sending", "sent", "failed", "expired"] }),
      col("attempts", "number", L("Intentos", "Attempts", "Попытки")), col("error", "string", L("Error", "Error", "Ошибка")), col("campaign", "string", L("Campaña", "Campaign", "Рассылка"))],
    presets: [{ id: "failed", label: L("Fallidos", "Failed", "Неудачные"), filters: [{ col: "state", op: "in", value: ["failed", "expired"] }] }],
    sort: { col: "createdAt", dir: "desc" },
    async load(db) {
      const m = await maps(db);
      const camps = new Map((await db.collection("campaigns").find({}).toArray()).map((c) => [c.id, c.name]));
      return (await db.collection("outbox").find({}).toArray()).map((x) => ({ createdAt: iso(x.createdAt), kind: x.kind, channel: x.channel, client: (m.clients.get(x.client_id) || {}).name || "", state: x.state, attempts: x.attempts || 0,
        error: String(x.error || "").slice(0, 300), campaign: x.campaign_id ? camps.get(x.campaign_id) || "" : "" }));
    },
  },
  {
    key: "campaigns", perm: "campaigns", icon: "📣", label: L("Campañas", "Campaigns", "Рассылки"),
    columns: [col("name", "string", L("Nombre", "Name", "Название"), { default: true }), col("state", "enum", L("Estado", "State", "Статус"), { default: true }), col("channels", "array", L("Canales", "Channels", "Каналы"), { default: true }),
      col("targets", "number", L("Destinatarios", "Recipients", "Получатели"), { default: true }), col("sent", "number", L("Entregados", "Delivered", "Доставлено"), { default: true }), col("failed", "number", L("Fallidos", "Failed", "Ошибки"), { default: true }),
      col("sent_at", "date", L("Enviada", "Sent at", "Отправлена"), { default: true }), col("createdAt", "date", L("Creada", "Created", "Создана"))],
    sort: { col: "createdAt", dir: "desc" },
    async load(db) {
      const out = await db.collection("outbox").find({}).toArray();
      return (await db.collection("campaigns").find({}).toArray()).map((c) => { const it = out.filter((x) => x.campaign_id === c.id);
        return { name: c.name, state: c.state, channels: c.channels || [], targets: c.targets || 0, sent: it.filter((x) => x.state === "sent").length, failed: it.filter((x) => ["failed", "expired"].includes(x.state)).length, sent_at: iso(c.sent_at), createdAt: iso(c.createdAt) }; });
    },
  },
  {
    key: "activity", perm: "activity", icon: "📜", label: L("Actividad del panel", "Panel activity", "Активность в панели"),
    columns: [col("at", "date", L("Fecha", "Date", "Дата"), { default: true }), col("user", "string", L("Usuario", "User", "Пользователь"), { default: true }), col("role", "enum", L("Rol", "Role", "Роль"), { default: true }),
      col("action", "enum", L("Acción", "Action", "Действие"), { default: true }), col("target", "string", L("Objeto", "Target", "Объект"), { default: true }), col("ip", "string", L("IP", "IP"))],
    sort: { col: "at", dir: "desc" },
    async load(db) {
      const m = await maps(db);
      return (await db.collection("audit_log").find({}).toArray()).map((a) => ({ at: iso(a.at), user: a.actor_id ? (m.users.get(a.actor_id) || {}).email || a.actor_id : "", role: a.actor_role || "", action: a.action, target: a.target || "", ip: a.ip || "" }));
    },
  },
  {
    key: "users", perm: "users", icon: "🧑‍💼", label: L("Usuarios del panel", "Panel users", "Пользователи панели"),
    columns: [col("email", "string", L("Correo", "Email", "Почта"), { default: true }), col("name", "string", L("Nombre", "Name", "Имя"), { default: true }), col("role", "enum", L("Rol", "Role", "Роль"), { default: true }),
      col("status", "enum", L("Estado", "Status", "Статус"), { default: true }), col("language", "enum", L("Idioma", "Language", "Язык")), col("createdAt", "date", L("Creado", "Created", "Создан"), { default: true })],
    sort: { col: "email", dir: "asc" },
    async load(db) { return (await db.collection("users").find({}).toArray()).map((u) => ({ email: u.email, name: u.name || "", role: u.role, status: u.status, language: u.language || "", createdAt: iso(u.createdAt) })); },
  },
  {
    key: "calendar", perm: "calendar", icon: "📅", label: L("Agenda", "Calendar", "Календарь"),
    columns: [col("date", "date", L("Fecha", "Date", "Дата"), { default: true }), col("title", "string", L("Título", "Title", "Название"), { default: true }), col("category", "enum", L("Tipo", "Type", "Тип"), { default: true }),
      col("done", "boolean", L("Hecho", "Done", "Выполнено"), { default: true }), col("notes", "string", L("Notas", "Notes", "Заметки"))],
    sort: { col: "date", dir: "asc" },
    async load(db, _cfg, { user = null } = {}) { const cal = require("../monitor/calendar"); return (await db.collection("calendar_events").find({}).toArray()).filter((e) => cal.canSee(e, user)).map((e) => ({ date: e.date ? new Date(`${e.date}T12:00:00Z`) : null, title: e.title, category: e.category, done: !!e.done, notes: e.notes || "" })); },
  },
  {
    key: "finance", perm: "finance", icon: "💰", label: L("Finanzas (movimientos)", "Finance (transactions)", "Финансы (операции)"),
    columns: [
      col("date", "date", L("Fecha", "Date", "Дата"), { default: true }),
      col("type", "enum", L("Tipo", "Type", "Тип"), { default: true, values: ["income", "expense", "refund", "transfer"] }),
      col("category", "enum", L("Categoría", "Category", "Категория"), { default: true }),
      col("description", "string", L("Descripción", "Description", "Описание"), { default: true }),
      col("counterparty", "string", L("Cliente / proveedor", "Client / supplier", "Клиент / поставщик"), { default: true }),
      col("amount", "number", L("Importe", "Amount", "Сумма"), { default: true }),
      col("currency", "enum", L("Moneda", "Currency", "Валюта"), { default: true }),
      col("base", "number", L("Importe en moneda base", "Amount in base currency", "Сумма в базовой валюте"), { default: true }),
      col("fee", "number", L("Comisión estimada", "Estimated fee", "Оценка комиссии")),
      col("account", "enum", L("Cuenta", "Account", "Счёт")),
      col("to_account", "enum", L("Cuenta destino", "Target account", "Счёт назначения")),
      col("reference", "string", L("Referencia", "Reference", "Номер операции")),
      col("status", "enum", L("Estado", "Status", "Статус"), { values: ["active", "void"] }),
      col("by", "string", L("Registrado por", "Recorded by", "Кем записано")),
    ],
    presets: [
      { id: "month", label: L("Este mes", "This month", "Этот месяц"), filters: [{ col: "date", op: "this_month" }] },
      { id: "expenses", label: L("Egresos del mes", "Expenses this month", "Расходы за месяц"), filters: [{ col: "type", op: "in", value: ["expense"] }, { col: "date", op: "this_month" }] },
      { id: "lastMonth", label: L("Mes pasado", "Last month", "Прошлый месяц"), filters: [{ col: "date", op: "last_month" }] },
    ],
    sort: { col: "date", dir: "desc" },
    async load(db) { return (await require("../finance").ledger(db, {})).rows.map((r) => ({ ...r, date: new Date(`${r.date}T12:00:00Z`) })); },
  },
  {
    key: "api", perm: "apidocs", icon: "🧩", label: L("Uso de la API", "API usage", "Использование API"),
    columns: [col("route", "string", L("Ruta", "Route", "Маршрут"), { default: true }), col("calls", "number", L("Llamadas", "Calls", "Вызовы"), { default: true }), col("errors4", "number", L("Errores 4xx", "4xx errors", "Ошибки 4xx"), { default: true }),
      col("errors5", "number", L("Errores 5xx", "5xx errors", "Ошибки 5xx"), { default: true }), col("avg_ms", "number", L("Promedio (ms)", "Average (ms)", "Среднее (мс)"), { default: true }), col("last", "date", L("Último uso", "Last used", "Последний вызов"), { default: true })],
    sort: { col: "calls", dir: "desc" },
    async load(db) { return (await db.collection("api_stats").find({}).toArray()).map((s) => ({ route: s.id, calls: s.count || 0, errors4: s.e4 || 0, errors5: s.e5 || 0, avg_ms: s.count ? Math.round((s.ms / s.count) * 10) / 10 : 0, last: s.last ? new Date(s.last) : null })); },
  },
];

module.exports = { SOURCES };
