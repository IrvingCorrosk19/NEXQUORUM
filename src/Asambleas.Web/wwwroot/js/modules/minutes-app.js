import { me } from "./auth.js";
import { initI18n, t } from "../i18n/i18n.js?v=labels-es1";
import { assemblyIdFromUrl, escapeHtml, formatDateTime, qs } from "./ui.js";
import { showPageError } from "./app-feedback.js";
import { getMinutes } from "./room-state.js";
import { bootIaPage } from "./ia-page.js?v=flow5";
import { assemblyLabel, documentaryLabel, motionFactLabel } from "./assembly-labels.js";

const assemblyId = assemblyIdFromUrl();

function showError(message) {
  showPageError(message);
}

function pct(n) {
  return `${Number(n ?? 0).toFixed(2)}%`;
}

function absentHolderRepresentations(attendance, representations) {
  const presentUsers = new Set((attendance || []).map((p) => p.userId).filter(Boolean));
  return (representations || []).filter((row) => {
    const proxy = String(row.source || "") === "Power" || Boolean(row.powerId);
    if (proxy) return true;
    return !row.representativeUserId || !presentUsers.has(row.representativeUserId);
  });
}

function renderMotionFacts(entries) {
  const order = ["Borrador", "Preparada", "Presentada sin apertura", "Votación abierta", "Votación cerrada", "Cancelada"];
  const groups = new Map();
  for (const entry of entries) {
    const motion = entry.motion || entry;
    const fact = motionFactLabel(motion, entry.closedSession || entry.session);
    const rows = groups.get(fact.group) || [];
    rows.push(`<li>${escapeHtml(motion.code || "")} — ${escapeHtml(motion.title || motion.questionText || "")}. ${escapeHtml(fact.sentence)}</li>`);
    groups.set(fact.group, rows);
  }
  return order
    .filter((group) => groups.has(group))
    .map((group) => `<h4>${escapeHtml(group)}</h4><ul>${groups.get(group).join("")}</ul>`)
    .join("");
}

function renderMinutes(data) {
  const root = qs("#minutes-root");
  if (!data) {
    root.innerHTML = `<div class="empty-state">${escapeHtml(t("minutes.empty"))}</div>`;
    return;
  }

  const c = data.completeness || {};
  const documentState = documentaryLabel({
    assemblyStatus: data.status,
    isSealed: data.isSealed === true,
    minutesSealed: c.minutesSealed === true,
    completenessStatus: data.isSealed === true ? "COMPLETE" : c.status
  });
  const attendance = data.attendance || [];
  const reps = Array.isArray(data.absentHolders)
    ? data.absentHolders
    : absentHolderRepresentations(attendance, data.representations);
  const agenda = data.agenda || [];
  const decisions = data.decisions || [];
  const motions = data.motions || [];
  const interventions = data.interventions || [];
  const q = data.quorum;

  root.innerHTML = `
    <header class="minutes-header">
      <p class="brand">ASAMBLEAS</p>
      <h2>${escapeHtml(data.title || t("minutes.title"))}</h2>
      <p class="muted">${escapeHtml(data.propertyHorizontalName || "")}</p>
      <p class="muted">${escapeHtml(formatDateTime(data.scheduledAtUtc))} · ${escapeHtml(assemblyLabel(data.modality))} · ${escapeHtml(assemblyLabel(data.status))}</p>
      <p><span class="badge ${documentState.tone === "success" ? "badge-success" : documentState.tone === "warning" ? "badge-warn" : documentState.tone === "error" ? "badge-danger" : "badge-info"}">${escapeHtml(documentState.label)}</span></p>
      <p class="muted">${escapeHtml(documentState.detail)}</p>
      <details class="minutes-technical">
        <summary>Detalle técnico</summary>
        <p>Identificador: ${escapeHtml(data.documentId || "Sin identificador")}</p>
        <p>SHA-256: ${escapeHtml(data.contentHash || "Sin hash")}</p>
        <p>El hash cubre los hechos sellados. La lista de titularidades ausentes se calcula al leer y no entra en ese hash.</p>
      </details>
    </header>

    <nav class="minutes-outline" aria-label="Secciones">
      <a href="#sec-attendance">Asistencia</a>
      <a href="#sec-quorum">Quórum</a>
      <a href="#sec-agenda">Agenda</a>
      <a href="#sec-motions">Mociones</a>
      <a href="#sec-decisions">Decisiones</a>
      <a href="#sec-closure">Cierre</a>
    </nav>

    <section id="sec-attendance" class="minutes-section">
      <h3>Asistencia y representación</h3>
      <p class="muted">${attendance.length === 1 ? "1 participante presente" : `${attendance.length} participantes presentes`}</p>
      <ul>${attendance.map((p) => `<li><strong>${escapeHtml(p.displayName)}</strong> · ${escapeHtml(p.unitCode || "—")} · unidad ${pct(p.coefficientPercent)} · efectivo ${pct(p.effectiveCoefficientPercent)} · ${escapeHtml(assemblyLabel(p.attendanceStatus))}</li>`).join("") || "<li>Sin asistencia registrada.</li>"}</ul>
      ${
        reps.length
          ? `<h4>Titularidades de personas ausentes</h4><p class="muted">Unidades cuyos titulares no figuran presentes. No repite a quien ya está en la asistencia.</p><ul>${reps
              .map(
                (r) =>
                  `<li>${escapeHtml(r.unitCode)} · ${pct(r.coefficientSnapshot)} · ${escapeHtml(r.representativeDisplayName)} (${escapeHtml(assemblyLabel(r.source))})</li>`
              )
              .join("")}</ul>`
          : ""
      }
    </section>

    <section id="sec-quorum" class="minutes-section">
      <h3>Quórum</h3>
      ${
        q
          ? `<p><strong>${pct(q.currentCoefficient)}</strong> / requerido ${pct(q.requiredCoefficient)} · ${q.quorumReached ? "Alcanzado" : "No alcanzado"}</p>`
          : `<p class="muted">Sin quórum registrado.</p>`
      }
    </section>

    <section id="sec-agenda" class="minutes-section">
      <h3>Agenda</h3>
      <ol>${agenda.map((a) => `<li>${escapeHtml(a.code || "")} ${escapeHtml(a.title || "")}${a.isCompleted ? " · FINALIZADO" : data.status === "Completed" && a.isActive ? " · Pendiente al cierre" : a.isActive ? " · ACTIVO" : data.status === "Completed" ? " · Pendiente al cierre" : ""}</li>`).join("") || "<li>—</li>"}</ol>
    </section>

    <section class="minutes-section">
      <h3>Intervenciones</h3>
      <ul>${interventions
        .filter((i) => i.status === "Completed" || i.status === "Granted")
        .map((i) => `<li>${escapeHtml(i.displayName)} · ${escapeHtml(assemblyLabel(i.status))}</li>`)
        .join("") || "<li class='muted'>Sin intervenciones registradas.</li>"}</ul>
    </section>

    <section id="sec-motions" class="minutes-section">
      <h3>Mociones y votaciones</h3>
      ${
        motions.length
          ? motions
              .map((m) => {
                const motion = m.motion || m;
                const results = m.results;
                const session = m.closedSession || m.session;
                return `<article class="minutes-block" id="motion-${escapeHtml(motion.id || "")}">
                  <h4>${escapeHtml(motion.code || "")} — ${escapeHtml(motion.title || "")}</h4>
                  <p>${escapeHtml(motion.body || "")}</p>
                  ${
                    results
                      ? `<p>A favor ${pct(results.inFavorCoefficient)} · En contra ${pct(results.againstCoefficient)} · Abst. ${pct(results.abstentionCoefficient)} · Votos ${results.votesCast ?? 0}</p>
                         <p class="muted">${escapeHtml(results.decisionExplanation || assemblyLabel(session?.decisionStatus || results.decisionStatus || motion.status))}</p>
                         ${session?.hidePartialResults ? "<p class='muted'>Votación secreta: no se publican votos individuales.</p>" : ""}`
                      : `<p class="muted">Sin resultado cerrado.</p>`
                  }
                </article>`;
              })
              .join("")
          : `<p class="muted">Sin votaciones cerradas.</p>`
      }
      ${renderMotionFacts(data.unvotedMotions || [])}
    </section>

    <section id="sec-decisions" class="minutes-section">
      <h3>Registro de decisiones</h3>
      <ul>${decisions
        .map(
          (d) =>
            `<li><strong>${escapeHtml(d.decisionNumber)}</strong> · ${escapeHtml(d.motionCode)} · ${escapeHtml(assemblyLabel(d.decisionStatus))} · ${escapeHtml(d.explanation || "")}</li>`
        )
        .join("") || "<li class='muted'>Sin decisiones.</li>"}</ul>
    </section>

    <section id="sec-closure" class="minutes-section">
      <h3>Cierre</h3>
      <p>Presencia: ${escapeHtml(formatDateTime(data.checkInStartedAtUtc) || "—")}</p>
      <p>Inicio: ${escapeHtml(formatDateTime(data.assemblyStartedAtUtc) || "—")}</p>
      <p>Cierre: ${escapeHtml(formatDateTime(data.completedAtUtc) || "—")}</p>
      <p class="muted">${escapeHtml(data.disclaimer || "")}</p>
      ${(c.notes || []).map((n) => `<p class="muted">• ${escapeHtml(n)}</p>`).join("")}
    </section>
  `;
  revealRequestedMotion();
}

function revealRequestedMotion() {
  const id = (location.hash || "").replace(/^#/, "");
  if (!/^motion-[0-9a-f-]{36}$/i.test(id)) return;
  const target = document.getElementById(id);
  if (!target) return;
  target.tabIndex = -1;
  target.style.scrollMarginTop = "6.5rem";
  const place = () => {
    target.scrollIntoView({ block: "start", behavior: "auto" });
    target.focus({ preventScroll: true });
  };
  requestAnimationFrame(() => requestAnimationFrame(place));
}

async function init() {
  await initI18n();
  qs("#page-title").textContent = t("minutes.title");
  const linkDash = qs("#link-dashboard");
  if (linkDash) {
    linkDash.href = `/dashboard.html?assemblyId=${assemblyId}`;
    linkDash.textContent = t("back");
  }
  const printBtn = qs("#btn-print");
  if (printBtn) {
    printBtn.disabled = true;
    printBtn.addEventListener("click", () => window.print());
  }
  const linkEv = qs("#link-evidence");
  if (linkEv) linkEv.href = `/evidence.html?assemblyId=${assemblyId}`;

  if (!assemblyId) {
    showError(t("dashboard.missingId"));
    return;
  }

  try {
    await me();
  } catch {
    location.href = "/";
    return;
  }

  await bootIaPage({ current: "asm-minutes", pageLabel: "Acta" });

  const result = await getMinutes(assemblyId);
  if (!result.ok) {
    showError(result.message || t("minutes.unavailable"));
    qs("#minutes-root").innerHTML = `<div class="empty-state">${escapeHtml(t("minutes.empty"))}</div>`;
    return;
  }

  renderMinutes(result.data);
  if (printBtn) printBtn.disabled = false;
}

init().catch((error) => {
  console.error(error);
  showError(error.message || t("networkError"));
});
