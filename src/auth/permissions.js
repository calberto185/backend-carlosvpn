// Catálogo de pantallas (routeKey) y acciones, y roles de sistema por defecto.
// Los roles viven en MongoDB y se editan desde el panel; esto solo define el punto de partida.
// Las claves de pantalla siguen la convención del backend anterior (users, settings/plans, ...).
const ACTIONS = ["view", "create", "update", "delete"];
const ROUTE_KEYS = ["dashboard", "users", "subscriptions", "clients", "settings/plans", "settings/servers", "remnawave", "activity", "roles", "payments", "settings/payment-methods", "settings/countries", "notifications", "settings/general", "messages", "settings/shop", "settings/whatsapp", "settings/telegram", "settings/email", "monitor", "calendar"];

const ALL = { view: true, create: true, update: true, delete: true };
const VIEW = { view: true, create: false, update: false, delete: false };
const VIEW_EDIT = { view: true, create: false, update: true, delete: false };
const VIEW_CREATE_EDIT = { view: true, create: true, update: true, delete: false };

const DEFAULT_ROLES = [
  {
    name: "admin", label: "Administrador", color: "error", isSystem: true,
    description: "Acceso completo al panel de administración.",
    routePermissions: { dashboard: VIEW, users: ALL, subscriptions: ALL, clients: ALL, "settings/plans": ALL, "settings/servers": ALL, remnawave: ALL, activity: VIEW, roles: ALL, payments: ALL, "settings/payment-methods": ALL, "settings/countries": ALL, notifications: ALL, "settings/general": ALL, messages: ALL, "settings/shop": ALL, "settings/whatsapp": ALL, "settings/telegram": ALL, "settings/email": ALL, monitor: ALL, calendar: ALL },
  },
  {
    name: "manager", label: "Gerente", color: "warning", isSystem: true,
    description: "Gestión operativa: clientes, suscripciones y actividad (no gestiona usuarios del panel).",
    routePermissions: { dashboard: VIEW, clients: VIEW_CREATE_EDIT, subscriptions: VIEW_EDIT, "settings/plans": VIEW, activity: VIEW, payments: VIEW_EDIT, "settings/payment-methods": VIEW, "settings/countries": VIEW, notifications: VIEW_EDIT, "settings/general": VIEW, messages: VIEW_CREATE_EDIT, "settings/shop": VIEW, "settings/whatsapp": VIEW, "settings/telegram": VIEW, "settings/email": VIEW, monitor: VIEW, calendar: VIEW_CREATE_EDIT },
  },
  {
    name: "support", label: "Soporte", color: "info", isSystem: true,
    description: "Atención al cliente: solo consulta de clientes, suscripciones y planes.",
    routePermissions: { dashboard: VIEW, clients: VIEW, subscriptions: VIEW, "settings/plans": VIEW, payments: VIEW, notifications: VIEW, messages: VIEW_CREATE_EDIT }, // soporte atiende el chat; borrar, solo admin
  },
];

const NO_PERMS = { view: false, create: false, update: false, delete: false };
module.exports = { ACTIONS, ROUTE_KEYS, DEFAULT_ROLES, NO_PERMS };
