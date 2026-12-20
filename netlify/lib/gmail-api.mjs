// Gmail REST API delivery for shipment notices (users.messages.send), authorised with the
// stored OAuth refresh token (scope gmail.send only).
//
// - The MIME message is composed by Nodemailer's MailComposer (headers encoded and folded by
//   the library, no file or URL access) and sent as base64url `raw`.
// - Mail is always sent as the configured SHIPMENT_EMAIL_FROM account through
//   users/{encoded sender}/messages/send. The stored connection must belong to that same account
//   (checked before anything is claimed); Gmail itself also refuses a different account.
// - Outcomes depend on what is known about the request:
//   - nothing reached Gmail (token refresh failed, connection refused, DNS/TLS failure): retry;
//   - Gmail answered with an explicit refusal (4xx): retry for rate limits and authorisation
//     problems, failed for invalid messages;
//   - Gmail answered 2xx with a message id: sent;
//   - anything else after the request may have been received (timeout, reset, 5xx, unreadable
//     reply): uncertain, never resent automatically.
// Nothing here logs. Errors are short codes without server text, addresses or tokens.
import MailComposer from "nodemailer/lib/mail-composer";
import { getStore } from "@netlify/blobs";
import {
  BLOB_STORE, GMAIL_SEND_SCOPE, TOKEN_ENDPOINT, b64u, checkScopes, flagReconnect, loadConnection
} from "./gmail-connection.mjs";
import { readBounded } from "./supabase.mjs";

export const GMAIL_API = "https://gmail.googleapis.com/gmail/v1";
export const SENDER_NAME = "FOX GAMER Entregas";
export const MESSAGE_ID_DOMAIN = "entregasfoxgamer.co";
export const UNCERTAIN_PREFIX = "gmail_uncertain";
export const GMAIL_TIMEOUTS = Object.freeze({ token: 6_000, send: 12_000 });
const MAX_RESPONSE_BYTES = 32 * 1024;
const MESSAGE_ID_RE = /^[A-Za-z0-9]{6,64}$/;
const ACCESS_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{10,4096}$/;

// Failures that happen before a request can have reached Google.
const PRE_REQUEST_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"
]);
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded"]);

function networkCode(err) {
  const code = err?.cause?.code || err?.code || "";
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : "";
}

export function messageIdFor(outboxId) {
  return `<fg-notice-${outboxId}@${MESSAGE_ID_DOMAIN}>`;
}

export async function buildMessage({ from, to, subject, text, html, messageId, date }) {
  return new MailComposer({
    from: { name: SENDER_NAME, address: from },
    to,
    subject,
    text,
    html,
    messageId,
    date,
    headers: { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" },
    disableFileAccess: true,
    disableUrlAccess: true
  }).compile().build();
}

async function readJson(response) {
  const raw = await readBounded(response, MAX_RESPONSE_BYTES);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// Access token
// ---------------------------------------------------------------------------

// Never throws. { ok, accessToken } | { ok:false, error, reconnect? }
export async function refreshAccessToken({ clientId, clientSecret, refreshToken, fetchImpl = fetch, timeoutMs = GMAIL_TIMEOUTS.token }) {
  let response;
  try {
    response = await fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }).toString(),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    return { ok: false, error: error?.name === "TimeoutError" ? "token_timeout" : "token_unreachable" };
  }
  let data = null;
  try { data = await readJson(response); } catch { return { ok: false, error: "token_unreadable" }; }
  if (!response.ok) {
    const code = typeof data?.error === "string" ? data.error : "";
    // invalid_grant: revoked, expired or password-reset refresh token. invalid_client: client
    // secret rotated or wrong. Neither is fixed by waiting.
    if (code === "invalid_grant") return { ok: false, error: "token_invalid_grant", reconnect: true };
    if (code === "invalid_client" || code === "unauthorized_client") return { ok: false, error: "token_invalid_client", reconnect: false, stop: true };
    return { ok: false, error: `token_${response.status}` };
  }
  const accessToken = typeof data?.access_token === "string" ? data.access_token : "";
  if (!ACCESS_TOKEN_RE.test(accessToken)) return { ok: false, error: "token_malformed" };
  if (data.scope !== undefined && !String(data.scope).split(/\s+/).includes(GMAIL_SEND_SCOPE)) {
    return { ok: false, error: "token_scope_missing", reconnect: true };
  }
  return { ok: true, accessToken };
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

export function classifyGmailResponse(status, data) {
  if (status >= 200 && status < 300) {
    const id = typeof data?.id === "string" ? data.id : "";
    return MESSAGE_ID_RE.test(id)
      ? { outcome: "sent", providerId: `gmail-api:${id}` }
      : { outcome: "uncertain", error: `${UNCERTAIN_PREFIX}_no_id` };
  }
  const reasons = Array.isArray(data?.error?.errors) ? data.error.errors.map(e => String(e?.reason || "")) : [];
  const message = String(data?.error?.message || "");
  if (status === 429 || (status === 403 && reasons.some(r => RATE_REASONS.has(r)))) {
    return { outcome: "retry", error: "gmail_rate_limited", stop: true };
  }
  if (status === 401) return { outcome: "retry", error: "gmail_401", stop: true };
  // Wrong account ("Delegation denied") or missing permission: nothing was sent. Fail closed:
  // the connection is flagged and nothing else is sent until Gmail is connected again.
  if (status === 403 || (status === 400 && /delegation/i.test(message))) {
    return { outcome: "retry", error: "gmail_forbidden", stop: true, reconnect: true };
  }
  if (status >= 400 && status < 500) return { outcome: "failed", error: `gmail_${status}` };
  return { outcome: "uncertain", error: `${UNCERTAIN_PREFIX}_${status >= 500 && status < 600 ? status : "status"}` };
}

// Sends one message. Never throws.
export async function sendViaGmailApi({ accessToken, from, to, subject, text, html, messageId, date, fetchImpl = fetch, timeoutMs = GMAIL_TIMEOUTS.send }) {
  let raw;
  try {
    raw = b64u(await buildMessage({ from, to, subject, text, html, messageId, date }));
  } catch {
    return { outcome: "failed", error: "gmail_build_message" };
  }
  let response;
  try {
    response = await fetchImpl(`${GMAIL_API}/users/${encodeURIComponent(from)}/messages/send`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const code = networkCode(error);
    if (PRE_REQUEST_CODES.has(code)) return { outcome: "retry", error: `gmail_connect_${code.toLowerCase()}` };
    return { outcome: "uncertain", error: `${UNCERTAIN_PREFIX}_${error?.name === "TimeoutError" ? "timeout" : "network"}` };
  }
  let data = null;
  try {
    data = await readJson(response);
  } catch {
    return response.ok ? { outcome: "uncertain", error: `${UNCERTAIN_PREFIX}_unreadable` } : classifyGmailResponse(response.status, null);
  }
  return classifyGmailResponse(response.status, data);
}

// ---------------------------------------------------------------------------
// Transport for one function invocation
// ---------------------------------------------------------------------------

export function connectionStore() {
  return getStore({ name: BLOB_STORE, consistency: "strong" });
}

// Loads the stored connection, checks that it belongs to SHIPMENT_EMAIL_FROM and gets a fresh
// access token. Called before anything is claimed, so a missing or wrong connection never
// consumes an attempt. Never throws.
// Returns { ready: true, send(msg) } | { ready: false, reason }.
export async function openGmailTransport({ settings, store, fetchImpl = fetch, now = Date.now }) {
  try {
    const st = store || connectionStore();
    const loaded = await loadConnection(st, { clientId: settings.clientId, clientSecret: settings.clientSecret, from: settings.from });
    if (loaded.state !== "active") return { ready: false, reason: `gmail_${loaded.state}` };
    if (!checkScopes(loaded.record.scope).ok) {
      await flagReconnect(st, loaded, "scope", now());
      return { ready: false, reason: "gmail_needs_reconnect" };
    }
    const token = await refreshAccessToken({ clientId: settings.clientId, clientSecret: settings.clientSecret, refreshToken: loaded.refreshToken, fetchImpl });
    if (!token.ok) {
      if (token.reconnect) await flagReconnect(st, loaded, token.error, now());
      return { ready: false, reason: token.reconnect ? "gmail_needs_reconnect" : `gmail_${token.error}` };
    }
    let flagged = false;
    const send = async msg => {
      const result = await sendViaGmailApi({ accessToken: token.accessToken, from: settings.from, fetchImpl, ...msg });
      if (result.reconnect && !flagged) {
        flagged = true;
        await flagReconnect(st, loaded, result.error, now());
      }
      return result;
    };
    return { ready: true, send };
  } catch {
    return { ready: false, reason: "gmail_unavailable" };
  }
}
