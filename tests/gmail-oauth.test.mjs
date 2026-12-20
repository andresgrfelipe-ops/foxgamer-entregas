// Mock-based tests for the Gmail OAuth connection flow: no network, no Google, no real secrets.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { adminConfig } from "../netlify/lib/admin-auth.mjs";
import { handleSession } from "../netlify/functions/admin-session.mjs";
import { OAUTH_COOKIE, STATE_TTL_MS, config as fnConfig, handleGmail } from "../netlify/functions/gmail-oauth.mjs";
import { CONNECTION_KEY, PENDING_PREFIX, REDIRECT_URI, loadConnection } from "../netlify/lib/gmail-connection.mjs";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_SENDER, fakeBlobs, fakeIdToken } from "./helpers.mjs";

const PROD = "https://entregasfoxgamer.co";
const PASSWORD = "test-only-password-0123456789";
const admin = adminConfig(n => ({ ADMIN_TOKEN: PASSWORD })[n]);
const ENV = { GMAIL_CLIENT_ID: TEST_CLIENT_ID, GMAIL_CLIENT_SECRET: TEST_CLIENT_SECRET, SHIPMENT_EMAIL_FROM: TEST_SENDER, EMAIL_NOTIFICATIONS_ENABLED: "true" };
const env = (o = {}) => n => ({ ...ENV, ...o })[n];
const REFRESH = "test-only-refresh-token-placeholder";
const ACCESS = "test-only-access-token-placeholder";
const CODE = "test-only-authorization-code-placeholder";
const SEND = "https://www.googleapis.com/auth/gmail.send";
const T0 = Date.parse("2026-12-20T15:00:00Z");

const throttle = { async get() { return null; }, async setJSON() {}, async delete() {} };
async function login(origin = PROD) {
  const r = new Request(origin + "/api/admin/session", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ username: "foxgamer", password: PASSWORD }) });
  const res = await handleSession(r, { config: admin, store: throttle, ip: "203.0.113.9" });
  return res.headers.get("set-cookie").split(";")[0];
}

function request(method, path, { cookies = [], origin = PROD, base = PROD, site } = {}) {
  const h = new Headers();
  if (cookies.length) h.set("cookie", cookies.filter(Boolean).join("; "));
  if (origin) h.set("origin", origin);
  if (site) h.set("sec-fetch-site", site);
  if (method === "POST") h.set("content-type", "application/json");
  return new Request(base + path, { method, headers: h, body: method === "POST" ? "{}" : undefined });
}

const cookieOf = res => (res.headers.get("set-cookie") || "").split(";")[0];

function google({ tokens, status = 200, idClaims } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const u = String(url);
    const form = new URLSearchParams(init.body);
    calls.push({ url: u, form, init });
    if (u === "https://oauth2.googleapis.com/revoke") return new Response("", { status: 200 });
    if (u !== "https://oauth2.googleapis.com/token") throw new Error("unexpected " + u);
    if (status !== 200) return new Response(JSON.stringify({ error: "invalid_grant" }), { status });
    const nonce = fn.nonce;
    const claims = { iss: "https://accounts.google.com", aud: TEST_CLIENT_ID, exp: Math.floor(T0 / 1000) + 3600, email: TEST_SENDER, email_verified: true, nonce, ...idClaims };
    return new Response(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3599, scope: `openid ${SEND} https://www.googleapis.com/auth/userinfo.email`, token_type: "Bearer", id_token: fakeIdToken(claims), ...tokens }), { status: 200 });
  };
  fn.calls = calls;
  return fn;
}

function harness({ deployContext = "production", envO = {}, store = fakeBlobs(), fetchImpl = google(), clock = { t: T0 } } = {}) {
  let storeOpened = 0;
  const call = r => handleGmail(r, { config: admin, env: env(envO), store: () => { storeOpened++; return store; }, deployContext, fetchImpl, now: () => clock.t });
  return { call, store, fetchImpl, clock, opened: () => storeOpened };
}

// Runs connect → (Google) → callback. Returns everything needed to finish.
async function startAndReturn(h, session, { query } = {}) {
  const res = await h.call(request("POST", "/api/admin/gmail/connect", { cookies: [session] }));
  assert.equal(res.status, 200);
  const { url } = await res.json();
  const auth = new URL(url);
  const temp = cookieOf(res);
  h.fetchImpl.nonce = auth.searchParams.get("nonce");
  const state = auth.searchParams.get("state");
  const q = query ? query(state) : `code=${encodeURIComponent(CODE)}&state=${state}&scope=${encodeURIComponent(SEND)}`;
  // Google's redirect is a cross-site top-level navigation: the Strict admin cookie is not sent.
  const cb = await h.call(request("GET", `/api/admin/gmail/callback?${q}`, { cookies: [temp], origin: null, site: "cross-site" }));
  return { res, auth, temp, state, cb };
}

test("connect: only an authenticated admin, same origin, on production at entregasfoxgamer.co", async () => {
  const session = await login();
  const h = harness();
  assert.equal((await h.call(request("POST", "/api/admin/gmail/connect"))).status, 401);
  assert.equal((await h.call(request("POST", "/api/admin/gmail/connect", { cookies: [session], origin: null }))).status, 403, "Origin required");
  assert.equal((await h.call(request("POST", "/api/admin/gmail/connect", { cookies: [session], origin: "https://evil.example" }))).status, 403);
  assert.equal((await h.call(request("POST", "/api/admin/gmail/connect", { cookies: [session], site: "cross-site" }))).status, 403);
  assert.equal((await h.call(request("GET", "/api/admin/gmail/connect", { cookies: [session] }))).status, 405);
  assert.equal(h.opened(), 0);

  for (const ctx of ["deploy-preview", "branch-deploy", "dev", null]) {
    const p = harness({ deployContext: ctx });
    const r = await p.call(request("POST", "/api/admin/gmail/connect", { cookies: [session] }));
    assert.equal(r.status, 403, String(ctx));
    assert.equal((await r.json()).code, "production_only");
    assert.equal(p.opened(), 0, "previews never touch the stored connection");
  }
  const netlifyHost = "https://fox-gamer-entregas.netlify.app";
  const other = harness();
  assert.equal((await other.call(request("POST", "/api/admin/gmail/connect", { cookies: [await login(netlifyHost)], origin: netlifyHost, base: netlifyHost }))).status, 403);

  for (const missing of [{ GMAIL_CLIENT_ID: undefined }, { GMAIL_CLIENT_SECRET: undefined }, { SHIPMENT_EMAIL_FROM: undefined }, { SHIPMENT_EMAIL_FROM: "FOX <x@y.co>" }]) {
    const m = harness({ envO: missing });
    assert.equal((await m.call(request("POST", "/api/admin/gmail/connect", { cookies: [session] }))).status, 503);
  }
});

test("connect: authorization URL requests only gmail.send (+ openid email), offline, consent, PKCE S256, fixed redirect", async () => {
  const session = await login();
  const h = harness();
  const res = await h.call(request("POST", "/api/admin/gmail/connect", { cookies: [session] }));
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ["url"]);
  const u = new URL(body.url);
  assert.equal(u.origin + u.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  const p = Object.fromEntries(u.searchParams);
  assert.equal(p.client_id, TEST_CLIENT_ID);
  assert.equal(p.redirect_uri, "https://entregasfoxgamer.co/api/admin/gmail/callback");
  assert.equal(REDIRECT_URI, p.redirect_uri);
  assert.equal(p.response_type, "code");
  assert.equal(p.scope, `openid email ${SEND}`);
  assert.ok(!/readonly|modify|compose|mail\.google\.com|metadata/.test(p.scope));
  assert.equal(p.access_type, "offline");
  assert.equal(p.prompt, "consent");
  assert.equal(p.code_challenge_method, "S256");
  assert.match(p.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(p.state, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(p.nonce);
  assert.equal(p.include_granted_scopes, undefined);
  assert.equal(p.login_hint, undefined, "the sender address is not put in responses");
  assert.ok(!body.url.includes(TEST_CLIENT_SECRET) && !body.url.includes(encodeURIComponent(TEST_SENDER)));

  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie.startsWith(`${OAUTH_COOKIE}=`));
  assert.match(setCookie, /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  // The pending state is stored server-side: PKCE verifier encrypted, nothing reusable in clear.
  const [key] = [...h.store.data.keys()];
  assert.ok(key.startsWith(PENDING_PREFIX) && !key.includes(p.state));
  const rec = JSON.parse(h.store.data.get(key).v);
  assert.equal(rec.status, "started");
  assert.equal(rec.expires_at - rec.created_at, STATE_TTL_MS);
  assert.ok(rec.verifier.ct && !h.store.raw().includes(p.state));
  assert.ok(h.store.writes[0].opts.onlyIfNew);
});

test("full flow: Lax cookie on the Google redirect, session rechecked on finish, refresh token stored encrypted", async () => {
  const session = await login();
  const h = harness();
  const { auth, temp, cb } = await startAndReturn(h, session);
  assert.equal(cb.status, 303);
  assert.equal(cb.headers.get("location"), "/admin?gmail=finalizar");
  assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
  assert.equal(cb.headers.get("set-cookie"), null, "temporary cookie kept for finishing");
  assert.equal(h.fetchImpl.calls.length, 0, "the code is not exchanged before the admin session is rechecked");
  assert.ok(!h.store.raw().includes(CODE), "the code is kept only encrypted");

  // Finish without the admin session (e.g. expired): refused, nothing exchanged.
  assert.equal((await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [temp] }))).status, 401);
  assert.equal(h.fetchImpl.calls.length, 0);

  const done = await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, temp] }));
  const body = await done.json();
  assert.equal(done.status, 200, JSON.stringify(body));
  assert.deepEqual(Object.keys(body).sort(), ["connected_at", "connection", "ok"]);
  assert.match(done.headers.get("set-cookie"), new RegExp(`^${OAUTH_COOKIE}=; .*Max-Age=0`));
  const text = JSON.stringify(body);
  for (const secret of [REFRESH, ACCESS, CODE, TEST_SENDER, TEST_CLIENT_SECRET]) assert.ok(!text.includes(secret));

  const ex = h.fetchImpl.calls[0];
  assert.equal(ex.form.get("grant_type"), "authorization_code");
  assert.equal(ex.form.get("code"), CODE);
  assert.equal(ex.form.get("redirect_uri"), REDIRECT_URI);
  assert.equal(createHash("sha256").update(ex.form.get("code_verifier")).digest("base64url"), auth.searchParams.get("code_challenge"), "PKCE S256");

  assert.ok(!h.store.raw().includes(REFRESH) && !h.store.raw().includes(TEST_SENDER), "no token or address in clear at rest");
  assert.deepEqual([...h.store.data.keys()], [CONNECTION_KEY], "the one-time state is gone");
  const loaded = await loadConnection(h.store, { clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET, from: TEST_SENDER });
  assert.equal(loaded.state, "active");
  assert.equal(loaded.refreshToken, REFRESH);

  // Replays: the same callback and the same finish are refused and exchange nothing again.
  const replayCb = await h.call(request("GET", `/api/admin/gmail/callback?code=${CODE}&state=${auth.searchParams.get("state")}`, { cookies: [temp], origin: null }));
  assert.equal(replayCb.headers.get("location"), "/admin?gmail=estado_invalido");
  const replay = await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, temp] }));
  assert.equal(replay.status, 400);
  assert.equal(h.fetchImpl.calls.length, 1);

  // Status shows the state only.
  const st = await h.call(request("GET", "/api/admin/gmail/status", { cookies: [session] }));
  const sb = await st.json();
  assert.equal(sb.connection, "active");
  assert.equal(sb.ready_to_send, true);
  assert.ok(!JSON.stringify(sb).includes(TEST_SENDER));

  // Reconnecting replaces it only through a conditional write on the current version.
  const again = await startAndReturn(h, session);
  const r2 = await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, again.temp] }));
  assert.equal(r2.status, 200);
  assert.ok(h.store.writes.filter(w => w.key === CONNECTION_KEY).at(-1).opts.onlyIfMatch);
});

test("failed consent, bad, forged, expired and cross-browser state", async () => {
  const session = await login();

  const denied = harness();
  const d = await startAndReturn(denied, session, { query: s => `error=access_denied&state=${s}` });
  assert.equal(d.cb.headers.get("location"), "/admin?gmail=cancelado");
  assert.match(d.cb.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(denied.store.data.size, 0, "state discarded");
  assert.equal((await denied.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, d.temp] }))).status, 400);

  const noCode = harness();
  const n = await startAndReturn(noCode, session, { query: s => `state=${s}` });
  assert.equal(n.cb.headers.get("location"), "/admin?gmail=sin_codigo");

  const cases = {
    "no cookie": (s, temp) => [`code=${CODE}&state=${s}`, []],
    "other state": (s, temp) => [`code=${CODE}&state=${"A".repeat(43)}`, [temp]],
    "malformed state": (s, temp) => [`code=${CODE}&state=x`, [temp]],
    "missing state": (s, temp) => [`code=${CODE}`, [temp]],
    "other browser": (s, temp) => [`code=${CODE}&state=${s}`, [temp.replace(/\.[^.]+$/, "." + "B".repeat(43))]],
    "garbage cookie": (s, temp) => [`code=${CODE}&state=${s}`, [`${OAUTH_COOKIE}=x.y.z`]]
  };
  for (const [name, make] of Object.entries(cases)) {
    const h = harness();
    const res = await h.call(request("POST", "/api/admin/gmail/connect", { cookies: [session] }));
    const state = new URL((await res.json()).url).searchParams.get("state");
    const [q, cookies] = make(state, cookieOf(res));
    const cb = await h.call(request("GET", `/api/admin/gmail/callback?${q}`, { cookies, origin: null }));
    assert.equal(cb.headers.get("location"), "/admin?gmail=estado_invalido", name);
    assert.equal(h.fetchImpl.calls.length, 0, name);
    assert.equal(JSON.parse([...h.store.data.values()][0].v).status, "started", `${name}: the legitimate state is not consumed`);
  }

  const late = harness();
  const res = await late.call(request("POST", "/api/admin/gmail/connect", { cookies: [session] }));
  const state = new URL((await res.json()).url).searchParams.get("state");
  late.clock.t += STATE_TTL_MS + 1;
  const cb = await late.call(request("GET", `/api/admin/gmail/callback?code=${CODE}&state=${state}`, { cookies: [cookieOf(res)], origin: null }));
  assert.equal(cb.headers.get("location"), "/admin?gmail=estado_invalido");

  // Expired between callback and finish.
  const slow = harness();
  const s2 = await startAndReturn(slow, session);
  slow.clock.t += STATE_TTL_MS + 1;
  assert.equal((await slow.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, s2.temp] }))).status, 400);
  assert.equal(slow.fetchImpl.calls.length, 0);
});

test("finish is bound to the admin session that started it and runs once even when raced", async () => {
  const session = await login();
  const h = harness();
  const { temp } = await startAndReturn(h, session);
  const otherSession = await login();
  const r = await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [otherSession, temp] }));
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, "session_changed");
  assert.equal(h.fetchImpl.calls.length, 0);
  assert.equal(h.store.data.size, 0);

  assert.equal((await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, temp], origin: "https://evil.example" }))).status, 403);

  const race = harness();
  const s = await startAndReturn(race, session);
  const [a, b] = await Promise.all([
    race.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, s.temp] })),
    race.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, s.temp] }))
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(race.fetchImpl.calls.filter(c => c.url.endsWith("/token")).length, 1, "the code is exchanged once");
});

test("fail closed: wrong account, missing refresh token, missing or broader scopes, bad ID token, Google errors", async () => {
  const session = await login();
  const cases = [
    ["wrong_account", { idClaims: { email: "otra.cuenta@example.com" } }, true],
    ["identity", { idClaims: { email_verified: false } }, true],
    ["identity", { idClaims: { aud: "someone-else.apps.googleusercontent.com" } }, true],
    ["identity", { idClaims: { nonce: "forged" } }, true],
    ["identity", { idClaims: { iss: "https://evil.example" } }, true],
    ["identity", { tokens: { id_token: undefined } }, true],
    ["no_refresh_token", { tokens: { refresh_token: undefined } }, false],
    ["scope_missing", { tokens: { scope: "openid https://www.googleapis.com/auth/userinfo.email" } }, false],
    ["scope_too_broad", { tokens: { scope: `openid ${SEND} https://www.googleapis.com/auth/gmail.readonly` } }, false],
    ["code_rejected", { status: 400 }, false],
    ["google_unreachable", { status: 503 }, false]
  ];
  for (const [code, g, revoked] of cases) {
    const h = harness({ fetchImpl: google(g) });
    const { temp } = await startAndReturn(h, session);
    const res = await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, temp] }));
    const body = await res.json();
    assert.equal(body.code, code, JSON.stringify(g));
    assert.ok(res.status >= 400);
    assert.equal(h.store.data.has(CONNECTION_KEY), false, `${code}: nothing saved`);
    assert.equal(h.store.data.size, 0, `${code}: state discarded`);
    assert.equal(h.fetchImpl.calls.some(c => c.url.endsWith("/revoke")), revoked, code);
    assert.ok(!JSON.stringify(body).includes("otra.cuenta") && !JSON.stringify(body).includes(REFRESH));
  }
  // A failed attempt never replaces a working connection.
  const h = harness();
  const ok = await startAndReturn(h, session);
  await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, ok.temp] }));
  const before = h.store.data.get(CONNECTION_KEY).v;
  h.fetchImpl = google({ idClaims: { email: "otra.cuenta@example.com" } });
  const bad = harness({ store: h.store, fetchImpl: h.fetchImpl });
  const b = await startAndReturn(bad, session);
  await bad.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, b.temp] }));
  assert.equal(h.store.data.get(CONNECTION_KEY).v, before);
});

test("previews: status reports preview, callback and finish refuse without reading the store", async () => {
  const session = await login();
  for (const ctx of ["deploy-preview", "branch-deploy"]) {
    const h = harness({ deployContext: ctx });
    const st = await h.call(request("GET", "/api/admin/gmail/status", { cookies: [session] }));
    assert.deepEqual(await st.json(), { production: false, configured: true, sending_enabled: true, connection: "not_checked" });
    const cb = await h.call(request("GET", `/api/admin/gmail/callback?code=${CODE}&state=${"A".repeat(43)}`, { origin: null }));
    assert.equal(cb.headers.get("location"), "/admin?gmail=solo_produccion");
    assert.equal((await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session] }))).status, 403);
    assert.equal(h.opened(), 0);
    assert.equal(h.fetchImpl.calls.length, 0);
  }
  assert.equal((await harness().call(request("GET", "/api/admin/gmail/status"))).status, 401);
  assert.equal((await harness().call(request("GET", "/api/admin/gmail/unknown", { cookies: [session] }))).status, 404);
});

test("nothing in the flow is logged, and the routes are only the four admin endpoints", async () => {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.join(" "));
  try {
    const session = await login();
    const h = harness();
    const { temp } = await startAndReturn(h, session);
    await h.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, temp] }));
    const bad = harness({ fetchImpl: google({ idClaims: { email: "otra.cuenta@example.com" } }) });
    const b = await startAndReturn(bad, session);
    await bad.call(request("POST", "/api/admin/gmail/finish", { cookies: [session, b.temp] }));
  } finally {
    Object.assign(console, orig);
  }
  const all = lines.join("\n");
  for (const secret of [CODE, REFRESH, ACCESS, TEST_SENDER, TEST_CLIENT_SECRET, "otra.cuenta"]) assert.ok(!all.includes(secret), secret);

  assert.deepEqual(fnConfig.path, ["/api/admin/gmail/connect", "/api/admin/gmail/callback", "/api/admin/gmail/finish", "/api/admin/gmail/status"]);
  assert.ok(fnConfig.rateLimit);
  const source = readFileSync(new URL("../netlify/functions/gmail-oauth.mjs", import.meta.url), "utf8");
  assert.ok(!/req\.json\(\)|formData\(\)/.test(source), "no request body is read: no recipient or content can come from the browser");
  assert.ok(!/console\.(log|warn|info)/.test(source));
});

test("admin UI: Spanish Conectar Gmail button hidden until the session is confirmed; no secrets in the frontend", () => {
  const html = readFileSync(new URL("../admin.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../admin.js", import.meta.url), "utf8");
  assert.match(html, /<div id="gmail-connection" class="gmail-connection" hidden>/);
  assert.match(html, />Conectar Gmail<\/button>/);
  assert.match(js, /\/api\/admin\/gmail\/connect/);
  assert.match(js, /method: "POST"/);
  assert.match(js, /startsWith\("https:\/\/accounts\.google\.com\/"\)/);
  assert.match(js, /if \(ok\) \{ render\(\); initGmail\(\); \}/);
  for (const file of [html, js, readFileSync(new URL("../app.js", import.meta.url), "utf8")]) {
    assert.ok(!/client_secret|refresh_token|GMAIL_CLIENT_SECRET\s*=/.test(file));
  }
});
