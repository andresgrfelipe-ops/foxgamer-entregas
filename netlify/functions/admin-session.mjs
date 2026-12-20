import { getStore } from "@netlify/blobs";
import {
  adminConfig,
  checkCredentials,
  clearFailures,
  clearedSessionCookie,
  clientKey,
  createSessionToken,
  getSession,
  isSameOrigin,
  json,
  loginLockStatus,
  registerFailure,
  sessionCookie
} from "../lib/admin-auth.mjs";

const GENERIC_FAILURE = "Usuario o contraseña incorrectos.";

export async function handleSession(req, { config, store, ip, now = Date.now() }) {
  if (req.method === "GET") {
    const session = getSession(req, config);
    return json(200, session
      ? { authenticated: true, username: session.sub, expiresAt: new Date(session.exp * 1000).toISOString() }
      : { authenticated: false });
  }

  if (!isSameOrigin(req)) return json(403, { error: "Origen no permitido" });

  if (req.method === "DELETE") {
    return json(200, { ok: true }, { "set-cookie": clearedSessionCookie() });
  }

  if (req.method !== "POST") return json(405, { error: "Método no permitido" }, { allow: "GET, POST, DELETE" });

  if (!config.configured) {
    console.error("Admin login refused: the admin password is missing or shorter than the required minimum.");
    return json(503, { error: "El acceso administrativo no está configurado de forma segura en el servidor." });
  }

  const key = clientKey(ip);
  const lock = await loginLockStatus(store, key, now);
  if (lock.locked) {
    return json(429, { error: "Demasiados intentos fallidos. Intenta de nuevo más tarde.", retryAfter: lock.retryAfter },
      { "retry-after": String(lock.retryAfter) });
  }

  let body = {};
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Solicitud inválida" });
  }

  const username = typeof body.username === "string" ? body.username.slice(0, 100) : "";
  const password = typeof body.password === "string" ? body.password.slice(0, 500) : "";

  if (!checkCredentials(config, username, password)) {
    const record = await registerFailure(store, key, lock.record, now);
    console.warn(`Admin login failed (attempt ${record.count} in window)`);
    if (record.lockedUntil) {
      const retryAfter = Math.ceil((record.lockedUntil - now) / 1000);
      return json(429, { error: "Demasiados intentos fallidos. Intenta de nuevo más tarde.", retryAfter },
        { "retry-after": String(retryAfter) });
    }
    return json(401, { error: GENERIC_FAILURE });
  }

  await clearFailures(store, key);
  const token = createSessionToken(config, now);
  return json(200, { ok: true, username: config.username }, { "set-cookie": sessionCookie(token) });
}

export default async (req, context) => {
  try {
    return await handleSession(req, {
      config: adminConfig(),
      store: getStore({ name: "admin-login-throttle", consistency: "strong" }),
      ip: context?.ip || req.headers.get("x-nf-client-connection-ip")
    });
  } catch (error) {
    console.error("Admin session error:", error?.message || error);
    return json(500, { error: "Error interno del sistema" });
  }
};

export const config = {
  path: "/api/admin/session",
  rateLimit: {
    windowSize: 60,
    windowLimit: 20,
    aggregateBy: ["ip", "domain"]
  }
};
