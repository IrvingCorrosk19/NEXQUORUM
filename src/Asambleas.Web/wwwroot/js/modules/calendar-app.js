import { api } from "./api.js";
import { me, hasPermission } from "./auth.js";
import { applyAvatarElement, avatarCacheBust } from "./avatar-ui.js?v=own11";
import { isOwnerPortalUser } from "./roles.js?v=rbac2";
import { escapeHtml, qs, showToast } from "./ui.js";
import { showPageError } from "./app-feedback.js";
import { bootIaPage } from "./ia-page.js?v=nav1";
import { iconSvg } from "./tabler-icons.js?v=idn2";
import { mountIaShell, phHref } from "./ia-nav.js?v=nav1";
import { writeIaContext } from "./ia-context.js";
import { startHybridShell } from "./hybrid-router.js?v=pres1";
import { runWithButton } from "./loading.js";
import { bindSheetViewport, createQueryGuard, rememberOpener, restoreOpener, trapFocus, wireSheetKeyboard, lockPageScroll, applyTestHooks } from "./query-guard.js?v=polish9b";
import { assemblyLabel } from "./assembly-labels.js";
import {
  fillTimeSelect,
  phLocalToUtcIso,
  utcIsoToPhLocalParts,
  suggestTitle,
  formatHumanRange,
  modalityLabel
} from "./schedule-time.js";

const state = {
  user: null,
  view: matchMedia("(max-width: 768px)").matches ? "agenda" : "month",
  cursor: startOfMonth(new Date()),
  events: [],
  selected: null,
  phId: null,
  schedulablePhs: [],
  scheduleDirty: false,
  scheduleSubmitting: false,
  titleTouched: false,
  editingAssemblyId: null,
  ui: "idle",
  phName: null,
  mounted: false
};

const query = createQueryGuard();
const bannerQuery = createQueryGuard();
const eventQuery = createQueryGuard();
let eventUntrap = null;
let eventUnbind = null;
let eventOpener = null;
let lastScheduleOpener = null;
let scheduleUnbindViewport = null;
let scheduleUntrap = null;
let scheduleUnbindKeyboard = null;
let chromeAbort = null;

function startOfMonth(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function addMonths(d, n) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
}

function startOfWeek(d) {
  const day = d.getUTCDay();
  const diff = (day + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diff));
}

function toLocalInputValue(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInputValue(v) {
  return new Date(v).toISOString();
}

function formatInTz(iso, timeZone) {
  try {
    return new Intl.DateTimeFormat("es-PA", {
      timeZone: timeZone || undefined,
      dateStyle: "full",
      timeStyle: "short"
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString("es-PA");
  }
}

function timeShort(iso, timeZone) {
  try {
    return new Intl.DateTimeFormat("es-PA", {
      timeZone: timeZone || undefined,
      hour: "2-digit",
      minute: "2-digit"
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleTimeString("es-PA", { hour: "2-digit", minute: "2-digit" });
  }
}

function announceCalendar(msg) {
  const el = qs("#calendar-status");
  if (!el) return;
  el.textContent = "";
  requestAnimationFrame(() => {
    el.textContent = msg || "";
  });
}

function calendarSkeletonHtml() {
  const cell = '<div class="cal-skel-cell"></div>';
  const row = cell.repeat(7);
  return `<div class="cal-skel" aria-hidden="true"><div class="cal-skel-grid">${row.repeat(5)}</div></div>`;
}

function setCalendarUi(next, { message, keepGrid = false } = {}) {
  state.ui = next;
  const err = qs("#calendar-error");
  const root = qs("#calendar-root");
  if (err) err.hidden = next !== "error";
  if (root) {
    root.classList.toggle("is-busy", next === "filtering");
    root.setAttribute("aria-busy", next === "loading" || next === "filtering" ? "true" : "false");
    if (next === "loading" && !keepGrid) root.innerHTML = calendarSkeletonHtml();
  }
  if (next === "loading") announceCalendar(message || "Cargando calendario");
  if (next === "error") announceCalendar(message || "No se pudo cargar el calendario");
}

function setLoading(on, msg) {
  if (on) announceCalendar(msg || "Cargando…");
}

function showError(message) {
  if (message) showPageError(message);
}

function rangeForView() {
  const c = state.cursor;
  if (state.view === "week") {
    const from = startOfWeek(c);
    const to = new Date(from);
    to.setUTCDate(to.getUTCDate() + 7);
    return { from: from.toISOString(), to: to.toISOString(), label: `Semana del ${from.toLocaleDateString("es-PA")}` };
  }
  if (state.view === "agenda" || state.view === "upcoming") {
    const from = new Date();
    if (state.view !== "upcoming") from.setUTCHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setUTCDate(to.getUTCDate() + (state.view === "upcoming" ? 90 : 21));
    return { from: from.toISOString(), to: to.toISOString(), label: state.view === "upcoming" ? "Próximos 90 días" : "Agenda" };
  }
  const from = startOfMonth(c);
  const to = addMonths(from, 1);
  const label = new Intl.DateTimeFormat("es-PA", { month: "long", year: "numeric", timeZone: "UTC" }).format(from);
  return { from: from.toISOString(), to: to.toISOString(), label };
}

async function loadEvents() {
  saveCalendarView();
  const token = query.next();
  const phId = state.phId;
  const { from, to, label } = rangeForView();
  if (qs("#range-label")) qs("#range-label").textContent = label;
  const hadGrid = state.ui === "ready" && qs("#calendar-root") && !qs("#calendar-root .cal-skel");
  if (hadGrid) setCalendarUi("filtering");
  else {
    setCalendarUi("loading", {
      message: state.phName ? `Cargando calendario de ${state.phName}` : "Cargando calendario"
    });
  }
  try {
    await query.testHooks();
    let version = 0;
    try {
      const { getContextVersion } = await import("./ph-context.js");
      version = getContextVersion();
    } catch {
      version = 0;
    }
    const status = qs("#filter-status")?.value || "";
    const modality = qs("#filter-modality")?.value || "";
    const q = new URLSearchParams({ from, to });
    if (status) q.set("status", status);
    if (modality) q.set("modality", modality);
    if (phId) q.set("propertyHorizontalId", phId);
    const data = await api(`/api/calendar/events?${q}`);
    if (!query.isCurrent(token) || (phId && state.phId && String(phId) !== String(state.phId))) return;
    try {
      const { isCurrentVersion } = await import("./ph-context.js");
      if (version && !isCurrentVersion(version)) return;
    } catch {
      /* ignore */
    }
    state.events = data.events || [];
    render();
    setCalendarUi("ready");
  } catch (e) {
    if (!query.isCurrent(token)) return;
    const copy = qs("#calendar-error-copy");
    if (copy) copy.textContent = e.message || "No se pudo cargar el calendario.";
    setCalendarUi("error", { keepGrid: hadGrid });
    const root = qs("#calendar-root");
    if (root && hadGrid) root.classList.remove("is-busy");
  }
}

async function loadNextBanner() {
  const el = qs("#next-assembly-banner");
  if (!el) return;
  const token = bannerQuery.next();
  const phId = state.phId;
  try {
    const path = phId
      ? `/api/calendar/next?propertyHorizontalId=${encodeURIComponent(phId)}`
      : "/api/calendar/next";
    const data = await api(path);
    if (!bannerQuery.isCurrent(token) || (phId && String(state.phId) !== String(phId))) return;
    const n = data.next;
    el.hidden = false;
    if (!n) {
      el.classList.add("empty");
      el.classList.remove("has-next");
      el.innerHTML = `<p class="next-brief">No hay asambleas próximas en este período.</p>`;
      return;
    }
    el.classList.remove("empty");
    el.classList.add("has-next");
    const when = formatInTz(n.scheduledAtUtc, n.timeZoneId);
    const past = n.scheduledAtUtc && new Date(n.scheduledAtUtc).getTime() < Date.now() - 60000;
    const live = ["InProgress", "Paused", "CheckIn"].includes(n.status);
    const label = live ? (past ? "Sesión abierta:" : "En curso:") : past ? "Fecha vencida:" : "Próxima:";
    el.innerHTML = `<p class="next-brief"><strong>${label}</strong> ${escapeHtml(n.title)} · ${escapeHtml(when)} · <a href="/dashboard.html?assemblyId=${n.assemblyId}">Ver</a></p>`;
  } catch {
    if (!bannerQuery.isCurrent(token)) return;
    el.classList.add("empty");
    el.innerHTML = `<p class="next-brief">No se pudo cargar la próxima asamblea.</p>`;
  }
}

function eventsOnDay(dayUtc) {
  const ymd = utcDayYmd(dayUtc);
  return state.events.filter((e) => {
    try {
      const parts = utcIsoToPhLocalParts(e.scheduledAtUtc, e.timeZoneId || "America/Panama");
      return parts.date === ymd;
    } catch {
      const t = new Date(e.scheduledAtUtc).getTime();
      const start = Date.UTC(dayUtc.getUTCFullYear(), dayUtc.getUTCMonth(), dayUtc.getUTCDate());
      return t >= start && t < start + 86400000;
    }
  });
}

function panamaTodayYmd(date = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Panama",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(date);
  } catch {
    return utcDayYmd(date);
  }
}

function utcDayYmd(day) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
}

function formatScheduleDateLabel(ymd) {
  if (!ymd) return "";
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  return new Intl.DateTimeFormat("es-PA", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  }).format(dt);
}

function setScheduleLede(prefillDateYmd) {
  const lede = qs("#schedule-lede");
  if (!lede) return;
  const phName =
    state.schedulablePhs.find((p) => p.id === (qs("#sched-ph")?.value || state.phId))?.name ||
    "tu propiedad horizontal";
  if (prefillDateYmd) {
    lede.textContent = `${formatScheduleDateLabel(prefillDateYmd)} · ${phName}`;
  } else {
    lede.textContent = `Programa una nueva sesión para ${phName}.`;
  }
}

function renderMonth() {
  const root = qs("#calendar-root");
  const monthStart = startOfMonth(state.cursor);
  const gridStart = startOfWeek(monthStart);
  const canSchedule = canScheduleAssemblies(state.user);
  const dows = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
  let html = dows.map((d) => `<div class="cal-dow">${d}</div>`).join("");
  for (let i = 0; i < 42; i++) {
    const day = new Date(gridStart);
    day.setUTCDate(gridStart.getUTCDate() + i);
    const outside = day.getUTCMonth() !== monthStart.getUTCMonth();
    const isToday = utcDayYmd(day) === panamaTodayYmd();
    const items = eventsOnDay(day);
    const ymd = utcDayYmd(day);
    const schedulable = canSchedule && !outside;
    html += `<div class="cal-day ${outside ? "is-outside" : ""} ${isToday ? "is-today" : ""} ${schedulable ? "is-schedulable" : ""}"${
      schedulable ? ` data-schedule-date="${ymd}" role="button" tabindex="0" aria-label="Nueva asamblea el ${formatScheduleDateLabel(ymd)}"` : ""
    }>
      <div class="cal-day-num">${day.getUTCDate()}</div>
      ${schedulable ? `<span class="cal-day-hint" aria-hidden="true">+ Nueva</span>` : ""}
      ${items
        .map(
          (e) => `<button type="button" class="cal-chip" data-id="${e.assemblyId}" aria-label="Abrir detalle de ${escapeHtml(e.title)}">
        <span class="t">${escapeHtml(timeShort(e.scheduledAtUtc, e.timeZoneId))} · ${escapeHtml(e.title)}</span>
        <span class="s">${escapeHtml(e.propertyHorizontalName)} · Abrir</span>
      </button>`
        )
        .join("")}
    </div>`;
  }
  root.innerHTML = `<div class="cal-month">${html}</div>${renderAgendaFallback()}`;
  root.dataset.view = "month";
  wireChips(root);
  wireDayScheduling(root);
}

function renderWeek() {
  const root = qs("#calendar-root");
  const from = startOfWeek(state.cursor);
  const canSchedule = canScheduleAssemblies(state.user);
  let html = "";
  for (let i = 0; i < 7; i++) {
    const day = new Date(from);
    day.setUTCDate(from.getUTCDate() + i);
    const items = eventsOnDay(day);
    const ymd = utcDayYmd(day);
    const todayClass = ymd === panamaTodayYmd() ? " is-today" : "";
    html += `<div class="cal-week-col${todayClass} ${canSchedule ? "is-schedulable" : ""}"${
      canSchedule
        ? ` data-schedule-date="${ymd}" role="button" tabindex="0" aria-label="Nueva asamblea el ${formatScheduleDateLabel(ymd)}"`
        : ""
    }>
      <strong>${day.toLocaleDateString("es-PA", { weekday: "short", day: "numeric", timeZone: "UTC" })}</strong>
      ${items
        .map(
          (e) => `<button type="button" class="cal-chip" data-id="${e.assemblyId}" style="margin-top:0.35rem" aria-label="Abrir detalle de ${escapeHtml(e.title)}">
        <span class="t">${escapeHtml(timeShort(e.scheduledAtUtc, e.timeZoneId))} · Abrir</span>
        <span class="s">${escapeHtml(e.title)}</span>
      </button>`
        )
        .join("") || `<p class="muted" style="margin-top:0.5rem;font-size:0.85rem">Sin eventos</p>`}
    </div>`;
  }
  root.innerHTML = `<div class="cal-week">${html}</div>${renderAgendaFallback()}`;
  root.dataset.view = "week";
  wireChips(root);
  wireDayScheduling(root);
}

function renderAgendaFallback() {
  return `<div class="cal-agenda cal-agenda-mobile" hidden></div>`;
}

function renderAgenda() {
  const root = qs("#calendar-root");
  const sorted = [...state.events].sort((a, b) => new Date(a.scheduledAtUtc) - new Date(b.scheduledAtUtc));
  if (!sorted.length) {
    root.innerHTML = emptyState();
    return;
  }
  const groups = new Map();
  for (const e of sorted) {
    const key = new Date(e.scheduledAtUtc).toLocaleDateString("es-PA", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: e.timeZoneId || undefined
    });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  let html = `<div class="cal-agenda">`;
  for (const [day, items] of groups) {
    html += `<section class="cal-agenda-group"><h3>${escapeHtml(day)}</h3>`;
    for (const e of items) {
      html += `<article class="cal-agenda-item" tabindex="0" role="button" data-id="${e.assemblyId}" aria-label="Abrir detalle de ${escapeHtml(e.title)}">
        <div class="time">${escapeHtml(timeShort(e.scheduledAtUtc, e.timeZoneId))}</div>
        <div>
          <strong>${escapeHtml(e.title)}</strong>
          <div class="muted">${escapeHtml(e.propertyHorizontalName)} · ${escapeHtml(e.modality)}</div>
          ${repeatsStatus(e.countdownLabel, assemblyLabel(e.calendarStatus)) ? "" : `<div class="muted">${escapeHtml(e.countdownLabel || "")}</div>`}
          <span class="cal-open">Abrir</span>
        </div>
        <span class="status-pill ${escapeHtml(e.calendarStatus)}">${escapeHtml(assemblyLabel(e.calendarStatus))}</span>
      </article>`;
    }
    html += `</section>`;
  }
  html += `</div>`;
  root.innerHTML = html;
  root.dataset.view = state.view;
  wireChips(root);
}

function emptyState() {
  const canSchedule = canScheduleAssemblies(state.user);
  return `<div class="calendar-empty empty">
    <div class="empty-icon">${iconSvg("calendar", 28)}</div>
    <p class="empty-title">No hay asambleas programadas</p>
    <p class="empty-subtitle text-secondary">Cuando programes una sesión, aparecerá en este calendario.</p>
    ${canSchedule ? `<button type="button" class="btn btn-primary" id="empty-schedule">Nueva asamblea</button>` : ""}
  </div>`;
}

function wireChips(root) {
  root.querySelectorAll("[data-id]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openEvent(el.getAttribute("data-id"));
    });
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        ev.stopPropagation();
        openEvent(el.getAttribute("data-id"));
      }
    });
  });
  qs("#empty-schedule")?.addEventListener("click", () => openPreparation());
}

function wireDayScheduling(root) {
  if (!canScheduleAssemblies(state.user)) return;
  root.querySelectorAll("[data-schedule-date]").forEach((cell) => {
    const open = (ev) => {
      if (ev.target.closest("[data-id]")) return;
      const dateYmd = cell.getAttribute("data-schedule-date");
      if (!dateYmd) return;
      openScheduleDialog({ dateYmd });
    };
    cell.addEventListener("click", open);
    cell.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        if (ev.target.closest("[data-id]")) return;
        ev.preventDefault();
        open(ev);
      }
    });
  });
}

function render() {
  if (state.view === "month") renderMonth();
  else if (state.view === "week") renderWeek();
  else renderAgenda();
}

async function openEvent(id) {
  const token = eventQuery.next();
  const drawer = qs("#event-drawer");
  eventOpener = rememberOpener();
  if (drawer && drawer.parentElement !== document.body) document.body.appendChild(drawer);
  if (drawer) {
    qs("#drawer-title").textContent = "Evento";
    qs("#drawer-status").textContent = "Cargando";
    qs("#drawer-body").innerHTML = `<p class="muted">Cargando resumen…</p>`;
    qs("#drawer-actions").innerHTML = `<button type="button" class="btn btn-secondary" id="drawer-close-load">Cerrar</button>`;
    qs("#drawer-close-load")?.addEventListener("click", closeDrawer);
    lockPageScroll(true);
    if (typeof drawer.showModal === "function") {
      if (!drawer.open) drawer.showModal();
    } else {
      drawer.hidden = false;
    }
    bindSheetViewport(drawer);
    eventUntrap?.();
    eventUnbind?.();
    eventUntrap = trapFocus(drawer);
    eventUnbind = wireSheetKeyboard(drawer);
    qs("#drawer-title")?.focus?.({ preventScroll: true });
  }
  setLoading(true, "Cargando detalle…");
  try {
    await applyTestHooks();
    const ev = await api(`/api/calendar/events/${id}`);
    if (!eventQuery.isCurrent(token)) return;
    state.selected = ev;
    qs("#drawer-status").innerHTML = `<span class="status-pill ${escapeHtml(ev.calendarStatus)}">${escapeHtml(assemblyLabel(ev.calendarStatus))}</span>`;
    qs("#drawer-title").textContent = ev.title;
    qs("#drawer-body").innerHTML = `
      <div><strong>${escapeHtml(ev.propertyHorizontalName)}</strong></div>
      <div>${escapeHtml(formatInTz(ev.scheduledAtUtc, ev.timeZoneId))}</div>
      <div>Modalidad: <strong>${escapeHtml(ev.modality)}</strong></div>
      ${repeatsStatus(assemblyLabel(ev.status), assemblyLabel(ev.calendarStatus)) && !(ev.wasRescheduled && ev.calendarStatus !== "RESCHEDULED") ? "" : `<div>Estado: <strong>${escapeHtml(assemblyLabel(ev.status))}</strong>${ev.wasRescheduled && ev.calendarStatus !== "RESCHEDULED" ? " · Reprogramada" : ""}</div>`}
      <div>Convocatoria: <strong>${escapeHtml(assemblyLabel(ev.convocationStatus || "Pendiente"))}</strong></div>
      <div>Confirmados: <strong>${ev.confirmedCount}</strong> / ${ev.participantCount}</div>
      ${repeatsStatus(ev.countdownLabel, assemblyLabel(ev.calendarStatus)) ? "" : `<div>${escapeHtml(ev.countdownLabel || "")}</div>`}
      ${ev.locationText ? `<div>Ubicación: ${escapeHtml(ev.locationText)}</div>` : ""}`;
    const actions = [];
    actions.push(`<a class="btn btn-secondary" href="/dashboard.html?assemblyId=${ev.assemblyId}">Ver asamblea</a>`);
    if (!isOwnerPortalUser(state.user) && hasPermission(state.user, "communications:view")) {
      actions.push(preparationLink(ev));
    }
    if (ev.canJoin) {
      const live = ev.calendarStatus === "LIVE";
      actions.push(`<a class="btn btn-primary" href="/assembly.html?assemblyId=${ev.assemblyId}">${live ? "Entrar ahora" : "Entrar"}</a>`);
    }
    if (ev.canEdit && canScheduleAssemblies(state.user)) {
      actions.push(`<button type="button" class="btn btn-ghost" id="act-edit">Editar</button>`);
    }
    if (ev.canReschedule && canScheduleAssemblies(state.user)) {
      actions.push(`<button type="button" class="btn btn-ghost" id="act-reschedule">Reagendar</button>`);
    }
    if (ev.canCancel && hasPermission(state.user, "assembly:cancel") && !isOwnerPortalUser(state.user)) {
      actions.push(`<button type="button" class="btn btn-danger" id="act-cancel">Cancelar asamblea</button>`);
    }
    actions.push(`<a class="btn btn-ghost" href="/api/assemblies/${ev.assemblyId}/calendar.ics" download>Descargar .ics</a>`);
    actions.push(`<button type="button" class="btn btn-ghost" id="act-links">Añadir al calendario</button>`);
    qs("#drawer-actions").innerHTML = actions.join("");
    if (drawer && typeof drawer.showModal === "function") {
      if (!drawer.open) drawer.showModal();
    } else if (drawer) {
      drawer.hidden = false;
      drawer.setAttribute("aria-hidden", "false");
    }
    qs("#act-edit")?.addEventListener("click", () => openEditDialog(ev));
    qs("#act-reschedule")?.addEventListener("click", () => openReschedule(ev));
    qs("#act-cancel")?.addEventListener("click", () => openCancel(ev));
    qs("#act-links")?.addEventListener("click", async () => {
      try {
        const links = await api(`/api/assemblies/${ev.assemblyId}/calendar-links`);
        const lobbyUrl = `${location.origin}/assembly.html?assemblyId=${ev.assemblyId}`;
        const panel = document.createElement("div");
        panel.className = "calendar-link-sheet";
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-label", "Añadir al calendario");
        panel.innerHTML = `
          <div class="calendar-link-sheet__card">
            <h3>Añadir al calendario</h3>
            <p class="muted">Si Google Calendar no abre (DNS/red), use <strong>Descargar .ics</strong> o copie el enlace del lobby.</p>
            <div class="cluster">
              <a class="btn btn-secondary" href="${escapeHtml(links.googleCalendarUrl)}" target="_blank" rel="noopener">Google Calendar</a>
              <a class="btn btn-secondary" href="${escapeHtml(links.outlookCalendarUrl)}" target="_blank" rel="noopener">Outlook</a>
              <a class="btn btn-primary" href="${escapeHtml(links.icsDownloadPath)}" download>Descargar .ics</a>
              <button type="button" class="btn btn-ghost" data-copy-lobby>Copiar enlace lobby</button>
              <button type="button" class="btn btn-ghost" data-close-sheet>Cerrar</button>
            </div>
            <p class="muted" style="word-break:break-all;margin-top:0.75rem">${escapeHtml(lobbyUrl)}</p>
          </div>`;
        document.body.appendChild(panel);
        const close = () => panel.remove();
        panel.querySelector("[data-close-sheet]")?.addEventListener("click", close);
        panel.addEventListener("click", (e) => {
          if (e.target === panel) close();
        });
        panel.querySelector("[data-copy-lobby]")?.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(lobbyUrl);
            showToast("Enlace del lobby copiado", "success");
          } catch {
            showToast(lobbyUrl, "info");
          }
        });
      } catch (err) {
        showToast(err.message || "No se pudieron obtener enlaces de calendario", "error");
      }
    });
  } catch (e) {
    if (!eventQuery.isCurrent(token)) return;
    qs("#drawer-status").textContent = "No disponible";
    qs("#drawer-title").textContent = "Evento no encontrado";
    qs("#drawer-body").innerHTML = `<p style="margin:0">Este evento ya no está en el calendario o no se pudo cargar. Cierra para volver a la vista.</p>`;
    qs("#drawer-actions").innerHTML = `<button type="button" class="btn btn-primary" id="drawer-close-missing">Volver al calendario</button>`;
    qs("#drawer-close-missing")?.addEventListener("click", closeDrawer);
    showToast(e.message || "No se pudo abrir el evento", "error");
  } finally {
    if (eventQuery.isCurrent(token)) setLoading(false);
  }
}

function closeDrawer() {
  const drawer = qs("#event-drawer");
  eventUntrap?.();
  eventUnbind?.();
  eventUntrap = null;
  eventUnbind = null;
  if (drawer?.open) drawer.close();
  else if (drawer) {
    drawer.hidden = true;
    drawer.setAttribute("aria-hidden", "true");
    lockPageScroll(false);
  }
  restoreOpener(eventOpener);
  eventOpener = null;
  state.selected = null;
}

function openDialog(id) {
  const el = qs(`#${id}`);
  if (!el) return;
  el.hidden = false;
  if (id === "schedule-dialog") {
    lastScheduleOpener = rememberOpener();
    const sheet = el.querySelector(".schedule-sheet") || el;
    scheduleUnbindViewport?.();
    scheduleUntrap?.();
    scheduleUnbindKeyboard?.();
    scheduleUnbindViewport = bindSheetViewport(sheet);
    scheduleUntrap = trapFocus(sheet);
    scheduleUnbindKeyboard = wireSheetKeyboard(sheet);
  }
}

function closeDialog(id) {
  const el = qs(`#${id}`);
  if (!el) return;
  el.hidden = true;
  if (id === "schedule-dialog") {
    scheduleUnbindViewport?.();
    scheduleUntrap?.();
    scheduleUnbindKeyboard?.();
    scheduleUnbindViewport = null;
    scheduleUntrap = null;
    scheduleUnbindKeyboard = null;
    restoreOpener(lastScheduleOpener);
  }
}

function openReschedule(ev) {
  qs("#reschedule-current").textContent = `Fecha actual: ${formatInTz(ev.scheduledAtUtc, ev.timeZoneId)}`;
  qs("#reschedule-form").dataset.assemblyId = ev.assemblyId;
  qs("#reschedule-form").dataset.timeZoneId = ev.timeZoneId || "America/Panama";
  fillTimeSelect(qs("#re-time"), "19:00");
  const parts = utcIsoToPhLocalParts(ev.scheduledAtUtc, ev.timeZoneId);
  qs("#re-date").value = parts.date;
  const reTime = qs("#re-time");
  if ([...reTime.options].some((o) => o.value === parts.time)) {
    reTime.value = parts.time;
  } else {
    const opt = document.createElement("option");
    opt.value = parts.time;
    opt.textContent = parts.time;
    opt.selected = true;
    reTime.appendChild(opt);
  }
  qs("#reschedule-impact").hidden = true;
  openDialog("reschedule-dialog");
}

function openCancel(ev) {
  qs("#cancel-form").dataset.assemblyId = ev.assemblyId;
  openDialog("cancel-dialog");
}

function clearFieldErrors() {
  ["err-ph", "err-title", "err-date", "err-time", "err-end", "err-location", "sched-form-error"].forEach((id) => {
    const el = qs(`#${id}`);
    if (el) {
      el.hidden = true;
      el.textContent = "";
    }
    const sel = FIELD_ERROR_INPUTS[id];
    if (sel) qs(sel)?.setAttribute("aria-invalid", "false");
  });
}

const FIELD_ERROR_INPUTS = {
  "err-ph": "#sched-ph",
  "err-title": "#sched-title",
  "err-date": "#sched-date",
  "err-time": "#sched-time",
  "err-end": "#sched-end-time",
  "err-location": "#sched-location"
};

function setFieldError(id, message) {
  const el = qs(`#${id}`);
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || "";
  const input = qs(FIELD_ERROR_INPUTS[id] || "");
  if (input) {
    input.setAttribute("aria-invalid", message ? "true" : "false");
  }
}

function selectedPh() {
  const id = qs("#sched-ph")?.value;
  return state.schedulablePhs.find((p) => p.id === id) || null;
}

function currentModality() {
  return qs('#schedule-form input[name="modality"]:checked')?.value || "VIRTUAL";
}

function currentKind() {
  return qs('#schedule-form input[name="assemblyKind"]:checked')?.value || "ORDINARY";
}

function syncModalityUi() {
  const m = currentModality();
  const loc = qs("#field-location");
  const virt = qs("#field-virtual-info");
  if (loc) loc.hidden = m === "VIRTUAL";
  if (virt) virt.hidden = m === "PRESENCIAL";
}

function syncDurationUi() {
  const wrap = qs("#field-end-custom");
  if (wrap) wrap.hidden = qs("#sched-duration")?.value !== "custom";
}

function syncLobbySummary() {
  const mins = qs("#sched-lobby")?.value || "30";
  const el = qs("#lobby-summary");
  if (el) el.innerHTML = `Los participantes podrán ingresar <strong>${escapeHtml(mins)} minutos</strong> antes.`;
}

function syncTitleSuggestion() {
  if (state.titleTouched) return;
  const title = qs("#sched-title");
  if (title) title.value = suggestTitle(currentKind(), qs("#sched-date")?.value);
}

function syncTzHint() {
  const ph = selectedPh();
  const hint = qs("#sched-tz-hint");
  const phHint = qs("#sched-ph-hint");
  if (hint) {
    hint.textContent = humanTzLabel(ph?.timeZoneId);
  }
  if (phHint) {
    const bits = [ph?.city, ph?.unitCount != null ? `${ph.unitCount} unidades` : null].filter(Boolean);
    phHint.textContent = bits.join(" · ");
  }
}

function humanTzLabel(timeZoneId) {
  if (!timeZoneId) return "Hora local del PH";
  if (timeZoneId === "America/Panama") return "Hora de Panamá";
  if (timeZoneId === "America/Bogota") return "Hora de Bogotá";
  return `Hora local · ${timeZoneId.replace("America/", "").replaceAll("_", " ")}`;
}

function phOptionFromRow(p, fallbackName) {
  return {
    id: p.id || p.propertyHorizontalId,
    name: p.name || fallbackName || "PH",
    timeZoneId: p.timeZoneId || "America/Panama",
    city: p.city,
    unitCount: p.unitCount,
    status: p.status
  };
}

/** When calendar is scoped to an active PH, lock create/edit to that PH. */
function applyActivePhLock({ editing = false } = {}) {
  const phSelect = qs("#sched-ph");
  if (!phSelect) return;
  const lock = editing || Boolean(state.phId);
  phSelect.disabled = lock;
  qs("#field-ph")?.classList.toggle("is-single", state.schedulablePhs.length <= 1 || lock);
}

async function loadSchedulablePhs() {
  const [memberships, list] = await Promise.all([
    api("/api/ph/memberships/mine").catch(() => []),
    api("/api/ph").catch(() => [])
  ]);
  const byId = new Map((list || []).map((p) => [p.id, p]));
  let phs = (memberships || [])
    .map((m) => {
      const full = byId.get(m.propertyHorizontalId);
      return {
        id: m.propertyHorizontalId,
        name: m.name || full?.name || "PH",
        timeZoneId: full?.timeZoneId || "America/Panama",
        city: full?.city,
        unitCount: full?.unitCount,
        status: full?.status
      };
    })
    .filter((p) => p.status !== "Inactive");

  if (!phs.length && list?.length) {
    phs = list
      .filter((p) => p.status !== "Inactive")
      .map((p) => phOptionFromRow(p));
  }

  // Active PH may be outside memberships (platform admin / claimed context).
  // Always expose it so scheduling inherits the calendar scope — never another PH.
  if (state.phId && !phs.some((p) => String(p.id) === String(state.phId))) {
    const full = byId.get(state.phId);
    if (full && full.status !== "Inactive") {
      phs.unshift(phOptionFromRow(full, state.phName));
    } else if (!full || full.status !== "Inactive") {
      phs.unshift({
        id: state.phId,
        name: state.phName || "PH activo",
        timeZoneId: "America/Panama",
        city: null,
        unitCount: null,
        status: "Active"
      });
    }
  }

  state.schedulablePhs = phs;
  const select = qs("#sched-ph");
  if (!select) return;
  if (!phs.length) {
    select.innerHTML = `<option value="">No hay propiedades disponibles</option>`;
    return;
  }
  const preferred = state.phId && phs.some((p) => String(p.id) === String(state.phId)) ? state.phId : phs[0].id;
  select.innerHTML = phs
    .map((p) => `<option value="${p.id}" ${String(p.id) === String(preferred) ? "selected" : ""}>${escapeHtml(p.name)}</option>`)
    .join("");
  select.value = preferred;
  applyActivePhLock({ editing: Boolean(state.editingAssemblyId) });
  syncTzHint();
}

function resetScheduleForm() {
  const f = qs("#schedule-form");
  if (!f) return;
  f.reset();
  state.titleTouched = false;
  state.scheduleDirty = false;
  state.scheduleSubmitting = false;
  state.editingAssemblyId = null;
  clearFieldErrors();
  fillTimeSelect(qs("#sched-time"), "19:00");
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const pad = (n) => String(n).padStart(2, "0");
  qs("#sched-date").value = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
  if (state.schedulablePhs.length) {
    const preferred =
      state.phId && state.schedulablePhs.some((p) => String(p.id) === String(state.phId))
        ? state.phId
        : state.schedulablePhs[0].id;
    qs("#sched-ph").value = preferred;
  }
  qs("#sched-duration").value = "120";
  qs("#sched-lobby").value = "30";
  qs("#schedule-title").textContent = "Nueva asamblea";
  qs("#btn-create-assembly").textContent = "Crear asamblea";
  applyActivePhLock({ editing: false });
  syncModalityUi();
  syncDurationUi();
  syncLobbySummary();
  syncTitleSuggestion();
  syncTzHint();
  setScheduleLede(null);
  const btn = qs("#btn-create-assembly");
  if (btn) btn.disabled = false;
}

/**
 * Opens the shared Nueva asamblea modal.
 * @param {{ dateYmd?: string, timeHm?: string } | null} [prefill]
 */
async function openScheduleDialog(prefill = null) {
  clearFieldErrors();
  await loadSchedulablePhs();
  resetScheduleForm();
  if (prefill?.dateYmd) {
    qs("#sched-date").value = prefill.dateYmd;
  }
  if (prefill?.timeHm) {
    fillTimeSelect(qs("#sched-time"), prefill.timeHm);
  }
  setScheduleLede(prefill?.dateYmd || null);
  syncTitleSuggestion();
  openDialog("schedule-dialog");
  qs("#sched-title")?.focus();
}

async function openEditDialog(ev) {
  clearFieldErrors();
  await loadSchedulablePhs();
  resetScheduleForm();
  state.editingAssemblyId = ev.assemblyId;
  state.titleTouched = true;
  qs("#schedule-title").textContent = "Editar asamblea";
  qs("#btn-create-assembly").textContent = "Guardar cambios";
  const phSelect = qs("#sched-ph");
  if (phSelect) {
    phSelect.value = ev.propertyHorizontalId;
  }
  applyActivePhLock({ editing: true });
  qs("#sched-title").value = ev.title || "";
  const kind = (ev.assemblyKind || "ORDINARY").toUpperCase();
  const kindRadio = qs(`#schedule-form input[name="assemblyKind"][value="${kind}"]`);
  if (kindRadio) kindRadio.checked = true;
  const modality = (ev.modality || "VIRTUAL").toUpperCase();
  const modRadio = qs(`#schedule-form input[name="modality"][value="${modality}"]`);
  if (modRadio) modRadio.checked = true;
  const parts = utcIsoToPhLocalParts(ev.scheduledAtUtc, ev.timeZoneId);
  qs("#sched-date").value = parts.date;
  fillTimeSelect(qs("#sched-time"), parts.time);
  const startMs = new Date(ev.scheduledAtUtc).getTime();
  const endMs = new Date(ev.estimatedEndAtUtc || startMs + 2 * 3600000).getTime();
  const mins = Math.round((endMs - startMs) / 60000);
  const duration = qs("#sched-duration");
  if (["30", "60", "90", "120", "180"].includes(String(mins))) {
    duration.value = String(mins);
  } else {
    duration.value = "custom";
    const endParts = utcIsoToPhLocalParts(ev.estimatedEndAtUtc, ev.timeZoneId);
    qs("#sched-end-time").value = endParts.time;
  }
  qs("#sched-location").value = ev.locationText || "";
  qs("#sched-lobby").value = String(ev.joinWindowMinutesBefore || 30);
  qs("#sched-notes").value = ev.notes || "";
  syncModalityUi();
  syncDurationUi();
  syncLobbySummary();
  syncTzHint();
  setScheduleLede(parts.date);
  openDialog("schedule-dialog");
  qs("#sched-title")?.focus();
}

function requestCloseSchedule() {
  if (!state.scheduleDirty) {
    closeDialog("schedule-dialog");
    return;
  }
  openDialog("discard-dialog");
}

function validateScheduleForm() {
  clearFieldErrors();
  let ok = true;
  if (!qs("#sched-ph")?.value) {
    setFieldError("err-ph", "Selecciona una propiedad horizontal.");
    ok = false;
  }
  if (!qs("#sched-title")?.value.trim()) {
    setFieldError("err-title", "Ingresa un nombre para continuar.");
    ok = false;
  }
  const date = qs("#sched-date")?.value;
  const time = qs("#sched-time")?.value;
  if (!date) {
    setFieldError("err-date", "Elige una fecha.");
    ok = false;
  }
  if (!time) {
    setFieldError("err-time", "Elige una hora de inicio.");
    ok = false;
  }
  const modality = currentModality();
  if ((modality === "PRESENCIAL" || modality === "HIBRIDA") && !qs("#sched-location")?.value.trim()) {
    setFieldError("err-location", "Indica el lugar de la asamblea.");
    ok = false;
  }
  const ph = selectedPh();
  if (date && time && ph) {
    const startIso = phLocalToUtcIso(date, time, ph.timeZoneId);
    if (new Date(startIso).getTime() < Date.now() - 5 * 60 * 1000) {
      setFieldError("err-date", "No se puede programar en el pasado.");
      ok = false;
    }
    if (qs("#sched-duration")?.value === "custom") {
      const endTime = qs("#sched-end-time")?.value;
      if (!endTime) {
        setFieldError("err-end", "Indica la hora de fin.");
        ok = false;
      } else if (new Date(phLocalToUtcIso(date, endTime, ph.timeZoneId)) <= new Date(startIso)) {
        setFieldError("err-end", "La hora de fin debe ser posterior al inicio.");
        ok = false;
      }
    }
  }
  return ok;
}

function buildSchedulePayload() {
  const ph = selectedPh();
  const date = qs("#sched-date").value;
  const time = qs("#sched-time").value;
  const startIso = phLocalToUtcIso(date, time, ph.timeZoneId);
  const duration = qs("#sched-duration").value;
  const endIso =
    duration === "custom"
      ? phLocalToUtcIso(date, qs("#sched-end-time").value, ph.timeZoneId)
      : new Date(new Date(startIso).getTime() + Number(duration) * 60 * 1000).toISOString();
  return {
    propertyHorizontalId: ph.id,
    title: qs("#sched-title").value.trim(),
    modality: currentModality(),
    assemblyKind: currentKind(),
    scheduledAtUtc: startIso,
    estimatedEndAtUtc: endIso,
    requiredQuorumPercent: 50,
    locationText: qs("#sched-location").value.trim() || null,
    notes: qs("#sched-notes").value.trim() || null,
    joinWindowMinutesBefore: Number(qs("#sched-lobby").value || 30),
    publishAsScheduled: true,
    clientRequestId: crypto.randomUUID?.() || `sched-${Date.now()}`
  };
}

function showScheduleSuccess(created, ph, fallbackEndIso) {
  qs("#success-title").textContent = created.title || created.Title;
  const start = created.scheduledAtUtc || created.ScheduledAtUtc;
  const end = created.estimatedEndAtUtc || created.EstimatedEndAtUtc || fallbackEndIso;
  const createdName = created.propertyHorizontalName || created.PropertyHorizontalName || ph?.name;
  const createdPhId = created.propertyHorizontalId || created.PropertyHorizontalId || ph?.id;
  qs("#success-meta").textContent = [
    formatHumanRange(start, end, ph?.timeZoneId || created.timeZoneId),
    modalityLabel(created.modality || created.Modality),
    createdName ? `Quedó creada en ${createdName}` : null
  ]
    .filter(Boolean)
    .join(" · ");
  const id = created.id || created.Id || created.assemblyId;
  qs("#success-view").href = `/ph.html?phId=${encodeURIComponent(createdPhId || "")}#assemblies`;
  qs("#success-agenda").href = `/agenda.html?assemblyId=${id}`;
  qs("#success-convocation").href = `/preparar.html?assemblyId=${id}&step=2`;
  if (qs("#success-view")) qs("#success-view").textContent = "Ver en listado del PH";
  openDialog("schedule-success-dialog");
}

const CALENDAR_VIEW_KEY = "asambleas-calendar-view";

function saveCalendarView() {
  try {
    sessionStorage.setItem(
      CALENDAR_VIEW_KEY,
      JSON.stringify({
        phId: state.phId || "",
        view: state.view,
        cursor: state.cursor?.toISOString?.() || "",
        status: qs("#filter-status")?.value || "",
        modality: qs("#filter-modality")?.value || ""
      })
    );
  } catch {
    /* storage unavailable */
  }
}

function restoreCalendarView() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CALENDAR_VIEW_KEY) || "null");
    if (!saved) return;
    if (saved.phId && state.phId && String(saved.phId) !== String(state.phId)) return;
    if (["month", "week", "agenda", "upcoming"].includes(saved.view)) state.view = saved.view;
    const cursor = saved.cursor ? new Date(saved.cursor) : null;
    if (cursor && !Number.isNaN(cursor.getTime())) state.cursor = cursor;
    if (qs("#filter-status") && saved.status != null) qs("#filter-status").value = saved.status;
    if (qs("#filter-modality") && saved.modality != null) qs("#filter-modality").value = saved.modality;
  } catch {
    /* ignore a stale snapshot */
  }
}

function repeatsStatus(countdown, statusLabel) {
  const left = String(countdown || "").trim().toLocaleLowerCase("es");
  const right = String(statusLabel || "").trim().toLocaleLowerCase("es");
  if (!left || !right) return false;
  return left === right || left === "en vivo" && right === "en vivo";
}

function wireChrome() {
  chromeAbort?.abort();
  chromeAbort = new AbortController();
  const { signal } = chromeAbort;
  document.querySelectorAll(".view-toggle [data-view]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.view = btn.dataset.view;
      document.querySelectorAll(".view-toggle [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      await loadEvents();
    });
  });
  qs("#btn-prev")?.addEventListener("click", async () => {
    if (state.view === "week") state.cursor = new Date(state.cursor.getTime() - 7 * 86400000);
    else state.cursor = addMonths(state.cursor, -1);
    await loadEvents();
  });
  qs("#btn-next")?.addEventListener("click", async () => {
    if (state.view === "week") state.cursor = new Date(state.cursor.getTime() + 7 * 86400000);
    else state.cursor = addMonths(state.cursor, 1);
    await loadEvents();
  });
  qs("#btn-today")?.addEventListener("click", async () => {
    state.cursor = startOfMonth(new Date());
    await loadEvents();
  });
  qs("#filter-status")?.addEventListener("change", () => loadEvents());
  qs("#filter-modality")?.addEventListener("change", () => loadEvents());
  qs("#drawer-close")?.addEventListener("click", closeDrawer);
  qs("#event-drawer")?.addEventListener("close", () => lockPageScroll(false));
  qs("#event-drawer")?.addEventListener("click", (e) => {
    if (e.target.id === "event-drawer") closeDrawer();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDrawer();
      if (!qs("#schedule-dialog")?.hidden) requestCloseSchedule();
      else {
        closeDialog("reschedule-dialog");
        closeDialog("cancel-dialog");
        closeDialog("schedule-success-dialog");
        closeDialog("discard-dialog");
      }
    }
  }, { signal });
  document.querySelectorAll("[data-close]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.getAttribute("data-close");
      if (id === "schedule-dialog") requestCloseSchedule();
      else closeDialog(id);
    })
  );
  qs("#btn-schedule")?.addEventListener("click", () => openPreparation());
  qs("#btn-calendar-retry")?.addEventListener("click", () => loadEvents());

  qs("#sched-ph")?.addEventListener("change", () => {
    state.scheduleDirty = true;
    syncTzHint();
  });
  qs("#sched-title")?.addEventListener("input", () => {
    state.titleTouched = true;
    state.scheduleDirty = true;
  });
  qs("#sched-date")?.addEventListener("change", () => {
    state.scheduleDirty = true;
    syncTitleSuggestion();
  });
  qs("#schedule-form")?.addEventListener("change", (e) => {
    state.scheduleDirty = true;
    if (e.target.name === "modality") syncModalityUi();
    if (e.target.name === "assemblyKind") syncTitleSuggestion();
    if (e.target.id === "sched-duration") syncDurationUi();
    if (e.target.id === "sched-lobby") syncLobbySummary();
  });
  qs("#btn-keep-editing")?.addEventListener("click", () => closeDialog("discard-dialog"));
  qs("#btn-discard-changes")?.addEventListener("click", () => {
    closeDialog("discard-dialog");
    state.scheduleDirty = false;
    closeDialog("schedule-dialog");
  });

  import("./ph-context.js")
    .then(({ setDirtyGuard }) => {
      setDirtyGuard(() =>
        state.scheduleDirty
          ? { dirty: true, message: "Hay cambios sin guardar en el formulario de asamblea." }
          : false
      );
    })
    .catch(() => {});

  qs("#schedule-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.scheduleSubmitting) return;
    if (!validateScheduleForm()) return;
    state.scheduleSubmitting = true;
    const btn = qs("#btn-create-assembly");
    if (btn) btn.disabled = true;
    const editingId = state.editingAssemblyId;
    try {
      await runWithButton(btn, editingId ? "Guardando…" : "Creando…", async () => {
        await query.testHooks();
        const body = buildSchedulePayload();
        let result;
        if (editingId) {
          result = await api(`/api/assemblies/${editingId}`, {
            method: "PUT",
            body: {
              title: body.title,
              modality: body.modality,
              assemblyKind: body.assemblyKind,
              scheduledAtUtc: body.scheduledAtUtc,
              estimatedEndAtUtc: body.estimatedEndAtUtc,
              locationText: body.locationText,
              notes: body.notes,
              joinWindowMinutesBefore: body.joinWindowMinutesBefore
            }
          });
          state.scheduleDirty = false;
          closeDialog("schedule-dialog");
          showToast({
            title: "Asamblea actualizada",
            message: "Los cambios se aplicaron al calendario.",
            variant: "success"
          });
          closeDrawer();
        } else {
          result = await api("/api/assemblies", { method: "POST", body });
          state.scheduleDirty = false;
          const createdId = result.id || result.Id || result.assemblyId;
          location.assign(`/preparar.html?assemblyId=${encodeURIComponent(createdId)}&step=2`);
          return;
        }
        await loadEvents();
        await loadNextBanner();
      });
    } catch (err) {
      const formErr = qs("#sched-form-error");
      if (formErr) {
        formErr.hidden = false;
        formErr.textContent = err.message || "No se pudo guardar la asamblea.";
      }
      showToast({
        title: "No se pudo guardar",
        message: err.message || "No se pudo guardar la asamblea",
        variant: "error",
        correlationId: err.correlationId
      });
    } finally {
      state.scheduleSubmitting = false;
    }
  });

  qs("#btn-review-impact")?.addEventListener("click", async () => {
    const f = qs("#reschedule-form");
    const id = f.dataset.assemblyId;
    const tz = f.dataset.timeZoneId || "America/Panama";
    const when = phLocalToUtcIso(f.dateLocal.value, f.timeLocal.value, tz);
    setLoading(true, "Validando disponibilidad…");
    try {
      const impact = await api(
        `/api/assemblies/${id}/reschedule/impact?newScheduledAtUtc=${encodeURIComponent(when)}`
      );
      const box = qs("#reschedule-impact");
      box.hidden = false;
      box.classList.toggle("warn", (impact.conflicts || []).length > 0);
      box.innerHTML = `
        <strong>Impacto</strong>
        <div>${impact.participantCount} participantes</div>
        <div>${impact.convocationsAffected} convocatorias afectadas</div>
        <div>${impact.pendingReminders} recordatorios pendientes</div>
        ${(impact.notes || []).map((n) => `<div>• ${escapeHtml(n)}</div>`).join("")}
        ${(impact.conflicts || [])
          .map(
            (c) =>
              `<div>⚠ Conflicto: ${escapeHtml(c.title)} ${escapeHtml(timeShort(c.scheduledAtUtc))}</div>`
          )
          .join("")}`;
    } catch (err) {
      showToast(err.message || "No se pudo calcular impacto", "error");
    } finally {
      setLoading(false);
    }
  });

  qs("#reschedule-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const tz = f.dataset.timeZoneId || "America/Panama";
    setLoading(true, "Reprogramando…");
    try {
      await api(`/api/assemblies/${f.dataset.assemblyId}/reschedule`, {
        method: "POST",
        body: {
          newScheduledAtUtc: phLocalToUtcIso(f.dateLocal.value, f.timeLocal.value, tz),
          reason: f.reason.value.trim(),
          notifyParticipants: Boolean(f.notifyParticipants.checked)
        }
      });
      showToast(
        f.notifyParticipants.checked
          ? "Asamblea reprogramada. Puedes notificar desde Comunicaciones."
          : "Asamblea reprogramada",
        "success"
      );
      closeDialog("reschedule-dialog");
      closeDrawer();
      await loadEvents();
      await loadNextBanner();
    } catch (err) {
      showToast(err.message || "No se pudo reagendar", "error");
    } finally {
      setLoading(false);
    }
  });

  qs("#cancel-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    setLoading(true, "Cancelando…");
    try {
      await api(`/api/assemblies/${f.dataset.assemblyId}/cancel`, {
        method: "POST",
        body: { reason: f.reason.value.trim(), notifyParticipants: false }
      });
      showToast("Asamblea cancelada", "success");
      closeDialog("cancel-dialog");
      closeDrawer();
      await loadEvents();
      await loadNextBanner();
    } catch (err) {
      showToast(err.message || "No se pudo cancelar", "error");
    } finally {
      setLoading(false);
    }
  });
}

function openPreparation() {
  const ph = state.phId ? `?phId=${encodeURIComponent(state.phId)}` : "";
  location.href = `/preparar.html${ph}`;
}

function preparationLink(ev) {
  const status = String(ev.convocationStatus || "");
  const id = ev.assemblyId;
  if (status === "Partial" || status === "Failed") {
    return `<a class="btn btn-secondary" href="/convocation.html?assemblyId=${id}">Revisar entregas</a>`;
  }
  if (status === "Sent" || status === "Sending") {
    return `<a class="btn btn-secondary" href="/preparar.html?assemblyId=${id}&step=4">Ver convocatoria</a>`;
  }
  if (status === "Ready" || status === "Approved" || status === "Scheduled") {
    return `<a class="btn btn-secondary" href="/preparar.html?assemblyId=${id}&step=4">Revisar y enviar</a>`;
  }
  if (status === "Draft") {
    return `<a class="btn btn-secondary" href="/preparar.html?assemblyId=${id}">Continuar preparación</a>`;
  }
  return `<a class="btn btn-secondary" href="/preparar.html?assemblyId=${id}">Continuar preparación</a>`;
}

function wireNav(assemblyId) {
  const q = assemblyId ? `?assemblyId=${assemblyId}` : "";
  const map = {
    "#nav-dashboard": `/dashboard.html${q}`,
    "#nav-comms": `/communications.html${q}`,
    "#nav-convocation": `/preparar.html${q}`,
    "#nav-checkin": `/checkin.html${q}`,
    "#nav-lobby": `/lobby.html${q}`,
    "#nav-assembly": `/assembly.html${q}`,
    "#nav-evidence": `/evidence.html${q}`,
    "#nav-minutes": `/minutes.html${q}`
  };
  for (const [sel, href] of Object.entries(map)) {
    const a = qs(sel);
    if (a) a.href = href;
  }
}

function applyOwnerPortalShell() {
  const nav = document.querySelector(".app-nav nav");
  if (nav) {
    nav.innerHTML = `
      <a href="/owner.html">Inicio</a>
      <a href="/owner.html#assemblies">Mis asambleas</a>
      <a href="/calendar.html" aria-current="page">Calendario</a>
      <a href="/owner.html#units">Mis unidades</a>
      <a href="/owner.html#account">Mi cuenta</a>`;
  }
  const brandSub = qs("#nav-tenant");
  if (brandSub) brandSub.textContent = "Portal propietario";
  const eyebrow = document.querySelector(".calendar-hero .command-eyebrow");
  if (eyebrow) eyebrow.textContent = "Mis asambleas";
  const topEyebrow = document.querySelector(".app-top .command-eyebrow");
  if (topEyebrow) topEyebrow.textContent = "Portal propietario";
  document.querySelectorAll("#btn-schedule, #empty-schedule").forEach((el) => el.remove());
  const toolbar = document.querySelector(".calendar-toolbar");
  if (toolbar) toolbar.replaceChildren();
}

function canScheduleAssemblies(user) {
  if (isOwnerPortalUser(user)) return false;
  return hasPermission(user, "assembly:schedule") || hasPermission(user, "assembly:manage");
}

async function init() {
  try {
    state.user = await me();
  } catch {
    location.href = "/";
    return;
  }
  const chip = qs("#user-chip");
  if (chip) chip.textContent = state.user.displayName || state.user.email;
  const brandSub = qs("#nav-tenant");
  if (brandSub) brandSub.textContent = state.user.tenantName || "Gobernanza";
  const avatar = qs("#user-avatar");
  if (avatar) {
    const url = state.user.avatarUrl ? avatarCacheBust(state.user.avatarUrl) : null;
    applyAvatarElement(avatar, { url, label: state.user.displayName || state.user.email || "AS" });
  }

  const urlPh = new URLSearchParams(location.search).get("phId");
  const boot = await bootIaPage({
    current: "calendar",
    pageLabel: "Calendario",
    inheritAssembly: false
  });
  state.phId = urlPh || boot?.phId || state.user.propertyHorizontalId || null;
  state.phName = boot?.phName || null;

  const ownerPortal = isOwnerPortalUser(state.user);
  if (ownerPortal) {
    applyOwnerPortalShell();
  }

  const canSchedule = canScheduleAssemblies(state.user);
  const scheduleBtn = qs("#btn-schedule");
  if (scheduleBtn) {
    if (canSchedule) scheduleBtn.hidden = false;
    else scheduleBtn.remove();
  }

  restoreCalendarView();
  document.querySelectorAll(".view-toggle [data-view]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.view === state.view));
  });
  const { label } = rangeForView();
  if (qs("#range-label")) qs("#range-label").textContent = label;
  wireChrome();
  if (!ownerPortal) wireNav(null);
  await Promise.all([loadNextBanner(), loadEvents()]);
}

async function reloadForPh({ phId, phName, user } = {}) {
  const selectedDestination = qs("#sched-ph")?.value || "";
  const dialogOpen = Boolean(qs("#schedule-dialog")) && qs("#schedule-dialog").hidden === false;
  if (user) state.user = user;
  state.phId = phId || state.phId;
  state.phName = phName || state.phName;
  if (dialogOpen && selectedDestination && String(state.phId || "") !== String(selectedDestination)) {
    const hint = qs("#sched-ph-hint");
    const selectedName = state.schedulablePhs.find((p) => String(p.id) === String(selectedDestination))?.name || "la propiedad seleccionada";
    if (hint) {
      hint.textContent = `El PH activo ahora es ${state.phName || "otro"}. Este formulario sigue destinado a ${selectedName}.`;
    }
  }
  writeIaContext({
    phId: state.phId,
    phName: state.phName,
    assemblyId: null,
    assemblyTitle: null,
    assemblyStatus: null
  });
  mountIaShell(
    {
      level: state.phId ? "ph" : "global",
      user: state.user,
      phId: state.phId,
      phName: state.phName,
      assemblyId: null,
      current: "calendar"
    },
    {
      breadcrumbs: [
        { label: "Propiedades", href: "/ph.html" },
        ...(state.phId && state.phName ? [{ label: state.phName, href: phHref(state.phId, "resumen") }] : []),
        { label: "Calendario" }
      ]
    }
  );
  await Promise.all([loadNextBanner(), loadEvents()]);
}

export async function mount(ctx = {}) {
  state.mounted = true;
  window.__asambleasReloadCalendar = reloadForPh;
  await init();
  await startHybridShell({
    mount,
    unmount,
    canLeave: async () => true,
    dispose: unmount
  });
  void ctx;
}

export async function unmount() {
  saveCalendarView();
  state.mounted = false;
  chromeAbort?.abort();
  chromeAbort = null;
  query.next();
  bannerQuery.next();
  scheduleUnbindViewport?.();
  scheduleUntrap?.();
  scheduleUnbindKeyboard?.();
  window.__asambleasReloadCalendar = null;
  try {
    const { setDirtyGuard } = await import("./ph-context.js");
    setDirtyGuard(null);
  } catch {
    /* ignore */
  }
}

export async function dispose() {
  await unmount();
}

if (!window.__ASAM_SOFT_MOUNTING__ && !window.__ASAM_HYBRID__) {
  mount().catch((err) => console.error(err));
}
