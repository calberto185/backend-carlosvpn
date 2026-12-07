// Catálogo de pantallas (routeKey) y acciones, y roles de sistema por defecto.
// Los roles viven en MongoDB y se editan desde el panel; esto solo define el punto de partida.
// Las claves de pantalla siguen la convención del backend anterior (users, settings/plans, ...).
const ACTIONS = ["view", "create", "update", "delete"];
const ROUTE_KEYS = ["dashboard", "users", "subscriptions", "clients", "settings/plans", "settings/servers", "remnawave", "activity", "roles", "payments", "settings/payment-methods", "settings/countries", "notifications", "settings/general", "messages", "settings/shop", "settings/whatsapp", "settings/telegram", "settings/email", "monitor", "calendar", "campaigns", "settings/legal", "apidocs", "reports", "finance", "promotions", "usage", "settings/brand", "settings/apps"];

const ALL = { view: true, create: true, update: true, delete: true };
const VIEW = { view: true, create: false, update: false, delete: false };
const VIEW_EDIT = { view: true, create: false, update: true, delete: false };
const VIEW_CREATE_EDIT = { view: true, create: true, update: true, delete: false };

const DEFAULT_ROLES = [
  {
    name: "admin", label: "Administrador", color: "error", isSystem: true,
    description: "Acceso completo al panel de administración.",
    routePermissions: { dashboard: VIEW, users: ALL, subscriptions: ALL, clients: ALL, "settings/plans": ALL, "settings/servers": ALL, remnawave: ALL, activity: VIEW, roles: ALL, payments: ALL, "settings/payment-methods": ALL, "settings/countries": ALL, notifications: ALL, "settings/general": ALL, messages: ALL, "settings/shop": ALL, "settings/whatsapp": ALL, "settings/telegram": ALL, "settings/email": ALL, monitor: ALL, calendar: ALL, campaigns: ALL, "settings/legal": ALL, apidocs: ALL, reports: ALL, finance: ALL, promotions: ALL, usage: ALL, "settings/brand": ALL, "settings/apps": ALL },
  },
  {
    name: "manager", label: "Gerente", color: "warning", isSystem: true,
    description: "Gestión operativa: clientes, suscripciones y actividad (no gestiona usuarios del panel).",
    routePermissions: { dashboard: VIEW, clients: VIEW_CREATE_EDIT, subscriptions: VIEW_EDIT, "settings/plans": VIEW, activity: VIEW, payments: VIEW_EDIT, "settings/payment-methods": VIEW, "settings/countries": VIEW, notifications: VIEW_EDIT, "settings/general": VIEW, messages: VIEW_CREATE_EDIT, "settings/shop": VIEW, "settings/brand": VIEW, "settings/apps": VIEW, "settings/whatsapp": VIEW, "settings/telegram": VIEW, "settings/email": VIEW, monitor: VIEW, calendar: VIEW_CREATE_EDIT, campaigns: VIEW_CREATE_EDIT, "settings/legal": VIEW, reports: VIEW_CREATE_EDIT, finance: VIEW, usage: VIEW },
  },
  {
    // Para la persona que ayuda en el día a día: atiende chats, confirma pagos, gestiona clientes y suscripciones y ve el
    // estado del sistema y la agenda. No ve ni cambia claves, servidores, ajustes, roles ni usuarios del panel; no borra.
    name: "assistant", label: "Asistente", color: "success", isSystem: true,
    description: "Atención diaria: chats, pagos, clientes y suscripciones. Sin acceso a claves, servidores ni ajustes.",
    routePermissions: { dashboard: VIEW, messages: VIEW_CREATE_EDIT, clients: VIEW_CREATE_EDIT, subscriptions: VIEW_CREATE_EDIT, payments: VIEW_EDIT, "settings/plans": VIEW, notifications: VIEW, calendar: VIEW_CREATE_EDIT, monitor: VIEW, reports: VIEW_CREATE_EDIT, usage: VIEW },
  },
  {
    name: "support", label: "Soporte", color: "info", isSystem: true,
    description: "Atención al cliente: solo consulta de clientes, suscripciones y planes.",
    routePermissions: { dashboard: VIEW, clients: VIEW, subscriptions: VIEW, "settings/plans": VIEW, payments: VIEW, notifications: VIEW, messages: VIEW_CREATE_EDIT }, // soporte atiende el chat; borrar, solo admin
  },
];

const NO_PERMS = { view: false, create: false, update: false, delete: false };
module.exports = { ACTIONS, ROUTE_KEYS, DEFAULT_ROLES, NO_PERMS };
