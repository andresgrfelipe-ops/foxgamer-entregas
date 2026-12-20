// Gmail OAuth connection for FOX GAMER Entregas: configuration, encryption and storage.
//
// - The OAuth client comes from GMAIL_CLIENT_ID and the server-only secret GMAIL_CLIENT_SECRET.
// - The refresh token is kept only on the server, in Netlify Blobs, sealed with AES-256-GCM
//   (Node's built-in OpenSSL crypto). The key is derived with HKDF-SHA256 from
//   GMAIL_CLIENT_SECRET with its own purpose label, so it is never reused for anything else.
//   Deploy previews do not get GMAIL_CLIENT_SECRET (Production scope), so they cannot open it.
// - The connected Google account is stored only as a keyed hash, never as an address, and the
//   ciphertext is bound to it and to the OAuth client (AES-GCM associated data).
// - Every write is conditional (onlyIfNew / onlyIfMatch on the ETag), so concurrent connections,
//   replays and revocation flags cannot overwrite each other.
// Nothing here logs.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

export const PRODUCTION_HOST = "entregasfoxgamer.co";
export const PRODUCTION_ORIGIN = `https://${PRODUCTION_HOST}`;
export const REDIRECT_URI = `${PRODUCTION_ORIGIN}/api/admin/gmail/callback`;
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
// gmail.send is the only Gmail permission. `openid email` only let the server confirm which
// Google account granted it (fail closed when it is not SHIPMENT_EMAIL_FROM); they give no
// mailbox access.
export const OAUTH_SCOPES = Object.freeze(["openid", "email", GMAIL_SEND_SCOPE]);
const ALLOWED_GRANTED_SCOPES = new Set([...OAUTH_SCOPES, "https://www.googleapis.com/auth/userinfo.email"]);
export const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
export const BLOB_STORE = "gmail-oauth";
export const CONNECTION_KEY = "connection";
export const PENDING_PREFIX = "pending/";

const PURPOSE = Object.freeze({
  refreshToken: "foxgamer-entregas/gmail-refresh-token/v1",
  pending: "foxgamer-entregas/gmail-oauth-pending/v1",
  binding: "foxgamer-entregas/gmail-oauth-binding/v1",
  account: "foxgamer-entregas/gmail-account/v1"
});
const HKDF_SALT = "foxgamer-entregas/hkdf/v1";
const MIN_CLIENT_SECRET = 16;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{8,200}\.apps\.googleusercontent\.com$/;

const DOMAIN_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const EMAIL_RE = new RegExp(`^[A-Za-z0-9.!#$%&*+/=?^_\`{|}~-]{1,64}@(?:${DOMAIN_LABEL}\\.)+[A-Za-z]{2,63}$`);

export function isValidEmail(value) {
  if (typeof value !== "string" || value.length > 254) return false;
  if (!EMAIL_RE.test(value)) return false;
  const local = value.slice(0, value.indexOf("@"));
  return !local.startsWith(".") && !local.endsWith(".") && !local.includes("..");
}

// SHIPMENT_EMAIL_FROM must be the plain address of the Google account that sends.
export function isValidFrom(value) {
  return typeof value === "string" && !/[\r\n<>"\s]/.test(value.trim()) && isValidEmail(value.trim());
}

export const b64u = buf => Buffer.from(buf).toString("base64url");
export const sha256hex = value => createHash("sha256").update(String(value), "utf8").digest("hex");
export const randomToken = (bytes = 32) => b64u(randomBytes(bytes));

export function safeEqualStr(a, b) {
  const x = createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const y = createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return timingSafeEqual(x, y) && String(a ?? "") === String(b ?? "");
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Reads the OAuth client and sender. `ready` only says the configuration is complete; callers
// still check the deploy context.
export function gmailClientConfig(env) {
  const clientId = String(env("GMAIL_CLIENT_ID") || "").trim();
  const clientSecret = String(env("GMAIL_CLIENT_SECRET") || "");
  const from = String(env("SHIPMENT_EMAIL_FROM") || "").trim();
  if (!clientId) return { ready: false, reason: "missing_client_id" };
  if (!CLIENT_ID_RE.test(clientId)) return { ready: false, reason: "invalid_client_id" };
  if (!clientSecret) return { ready: false, reason: "missing_client_secret" };
  if (clientSecret.length < MIN_CLIENT_SECRET) return { ready: false, reason: "invalid_client_secret" };
  if (!from) return { ready: false, reason: "missing_from" };
  if (!isValidFrom(from)) return { ready: false, reason: "invalid_from" };
  return { ready: true, clientId, clientSecret, from };
}

export function isProductionRequest(req, deployContext) {
  if (deployContext !== "production") return false;
  try {
    return new URL(req.url).host === PRODUCTION_HOST;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Keys and authenticated encryption
// ---------------------------------------------------------------------------

export function deriveKey(secret, purpose) {
  if (!secret || String(secret).length < MIN_CLIENT_SECRET) throw new Error("missing_key_material");
  if (!Object.values(PURPOSE).includes(purpose)) throw new Error("unknown_key_purpose");
  return Buffer.from(hkdfSync("sha256", Buffer.from(String(secret), "utf8"), Buffer.from(HKDF_SALT), Buffer.from(purpose), 32));
}

export const keys = {
  refreshToken: secret => deriveKey(secret, PURPOSE.refreshToken),
  pending: secret => deriveKey(secret, PURPOSE.pending),
  binding: secret => deriveKey(secret, PURPOSE.binding),
  account: secret => deriveKey(secret, PURPOSE.account)
};

export function seal(key, plaintext, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(String(aad), "utf8"));
  const ct = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  return { v: 1, alg: "A256GCM", iv: b64u(iv), ct: b64u(ct), tag: b64u(cipher.getAuthTag()) };
}

// Throws when the key, associated data or ciphertext do not match.
export function open(key, sealed, aad) {
  if (!sealed || sealed.v !== 1 || sealed.alg !== "A256GCM") throw new Error("sealed_format");
  const iv = Buffer.from(String(sealed.iv || ""), "base64url");
  const tag = Buffer.from(String(sealed.tag || ""), "base64url");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("sealed_format");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(String(aad), "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(String(sealed.ct || ""), "base64url")), decipher.final()]).toString("utf8");
}

export function bindingHash(secret, kind, value) {
  return createHmac("sha256", keys.binding(secret)).update(`${kind}\n${value}`).digest("base64url");
}

// Keyed hash of the Google account address. The address itself is never stored.
export function accountHash(secret, email) {
  return createHmac("sha256", keys.account(secret)).update(String(email).trim().toLowerCase()).digest("base64url");
}

function connectionAad(clientId, account) {
  return `gmail-connection\n${clientId}\n${account}`;
}

// ---------------------------------------------------------------------------
// Blob store helpers (store: getWithMetadata(key,{type:"json"}), setJSON(key,v,{onlyIfNew|onlyIfMatch}), delete)
// ---------------------------------------------------------------------------

export async function readEntry(store, key) {
  const entry = await store.getWithMetadata(key, { type: "json" });
  if (!entry || !entry.data || typeof entry.data !== "object") return null;
  return { data: entry.data, etag: entry.etag };
}

export async function writeIf(store, key, value, etag) {
  const result = await store.setJSON(key, value, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
  return Boolean(result?.modified);
}

// ---------------------------------------------------------------------------
// Stored connection
// ---------------------------------------------------------------------------

export function buildConnection({ clientId, clientSecret, email, refreshToken, scope, nowMs = Date.now() }) {
  const account = accountHash(clientSecret, email);
  return {
    v: 1,
    status: "active",
    account,
    scope: String(scope || "").slice(0, 500),
    refresh_token: seal(keys.refreshToken(clientSecret), refreshToken, connectionAad(clientId, account)),
    connected_at: new Date(nowMs).toISOString(),
    updated_at: new Date(nowMs).toISOString(),
    generation: randomToken(9)
  };
}

// Returns { state, ... } without ever exposing the token outside `refreshToken` for the caller.
// state: none | active | needs_reconnect | account_mismatch | unreadable
export async function loadConnection(store, cfg) {
  let entry;
  try {
    entry = await readEntry(store, CONNECTION_KEY);
  } catch {
    return { state: "unavailable" };
  }
  if (!entry) return { state: "none" };
  const c = entry.data;
  if (c.v !== 1 || typeof c.account !== "string") return { state: "unreadable", etag: entry.etag };
  if (!safeEqualStr(c.account, accountHash(cfg.clientSecret, cfg.from))) return { state: "account_mismatch", etag: entry.etag, record: c };
  if (c.status !== "active") return { state: "needs_reconnect", etag: entry.etag, record: c };
  let refreshToken;
  try {
    refreshToken = open(keys.refreshToken(cfg.clientSecret), c.refresh_token, connectionAad(cfg.clientId, c.account));
  } catch {
    return { state: "unreadable", etag: entry.etag, record: c };
  }
  if (!refreshToken) return { state: "unreadable", etag: entry.etag, record: c };
  return { state: "active", etag: entry.etag, record: c, refreshToken };
}

// Flags the connection so nothing else is claimed until the owner connects Gmail again. Only
// applies to the exact version that was read, so a newer connection is never overwritten.
export async function flagReconnect(store, loaded, reason, nowMs = Date.now()) {
  if (!loaded?.etag || !loaded.record) return false;
  try {
    return await writeIf(store, CONNECTION_KEY, {
      ...loaded.record,
      status: "needs_reconnect",
      reconnect_reason: String(reason).slice(0, 40),
      updated_at: new Date(nowMs).toISOString()
    }, loaded.etag);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Token responses
// ---------------------------------------------------------------------------

// Checks the granted scopes: gmail.send must be there and nothing broader may be.
export function checkScopes(scope) {
  const granted = String(scope || "").split(/\s+/).filter(Boolean);
  if (!granted.includes(GMAIL_SEND_SCOPE)) return { ok: false, reason: "scope_missing" };
  if (granted.some(s => !ALLOWED_GRANTED_SCOPES.has(s))) return { ok: false, reason: "scope_too_broad" };
  return { ok: true, granted };
}

// The ID token comes straight from Google's token endpoint over TLS in the server-side code
// exchange, so (per OpenID Connect Core 3.1.3.7) its claims are checked without fetching keys.
export function readIdToken(idToken, { clientId, nonce, nowMs = Date.now() }) {
  if (typeof idToken !== "string" || idToken.length > 8192) return { ok: false, reason: "id_token_missing" };
  const parts = idToken.split(".");
  if (parts.length !== 3) return { ok: false, reason: "id_token_format" };
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "id_token_format" };
  }
  if (!claims || typeof claims !== "object") return { ok: false, reason: "id_token_format" };
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) return { ok: false, reason: "id_token_issuer" };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId) || (Array.isArray(claims.aud) && claims.azp !== clientId)) return { ok: false, reason: "id_token_audience" };
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= nowMs - 60_000) return { ok: false, reason: "id_token_expired" };
  if (!nonce || !safeEqualStr(claims.nonce, nonce)) return { ok: false, reason: "id_token_nonce" };
  if (claims.email_verified !== true && claims.email_verified !== "true") return { ok: false, reason: "email_unverified" };
  if (!isValidEmail(String(claims.email || ""))) return { ok: false, reason: "email_missing" };
  return { ok: true, email: String(claims.email) };
}
