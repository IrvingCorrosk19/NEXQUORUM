/**
 * Shared IA page bootstrap for admin/operator shells.
 * Keeps one mental model: Propiedades → PH → Asamblea → módulo.
 */
import { api } from "./api.js";
import { me, logout, hasPermission } from "./auth.js";
import { isOwnerPortalUser } from "./roles.js";
import { mountIaShell, buildAssemblyBreadcrumbs, phHref } from "./ia-nav.js?v=flow6";
import { readIaContext, syncIaContextFromUrl, writeIaContext } from "./ia-context.js";
import { ensureActivePhClaim, hydratePhContext, loadMyMemberships } from "./ph-context.js";

const $ = (sel) => document.querySelector(sel);

/**
 * @param {{
 *   current: string,
 *   level?: "global"|"ph"|"assembly",
 *   requirePermission?: string|null,
 *   ownerRedirect?: string,
 *   allowOwnerPortal?: boolean,
 *   pageLabel?: string|null,
 *   inheritAssembly?: boolean,
 *   breadcrumbs?: {label:string, href?:string}[],
 *   resolveContext?: (user: object) => Promise<{
 *     phId?: string|null,
 *     phName?: string|null,
 *     assemblyId?: string|null,
 *     assemblyTitle?: string|null,
 *     breadcrumbs?: {label:string, href?:string}[]
 *   }>
 * }} opts
 */
export async function bootIaPage(opts) {
  const {
    current,
    level = "global",
    requirePermission = null,
    ownerRedirect = "/owner.html?denied=admin",
    allowOwnerPortal = false,
    pageLabel = null,
    breadcrumbs = [],
    resolveContext = null,
    inheritAssembly = true
  } = opts;

  let user;
  try {
    user = await me();
  } catch {
    location.href = "/";
    return null;
  }

  if (
    !allowOwnerPortal &&
    isOwnerPortalUser(user) &&
    !hasPermission(user, "ph:view") &&
    !hasPermission(user, "assembly:view")
  ) {
    location.href = ownerRedirect;
    return null;
  }

  if (requirePermission && !hasPermission(user, requirePermission)) {
    location.href = "/ph.html?denied=permission";
    return null;
  }

  const chip = $("#user-chip");
  if (chip) chip.textContent = user.displayName || user.email || "";
  const tenant = $("#nav-tenant");
  if (tenant) tenant.textContent = user.tenantCode || "Gobernanza";

  $("#btn-logout")?.addEventListener("click", async (ev) => {
    ev.preventDefault();
    await logout();
    location.href = "/";
  });

  const storedBeforeUrl = readIaContext();
  syncIaContextFromUrl();
  const stored = readIaContext();

  const params = new URLSearchParams(location.search);
  let phId = params.get("phId") || stored.phId || user.propertyHorizontalId || null;
  let assemblyId = params.get("assemblyId") || (inheritAssembly ? stored.assemblyId : null) || null;
  let phName = storedBeforeUrl.phName || null;
  if (params.get("phId") && String(storedBeforeUrl.phId || "") !== String(params.get("phId"))) {
    phName = null;
  }
  let assemblyTitle = stored.assemblyTitle || null;
  let assemblyStatus = stored.assemblyStatus || null;
  let crumbs = breadcrumbs;

  if (resolveContext) {
    const extra = await resolveContext(user);
    if (Object.prototype.hasOwnProperty.call(extra, "phId")) phId = extra.phId || null;
    else phId = extra.phId ?? phId;
    phName = extra.phName ?? phName;
    if (Object.prototype.hasOwnProperty.call(extra, "assemblyId")) assemblyId = extra.assemblyId || null;
    else assemblyId = extra.assemblyId ?? assemblyId;
    assemblyTitle = extra.assemblyTitle ?? assemblyTitle;
    assemblyStatus = extra.assemblyStatus ?? assemblyStatus;
    if (extra.breadcrumbs?.length) crumbs = extra.breadcrumbs;
  } else {
    if (assemblyId) {
      try {
        const a = await api(`/api/assemblies/${assemblyId}`);
        assemblyTitle = a.title || a.name || "Asamblea";
        phId = a.propertyHorizontalId || phId;
        assemblyStatus = a.status || assemblyStatus;
        if (a.propertyHorizontalName) phName = a.propertyHorizontalName;
      } catch {
        /* ignore */
      }
    }
    if (phId && !phName) {
      try {
        const list = await api("/api/ph");
        const row = (list || []).find((p) => String(p.id) === String(phId));
        phName = row?.name || null;
      } catch {
        /* ignore */
      }
    }
    if (!crumbs.length) {
      if (assemblyId) {
        crumbs = buildAssemblyBreadcrumbs({ phId, phName, assemblyId, assemblyTitle, pageLabel });
      } else {
        crumbs = [{ label: "Propiedades", href: "/ph.html" }];
        if (phName && phId) crumbs.push({ label: phName, href: phHref(phId, "resumen") });
        if (pageLabel) crumbs.push({ label: pageLabel });
      }
    }
  }

  if (!inheritAssembly && !params.get("assemblyId")) {
    assemblyId = null;
    assemblyTitle = null;
    assemblyStatus = null;
  }

  writeIaContext({
    phId,
    phName,
    assemblyId,
    assemblyTitle,
    assemblyStatus
  });

  try {
    const memberships = await loadMyMemberships();
    if (phId) {
      const row = (memberships || []).find((m) => String(m.propertyHorizontalId) === String(phId));
      if (row?.name) phName = row.name;
    }
    if (phId && String(user.propertyHorizontalId || "") !== String(phId)) {
      await ensureActivePhClaim(phId);
      user = (await me()) || user;
    }
    if (!assemblyId && pageLabel) {
      crumbs = [{ label: "Propiedades", href: "/ph.html" }];
      if (phName && phId) crumbs.push({ label: phName, href: phHref(phId, "resumen") });
      crumbs.push({ label: pageLabel });
    }
  } catch (err) {
    if (err?.status === 403 || err?.status === 404) {
      location.href = "/ph.html?denied=ph";
      return null;
    }
  }

  hydratePhContext({ phId, phName, user, bump: true });

  const resolvedLevel = assemblyId ? "assembly" : phId ? "ph" : level;

  mountIaShell(
    {
      level: resolvedLevel,
      user,
      phId,
      phName,
      assemblyId,
      assemblyTitle,
      assemblyStatus,
      current
    },
    { breadcrumbs: crumbs }
  );

  return { user, phId, phName, assemblyId, assemblyTitle, assemblyStatus };
}

/** Standard CSS link tags to inject if missing (for pages we only patch lightly). */
export const IA_CSS = [
  "/css/ia.css?v=ia3",
  "/css/ux-remediation.css?v=ux1",
  "/css/ux-ia-reeng.css?v=ia2"
];
