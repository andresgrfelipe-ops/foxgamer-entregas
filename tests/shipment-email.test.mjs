// Mock-based tests for shipment emails: no network, no real database, no real mail, no real secrets.
// Run with: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adminConfig } from "../netlify/lib/admin-auth.mjs";
import { handleSession } from "../netlify/functions/admin-session.mjs";
import { handleShipments, errorResponse, createSupabase, noticeScheduler, noticeState } from "../netlify/functions/shipments.mjs";
import {
  ATTEMPT_MARK, MAX_ATTEMPTS, backoffMs, emailSettings, isValidEmail, normalizeCustomerEmail,
  processQueue, renderEmail, sendShipmentNotice
} from "../netlify/lib/shipment-email.mjs";
import { buildMessage, classifyGmailResponse, openGmailTransport, refreshAccessToken, sendViaGmailApi } from "../netlify/lib/gmail-api.mjs";
import { CONNECTION_KEY, buildConnection } from "../netlify/lib/gmail-connection.mjs";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, fakeBlobs, fakeIdToken } from "./helpers.mjs";
import { isJwtKey, redact, supabaseAuthHeaders } from "../netlify/lib/supabase.mjs";
import scheduled, { config as scheduledConfig } from "../netlify/functions/shipment-emails.mjs";

const TEST_PASSWORD = "test-only-password-0123456789";
const ORIGIN = "https://preview.example.test";
const config = adminConfig(name => ({ ADMIN_TOKEN: TEST_PASSWORD })[name]);
// Legacy-style key: an unsigned, JWT-shaped placeholder built from obviously fake claims.
const FAKE_JWT = fakeIdToken({ placeholder: "test-only-legacy-key-not-a-credential" });
// Modern-style key: any non-JWT value takes the same code path, so a plain placeholder is used.
const FAKE_SECRET = "test-only-modern-key-placeholder";
const FAKE_SENDER = "tienda.prueba@example.com";
const RECIPIENT = "cliente.prueba@example.com";

function req(method, path, { body, cookie, origin = ORIGIN } = {}) {
  const h = new Headers();
  if (body !== undefined) h.set("content-type", "application/json");
  if (cookie) h.set("cookie", cookie);
  if (origin) h.set("origin", origin);
  return new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

const store = { async get() { return null; }, async setJSON() {}, async delete() {} };
async function adminCookie() {
  const res = await handleSession(req("POST", "/api/admin/session", { body: { username: "foxgamer", password: TEST_PASSWORD } }), { config, store, ip: "203.0.113.1" });
  return (res.headers.get("set-cookie") || "").split(";")[0];
}

// In-memory shipments + events. Mimics the DB side: an event insert for a shipment with an email
// enqueues one outbox row; repeated statuses are suppressed by the API (never sent here).
function fakeDb(initial = []) {
  const shipments = initial.map(s => ({ ...s }));
  const events = [];
  const outbox = [];
  const calls = [];
  const sb = async (path, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, method, body });
    const id = decodeURIComponent((path.match(/id=eq\.([^&]+)/) || [])[1] || "");
    const statusEq = path.match(/status=eq\.([^&]+)/);
    if (method === "GET") return shipments.filter(s => !id || s.id === id).map(s => ({ ...s }));
    if (method === "POST" && path === "shipments") {
      const row = { id: `new-${shipments.length + 1}`, ...body[0] };
      shipments.push(row);
      return [row];
    }
    if (method === "POST" && path === "shipment_events") {
      for (const ev of body) {
        ev.id = events.length + 1;
        events.push(ev);
        const s = shipments.find(x => x.id === ev.shipment_id);
        if (s?.customer_email) outbox.push({ shipment_id: s.id, status: ev.status, recipient: s.customer_email });
      }
      return body;
    }
    if (method === "PATCH") {
      const hits = shipments.filter(s => s.id === id && (!statusEq || s.status === decodeURIComponent(statusEq[1])));
      hits.forEach(s => Object.assign(s, body));
      return hits.map(s => ({ ...s }));
    }
    return [];
  };
  return { sb, shipments, events, outbox, calls };
}

async function api(request, sb, notify) {
  try { return await handleShipments(request, { config, sb, env: () => undefined, notify }); } catch (e) { return errorResponse(e); }
}

const NEW_GUIDE = { guide: "FG-2026-100001", customer_name: "Ana", customer_phone: "3000000000", product: "Control", address: "Calle 1", city: "Medellín" };

// ---------------------------------------------------------------------------
// Creation and status changes
// ---------------------------------------------------------------------------

test("creation stores the trimmed email and emits exactly one event after the insert", async () => {
  const cookie = await adminCookie();
  const db = fakeDb();
  const res = await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email: `  ${RECIPIENT}  `, note: "Nota privada" } }), db.sb);
  assert.equal(res.status, 201);
  assert.equal(db.shipments[0].customer_email, RECIPIENT);
  assert.equal(db.events.length, 1);
  const insertIdx = db.calls.findIndex(c => c.path === "shipments" && c.method === "POST");
  const eventIdx = db.calls.findIndex(c => c.path === "shipment_events");
  assert.ok(insertIdx < eventIdx, "event comes after the shipment is persisted");
  assert.equal(db.outbox.length, 1);
});

test("creation without email stores null and enqueues nothing", async () => {
  const cookie = await adminCookie();
  for (const customer_email of [undefined, "", "   ", null]) {
    const db = fakeDb();
    const res = await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email } }), db.sb);
    assert.equal(res.status, 201);
    assert.equal(db.calls[0].body[0].customer_email, null);
    assert.equal(db.events.length, 1);
    assert.equal(db.outbox.length, 0);
  }
});

test("invalid emails are rejected before anything is written", async () => {
  const cookie = await adminCookie();
  for (const customer_email of ["no-es-correo", "a@b", "a b@c.co", "x@y.co\r\nBcc: z@w.co", "a..b@c.co", "a".repeat(250) + "@c.co", 12, ["a@b.co"]]) {
    const db = fakeDb();
    const res = await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email } }), db.sb);
    assert.equal(res.status, 400, String(customer_email));
    assert.match((await res.json()).error, /Correo del cliente no válido/);
    assert.equal(db.calls.length, 0);
  }
});

test("only real status changes create events, including returning to an earlier status", async () => {
  const cookie = await adminCookie();
  const db = fakeDb([{ id: "s1", guide: "FG-1", status: "Guía creada", customer_email: RECIPIENT }]);
  const patch = body => api(req("PATCH", "/api/shipments", { cookie, body: { id: "s1", ...body } }), db.sb);

  assert.equal((await patch({ status: "En tránsito" })).status, 200);
  assert.equal((await patch({ status: "En tránsito" })).status, 200);            // same status
  assert.equal((await patch({ status: "En tránsito", driver: "Luis" })).status, 200); // edit only
  assert.equal((await patch({ status: "Novedad" })).status, 200);
  assert.equal((await patch({ status: "En tránsito" })).status, 200);            // revisit earlier
  assert.deepEqual(db.events.map(e => e.status), ["En tránsito", "Novedad", "En tránsito"]);
  assert.equal(db.outbox.length, 3);
  assert.equal(db.shipments[0].driver, "Luis");
});

test("status changes are guarded against concurrent edits", async () => {
  const cookie = await adminCookie();
  const db = fakeDb([{ id: "s1", guide: "FG-1", status: "Recogido" }]);
  const raced = async (path, options) => {
    if (options?.method === "PATCH") db.shipments[0].status = "En reparto"; // someone else changed it
    return db.sb(path, options);
  };
  const res = await api(req("PATCH", "/api/shipments", { cookie, body: { id: "s1", status: "Entregado" } }), raced);
  assert.equal(res.status, 409);
  assert.equal(db.events.length, 0);
});

test("edits cannot change or add a customer email", async () => {
  const cookie = await adminCookie();
  const db = fakeDb([{ id: "old", guide: "FG-OLD", status: "Recogido", customer_email: null }]);
  await api(req("PATCH", "/api/shipments", { cookie, body: { id: "old", status: "Recogido", customer_email: RECIPIENT } }), db.sb);
  await api(req("PATCH", "/api/shipments", { cookie, body: { id: "old", status: "Entregado", customer_email: RECIPIENT } }), db.sb);
  assert.equal(db.shipments[0].customer_email, null);
  assert.ok(db.calls.every(c => !JSON.stringify(c.body || "").includes(RECIPIENT)));
  assert.equal(db.outbox.length, 0, "older shipment without email is never notified");
});

test("legacy recovery never sets an email", () => {
  const source = readFileSync(new URL("../netlify/functions/shipments.mjs", import.meta.url), "utf8");
  const recovery = source.slice(source.indexOf("function normalizeLegacy"), source.indexOf("async function readBody"));
  assert.ok(recovery.length > 100);
  assert.ok(!recovery.includes("customer_email"), "imported guides are never enrolled for notices");
});

test("missing customer_email column: saving without email still works, with email it is refused clearly", async () => {
  const cookie = await adminCookie();
  const mk = () => {
    const bodies = [];
    const sb = async (path, options = {}) => {
      if (path === "shipments" && options.method === "POST") {
        const row = JSON.parse(options.body)[0];
        bodies.push(row);
        if ("customer_email" in row) throw new Error("Could not find the 'customer_email' column of 'shipments' in the schema cache");
        return [{ id: "x", ...row }];
      }
      return [];
    };
    return { sb, bodies };
  };
  const a = mk();
  assert.equal((await api(req("POST", "/api/shipments", { cookie, body: NEW_GUIDE }), a.sb)).status, 201);
  const b = mk();
  assert.equal((await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email: RECIPIENT } }), b.sb)).status, 503);
  assert.equal(b.bodies.length, 1);
});

test("database errors are logged without email addresses", async () => {
  const cookie = await adminCookie();
  const logged = [];
  const orig = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const sb = async () => { throw new Error(`Failing row contains (${RECIPIENT})`); };
    const res = await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email: RECIPIENT } }), sb);
    assert.equal(res.status, 500);
    assert.ok(!(await res.text()).includes(RECIPIENT));
  } finally {
    console.error = orig;
  }
  assert.ok(logged.length && logged.every(l => !l.includes(RECIPIENT)));
  assert.equal(redact(`x ${RECIPIENT} y`), "x [correo] y");
});

test("unauthenticated requests cannot create guides with emails", async () => {
  const db = fakeDb();
  const res = await api(req("POST", "/api/shipments", { body: { ...NEW_GUIDE, customer_email: RECIPIENT } }), db.sb);
  assert.equal(res.status, 401);
  assert.equal(db.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Supabase key compatibility
// ---------------------------------------------------------------------------

test("legacy JWT keys use Bearer; modern non-JWT secret keys are sent only as apikey", async () => {
  assert.ok(isJwtKey(FAKE_JWT));
  assert.ok(!isJwtKey(FAKE_SECRET));
  assert.deepEqual(supabaseAuthHeaders(FAKE_JWT), { apikey: FAKE_JWT, authorization: `Bearer ${FAKE_JWT}` });
  assert.deepEqual(supabaseAuthHeaders(FAKE_SECRET), { apikey: FAKE_SECRET });

  for (const key of [FAKE_JWT, FAKE_SECRET]) {
    let seen;
    const sb = createSupabase({ url: "https://db.example.test", key, fetchImpl: async (_url, init) => { seen = init.headers; return new Response("[]", { status: 200 }); } });
    await sb("shipments?select=id");
    assert.equal(seen.apikey, key);
    assert.equal("authorization" in seen, key === FAKE_JWT);
  }
});

// ---------------------------------------------------------------------------
// Admin API → immediate notice wiring
// ---------------------------------------------------------------------------

test("creation with email starts exactly one server-side notice for the new event; without email none", async () => {
  const cookie = await adminCookie();
  const db = fakeDb();
  const started = [];
  const res = await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email: RECIPIENT } }), db.sb, (...a) => started.push(a));
  assert.equal(res.status, 201);
  assert.deepEqual(started, [[db.shipments[0].id, db.events[0].id]], "only ids from the database, never an address");

  const db2 = fakeDb();
  const started2 = [];
  await api(req("POST", "/api/shipments", { cookie, body: NEW_GUIDE }), db2.sb, (...a) => started2.push(a));
  assert.equal(started2.length, 0);
});

test("status changes start a notice only on real changes; no-op edits, recovery and failed saves never do", async () => {
  const cookie = await adminCookie();
  const db = fakeDb([{ id: "s1", guide: "FG-1", status: "Guía creada", customer_email: RECIPIENT }]);
  const started = [];
  const patch = body => api(req("PATCH", "/api/shipments", { cookie, body: { id: "s1", ...body } }), db.sb, (...a) => started.push(a));
  await patch({ status: "Recogido", customer_email: "atacante@example.com" });
  await patch({ status: "Recogido" });                  // same status
  await patch({ status: "Recogido", driver: "Luis" });   // edit only
  await patch({ status: "Guía creada" });               // revisit earlier status
  assert.deepEqual(started, [["s1", 1], ["s1", 2]]);
  assert.ok(db.calls.every(c => !JSON.stringify(c.body || "").includes("atacante")), "request can never override the recipient");

  const raced = fakeDb([{ id: "s1", guide: "FG-1", status: "Recogido", customer_email: RECIPIENT }]);
  const startedRaced = [];
  const sb = async (path, options) => { if (options?.method === "PATCH") raced.shipments[0].status = "En reparto"; return raced.sb(path, options); };
  assert.equal((await api(req("PATCH", "/api/shipments", { cookie, body: { id: "s1", status: "Entregado" } }), sb, (...a) => startedRaced.push(a))).status, 409);
  assert.equal(startedRaced.length, 0);

  const failing = fakeDb();
  const startedFail = [];
  const sbFail = async (path, options) => { if (path === "shipment_events") throw new Error("boom"); return failing.sb(path, options); };
  assert.equal((await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email: RECIPIENT } }), sbFail, (...a) => startedFail.push(a))).status, 500);
  assert.equal(startedFail.length, 0, "no notice without a persisted event");
});

test("a failing or throwing notice never breaks a successful save", async () => {
  const cookie = await adminCookie();
  const db = fakeDb();
  const res = await api(req("POST", "/api/shipments", { cookie, body: { ...NEW_GUIDE, customer_email: RECIPIENT } }), db.sb, () => { throw new Error("gmail down"); });
  assert.equal(res.status, 201);

  // With waitUntil the work continues after the response; without it, the wait is bounded.
  const kept = [];
  const s1 = noticeScheduler({ waitUntil: p => kept.push(p), deploy: { context: "production", published: true } }, { send: async () => { throw new Error("x"); } });
  s1.notify("id", 1);
  assert.equal(kept.length, 1);
  await kept[0];
  const s2 = noticeScheduler({}, { send: () => new Promise(() => {}) });
  s2.notify("id", 1);
  const t0 = Date.now();
  await s2.flush(50);
  assert.ok(Date.now() - t0 < 1000);
  let args;
  const s3 = noticeScheduler({ deploy: { context: "deploy-preview", published: false } }, { env: () => "x", send: async a => { args = a; } });
  s3.notify("abc", 7);
  await s3.flush(1000);
  assert.deepEqual([args.deployContext, args.published, args.shipmentId, args.eventId], ["deploy-preview", false, "abc", 7]);
});

test("admin list shows notice states without addresses or server text", async () => {
  const cookie = await adminCookie();
  const sid = "11111111-1111-4111-8111-111111111111";
  const sb = async (path) => {
    if (path.startsWith("shipments?")) return [{ id: sid, guide: "FG-1", status: "Recogido" }, { id: "legacy-7", guide: "FG-OLD", status: "Entregado" }];
    if (path.startsWith("shipment_email_outbox?")) {
      assert.ok(!path.includes("recipient") && !path.includes("payload"));
      assert.ok(!path.includes("legacy-7"));
      return [
        { shipment_id: sid, event_id: 3, state: "failed", attempts: 1, last_error: "gmail_uncertain_timeout", provider_id: null },
        { shipment_id: sid, event_id: 2, state: "sent", attempts: 1, last_error: null, provider_id: "gmail:abc" },
        { shipment_id: sid, event_id: 1, state: "failed", attempts: 2, last_error: "gmail_400", provider_id: null }
      ];
    }
    return [];
  };
  const res = await api(req("GET", "/api/shipments", { cookie }), sb);
  const body = await res.json();
  assert.deepEqual(body.shipments[0].email_notice, { latest: "uncertain", total: 3, accepted: 1, open: 0, failed: 1, uncertain: 1 });
  assert.equal(body.shipments[1].email_notice, undefined);
  assert.ok(!JSON.stringify(body).includes("gmail_") && !JSON.stringify(body).includes("gmail-api"));

  assert.equal(noticeState({ state: "pending", attempts: 0 }), "pending");
  assert.equal(noticeState({ state: "pending", attempts: 2 }), "retrying");
  assert.equal(noticeState({ state: "sending" }), "sending");
  assert.equal(noticeState({ state: "sent", provider_id: "gmail:x" }), "accepted");
  assert.equal(noticeState({ state: "failed", last_error: "gmail_400" }), "failed");

  const broken = async (path) => { if (path.startsWith("shipment_email_outbox")) throw new Error("permission denied"); return sb(path); };
  const res2 = await api(req("GET", "/api/shipments", { cookie }), broken);
  assert.equal(res2.status, 200, "the list still loads when notice states are unavailable");
});

// ---------------------------------------------------------------------------
// In-memory PostgREST fake for the outbox (atomic per request, like row-level updates)
// ---------------------------------------------------------------------------

const ENV = {
  EMAIL_NOTIFICATIONS_ENABLED: "true",
  SHIPMENT_EMAIL_FROM: FAKE_SENDER,
  GMAIL_CLIENT_ID: TEST_CLIENT_ID,
  GMAIL_CLIENT_SECRET: TEST_CLIENT_SECRET,
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_SERVICE_ROLE_KEY: FAKE_SECRET
};
const envOf = (overrides = {}) => name => ({ ...ENV, ...overrides })[name];
const PROD = { deployContext: "production", published: true };
const SID = "11111111-1111-4111-8111-111111111111";
const T0 = Date.parse("2026-12-20T15:00:00Z");

let seq = 0;
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function outboxRow(overrides = {}) {
  seq++;
  return {
    id: uuid(seq), shipment_id: SID, event_id: seq, recipient: RECIPIENT,
    payload: { guide: "FG-2026-100001", customer_name: "Ana <b>", status: "En tránsito", delivery_window: "Hoy 2-6 p. m.", occurred_at: "2026-12-20T15:00:00Z" },
    state: "pending", attempts: 0, first_attempt_at: null, locked_until: null, lock_token: null,
    provider_id: null, last_error: null, sent_at: null, next_attempt_at: null,
    ...overrides
  };
}

function world({ rows = [], email = RECIPIENT, fail = () => null, clock = { t: T0 } } = {}) {
  const shipments = [{ id: SID, customer_email: email }];
  const outbox = rows.map(r => ({ ...r }));
  const calls = [];
  let tokens = 0;
  const cmp = (rowVal, v) => typeof rowVal === "number" ? [rowVal, Number(v)] : [String(rowVal), v];
  const filtersOf = params => [...params].filter(([k]) => !["select", "order", "limit"].includes(k));
  const match = (row, filters) => filters.every(([k, expr]) => {
    const val = row[k];
    const dot = expr.indexOf(".");
    const op = expr.slice(0, dot), v = decodeURIComponent(expr.slice(dot + 1));
    if (op === "is") return v === "null" ? val === null || val === undefined : false;
    if (op === "in") return v.replace(/^\(|\)$/g, "").split(",").includes(String(val));
    if (val === null || val === undefined) return false;
    const [a, b] = cmp(val, v);
    return op === "eq" ? a === b : op === "lt" ? a < b : op === "gt" ? a > b : op === "lte" ? a <= b : false;
  });
  const pick = (row, select) => select && select !== "*" ? Object.fromEntries(select.split(",").map(c => [c, row[c]])) : { ...row };
  const now = () => clock.t;

  function rpcClaim() {
    const open = r => r.state === "pending" || r.state === "sending";
    const eligible = outbox
      .filter(r => (r.state === "pending" && (!r.next_attempt_at || Date.parse(r.next_attempt_at) <= now()))
        || (r.state === "sending" && Date.parse(r.locked_until) < now()))
      .filter(r => !outbox.some(o => o.shipment_id === r.shipment_id && o.event_id < r.event_id && open(o)))
      .sort((a, b) => a.event_id - b.event_id);
    const r = eligible[0];
    if (!r) return [];
    Object.assign(r, { state: "sending", attempts: r.attempts + 1, first_attempt_at: r.first_attempt_at || new Date(now()).toISOString(),
      locked_until: new Date(now() + 180_000).toISOString(), lock_token: `33333333-3333-4333-8333-${String(++tokens).padStart(12, "0")}` });
    return [{ ...r }];
  }

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace("/rest/v1/", "");
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method, path, search: decodeURIComponent(u.search), body, headers: init.headers };
    calls.push(call);
    const f = fail(call, calls);
    if (f === "network") throw new TypeError("fetch failed");
    if (f === "timeout") { const e = new Error("t"); e.name = "TimeoutError"; throw e; }
    if (typeof f === "number") return new Response("{}", { status: f });
    const json = (data, after) => { after?.(); return new Response(JSON.stringify(data), { status: 200 }); };
    if (path === "rpc/claim_shipment_email") { assert.equal(init.body, "{}"); return json(rpcClaim()); }
    const params = u.searchParams;
    const filters = filtersOf(params);
    if (path === "shipments" && method === "GET") return json(shipments.filter(r => match(r, filters)).map(r => pick(r, params.get("select"))));
    if (path === "shipment_email_outbox") {
      let hits = outbox.filter(r => match(r, filters));
      if (method === "GET") {
        if (params.get("order") === "event_id.asc") hits.sort((a, b) => a.event_id - b.event_id);
        if (params.get("limit")) hits = hits.slice(0, Number(params.get("limit")));
        return json(hits.map(r => pick(r, params.get("select"))));
      }
      if (method === "PATCH") {
        hits.forEach(r => Object.assign(r, body));
        const out = hits.map(r => pick(r, params.get("select")));
        return f === "lost_response" ? new Response("{}", { status: 504 }) : json(out);
      }
    }
    throw new Error("unexpected request " + method + " " + path);
  };
  return { fetchImpl, outbox, shipments, calls, clock, now };
}

// Stand-in for the opened Gmail API transport: records each message and returns `behave`.
function fakeGmail(behave = () => ({ outcome: "sent", providerId: "gmail-api:q1" })) {
  const sent = [];
  const fn = async msg => { sent.push(msg); return behave(sent.length, msg); };
  fn.sent = sent;
  fn.opened = 0;
  fn.open = async () => { fn.opened++; return { ready: true, send: fn }; };
  return fn;
}

const quietLog = () => { const lines = []; const f = (...a) => lines.push(a.join(" ")); return { lines, log: { log: f, warn: f, error: f } }; };
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(r => setImmediate(r));

function notice(w, gmail, extra = {}) {
  return sendShipmentNotice({ env: envOf(), ...PROD, shipmentId: SID, fetchImpl: w.fetchImpl, openTransport: gmail.open, now: w.now, log: quietLog().log, ...extra });
}
function cron(w, gmail, extra = {}) {
  return processQueue({ env: envOf(), ...PROD, fetchImpl: w.fetchImpl, openTransport: gmail.open, now: w.now, log: quietLog().log, ...extra });
}

// ---------------------------------------------------------------------------
// Production guard and configuration
// ---------------------------------------------------------------------------

test("only the published production deploy with complete Gmail settings ever touches the queue or Gmail", async () => {
  const cases = [
    [envOf(), "deploy-preview", true], [envOf(), "branch-deploy", true], [envOf(), "dev", true], [envOf(), undefined, undefined],
    [envOf(), "production", false],
    [envOf({ EMAIL_NOTIFICATIONS_ENABLED: undefined }), "production", true],
    [envOf({ EMAIL_NOTIFICATIONS_ENABLED: "false" }), "production", true],
    [envOf({ EMAIL_NOTIFICATIONS_ENABLED: "1" }), "production", true],
    [envOf({ SHIPMENT_EMAIL_FROM: undefined }), "production", true],
    [envOf({ SHIPMENT_EMAIL_FROM: `FOX GAMER <${FAKE_SENDER}>` }), "production", true],
    [envOf({ SHIPMENT_EMAIL_FROM: `${FAKE_SENDER}\r\nBcc: x@y.co` }), "production", true],
    [envOf({ GMAIL_CLIENT_ID: undefined }), "production", true],
    [envOf({ GMAIL_CLIENT_ID: "not-a-google-client" }), "production", true],
    [envOf({ GMAIL_CLIENT_SECRET: undefined }), "production", true],
    [envOf({ GMAIL_CLIENT_SECRET: "short" }), "production", true],
    [envOf({ GMAIL_APP_PASSWORD: "abcdabcdabcdabcd", GMAIL_CLIENT_ID: undefined, GMAIL_CLIENT_SECRET: undefined }), "production", true],
    [envOf({ SUPABASE_SERVICE_ROLE_KEY: undefined }), "production", true]
  ];
  for (const [env, deployContext, published] of cases) {
    const w = world({ rows: [outboxRow()] });
    const gmail = fakeGmail();
    const a = await processQueue({ env, deployContext, published, fetchImpl: w.fetchImpl, openTransport: gmail.open, log: quietLog().log });
    const b = await sendShipmentNotice({ env, deployContext, published, shipmentId: SID, eventId: 1, fetchImpl: w.fetchImpl, openTransport: gmail.open, log: quietLog().log });
    assert.equal(a.ready, false);
    assert.equal(b.ready, false);
    assert.equal(w.calls.length, 0, `${deployContext} ${published}`);
    assert.equal(gmail.opened, 0, "the Gmail connection is not even loaded");
    assert.equal(gmail.sent.length, 0);
  }
  const ok = emailSettings(envOf(), "production", true);
  assert.equal(ok.ready, true);
  assert.equal(ok.from, FAKE_SENDER);
  assert.equal(ok.clientId, TEST_CLIENT_ID);
});

test("without a usable Gmail connection nothing is claimed, so no attempt is consumed", async () => {
  for (const reason of ["gmail_none", "gmail_account_mismatch", "gmail_needs_reconnect", "gmail_unreadable", "gmail_token_timeout"]) {
    const row = outboxRow();
    const w = world({ rows: [row] });
    const closed = async () => ({ ready: false, reason });
    const a = await processQueue({ env: envOf(), ...PROD, fetchImpl: w.fetchImpl, openTransport: closed, now: w.now, log: quietLog().log });
    const b = await sendShipmentNotice({ env: envOf(), ...PROD, shipmentId: SID, eventId: row.event_id, fetchImpl: w.fetchImpl, openTransport: closed, now: w.now, log: quietLog().log });
    assert.equal(a.reason, reason);
    assert.equal(b.reason, reason);
    assert.ok(!w.calls.some(c => c.method === "PATCH" || c.path.startsWith("rpc/")), reason);
    assert.deepEqual([w.outbox[0].state, w.outbox[0].attempts], ["pending", 0]);
  }
});

test("scheduled fallback: has a schedule, no public path, and does nothing in previews", async () => {
  assert.ok(scheduledConfig.schedule);
  assert.equal(scheduledConfig.path, undefined);
  const origFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return new Response("[]"); };
  try {
    await scheduled(new Request("https://x.test/"), { deploy: { context: "deploy-preview", published: false } });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(fetched, 0);
});

test("no public sending route exists", () => {
  for (const file of ["../netlify/functions/shipment-emails.mjs", "../netlify/functions/shipments.mjs", "../netlify/functions/admin-session.mjs"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(!/path:\s*["'][^"']*(email|correo|notice|send)/i.test(source), file);
  }
  const api = readFileSync(new URL("../netlify/functions/shipments.mjs", import.meta.url), "utf8");
  assert.ok(!/searchParams\.get\(["'](send|notify|email)/.test(api));
});

// ---------------------------------------------------------------------------
// Immediate path
// ---------------------------------------------------------------------------

test("immediate: claims the specific row atomically, marks it before sending, sends via the Gmail API and records accepted", async () => {
  const row = outboxRow();
  const w = world({ rows: [row] });
  const order = [];
  const gmail = fakeGmail(() => { order.push("send"); return { outcome: "sent", providerId: "gmail-api:q1" }; });
  const { lines, log } = quietLog();
  const origFetch = w.fetchImpl;
  w.fetchImpl = async (u, i) => { if ((i?.method || "GET") === "PATCH") order.push(JSON.parse(i.body).state || (JSON.parse(i.body).provider_id === ATTEMPT_MARK ? "mark" : "?")); return origFetch(u, i); };
  const summary = await notice(w, gmail, { eventId: row.event_id, log });
  assert.equal(summary.sent, 1);
  assert.deepEqual(order, ["sending", "mark", "send", "sent"]);

  const claim = w.calls.find(c => c.method === "PATCH");
  assert.ok(claim.search.includes(`id=eq.${row.id}`) && claim.search.includes("state=eq.pending") && claim.search.includes("attempts=eq.0") && claim.search.includes("lock_token=is.null"));
  assert.equal(claim.headers.apikey, FAKE_SECRET);
  assert.ok(!("authorization" in claim.headers));

  const msg = gmail.sent[0];
  assert.deepEqual(Object.keys(msg).sort(), ["html", "messageId", "subject", "text", "to"], "only the rendered message; the sender is fixed by the server");
  assert.equal(msg.to, RECIPIENT);
  assert.equal(msg.messageId, `<fg-notice-${row.id}@entregasfoxgamer.co>`);
  assert.ok(msg.html.includes("Ana &lt;b&gt;") && !msg.html.includes("<b>"));
  assert.ok(msg.text.includes("https://entregasfoxgamer.co"));

  const stored = w.outbox[0];
  assert.equal(stored.state, "sent");
  assert.equal(stored.provider_id, "gmail-api:q1");
  assert.equal(stored.last_error, null);
  assert.equal(stored.lock_token, null);
  assert.equal(stored.attempts, 1);
  assert.ok(lines.every(l => !l.includes(RECIPIENT) && !l.includes(FAKE_SENDER) && !l.includes(TEST_CLIENT_SECRET) && !l.includes(FAKE_SECRET)));
});

test("immediate: nothing is sent for guides without email, events not queued, recipient mismatch or taken rows", async () => {
  const cases = [
    [world({ rows: [outboxRow()], email: null }), "no_customer_email"],
    [world({ rows: [] }), "not_enqueued"],
    [world({ rows: [outboxRow({ recipient: "otro@example.com" })] }), "recipient_mismatch"],
    [world({ rows: [outboxRow({ state: "sending", attempts: 1, lock_token: "33333333-3333-4333-8333-000000000009" })] }), "already_taken"],
    [world({ rows: [outboxRow({ state: "pending", attempts: 2, last_error: "gmail_rate_limited" })] }), "already_taken"],
    [world({ rows: [outboxRow({ state: "sent" })] }), "already_taken"]
  ];
  for (const [w, reason] of cases) {
    const gmail = fakeGmail();
    const eventId = w.outbox[0]?.event_id || 999;
    const summary = await notice(w, gmail, { eventId });
    assert.equal(summary.reason, reason);
    assert.equal(gmail.sent.length, 0, reason);
    assert.ok(!w.calls.some(c => c.method === "PATCH"), reason);
  }
  const bad = world({ rows: [outboxRow()] });
  assert.equal((await notice(bad, fakeGmail(), { shipmentId: "1; drop", eventId: 1 })).reason, "invalid_reference");
  assert.equal(bad.calls.length, 0);
});

test("immediate: an earlier open notice of the same guide blocks it; the scheduled run keeps the order", async () => {
  const first = outboxRow({ state: "pending", attempts: 1, next_attempt_at: new Date(T0 + 60_000).toISOString(), last_error: "gmail_rate_limited" });
  const second = outboxRow();
  const w = world({ rows: [first, second] });
  const gmail = fakeGmail();
  assert.equal((await notice(w, gmail, { eventId: second.event_id })).reason, "earlier_notice_open");
  assert.equal(gmail.sent.length, 0);

  w.clock.t += 120_000;
  await cron(w, gmail);
  assert.deepEqual(gmail.sent.map(m => m.messageId), [first, second].map(r => `<fg-notice-${r.id}@entregasfoxgamer.co>`));
});

test("race: immediate path and scheduled run on the same row send it exactly once", async () => {
  for (const cronFirst of [false, true]) {
    const row = outboxRow();
    const w = world({ rows: [row] });
    const gate = defer();
    const gmail = fakeGmail(async () => { await gate.promise; return { outcome: "sent", providerId: "gmail-api:q" }; });
    const runs = cronFirst ? [cron(w, gmail), notice(w, gmail, { eventId: row.event_id })] : [notice(w, gmail, { eventId: row.event_id }), cron(w, gmail)];
    for (let i = 0; i < 20; i++) await tick();
    gate.resolve();
    await Promise.all(runs);
    assert.equal(gmail.sent.length, 1, `cronFirst=${cronFirst}`);
    assert.equal(w.outbox[0].state, "sent");
  }
});

test("race: two immediate paths for the same event send once; a later change blocked by an earlier one is sent right after it", async () => {
  const a = outboxRow();
  const w = world({ rows: [a] });
  const gate = defer();
  const gmail = fakeGmail(async () => { await gate.promise; return { outcome: "sent", providerId: "gmail-api:q" }; });
  const p1 = notice(w, gmail, { eventId: a.event_id });
  const p2 = notice(w, gmail, { eventId: a.event_id });
  for (let i = 0; i < 20; i++) await tick();
  // Status changes while the creation notice is still being sent.
  const b = outboxRow();
  w.outbox.push({ ...b });
  const p3 = notice(w, gmail, { eventId: b.event_id });
  for (let i = 0; i < 20; i++) await tick();
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r3.reason, "earlier_notice_open");
  assert.equal(gmail.sent.length, 2);
  assert.deepEqual(gmail.sent.map(m => m.messageId), [a, b].map(r => `<fg-notice-${r.id}@entregasfoxgamer.co>`));
  assert.equal(r1.sent + r2.sent, 2);
  assert.ok(w.outbox.every(r => r.state === "sent"));
});

test("uncertain Gmail outcome is closed as uncertain and never resent by the scheduled run", async () => {
  const row = outboxRow();
  const w = world({ rows: [row] });
  const gmail = fakeGmail(() => ({ outcome: "uncertain", error: "gmail_uncertain_timeout" }));
  const s = await notice(w, gmail, { eventId: row.event_id });
  assert.equal(s.uncertain, 1);
  assert.equal(w.outbox[0].state, "failed");
  assert.match(w.outbox[0].last_error, /^gmail_uncertain/);
  assert.equal(noticeState(w.outbox[0]), "uncertain");
  w.clock.t += 3_600_000;
  await cron(w, gmail);
  assert.equal(gmail.sent.length, 1);
});

test("result persistence failure: the durable mark prevents a resend after the lock expires", async () => {
  const row = outboxRow();
  let patches = 0;
  const w = world({ rows: [row], fail: c => (c.method === "PATCH" && ++patches > 2 ? 503 : null) });
  const gmail = fakeGmail();
  const s = await notice(w, gmail, { eventId: row.event_id });
  assert.equal(gmail.sent.length, 1);
  assert.equal(s.sent, 1);
  assert.equal(w.outbox[0].state, "sending");
  assert.equal(w.outbox[0].provider_id, ATTEMPT_MARK);

  // The scheduled run reclaims the expired row through the RPC, sees the mark and does not send.
  const healthy = world({ rows: [w.outbox[0]], clock: { t: T0 + 4 * 60_000 } });
  const summary = await cron(healthy, gmail);
  assert.equal(summary.uncertain, 1);
  assert.equal(gmail.sent.length, 1, "never sent twice");
  assert.equal(healthy.outbox[0].state, "failed");
  assert.equal(noticeState(healthy.outbox[0]), "uncertain");

  // Also when the database clears provider_id on reclaim but not last_error.
  const cleared = world({ rows: [{ ...w.outbox[0], provider_id: null }], clock: { t: T0 + 4 * 60_000 } });
  await cron(cleared, gmail);
  assert.equal(gmail.sent.length, 1);
});

test("if the pre-send mark cannot be written, nothing is sent and the row is handed back for a safe retry", async () => {
  for (const mode of [503, "network", "lost_response"]) {
    const row = outboxRow();
    let patches = 0;
    const w = world({ rows: [row], fail: c => (c.method === "PATCH" && ++patches === 2 ? mode : null) });
    const gmail = fakeGmail();
    const s = await notice(w, gmail, { eventId: row.event_id });
    assert.equal(gmail.sent.length, 0, String(mode));
    assert.equal(s.handled, 1);
    assert.equal(w.outbox[0].state, "pending");
    assert.equal(w.outbox[0].provider_id, null, "mark cleared: nothing was sent");
    assert.equal(w.outbox[0].last_error, "mark_failed");
    // A later scheduled run sends it.
    w.clock.t += 10 * 60_000;
    await cron(w, gmail);
    assert.equal(gmail.sent.length, 1);
    assert.equal(w.outbox[0].state, "sent");
  }
});

test("Supabase errors or timeouts in the immediate path are contained and leave the row for the fallback", async () => {
  for (const mode of ["timeout", "network", 500]) {
    const row = outboxRow();
    const w = world({ rows: [row], fail: c => (c.path === "shipment_email_outbox" && c.method === "GET" ? mode : null) });
    const { lines, log } = quietLog();
    const s = await notice(w, fakeGmail(), { eventId: row.event_id, log });
    assert.equal(s.reason, "error");
    assert.equal(w.outbox[0].state, "pending");
    assert.ok(lines.every(l => !l.includes(RECIPIENT)));
  }
});

// ---------------------------------------------------------------------------
// Scheduled fallback
// ---------------------------------------------------------------------------

test("fallback: transient refusals retry with backoff, permanent ones fail, auth problems stop the run", async () => {
  const transient = world({ rows: [outboxRow()] });
  await cron(transient, fakeGmail(() => ({ outcome: "retry", error: "gmail_rate_limited" })));
  assert.equal(transient.outbox[0].state, "pending");
  assert.equal(transient.outbox[0].provider_id, null);
  assert.equal(transient.outbox[0].next_attempt_at, new Date(T0 + backoffMs(1)).toISOString());
  assert.equal(noticeState(transient.outbox[0]), "retrying");
  transient.clock.t += backoffMs(1);
  const gmail = fakeGmail();
  await cron(transient, gmail);
  assert.equal(transient.outbox[0].state, "sent");
  assert.equal(transient.outbox[0].attempts, 2);

  const permanent = world({ rows: [outboxRow()] });
  await cron(permanent, fakeGmail(() => ({ outcome: "failed", error: "gmail_400" })));
  assert.equal(permanent.outbox[0].state, "failed");
  assert.equal(noticeState(permanent.outbox[0]), "failed");

  const capped = world({ rows: [outboxRow({ attempts: MAX_ATTEMPTS - 1 })] });
  await cron(capped, fakeGmail(() => ({ outcome: "retry", error: "gmail_rate_limited" })));
  assert.match(capped.outbox[0].last_error, /max_attempts/);

  const windowed = world({ rows: [outboxRow({ attempts: 3, first_attempt_at: "2026-12-19T16:00:00Z" })] });
  await cron(windowed, fakeGmail(() => ({ outcome: "retry", error: "gmail_rate_limited" })));
  assert.match(windowed.outbox[0].last_error, /retry_window_expired/);

  const auth = world({ rows: [outboxRow(), outboxRow({ shipment_id: "22222222-2222-4222-8222-222222222222" })] });
  const authGmail = fakeGmail(() => ({ outcome: "retry", error: "gmail_401", stop: true }));
  const summary = await cron(auth, authGmail);
  assert.equal(authGmail.sent.length, 1);
  assert.equal(summary.reason, "provider_unavailable");

  for (const bad of [outboxRow({ recipient: "no-es-correo" }), outboxRow({ payload: { guide: "", status: "" } })]) {
    const w = world({ rows: [bad] });
    const s2 = fakeGmail();
    await cron(w, s2);
    assert.equal(s2.sent.length, 0);
    assert.equal(w.outbox[0].state, "failed");
  }
});

test("fallback: malformed claims stop without sending, and each run is bounded", async () => {
  for (const bad of [{ state: "pending" }, { id: "1; drop" }, { lock_token: null }]) {
    const fetchImpl = async () => new Response(JSON.stringify([{ ...outboxRow({ state: "sending", attempts: 1, lock_token: uuid(99) }), ...bad }]));
    const gmail = fakeGmail();
    const s = await processQueue({ env: envOf(), ...PROD, fetchImpl, openTransport: gmail.open, log: quietLog().log });
    assert.equal(s.reason, "invalid_claim");
    assert.equal(gmail.sent.length, 0);
  }
  const many = world({ rows: Array.from({ length: 30 }, (_, i) => outboxRow({ shipment_id: `22222222-2222-4222-8222-${String(i).padStart(12, "0")}` })) });
  const s = await cron(many, fakeGmail());
  assert.ok(s.claimed <= 5);
});

// ---------------------------------------------------------------------------
// Gmail REST API transport (fake fetch and blob store, no network)
// ---------------------------------------------------------------------------

const MSG = { to: RECIPIENT, subject: "Tu guía FG-1", text: "hola", html: "<p>hola</p>", messageId: "<fg-notice-x@entregasfoxgamer.co>" };
const SETTINGS = { from: FAKE_SENDER, clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET };
const REFRESH = "test-only-refresh-token-placeholder";
const ACCESS = "test-only-access-token-placeholder";
const netErr = code => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect to ${RECIPIENT}`), { code }) });

function googleFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const route = String(url).startsWith("https://oauth2.googleapis.com/token") ? "token" : String(url).includes("/messages/send") ? "send" : "other";
    const r = routes[route];
    if (!r) throw new Error("unexpected " + url);
    return r(init, calls);
  };
  fn.calls = calls;
  return fn;
}
const reply = (status, body) => () => new Response(JSON.stringify(body), { status });

async function connectedStore(overrides = {}) {
  const store = fakeBlobs();
  const c = buildConnection({ clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET, email: FAKE_SENDER, refreshToken: REFRESH, scope: "openid email https://www.googleapis.com/auth/gmail.send", ...overrides });
  await store.setJSON(CONNECTION_KEY, c, { onlyIfNew: true });
  return store;
}

test("Gmail API: sends as the configured account via users/{encoded sender}/messages/send with safe MIME", async () => {
  const f = googleFetch({ send: reply(200, { id: "18c0ffee12345678", threadId: "t", labelIds: ["SENT"] }) });
  const r = await sendViaGmailApi({ accessToken: ACCESS, from: FAKE_SENDER, ...MSG, subject: "Tu guía FG-1\r\nBcc: espia@example.com", fetchImpl: f });
  assert.deepEqual(r, { outcome: "sent", providerId: "gmail-api:18c0ffee12345678" });
  const { url, init } = f.calls[0];
  assert.equal(url, `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(FAKE_SENDER)}/messages/send`);
  assert.equal(init.headers.authorization, `Bearer ${ACCESS}`);
  assert.equal(init.redirect, "error");
  assert.ok(init.signal, "bounded by a timeout");
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ["raw"]);
  const mime = Buffer.from(body.raw, "base64url").toString("utf8");
  assert.match(mime, /^From: FOX GAMER Entregas <tienda\.prueba@example\.com>$/m);
  assert.match(mime, /^To: cliente\.prueba@example\.com$/m);
  assert.match(mime, /^Message-ID: <fg-notice-x@entregasfoxgamer\.co>$/m);
  assert.match(mime, /^Auto-Submitted: auto-generated$/m);
  assert.ok(!/^Bcc:/mi.test(mime), "header injection through the subject is neutralised");
  assert.match(mime, /^Subject: =\?UTF-8\?/m, "non-ASCII subject is MIME-encoded by the library");
});

test("Gmail API: only explicit refusals are retried; anything ambiguous is uncertain and never resent", async () => {
  const cases = [
    [reply(200, {}), "uncertain", "gmail_uncertain_no_id"],
    [reply(200, { id: "../../x" }), "uncertain", "gmail_uncertain_no_id"],
    [reply(429, { error: { code: 429 } }), "retry", "gmail_rate_limited"],
    [reply(403, { error: { errors: [{ reason: "userRateLimitExceeded" }] } }), "retry", "gmail_rate_limited"],
    [reply(401, { error: { code: 401 } }), "retry", "gmail_401"],
    [reply(403, { error: { message: `Delegation denied for ${FAKE_SENDER}`, errors: [{ reason: "forbidden" }] } }), "retry", "gmail_forbidden"],
    [reply(400, { error: { message: "Delegation denied" } }), "retry", "gmail_forbidden"],
    [reply(400, { error: { message: `Invalid To header ${RECIPIENT}` } }), "failed", "gmail_400"],
    [reply(500, { error: { code: 500 } }), "uncertain", "gmail_uncertain_500"],
    [reply(502, {}), "uncertain", "gmail_uncertain_502"],
    [reply(503, {}), "uncertain", "gmail_uncertain_503"],
    [() => new Response("not json", { status: 200 }), "uncertain", "gmail_uncertain_no_id"],
    [() => { throw netErr("ECONNREFUSED"); }, "retry", "gmail_connect_econnrefused"],
    [() => { throw netErr("ENOTFOUND"); }, "retry", "gmail_connect_enotfound"],
    [() => { throw netErr("ECONNRESET"); }, "uncertain", "gmail_uncertain_network"],
    [() => { throw new TypeError("fetch failed"); }, "uncertain", "gmail_uncertain_network"],
    [() => { const e = new Error("t"); e.name = "TimeoutError"; throw e; }, "uncertain", "gmail_uncertain_timeout"]
  ];
  for (const [route, outcome, error] of cases) {
    const r = await sendViaGmailApi({ accessToken: ACCESS, from: FAKE_SENDER, ...MSG, fetchImpl: googleFetch({ send: route }) });
    assert.equal(r.outcome, outcome, error);
    assert.equal(r.error, error);
    assert.ok(!JSON.stringify(r).includes(RECIPIENT) && !JSON.stringify(r).includes(FAKE_SENDER));
  }
  assert.equal(classifyGmailResponse(403, { error: { errors: [{ reason: "insufficientPermissions" }] } }).reconnect, true);
  // A hung request is cut off by the timeout and treated as uncertain.
  const hang = async (_u, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const t0 = Date.now();
  const r = await sendViaGmailApi({ accessToken: ACCESS, from: FAKE_SENDER, ...MSG, fetchImpl: hang, timeoutMs: 30 });
  assert.equal(r.outcome, "uncertain");
  assert.ok(Date.now() - t0 < 2000);
});

test("Gmail API: access token refresh sends no secret anywhere but the token endpoint and classifies failures", async () => {
  const f = googleFetch({ token: reply(200, { access_token: ACCESS, expires_in: 3599, scope: "https://www.googleapis.com/auth/gmail.send", token_type: "Bearer" }) });
  const ok = await refreshAccessToken({ clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET, refreshToken: REFRESH, fetchImpl: f });
  assert.deepEqual(ok, { ok: true, accessToken: ACCESS });
  const form = new URLSearchParams(f.calls[0].init.body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), REFRESH);
  assert.equal(f.calls[0].init.redirect, "error");
  const cases = [
    [reply(400, { error: "invalid_grant" }), { ok: false, error: "token_invalid_grant", reconnect: true }],
    [reply(401, { error: "invalid_client" }), { ok: false, error: "token_invalid_client", reconnect: false, stop: true }],
    [reply(500, {}), { ok: false, error: "token_500" }],
    [reply(200, { access_token: "" }), { ok: false, error: "token_malformed" }],
    [reply(200, { access_token: ACCESS, scope: "https://www.googleapis.com/auth/gmail.readonly" }), { ok: false, error: "token_scope_missing", reconnect: true }],
    [() => { throw new TypeError("fetch failed"); }, { ok: false, error: "token_unreachable" }]
  ];
  for (const [route, expected] of cases) {
    assert.deepEqual(await refreshAccessToken({ clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET, refreshToken: REFRESH, fetchImpl: googleFetch({ token: route }) }), expected);
  }
});

test("Gmail transport: opens only a stored connection of SHIPMENT_EMAIL_FROM, fails closed otherwise", async () => {
  const tokenOk = reply(200, { access_token: ACCESS, scope: "https://www.googleapis.com/auth/gmail.send" });

  const none = googleFetch({ token: tokenOk });
  assert.deepEqual(await openGmailTransport({ settings: SETTINGS, store: fakeBlobs(), fetchImpl: none }), { ready: false, reason: "gmail_none" });
  assert.equal(none.calls.length, 0);

  // SHIPMENT_EMAIL_FROM changed to another account after connecting: nothing is sent.
  const other = googleFetch({ token: tokenOk });
  const r1 = await openGmailTransport({ settings: { ...SETTINGS, from: "otra.cuenta@example.com" }, store: await connectedStore(), fetchImpl: other });
  assert.deepEqual(r1, { ready: false, reason: "gmail_account_mismatch" });
  assert.equal(other.calls.length, 0);

  // Another client secret (rotated) or a tampered ciphertext cannot be opened.
  const rotated = await openGmailTransport({ settings: { ...SETTINGS, clientSecret: "TEST-ONLY-another-secret-000000" }, store: await connectedStore(), fetchImpl: other });
  assert.equal(rotated.ready, false);
  const tampered = await connectedStore();
  const entry = JSON.parse(tampered.data.get(CONNECTION_KEY).v);
  entry.refresh_token.ct = Buffer.from("x" + Buffer.from(entry.refresh_token.ct, "base64url").toString("latin1"), "latin1").toString("base64url");
  tampered.data.get(CONNECTION_KEY).v = JSON.stringify(entry);
  assert.deepEqual(await openGmailTransport({ settings: SETTINGS, store: tampered, fetchImpl: other }), { ready: false, reason: "gmail_unreadable" });
  const swapped = await connectedStore({ clientId: "test-only-9999.apps.googleusercontent.com" });
  assert.deepEqual(await openGmailTransport({ settings: SETTINGS, store: swapped, fetchImpl: other }), { ready: false, reason: "gmail_unreadable" }, "ciphertext bound to the OAuth client");
  assert.equal(other.calls.length, 0);

  // Stored at rest: no refresh token or address in clear.
  const store = await connectedStore();
  assert.ok(!store.raw().includes(REFRESH) && !store.raw().includes(FAKE_SENDER));

  const f = googleFetch({ token: tokenOk, send: reply(200, { id: "abc123def456" }) });
  const t = await openGmailTransport({ settings: SETTINGS, store, fetchImpl: f });
  assert.equal(t.ready, true);
  assert.deepEqual(await t.send(MSG), { outcome: "sent", providerId: "gmail-api:abc123def456" });
  assert.equal(new URLSearchParams(f.calls[0].init.body).get("refresh_token"), REFRESH);
  assert.ok(f.calls[1].url.includes(`/users/${encodeURIComponent(FAKE_SENDER)}/`));

  // Revoked grant: the connection is flagged (conditional write) and nothing else is claimed.
  const revoked = await connectedStore();
  const r2 = await openGmailTransport({ settings: SETTINGS, store: revoked, fetchImpl: googleFetch({ token: reply(400, { error: "invalid_grant" }) }) });
  assert.deepEqual(r2, { ready: false, reason: "gmail_needs_reconnect" });
  assert.equal(JSON.parse(revoked.data.get(CONNECTION_KEY).v).status, "needs_reconnect");
  assert.ok(revoked.writes.at(-1).opts.onlyIfMatch);
  assert.deepEqual(await openGmailTransport({ settings: SETTINGS, store: revoked, fetchImpl: none }), { ready: false, reason: "gmail_needs_reconnect" });

  // Gmail refuses the account while sending: flagged once, the run stops.
  const forbidden = await connectedStore();
  const t2 = await openGmailTransport({ settings: SETTINGS, store: forbidden, fetchImpl: googleFetch({ token: tokenOk, send: reply(403, { error: { message: "Delegation denied" } }) }) });
  const res = await t2.send(MSG);
  assert.deepEqual([res.outcome, res.stop], ["retry", true]);
  assert.equal(JSON.parse(forbidden.data.get(CONNECTION_KEY).v).status, "needs_reconnect");

  // Token endpoint down: not ready, connection untouched.
  const down = await connectedStore();
  assert.deepEqual(await openGmailTransport({ settings: SETTINGS, store: down, fetchImpl: googleFetch({ token: () => { throw new TypeError("x"); } }) }), { ready: false, reason: "gmail_token_unreachable" });
  assert.equal(JSON.parse(down.data.get(CONNECTION_KEY).v).status, "active");

  // Blob store unavailable.
  assert.deepEqual(await openGmailTransport({ settings: SETTINGS, store: fakeBlobs({ failReads: true }), fetchImpl: none }), { ready: false, reason: "gmail_unavailable" });
});

test("end to end with mocks: queued notice → Gmail API accepted, stored and shown as accepted", async () => {
  const row = outboxRow();
  const w = world({ rows: [row] });
  const store = await connectedStore();
  const google = googleFetch({
    token: reply(200, { access_token: ACCESS, scope: "https://www.googleapis.com/auth/gmail.send" }),
    send: reply(200, { id: "e2e0000000001" })
  });
  const fetchImpl = (url, init) => String(url).startsWith("https://db.example.test") ? w.fetchImpl(url, init) : google(url, init);
  const { lines, log } = quietLog();
  const s = await sendShipmentNotice({ env: envOf(), ...PROD, shipmentId: SID, eventId: row.event_id, fetchImpl, store, now: w.now, log });
  assert.equal(s.sent, 1);
  assert.equal(w.outbox[0].state, "sent");
  assert.equal(w.outbox[0].provider_id, "gmail-api:e2e0000000001");
  assert.equal(noticeState(w.outbox[0]), "accepted");
  const mime = Buffer.from(JSON.parse(google.calls[1].init.body).raw, "base64url").toString("utf8");
  assert.match(mime, /To: cliente\.prueba@example\.com/);
  assert.ok(lines.every(l => !l.includes(RECIPIENT) && !l.includes(ACCESS) && !l.includes(REFRESH)));
  // Previews never open the connection or call Google.
  const g2 = googleFetch({});
  await processQueue({ env: envOf(), deployContext: "deploy-preview", published: true, fetchImpl: g2, store, log: quietLog().log });
  assert.equal(g2.calls.length, 0);
});

test("MIME: built by Nodemailer without file or URL access", async () => {
  const raw = (await buildMessage({ from: FAKE_SENDER, to: RECIPIENT, subject: "Hola", text: "t", html: '<img src="file:///etc/passwd">', messageId: "<a@b.co>" })).toString();
  assert.ok(!raw.includes("root:"));
  assert.match(raw, /multipart\/alternative/);
});

test("email validation and rendering helpers", () => {
  assert.equal(normalizeCustomerEmail("  a.b+c@sub.example.co "), "a.b+c@sub.example.co");
  assert.equal(normalizeCustomerEmail(""), null);
  assert.throws(() => normalizeCustomerEmail("x@"));
  assert.ok(!isValidEmail("a@b.c"));
  const { html, text } = renderEmail({ guide: "FG-1", customer_name: "A", status: "Novedad", note: "NOTA-PRIVADA", address: "DIR-PRIVADA", occurred_at: null });
  for (const secret of ["NOTA-PRIVADA", "DIR-PRIVADA"]) { assert.ok(!html.includes(secret)); assert.ok(!text.includes(secret)); }
  assert.match(renderEmail({ guide: "FG-1", customer_name: "A", status: "Guía creada" }).subject, /fue creada/);
  assert.ok(!/[\r\n]/.test(renderEmail({ guide: "FG-1\r\nBcc: x", status: "Recogido" }).subject));
  const p = outboxRow().payload;
  assert.deepEqual(renderEmail(p), renderEmail(p));
});

// ---------------------------------------------------------------------------
// Public privacy
// ---------------------------------------------------------------------------

test("public tracking and printable document never reference the customer email", () => {
  for (const file of ["../app.js", "../index.html", "../guide.js", "../guide.html"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(!/customer_email|correo del cliente/i.test(source), file);
  }
  const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
  assert.match(toml, /from = "\/netlify\/\*"[\s\S]*?status = 404/);
  assert.match(toml, /from = "\/tests\/\*"[\s\S]*?status = 404/);
});

test("scheduled run with an empty queue does not contact Google", async () => {
  const w = world({ rows: [outboxRow({ state: "sent" })] });
  const gmail = fakeGmail();
  const s = await cron(w, gmail);
  assert.equal(gmail.opened, 0);
  assert.equal(s.claimed, 0);
  assert.ok(!w.calls.some(c => c.path.startsWith("rpc/")));
});
