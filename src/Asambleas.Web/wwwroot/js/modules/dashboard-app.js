import { hasPermission, logout, me } from "./auth.js";
import { isOperator, isOwnerPortalUser } from "./roles.js";
import { initI18n, t } from "../i18n/i18n.js?v=labels-es1";
import {
  assemblyIdFromUrl,
  confirmDialog,
  confirmWithReason,
  escapeHtml,
  formatDateTime,
  qs,
  showToast
} from "./ui.js?v=cancelasm1";
import { showPageError } from "./app-feedback.js";
import { resolveDestination } from "./return-context.js";
import { getDashboard, getReadiness } from "./room-state.js";
import { ensureAssemblyIdInUrl } from "./assembly-context.js";
import { api } from "./api.js";
import { mountIaShell, buildAssemblyBreadcrumbs } from "./ia-nav.js?v=nav1";
import { resolvePrimaryAction, statusLabelEs } from "./ia-actions.js?v=flow5";
import {
  renderReadinessCompact,
  renderNextAction,
  renderQuickLinks
} from "./readiness-workflow.js?v=cancelasm2";
import { writeIaContext } from "./ia-context.js";
import { historicalOverviewUrl, isTerminalStatus, renderHistoricalBanner } from "./assembly-lifecycle.js";
import { startHybridShell, softNavigate } from "./hybrid-router.js?v=cancelasm2";

let assemblyId = assemblyIdFromUrl();
let currentUser = null;
let currentAssembly = null;
let isOperatorSession = false;
let lastReadiness = null;

function showError(message) {
  showPageError(message, "error");
}

function clearPageAlert() {
  const page = qs("#page-alert");
  if (!page) return;
  page.hidden = true;
  page.textContent = "";
}

function preparationItemsHtml() {
  const checks = lastReadiness?.checks || lastReadiness?.Checks || [];
  const blockers = checks.filter((check) => {
    const severity = String(check.severity || check.Severity || "");
    const status = String(check.status || check.Status || "");
    return severity === "Blocking" && status !== "Ready";
  });
  if (!blockers.length) return "";
  const destCtx = { assemblyId, phId: currentAssembly?.propertyHorizontalId || "" };
  return `<ul class="prep-notice__list">${blockers.map((check) => {
    const title = check.title || check.Title || "Requisito";
    const how = check.actionLabel || check.ActionLabel || "Resolver";
    const dest = check.destinationKey || check.DestinationKey;
    const canAct = Boolean(check.canAct ?? check.CanAct);
    const href = canAct && dest ? resolveDestination(dest, destCtx) : "";
    const action = href
      ? `<a href="${escapeHtml(href)}">${escapeHtml(title)}: ${escapeHtml(how)}</a>`
      : `<span>${escapeHtml(title)}: ${escapeHtml(how)}</span>`;
    return `<li>${action}</li>`;
  }).join("")}</ul>`;
}

function readCoeff(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function formatPct(value) {
  return `${Number(value).toLocaleString("es-PA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;
}

function quorumFigures(assembly) {
  const present = readCoeff(
    assembly?.presentCoefficient ?? assembly?.PresentCoefficient ?? assembly?.currentCoefficient ?? assembly?.quorumCurrent
  );
  const required = readCoeff(assembly?.requiredQuorumPercent ?? assembly?.RequiredQuorumPercent);
  return { present, required };
}

function showPrimaryCtaError(error) {
  clearPageAlert();
  let el = qs("#primary-cta-error");
  const message = error?.message || "No se pudo completar la acción.";
  const code = String(error?.code || error?.payload?.code || error?.payload?.extensions?.code || "");
  const phId = currentAssembly?.propertyHorizontalId || "";
  const pending = code === "PREPARATION_INCOMPLETE" || /requisitos obligatorios/i.test(message);
  const brief = pending ? "Faltan requisitos para iniciar." : message;
  let links = pending ? preparationItemsHtml() : "";
  if (code === "COEFFICIENT_CONFIGURATION_INVALID" || /coeficientes/i.test(message)) {
    links += phId
      ? `<ul class="prep-notice__list"><li><a href="/ph.html?phId=${encodeURIComponent(phId)}#units">Corregir coeficientes</a></li></ul>`
      : "";
  }
  if (el && el.tagName !== "DIV") {
    const div = document.createElement("div");
    div.id = "primary-cta-error";
    el.replaceWith(div);
    el = div;
  }
  if (el) {
    el.hidden = false;
    el.className = "prep-notice field-error";
    el.tabIndex = -1;
    el.innerHTML = `<p class="prep-notice__lead">${escapeHtml(brief)}</p>${links}`;
    qs(".ia-primary-action__pending")?.setAttribute("hidden", "");
    el.focus();
  }
}

async function runPrimaryAction(action, operator) {
  if (!action) return;
  if (action.needsPost === "start-checkin" && operator) {
    const btn = qs("[data-open-desk]");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Abriendo mesa…";
    }
    try {
      const updated = await api(`/api/assemblies/${assemblyId}/start-checkin`, { method: "POST" });
      currentAssembly = {
        ...(currentAssembly || {}),
        ...(updated || {}),
        status: updated?.status || "CheckIn"
      };
      await refreshDashboard(currentUser, currentAssembly, operator);
      showToast("Mesa abierta. Los convocados ya pueden entrar.", "success");
      return;
    } catch (error) {
      showPrimaryCtaError(error);
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Abrir mesa";
      }
      return;
    }
  }
  if (action.needsPost === "start" && operator) {
    const btn = qs("[data-start-assembly]");
    const restore = () => {
      if (!btn) return;
      btn.disabled = false;
      btn.textContent = "Iniciar asamblea";
    };
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Comprobando…";
    }
    try {
      let figures = quorumFigures(currentAssembly);
      if (figures.present == null || figures.required == null) {
        const quorum = await api(`/api/assemblies/${assemblyId}/quorum`);
        currentAssembly = {
          ...(currentAssembly || {}),
          presentCoefficient: quorum?.currentCoefficient ?? quorum?.CurrentCoefficient,
          requiredQuorumPercent: quorum?.requiredCoefficient ?? quorum?.RequiredCoefficient ?? currentAssembly?.requiredQuorumPercent
        };
        figures = quorumFigures(currentAssembly);
      }
      if (figures.present == null || figures.required == null) {
        showPrimaryCtaError({ message: "No se pudo consultar el quórum. La asamblea no se inició." });
        restore();
        return;
      }
      if (figures.required > 0 && figures.present < figures.required) {
        showPrimaryCtaError({
          message: `No se puede constituir la asamblea. El quórum presente es ${formatPct(figures.present)} y el mínimo es ${formatPct(figures.required)}. Abrir la sala no sustituye este requisito.`
        });
        restore();
        return;
      }
      if (btn) btn.textContent = "Iniciar asamblea";
      const ok = await confirmDialog({
        title: "Iniciar asamblea",
        body: `El quórum presente es ${formatPct(figures.present)} y el mínimo es ${formatPct(figures.required)}. ¿Constituir formalmente la asamblea?`,
        confirmLabel: "Iniciar asamblea"
      });
      if (!ok) {
        showPrimaryCtaError({ message: "Inicio cancelado. La asamblea no cambió de estado." });
        restore();
        return;
      }
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Iniciando…";
      }
      const updated = await api(`/api/assemblies/${assemblyId}/start`, { method: "POST" });
      currentAssembly = { ...(currentAssembly || {}), ...(updated || {}), status: updated?.status || "InProgress" };
      await refreshDashboard(currentUser, currentAssembly, operator);
      showToast("Asamblea constituida.", "success");
      return;
    } catch (error) {
      showPrimaryCtaError(error);
      restore();
      return;
    }
  }
  if (action.href) {
    const href = action.href;
    if (/\/(dashboard|ph|agenda|checkin|voting-studio|owner)\.html/i.test(href)) {
      softNavigate(href).catch(() => {
        location.href = href;
      });
    } else {
      location.href = href;
    }
  }
}

async function loadReadinessData() {
  const readyResult = await getReadiness(assemblyId);
  if (readyResult.ok) return readyResult.data;
  return null;
}

function describeQuorumStat(assembly) {
  if (!assembly) return { value: "Consultando quórum…", hint: "" };
  if (assembly.status === "Completed") {
    return { value: formatClosedQuorum(assembly), hint: "Quórum registrado al cierre" };
  }
  const figures = quorumFigures(assembly);
  if (figures.present == null || figures.required == null) {
    return { value: "Consultando quórum…", hint: figures.required == null ? "" : `Mínimo ${formatPct(figures.required)}` };
  }
  const hint = figures.present === 0
    ? `Nadie presente cuenta. Mínimo ${formatPct(figures.required)}`
    : `Mínimo ${formatPct(figures.required)}`;
  return { value: formatPct(figures.present), hint };
}

function formatClosedQuorum(assembly) {
  const opening = assembly.quorumOpening ?? assembly.QuorumOpening;
  const maximum = assembly.quorumMaximum ?? assembly.QuorumMaximum;
  const closing = assembly.quorumClosing ?? assembly.QuorumClosing;
  const numbers = [opening, maximum, closing].map((value) => Number(value));
  if (numbers.some((value) => !Number.isFinite(value))) return "No disponible";
  const pct = (value) => `${value.toFixed(2)}%`;
  return `${pct(numbers[0])} Apertura · ${pct(numbers[1])} Máximo · ${pct(numbers[2])} Cierre`;
}

function foldPreparation(done) {
  const section = qs("#readiness");
  const panel = qs("#readiness-panel");
  if (!section || !panel) return;
  let details = section.querySelector(":scope > details");
  if (done && !details) {
    const heading = qs("#readiness-heading");
    details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.id = "readiness-heading";
    summary.className = heading?.className || "section-title";
    summary.textContent = "Preparación";
    if (heading) heading.replaceWith(details);
    else section.prepend(details);
    details.append(summary, panel);
  } else if (!done && details) {
    const heading = document.createElement("h2");
    heading.id = "readiness-heading";
    heading.className = "section-title";
    heading.textContent = "Preparación";
    details.replaceWith(heading);
    heading.insertAdjacentElement("afterend", panel);
    details = null;
  }
  if (details && location.hash === "#readiness") details.open = true;
}

function paintDashboard(user, assembly, readiness, operator, counts = null) {
  currentUser = user;
  currentAssembly = assembly;
  isOperatorSession = operator;
  const phId = assembly.propertyHorizontalId;
  const phName = assembly.propertyHorizontalName || "PH";
  const title = assembly.name || assembly.title || t("dashboard.title");
  const ctx = { assemblyId, phId };

  const bannerHost = qs("#historical-banner") || qs("#page-alert");
  if (bannerHost && isTerminalStatus(assembly.status)) {
    bannerHost.hidden = false;
    bannerHost.classList.toggle("ia-historical-banner--cancelled", assembly.status === "Cancelled");
    bannerHost.setAttribute("data-testid", "historical-banner");
    bannerHost.innerHTML = renderHistoricalBanner(assembly.status, {
      cancelReason: assembly.cancelReason ? escapeHtml(assembly.cancelReason) : ""
    });
    document.body.dataset.assemblyMode = "historical";
  } else if (bannerHost) {
    bannerHost.hidden = true;
    bannerHost.classList.remove("ia-historical-banner--cancelled");
    bannerHost.innerHTML = "";
  }

  renderReadinessCompact(qs("#readiness-panel"), readiness, ctx);
  renderNextAction(
    qs("#primary-cta"),
    readiness,
    assembly,
    {
      assemblyId,
      operator,
      canCancel: hasPermission(user, "assembly:cancel") && ["Scheduled", "CheckIn"].includes(assembly.status),
      onCancel: () => cancelAssembly(assembly)
    },
    (action) => runPrimaryAction(action, operator)
  );
  renderQuickLinks(qs("#secondary-links"), user, assemblyId, assembly);

  const hero = qs("#assembly-ops-hero") || qs(".page-hero.page-hero--compact");
  if (hero) {
    hero.dataset.status = assembly.status || "";
    let phLine = hero.querySelector(".dashboard-hero-ph");
    if (!phLine) {
      phLine = document.createElement("p");
      phLine.className = "dashboard-hero-ph command-eyebrow";
      hero.insertBefore(phLine, hero.firstChild);
    }
    phLine.innerHTML = `PH activo · <a href="/ph.html?phId=${encodeURIComponent(phId || "")}#assemblies">${escapeHtml(phName)}</a>`;
  }

  qs("#assembly-name").textContent = title;
  const badge = qs("#assembly-status-badge");
  badge.hidden = false;
  badge.textContent = statusLabelEs(assembly.status || "");
  badge.classList.toggle("is-live", ["InProgress", "Paused", "CheckIn"].includes(assembly.status));
  badge.classList.toggle("is-ready", assembly.status === "Scheduled");

  qs("#assembly-meta").innerHTML = `
    <span>${escapeHtml(formatDateTime(assembly.scheduledAtUtc))}</span>
    <span>${escapeHtml(assembly.modality || "—")}</span>
    <span>${escapeHtml(statusLabelEs(assembly.status || ""))}</span>`;

  lastReadiness = readiness;
  const c = counts || assembly.counts || {};
  const prepDone = readiness?.completedChecks ?? 0;
  const prepTotal = readiness?.totalChecks ?? 0;
  const quorumStat = describeQuorumStat(assembly);
  const ownerCount = c.ownerParticipants ?? c.OwnerParticipants;
  const deskCount = c.deskStaff ?? c.DeskStaff;
  const accreditedCount = c.ownerAccredited ?? c.OwnerAccredited;
  const deskPresent = c.deskPresent ?? c.DeskPresent;
  const motionsValue = c.motions ?? c.Motions;
  const figure = (value) => (value == null ? "—" : String(value));
  const stage = ["Completed", "Cancelled"].includes(assembly.status)
    ? "done"
    : ["InProgress", "Paused", "CheckIn"].includes(assembly.status)
      ? "live"
      : "before";
  const prepStat = `<div class="ia-stat"><div class="ia-stat__value">${prepTotal ? `${prepDone}/${prepTotal}` : "—"}</div><div class="ia-stat__label">Preparación</div></div>`;
  const ownersStat = `<div class="ia-stat"><div class="ia-stat__value">${figure(ownerCount)}</div><div class="ia-stat__label">Propietarios convocados</div></div>`;
  const accreditedStat = `<div class="ia-stat"><div class="ia-stat__value">${figure(accreditedCount)}</div><div class="ia-stat__label">Propietarios acreditados</div></div>`;
  const deskStat = `<div class="ia-stat"><div class="ia-stat__value">${figure(deskCount)}</div><div class="ia-stat__label">Personal de mesa inscrito</div>${deskPresent == null ? "" : `<div class="ia-stat__hint">Mesa presente: ${deskPresent}</div>`}</div>`;
  const quorumBox = `<div class="ia-stat ia-stat--quorum"><div class="ia-stat__value">${escapeHtml(quorumStat.value)}</div><div class="ia-stat__label">Quórum actual</div>${quorumStat.hint ? `<div class="ia-stat__hint">${escapeHtml(quorumStat.hint)}</div>` : ""}</div>`;
  const motionsStat = `<div class="ia-stat"><div class="ia-stat__value">${figure(motionsValue)}</div><div class="ia-stat__label">Votaciones</div></div>`;
  const aid = encodeURIComponent(assemblyId);
  const doneLinks = `<nav class="ia-quick-links" aria-label="Consulta de la asamblea finalizada"><a href="/minutes.html?assemblyId=${aid}#sec-motions">Resultados</a><a href="/minutes.html?assemblyId=${aid}">Acta</a><a href="/expediente.html?assemblyId=${aid}">Expediente</a></nav>`;
  const closedQuorum = `<div class="ia-stat"><div class="ia-stat__value">${escapeHtml(formatClosedQuorum(assembly))}</div><div class="ia-stat__label">Instantánea de quórum al cierre</div></div>`;
  const prepPanel = qs("#readiness-panel");
  if (prepPanel) prepPanel.hidden = stage === "live" && location.hash !== "#readiness";
  const extra = stage === "before"
    ? `<details><summary>Más indicadores</summary>${deskStat}${quorumBox}${motionsStat}</details>`
    : stage === "live"
      ? `<details><summary>Preparación y demás indicadores</summary>${prepStat}${ownersStat}${deskStat}</details>`
      : `<details><summary>Más indicadores</summary>${prepStat}${ownersStat}${accreditedStat}${deskStat}${motionsStat}</details>`;
  const lead = stage === "before"
    ? `${prepStat}${ownersStat}${accreditedStat}`
    : stage === "live"
      ? `${quorumBox}${accreditedStat}${motionsStat}`
      : `${doneLinks}${closedQuorum}`;
  const help = stage === "done"
    ? "La instantánea de cierre no es el quórum en vivo. El acta provisional y el acta sellada se distinguen en Acta y en el expediente."
    : stage === "live"
      ? "El quórum de esta pantalla es el actual. Cerrar una votación conserva la instantánea de ese momento, no este número."
      : "Antes del inicio, lo primero es lo que falta para convocar. Consultar el resumen no registra presencia ni abre la sala.";
  qs("#assembly-stat-strip").innerHTML = `${lead}${extra}<p class="ia-stat-help">${help} La mesa inscrita no aporta coeficiente. Solo los propietarios acreditados cuentan para el quórum.</p>`;
  foldPreparation(stage === "done");
  const linksTitle = qs("#secondary-links")?.closest("section")?.querySelector(".section-title");
  if (linksTitle) {
    linksTitle.textContent = stage === "done" ? "Resultados, acta y expediente" : "Agenda, participantes y votaciones";
  }

  writeIaContext({ phId, phName, assemblyId, assemblyTitle: title, assemblyStatus: assembly.status || "" });

  mountIaShell(
    {
      level: "assembly",
      user,
      phId,
      phName,
      assemblyId,
      assemblyTitle: title,
      assemblyStatus: assembly.status || "",
      current: location.hash === "#readiness" ? "asm-readiness" : "asm-overview"
    },
    {
      breadcrumbs: buildAssemblyBreadcrumbs({ phId, phName, assemblyId, assemblyTitle: title })
    }
  );
}

async function cancelAssembly(assembly) {
  if (assembly?.status !== "Scheduled") return;
  const answer = await confirmWithReason({
    title: "Cancelar asamblea",
    body: `«${assembly.name || assembly.title || "Esta asamblea"}» quedará cancelada. El registro y su historial se conservan. No se enviará ninguna notificación.`,
    confirmLabel: "Confirmar cancelación",
    reasonLabel: "Motivo"
  });
  if (!answer.confirmed) return;
  try {
    await api(`/api/assemblies/${assemblyId}/cancel`, {
      method: "POST",
      body: { reason: answer.reason, notifyParticipants: false }
    });
  } catch (err) {
    showToast(err.message || "No se pudo cancelar la asamblea.", "error");
    return;
  }
  showToast("Asamblea cancelada. El historial se conserva.", "success");
  const dash = await getDashboard(assemblyId);
  const next = dash.ok && dash.data
    ? { ...dash.data, title: dash.data.name }
    : { ...assembly, status: "Cancelled" };
  paintDashboard(currentUser, next, lastReadiness, isOperatorSession);
}

async function refreshDashboard(user, assembly, operator) {
  const readiness = await loadReadinessData();
  if (readiness) {
    paintDashboard(user, assembly, readiness, operator);
  }
}

async function init() {
  await initI18n();

  let user;
  try {
    user = await me();
  } catch {
    location.href = "/";
    return;
  }

  if (isOwnerPortalUser(user) && !assemblyId) {
    location.href = "/owner.html";
    return;
  }

  qs("#user-chip").textContent = user.displayName;
  const navTenant = qs("#nav-tenant");
  if (navTenant) navTenant.textContent = user.tenantCode || user.tenantName || "Gobernanza";

  qs("#btn-logout")?.addEventListener("click", async () => {
    await logout();
    location.href = "/";
  });

  if (!assemblyId) {
    location.replace(hasPermission(user, "ph:view") || isOperator(user) ? "/ph.html" : "/owner.html");
    return;
  }

  if (ensureAssemblyIdInUrl(assemblyId, { hard: true })) return;

  const operator = isOperator(user);
  isOperatorSession = operator;
  currentUser = user;
  let assembly = null;
  let readiness = null;

  const dash = await getDashboard(assemblyId);
  if (dash.ok && dash.data) {
    assembly = dash.data;
    readiness = dash.data.readiness || null;
    assembly = {
      ...assembly,
      title: assembly.name,
      propertyHorizontalId: assembly.propertyHorizontalId,
      propertyHorizontalName: assembly.propertyHorizontalName
    };
  } else {
    assembly = await api(`/api/assemblies/${assemblyId}`);
    if (dash.message) showToast(dash.message, "info");
  }

  if (!readiness) {
    readiness = await loadReadinessData();
  }

  if (assembly && (readCoeff(assembly.presentCoefficient ?? assembly.PresentCoefficient) == null
    || readCoeff(assembly.requiredQuorumPercent ?? assembly.RequiredQuorumPercent) == null)) {
    try {
      const q = await api(`/api/assemblies/${assemblyId}/quorum`);
      const present = q?.currentCoefficient ?? q?.CurrentCoefficient;
      const required = q?.requiredCoefficient ?? q?.RequiredCoefficient;
      assembly = {
        ...assembly,
        presentCoefficient: readCoeff(assembly.presentCoefficient ?? assembly.PresentCoefficient) ?? present,
        requiredQuorumPercent: readCoeff(assembly.requiredQuorumPercent ?? assembly.RequiredQuorumPercent) ?? required
      };
    } catch {
      /* El aviso queda en «Consultando quórum…» hasta que llegue una cifra real. */
    }
  }

  try {
    const rows = await api(`/api/assemblies/${assemblyId}/convocations`);
    const list = Array.isArray(rows) ? rows : [];
    const current = [...list].sort((a, b) => (b.version || 0) - (a.version || 0))[0];
    if (current?.status) assembly = { ...assembly, convocationStatus: current.status };
  } catch {
    /* El resumen sigue disponible si la convocatoria no se puede consultar. */
  }

  paintDashboard(user, assembly, readiness, operator, dash.ok ? dash.data?.counts : null);

  try {
    const { ensureJoinSummonPresence } = await import("./join-summon-presence.js");
    await ensureJoinSummonPresence({
      user,
      handlers: {
        assemblyStatusChanged: async (asm) => {
          if (!asm) return;
          const nextStatus = asm.status || asm.Status;
          currentAssembly = {
            ...(currentAssembly || assembly || {}),
            ...asm,
            status: nextStatus || currentAssembly?.status
          };
          await refreshDashboard(user, currentAssembly, operator);
        },
        participantUpdated: async () => {
          await refreshDashboard(user, currentAssembly || assembly, operator);
        },
        quorumUpdated: async (payload) => {
          const q = payload?.quorum || payload;
          if (q && currentAssembly) {
            const present = q.currentCoefficient ?? q.CurrentCoefficient;
            const required = q.requiredCoefficient ?? q.RequiredCoefficient;
            currentAssembly = {
              ...currentAssembly,
              currentCoefficient: present ?? currentAssembly.currentCoefficient,
              presentCoefficient: present ?? currentAssembly.presentCoefficient,
              requiredQuorumPercent: required ?? currentAssembly.requiredQuorumPercent
            };
          }
          await refreshDashboard(user, currentAssembly || assembly, operator);
        }
      }
    });
  } catch (err) {
    console.warn("Dashboard SignalR unavailable", err);
  }

  const params = new URLSearchParams(location.search);
  if (params.get("refresh") === "1") {
    history.replaceState({}, "", `/dashboard.html?assemblyId=${encodeURIComponent(assemblyId)}`);
    await refreshDashboard(user, assembly, operator);
    showToast("Preparación actualizada", "success");
  }

  window.addEventListener("pageshow", (ev) => {
    if (ev.persisted) {
      refreshDashboard(user, assembly, operator);
    }
  });
}

export async function mount(ctx = {}) {
  await init();
  await startHybridShell({
    mount,
    unmount,
    canLeave,
    dispose: unmount
  });
  void ctx;
}

export async function unmount() {
  const { stopJoinSummonPresence } = await import("./join-summon-presence.js");
  await stopJoinSummonPresence();
}

export async function canLeave() {
  return true;
}

export async function dispose() {
  await unmount();
}

if (!window.__ASAM_SOFT_MOUNTING__ && !window.__ASAM_HYBRID__) {
  mount().catch((error) => {
    console.error(error);
  });
}
