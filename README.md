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

## Rutas
- `/`: consulta pública de guía.
- `/admin`: panel administrativo.
- `/admin/documento/:guia`: documento imprimible de una guía (requiere sesión).
- `/api/shipments`: API administrativa protegida.
- `/api/admin/session`: inicio y cierre de sesión.

## Pruebas
`node --test tests/*.test.mjs` ejecuta las pruebas de autenticación y de la API con datos simulados (no toca la base de datos real).

## Despliegue
El proyecto está preparado para Netlify mediante `netlify.toml`.
