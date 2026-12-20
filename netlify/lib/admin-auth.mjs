// Server-side admin authentication for FOX GAMER Entregas.
//
// - The admin password lives only in the server environment (never in the browser bundle).
// - A successful login issues a signed, HttpOnly, Secure, SameSite=Strict session cookie.
//   The signing key is derived from the admin password (or ADMIN_SESSION_SECRET when set),
//   so rotating the password invalidates every existing session.
// - Failed logins are throttled per client IP in a durable store (Netlify Blobs).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "__Host-fg_admin";
export const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours
export const MIN_SECRET_LENGTH = 16;
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;

const DEFAULT_USERNAME = "foxgamer";

export function readEnv(name) {
  if (typeof Netlify !== "undefined" && Netlify?.env?.get) return Netlify.env.get(name);
  return process.env[name];
}

export function adminConfig(env = readEnv) {
  const password = env("ADMIN_TOKEN") || "";
  const username = String(env("ADMIN_USERNAME") || DEFAULT_USERNAME).trim().toLowerCase();
  const sessionSecret = env("ADMIN_SESSION_SECRET") || "";
  return {
    username,
    password,
    configured: password.length >= MIN_SECRET_LENGTH,
    signingKey: createHmac("sha256", sessionSecret.length >= MIN_SECRET_LENGTH ? sessionSecret : password)
      .update("foxgamer-admin-session-v1")
      .digest()
  };
}

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

export function safeEqual(a, b) {
  return timingSafeEqual(digest(a), digest(b));
}

export function checkCredentials(config, username, password) {
  if (!config.configured) return false;
  const userOk = safeEqual(String(username || "").trim().toLowerCase(), config.username);
  const passOk = safeEqual(String(password || ""), config.password);
  return userOk && passOk;
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

export function createSessionToken(config, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const payload = { sub: config.username, iat, exp: iat + SESSION_TTL_SECONDS, jti: b64u(randomBytes(12)) };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(createHmac("sha256", config.signingKey).update(body).digest());
  return `${body}.${sig}`;
}

export function verifySessionToken(config, token, nowMs = Date.now()) {
  if (!config.configured || !token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = b64u(createHmac("sha256", config.signingKey).update(body).digest());
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload || typeof payload.exp !== "number") return null;
    if (payload.exp * 1000 <= nowMs) return null;
    if (payload.sub !== config.username) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getCookie(req, name) {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function sessionCookie(token) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function clearedSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function getSession(req, config) {
  return verifySessionToken(config, getCookie(req, SESSION_COOKIE));
}

// Rejects cross-site state-changing requests. SameSite=Strict already blocks the cookie
// cross-site; this is defence in depth.
export function isSameOrigin(req) {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && !["same-origin", "none"].includes(fetchSite)) return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

export function json(status, body, extraHeaders = {}) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (Array.isArray(value)) value.forEach(v => headers.append(key, v));
    else headers.set(key, value);
  }
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

export function clientKey(ip) {
  return "ip-" + createHash("sha256").update(String(ip || "unknown")).digest("hex").slice(0, 32);
}

// Login throttling backed by a key/value store with get(key,{type:"json"}), setJSON, delete.
export async function loginLockStatus(store, key, nowMs = Date.now()) {
  const record = await store.get(key, { type: "json" }).catch(() => null);
  if (record?.lockedUntil && record.lockedUntil > nowMs) {
    return { locked: true, retryAfter: Math.ceil((record.lockedUntil - nowMs) / 1000) };
  }
  return { locked: false, record };
}

export async function registerFailure(store, key, record, nowMs = Date.now()) {
  const fresh = !record || !record.first || nowMs - record.first > FAILURE_WINDOW_MS || (record.lockedUntil && record.lockedUntil <= nowMs);
  const next = fresh ? { count: 1, first: nowMs } : { count: (record.count || 0) + 1, first: record.first };
  if (next.count >= MAX_FAILURES) next.lockedUntil = nowMs + LOCK_MS;
  await store.setJSON(key, next);
  return next;
}

export async function clearFailures(store, key) {
  await store.delete(key).catch(() => {});
}
