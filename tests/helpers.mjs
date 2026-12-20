// Shared test doubles. No network, no real secrets.

// In-memory stand-in for a Netlify Blobs store, with ETags and conditional writes
// (onlyIfNew / onlyIfMatch) that behave like the real API.
export function fakeBlobs({ failReads = false, failWrites = false } = {}) {
  const data = new Map();
  const writes = [];
  let n = 0;
  return {
    data,
    writes,
    async getWithMetadata(key) {
      if (failReads) throw new Error("blobs unavailable");
      const e = data.get(key);
      return e ? { data: JSON.parse(e.v), etag: e.etag, metadata: {} } : null;
    },
    async setJSON(key, value, opts = {}) {
      if (failWrites) throw new Error("blobs unavailable");
      const e = data.get(key);
      writes.push({ key, opts: { ...opts } });
      if (opts.onlyIfNew && e) return { modified: false };
      if (opts.onlyIfMatch && (!e || e.etag !== opts.onlyIfMatch)) return { modified: false };
      const etag = `"e${++n}"`;
      data.set(key, { v: JSON.stringify(value), etag });
      return { modified: true, etag };
    },
    async delete(key) { data.delete(key); },
    async list({ prefix = "" } = {}) {
      return { blobs: [...data.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key, etag: data.get(key).etag })), directories: [] };
    },
    raw() { return JSON.stringify([...data.values()].map(e => e.v)); }
  };
}

export const TEST_CLIENT_ID = "test-only-0000.apps.googleusercontent.com";
export const TEST_CLIENT_SECRET = "TEST-ONLY-client-secret-not-real-0000";
export const TEST_SENDER = "tienda.prueba@example.com";

// Unsigned test ID token with the given claims (the server reads the claims of a token it got
// directly from Google's token endpoint).
export function fakeIdToken(claims) {
  const enc = v => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${enc({ alg: "RS256", typ: "JWT" })}.${enc(claims)}.dGVzdC1vbmx5`;
}
