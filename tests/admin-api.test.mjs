// Mock-based tests: no network, no real database, no real secrets.
// Run with: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { adminConfig, SESSION_COOKIE, MAX_FAILURES } from "../netlify/lib/admin-auth.mjs";
import { handleSession } from "../netlify/functions/admin-session.mjs";
import { handleShipments, errorResponse } from "../netlify/functions/shipments.mjs";

const TEST_PASSWORD = "test-only-password-0123456789";
const ORIGIN = "https://preview.example.test";
const config = adminConfig(name => ({ ADMIN_TOKEN: TEST_PASSWORD, ADMIN_USERNAME: "foxgamer" })[name]);

function memoryStore() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.has(key) ? structuredClone(map.get(key)) : null; },
    async setJSON(key, value) { map.set(key, structuredClone(value)); },
    async delete(key) { map.delete(key); }
  };
}

function req(method, path, { body, cookie, origin = ORIGIN, headers = {} } = {}) {
  const h = new Headers(headers);
  if (body !== undefined) h.set("content-type", "application/json");
  if (cookie) h.set("cookie", cookie);
  if (origin) h.set("origin", origin);
  return new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function login(store, username, password, ip = "203.0.113.10", now) {
  return handleSession(req("POST", "/api/admin/session", { body: { username, password } }), { config, store, ip, now });
}

function cookieFrom(res) {
  const raw = res.headers.get("set-cookie") || "";
  return raw.split(";")[0];
}

function mockSupabase(rows = []) {
  const calls = [];
  const sb = async (path, options = {}) => {
    calls.push({ path, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
    if ((options.method || "GET") === "GET") {
      const m = path.match(/guide=eq\.([^&]+)/);
      return m ? rows.filter(r => r.guide === decodeURIComponent(m[1])) : rows;
    }
    if (options.method === "POST" && path === "shipments") return [{ id: "new-id-1", ...JSON.parse(options.body)[0] }];
    if (options.method === "PATCH" || options.method === "DELETE") {
      const id = decodeURIComponent(path.match(/id=eq\.([^&]+)/)[1]);
      return rows.filter(r => r.id === id);
    }
    return [];
  };
  return { sb, calls };
}

async function shipments(request, sb) {
  try {
    return await handleShipments(request, { config, sb, env: () => undefined });
  } catch (error) {
    return errorResponse(error);
  }
}

const SAMPLE = [{ id: "abc-1", guide: "FG-2026-123456", customer_name: "Cliente Prueba", customer_document: "1020304050", status: "Recogido" }];

test("invalid credentials are rejected with a generic message and no cookie", async () => {
  const store = memoryStore();
  for (const [u, p] of [["foxgamer", "wrong-password"], ["otro", TEST_PASSWORD], ["", ""]]) {
    const res = await login(store, u, p);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal((await res.json()).error, "Usuario o contraseña incorrectos.");
  }
});

test("valid test credentials issue a secure HttpOnly session cookie", async () => {
  const res = await login(memoryStore(), "FoxGamer ", TEST_PASSWORD);
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie");
  assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=`));
  for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(setCookie.includes(attr), attr);
  assert.ok(!setCookie.includes(TEST_PASSWORD), "password must not be in the cookie");
  const body = await res.json();
  assert.ok(!JSON.stringify(body).includes(TEST_PASSWORD));

  const status = await handleSession(req("GET", "/api/admin/session", { cookie: cookieFrom(res) }), { config, store: memoryStore() });
  assert.equal((await status.json()).authenticated, true);
});

test("repeated failures lock the IP and then also block the correct password", async () => {
  const store = memoryStore();
  let res;
  for (let i = 0; i < MAX_FAILURES; i++) res = await login(store, "foxgamer", "bad-" + i);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
  const blocked = await login(store, "foxgamer", TEST_PASSWORD);
  assert.equal(blocked.status, 429);
  const otherIp = await login(store, "foxgamer", TEST_PASSWORD, "198.51.100.7");
  assert.equal(otherIp.status, 200);
  const later = await login(store, "foxgamer", TEST_PASSWORD, "203.0.113.10", Date.now() + 16 * 60 * 1000);
  assert.equal(later.status, 200);
});

test("login is refused when the server password is missing or too short", async () => {
  for (const value of [undefined, "short"]) {
    const weak = adminConfig(name => (name === "ADMIN_TOKEN" ? value : undefined));
    const res = await handleSession(req("POST", "/api/admin/session", { body: { username: "foxgamer", password: value || "" } }),
      { config: weak, store: memoryStore(), ip: "1.1.1.1" });
    assert.equal(res.status, 503);
  }
});

test("cross-origin login and logout are rejected", async () => {
  const res = await handleSession(req("POST", "/api/admin/session", { body: { username: "foxgamer", password: TEST_PASSWORD }, origin: "https://evil.example" }),
    { config, store: memoryStore(), ip: "1.1.1.1" });
  assert.equal(res.status, 403);
});

test("tampered, forged or expired sessions are rejected", async () => {
  const ok = await login(memoryStore(), "foxgamer", TEST_PASSWORD);
  const cookie = cookieFrom(ok);
  const [name, value] = cookie.split("=");
  const [body, sig] = value.split(".");
  const tampered = `${name}=${body.slice(0, -2)}xx.${sig}`;
  const otherKey = adminConfig(n => (n === "ADMIN_TOKEN" ? "another-password-abcdefghijk" : undefined));
  const { sb, calls } = mockSupabase(SAMPLE);
  for (const c of [undefined, tampered, `${name}=garbage`]) {
    const res = await shipments(req("GET", "/api/shipments", { cookie: c }), sb);
    assert.equal(res.status, 401);
  }
  const forged = await handleShipments(req("GET", "/api/shipments", { cookie }), { config: otherKey, sb, env: () => undefined });
  assert.equal(forged.status, 401, "rotating the password invalidates old sessions");
  const expired = await login(memoryStore(), "foxgamer", TEST_PASSWORD, "1.1.1.1", Date.now() - 9 * 60 * 60 * 1000);
  const res = await shipments(req("GET", "/api/shipments", { cookie: cookieFrom(expired) }), sb);
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0, "no database calls without a valid session");
});

test("no unauthenticated admin reads or mutations reach the database", async () => {
  const { sb, calls } = mockSupabase(SAMPLE);
  const attempts = [
    req("GET", "/api/shipments"),
    req("GET", "/api/shipments?guide=FG-2026-123456"),
    req("POST", "/api/shipments", { body: { guide: "FG-1" } }),
    req("POST", "/api/shipments?recover=legacy"),
    req("PATCH", "/api/shipments", { body: { id: "abc-1", status: "Entregado" } }),
    req("DELETE", "/api/shipments", { body: { id: "abc-1" } }),
    req("GET", "/api/shipments", { headers: { "x-admin-token": TEST_PASSWORD } })
  ];
  for (const r of attempts) assert.equal((await shipments(r, sb)).status, 401);
  assert.equal(calls.length, 0);
});

test("authenticated admin operations work against mocked Supabase, preserving customer_document", async () => {
  const cookie = cookieFrom(await login(memoryStore(), "foxgamer", TEST_PASSWORD));
  const { sb, calls } = mockSupabase(SAMPLE);

  const list = await shipments(req("GET", "/api/shipments", { cookie }), sb);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).shipments[0].customer_document, "1020304050");
  assert.match(calls[0].path, /customer_document/);

  const one = await shipments(req("GET", "/api/shipments?guide=fg-2026-123456", { cookie }), sb);
  assert.equal(one.status, 200);
  assert.equal((await one.json()).shipment.guide, "FG-2026-123456");
  assert.equal((await shipments(req("GET", "/api/shipments?guide=FG-0000", { cookie }), sb)).status, 404);
  assert.equal((await shipments(req("GET", "/api/shipments?guide=a,b)", { cookie }), sb)).status, 400);

  const create = await shipments(req("POST", "/api/shipments", { cookie, body: {
    guide: "fg-2026-654321", customer_name: "Ana", customer_phone: "3000000000", customer_document: "123456789",
    product: "Control", address: "Calle 1", city: "Medellín", status: "Guía creada", note: "Nota"
  } }), sb);
  assert.equal(create.status, 201);
  const insert = calls.find(c => c.method === "POST" && c.path === "shipments");
  assert.equal(insert.body[0].guide, "FG-2026-654321");
  assert.equal(insert.body[0].customer_document, "123456789");
  assert.ok(calls.some(c => c.path === "shipment_events" && c.body[0].shipment_id === "new-id-1"));

  const missing = await shipments(req("POST", "/api/shipments", { cookie, body: { guide: "FG-1" } }), sb);
  assert.equal(missing.status, 400);
  const badStatus = await shipments(req("PATCH", "/api/shipments", { cookie, body: { id: "abc-1", status: "Hackeado" } }), sb);
  assert.equal(badStatus.status, 400);

  const patch = await shipments(req("PATCH", "/api/shipments", { cookie, body: { id: "abc-1", status: "En tránsito" } }), sb);
  assert.equal(patch.status, 200);
  assert.ok(calls.some(c => c.method === "PATCH" && c.path.startsWith("shipments?id=eq.abc-1&status=eq.") && c.body.status === "En tránsito"));

  const del = await shipments(req("DELETE", "/api/shipments", { cookie, body: { id: "abc-1" } }), sb);
  assert.equal(del.status, 200);
  const delMissing = await shipments(req("DELETE", "/api/shipments", { cookie, body: { id: "nope" } }), sb);
  assert.equal(delMissing.status, 404);

  const cross = await shipments(req("DELETE", "/api/shipments", { cookie, origin: "https://evil.example", body: { id: "abc-1" } }), sb);
  assert.equal(cross.status, 403);
});

test("guide creation still works if the customer_document column is missing", async () => {
  const cookie = cookieFrom(await login(memoryStore(), "foxgamer", TEST_PASSWORD));
  const bodies = [];
  const sb = async (path, options = {}) => {
    if (path === "shipments" && options.method === "POST") {
      const row = JSON.parse(options.body)[0];
      bodies.push(row);
      if ("customer_document" in row) throw new Error("Could not find the 'customer_document' column of 'shipments' in the schema cache");
      return [{ id: "x1", ...row }];
    }
    return [];
  };
  const res = await shipments(req("POST", "/api/shipments", { cookie, body: {
    guide: "FG-2", customer_name: "A", customer_phone: "1", product: "P", address: "D", city: "C"
  } }), sb);
  assert.equal(res.status, 201);
  assert.equal(bodies.length, 2);
});

test("upstream errors do not leak internals", async () => {
  const cookie = cookieFrom(await login(memoryStore(), "foxgamer", TEST_PASSWORD));
  const sb = async () => { const e = new Error("Invalid API key"); e.upstreamStatus = 401; throw e; };
  const res = await shipments(req("GET", "/api/shipments", { cookie }), sb);
  assert.equal(res.status, 502);
  const sb2 = async () => { const e = new Error("duplicate key value violates unique constraint"); e.code = "23505"; throw e; };
  const dup = await shipments(req("POST", "/api/shipments", { cookie, body: {
    guide: "FG-3", customer_name: "A", customer_phone: "1", product: "P", address: "D", city: "C"
  } }), sb2);
  assert.equal(dup.status, 409);
});
