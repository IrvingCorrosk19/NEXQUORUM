import { api } from "./api.js";
import { hasPermission, logout, me } from "./auth.js";
import { initI18n } from "../i18n/i18n.js?v=labels-es1";
import { assemblyIdFromUrl, escapeHtml, qs, showToast } from "./ui.js";
import { showPageError } from "./app-feedback.js";
import { ensureAssemblyIdInUrl } from "./assembly-context.js";
import { bootIaPage } from "./ia-page.js?v=nav1";
import { mountReadinessActionBar } from "./readiness-actions.js?v=agenda-return1";
import { isReadinessReturnContext } from "./return-context.js";
import { startHybridShell } from "./hybrid-router.js?v=pres1";

let assemblyId = assemblyIdFromUrl();
let dirty = false;
let canManage = false;
let assemblyClosed = false;
let editingItemId = null;
let agendaOpener = null;

function showError(message) {
  showPageError(message);
}

function markDirty() {
  dirty = true;
}

async function loadAgenda() {
  const data = await api(`/api/assemblies/${assemblyId}/agenda`);
  const root = qs("#agenda-list");
  const items = data.items || [];
  const closedNote = assemblyClosed
    ? `<p class="muted">Agenda en solo lectura. La asamblea está cerrada y ya no se pueden agregar, editar ni ordenar puntos.</p>`
    : !canManage
      ? `<p class="muted">Tu rol puede ver la agenda, pero no editarla ni cambiar el orden.</p>`
      : "";
  if (!items.length) {
    root.innerHTML = `${closedNote}<p class="muted">${
      canManage && !assemblyClosed
        ? "No hay puntos de agenda. Agregue al menos uno para completar la preparación."
        : "No hay puntos de agenda."
    }</p>`;
    return;
  }
  root.innerHTML = `
    ${closedNote}
    <ol class="agenda-edit-list">
      ${items
        .map(
          (item) => `
        <li class="agenda-edit-item">
          <span class="agenda-edit-code">${escapeHtml(item.code || "")}</span>
          <span class="agenda-edit-title">${escapeHtml(item.title || "")}</span>
          ${item.isCompleted ? `<span class="badge badge-success">Finalizado</span>` : assemblyClosed && item.isActive ? `<span class="badge">Pendiente al cierre</span>` : item.isActive ? `<span class="badge badge-live">Activo</span>` : ""}
          ${agendaActions(item, items)}
        </li>`
        )
        .join("")}
    </ol>`;
  root.querySelectorAll("[data-activate]").forEach((btn) => {
    btn.addEventListener("click", () => activateAgendaItem(btn.getAttribute("data-activate"), btn));
  });
  root.querySelector("[data-complete]")?.addEventListener("click", (ev) => completeActiveAgendaItem(ev.currentTarget));
  root.querySelectorAll("[data-edit]").forEach((btn) => {
    btn.addEventListener("click", () => openAgendaDialog(items.find((item) => item.id === btn.getAttribute("data-edit")), btn));
  });
  root.querySelectorAll("[data-move]").forEach((btn) => {
    btn.addEventListener("click", () => moveAgendaItem(btn.getAttribute("data-move"), Number(btn.getAttribute("data-direction")), btn));
  });
}

function agendaActions(item, items) {
  if (!canManage || assemblyClosed) return "";
  if (item.isCompleted) {
    return `<span class="agenda-edit-actions text-secondary">Finalizado. No se edita ni se reordena.</span>`;
  }
  const index = items.findIndex((row) => row.id === item.id);
  const upBlocked = index <= 0 || items[index - 1]?.isCompleted;
  const downBlocked = index < 0 || index >= items.length - 1 || items[index + 1]?.isCompleted;
  return `<span class="agenda-edit-actions">
    <button type="button" class="btn btn-secondary btn-sm" data-edit="${escapeHtml(item.id)}">Editar</button>
    <button type="button" class="btn btn-secondary btn-sm" data-move="${escapeHtml(item.id)}" data-direction="-1" ${upBlocked ? "disabled" : ""}>Subir</button>
    <button type="button" class="btn btn-secondary btn-sm" data-move="${escapeHtml(item.id)}" data-direction="1" ${downBlocked ? "disabled" : ""}>Bajar</button>
    ${
      item.isActive
        ? `<button type="button" class="btn btn-secondary btn-sm" data-complete="1">Finalizar</button>`
        : `<button type="button" class="btn btn-secondary btn-sm" data-activate="${escapeHtml(item.id)}">Activar</button>`
    }
  </span>`;
}

function openAgendaDialog(item, opener) {
  editingItemId = item?.id || null;
  const title = qs("#agenda-dialog-title");
  if (title) title.textContent = item ? "Editar punto" : "Agregar punto";
  const code = qs("#agenda-code");
  const name = qs("#agenda-title");
  if (code) code.value = item?.code || "";
  if (name) name.value = item?.title || "";
  dirty = false;
  agendaOpener = opener || null;
  const dlg = qs("#dlg-agenda");
  if (dlg && !dlg.open) dlg.showModal();
  (name || title)?.focus();
}

async function moveAgendaItem(id, direction, button) {
  if (!id || !Number.isFinite(direction)) return;
  button.disabled = true;
  try {
    await api(`/api/assemblies/${assemblyId}/agenda/${id}/move`, {
      method: "POST",
      body: { direction }
    });
    await loadAgenda();
    showToast("Orden actualizado", "success");
    showError("");
  } catch (e) {
    showError(e.message || "No se pudo cambiar el orden");
    button.disabled = false;
  }
}

async function activateAgendaItem(id, button) {
  if (!id) return;
  button.disabled = true;
  try {
    await api(`/api/assemblies/${assemblyId}/agenda/active`, {
      method: "POST",
      body: { agendaItemId: id }
    });
    await loadAgenda();
    showToast("Punto activado", "success");
    showError("");
  } catch (e) {
    showError(e.message || "No se pudo activar el punto");
    button.disabled = false;
  }
}

async function completeActiveAgendaItem(button) {
  button.disabled = true;
  try {
    await api(`/api/assemblies/${assemblyId}/agenda/complete`, { method: "POST" });
    await loadAgenda();
    showToast("Punto finalizado", "success");
    showError("");
  } catch (e) {
    showError(e.message || "No se pudo finalizar el punto");
    button.disabled = false;
  }
}

function savedAgendaCount() {
  return document.querySelectorAll("#agenda-list .agenda-edit-item").length;
}

function pendingAgendaInput() {
  return {
    title: qs("#agenda-title")?.value.trim() || "",
    code: qs("#agenda-code")?.value.trim() || ""
  };
}

async function saveAgendaItem() {
  const title = qs("#agenda-title").value.trim();
  if (!title) {
    showError("El título es obligatorio.");
    return false;
  }
  const code = qs("#agenda-code").value.trim();
  try {
    if (editingItemId) {
      await api(`/api/assemblies/${assemblyId}/agenda/${editingItemId}`, {
        method: "PUT",
        body: { code, title }
      });
    } else {
      await api(`/api/assemblies/${assemblyId}/agenda`, {
        method: "POST",
        body: { ordinal: 0, code, title }
      });
    }
    qs("#agenda-title").value = "";
    qs("#agenda-code").value = "";
    dirty = false;
    await loadAgenda();
    const dlg = qs("#dlg-agenda");
    if (dlg?.open) dlg.close();
    showToast(editingItemId ? "Punto actualizado" : "Punto agregado", "success");
    editingItemId = null;
    showError("");
    return true;
  } catch (e) {
    showError(e.message || "No se pudo guardar");
    showToast(e.message, "error");
    return false;
  }
}

async function saveAndReturnAgenda() {
  const pending = pendingAgendaInput();
  if (!pending.title && !pending.code) {
    if (savedAgendaCount() > 0) {
      showError("");
      dirty = false;
      return true;
    }
    showError("Agrega al menos un punto de agenda.");
    return false;
  }
  return saveAgendaItem();
}

async function init() {
  await initI18n();
  assemblyId = assemblyIdFromUrl() || assemblyId;

  if (!assemblyId) {
    showError("Falta assemblyId");
    return;
  }
  if (ensureAssemblyIdInUrl(assemblyId, { hard: true })) return;

  let user;
  try {
    user = await me();
  } catch {
    location.href = "/";
    return;
  }

  qs("#btn-logout")?.addEventListener("click", async () => {
    await logout();
    location.href = "/";
  });

  await bootIaPage({ current: "asm-agenda", pageLabel: "Agenda" });

  let assembly;
  try {
    assembly = await api(`/api/assemblies/${assemblyId}`);
    qs("#assembly-label").textContent = `${assembly.propertyHorizontalName || ""} · ${assembly.title || ""}`;
  } catch (e) {
    showError(e.message);
    return;
  }

  canManage = hasPermission(user, "agenda:manage");
  assemblyClosed = assembly.status === "Completed" || assembly.status === "Cancelled";
  if (!canManage || assemblyClosed) {
    const panel = qs("#add-panel");
    if (panel) panel.hidden = true;
  }
  if (assemblyClosed) {
    qs("#agenda-form")?.querySelectorAll("input, button").forEach((el) => {
      el.disabled = true;
    });
  }

  await loadAgenda();

  qs("#btn-open-agenda")?.addEventListener("click", (ev) => {
    openAgendaDialog(null, ev.currentTarget);
  });
  const closeAgendaDialog = () => {
    if (dirty && !window.confirm("Hay cambios sin guardar. ¿Cerrar de todos modos?")) return;
    dirty = false;
    qs("#dlg-agenda")?.close();
  };
  qs("#agenda-dialog-close")?.addEventListener("click", closeAgendaDialog);
  qs("#agenda-dialog-cancel")?.addEventListener("click", closeAgendaDialog);
  qs("#dlg-agenda")?.addEventListener("close", () => agendaOpener?.focus?.());
  qs("#dlg-agenda")?.addEventListener("cancel", (ev) => {
    if (!dirty) return;
    ev.preventDefault();
    if (window.confirm("Hay cambios sin guardar. ¿Cerrar de todos modos?")) {
      dirty = false;
      qs("#dlg-agenda")?.close();
    }
  });
  qs("#agenda-form")?.addEventListener("input", markDirty);
  qs("#agenda-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!canManage || assemblyClosed) return;
    await saveAgendaItem();
  });

  if (!assemblyClosed && isReadinessReturnContext()) {
    mountReadinessActionBar({
      assemblyId,
      getDirty: () => dirty,
      setDirty: (v) => {
        dirty = v;
      },
      onSave: saveAgendaItem,
      onSaveReturn: saveAndReturnAgenda,
      saveLabel: "Guardar punto",
      hint: "Estás completando la preparación de esta asamblea — Agenda."
    });
  }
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
  /* page-level listeners are wiped with #main swap; abort in-flight via hybrid */
}

export async function canLeave() {
  if (!dirty) return true;
  try {
    const { confirmDialog } = await import("./ui.js");
    return Boolean(
      await confirmDialog({
        title: "Cambios sin guardar",
        body: "Hay cambios sin guardar en la agenda. ¿Salir de todas formas?",
        confirmLabel: "Salir",
        cancelLabel: "Seguir editando",
        danger: true
      })
    );
  } catch {
    return true;
  }
}

export async function dispose() {
  await unmount();
}

if (!window.__ASAM_SOFT_MOUNTING__ && !window.__ASAM_HYBRID__) {
  mount().catch((error) => {
    console.error(error);
  });
}