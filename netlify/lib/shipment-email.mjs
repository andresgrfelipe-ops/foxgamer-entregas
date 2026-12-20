// Transactional shipment emails for FOX GAMER Entregas, sent with the Gmail REST API
// (users.messages.send) as the store's Google account, authorised by OAuth (scope gmail.send).
//
// Supabase enqueues one row in `shipment_email_outbox` for each new event of a shipment that
// has a customer email (only shipments created after the feature exists). Rows are sent by:
// - the immediate path (`sendShipmentNotice`), started on the server right after the admin API
//   persists a new shipment or a real status change. It claims that one row with an atomic,
//   conditional PATCH, and only when it is a fresh first attempt, no earlier notice of the
//   same shipment is still open and the recipient still matches the shipment;
// - the scheduled fallback (`processQueue`), which claims through the service-role-only RPC
//   `claim_shipment_email` and also handles retries.
// Both claim the same row only through conditions on `state`, so they exclude each other.
// Neither claims anything until the Gmail connection is loaded, belongs to SHIPMENT_EMAIL_FROM
// and has produced an access token.
//
// Gmail has no idempotency key, so before the send request the row is durably marked as
// "attempt started" (guarded by id + state + lock_token). A row that is claimed again with that
// mark still on it had an attempt whose result was never recorded: it is closed as uncertain
// and never resent automatically.
//
// Privacy: recipients, sender address, Google replies and tokens are never logged. Emails
// contain only the guide, customer name, status, delivery window and the public tracking link.
import { randomUUID } from "node:crypto";
import { UNCERTAIN_PREFIX, messageIdFor, openGmailTransport } from "./gmail-api.mjs";
import { gmailClientConfig, isValidEmail, isValidFrom } from "./gmail-connection.mjs";
import { readBounded, redact, supabaseAuthHeaders } from "./supabase.mjs";

export { isValidEmail, isValidFrom };

export const SITE_URL = "https://entregasfoxgamer.co";
export const MAX_ATTEMPTS = 8;
export const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
export const LOCK_MS = 3 * 60 * 1000;
// Scheduled runs are limited to 30 s. One notice takes at most about
// 2 × Supabase (3 s) + Gmail (12 s) + 2 result writes (3 s each), so a new notice is only
// started early in the run.
export const MAX_PER_RUN = 5;
export const RUN_START_BUDGET_MS = 3_000;
// The immediate path runs after the admin response, inside the 60 s function limit.
export const IMMEDIATE_MAX_NOTICES = 3;
export const IMMEDIATE_START_BUDGET_MS = 10_000;
export const SUPABASE_TIMEOUT_MS = 3_000;
export const RECORD_TRIES = 2;
export const ATTEMPT_MARK = "gmail-attempt";
export const ATTEMPT_MARK_ERROR = "gmail_attempt_started";
// Marks written by the earlier SMTP draft are recognised too.
const ATTEMPT_MARKS = [ATTEMPT_MARK, "smtp-attempt"];
const ATTEMPT_MARK_ERRORS = [ATTEMPT_MARK_ERROR, "smtp_attempt_started"];
const UNCERTAIN_PREFIXES = [UNCERTAIN_PREFIX, "smtp_uncertain"];
export const isUncertainError = value => UNCERTAIN_PREFIXES.some(p => String(value || "").startsWith(p));
const OUTBOX_COLUMNS = "id,shipment_id,event_id,recipient,payload,state,attempts,first_attempt_at,locked_until,lock_token,provider_id,last_error,sent_at,next_attempt_at";
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_SUPABASE_URL = "https://bsnbazyinaagjbuwqsce.supabase.co";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

// Returns the trimmed email, or null when absent. Throws `invalid_customer_email` otherwise.
export function normalizeCustomerEmail(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("invalid_customer_email");
  const email = value.trim();
  if (!email) return null;
  if (!isValidEmail(email)) throw new Error("invalid_customer_email");
  return email;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export function escapeHtml(value = "") {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function oneLine(value, max) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const STATUS_COPY = {
  "Guía creada": "Tu guía fue creada y tu pedido quedó registrado para envío.",
  "Recogido": "Recogimos tu pedido y ya inició su recorrido.",
  "En centro logístico": "Tu pedido llegó a nuestro centro logístico.",
  "En tránsito": "Tu pedido va en camino hacia la ciudad de entrega.",
  "En reparto": "Tu pedido salió a reparto y pronto llegará a la dirección registrada.",
  "Entregado": "Tu pedido fue entregado. ¡Gracias por comprar en FOX GAMER!",
  "Novedad": "Tu envío presenta una novedad. Consulta el seguimiento o comunícate con FOX GAMER por WhatsApp."
};

function formatColombia(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota", day: "numeric", month: "long", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true
  }).format(date);
}

// Returns a validated, normalised payload or null when it cannot be rendered safely.
export function readPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const guide = oneLine(payload.guide, 60);
  const status = oneLine(payload.status, 60);
  if (!guide || !status) return null;
  return {
    guide,
    status,
    customer_name: oneLine(payload.customer_name, 120),
    delivery_window: oneLine(payload.delivery_window, 120),
    occurred_at: payload.occurred_at ? String(payload.occurred_at) : ""
  };
}

// Deterministic for the same payload, so every attempt renders the same message.
export function renderEmail(payload) {
  const p = readPayload(payload);
  if (!p) throw new Error("invalid_payload");
  const created = p.status === "Guía creada";
  const title = created ? "Tu guía fue creada" : "Tu envío tiene una actualización";
  const message = STATUS_COPY[p.status] || "El estado de tu envío se actualizó.";
  const when = formatColombia(p.occurred_at);
  const greeting = p.customer_name ? `Hola, ${p.customer_name}:` : "Hola:";
  const subject = oneLine(created
    ? `Tu guía ${p.guide} fue creada · FOX GAMER Entregas`
    : `Tu envío ${p.guide}: ${p.status} · FOX GAMER Entregas`, 200);

  const text = [
    "FOX GAMER ENTREGAS",
    title,
    greeting,
    message,
    `Número de guía: ${p.guide}`,
    `Estado: ${p.status}`,
    when ? `Fecha: ${when} (hora Colombia)` : "",
    p.delivery_window ? `Ventana de entrega: ${p.delivery_window}` : "",
    `Consulta tu envío con el número de guía en ${SITE_URL}`,
    "Este es un aviso automático; no respondas a este correo."
  ].filter(Boolean).join("\n\n");

  const row = (label, value) => value
    ? `<tr><td style="padding:8px 0;color:#667086;font-size:13px;width:42%">${escapeHtml(label)}</td><td style="padding:8px 0;color:#0d1120;font-size:15px;font-weight:700">${escapeHtml(value)}</td></tr>`
    : "";

  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f9;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#0d1120;padding:22px 28px;border-top:5px solid #ff6a2a">
<span style="color:#ffffff;font-size:22px;font-weight:800;letter-spacing:.5px">FOX GAMER</span><br>
<span style="color:#ff986c;font-size:12px;font-weight:700;letter-spacing:3px">ENTREGAS</span>
</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 12px;font-size:22px;color:#0d1120">${escapeHtml(title)}</h1>
<p style="margin:0 0 8px;font-size:15px;color:#2b3242">${escapeHtml(greeting)}</p>
<p style="margin:0 0 20px;font-size:15px;color:#2b3242;line-height:1.5">${escapeHtml(message)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e6e9ef;border-bottom:1px solid #e6e9ef;margin-bottom:24px">
${row("Número de guía", p.guide)}
${row("Estado", p.status)}
${row("Fecha (hora Colombia)", when)}
${row("Ventana de entrega", p.delivery_window)}
</table>
<p style="margin:0 0 24px"><a href="${SITE_URL}" style="display:inline-block;background:#ff6a2a;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:12px">Consultar mi envío</a></p>
<p style="margin:0;font-size:13px;color:#667086;line-height:1.5">Ingresa tu número de guía en <a href="${SITE_URL}" style="color:#ff6a2a">entregasfoxgamer.co</a> para ver el seguimiento completo.</p>
</td></tr>
<tr><td style="padding:16px 28px;background:#f8f9fc;font-size:12px;color:#8a93a6">Aviso automático de FOX GAMER Entregas · Colombia. No respondas a este correo.</td></tr>
</table></td></tr></table>
</body></html>`;

  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Everything is checked before anything is read or claimed from the queue. Only the published
// production deploy ever sends; previews, branch deploys, local dev and tests never do.
export function emailSettings(env, deployContext, published) {
  if (deployContext !== "production") return { ready: false, reason: "not_production" };
  if (published === false) return { ready: false, reason: "not_published" };
  if (String(env("EMAIL_NOTIFICATIONS_ENABLED") || "").trim().toLowerCase() !== "true") return { ready: false, reason: "disabled" };
  const gmail = gmailClientConfig(env);
  if (!gmail.ready) return { ready: false, reason: gmail.reason };
  const supabaseKey = String(env("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (!supabaseKey) return { ready: false, reason: "missing_supabase_key" };
  const supabaseUrl = String(env("SUPABASE_URL") || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^/\s]+$/.test(supabaseUrl)) return { ready: false, reason: "invalid_supabase_url" };
  return { ready: true, from: gmail.from, clientId: gmail.clientId, clientSecret: gmail.clientSecret, supabaseKey, supabaseUrl };
}

// Backoff: 2, 6, 18, 54 min, then 2h42, 6h, 6h… bounded by the 23h window.
export function backoffMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(2 * 60_000 * 3 ** (n - 1), 6 * 60 * 60_000);
}

// ---------------------------------------------------------------------------
// Supabase
// ---------------------------------------------------------------------------

async function request(fetchImpl, url, init, timeoutMs) {
  const response = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  const raw = await readBounded(response, MAX_RESPONSE_BYTES);
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  return { status: response.status, ok: response.ok, data };
}

export function supabaseClient(settings, fetchImpl) {
  return async (path, { method = "GET", body, prefer } = {}) => {
    let res;
    try {
      res = await request(fetchImpl, `${settings.supabaseUrl}/rest/v1/${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...supabaseAuthHeaders(settings.supabaseKey),
          ...(prefer ? { prefer } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      }, SUPABASE_TIMEOUT_MS);
    } catch (error) {
      const err = new Error("supabase_unreachable");
      err.code = error?.name === "TimeoutError" ? "supabase_timeout" : error?.code === "response_too_large" ? "supabase_too_large" : "supabase_unreachable";
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`supabase_${res.status}`);
      err.code = `supabase_${res.status}`;
      throw err;
    }
    return res.data;
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function guardedFilter(row) {
  return `shipment_email_outbox?id=eq.${row.id}&state=eq.sending&lock_token=eq.${row.lock_token}&select=id`;
}

// ---------------------------------------------------------------------------
// Delivery of one claimed row (shared by the immediate path and the scheduled fallback)
// ---------------------------------------------------------------------------

function validClaim(row) {
  return row && typeof row === "object" && UUID_RE.test(String(row.id || "")) && UUID_RE.test(String(row.lock_token || ""))
    && row.state === "sending" && Number.isInteger(row.attempts) && row.attempts >= 1;
}

// True when an earlier attempt on this row reached the send step and its result was never
// recorded. Checked on both columns in case one of them is reset by the database on reclaim.
export function hasAttemptMark(row) {
  const provider = String(row?.provider_id || "");
  const error = String(row?.last_error || "");
  return ATTEMPT_MARKS.some(m => provider.startsWith(m)) || ATTEMPT_MARK_ERRORS.some(m => error.startsWith(m));
}

export function resultPatch(row, result, nowMs) {
  const base = { locked_until: null, lock_token: null };
  const error = String(result.error || "error").slice(0, 200);
  if (result.outcome === "sent") {
    return { ...base, state: "sent", sent_at: new Date(nowMs).toISOString(), provider_id: result.providerId, last_error: null, next_attempt_at: null };
  }
  if (result.outcome === "retry") {
    // Gmail explicitly did not take the message (or nothing reached it): safe to try again.
    const firstMs = Date.parse(row.first_attempt_at || "") || nowMs;
    const next = nowMs + backoffMs(row.attempts);
    if (row.attempts >= MAX_ATTEMPTS) return { ...base, state: "failed", provider_id: null, last_error: `${error};max_attempts`.slice(0, 200), next_attempt_at: null };
    if (next - firstMs > RETRY_WINDOW_MS) return { ...base, state: "failed", provider_id: null, last_error: `${error};retry_window_expired`.slice(0, 200), next_attempt_at: null };
    return { ...base, state: "pending", provider_id: null, last_error: error, next_attempt_at: new Date(next).toISOString() };
  }
  if (result.outcome === "uncertain") {
    // Gmail may have accepted it. Closed without a resend; the admin panel shows it as uncertain.
    const code = isUncertainError(error) ? error : `${UNCERTAIN_PREFIX};${error}`;
    return { ...base, state: "failed", provider_id: null, last_error: code.slice(0, 200), next_attempt_at: null };
  }
  return { ...base, state: "failed", provider_id: null, last_error: error, next_attempt_at: null };
}

async function recordResult(sb, row, patch, log) {
  for (let i = 0; i < RECORD_TRIES; i++) {
    try {
      const updated = await sb(guardedFilter(row), { method: "PATCH", body: patch, prefer: "return=representation" });
      if (!Array.isArray(updated) || updated.length !== 1) {
        log.warn(`[shipment-emails] outbox ${row.id}: lock no longer held; result not recorded`);
        return "lock_lost";
      }
      return "recorded";
    } catch (error) {
      if (i === RECORD_TRIES - 1) {
        log.error(`[shipment-emails] outbox ${row.id}: could not record result (${redact(error?.code || "unknown")})`);
      } else {
        await sleep(300);
      }
    }
  }
  return "record_failed";
}

// Returns { state, recorded } where state is the outcome written (or intended) for the row.
// `send(msg)` delivers one rendered message through the opened Gmail transport.
export async function deliverClaimed({ sb, row, send, now = Date.now, log = console }) {
  if (!validClaim(row)) return { state: "invalid_claim", recorded: "not_attempted" };

  let result = null;
  const recipient = typeof row.recipient === "string" ? row.recipient.trim() : "";
  if (hasAttemptMark(row)) {
    result = { outcome: "uncertain", error: `${UNCERTAIN_PREFIX}_unrecorded_attempt` };
  } else if (!isValidEmail(recipient)) {
    result = { outcome: "failed", error: "invalid_recipient" };
  } else if (!readPayload(row.payload)) {
    result = { outcome: "failed", error: "invalid_payload" };
  }

  if (!result) {
    // Durable duplicate guard: written and confirmed before the send request.
    let marked = false;
    try {
      const updated = await sb(guardedFilter(row), {
        method: "PATCH",
        body: { provider_id: ATTEMPT_MARK, last_error: ATTEMPT_MARK_ERROR },
        prefer: "return=representation"
      });
      marked = Array.isArray(updated) && updated.length === 1;
      if (!marked) {
        log.warn(`[shipment-emails] outbox ${row.id}: lock no longer held; not sent`);
        return { state: "lock_lost", recorded: "lock_lost" };
      }
    } catch (error) {
      // Not sent. Hand the row back for a later retry; if even that fails the lock expires and
      // the row is reclaimed (as uncertain, if the mark did land, so never sent twice).
      log.error(`[shipment-emails] outbox ${row.id}: could not mark attempt (${redact(error?.code || "unknown")}); not sent`);
      const back = resultPatch(row, { outcome: "retry", error: "mark_failed" }, now());
      await sb(guardedFilter(row), { method: "PATCH", body: { ...back, last_error: "mark_failed" }, prefer: "return=representation" }).catch(() => {});
      return { state: "not_sent", recorded: "mark_failed" };
    }

    const rendered = renderEmail(row.payload);
    try {
      result = await send({ to: recipient, ...rendered, messageId: messageIdFor(row.id) });
    } catch {
      result = null;
    }
    if (!result || !["sent", "retry", "failed", "uncertain"].includes(result.outcome)) {
      result = { outcome: "uncertain", error: `${UNCERTAIN_PREFIX}_bad_result` };
    }
  }

  const patch = resultPatch(row, result, now());
  const recorded = await recordResult(sb, row, patch, log);
  const kind = result.outcome === "uncertain" ? "uncertain" : patch.state;
  if (kind !== "sent") log.warn(`[shipment-emails] outbox ${row.id}: ${kind} (${redact(patch.last_error)})`);
  return { state: kind, recorded, stop: Boolean(result.stop) };
}

function count(summary, state) {
  if (state === "sent") summary.sent++;
  else if (state === "pending") summary.retried++;
  else if (state === "uncertain") summary.uncertain++;
  else if (state === "failed") summary.failed++;
}

// ---------------------------------------------------------------------------
// Scheduled fallback
// ---------------------------------------------------------------------------

export async function processQueue({ env, deployContext, published, fetchImpl = fetch, openTransport = openGmailTransport, store, now = Date.now, log = console }) {
  const settings = emailSettings(env, deployContext, published);
  const summary = { ready: settings.ready, reason: settings.reason, claimed: 0, sent: 0, retried: 0, failed: 0, uncertain: 0 };
  if (!settings.ready) return summary;

  const sb = supabaseClient(settings, fetchImpl);

  // Google is only contacted when something is waiting.
  try {
    const open = await sb("shipment_email_outbox?select=id&state=in.(pending,sending)&limit=1");
    if (Array.isArray(open) && open.length === 0) return summary;
  } catch (error) {
    log.error(`[shipment-emails] queue check failed: ${redact(error?.code || "unknown")}`);
    summary.reason = "claim_failed";
    return summary;
  }

  // Nothing is claimed unless the Gmail connection is usable right now.
  const transport = await openTransport({ settings, store, fetchImpl, now });
  if (!transport?.ready) { summary.reason = transport?.reason || "gmail_unavailable"; return summary; }

  const started = now();

  while (summary.claimed < MAX_PER_RUN && now() - started < RUN_START_BUDGET_MS) {
    let rows;
    try {
      rows = await sb("rpc/claim_shipment_email", { method: "POST", body: {} });
    } catch (error) {
      log.error(`[shipment-emails] claim failed: ${redact(error?.code || "unknown")}`);
      summary.reason = "claim_failed";
      break;
    }
    if (!Array.isArray(rows) || rows.length === 0) break;
    const row = rows[0];
    if (rows.length !== 1 || !validClaim(row)) {
      log.error("[shipment-emails] unexpected claim response; stopping");
      summary.reason = "invalid_claim";
      break;
    }
    summary.claimed++;

    const outcome = await deliverClaimed({ sb, row, send: transport.send, now, log });
    count(summary, outcome.state);
    if (outcome.recorded === "record_failed" || outcome.recorded === "mark_failed") { summary.reason = outcome.recorded; break; }
    if (outcome.stop) { summary.reason = "provider_unavailable"; break; }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Immediate path
// ---------------------------------------------------------------------------

function sameAddress(a, b) {
  return typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
}

// A row the immediate path may take: never attempted, never claimed, never marked.
function freshPending(row) {
  return row && UUID_RE.test(String(row.id || "")) && row.state === "pending" && row.attempts === 0
    && !row.lock_token && !row.sent_at && !row.first_attempt_at && !hasAttemptMark(row);
}

// Atomic conditional claim of one specific row. Only one of the immediate path, a concurrent
// immediate path or the scheduled RPC can move a row out of `pending` with attempts = 0.
async function claimSpecific(sb, row, nowMs) {
  const lockToken = randomUUID();
  const filter = `shipment_email_outbox?id=eq.${row.id}&state=eq.pending&attempts=eq.0&lock_token=is.null&sent_at=is.null&select=${OUTBOX_COLUMNS}`;
  const updated = await sb(filter, {
    method: "PATCH",
    body: {
      state: "sending",
      attempts: 1,
      first_attempt_at: new Date(nowMs).toISOString(),
      locked_until: new Date(nowMs + LOCK_MS).toISOString(),
      lock_token: lockToken
    },
    prefer: "return=representation"
  });
  if (!Array.isArray(updated) || updated.length !== 1) return null;
  const claimed = updated[0];
  return claimed?.id === row.id && claimed.lock_token === lockToken && claimed.state === "sending" ? claimed : null;
}

// Starts the send for the notice of one new shipment event, right after it was persisted.
// Never throws. `shipmentId` and `eventId` come from the database responses of the admin API;
// the recipient is never taken from the request, only from the outbox row, and only when it
// matches the email stored on the shipment.
export async function sendShipmentNotice({ env, deployContext, published, shipmentId, eventId, fetchImpl = fetch, openTransport = openGmailTransport, store, now = Date.now, log = console }) {
  const summary = { ready: false, reason: "", sent: 0, retried: 0, failed: 0, uncertain: 0, handled: 0 };
  try {
    const settings = emailSettings(env, deployContext, published);
    summary.ready = settings.ready;
    if (!settings.ready) { summary.reason = settings.reason; return summary; }
    if (!UUID_RE.test(String(shipmentId || "")) || !Number.isSafeInteger(Number(eventId)) || Number(eventId) < 1) {
      summary.reason = "invalid_reference";
      return summary;
    }
    const sb = supabaseClient(settings, fetchImpl);
    const started = now();

    const shipments = await sb(`shipments?select=id,customer_email&id=eq.${shipmentId}&limit=1`);
    const stored = Array.isArray(shipments) && shipments[0]?.id === shipmentId ? shipments[0].customer_email : null;
    if (!isValidEmail(typeof stored === "string" ? stored.trim() : "")) { summary.reason = "no_customer_email"; return summary; }

    let rows = await sb(`shipment_email_outbox?select=${OUTBOX_COLUMNS}&shipment_id=eq.${shipmentId}&event_id=eq.${Number(eventId)}&limit=2`);
    let target = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    if (!target) { summary.reason = "not_enqueued"; return summary; }
    if (!freshPending(target)) { summary.reason = "already_taken"; return summary; }

    // Nothing is claimed unless the Gmail connection is usable right now.
    const transport = await openTransport({ settings, store, fetchImpl, now });
    if (!transport?.ready) { summary.reason = transport?.reason || "gmail_unavailable"; return summary; }

    while (target && summary.handled < IMMEDIATE_MAX_NOTICES && now() - started < IMMEDIATE_START_BUDGET_MS) {
      if (!freshPending(target) || String(target.shipment_id) !== shipmentId) { summary.reason ||= "already_taken"; break; }
      if (!sameAddress(target.recipient, stored)) { summary.reason = "recipient_mismatch"; break; }

      // Notices go out in event order: an earlier notice still open blocks this one; the
      // scheduled run (or the path handling the earlier one) sends it afterwards.
      const earlier = await sb(`shipment_email_outbox?select=id&shipment_id=eq.${shipmentId}&event_id=lt.${Number(target.event_id)}&state=in.(pending,sending)&limit=1`);
      if (!Array.isArray(earlier) || earlier.length) { summary.reason = "earlier_notice_open"; break; }

      const claimed = await claimSpecific(sb, target, now());
      if (!claimed) { summary.reason = "claimed_elsewhere"; break; }
      if (!sameAddress(claimed.recipient, stored)) {
        // Hand it back untouched in substance; the scheduled run applies its own recipient rules.
        await sb(guardedFilter(claimed), { method: "PATCH", body: { state: "pending", attempts: 0, first_attempt_at: null, locked_until: null, lock_token: null }, prefer: "return=representation" }).catch(() => {});
        summary.reason = "recipient_mismatch";
        break;
      }

      const outcome = await deliverClaimed({ sb, row: claimed, send: transport.send, now, log });
      summary.handled++;
      count(summary, outcome.state);
      if (outcome.state !== "sent" && outcome.state !== "failed") break; // keep order for retries/uncertain
      if (outcome.recorded !== "recorded") break;

      // A later status change of the same guide may have been blocked by this one; take it now.
      rows = await sb(`shipment_email_outbox?select=${OUTBOX_COLUMNS}&shipment_id=eq.${shipmentId}&event_id=gt.${Number(claimed.event_id)}&state=eq.pending&attempts=eq.0&order=event_id.asc&limit=1`);
      target = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    }
    return summary;
  } catch (error) {
    log.error(`[shipment-emails] immediate send skipped: ${redact(error?.code || error?.name || "error")}`);
    summary.reason = "error";
    return summary;
  }
}
