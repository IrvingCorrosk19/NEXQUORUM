/**
 * Renders assembly readiness checklist + next action from server DTO.
 */
import { escapeHtml } from "./ui.js";
import { resolveDestination } from "./return-context.js";
import { resolvePrimaryAction, preparationAction } from "./ia-actions.js?v=flow5";
import { hasPermission } from "./auth.js";
import { isOperator } from "./roles.js";
import { isTerminalStatus } from "./assembly-lifecycle.js";

function statusMeta(check) {
  if (check.status === "Ready") {
    return { icon: "✓", label: "Requisito cumplido", cls: "is-ready", aria: "Requisito cumplido" };
  }
  if (check.status === "Available") {
    return { icon: "○", label: "Configuración disponible", cls: "is-optional", aria: "Configuración disponible" };
  }
  if (check.status === "NotApplicable") {
    return { icon: "–", label: "No aplica", cls: "is-optional", aria: "No aplica" };
  }
  if (check.status === "Optional" || check.severity === "Warning") {
    return { icon: "○", label: "Opcional", cls: "is-optional", aria: "Opcional" };
  }
  return { icon: "⚠", label: "Requiere atención", cls: "is-attention", aria: "Requiere atención" };
}

/**
 * @param {HTMLElement} panel
 * @param {object|null} readiness
 * @param {{ assemblyId: string, phId?: string|null }} ctx
 */
export function renderReadinessPanel(panel, readiness, ctx) {
  if (!readiness) {
    panel.innerHTML = `<div class="empty-state">La lista de preparación no está disponible todavía.</div>`;
    return;
  }

  const checks = readiness.checks || [];
  const completed = readiness.completedChecks ?? checks.filter((c) => c.status === "Ready").length;
  const total = readiness.totalChecks ?? checks.length;
  const blockingOpen = readiness.blockingOpenCount ?? 0;
  const overall = readiness.overallStatus || (readiness.readyToStart ? "Ready" : "Blocking");

  const progressHtml =
    total > 0
      ? `<p class="readiness-progress" role="status">${completed} de ${total} con requisito cumplido. Esto no acredita quórum ni habilita el voto.</p>`
      : "";

  const rowsHtml = checks
    .map((check) => {
      const meta = statusMeta(check);
      const canNavigate = Boolean(check.canAct && check.destinationKey && check.status !== "Ready" && check.status !== "NotApplicable" && !/agregar documentos/i.test(check.actionLabel || ""));
      const href = canNavigate ? resolveDestination(check.destinationKey, ctx) : null;
      const tag = canNavigate ? "a" : "div";
      const attrs = canNavigate
        ? `href="${href}" class="readiness-card ${meta.cls} is-actionable" role="listitem"`
        : `class="readiness-card ${meta.cls}" role="listitem"`;
      const actionBtn =
        canNavigate && check.actionLabel
          ? `<span class="readiness-card__action">${escapeHtml(check.actionLabel)} →</span>`
          : "";

      return `
      <${tag} ${attrs} ${canNavigate ? 'tabindex="0"' : ""} aria-label="${escapeHtml(check.title)}: ${meta.aria}">
        <div class="readiness-card__head">
          <span class="readiness-card__icon" aria-hidden="true">${meta.icon}</span>
          <div class="readiness-card__titles">
            <strong>${escapeHtml(check.title)}</strong>
            <span class="readiness-card__status">${escapeHtml(meta.label)}</span>
          </div>
        </div>
        <p class="readiness-card__desc">${escapeHtml(check.description || "")}</p>
        ${check.detail ? `<p class="readiness-card__detail muted">${escapeHtml(String(check.detail))}</p>` : ""}
        ${actionBtn}
      </${tag}>`;
    })
    .join("");

  const summary =
    overall === "Ready"
      ? `<div class="readiness-summary ready" role="status">Requisitos obligatorios listos. Esto no constituye la asamblea ni abre una votación.</div>`
      : blockingOpen > 0
        ? `<div class="readiness-summary blocked" role="status">⚠ ${blockingOpen} requisito(s) obligatorio(s) pendiente(s)</div>`
        : `<div class="readiness-summary warning" role="status">Preparación usable — revise recomendaciones opcionales</div>`;

  panel.innerHTML = `
    ${progressHtml}
    <div class="readiness-cards" role="list" aria-labelledby="readiness-heading">${rowsHtml}</div>
    ${summary}
  `;
}

/**
 * @param {HTMLElement} host
 * @param {object|null} readiness
 * @param {object} assembly
 * @param {{ assemblyId: string, operator?: boolean }} ctx
 * @param {(action: object) => void} onRun
 */
function pendingBlockersHtml(readiness, assembly, ctx) {
  const checks = readiness?.checks || [];
  const blockers = checks.filter(
    (c) => String(c.severity || c.Severity || "") === "Blocking" && String(c.status || c.Status || "") !== "Ready"
  );
  if (!blockers.length) return "";
  const destCtx = { assemblyId: ctx.assemblyId, phId: assembly?.propertyHorizontalId };
  const items = blockers
    .map((check) => {
      const title = check.title || check.Title || "Requisito";
      const desc = check.description || check.Description || "";
      const how = check.actionLabel || check.ActionLabel || "Resolver";
      const canAct = Boolean(check.canAct ?? check.CanAct);
      const dest = check.destinationKey || check.DestinationKey;
      const href = canAct && dest ? resolveDestination(dest, destCtx) : null;
      const action = href
        ? `<a href="${href}">${escapeHtml(how)}</a>`
        : `<span class="muted">${escapeHtml(how)}</span>`;
      return `<li><strong>${escapeHtml(title)}.</strong> ${escapeHtml(desc)} ${action}.</li>`;
    })
    .join("");
  return `<div class="ia-primary-action__pending" role="status"><p>Pendiente para completar la preparación:</p><ul>${items}</ul></div>`;
}

export function renderNextAction(host, readiness, assembly, ctx, onRun) {
  if (isTerminalStatus(assembly?.status)) {
    const action = resolvePrimaryAction(assembly, ctx);
    host.innerHTML = `
      <div class="ia-primary-action">
        <h3 class="ia-primary-action__title">Asamblea cerrada</h3>
        <p class="ia-primary-action__desc">La preparación ya no es obligatoria. Puedes consultar el resumen, el acta, las evidencias y el expediente.</p>
        <div class="cta-row">
          <a class="btn btn-primary" href="${action.href || "#"}">${escapeHtml(action.label)}</a>
        </div>
      </div>`;
    return;
  }

  const status = String(assembly?.status || "");
  const operator = Boolean(ctx.operator);
  const action = resolvePrimaryAction(assembly, ctx);
  const pending = pendingBlockersHtml(readiness, assembly, ctx);
  const q = `assemblyId=${encodeURIComponent(ctx.assemblyId)}`;

  if (operator && status === "Scheduled") {
    const prep = preparationAction({ ...assembly, assemblyId: ctx.assemblyId });
    const deskFirst = !prep.pending;
    host.innerHTML = `
      <div class="ia-primary-action ia-primary-action--ready">
        <h3 class="ia-primary-action__title">${escapeHtml(deskFirst ? "Abrir mesa" : prep.label)}</h3>
        <p class="ia-primary-action__desc">${escapeHtml(deskFirst ? action.description : "La convocatoria todavía no se ha enviado. Abrir la mesa sigue disponible y no sustituye esta preparación.")}</p>
        ${pending}
        <p id="primary-cta-error" class="field-error" hidden role="alert"></p>
        <div class="cta-row">
          ${deskFirst
            ? `<button type="button" class="btn btn-primary" data-open-desk>Abrir mesa</button>
               <a class="btn btn-secondary" href="${prep.href}">${escapeHtml(prep.label)}</a>`
            : `<a class="btn btn-primary" href="${prep.href}">${escapeHtml(prep.label)}</a>
               <button type="button" class="btn btn-secondary" data-open-desk>Abrir mesa</button>`}
          ${ctx.canCancel ? `<button type="button" class="btn btn-danger" data-cancel-assembly>Cancelar asamblea</button>` : ""}
        </div>
      </div>`;
    host.querySelector("[data-open-desk]")?.addEventListener("click", () => onRun(action));
    host.querySelector("[data-cancel-assembly]")?.addEventListener("click", () => ctx.onCancel?.());
    return;
  }

  if (operator && status === "CheckIn") {
    host.innerHTML = `
      <div class="ia-primary-action ia-primary-action--ready">
        <h3 class="ia-primary-action__title">Mesa abierta</h3>
        <p class="ia-primary-action__desc">Abrir la sala entra a la llamada aunque el quórum sea 0 %. Iniciar asamblea la constituye y conserva el mínimo de quórum.</p>
        <p id="primary-cta-error" class="field-error" hidden role="alert"></p>
        <div class="cta-row">
          <a class="btn btn-primary" href="/lobby.html?${q}">Abrir sala</a>
          <button type="button" class="btn btn-secondary" data-start-assembly>Iniciar asamblea</button>
          ${ctx.canCancel ? `<button type="button" class="btn btn-danger" data-cancel-assembly>Cancelar asamblea</button>` : ""}
        </div>
      </div>`;
    host.querySelector("[data-cancel-assembly]")?.addEventListener("click", () => ctx.onCancel?.());
    host.querySelector("[data-start-assembly]")?.addEventListener("click", () =>
      onRun({ key: "startAssembly", label: "Iniciar asamblea", needsPost: "start", href: null })
    );
    return;
  }

  const next = readiness?.nextAction;
  const allBlockingDone = Boolean(readiness?.readyToStart);

  if (allBlockingDone) {
    host.innerHTML = `
      <div class="ia-primary-action ia-primary-action--ready">
        <h3 class="ia-primary-action__title">${escapeHtml(action.label)}</h3>
        <p class="ia-primary-action__desc">${escapeHtml(action.description || "Todos los requisitos obligatorios están completos.")}</p>
        <div class="cta-row">
          <button type="button" class="btn btn-primary" data-primary="1">${escapeHtml(action.label)}</button>
        </div>
      </div>`;
    host.querySelector("[data-primary]")?.addEventListener("click", () => onRun(action));
    return;
  }

  if (next?.canAct && next.destinationKey) {
    const href = resolveDestination(next.destinationKey, {
      assemblyId: ctx.assemblyId,
      phId: assembly.propertyHorizontalId
    });
    host.innerHTML = `
      <div class="ia-primary-action">
        <h3 class="ia-primary-action__title">Siguiente paso</h3>
        <p class="ia-primary-action__desc">${escapeHtml(next.description || next.title || "")}</p>
        ${pending}
        <div class="cta-row">
          <a class="btn btn-primary" href="${href}">${escapeHtml(next.actionLabel || "Completar")} →</a>
        </div>
      </div>`;
    return;
  }

  if (next) {
    host.innerHTML = `
      <div class="ia-primary-action">
        <h3 class="ia-primary-action__title">Siguiente paso</h3>
        <p class="ia-primary-action__desc">${escapeHtml(next.description || next.title || "")}</p>
        ${pending}
        <p class="muted">No tiene permiso para completar este paso. Contacte al administrador de la propiedad.</p>
      </div>`;
    return;
  }

  host.innerHTML = `<p class="muted">Revise la preparación de la asamblea.</p>${pending}`;
}

/**
 * Compact readiness checklist for assembly overview (grid rows, not nested cards).
 */
export function renderReadinessCompact(panel, readiness, ctx) {
  if (!readiness) {
    panel.innerHTML = `<div class="ia-empty-state"><p>La preparación no está disponible.</p></div>`;
    return;
  }

  const checks = readiness.checks || [];
  const completed = readiness.completedChecks ?? checks.filter((c) => c.status === "Ready").length;
  const total = readiness.totalChecks ?? checks.length;

  const rowsHtml = checks
    .map((check) => {
      const meta = statusMeta(check);
      const canNavigate = Boolean(check.canAct && check.destinationKey && check.status !== "Ready" && check.status !== "NotApplicable" && !/agregar documentos/i.test(check.actionLabel || ""));
      const href = canNavigate ? resolveDestination(check.destinationKey, ctx) : null;
      const action =
        canNavigate && check.actionLabel
          ? `<a class="btn btn-ghost btn-sm" href="${href}">${escapeHtml(check.actionLabel)}</a>`
          : "";

      return `
        <div class="ia-readiness-row">
          <span class="ia-readiness-row__icon" aria-hidden="true">${meta.icon}</span>
          <span class="ia-readiness-row__name">${escapeHtml(check.title)}</span>
          <span class="ia-readiness-row__status">${escapeHtml(meta.label)}</span>
          ${action}
        </div>`;
    })
    .join("");

  panel.innerHTML = `
    <p class="readiness-progress" role="status">Preparación ${completed}/${total} con requisito cumplido. No acredita quórum ni voto.</p>
    <div class="ia-readiness-grid">${rowsHtml}</div>`;
}

/**
 * Horizontal quick links for assembly overview.
 */
export function renderQuickLinks(host, user, assemblyId, assembly = null) {
  const canComms = hasPermission(user, "communications:view");
  const canVote = hasPermission(user, "motion:create") || hasPermission(user, "vote:open");
  const canExp = hasPermission(user, "expediente:view");
  const q = `assemblyId=${encodeURIComponent(assemblyId)}`;
  const status = String(assembly?.status || "");
  const terminal = status === "Completed" || status === "Cancelled";

  const links = terminal
    ? [
        { href: `/minutes.html?${q}#sec-motions`, label: "Resultados" },
        { href: `/minutes.html?${q}`, label: "Acta" },
        canExp ? { href: `/expediente.html?${q}`, label: "Expediente" } : null,
        canVote ? { href: `/voting-studio.html?${q}`, label: "Consultar votaciones" } : null,
        { href: `/checkin.html?${q}`, label: "Participantes" }
      ]
    : [
        canComms ? { href: `/preparar.html?${q}`, label: "Convocatoria" } : null,
        { href: `/checkin.html?${q}`, label: "Participantes" },
        canVote ? { href: `/voting-studio.html?${q}`, label: "Votaciones" } : null,
        { href: `/lobby.html?${q}`, label: "Sala" },
        { href: `/minutes.html?${q}`, label: "Acta" }
      ];

  host.innerHTML = `<nav class="ia-quick-links" aria-label="Accesos rápidos">${links
    .filter(Boolean)
    .map((l) => `<a href="${l.href}">${escapeHtml(l.label)}</a>`)
    .join("")}</nav>`;
}

/**
 * @param {HTMLElement} host
 * @param {object} user
 * @param {string} assemblyId
 */
export function renderWorkspaceGroups(host, user, assemblyId) {
  const canComms = hasPermission(user, "communications:view");
  const canVote = hasPermission(user, "motion:create") || hasPermission(user, "vote:open");
  const canExp = hasPermission(user, "expediente:view");
  const canAudit = hasPermission(user, "audit:view");
  const op = isOperator(user);
  const q = `assemblyId=${encodeURIComponent(assemblyId)}`;

  const group = (title, links) =>
    links.length
      ? `<div class="workspace-group"><h3 class="workspace-group__title">${escapeHtml(title)}</h3><div class="cta-row">${links.join("")}</div></div>`
      : "";

  const link = (href, label, target = "") =>
    `<a class="btn btn-secondary" href="${href}"${target ? ` target="${target}" rel="noopener"` : ""}>${escapeHtml(label)}</a>`;

  host.innerHTML = [
    group("Preparación", [
      link(`/agenda.html?${q}`, "Agenda"),
      canComms ? link(`/preparar.html?${q}`, "Convocatoria") : "",
      link(`/checkin.html?${q}`, "Participantes"),
      canVote ? link(`/voting-studio.html?${q}`, "Votaciones") : ""
    ].filter(Boolean)),
    group("Durante asamblea", [
      link(`/checkin.html?${q}`, "Participantes"),
      link(`/lobby.html?${q}`, "Sala"),
      op ? link(`/projector.html?${q}`, "Proyector", "_blank") : ""
    ].filter(Boolean)),
    group("Después", [
      link(`/minutes.html?${q}`, "Acta"),
      canAudit ? link(`/evidence.html?${q}`, "Evidencias") : "",
      canExp ? link(`/expediente.html?${q}`, "Expediente") : ""
    ].filter(Boolean))
  ].join("");
}
