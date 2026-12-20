// Server-side Supabase helpers shared by the admin API and the email worker.
//
// Supabase accepts two kinds of server keys:
// - Legacy `service_role` keys are JWTs. They go in both the `apikey` header and
//   `Authorization: Bearer`.
// - Modern secret keys (`sb_secret_…`) are not JWTs. They must only be sent in the
//   `apikey` header; the Supabase gateway rejects them as a Bearer token. The gateway
//   then authorises the request with the service role on its own.
// Any key that is not a JWT is therefore never sent as a Bearer token.

const JWT_RE = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function isJwtKey(key) {
  return typeof key === "string" && JWT_RE.test(key);
}

export function supabaseAuthHeaders(key) {
  const headers = { apikey: key };
  if (isJwtKey(key)) headers.authorization = `Bearer ${key}`;
  return headers;
}

// Reads a response body as text, refusing to buffer more than `maxBytes`.
export async function readBounded(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      const err = new Error("response_too_large");
      err.code = "response_too_large";
      throw err;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString("utf8");
}

const EMAIL_LIKE = /[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g;

// Removes anything that looks like an email address before text reaches the logs.
export function redact(value) {
  return String(value ?? "").replace(EMAIL_LIKE, "[correo]").slice(0, 500);
}
