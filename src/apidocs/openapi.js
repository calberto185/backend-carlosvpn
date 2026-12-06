// Documento OpenAPI 3.0 de toda la API, armado con el catálogo de rutas (siempre al día) y las formas aprendidas.
// Se puede importar en Postman, Insomnia o Swagger Editor.
const { TAGS, AUTH } = require("./catalog");

const SEC = {
  admin: [{ apiToken: [] }, { panelSession: [] }],
  service: [{ serviceKey: [] }],
  client: [{ clientSession: [] }],
};
function build({ routes, stats, cfg }) {
  const paths = {};
  const servers = [...new Set([cfg.panelUrl, cfg.publicBaseUrl, cfg.portalUrl, cfg.shopUrl].filter(Boolean))].map((url) => ({ url }));
  for (const r of routes) {
    const p = r.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    const s = stats.get(r.key) || {};
    const op = {
      tags: [TAGS[r.tag] || r.tag], summary: `${r.method} ${r.path}`, operationId: `${r.method.toLowerCase()}_${r.path.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "")}`,
      description: [AUTH[r.auth], r.permission ? `Permiso: ${r.permission.key}${r.permission.action ? ` (${r.permission.action})` : ""}` : "", s.count ? `Llamadas registradas: ${s.count}` : "Aún sin llamadas registradas: los cuerpos se documentan solos con el uso."].filter(Boolean).join("\n\n"),
      parameters: [
        ...r.params.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } })),
        ...Object.entries((s.query && s.query.properties) || {}).map(([name, sc]) => ({ name, in: "query", required: false, schema: sc.anyOf ? { type: "string" } : { type: sc.type === "object" ? "string" : sc.type || "string" } })),
      ],
      responses: {},
      ...(SEC[r.auth] ? { security: SEC[r.auth] } : { security: [] }),
      ...(r.permission ? { "x-permission": r.permission } : {}),
      "x-auth": r.auth,
    };
    if (["POST", "PUT", "PATCH", "DELETE"].includes(r.method) && s.req) op.requestBody = { required: true, content: { "application/json": { schema: s.req } } };
    const codes = Object.keys(s.statuses || {}).sort();
    for (const c of codes.length ? codes : ["200"]) {
      op.responses[c] = { description: Number(c) < 400 ? "OK" : "Error" };
      if (Number(c) < 400 && s.res) op.responses[c].content = { "application/json": { schema: s.res } };
    }
    if (r.auth === "admin") { op.responses["401"] ||= { description: "Sin sesión o token inválido" }; op.responses["403"] ||= { description: "Sin permiso" }; }
    (paths[p] ||= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: "3.0.3",
    info: { title: `${cfg.brandName || "Carlos VPN"} API`, version: new Date().toISOString().slice(0, 10),
      description: "Documentación generada automáticamente a partir de las rutas del backend. Los cuerpos de petición y respuesta se aprenden del uso real (solo nombres de campos y tipos). Para integrarte usa un token de API: `Authorization: Bearer cvpn_…`, creado en el panel → API → Tokens, con los permisos del rol elegido." },
    servers,
    tags: [...new Set(routes.map((r) => TAGS[r.tag] || r.tag))].map((name) => ({ name })),
    components: { securitySchemes: {
      apiToken: { type: "http", scheme: "bearer", bearerFormat: "cvpn_…", description: "Token de API creado en el panel (permisos del rol asignado)" },
      panelSession: { type: "apiKey", in: "cookie", name: "cvpn_session", description: "Sesión del panel (navegador)" },
      serviceKey: { type: "apiKey", in: "header", name: "X-Service-Key", description: "Clave interna de los bots (BOT_API_KEY)" },
      clientSession: { type: "apiKey", in: "cookie", name: "cvpn_portal", description: "Sesión del área de clientes" },
    } },
    paths,
  };
}

module.exports = { build };
