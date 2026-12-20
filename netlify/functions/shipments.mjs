// Admin shipments API. Every request requires a valid admin session cookie.
// Data lives in Supabase and is reached server-side with the service-role key,
// which never leaves the server.
import { adminConfig, getSession, isSameOrigin, json, readEnv } from "../lib/admin-auth.mjs";
import { isUncertainError, normalizeCustomerEmail, sendShipmentNotice } from "../lib/shipment-email.mjs";
import { redact, supabaseAuthHeaders } from "../lib/supabase.mjs";

const DEFAULT_SUPABASE_URL = "https://bsnbazyinaagjbuwqsce.supabase.co";
const STATUSES = ["Guía creada", "Recogido", "En centro logístico", "En tránsito", "En reparto", "Entregado", "Novedad"];
const BASE_COLUMNS = "id,guide,customer_name,customer_phone,product,address,city,driver,status,delivery_window,created_at,updated_at";
const GUIDE_RE = /^[A-Z0-9][A-Z0-9_-]{0,59}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// How long the response may wait for the notice when the runtime cannot keep working after
// responding (context.waitUntil unavailable).
export const NOTICE_WAIT_MS = 25_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function text(value, max, { required = false, name = "" } = {}) {
  const v = value === undefined || value === null ? "" : String(value).trim();
  if (required && !v) throw new HttpError(400, `Falta ${name}`);
  if (v.length > max) throw new HttpError(400, `El campo ${name} es demasiado largo`);
  return v;
}

function optional(value, max, name) {
  const v = text(value, max, { name });
  return v || null;
}

function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : value;
  const date = new Date(n);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function missingColumn(error, column) {
  const msg = String(error?.message || "");
  return msg.toLowerCase().includes(column) && /column|schema|exist/i.test(msg);
}

function missingDocumentColumn(error) {
  return missingColumn(error, "customer_document");
}

export function createSupabase({ url, key, fetchImpl = fetch }) {
  return async function sb(path, options = {}) {
    if (!key) throw new HttpError(500, "Falta configurar la clave de servicio de Supabase en el servidor");
    const response = await fetchImpl(`${url}/rest/v1/${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        ...supabaseAuthHeaders(key),
        prefer: "return=representation",
        ...(options.headers || {})
      }
    });
    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (!response.ok) {
      const message = data?.message || data?.details || data?.hint || response.statusText || "Supabase error";
      const err = new Error(message);
      err.upstreamStatus = response.status;
      err.code = data?.code;
      throw err;
    }
    return data;
  };
}

async function selectShipments(sb, query) {
  try {
    return await sb(`shipments?select=${BASE_COLUMNS},customer_document&${query}`);
  } catch (error) {
    if (!missingDocumentColumn(error)) throw error;
    return sb(`shipments?select=${BASE_COLUMNS}&${query}`);
  }
}

async function legacyClient(env) {
  const url = env("LIBSQL_URL");
  if (!url) return null;
  const { createClient } = await import("@libsql/client");
  return createClient({ url, authToken: env("LIBSQL_AUTH_TOKEN") });
}

function normalizeLegacy(row) {
  return {
    id: String(row.id),
    guide: String(row.guide || "").trim().toUpperCase(),
    customer_name: String(row.customer_name || ""),
    customer_phone: String(row.customer_phone || ""),
    product: String(row.product || ""),
    address: String(row.address || ""),
    city: String(row.city || ""),
    driver: row.driver || null,
    status: row.status || "Guía creada",
    delivery_window: row.delivery_window || null,
    created_at: toIso(row.created_at) || new Date().toISOString(),
    updated_at: toIso(row.updated_at) || toIso(row.created_at) || new Date().toISOString()
  };
}

// Imports guides from the old LibSQL database. Existing Supabase rows are never overwritten.
async function recoverLegacy(sb, env) {
  const client = await legacyClient(env);
  if (!client) throw new HttpError(404, "La base histórica (LIBSQL_URL) no está configurada en el servidor");

  const rs = await client.execute(
    `SELECT id, guide, customer_name, customer_phone, product, address, city, driver,
            status, delivery_window, created_at, updated_at
     FROM shipments ORDER BY updated_at DESC LIMIT 500`
  );
  const shipments = (rs.rows || []).map(normalizeLegacy);
  if (!shipments.length) throw new HttpError(404, "La base histórica está conectada, pero no contiene guías");

  const inserted = await sb("shipments?on_conflict=id", {
    method: "POST",
    headers: { prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify(shipments)
  }) || [];
  const insertedIds = new Set(inserted.map(row => String(row.id)));

  let eventsImported = 0;
  if (insertedIds.size) {
    try {
      const ev = await client.execute(
        `SELECT shipment_id, status, note, responsible, created_at FROM shipment_events ORDER BY created_at ASC`
      );
      const events = (ev.rows || [])
        .filter(row => insertedIds.has(String(row.shipment_id)))
        .map(row => ({
          shipment_id: String(row.shipment_id),
          status: row.status || "Guía creada",
          note: row.note || null,
          responsible: row.responsible || "Administración FOX GAMER",
          created_at: toIso(row.created_at) || new Date().toISOString()
        }));
      if (events.length) {
        await sb("shipment_events", { method: "POST", body: JSON.stringify(events) });
        eventsImported = events.length;
      }
    } catch (error) {
      console.error("Legacy events unavailable:", redact(error?.message || error));
    }
  }

  return { ok: true, source: "legacy-libsql", found: shipments.length, shipments_imported: insertedIds.size, events_imported: eventsImported };
}

async function readBody(req) {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    throw new HttpError(400, "Solicitud inválida");
  }
}

function validStatus(value, fallback) {
  const status = value ? String(value) : fallback;
  if (!STATUSES.includes(status)) throw new HttpError(400, "Estado no válido");
  return status;
}

// Admin-facing notice state for each shipment, from its outbox rows. Only the state is exposed:
// never the recipient, server replies or error text. "accepted" means Gmail accepted the
// message for delivery, not that the customer received it.
export function noticeState(row) {
  const error = String(row?.last_error || "");
  switch (row?.state) {
    case "sent": return String(row.provider_id || "").startsWith("gmail") ? "accepted" : "accepted_provider";
    case "pending": return Number(row.attempts) > 0 ? "retrying" : "pending";
    case "sending": return "sending";
    case "failed": return isUncertainError(error) ? "uncertain" : "failed";
    default: return "unknown";
  }
}

async function attachNotices(sb, shipments) {
  const ids = (shipments || []).map(s => String(s.id)).filter(id => UUID_RE.test(id));
  if (!ids.length) return shipments;
  let rows;
  try {
    rows = await sb(`shipment_email_outbox?select=shipment_id,event_id,state,attempts,last_error,provider_id&shipment_id=in.(${ids.join(",")})&order=event_id.desc&limit=2000`, { signal: AbortSignal.timeout(4_000) });
  } catch (error) {
    console.warn("Notice states unavailable:", redact(error?.code || error?.upstreamStatus || "error"));
    return shipments;
  }
  if (!Array.isArray(rows)) return shipments;
  const byShipment = new Map();
  for (const row of rows) {
    const key = String(row.shipment_id);
    if (!byShipment.has(key)) byShipment.set(key, []);
    byShipment.get(key).push(row);
  }
  return shipments.map(s => {
    const list = byShipment.get(String(s.id));
    if (!list?.length) return s;
    const states = list.map(noticeState);
    return {
      ...s,
      email_notice: {
        latest: states[0],
        total: states.length,
        accepted: states.filter(x => x === "accepted" || x === "accepted_provider").length,
        open: states.filter(x => x === "pending" || x === "retrying" || x === "sending").length,
        failed: states.filter(x => x === "failed").length,
        uncertain: states.filter(x => x === "uncertain").length
      }
    };
  });
}

export async function handleShipments(req, { config, sb, env, notify = () => {} }) {
  // Starts the server-side send of the notice for an event that was just persisted. It must
  // never affect the admin response.
  const startNotice = (shipmentId, eventId) => {
    try { notify(String(shipmentId), eventId); } catch {}
  };
  const session = getSession(req, config);
  if (!session) return json(401, { error: "No autorizado. Inicia sesión nuevamente." });
  if (req.method !== "GET" && !isSameOrigin(req)) return json(403, { error: "Origen no permitido" });

  const url = new URL(req.url);
  const responsible = "Administración FOX GAMER";

  if (req.method === "GET") {
    const guideParam = url.searchParams.get("guide");
    if (guideParam !== null) {
      const guide = guideParam.trim().toUpperCase();
      if (!GUIDE_RE.test(guide)) return json(400, { error: "Número de guía no válido" });
      const rows = await selectShipments(sb, `guide=eq.${encodeURIComponent(guide)}&limit=1`);
      if (!rows?.length) return json(404, { error: "Guía no encontrada" });
      return json(200, { shipment: rows[0] });
    }
    try {
      const rows = await selectShipments(sb, "order=updated_at.desc&limit=200");
      return json(200, { shipments: await attachNotices(sb, rows || []) });
    } catch (primaryError) {
      const client = await legacyClient(env).catch(() => null);
      if (!client) throw primaryError;
      console.error("Supabase read failed, using legacy LibSQL:", redact(primaryError?.message));
      const rs = await client.execute(
        `SELECT id, guide, customer_name, customer_phone, product, address, city, driver,
                status, delivery_window, created_at, updated_at
         FROM shipments ORDER BY updated_at DESC LIMIT 200`
      );
      return json(200, { shipments: (rs.rows || []).map(normalizeLegacy), source: "legacy-fallback" });
    }
  }

  if (req.method === "POST" && url.searchParams.get("recover") === "legacy") {
    return json(200, await recoverLegacy(sb, env));
  }

  const body = await readBody(req);

  if (req.method === "POST") {
    const guide = text(body.guide, 60, { required: true, name: "guide" }).toUpperCase();
    if (!GUIDE_RE.test(guide)) throw new HttpError(400, "Número de guía no válido");
    const document = optional(body.customer_document, 30, "customer_document");
    if (document && !/^[0-9A-Za-z.\- ]+$/.test(document)) throw new HttpError(400, "Cédula no válida");

    const row = {
      guide,
      customer_name: text(body.customer_name, 200, { required: true, name: "customer_name" }),
      customer_phone: text(body.customer_phone, 40, { required: true, name: "customer_phone" }),
      product: text(body.product, 300, { required: true, name: "product" }),
      address: text(body.address, 300, { required: true, name: "address" }),
      city: text(body.city, 120, { required: true, name: "city" }),
      driver: optional(body.driver, 120, "driver"),
      status: validStatus(body.status, "Guía creada"),
      delivery_window: optional(body.delivery_window, 120, "delivery_window")
    };
    const note = optional(body.note, 1000, "note");
    let customerEmail;
    try {
      customerEmail = normalizeCustomerEmail(body.customer_email);
    } catch {
      throw new HttpError(400, "Correo del cliente no válido. Revísalo o déjalo vacío.");
    }

    // The customer email is stored only here, at creation. It is never changed later.
    const insertRow = { ...row, customer_document: document, customer_email: customerEmail };
    let created;
    for (let attempt = 0; ; attempt++) {
      try {
        created = await sb("shipments", { method: "POST", body: JSON.stringify([insertRow]) });
        break;
      } catch (error) {
        if (attempt < 2 && "customer_document" in insertRow && missingDocumentColumn(error)) {
          console.warn("customer_document column missing in Supabase; saving guide without it");
          delete insertRow.customer_document;
          continue;
        }
        if (attempt < 2 && "customer_email" in insertRow && missingColumn(error, "customer_email")) {
          if (insertRow.customer_email !== null) {
            throw new HttpError(503, "La base de datos aún no admite el correo del cliente. Guarda la guía sin correo.");
          }
          delete insertRow.customer_email;
          continue;
        }
        if (error?.code === "23514" && /customer_email/i.test(String(error?.message || ""))) {
          throw new HttpError(400, "Correo del cliente no válido. Revísalo o déjalo vacío.");
        }
        throw error;
      }
    }
    const shipment = created?.[0];
    if (!shipment) throw new Error("No se pudo crear la guía");

    // Exactly one creation event, only after the shipment is persisted.
    const events = await sb("shipment_events", {
      method: "POST",
      body: JSON.stringify([{ shipment_id: shipment.id, status: shipment.status, note, responsible }])
    });
    // Notice right away, only for a guide created here with a stored customer email.
    if (shipment.customer_email && events?.[0]?.id) startNotice(shipment.id, events[0].id);
    return json(201, { ok: true, id: shipment.id });
  }

  if (req.method === "PATCH") {
    const id = String(body.id || "");
    if (!ID_RE.test(id)) return json(400, { error: "Faltan id o status" });
    const status = validStatus(body.status, "");
    const note = optional(body.note, 1000, "note");
    // customer_email is intentionally not editable: notices go only to the address given at creation.
    const patch = { updated_at: new Date().toISOString() };
    if (body.driver !== undefined) patch.driver = optional(body.driver, 120, "driver");
    if (body.delivery_window !== undefined) patch.delivery_window = optional(body.delivery_window, 120, "delivery_window");

    const current = await sb(`shipments?select=id,status&id=eq.${encodeURIComponent(id)}&limit=1`);
    if (!Array.isArray(current) || !current.length) return json(404, { error: "Guía no encontrada" });
    const previous = current[0].status ?? null;
    const changed = previous !== status;

    // A status change is applied only if the status is still the one just read, so two
    // concurrent changes cannot both create an event.
    let filter = `shipments?id=eq.${encodeURIComponent(id)}`;
    if (changed) {
      patch.status = status;
      filter += previous === null ? "&status=is.null" : `&status=eq.${encodeURIComponent(previous)}`;
    }
    const updated = await sb(filter, { method: "PATCH", body: JSON.stringify(patch) });
    if (Array.isArray(updated) && !updated.length) {
      return changed
        ? json(409, { error: "La guía cambió mientras la editabas. Recarga el panel e inténtalo de nuevo." })
        : json(404, { error: "Guía no encontrada" });
    }

    // One event per real status change (including returning to an earlier status).
    // Edits that keep the same status do not create events or notices.
    if (changed) {
      const events = await sb("shipment_events", {
        method: "POST",
        body: JSON.stringify([{ shipment_id: id, status, note, responsible }])
      });
      // Only real status changes reach here. The notice path sends only if the database queued
      // a notice for this event (guides created with an email after the feature existed).
      if (events?.[0]?.id) startNotice(id, events[0].id);
    }
    return json(200, { ok: true, status_changed: changed });
  }

  if (req.method === "DELETE") {
    const id = String(body.id || "");
    if (!ID_RE.test(id)) return json(400, { error: "Falta id" });
    const deleted = await sb(`shipments?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
    if (Array.isArray(deleted) && !deleted.length) return json(404, { error: "Guía no encontrada" });
    return json(200, { ok: true });
  }

  return json(405, { error: "Método no permitido" }, { allow: "GET, POST, PATCH, DELETE" });
}

export function errorResponse(error) {
  if (error instanceof HttpError) return json(error.status, { error: error.message });
  const msg = String(error?.message || error || "");
  console.error("Shipments API error:", redact(msg));
  if (error?.code === "23505" || /duplicate|unique/i.test(msg)) return json(409, { error: "La guía ya existe" });
  if (error?.upstreamStatus === 401 || /invalid api key|jwt/i.test(msg)) {
    return json(502, { error: "La clave de servicio de Supabase configurada en el servidor no es válida" });
  }
  return json(500, { error: "Error interno del sistema" });
}

// Runs the notice on the server after the response when the runtime supports it; otherwise
// the response waits for it, bounded by NOTICE_WAIT_MS. Either way a failure never changes
// the result of the save.
export function noticeScheduler(context, { env = readEnv, send = sendShipmentNotice } = {}) {
  const pending = [];
  const notify = (shipmentId, eventId) => {
    const task = Promise.resolve()
      .then(() => send({ env, deployContext: context?.deploy?.context, published: context?.deploy?.published, shipmentId, eventId }))
      .catch(() => {});
    if (typeof context?.waitUntil === "function") {
      try { context.waitUntil(task); return; } catch {}
    }
    pending.push(task);
  };
  const flush = async (waitMs = NOTICE_WAIT_MS) => {
    if (!pending.length) return;
    let timer;
    await Promise.race([Promise.allSettled(pending), new Promise(r => { timer = setTimeout(r, waitMs); })]);
    clearTimeout(timer);
  };
  return { notify, flush };
}

export default async (req, context) => {
  const notices = noticeScheduler(context);
  let response;
  try {
    const env = readEnv;
    const sb = createSupabase({
      url: (env("SUPABASE_URL") || DEFAULT_SUPABASE_URL).replace(/\/+$/, ""),
      key: env("SUPABASE_SERVICE_ROLE_KEY")
    });
    response = await handleShipments(req, { config: adminConfig(), sb, env, notify: notices.notify });
  } catch (error) {
    response = errorResponse(error);
  }
  await notices.flush();
  return response;
};

export const config = {
  path: "/api/shipments",
  rateLimit: {
    windowSize: 60,
    windowLimit: 120,
    aggregateBy: ["ip", "domain"]
  }
};
