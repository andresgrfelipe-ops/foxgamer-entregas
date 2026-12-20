# FOX GAMER Entregas

Plataforma de seguimiento y administración de entregas de FOX GAMER.

## Estado actual
- Seguimiento público conectado a Supabase mediante la función segura `track_shipment` (usa la clave pública *publishable*, protegida por RLS).
- Panel administrativo conectado a Netlify Functions con autenticación en el servidor.
- Base de datos real con `shipments`, `shipment_events` y `messages`.
- RLS habilitado y lectura pública directa de las tablas bloqueada.

## Autenticación del panel
- `POST /api/admin/session` valida usuario y contraseña en el servidor y emite una cookie de sesión firmada (`HttpOnly`, `Secure`, `SameSite=Strict`, 8 horas).
- `GET /api/admin/session` indica si la sesión es válida; `DELETE` cierra la sesión.
- Tras 5 intentos fallidos desde la misma IP en 15 minutos, el acceso se bloquea 15 minutos (registro en Netlify Blobs), además del límite de peticiones de la plataforma.
- `/api/shipments` exige una sesión válida para leer, crear, actualizar, eliminar o recuperar guías.
- El navegador nunca guarda la contraseña ni claves de base de datos.

## Variables de entorno necesarias en Netlify
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY` (clave privada; márcala como secreta)
- `ADMIN_TOKEN`: contraseña del panel. Debe tener al menos 16 caracteres aleatorios; si es más corta, el inicio de sesión se rechaza.
- Opcionales: `ADMIN_USERNAME` (por defecto `foxgamer`), `ADMIN_SESSION_SECRET` (clave de firma de sesiones; si no existe se deriva de la contraseña), `LIBSQL_URL` / `LIBSQL_AUTH_TOKEN` (base histórica).

Nunca publiques `SUPABASE_SERVICE_ROLE_KEY` en el frontend ni en GitHub.

La clave `sb_publishable_…` usada en `app.js` es pública por diseño (solo da acceso a lo que RLS permite) y no es un secreto.

## Endurecimiento pendiente en Supabase
Las funciones RPC antiguas `admin_shipments` e `import_legacy_shipments` siguen siendo invocables con la clave pública y validan su propio token dentro de Postgres. El panel ya no las usa, así que conviene retirar el acceso público:

```sql
revoke execute on function public.admin_shipments from anon, authenticated;
revoke execute on function public.import_legacy_shipments from anon, authenticated;
```

Si alguna tabla o función guarda el token antiguo del panel, cámbialo o elimínalo.

## Avisos por correo al cliente
- El formulario de nueva guía tiene un campo opcional **Correo del cliente**. Se valida en el navegador y en el servidor y se guarda (sin espacios) solo al crear la guía; si se deja vacío se guarda `null`. No se puede añadir ni cambiar después, y no aparece en el seguimiento público ni en los registros.
- Solo reciben avisos las guías **nuevas** creadas con correo. Las guías antiguas, las importadas con «Recuperar guías antiguas» y las que no tienen correo nunca reciben avisos.
- Se crea un evento al guardar la guía y uno por cada cambio real de estado (también al volver a un estado anterior). Editar mensajero o ventana sin cambiar el estado, o repetir el mismo estado, no crea eventos ni avisos.
- Supabase encola el aviso de cada evento nuevo en `shipment_email_outbox`. Los avisos se envían con la **API de Gmail** (`users/{remitente}/messages/send`) como la cuenta de Google configurada en `SHIPMENT_EMAIL_FROM`, con el remitente «FOX GAMER Entregas». El mensaje MIME lo compone Nodemailer (MailComposer). No se usa SMTP ni contraseñas de aplicación.
- **Envío inmediato:** en cuanto el servidor guarda una guía nueva con correo, o un cambio real de estado, la misma función inicia el envío en el servidor (sin confirmación manual y sin depender del navegador). Toma ese aviso concreto con una actualización condicional atómica, solo si es su primer intento, si no hay un aviso anterior de la misma guía pendiente y si el destinatario coincide con el correo guardado en la guía. Si el envío falla, la guía queda guardada igual.
- **Respaldo programado:** la función `shipment-emails` (cada 2 minutos, sin URL pública) envía lo que quedó pendiente con `claim_shipment_email` y hace los reintentos seguros con espera creciente. Las dos vías no pueden tomar el mismo aviso a la vez.
- **Sin duplicados:** antes de llamar a Gmail, el aviso se marca en la base de datos como «intento iniciado». Si el resultado no se pudo guardar, ese aviso nunca se reenvía automáticamente: queda como *incierto*. Solo se reintenta cuando Gmail no recibió la petición (fallo de conexión o de token) o la rechazó explícitamente (límite de envío, autorización). Un tiempo de espera agotado, una conexión cortada, un error 5xx o una respuesta sin identificador quedan como *inciertos* y no se reenvían.
- Antes de tomar cualquier aviso, el servidor carga la conexión de Gmail, comprueba que pertenece a `SHIPMENT_EMAIL_FROM` y obtiene un token de acceso. Si falta la conexión, es de otra cuenta, Google la revocó o Gmail rechaza la cuenta, no se envía nada (y no se gasta ningún intento) hasta volver a conectar.
- Solo envía el despliegue publicado de producción. Las vistas previas, las ramas, el entorno local y las pruebas nunca envían ni leen la conexión.
- El panel muestra el estado del aviso de cada guía: pendiente, enviando, reintento programado, **aceptado por Gmail** (Gmail lo recibió para entregarlo; no confirma que el cliente lo haya recibido), fallido o incierto. Nunca muestra el correo ni mensajes del servidor.
- Los correos incluyen guía, nombre del cliente, estado, ventana de entrega y el enlace https://entregasfoxgamer.co. Nunca incluyen notas internas.

### Conexión con Gmail (OAuth 2.0)
- En el panel (Configuración → **Conectar Gmail**, visible solo con sesión iniciada) se inicia el flujo de Google para aplicaciones web: `POST /api/admin/gmail/connect` (mismo origen y sesión de administrador), acceso sin conexión (`access_type=offline`), `prompt=consent`, PKCE S256, `nonce` y un `state` de un solo uso que caduca en 10 minutos, ligado a la sesión que lo inició y a este navegador.
- Permisos solicitados: `https://www.googleapis.com/auth/gmail.send` (solo enviar; no permite leer el buzón) y `openid email`, que solo sirven para confirmar qué cuenta concedió el permiso. Si la cuenta no es `SHIPMENT_EMAIL_FROM`, si falta el permiso de envío o si se conceden permisos más amplios, no se guarda nada.
- La cookie de sesión del panel es `SameSite=Strict`, así que el navegador no la envía al volver de Google. Por eso el regreso usa una cookie temporal dedicada (`HttpOnly`, `Secure`, `SameSite=Lax`, 10 minutos). El servidor guarda el código cifrado y lleva al panel, que termina la conexión con `POST /api/admin/gmail/finish` desde el mismo origen. Ahí se vuelve a comprobar la sesión de administrador antes de canjear el código y guardar nada.
- El token de actualización solo se guarda en el servidor (Netlify Blobs, almacén `gmail-oauth`), cifrado con AES-256-GCM. La clave se deriva con HKDF-SHA256 de `GMAIL_CLIENT_SECRET` con un propósito exclusivo. La cuenta se guarda solo como huella, nunca como dirección. Todas las escrituras son condicionales (ETag). Si se cambia `GMAIL_CLIENT_SECRET`, hay que volver a conectar Gmail.
- Los códigos, tokens, credenciales y correos nunca aparecen en registros, respuestas ni en el navegador.
- URI de redirección autorizada (fija): `https://entregasfoxgamer.co/api/admin/gmail/callback`. La conexión solo funciona en producción, abriendo el panel en https://entregasfoxgamer.co/admin.

Variables (contexto **Production**, alcance **Functions**):
- `EMAIL_NOTIFICATIONS_ENABLED`: `true` para activar los envíos. Con cualquier otro valor no se envía nada (la conexión con Gmail sí puede hacerse antes).
- `SHIPMENT_EMAIL_FROM`: la dirección de la cuenta de Google que envía, sola (sin nombre ni `<>`).
- `GMAIL_CLIENT_ID`: el ID de cliente OAuth (tipo «Aplicación web»).
- `GMAIL_CLIENT_SECRET` (secreta): el secreto del cliente OAuth. Solo en Production, para que las vistas previas no puedan usar la conexión.
- `SUPABASE_SERVICE_ROLE_KEY` admite la clave antigua `service_role` (JWT) y la clave moderna `sb_secret_…`.
- `GMAIL_APP_PASSWORD` ya no se usa.

## Rutas
- `/`: consulta pública de guía.
- `/admin`: panel administrativo.
- `/admin/documento/:guia`: documento imprimible de una guía (requiere sesión).
- `/api/shipments`: API administrativa protegida.
- `/api/admin/session`: inicio y cierre de sesión.
- `/api/admin/gmail/connect`, `/callback`, `/finish`, `/status`: conexión de Gmail (solo administrador; el regreso de Google llega a `/callback`).

## Pruebas
`node --test tests/*.test.mjs` ejecuta las pruebas de autenticación y de la API con datos simulados (no toca la base de datos real).

## Despliegue
El proyecto está preparado para Netlify mediante `netlify.toml`.
