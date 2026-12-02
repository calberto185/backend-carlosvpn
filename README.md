# Carlos VPN (КарлосВПН) — backend

Node.js. Fuente de verdad del servicio y agregador de suscripción en `https://vpn.carlosvm.me/s/<token>`.

## Estado (fase 1)
- Proveedor Remnawave: obtiene la suscripción de cada cuenta del cliente (reenvía HWID y User-Agent).
- PasarGuard: reservado, lanza "no implementado".
- Agregador `GET /s/:token`: base64, JSON Xray, sing-box y Clash; cabeceras de marca y consumo sumado; tolera paneles caídos; límite de peticiones.
- Ruteo para Happ: el agregador envía la cabecera `routing` (perfil en `src/aggregator/happ-routing.json`, listas RoscomVPN): lo ruso sale directo desde el cliente y lo bloqueado en Rusia va por el VPN. Las reglas del JSON Xray y de Mihomo viven en las plantillas de Remnawave (`infra-carlosvpn/remnawave`). `HAPP_ROUTING=off` lo desactiva. Actualización de la suscripción cada 1 h por defecto (`SUB_UPDATE_INTERVAL_HOURS`).
- Ajustes desde el panel (`/settings`, permiso `settings/general`): nombre de la suscripción en las apps, mensaje bajo el nombre (uno por idioma, máx. 200 caracteres) y enlaces de los botones ⓘ y Telegram de Happ. Se guardan en la colección `settings` (documento `general`); un campo vacío usa el `.env` (`SUB_TITLE`, `SUPPORT_URL`, `PROFILE_WEB_URL`). El agregador los lee con caché de 30 s y se renuevan al guardar.
- Suscripción vencida, suspendida o reemplazada: en vez de un error, el agregador responde 200 con "servidores-mensaje" que no conectan (`⏰ Suscripción vencida`, `💬 Renovar: t.me/...`) en el formato e idioma del cliente, más anuncio y botón de renovar. Así la app deja de mostrar los servidores viejos. `EXPIRED_RESPONSE=403` vuelve al error.
- Funciones de proveedor de Happ (`HAPP_PROVIDER_ID=<tu Provider ID de happ-proxy.com>`; se envía en la cabecera `providerid`): bloque rojo/azul con botón "Renovar VPN" (vencida, en gracia o a 3 días de vencer), configuración de servidores oculta, HWID obligatorio, recordatorios diarios y `fallback-url` hacia el primer dominio de `FALLBACK_SUB_DOMAIN` (dominios extra separados por espacio, que Caddy también sirve; el resto queda de reserva).
- Idiomas: es, en, ru, zh, ar (RTL), hi, bn. Catálogo en `src/i18n/locales`, API `GET /i18n/locales` y `GET /i18n/:codigo`. Los errores del agregador salen en el idioma del usuario.
- Administración por consola (`src/cli.js`): registrar paneles y crear/suspender suscripciones. En el VPS: `cd /opt/carlosvpn && docker compose exec backend node src/cli.js help`.
- Pruebas: `npm test` (31, con panel simulado).

## Pendiente de validar con el panel real
- User-Agent que usa Remnawave para elegir cada formato cuando se fuerza `?format=` (`src/aggregator/detect.js`, `FORMAT_UA`).
- Que Happ registre el HWID a través del agregador.
- Rutas y formato de la API de Remnawave de tu versión (service.carlosvm.me/api/docs).

## Arranque
```
cp .env.example .env     # rellena ENCRYPTION_KEY (openssl rand -hex 32)
npm install
npm test
npm start
```

## Datos que espera el agregador (MongoDB)
`panels`: `{ id, provider: "remnawave", sub_url: "https://sub.carlosvm.me" }`
`subscriptions`: `{ sub_token, status: "active", expires_at, accounts: [{ panel_id, short_uuid, status: "active" }] }`

## Seguridad
Token de 32 caracteres; los inválidos y los desconocidos responden igual (404). No subas `.env` a GitHub.


## Gestión: usuarios, roles, planes y clientes (fase 2a)

**Roles en la base de datos**, con permisos por pantalla y acción (`view`, `create`, `update`, `delete`), como en el backend anterior.
Pantallas: `dashboard`, `users`, `subscriptions`, `settings/plans`, `settings/servers`, `remnawave`, `activity`, `roles`
(catálogo en `src/auth/permissions.js`). Al arrancar se crean los roles de sistema que falten y se añaden las pantallas nuevas **sin pisar lo que hayas editado**.

| Rol | Alcance por defecto |
|---|---|
| `admin` | Todo. No se puede restringir ni eliminar. |
| `manager` | Clientes (ver, crear, editar), suscripciones (ver, suspender, reanudar, extender), planes y actividad en lectura |
| `support` | Solo consulta: clientes, suscripciones y planes |
| `client` | No entra al panel; solo `/api/me` |
| propios | Los que crees desde el panel de roles (`POST /api/roles`) |

**Primer administrador (en el VPS):**
```
docker compose exec backend node src/cli.js user:create --email tu@correo.com --role admin --lang es
docker compose exec backend node src/cli.js plan:seed --panel rw1
```
La contraseña se genera y se muestra una sola vez. Los planes de ejemplo nacen inactivos y con precio 0.

**Sesiones:** `POST /api/auth/login` con `{email, password}`. Por defecto la sesión va en una cookie `HttpOnly` (web). Con `"mode":"token"` devuelve un token para bots y scripts (`Authorization: Bearer ...`). Con cookie, las peticiones que modifican datos deben llevar `X-Requested-With: carlosvpn`. Máximo 10 intentos de login por minuto por IP y por correo. Las contraseñas se guardan con hash scrypt (no reversible).

| Método y ruta | Pantalla y acción |
|---|---|
| `POST /api/auth/login`, `POST /api/auth/logout`, `GET/PATCH /api/me` (idioma) | solo sesión |
| `GET /api/plans` · `POST /api/plans` · `PATCH /api/plans/:id` | `settings/plans`: view · create · update |
| `GET /api/panels` | `settings/servers`: view |
| `GET /api/subscriptions`, `GET /api/subscriptions/:id` (enlace completo, queda en bitácora) | `subscriptions`: view |
| `POST /api/subscriptions` | `subscriptions`: create |
| `POST /api/subscriptions/:id/suspend`, `/resume`, `/extend` | `subscriptions`: update |
| `GET /api/users` · `POST /api/users` (contraseña temporal, se muestra una vez) | `users`: view · create |
| `GET /api/audit` | `activity`: view |
| `GET /api/roles` · `POST /api/roles` · `PATCH /api/roles/:id` · `DELETE /api/roles/:id` · `POST /api/roles/sync-routes` | `roles`: view · create · update · delete · update |
| `GET /api/roles/:name` | cualquier sesión |

Los cambios en un rol se aplican de inmediato. No se puede borrar un rol de sistema ni uno con usuarios asignados.
La lista de suscripciones nunca expone el token ni el `short_uuid` de los paneles. Toda acción sensible se registra en `audit_log`.

## Remnawave (administración del panel)

Cada panel guarda `api_url` y el token de API **cifrado** (AES-256-GCM con `ENCRYPTION_KEY`). El token nunca se pasa por argumentos ni por chat:

```bash
cd /opt/carlosvpn
docker compose exec backend node src/cli.js panel:set-token --id rw1 --api-url https://service.carlosvm.me   # pide el token sin mostrarlo
docker compose exec backend node src/cli.js panel:check --id rw1                                              # solo lectura
```

`panel:check` consulta salud, estadísticas, nodos y squads. Hasta que pase, la integración se considera **sin verificar** contra tu versión de Remnawave.

API (todas con sesión y permisos por pantalla):

| Ruta | Permiso |
|---|---|
| `GET /api/remna/{check,nodes,hosts,squads,stats}?panel=<id>` | `remnawave` view |
| `POST /api/remna/nodes/:uuid/{enable,disable,restart}?panel=<id>` | `remnawave` update |
| `POST /api/subscriptions/provision` `{plan_id,label,language,email,telegram_id}` | `subscriptions` create |
| `POST /api/subscriptions/:id/{suspend,resume,extend}` (propagan al panel; devuelven `panel_sync`) | `subscriptions` update |
| `POST /api/subscriptions/:id/{reset-traffic,revoke}` | `subscriptions` update |
| `GET /api/subscriptions/:id/hwid`, `DELETE /api/subscriptions/:id/hwid/:panel/:hwid` | view / update |

Suspender, reanudar o extender se aplica primero en la plataforma (el agregador deja de servir al instante) y después en el panel; si el panel falla, el resultado se informa en `panel_sync` y queda en la bitácora. Aprovisionar crea el usuario en cada panel del plan y, si alguno falla, deshace los ya creados.

## Planes y clientes (CRM)

- **Planes:** además de nombre, precio, duración, tráfico y dispositivos, llevan `descriptions` y `features` por idioma, `country_prices` (precio distinto por país; si no hay, se usa el base), `visible` y `main`. `GET /api/plans?country=PE` añade `display_price`.
- **Clientes:** colección `clients` (nunca entran al panel). Campos: nombre, email, WhatsApp (E.164), `telegram_id`, país, idioma, `tags`, `pipeline_stage` (lead, contactado, activo, riesgo, inactivo), `source`, `state`, notas internas. Rutas `/api/clients` con la pantalla `clients` (soporte solo consulta; gerente opera). Una suscripción se enlaza con `client_id`, también al aprovisionar.
- **Seguridad:** crear usuarios del panel y editar roles es solo del rol `admin`, aunque otro rol tenga el permiso marcado. Tras desplegar, ejecuta `role:sync` para que gerente y soporte reciban la pantalla `clients`.



## Pagos

Venta de planes por **país** (catálogo mundial) con métodos **globales o locales**. El servicio se entrega solo al confirmarse el pago.

### Piezas
| Qué | Dónde | Quién lo administra |
|---|---|---|
| Países (252, con moneda) | colección `countries`, se siembra al arrancar | Panel → pantalla `settings/countries` (activar/desactivar, cambiar moneda) |
| Planes y precio por país | `plans.country_prices` (si no hay precio del país, se usa el base) | `settings/plans` |
| Métodos de pago | colección `payment_methods` | `settings/payment-methods` |
| Órdenes de pago | colección `payments` | `payments` (ver, confirmar, rechazar, reintentar) |

### Métodos
- **Manuales** (`bank_transfer`, `card`, `mobile_wallet` —Yape/Plin/bKash—, `cash`, `crypto_wallet`, `binance_pay`, `bybit_pay`, `sbp`, `other`): el cliente paga a la cuenta de `details` y un admin confirma. Cobran en la moneda del precio del país.
- **Pasarelas** (`nowpayments`, `cryptobot`): crean una factura y confirman solas por webhook. **Cobran en USD**: usan el precio del país si está en USD o el precio base si lo está; si el plan no tiene precio USD, esa pasarela no se puede usar con ese plan.
- `countries: []` = global; `countries: ["PE","CO"]` = solo esos países. Un método solo se ofrece si está `active` y `visible`; una pasarela además necesita sus claves en el entorno.

Ejemplo (hasta que exista la pantalla del panel), con un token de admin:
```bash
curl -s -X POST https://panelvpn.carlosvm.me/api/payment-methods \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"yape","type":"mobile_wallet","names":{"es":"Yape","en":"Yape"},
       "details":{"account":"987654321","holder":"Carlos V."},"countries":["PE"],"active":true}'
```

### Flujo de una orden
`pending` → (el cliente avisa con referencia o captura) `verifying` → (admin o webhook) `paid` | `rejected`.
La entrega va aparte: `fulfillment: none → processing → done | failed`. Si el panel VPN falla **después** de cobrar, la orden queda `paid` + `failed` y se reintenta con `POST /api/payments/:id/retry`; nunca se pierde un pago ni se entrega dos veces (cada transición se reclama de forma atómica). Con `subscription_id` la orden **renueva** esa suscripción (suma los días y lo propaga al panel); sin él, crea una nueva y la enlaza al cliente.
Una orden `pending` vencida se muestra como `expired`, pero un admin todavía puede confirmarla (el dinero pudo llegar tarde).

### API para bots y web de ventas
Cabecera `X-Service-Key: $BOT_API_KEY` (mín. 32 caracteres; sin la variable, estas rutas devuelven 404).
- `GET  /api/bot/catalog?country=PE&lang=es` → planes con precio local (y `price_usd`) y métodos disponibles en ese país.
- `POST /api/bot/orders` `{plan_id, country, method_id, client:{name,telegram_id|whatsapp|email}, subscription_id?, source}` → crea la orden (y la factura si es pasarela). Un cliente nuevo se crea por su contacto; el existente se reutiliza.
- `POST /api/bot/orders/:id/report` `{reference | evidence_url}` → el cliente avisa que pagó.
- `GET  /api/bot/orders/:id` → estado; `subscription_url` aparece solo cuando ya se entregó.

### Pasarelas y seguridad
- **Sin firma válida no se confirma nada.** NOWPayments: HMAC-SHA512 con `NOWPAYMENTS_IPN_SECRET` (cabecera `x-nowpayments-sig`, cuerpo con claves ordenadas). CryptoBot: HMAC-SHA256 con clave `SHA256(token)` sobre el cuerpo exacto (`crypto-pay-api-signature`). Sin la clave en el entorno el webhook responde 503.
- Solo cuenta el pago completo (`finished` en NOWPayments, `invoice_paid`/`paid` en CryptoBot), la orden debe existir y ser de esa pasarela, y el monto/moneda deben coincidir con lo cobrado. Webhooks repetidos no duplican la entrega.
- Los precios se calculan en el servidor al crear la orden y se guardan en ella; el cliente nunca los envía.
- Las claves de las pasarelas viven solo en el entorno (`.env` del VPS), nunca en la base ni en la API.
- Webhooks a registrar: `https://vpn.carlosvm.me/api/webhooks/nowpayments` y `https://vpn.carlosvm.me/api/webhooks/cryptobot`.



## Servidores (paneles VPN)
Desde el panel web (Servidores → "+ Nuevo servidor"), solo el rol **admin** puede añadir, editar o eliminar paneles.
- El token (y la API key de Caddy) viaja por HTTPS, se guarda **cifrado** con `ENCRYPTION_KEY` y no se vuelve a devolver por la API ni se escribe en Actividad.
- "Probar conexión" no guarda nada y lista los squads del panel; al crear, la conexión se verifica antes de guardar (salvo "guardar sin verificar").
- Al editar, el token solo se reemplaza si se escribe uno nuevo.
- Un servidor no se puede eliminar mientras algún plan o suscripción lo use.
- En producción la URL de la API debe ser `https://` y no puede apuntar a direcciones internas (localhost, redes privadas). `ALLOW_INSECURE_PANEL_URLS=1` lo desactiva (solo desarrollo).
- Proveedores: `remnawave` disponible. `pasarguard` y `sui` figuran como "próximamente" (falta su adaptador).
- La CLI (`panel:add`, `panel:set-token`) sigue funcionando como respaldo.

## Renovar o suscripción nueva (bots y web)
Al crear una orden (`POST /api/bot/orders`, o `POST /api/payments` desde el panel) se indica `renew_mode`:
- `new` (por defecto sin `subscription_id`): se crea una suscripción más; las existentes no se tocan.
- `keep` + `subscription_id`: **mantener** — se suman los días del plan a esa suscripción (mismo enlace y dispositivos).
- `replace` + `subscription_id`: **renovar con una nueva** — se crea una suscripción nueva (el cliente recibe el enlace nuevo) y la anterior queda `revoked`: deja de servirse en `/s/<token>`, el usuario se desactiva en el panel y su enlace directo se rota. No se puede reactivar ni extender.
- Un `subscription_id` sin `renew_mode` equivale a `keep`. La suscripción debe pertenecer al cliente y no estar revocada.
- Si la entrega falla a medias (por ejemplo, el panel de la suscripción anterior no responde), la orden queda `fulfillment: failed`; al reintentar **no se crea otra suscripción nueva**, solo se repite la revocación.

`GET /api/bot/subscriptions?telegram_id=…` (o `whatsapp=`, `email=`) devuelve las suscripciones no revocadas del cliente (`id, label, status, expires_at, plan_id, plan_name`), **sin enlaces**, para que el bot pregunte "¿mantener o renovar con una nueva?".
- En `replace`, los **días que le quedaban a la suscripción anterior se suman** a la nueva (plan + restantes, redondeo hacia arriba); si la anterior ya había vencido no se traslada nada. El vencimiento nuevo se crea ya completo en el panel y en la base de datos, y la orden guarda `carryover_days`.

## Vencimientos, gracia y avisos

- **Vencimiento real** (`expires_at`) es lo que ve el cliente. El servicio funciona hasta `expires_at + GRACE_DAYS` (por defecto 3): el enlace `/s/<token>` sigue sirviendo y en el panel VPN el usuario queda con ese vencimiento ampliado.
- **Suspensión automática**: cada `LIFECYCLE_INTERVAL_MIN` minutos (60) se suspenden las suscripciones cuya gracia terminó (`suspended_reason: "expired"`, también en el panel VPN). No se borra nada.
- **Reactivación**: pagar (renovación "mantener") o usar *Extender* en el panel reactiva sola una suscripción suspendida por vencida y sincroniza el vencimiento con el panel VPN. Una suspensión **manual** del admin se respeta.
- **Avisos** (`NOTIFY_DAYS`, por defecto `3,2,1,-1,-2,-3`): se encolan en `outbox`, uno por canal que tenga el cliente (Telegram, WhatsApp, correo), en su idioma, una sola vez por ciclo de vencimiento. Un aviso atrasado más de 36 h se descarta.
- **Correo**: SMTP por variables `SMTP_*`; sin configurar, quedan en cola. **Bots**: `POST /api/bot/outbox/claim {channel, limit}` devuelve avisos (arrendamiento de 5 min) y `POST /api/bot/outbox/:id/ack {ok, error?, permanent?}` confirma; hasta 5 intentos.
- **Panel**: pantalla *Avisos* (permiso `notifications`): ver la cola, reintentar fallidos y *Ejecutar ahora*.
- Tras cambiar variables hay que **recrear** el contenedor (reiniciar no relee el `.env`).

## Bot de Telegram

Proceso aparte (`src/bots/telegram/index.js`), misma imagen que el backend, sin dependencias nuevas. Habla con el backend por `/api/bot/*` con la clave de servicio.

- **Qué hace**: menú en 7 idiomas (toma el idioma de Telegram; `/lang` lo cambia); Comprar (país → plan → método); si el cliente ya tiene suscripción pregunta **mantener** (suma días), **nueva y revocar la anterior** (suma sus días) o **adicional**; instrucciones de pago manual o botón de pasarela; «Ya pagué» (número de operación o captura); Mis suscripciones y **Mi enlace** (solo el dueño); estado de la orden.
- **Avisos**: cada 10 s toma la cola `telegram` del backend (`/api/bot/outbox/claim`) y la envía: vencimientos 3,2,1,-1,-2,-3, pago entregado (con el enlace) y pago rechazado. Si el usuario bloqueó al bot, el aviso se marca como fallido y no se reintenta.
- **Capturas**: con `TELEGRAM_ADMIN_CHAT_ID` se copian a ese chat y la orden pasa a verificación; sin él, el bot pide el número de operación como texto.
- **Variables** (solo en el `.env` del VPS): `TELEGRAM_BOT_TOKEN`, `BOT_API_KEY`, opcional `TELEGRAM_ADMIN_CHAT_ID`. Se activa con `COMPOSE_PROFILES=telegram`.
- Solo puede haber **una** instancia (long polling).
