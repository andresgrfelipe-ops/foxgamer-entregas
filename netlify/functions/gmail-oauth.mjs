// Gmail connection for the admin panel (Google OAuth 2.0, web server flow).
//
//   POST /api/admin/gmail/connect   admin session + same origin → Google authorisation URL
//   GET  /api/admin/gmail/callback  Google redirect (fixed production redirect URI)
//   POST /api/admin/gmail/finish    admin session + same origin → exchange code, verify, save
//   GET  /api/admin/gmail/status    admin session → connection state (no address, no token)
//
// - Only on the production deploy at https://entregasfoxgamer.co. Deploy previews, branch
//   deploys and local dev refuse to start, finish or even read the connection.
// - Scope: gmail.send (plus `openid email` only to confirm which account granted it). Offline
//   access with forced consent, PKCE S256, a nonce, and a one-time state that expires after
//   10 minutes and is bound to the admin session that started it and to this browser.
// - The admin session cookie is SameSite=Strict, so browsers do not send it on the redirect back
//   from Google. The callback therefore relies on a dedicated short-lived HttpOnly, Secure,
//   SameSite=Lax cookie, stores the code encrypted server-side and sends the browser to /admin.
//   The panel then calls /finish from the same origin, where the Strict session cookie is sent
//   again; the session is rechecked there and the code is only exchanged and saved after that.
// - Codes, tokens and addresses never reach logs, responses or the browser beyond the redirect.
import { getStore } from "@netlify/blobs";
import { adminConfig, getCookie, getSession, json, readEnv } from "../lib/admin-auth.mjs";
import {
  AUTH_ENDPOINT, BLOB_STORE, CONNECTION_KEY, OAUTH_SCOPES, PENDING_PREFIX, REDIRECT_URI, REVOKE_ENDPOINT, TOKEN_ENDPOINT,
  b64u, bindingHash, buildConnection, checkScopes, gmailClientConfig, isProductionRequest, keys, loadConnection,
  open, randomToken, readEntry, readIdToken, safeEqualStr, seal, sha256hex, writeIf
} from "../lib/gmail-connection.mjs";
import { readBounded } from "../lib/supabase.mjs";
import { createHash } from "node:crypto";

export const OAUTH_COOKIE = "__Host-fg_gmail_oauth";
export const STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 8_000;
const HANDLE_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_MAX = 2048;

const MESSAGES = {
  production_only: "La conexión con Gmail solo está disponible en el panel de producción: https://entregasfoxgamer.co/admin",
  not_configured: "Falta configurar en el servidor el cliente OAuth de Google (GMAIL_CLIENT_ID y GMAIL_CLIENT_SECRET) o el remitente (SHIPMENT_EMAIL_FROM).",
  origin: "Origen no permitido",
  unauthorized: "No autorizado. Inicia sesión nuevamente.",
  state: "La solicitud de conexión no es válida o ya expiró. Pulsa «Conectar Gmail» de nuevo.",
  replayed: "Esta conexión ya se procesó. Pulsa «Conectar Gmail» de nuevo si hace falta.",
  session_changed: "La sesión del panel cambió durante la conexión. Pulsa «Conectar Gmail» de nuevo.",
  google_unreachable: "No se pudo contactar a Google. Pulsa «Conectar Gmail» de nuevo.",
  code_rejected: "Google rechazó el código de autorización. Pulsa «Conectar Gmail» de nuevo.",
  scope_missing: "No se concedió el permiso para enviar correos. Vuelve a conectar y marca el permiso de envío.",
  scope_too_broad: "Google concedió permisos distintos de los solicitados. No se guardó nada; vuelve a conectar.",
  no_refresh_token: "Google no entregó acceso sin conexión. Quita el acceso de la app en tu cuenta de Google y vuelve a conectar.",
  wrong_account: "La cuenta de Google elegida no es la configurada como remitente. No se guardó nada; conecta con la cuenta correcta.",
  identity: "No se pudo confirmar la cuenta de Google. No se guardó nada; vuelve a conectar.",
  conflict: "La conexión cambió al mismo tiempo en otra ventana. Recarga el panel y revisa el estado.",
  storage: "No se pudo guardar la conexión de forma segura. Inténtalo de nuevo.",
  method: "Método no permitido"
};

function fail(status, key, extra = {}) {
  return json(status, { error: MESSAGES[key], code: key }, extra);
}

// ---------------------------------------------------------------------------
// Cookies and request checks
// ---------------------------------------------------------------------------

export function oauthCookie(value) {
  return `${OAUTH_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(STATE_TTL_MS / 1000)}`;
}

export function clearedOauthCookie() {
  return `${OAUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function readOauthCookie(req) {
  const raw = getCookie(req, OAUTH_COOKIE) || "";
  const [handle, secret, extra] = raw.split(".");
  if (extra !== undefined || !HANDLE_RE.test(handle || "") || !SECRET_RE.test(secret || "")) return null;
  return { handle, secret };
}

// State-changing calls must come from a page on this same origin (fetch always sends Origin on POST).
function strictSameOrigin(req) {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(req.url).origin;
  } catch {
    return false;
  }
}

function adminBinding(secret, session) {
  return bindingHash(secret, "admin", `${session.sub}\n${session.jti}`);
}

function redirectToAdmin(result, { clearCookie = true } = {}) {
  const headers = new Headers({
    location: `/admin?gmail=${encodeURIComponent(result)}`,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff"
  });
  if (clearCookie) headers.append("set-cookie", clearedOauthCookie());
  return new Response(null, { status: 303, headers });
}

const pendingKey = handle => `${PENDING_PREFIX}${handle}`;

async function cleanupExpired(store, nowMs) {
  try {
    const { blobs = [] } = await store.list({ prefix: PENDING_PREFIX });
    for (const blob of blobs.slice(0, 25)) {
      const entry = await readEntry(store, blob.key).catch(() => null);
      if (entry && !(Number(entry.data.expires_at) > nowMs)) await store.delete(blob.key).catch(() => {});
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Google endpoints
// ---------------------------------------------------------------------------

export function authorizationUrl({ clientId, state, codeChallenge, nonce }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: OAUTH_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256"
  });
  return `${AUTH_ENDPOINT}?${params}`;
}

async function exchangeCode({ cfg, code, verifier, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: REDIRECT_URI
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS)
    });
  } catch {
    return { ok: false, key: "google_unreachable", status: 502 };
  }
  let data = null;
  try {
    const raw = await readBounded(response, 32 * 1024);
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!response.ok) return { ok: false, key: response.status >= 500 ? "google_unreachable" : "code_rejected", status: response.status >= 500 ? 502 : 400 };
  if (!data || typeof data !== "object") return { ok: false, key: "google_unreachable", status: 502 };
  return { ok: true, data };
}

async function revoke(token, fetchImpl) {
  if (typeof token !== "string" || !token) return;
  try {
    await fetchImpl(REVOKE_ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(4_000)
    });
  } catch {}
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function connect(req, { cfg, session, store, now }) {
  const nowMs = now();
  await cleanupExpired(store, nowMs);

  const state = randomToken(32);
  const verifier = randomToken(32);
  const nonce = randomToken(16);
  const browserSecret = randomToken(32);
  const handle = sha256hex(state);
  const key = pendingKey(handle);
  const record = {
    v: 1,
    status: "started",
    created_at: nowMs,
    expires_at: nowMs + STATE_TTL_MS,
    admin: adminBinding(cfg.clientSecret, session),
    browser: bindingHash(cfg.clientSecret, "browser", browserSecret),
    nonce,
    verifier: seal(keys.pending(cfg.clientSecret), verifier, `${key}\nverifier`)
  };
  let created = false;
  try { created = await writeIf(store, key, record); } catch { created = false; }
  if (!created) return fail(503, "storage");

  const codeChallenge = b64u(createHash("sha256").update(verifier).digest());
  return json(200, { url: authorizationUrl({ clientId: cfg.clientId, state, codeChallenge, nonce }) },
    { "set-cookie": oauthCookie(`${handle}.${browserSecret}`) });
}

async function callback(req, { cfg, store, now }) {
  const url = new URL(req.url);
  const state = url.searchParams.get("state") || "";
  const cookie = readOauthCookie(req);
  if (!STATE_RE.test(state) || !cookie || !safeEqualStr(sha256hex(state), cookie.handle)) return redirectToAdmin("estado_invalido");

  const key = pendingKey(cookie.handle);
  let entry;
  try { entry = await readEntry(store, key); } catch { return redirectToAdmin("error"); }
  const nowMs = now();
  const rec = entry?.data;
  if (!rec || rec.v !== 1 || !(Number(rec.expires_at) > nowMs)
    || !safeEqualStr(rec.browser, bindingHash(cfg.clientSecret, "browser", cookie.secret))) {
    return redirectToAdmin("estado_invalido");
  }
  // One-time: only a flow that has not reached the callback yet is accepted.
  if (rec.status !== "started") return redirectToAdmin("estado_invalido");

  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code") || "";
  if (error || !code || code.length > CODE_MAX || /[\s\u0000-\u001f]/.test(code)) {
    await store.delete(key).catch(() => {});
    return redirectToAdmin(error === "access_denied" ? "cancelado" : error ? "error" : "sin_codigo");
  }

  const next = { ...rec, status: "callback", callback_at: nowMs, code: seal(keys.pending(cfg.clientSecret), code, `${key}\ncode`) };
  let moved = false;
  try { moved = await writeIf(store, key, next, entry.etag); } catch { moved = false; }
  if (!moved) return redirectToAdmin("estado_invalido");
  // The Lax cookie stays so the panel can finish from the same origin, with the admin session.
  return redirectToAdmin("finalizar", { clearCookie: false });
}

async function finish(req, { cfg, session, store, fetchImpl, now }) {
  const clear = { "set-cookie": clearedOauthCookie() };
  const cookie = readOauthCookie(req);
  if (!cookie) return fail(400, "state", clear);
  const key = pendingKey(cookie.handle);
  let entry;
  try { entry = await readEntry(store, key); } catch { return fail(503, "storage"); }
  const nowMs = now();
  const rec = entry?.data;
  if (!rec || rec.v !== 1 || !safeEqualStr(rec.browser, bindingHash(cfg.clientSecret, "browser", cookie.secret))) return fail(400, "state", clear);
  if (rec.status === "consumed") return fail(409, "replayed", clear);
  if (rec.status !== "callback" || !(Number(rec.expires_at) > nowMs)) {
    await store.delete(key).catch(() => {});
    return fail(400, "state", clear);
  }
  // The admin who started the flow, with the same session, must be the one finishing it.
  if (!safeEqualStr(rec.admin, adminBinding(cfg.clientSecret, session))) {
    await store.delete(key).catch(() => {});
    return fail(403, "session_changed", clear);
  }

  // Consume the state before using the code, so a replay cannot exchange it twice.
  let consumed = false;
  try { consumed = await writeIf(store, key, { v: 1, status: "consumed", expires_at: rec.expires_at, admin: rec.admin, browser: rec.browser }, entry.etag); } catch { consumed = false; }
  if (!consumed) return fail(409, "replayed", clear);

  const done = async response => { await store.delete(key).catch(() => {}); return response; };

  let code, verifier;
  try {
    code = open(keys.pending(cfg.clientSecret), rec.code, `${key}\ncode`);
    verifier = open(keys.pending(cfg.clientSecret), rec.verifier, `${key}\nverifier`);
  } catch {
    return done(fail(400, "state", clear));
  }

  const exchanged = await exchangeCode({ cfg, code, verifier, fetchImpl });
  if (!exchanged.ok) return done(fail(exchanged.status, exchanged.key, clear));
  const tokens = exchanged.data;

  const identity = readIdToken(tokens.id_token, { clientId: cfg.clientId, nonce: rec.nonce, nowMs });
  if (!identity.ok) {
    await revoke(tokens.refresh_token || tokens.access_token, fetchImpl);
    return done(fail(400, "identity", clear));
  }
  if (identity.email.trim().toLowerCase() !== cfg.from.toLowerCase()) {
    // Fail closed: a different Google account is never stored, and its grant is revoked.
    await revoke(tokens.refresh_token || tokens.access_token, fetchImpl);
    return done(fail(400, "wrong_account", clear));
  }
  const scopes = checkScopes(tokens.scope);
  if (!scopes.ok) return done(fail(400, scopes.reason, clear));
  if (typeof tokens.refresh_token !== "string" || tokens.refresh_token.length < 10 || tokens.refresh_token.length > 2048) {
    return done(fail(400, "no_refresh_token", clear));
  }

  const connection = buildConnection({
    clientId: cfg.clientId, clientSecret: cfg.clientSecret, email: identity.email,
    refreshToken: tokens.refresh_token, scope: scopes.granted.join(" "), nowMs
  });
  let saved = false;
  try {
    const existing = await readEntry(store, CONNECTION_KEY);
    saved = await writeIf(store, CONNECTION_KEY, connection, existing?.etag);
  } catch {
    return done(fail(503, "storage", clear));
  }
  if (!saved) return done(fail(409, "conflict", clear));
  return done(json(200, { ok: true, connection: "active", connected_at: connection.connected_at }, clear));
}

async function status(req, { env, cfg, store, production }) {
  const sendingEnabled = String(env("EMAIL_NOTIFICATIONS_ENABLED") || "").trim().toLowerCase() === "true";
  const base = { production, configured: cfg.ready, sending_enabled: sendingEnabled };
  if (!production || !cfg.ready) return json(200, { ...base, connection: "not_checked" });
  const loaded = await loadConnection(store, cfg);
  return json(200, {
    ...base,
    connection: loaded.state,
    connected_at: loaded.record?.connected_at || null,
    // Sends start only when all of this holds (and only from the published production deploy).
    ready_to_send: sendingEnabled && loaded.state === "active"
  });
}

export async function handleGmail(req, { config, env = readEnv, store, deployContext, fetchImpl = fetch, now = Date.now }) {
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const route = path.slice("/api/admin/gmail/".length);
  const allowed = { connect: "POST", finish: "POST", callback: "GET", status: "GET" };
  if (!allowed[route]) return json(404, { error: "No encontrado" });
  if (req.method !== allowed[route]) return json(405, { error: MESSAGES.method }, { allow: allowed[route] });

  const production = isProductionRequest(req, deployContext);
  const cfg = gmailClientConfig(env);

  if (route === "callback") {
    // No admin session here by design (SameSite=Strict); see the header comment.
    if (!production) return redirectToAdmin("solo_produccion");
    if (!cfg.ready) return redirectToAdmin("sin_configurar");
    return callback(req, { cfg, store: store(), now });
  }

  const session = getSession(req, config);
  if (!session) return fail(401, "unauthorized");

  if (route === "status") return status(req, { env, cfg, store: production && cfg.ready ? store() : null, production });
  if (!strictSameOrigin(req)) return fail(403, "origin");
  if (!production) return fail(403, "production_only");
  if (!cfg.ready) return fail(503, "not_configured");
  if (route === "connect") return connect(req, { cfg, session, store: store(), now });
  return finish(req, { cfg, session, store: store(), fetchImpl, now });
}

export default async (req, context) => {
  try {
    return await handleGmail(req, {
      config: adminConfig(),
      store: () => getStore({ name: BLOB_STORE, consistency: "strong" }),
      deployContext: context?.deploy?.context
    });
  } catch (error) {
    console.error(`Gmail connection error: ${error?.name || "error"}`);
    return json(500, { error: "Error interno del sistema" });
  }
};

export const config = {
  path: ["/api/admin/gmail/connect", "/api/admin/gmail/callback", "/api/admin/gmail/finish", "/api/admin/gmail/status"],
  rateLimit: {
    windowSize: 60,
    windowLimit: 30,
    aggregateBy: ["ip", "domain"]
  }
};
