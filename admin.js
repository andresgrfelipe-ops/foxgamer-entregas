// Authentication is handled server-side with an HttpOnly session cookie.
// The browser never stores the admin password or any database key.
const LEGACY_TOKEN_KEY = "foxgamer_admin_token";
try { localStorage.removeItem(LEGACY_TOKEN_KEY); } catch {}
const COLOMBIA_TIME_ZONE = "America/Bogota";
let allShipments = [];
let activeFilter = "all";
let searchQuery = "";

function colombiaYear() {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: COLOMBIA_TIME_ZONE,
    year: "numeric"
  }).format(new Date());
}

function formatColombiaDateTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: COLOMBIA_TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(date);
}

function updateColombiaClock() {
  const el = document.getElementById("colombia-clock");
  if (!el) return;
  el.textContent = new Intl.DateTimeFormat("es-CO", {
    timeZone: COLOMBIA_TIME_ZONE,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  }).format(new Date());
}

function updateStats(shipments) {
  const delivered = shipments.filter(g => g.status === "Entregado").length;
  const routeStatuses = new Set(["Recogido","En centro logístico","En tránsito","En reparto"]);
  const inRoute = shipments.filter(g => routeStatuses.has(g.status)).length;
  document.getElementById("stat-total").textContent = shipments.length;
  document.getElementById("stat-route").textContent = inRoute;
  document.getElementById("stat-delivered").textContent = delivered;
  document.getElementById("stat-pending").textContent = Math.max(0, shipments.length - delivered);
}

function esc(value = "") {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function notify(text) {
  const toast = document.getElementById("toast");
  toast.textContent = text;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2200);
}

// Same rule the server applies; the server validates again.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&*+\/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

class AuthError extends Error {}

async function api(method = "GET", body, query = "") {
  const response = await fetch(`/api/shipments${query}`, {
    method,
    credentials: "same-origin",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    showLogin("Tu sesión expiró. Inicia sesión nuevamente.");
    throw new AuthError(data.error || "No autorizado");
  }
  if (!response.ok) throw new Error(data.error || "Error al conectar con el servidor");
  return data;
}

function shipmentGroup(status) {
  if (status === "Entregado") return "delivered";
  if (["Recogido","En centro logístico","En tránsito","En reparto"].includes(status)) return "route";
  return "pending";
}

function statusClass(status) {
  if (status === "Entregado") return "status-delivered";
  if (["Recogido","En centro logístico","En tránsito","En reparto"].includes(status)) return "status-route";
  if (status === "Novedad") return "status-alert";
  return "status-pending";
}

function filteredShipments() {
  const byStatus = activeFilter === "all"
    ? allShipments
    : allShipments.filter(g => shipmentGroup(g.status) === activeFilter);

  const q = searchQuery.trim().toLowerCase();
  if (!q) return byStatus;
  return byStatus.filter(g => [
    g.guide,
    g.customer_name,
    g.customer_phone,
    g.customer_document,
    g.product,
    g.address,
    g.city,
    g.driver,
    g.status
  ].some(value => String(value || "").toLowerCase().includes(q)));
}

// Email notice state per guide (never the address). "Aceptado por Gmail" means Gmail took the
// message for delivery; it does not confirm that the customer received or read it.
const NOTICE_LABELS = {
  pending: ["Aviso pendiente", "notice-open"],
  sending: ["Enviando aviso", "notice-open"],
  retrying: ["Aviso: reintento programado", "notice-open"],
  accepted: ["Aviso aceptado por Gmail", "notice-ok"],
  accepted_provider: ["Aviso aceptado por el proveedor", "notice-ok"],
  failed: ["Aviso fallido", "notice-bad"],
  uncertain: ["Aviso incierto · no se reenvió", "notice-warn"],
  unknown: ["Aviso: estado desconocido", "notice-open"]
};

function noticeBadge(notice) {
  if (!notice || typeof notice !== "object") return "";
  const [label, cls] = NOTICE_LABELS[notice.latest] || NOTICE_LABELS.unknown;
  const n = key => Math.max(0, Number(notice[key]) || 0);
  const problems = n("failed") + n("uncertain");
  const latestIsProblem = notice.latest === "failed" || notice.latest === "uncertain";
  const extra = problems && !latestIsProblem ? ` · ${problems} con problema` : "";
  const title = `${n("total")} aviso(s): ${n("accepted")} aceptado(s), ${n("open")} en curso, ${n("failed")} fallido(s), ${n("uncertain")} incierto(s). ` +
    "Aceptado = Gmail recibió el mensaje para entregarlo; no confirma que el cliente lo haya recibido. " +
    "Incierto = no se sabe si Gmail lo aceptó y no se reenvía automáticamente.";
  return `<span class="notice-badge ${cls}${extra ? " notice-warn" : ""}" title="${esc(title)}">✉ ${esc(label + extra)}</span>`;
}

function renderList() {
  const list = document.getElementById("guide-list");
  const shipments = filteredShipments();
  if (!shipments.length) {
    list.innerHTML = '<div class="empty">No hay guías para este filtro.</div>';
    return;
  }

  list.innerHTML = shipments.map(g => `
    <article class="guide-row guide-row-pro">
      <div class="guide-main">
        <div class="guide-topline">
          <h3>${esc(g.guide)}</h3>
          <span class="shipment-status ${statusClass(g.status)}">${esc(g.status || "Guía creada")}</span>
        </div>
        <p class="guide-date">${formatColombiaDateTime(g.created_at || g.updated_at)}</p>
        <p class="guide-customer"><strong>${esc(g.customer_name || "Cliente")}</strong>${g.customer_document ? " · CC " + esc(g.customer_document) : ""} · ${esc(g.product || "Pedido FOX GAMER")}</p>
        <p class="guide-location">${esc(g.city || "Ciudad por confirmar")}${g.driver ? " · Mensajero: " + esc(g.driver) : ""}</p>
        ${noticeBadge(g.email_notice)}
      </div>
      <div class="row-actions">
        <a class="guide-view-btn" href="/admin/documento/${encodeURIComponent(g.guide)}" title="Abrir guía">Ver guía</a>
        <button class="icon-btn" data-action="advance" data-id="${esc(g.id)}" data-status="${esc(g.status)}" title="Avanzar estado">↻</button>
        <button class="icon-btn" data-action="copy" data-guide="${esc(g.guide)}" title="Copiar guía">⧉</button>
        <button class="icon-btn danger-icon" data-action="delete" data-id="${esc(g.id)}" title="Eliminar">⌫</button>
      </div>
    </article>`).join("");
}

async function render() {
  const list = document.getElementById("guide-list");
  try {
    const data = await api();
    allShipments = data.shipments || [];
    updateStats(allShipments);
    renderList();
  } catch (error) {
    const message = String(error?.message || "Error");
    const isAuth = error instanceof AuthError;
    list.innerHTML = '<div class="empty">' + (isAuth
      ? 'Acceso rechazado (401). Configura nuevamente el acceso del panel.'
      : 'No se pudieron cargar las guías: ' + message.replace(/[<>]/g, '')) + '</div>';
    document.getElementById("stat-total").textContent = "!";
    document.getElementById("stat-route").textContent = "!";
    document.getElementById("stat-delivered").textContent = "!";
    document.getElementById("stat-pending").textContent = "!";
  }
}

function nextStatus(current) {
  const flow = ["Guía creada","Recogido","En centro logístico","En tránsito","En reparto","Entregado"];
  const i = flow.indexOf(current);
  if (i === -1) return "Guía creada";
  return flow[Math.min(i + 1, flow.length - 1)];
}

function showLogin(message = "") {
  const gate = document.getElementById("admin-login-gate");
  const error = document.getElementById("admin-login-error");
  gate.classList.add("show");
  gate.setAttribute("aria-hidden", "false");
  document.body.classList.add("admin-locked");
  error.textContent = message;
  document.getElementById("admin-password").value = "";
}

function hideLogin() {
  const gate = document.getElementById("admin-login-gate");
  gate.classList.remove("show");
  gate.setAttribute("aria-hidden", "true");
  document.body.classList.remove("admin-locked");
  document.getElementById("admin-login-error").textContent = "";
}

async function validateStoredAccess() {
  try {
    const response = await fetch("/api/admin/session", { credentials: "same-origin", cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.authenticated) {
      hideLogin();
      return true;
    }
  } catch {}
  showLogin();
  return false;
}

async function logout() {
  try {
    await fetch("/api/admin/session", { method: "DELETE", credentials: "same-origin" });
  } catch {}
  allShipments = [];
  document.getElementById("guide-list").innerHTML = "";
  document.getElementById("gmail-connection").hidden = true;
  showLogin();
}

document.getElementById("logout-btn").addEventListener("click", logout);
document.getElementById("logout-secondary-btn").addEventListener("click", logout);

document.getElementById("recover-guides-btn").addEventListener("click", async () => {
  const button = document.getElementById("recover-guides-btn");
  const status = document.getElementById("recovery-status");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Recuperando…";
  status.className = "recovery-status working";
  status.textContent = "Buscando la base histórica y preparando la importación…";
  try {
    const data = await api("POST", null, "?recover=legacy");
    const amount = data.shipments_imported ?? data.found ?? 0;
    status.className = "recovery-status success";
    status.textContent = `Recuperación completada: ${amount} guías recuperadas.`;
    notify(`Recuperadas ${amount} guías`);
    await render();
  } catch (error) {
    status.className = "recovery-status error";
    status.textContent = "No se pudo completar la recuperación: " + String(error.message || error);
    notify(error.message);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
});

document.getElementById("admin-login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector("button[type=submit]");
  const username = document.getElementById("admin-username").value.trim();
  const password = document.getElementById("admin-password").value;
  submit.disabled = true;
  try {
    const response = await fetch("/api/admin/session", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showLogin(response.status === 401 ? "Usuario o contraseña incorrectos." : (data.error || "No se pudo iniciar sesión."));
      return;
    }
    hideLogin();
    await render();
    initGmail();
  } catch {
    showLogin("No se pudo conectar con el servidor.");
  } finally {
    submit.disabled = false;
  }
});

document.getElementById("new-guide-btn").addEventListener("click", () => {
  document.getElementById("new-guide-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  document.getElementById("customer_name").focus({ preventScroll: true });
});

document.getElementById("customer_email").addEventListener("input", (event) => event.target.setCustomValidity(""));

document.getElementById("guide-search").addEventListener("input", (event) => {
  searchQuery = event.target.value || "";
  renderList();
});

document.querySelectorAll(".filter-chip").forEach(button => {
  button.addEventListener("click", () => {
    activeFilter = button.dataset.filter;
    document.querySelectorAll(".filter-chip").forEach(item => item.classList.toggle("active", item === button));
    renderList();
  });
});

document.getElementById("generate-btn").addEventListener("click", () => {
  const y = colombiaYear();
  const n = Math.floor(100000 + Math.random() * 900000);
  document.getElementById("guide").value = `FG-${y}-${n}`;
});

document.getElementById("guide-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form).entries());
  values.guide = String(values.guide || "").trim().toUpperCase();
  values.responsible = "Administración FOX GAMER";

  const emailInput = document.getElementById("customer_email");
  const email = String(values.customer_email || "").trim();
  emailInput.setCustomValidity("");
  const local = email.split("@")[0];
  if (email && (email.length > 254 || !EMAIL_RE.test(email) || local.startsWith(".") || local.endsWith(".") || local.includes(".."))) {
    emailInput.setCustomValidity("Correo no válido");
    notify("Correo del cliente no válido. Revísalo o déjalo vacío.");
    emailInput.focus();
    return;
  }
  if (email) values.customer_email = email;
  else delete values.customer_email;

  try {
    await api("POST", values);
    form.reset();
    notify("Guía guardada");
    await render();
  } catch (error) {
    notify(error.message);
  }
});

document.getElementById("guide-list").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  try {
    if (button.dataset.action === "advance") {
      await api("PATCH", {
        id: button.dataset.id,
        status: nextStatus(button.dataset.status),
        responsible: "Administración FOX GAMER"
      });
      notify("Estado actualizado");
      render();
    }
    if (button.dataset.action === "copy") {
      await navigator.clipboard.writeText(button.dataset.guide);
      notify("Número de guía copiado");
    }
    if (button.dataset.action === "delete") {
      if (!confirm("¿Eliminar esta guía?")) return;
      await api("DELETE", { id: button.dataset.id });
      notify("Guía eliminada");
      render();
    }
  } catch (error) {
    notify(error.message);
  }
});

// ---------------------------------------------------------------------------
// Gmail connection (only shown after the admin session is confirmed)
// ---------------------------------------------------------------------------

const GMAIL_RESULTS = {
  cancelado: ["Conexión cancelada: no se concedió el permiso en Google.", "warn"],
  estado_invalido: ["La solicitud de conexión no es válida, ya se usó o expiró. Pulsa «Conectar Gmail» de nuevo.", "error"],
  sin_codigo: ["Google no devolvió un código de autorización. Pulsa «Conectar Gmail» de nuevo.", "error"],
  solo_produccion: ["La conexión con Gmail solo está disponible en el panel de producción.", "warn"],
  sin_configurar: ["Falta configurar el cliente OAuth de Google en el servidor.", "error"],
  error: ["Google devolvió un error. Pulsa «Conectar Gmail» de nuevo.", "error"]
};

const GMAIL_STATES = {
  active: ["Gmail conectado con la cuenta remitente configurada.", "ok"],
  none: ["Gmail aún no está conectado. Los avisos no se envían hasta conectarlo.", "warn"],
  needs_reconnect: ["Google retiró o rechazó el acceso. Vuelve a conectar Gmail.", "error"],
  account_mismatch: ["La conexión guardada es de otra cuenta distinta al remitente configurado. Vuelve a conectar Gmail con la cuenta correcta.", "error"],
  unreadable: ["La conexión guardada no se puede usar (la clave del servidor cambió). Vuelve a conectar Gmail.", "error"],
  unavailable: ["No se pudo consultar la conexión en este momento.", "warn"]
};

function setGmailStatus(text, tone = "") {
  const el = document.getElementById("gmail-status");
  el.textContent = text;
  el.className = "gmail-status" + (tone ? " " + tone : "");
}

async function refreshGmailStatus(note) {
  const box = document.getElementById("gmail-connection");
  const button = document.getElementById("gmail-connect-btn");
  box.hidden = false;
  try {
    const response = await fetch("/api/admin/gmail/status", { credentials: "same-origin", cache: "no-store" });
    if (response.status === 401) { box.hidden = true; return; }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error();
    if (!data.production) {
      button.disabled = true;
      setGmailStatus("Vista previa: la conexión con Gmail y los envíos reales solo funcionan en https://entregasfoxgamer.co/admin.", "warn");
      return;
    }
    if (!data.configured) {
      button.disabled = true;
      setGmailStatus("Falta configurar en el servidor GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET y SHIPMENT_EMAIL_FROM.", "error");
      return;
    }
    button.disabled = false;
    const [text, tone] = GMAIL_STATES[data.connection] || GMAIL_STATES.unavailable;
    const extra = data.connection === "active" && !data.sending_enabled ? " Los envíos están desactivados (EMAIL_NOTIFICATIONS_ENABLED)." : "";
    button.textContent = data.connection === "active" ? "Volver a conectar Gmail" : "Conectar Gmail";
    setGmailStatus((note ? note + " " : "") + text + extra, note && tone === "ok" ? "ok" : tone);
  } catch {
    button.disabled = true;
    setGmailStatus("No se pudo consultar el estado de Gmail.", "warn");
  }
}

async function finishGmailIfReturning() {
  const params = new URLSearchParams(location.search);
  const result = params.get("gmail");
  if (!result) return null;
  history.replaceState(null, "", location.pathname + location.hash);
  if (result !== "finalizar") {
    const [text, tone] = GMAIL_RESULTS[result] || GMAIL_RESULTS.error;
    setGmailStatus(text, tone);
    notify(text);
    return text;
  }
  setGmailStatus("Finalizando la conexión con Gmail…");
  try {
    const response = await fetch("/api/admin/gmail/finish", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    const text = response.ok ? "Gmail quedó conectado." : (data.error || "No se pudo completar la conexión con Gmail.");
    notify(text);
    return response.ok ? null : text;
  } catch {
    return "No se pudo completar la conexión con Gmail.";
  }
}

document.getElementById("gmail-connect-btn").addEventListener("click", async () => {
  const button = document.getElementById("gmail-connect-btn");
  button.disabled = true;
  setGmailStatus("Preparando la conexión segura con Google…");
  try {
    const response = await fetch("/api/admin/gmail/connect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) { showLogin("Tu sesión expiró. Inicia sesión nuevamente."); return; }
    if (!response.ok || typeof data.url !== "string" || !data.url.startsWith("https://accounts.google.com/")) {
      throw new Error(data.error || "No se pudo iniciar la conexión con Gmail.");
    }
    location.assign(data.url);
  } catch (error) {
    setGmailStatus(String(error.message || error), "error");
    button.disabled = false;
  }
});

async function initGmail() {
  const problem = await finishGmailIfReturning();
  await refreshGmailStatus();
  if (problem) setGmailStatus(problem, "error");
}

updateColombiaClock();
setInterval(updateColombiaClock, 1000);
validateStoredAccess().then((ok) => {
  if (ok) { render(); initGmail(); }
});