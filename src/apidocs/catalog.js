// Catálogo de rutas: se lee del propio Express en cada consulta, así cualquier ruta nueva aparece sola.
// Por cada ruta: método, ruta, grupo, cómo se autentica y qué permiso exige (lo dice el guardián requirePerm).
const TAGS = {
  auth: "Sesión del panel", users: "Usuarios del panel", roles: "Roles", clients: "Clientes", subscriptions: "Suscripciones", plans: "Planes", panels: "Servidores",
  remna: "Remnawave", payments: "Pagos", "payment-methods": "Métodos de pago", countries: "Países", notifications: "Avisos", settings: "Ajustes", messages: "Mensajes", inbox: "Mensajes",
  bot: "API de los bots (clave de servicio)", portal: "Área de clientes", shop: "Tienda pública", "shop-admin": "Tienda (panel)", webhooks: "Webhooks de pasarelas",
  "whatsapp-admin": "WhatsApp (panel)", "telegram-admin": "Telegram (panel)", "email-admin": "Correo (panel)", monitor: "Estado del sistema", calendar: "Agenda",
  campaigns: "Campañas", "legal-admin": "Textos legales", apidocs: "API y tokens", i18n: "Idiomas", s: "Suscripción (agregador)", health: "Salud",
};
const AUTH = {
  admin: "Panel: sesión de usuario o token de API (Authorization: Bearer cvpn_…)",
  service: "Clave de servicio de los bots (X-Service-Key)",
  client: "Sesión de cliente del área web (cookie)",
  signature: "Firma del proveedor (webhook)",
  public: "Pública",
  subscription: "Token de suscripción en la URL",
};

function tagOf(path) {
  const seg = path.split("/").filter(Boolean);
  if (seg[0] === "s") return "s";
  if (seg[0] !== "api") return seg[0] || "health";
  return seg[1] || "api";
}
function authOf(path, guards) {
  if (guards.some((g) => g.kind === "admin")) return "admin";
  if (guards.some((g) => g.kind === "client")) return "client";
  if (path.startsWith("/api/bot/")) return "service";
  if (path.startsWith("/api/webhooks/")) return "signature";
  if (path.startsWith("/s/")) return "subscription";
  return "public";
}

// Recorre la pila de Express (rutas y routers montados) y devuelve cada ruta una vez por método.
function routes(app) {
  const out = new Map();
  const walk = (stack) => {
    for (const layer of stack || []) {
      if (layer.route && typeof layer.route.path === "string") {
        const path = layer.route.path;
        const guards = layer.route.stack.map((l) => l.handle && l.handle.apidoc).filter(Boolean);
        const perm = guards.find((g) => g.kind === "admin" && g.key);
        for (const m of Object.keys(layer.route.methods || {})) {
          const method = m.toUpperCase();
          if (method === "_ALL") continue;
          const key = `${method} ${path}`;
          if (out.has(key)) continue;
          out.set(key, { key, method, path, tag: tagOf(path), auth: authOf(path, guards), permission: perm ? { key: perm.key, action: perm.action } : null, params: (path.match(/:([A-Za-z0-9_]+)/g) || []).map((p) => p.slice(1)) });
        }
      } else if (layer.handle && layer.handle.stack) walk(layer.handle.stack);
    }
  };
  walk(app._router && app._router.stack);
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

module.exports = { routes, TAGS, AUTH, tagOf };
