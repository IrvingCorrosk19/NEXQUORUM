import { api } from "./api.js";
import { me } from "./auth.js";
import { initI18n, t } from "../i18n/i18n.js?v=labels-es1";
import { assemblyIdFromUrl, confirmDialog, escapeHtml, formatDateTime, qs, showToast } from "./ui.js";
import { showPageError } from "./app-feedback.js";
import { getMinutes } from "./room-state.js";
import { bootIaPage } from "./ia-page.js?v=nav1";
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

async function renderMinutes(data) {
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
      <div id="minutes-signature" class="minutes-signature no-print"></div>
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
  await renderSignaturePanel(data);
}

function signatureRows(items) {
  if (!items?.length) return "<p class=\"muted\">Todavía no hay firmas de esta acta.</p>";
  return `<ul>${items.map((item) => {
    const scope = item.appliesToCurrentVersion ? "Esta versión" : `Versión ${item.version || "anterior"}`;
    return `<li><strong>${escapeHtml(item.displayName || "Firmante")}</strong> · ${escapeHtml(item.role || "Firmante")} · ${escapeHtml(formatDateTime(item.signedAtUtc) || "—")} · ${escapeHtml(scope)}</li>`;
  }).join("")}</ul>`;
}

async function renderSignaturePanel(minutes) {
  const host = qs("#minutes-signature");
  if (!host || !assemblyId) return;
  let state = null;
  try {
    state = await api(`/api/assemblies/${assemblyId}/minutes/signature`);
  } catch {
    host.innerHTML = "";
    return;
  }

  const sealed = state.isSealed === true || minutes?.isSealed === true;
  const version = state.version ? `Versión ${state.version}` : "Versión no disponible";
  const signedAt = state.sealedAtUtc ? formatDateTime(state.sealedAtUtc) : "";
  let actions = "";
  if (!sealed && state.canSign) {
    actions += `<button type="button" class="btn btn-primary" id="btn-sign-minutes">Firmar acta</button>`;
  }
  if (!sealed && state.canSeal) {
    actions += `<button type="button" class="btn btn-secondary" id="btn-seal-minutes">Sellar acta</button>`;
  }
  const note = sealed
    ? (state.signatures?.length
      ? `El acta está sellada${signedAt ? ` desde ${signedAt}` : ""}. La firma y el sellado quedan registrados por separado.`
      : "El acta está sellada. No hay una firma registrada aparte del sellado.")
    : "Firmar registra su identidad, la fecha y esta versión. Sellar congela el acta y es un paso distinto.";

  host.innerHTML = `
    <section class="minutes-sign-box" aria-label="Firma del acta">
      <h3>Firma del acta</h3>
      <p>${escapeHtml(version)}</p>
      <p class="muted">${escapeHtml(note)}</p>
      ${signatureRows(state.signatures)}
      ${actions ? `<p class="minutes-sign-actions">${actions}</p>` : ""}
    </section>`;

  host.querySelector("#btn-sign-minutes")?.addEventListener("click", () => signMinutes(host));
  host.querySelector("#btn-seal-minutes")?.addEventListener("click", () => sealMinutes(host));
}

async function reloadMinutes() {
  const result = await getMinutes(assemblyId);
  if (!result.ok) throw new Error(result.message || "No se pudo actualizar el acta.");
  renderMinutes(result.data);
}

async function signMinutes(host) {
  const button = host.querySelector("#btn-sign-minutes");
  if (button) button.disabled = true;
  try {
    await api(`/api/assemblies/${assemblyId}/minutes/sign`, { method: "POST" });
    showToast("Firma registrada. El acta todavía no está sellada.", "success");
    await reloadMinutes();
  } catch (error) {
    if (button) button.disabled = false;
    showError(error.message || "No se pudo firmar el acta.");
  }
}

async function sealMinutes(host) {
  const ok = await confirmDialog({
    title: "Sellar acta",
    body: "Sellar congela esta versión. No sustituye la firma ya registrada.",
    confirmLabel: "Sellar acta"
  });
  if (!ok) return;
  const button = host.querySelector("#btn-seal-minutes");
  if (button) button.disabled = true;
  try {
    await api(`/api/assemblies/${assemblyId}/minutes/seal`, { method: "POST" });
    showToast("Acta sellada.", "success");
    await reloadMinutes();
  } catch (error) {
    if (button) button.disabled = false;
    showError(error.message || "No se pudo sellar el acta.");
  }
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

  await bootIaPage({
    current: location.hash === "#sec-motions" ? "asm-results" : "asm-minutes",
    pageLabel: location.hash === "#sec-motions" ? "Resultados" : "Acta"
  });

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
