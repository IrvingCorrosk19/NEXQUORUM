import { api, cachedGet, invalidateCachedGet } from "./api.js";
import { hasPermission, logout, me } from "./auth.js";
import { createAssemblyConnection, ensureSignalR } from "./signalr-client.js";
import { historicalOverviewUrl, isTerminalStatus } from "./assembly-lifecycle.js";
import { contributingPeople, renderQuorum, renderQuorumCard } from "./quorum.js?v=vps10b";
import { castVote, closeVoting, getMyVoteStatus, openVoting, mapOpenVotingError, renderVotePanel, tallyFromCastReceipt, voteResultPhrase } from "./voting.js?v=vps16";
import { createLiveVotingWorkspace } from "./live-voting-workspace.js?v=vote3";
import { createMobileVotingController } from "./mobile-voting-sheet.js?v=vps16";
import {
  resolveContextualGuide,
  renderContextualGuide,
  explainBlockCode,
  isStageGuideMinimized,
  setStageGuideMinimized,
  isWaitingBannerMinimized,
  setWaitingBannerMinimized,
  renderStageGuideChip,
  hideStageGuideChip
} from "./contextual-guide.js?v=flow15";
import {
  completeFloor,
  cancelOwnFloor,
  completeOwnFloor,
  getQueue,
  grantFloor,
  rejectFloor,
  renderSpeakerQueue,
  requestFloor,
  skipFloor,
  activeSpeakerQueue,
  queuePositionFor
} from "./speakers.js?v=labels-es1";
import { completeActiveAgendaItem, renderAgenda, setActiveAgendaItem } from "./agenda.js?v=vps8";
import {
  claimScreenShare,
  connectLiveKit,
  cancelPendingMedia,
  disconnectLiveKit,
  enumerateMediaDevices,
  fetchJoinToken,
  fetchRoomInfo,
  getCanPublishScreenShare,
  getLiveKitDiagnostics,
  getLiveKitParticipantCounts,
  getLocalPublishIntent,
  getMediaConnectionState,
  highlightOfficialSpeaker,
  isLiveKitConnected,
  isLocalScreenShareActive,
  listIncidents,
  loadDevicePrefs,
  normalizeMediaIdentity,
  releaseScreenShare,
  renderAvBlocked,
  retryLocalMedia,
  setIncidentHandler,
  setLocalCameraEnabled,
  setLocalMicrophoneEnabled,
  setLocalScreenShareEnabled,
  setLocalScreenShareEndedHandler,
  setMediaViewMode,
  setScreenShareLayoutActive,
  supportsDisplayMedia,
  switchLocalDevices,
  syncHandRaisedIndicators,
  unlockRemoteAudio
} from "./meeting.js?v=vps10";
import { initI18n, statusLabel, t } from "../i18n/i18n.js?v=vps16";
import {
  assemblyIdFromUrl,
  confirmDialog,
  escapeHtml,
  formatDuration,
  qs,
  setConnectionLostVisible,
  showToast
} from "./ui.js";
import { AppFeedback } from "./app-feedback.js";
import { hydrateRoomState, resumeAssembly } from "./room-state.js";
import {
  attachJoinSummonListener,
  canSummonParticipants,
  confirmAndSummonAll,
  renderSummonActionsHtml,
  showSummonToast,
  summonParticipant
} from "./join-summon.js";
import { runWithButton } from "./loading.js";
import { isOperator, resolveViewerRole } from "./roles.js";
import { ensureAssemblyIdOrRedirect } from "./assembly-context.js";
import { redirectToHttpsForMedia } from "./secure-context.js";

let assemblyId = assemblyIdFromUrl();

const els = {
  room: qs(".room"),
  phName: qs("#ph-name"),
  assemblyTitle: qs("#assembly-title"),
  quorum: qs("#quorum-chip"),
  connection: qs("#connection-state"),
  speakerName: qs("#speaker-name"),
  speakerMeta: qs("#speaker-meta"),
  statusLine: qs("#status-line"),
  waitingBanner: qs("#waiting-room-banner"),
  waitingTitle: qs("#waiting-room-title"),
  waitingBody: qs("#waiting-room-body"),
  stageGuideChip: qs("#cx-guide-stage-chip"),
  waitingChip: qs("#waiting-room-chip"),
  participants: qs("#participant-strip"),
  participantCount: qs("#participant-count"),
  agenda: qs("#agenda-panel"),
  motion: qs("#motion-panel"),
  vote: qs("#vote-panel"),
  speakers: qs("#speaker-panel"),
  video: qs("#video-mount"),
  alert: qs("#room-alert"),
  liveChip: qs("#live-chip"),
  liveLabel: qs("#live-label"),
  duration: qs("#duration-label"),
  viewMode: qs("#view-mode"),
  userChip: qs("#user-chip")
};

const state = {
  user: null,
  viewerRole: "Owner",
  assembly: null,
  agenda: null,
  queue: null,
  quorum: null,
  motion: null,
  motions: [],
  session: null,
  tally: null,
  myVote: null,
  myVoteStatus: null,
  participants: new Map(),
  startedAtUtc: null,
  hub: null,
  intentionalDisconnect: false,
  connectionStatus: "connecting",
  recording: null,
  recordingStartedAt: null,
  screenShare: null,
  screenShareBusy: false,
  /** @type {Map<string, { status: string, detail?: string, at: number }>} */
  summonByUser: new Map()
};

let durationTimer = null;
let mediaControlsWired = false;
let recordingTimer = null;
let controlBarIdleTimer = null;
/** Mutex for raise-hand / cancel / complete-own — prevents double-submit races. */
let handActionBusy = false;
let agendaAdvanceBusy = false;
/** Transient UX phase: idle | requesting | cancelling | completing */
let handPhase = "idle";
let lastFloorToastId = null;
let lastMicGateFloorId = null;
let mobileVoting = null;

function ensureMobileVoting() {
  if (mobileVoting || !assemblyId) return mobileVoting;
  mobileVoting = createMobileVotingController({
    assemblyId,
    getState: () => ({
      session: state.session,
      motion: state.motion,
      myVote: state.myVote,
      myVoteStatus: state.myVoteStatus,
      viewerRole: state.viewerRole,
      user: state.user
    }),
    canCastPermission: () => hasPermission(state.user, "vote:cast"),
    onReceipt: (receipt) => {
      if (!receipt) return;
      if (receipt.__statusOnly) {
        state.myVoteStatus = receipt.status || state.myVoteStatus;
        if (receipt.evidenceId) {
          state.myVote = {
            evidenceId: receipt.evidenceId,
            castAtUtc: receipt.castAtUtc
          };
        }
        refreshPanels();
        mobileVoting?.sync();
        return;
      }
      state.myVote = {
        evidenceId: receipt.evidenceId || receipt.EvidenceId,
        castAtUtc: receipt.castAtUtc || receipt.CastAtUtc
      };
      state.myVoteStatus = {
        ...(state.myVoteStatus || {}),
        status: "ALREADY_VOTED",
        evidenceId: state.myVote.evidenceId,
        castAtUtc: state.myVote.castAtUtc
      };
      const merged = tallyFromCastReceipt(receipt, state.tally, state.session);
      if (merged) state.tally = merged;
      refreshPanels();
      mobileVoting?.sync();
    }
  });
  return mobileVoting;
}

const liveWorkspace = createLiveVotingWorkspace({
  getAssemblyId: () => assemblyId,
  getUser: () => state.user,
  getAgenda: () => state.agenda,
  getMotions: () => state.motions || [],
  getSession: () => state.session,
  getMotion: () => state.motion,
  refreshRoom: async () => {
    try {
      const room = await hydrateRoomState(assemblyId, {
        userId: state.user?.userId || state.user?.id
      });
      state.motion = room?.motion && !isFinishedMotion(room.motion) ? room.motion : null;
      const roomOpen = room?.session?.status === "Open" || room?.session?.Status === "Open";
      if (roomOpen) {
        state.session = room.session;
        if (room?.tally) state.tally = room.tally;
        if (room?.myVote) state.myVote = room.myVote;
      } else {
        state.session = null;
        state.tally = null;
        state.myVote = null;
        state.myVoteStatus = null;
      }
      if (room?.agenda) state.agenda = room.agenda;
      const motions = await fetchAssemblyMotions({ force: true }).catch(() => null);
      if (Array.isArray(motions)) state.motions = motions;
      if (room?.session?.status === "Open" || room?.session?.Status === "Open") {
        ensureMobileVoting()?.onOpened();
      } else {
        ensureMobileVoting()?.sync();
      }
    } catch {
      /* keep local */
    }
    refreshPanels();
  },
  onMotionChanged: () => refreshPanels()
});
let drawersWired = false;
let connectionLostTimer = null;

function speakerStatus(item) {
  return String(item?.status ?? item?.Status ?? "").toLowerCase();
}

function sameUserId(a, b) {
  if (a == null || b == null) return false;
  return String(a).replace(/-/g, "").toLowerCase() === String(b).replace(/-/g, "").toLowerCase();
}

function mySpeakerRequest() {
  const uid = state.user?.userId || state.user?.id;
  const name = state.user?.displayName;
  return (
    state.queue?.queue?.find((s) => {
      if (speakerStatus(s) !== "requested") return false;
      const sid = s.userId ?? s.UserId;
      const dname = s.displayName ?? s.DisplayName;
      return sameUserId(sid, uid) || (!!name && dname === name);
    }) || null
  );
}

function myGrantedFloor() {
  const current = state.queue?.queue?.find(
    (s) => s.id === state.queue.currentSpeakerRequestId || s.Id === state.queue.currentSpeakerRequestId
  );
  if (!current) return null;
  const uid = state.user?.userId || state.user?.id;
  const sid = current.userId ?? current.UserId;
  const dname = current.displayName ?? current.DisplayName;
  if (sameUserId(sid, uid) || dname === state.user?.displayName) {
    return current;
  }
  return null;
}

function isMeetingModerator() {
  return state.viewerRole === "Operator" || hasPermission(state.user, "meeting:moderate");
}

/** Participants may open the mic only while the mesa has granted them the floor. */
function canUseMicrophone() {
  return isMeetingModerator() || Boolean(myGrantedFloor());
}

function myQueuePosition() {
  const mine = mySpeakerRequest();
  if (!mine) return null;
  return queuePositionFor(state.queue, mine.id || mine.Id);
}

function mapSpeakerError(error) {
  const raw = String(error?.message || error || "");
  const lower = raw.toLowerCase();
  const code = String(error?.code || error?.payload?.extensions?.code || "").toUpperCase();

  if (
    code === "SPEAKER_NO_ACTIVE_REQUEST" ||
    lower.includes("no active speaker request") ||
    lower.includes("no request found") ||
    (lower.includes("speaker request") && lower.includes("not found"))
  ) {
    return { kind: "hydrate", message: null };
  }
  if (lower.includes("already have the floor")) {
    return { kind: "hydrate", message: null };
  }
  if (error?.status === 403 || code.includes("FORBIDDEN") || lower.includes("forbidden")) {
    return { kind: "auth", message: t("assembly.speakerForbidden") || "No tienes permiso para esta acción." };
  }
  if (error?.status === 0 || lower.includes("failed to fetch") || lower.includes("network")) {
    return {
      kind: "network",
      message: t("assembly.speakerNetworkError") || "No pudimos actualizar tu solicitud. Intenta nuevamente."
    };
  }
  if (error?.status >= 500) {
    return {
      kind: "server",
      message: t("assembly.speakerServerError") || "No pudimos completar la acción. Intenta nuevamente."
    };
  }
  if (/^[A-Za-z][A-Za-z0-9 .,'"_:-]{8,}$/.test(raw) && !/[áéíóúñ¿¡]/i.test(raw)) {
    return {
      kind: "generic",
      message: t("assembly.speakerGenericError") || "No pudimos actualizar tu solicitud de palabra."
    };
  }
  return { kind: "user", message: raw };
}

function mapCastError(error) {
  const code = String(error?.code || error?.payload?.extensions?.code || "").toUpperCase();
  const msg = String(error?.message || "");
  const block = explainBlockCode(code, msg);
  if ([
    "NOT_PRESENT","NOT_ACCREDITED","NOT_ELIGIBLE","NOT_PARTICIPANT","VOTING_NOT_OPEN","MOTION_NOT_PRESENTED",
    "VOTING_CLOSED","COEFFICIENT_CONFIGURATION_INVALID","ASSEMBLY_CLOSED","ASSEMBLY_NOT_ACTIVE"
  ].includes(code)) {
    return `${block.title}. ${block.explanation} ${block.next}`;
  }
  if (code === "ALREADY_VOTED" || code === "VOTE_CHOICE_CONFLICT" || /already voted|doble voto|no permite cambiarlo/i.test(msg)) {
    return t("voting.alreadyVoted") || t("voting.alreadyRegistered");
  }
  if (code === "NOT_PRESENT" || code === "NOT_ACCREDITED") return t("voting.needPresence") || "Debes estar presente en la asamblea para votar.";
  if (code === "NOT_ELIGIBLE" || code === "NOT_PARTICIPANT") return t("voting.notEligible");
  if (code === "VOTING_NOT_OPEN" || code === "MOTION_NOT_PRESENTED") {
    return t("voting.notOpenYet");
  }
  if (code === "VOTING_CLOSED" || /cerrad|closed/i.test(msg)) {
    return t("voting.votingClosed") || t("voting.votingFinished");
  }
  if (code === "COEFFICIENT_CONFIGURATION_INVALID") {
    return msg || t("voting.coeffBlocked");
  }
  if (code === "ASSEMBLY_CLOSED" || code === "ASSEMBLY_NOT_ACTIVE") {
    return t("voting.assemblyNotActive");
  }
  return msg || t("voting.castFailed");
}

async function hydrateSpeakerQueue() {
  try {
    state.queue = await getQueue(assemblyId);
  } catch {
    /* keep last known */
  }
  refreshPanels();
  syncMeetingControlBar();
  syncFloorBanner();
}

function requestedHands() {
  return (state.queue?.queue || []).filter((s) => speakerStatus(s) === "requested");
}

function closeMeetingDrawers() {
  ["#participants-drawer", "#speaker-queue-drawer", "#more-menu-drawer"].forEach((sel) => {
    const el = qs(sel);
    if (el) el.hidden = true;
  });
  const backdrop = qs("#meeting-drawer-backdrop");
  if (backdrop) backdrop.hidden = true;
  document.body.classList.remove("meeting-drawer-open");
}

function openMeetingDrawer(id) {
  closeMeetingDrawers();
  const el = qs(id);
  const backdrop = qs("#meeting-drawer-backdrop");
  if (!el) return;
  el.hidden = false;
  if (backdrop) backdrop.hidden = false;
  document.body.classList.add("meeting-drawer-open");
  el.querySelector("button, [href], input, select")?.focus?.();
}

function revealControlBar() {
  const bar = qs("#meeting-control-bar");
  if (!bar) return;
  bar.classList.remove("is-hidden");
  bar.classList.add("is-visible");
  if (controlBarIdleTimer) clearTimeout(controlBarIdleTimer);
  const pinned =
    state.session?.status === "Open" ||
    bar.dataset.autohide !== "true" ||
    window.matchMedia("(max-width: 767px)").matches ||
    document.body.classList.contains("meeting-drawer-open");
  if (pinned) return;
  controlBarIdleTimer = window.setTimeout(() => {
    if (document.activeElement?.closest?.("#meeting-control-bar")) return;
    bar.classList.add("is-hidden");
    bar.classList.remove("is-visible");
  }, 3500);
}

function wireRoomViewportChrome() {
  const room = document.querySelector(".room--meeting-ux");
  if (!room) return;

  const toggle = qs("#btn-toggle-sidebar");
  const backdrop = qs("#ops-panel-backdrop");
  const sidebar = qs("#governance-sidebar");
  const mqDrawer = window.matchMedia("(max-width: 1279px)");
  const mqPhone = window.matchMedia("(max-width: 767px)");
  const contentTabs = qs("#room-content-tabs");

  const syncBackdrop = () => {
    if (!backdrop) return;
    // Phones use in-flow ocean tabs — no modal drawer backdrop.
    const show = mqDrawer.matches && !mqPhone.matches && !room.classList.contains("sidebar-collapsed");
    backdrop.hidden = !show;
  };

  const syncPhoneChrome = () => {
    if (contentTabs) contentTabs.hidden = !mqPhone.matches;
    if (toggle) toggle.hidden = mqPhone.matches;
    if (mqPhone.matches) {
      room.classList.remove("sidebar-collapsed");
      if (sidebar) sidebar.setAttribute("aria-hidden", "false");
    }
    syncBackdrop();
  };

  const applyCollapsed = (collapsed) => {
    if (mqPhone.matches) {
      room.classList.remove("sidebar-collapsed");
      syncPhoneChrome();
      return;
    }
    room.classList.toggle("sidebar-collapsed", collapsed);
    if (toggle) {
      toggle.setAttribute("aria-pressed", String(!collapsed));
      toggle.textContent = collapsed ? "Panel" : "Cerrar";
      toggle.setAttribute("aria-expanded", String(!collapsed));
    }
    if (sidebar) {
      sidebar.setAttribute("aria-hidden", String(collapsed && mqDrawer.matches));
    }
    syncBackdrop();
    try {
      localStorage.setItem("asambleas.room.sidebarCollapsed", collapsed ? "1" : "0");
    } catch {
      /* ignore */
    }
  };

  if (toggle) {
    let collapsed = false;
    try {
      collapsed = localStorage.getItem("asambleas.room.sidebarCollapsed") === "1";
    } catch {
      collapsed = false;
    }
    if (mqPhone.matches) {
      collapsed = false;
    } else if (mqDrawer.matches) {
      collapsed = true;
    } else if (!collapsed && window.matchMedia("(min-width: 1280px) and (max-height: 720px)").matches) {
      collapsed = true;
    }
    applyCollapsed(collapsed);
    toggle.addEventListener("click", () => {
      applyCollapsed(!room.classList.contains("sidebar-collapsed"));
      if (!room.classList.contains("sidebar-collapsed") && mqDrawer.matches && !mqPhone.matches) {
        sidebar?.querySelector(".sidebar-tab, .section-title, button, a")?.focus?.();
      } else {
        toggle.focus();
      }
    });
  }

  backdrop?.addEventListener("click", () => applyCollapsed(true));
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (!mqDrawer.matches || mqPhone.matches) return;
    if (room.classList.contains("sidebar-collapsed")) return;
    applyCollapsed(true);
    toggle?.focus();
  });
  mqDrawer.addEventListener?.("change", () => {
    if (mqPhone.matches) applyCollapsed(false);
    else if (mqDrawer.matches) applyCollapsed(true);
    else syncBackdrop();
    syncPhoneChrome();
  });
  mqPhone.addEventListener?.("change", () => {
    applyCollapsed(mqPhone.matches ? false : true);
    syncPhoneChrome();
  });

  const tabs = [...document.querySelectorAll("[data-sidebar-tab]")];
  const roomTabs = [...document.querySelectorAll("[data-room-tab]")];
  const panels = [...document.querySelectorAll("[data-sidebar-panel]")];
  const activate = (key) => {
    const resolved = key || "agenda";
    tabs.forEach((tab) => {
      const on = tab.getAttribute("data-sidebar-tab") === resolved;
      tab.setAttribute("aria-selected", String(on));
    });
    roomTabs.forEach((tab) => {
      const on = tab.getAttribute("data-room-tab") === resolved;
      tab.setAttribute("aria-selected", String(on));
    });
    panels.forEach((panel) => {
      const on = panel.getAttribute("data-sidebar-panel") === resolved;
      panel.classList.toggle("is-mobile-active", on);
      if (panel.id === "panel-people") {
        panel.hidden = !on;
      }
    });
    if (resolved === "people") {
      renderPeoplePanel();
    }
  };
  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const key = tab.getAttribute("data-sidebar-tab") || "agenda";
      if (key === "chat") {
        setChatOpen(true);
        return;
      }
      activate(key);
    });
  });
  roomTabs.forEach((tab) => {
    tab.addEventListener("click", () => activate(tab.getAttribute("data-room-tab") || "vote"));
  });
  const initial = state.session?.status === "Open" ? "vote" : "agenda";
  activate(initial);
  syncPhoneChrome();
  room.__activateRoomTab = activate;
}

function syncMeetingControlBar() {
  const micBtn = qs("#btn-mic");
  const camBtn = qs("#btn-cam");
  const handBtn = qs("#btn-hand");
  const queueBtn = qs("#btn-queue");
  const peopleBadge = qs("#people-count-badge");
  const queueBadge = qs("#queue-count-badge");
  const intent = getLocalPublishIntent();
  const micOn = Boolean(intent.mic);
  const camOn = Boolean(intent.camera);
  const handUp = Boolean(mySpeakerRequest());
  const hasFloor = Boolean(myGrantedFloor());
  const hands = requestedHands();
  const people = state.participants.size;

  if (micBtn) {
    const micAllowed = canUseMicrophone();
    micBtn.disabled = !micAllowed;
    micBtn.setAttribute("aria-pressed", String(micOn && micAllowed));
    micBtn.classList.toggle("is-off", !micOn || !micAllowed);
    const micLabel = !micAllowed
      ? t("assembly.floorMicLocked") || "Pida la palabra para activar el micrófono."
      : micOn
        ? t("lobby.muteMic")
        : t("lobby.unmuteMic");
    micBtn.setAttribute("aria-label", micLabel);
    micBtn.title = micLabel;
  }
  if (camBtn) {
    camBtn.setAttribute("aria-pressed", String(camOn));
    camBtn.setAttribute(
      "aria-label",
      camOn ? t("lobby.turnCameraOff") : t("lobby.turnCameraOn")
    );
    camBtn.classList.toggle("is-off", !camOn);
    camBtn.title = camOn ? t("lobby.turnCameraOff") : t("lobby.turnCameraOn");
  }
  if (handBtn) {
    const busy =
      handActionBusy ||
      handPhase === "requesting" ||
      handPhase === "cancelling" ||
      handPhase === "completing";
    const pos = myQueuePosition();
    handBtn.disabled = Boolean(busy);
    // Floor holder must always be able to end their turn once not mid-flight.
    if (hasFloor && handPhase === "idle" && !handActionBusy) {
      handBtn.disabled = false;
    }
    handBtn.setAttribute("aria-busy", String(busy));
    handBtn.setAttribute("aria-pressed", String(handUp || hasFloor));
    handBtn.classList.toggle("is-active", handUp && !hasFloor);
    handBtn.classList.toggle("has-floor", hasFloor);

    let handLabel;
    let shortLabel;
    let handState;
    if (handPhase === "requesting") {
      handLabel = t("assembly.requestingFloor") || "Enviando solicitud…";
      shortLabel = t("assembly.requestingFloorShort") || "Enviando…";
      handState = "requesting";
    } else if (handPhase === "cancelling") {
      handLabel = t("assembly.cancellingFloor") || "Cancelando…";
      shortLabel = t("assembly.cancellingFloorShort") || "Cancelando…";
      handState = "cancelling";
    } else if (handPhase === "completing") {
      handLabel = t("assembly.completingFloor") || "Finalizando…";
      shortLabel = t("assembly.completingFloorShort") || "Finalizando…";
      handState = "completing";
    } else if (hasFloor) {
      handLabel = t("assembly.completeOwnFloor") || "Finalizar intervención";
      shortLabel = t("assembly.completeOwnFloorShort") || "Finalizar";
      handState = "floor";
      // Never leave the governance "you have the floor" copy on the action button.
    } else if (handUp) {
      handLabel =
        pos != null
          ? t("assembly.queuedCancel", { n: pos }) || `En cola · #${pos} · Cancelar`
          : t("assembly.cancelSpeakRequest") || "Cancelar solicitud";
      shortLabel =
        pos != null
          ? t("assembly.queuedShort", { n: pos }) || `#${pos}`
          : t("assembly.lowerHandShort") || "Bajar";
      handState = "raised";
    } else {
      handLabel = t("assembly.requestSpeak") || "Pedir palabra";
      shortLabel = t("assembly.raiseHandShort") || "Palabra";
      handState = "idle";
    }

    handBtn.setAttribute("aria-label", handLabel);
    handBtn.title = handLabel;
    const label = handBtn.querySelector(".mcb-label");
    if (label) label.textContent = shortLabel;
    handBtn.dataset.handState = handState;
  }
  if (queueBtn) {
    const canMod = hasPermission(state.user, "meeting:moderate");
    queueBtn.hidden = !canMod;
    if (queueBadge) {
      queueBadge.hidden = hands.length === 0;
      queueBadge.textContent = String(hands.length);
    }
    queueBtn.setAttribute(
      "aria-label",
      `${t("assembly.speakerRequests") || "Solicitudes de palabra"}${hands.length ? ` ${hands.length}` : ""}`
    );
  }
  if (peopleBadge) {
    peopleBadge.hidden = people === 0;
    peopleBadge.textContent = String(people);
  }
  const peopleBtn = qs("#btn-people");
  if (peopleBtn) {
    peopleBtn.setAttribute(
      "aria-label",
      `${t("assembly.participants")}${people ? ` ${people}` : ""}`
    );
  }

  syncScreenShareUi();

  const votingChip = qs("#voting-open-chip");
  if (votingChip) votingChip.hidden = state.session?.status !== "Open";

  const endMore = qs("#btn-end-more");
  if (endMore) {
    const canClose = hasPermission(state.user, "assembly:close");
    const status = state.assembly?.status;
    endMore.hidden = !(canClose && (status === "InProgress" || status === "Paused"));
  }

  syncGovernanceSpeakerChip();
  syncHandTiles();
  revealControlBar();
}

function syncGovernanceSpeakerChip() {
  const chip = qs("#governance-speaker-chip");
  if (!chip) return;
  const current = state.queue?.queue?.find((s) => s.id === state.queue.currentSpeakerRequestId);
  if (!current) {
    chip.hidden = true;
    chip.innerHTML = "";
    return;
  }
  const participant = [...state.participants.values()].find((p) => p.userId === current.userId);
  chip.hidden = false;
  chip.innerHTML = `
    <span class="gsc-eyebrow">${escapeHtml(t("assembly.hasFloor") || "TIENE LA PALABRA")}</span>
    <strong>${escapeHtml(friendlyParticipantName(participant || current))}</strong>
    <span class="gsc-meta">${escapeHtml(participant?.unitCode || "")}</span>`;
}

function normalizeScreenShare(payload) {
  if (!payload) return null;
  const inner = payload.state || payload.State || payload;
  return {
    assemblyId: inner.assemblyId || inner.AssemblyId || null,
    isActive: Boolean(inner.isActive ?? inner.IsActive),
    presenterUserId: inner.presenterUserId || inner.PresenterUserId || null,
    presenterDisplayName: inner.presenterDisplayName || inner.PresenterDisplayName || null,
    startedAtUtc: inner.startedAtUtc || inner.StartedAtUtc || null,
    currentUserCanStart: Boolean(inner.currentUserCanStart ?? inner.CurrentUserCanStart),
    currentUserIsPresenter: Boolean(inner.currentUserIsPresenter ?? inner.CurrentUserIsPresenter),
    currentUserCanForceStop: Boolean(inner.currentUserCanForceStop ?? inner.CurrentUserCanForceStop)
  };
}

function applyScreenShareState(payload, { toast = false } = {}) {
  const next = normalizeScreenShare(payload);
  const prevActive = Boolean(state.screenShare?.isActive);
  state.screenShare = next;
  setScreenShareLayoutActive(Boolean(next?.isActive));
  syncScreenShareUi();
  if (toast && next?.isActive && !prevActive) {
    const name = next.presenterDisplayName || "Alguien";
    showToast(
      next.currentUserIsPresenter
        ? "● Estás compartiendo tu pantalla"
        : `🖥 ${name} está compartiendo pantalla`,
      "info"
    );
  } else if (toast && prevActive && !next?.isActive) {
    showToast("Presentación finalizada", "info");
  }
}

function syncScreenShareUi() {
  const btn = qs("#btn-screen");
  const banner = qs("#screen-share-banner");
  const share = state.screenShare;
  const canPerm =
    hasPermission(state.user, "meeting:screenshare") ||
    hasPermission(state.user, "meeting:moderate");
  const canStart =
    Boolean(share?.currentUserCanStart) ||
    (canPerm && !share?.isActive && getCanPublishScreenShare());
  const isPresenter = Boolean(share?.currentUserIsPresenter) || isLocalScreenShareActive();
  const canForce = Boolean(share?.currentUserCanForceStop);
  const active = Boolean(share?.isActive);

  if (btn) {
    const showBtn = canPerm || isPresenter || (active && canForce);
    btn.hidden = !showBtn;
    btn.disabled = Boolean(state.screenShareBusy) || (!supportsDisplayMedia() && !isPresenter);
    btn.classList.toggle("is-active", isPresenter || active);
    btn.classList.toggle("is-sharing", isPresenter);
    const label = btn.querySelector(".mcb-label");
    if (isPresenter) {
      btn.setAttribute("aria-pressed", "true");
      btn.setAttribute("aria-label", "Detener presentación");
      btn.title = "Detener presentación";
      if (label) label.textContent = "Detener";
    } else if (active && canForce) {
      btn.setAttribute("aria-pressed", "false");
      btn.setAttribute("aria-label", "Detener presentación actual");
      btn.title = "Detener presentación actual";
      if (label) label.textContent = "Detener";
    } else {
      btn.setAttribute("aria-pressed", "false");
      btn.setAttribute("aria-label", "Compartir pantalla");
      btn.title = supportsDisplayMedia()
        ? "Compartir pantalla"
        : "Compartir pantalla no está disponible en este navegador";
      if (label) label.textContent = "Pantalla";
    }
  }

  if (banner) {
    if (!active) {
      banner.hidden = true;
      banner.innerHTML = "";
      banner.classList.remove("is-presenter");
    } else if (isPresenter) {
      banner.hidden = false;
      banner.classList.add("is-presenter");
      banner.innerHTML = `
        <span class="ssb-dot" aria-hidden="true"></span>
        <strong>Estás compartiendo tu pantalla</strong>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-stop-screen-banner">Detener presentación</button>`;
      qs("#btn-stop-screen-banner")?.addEventListener(
        "click",
        () => {
          stopLocalScreenShare({ reason: "app" }).catch(() => {});
        },
        { once: true }
      );
    } else {
      banner.hidden = false;
      banner.classList.remove("is-presenter");
      const name = share?.presenterDisplayName || "Participante";
      banner.innerHTML = `
        <span class="ssb-icon" aria-hidden="true">🖥</span>
        <strong>${escapeHtml(name)} está compartiendo pantalla</strong>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-screen-fullscreen">Pantalla completa</button>
        ${
          canForce
            ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-force-stop-screen">Detener presentación actual</button>`
            : ""
        }`;
      qs("#btn-screen-fullscreen")?.addEventListener(
        "click",
        async () => {
          const stage = qs(".video-stage");
          try {
            if (stage && !document.fullscreenElement) await stage.requestFullscreen();
          } catch {
            showToast("No se pudo activar pantalla completa.", "warn");
          }
        },
        { once: true }
      );
      qs("#btn-force-stop-screen")?.addEventListener(
        "click",
        () => {
          forceStopRemoteScreenShare().catch(() => {});
        },
        { once: true }
      );
    }
  }

  document.documentElement.classList.toggle("screen-share-active", active);
  qs(".room")?.classList.toggle("has-screen-share", active);
}

async function startLocalScreenShare() {
  if (state.screenShareBusy) return;
  if (!supportsDisplayMedia()) {
    showToast("Compartir pantalla no está disponible en este navegador.", "warn");
    return;
  }
  if (state.screenShare?.isActive && !state.screenShare?.currentUserIsPresenter) {
    showToast(
      `Hay una presentación activa${
        state.screenShare.presenterDisplayName
          ? ` de ${state.screenShare.presenterDisplayName}`
          : ""
      }.`,
      "warn"
    );
    return;
  }

  state.screenShareBusy = true;
  setMediaBusy("Iniciando presentación…");
  syncScreenShareUi();
  try {
    const claimed = await claimScreenShare(assemblyId);
    applyScreenShareState(claimed, { toast: false });
    const media = await setLocalScreenShareEnabled(true);
    if (!media.ok) {
      try {
        await releaseScreenShare(assemblyId);
      } catch {
        /* ignore */
      }
      applyScreenShareState(
        {
          isActive: false,
          currentUserCanStart: true,
          currentUserIsPresenter: false,
          currentUserCanForceStop: true
        },
        { toast: false }
      );
      if (media.code === "CANCELLED") {
        showToast("No se inició la presentación. Puedes intentarlo nuevamente cuando quieras.", "info");
      } else if (media.code === "FORBIDDEN") {
        showToast("No tienes permiso para compartir pantalla.", "warn");
      } else if (media.code === "UNSUPPORTED") {
        showToast("Compartir pantalla no está disponible en este navegador.", "warn");
      } else {
        showToast("No se inició la presentación. Elige una pantalla, ventana o pestaña para compartir.", "info");
      }
      return;
    }
    applyScreenShareState(
      {
        ...(state.screenShare || {}),
        isActive: true,
        currentUserIsPresenter: true,
        presenterDisplayName: state.user?.displayName || "Tú"
      },
      { toast: true }
    );
  } catch (error) {
    const code = error?.code || error?.errorCode || "";
    const msg = String(error?.message || "");
    if (code === "SCREEN_SHARE_ACTIVE" || /presentación activa/i.test(msg)) {
      showToast(msg || "Hay una presentación activa.", "warn");
      try {
        const fresh = await api(`/api/assemblies/${assemblyId}/meeting/screen-share`);
        applyScreenShareState(fresh, { toast: false });
      } catch {
        /* ignore */
      }
    } else if (code === "SCREEN_SHARE_FORBIDDEN" || /permiso/i.test(msg)) {
      showToast("No tienes permiso para compartir pantalla.", "warn");
    } else {
      showToast(msg || "No se inició la presentación.", "info");
    }
  } finally {
    state.screenShareBusy = false;
    setMediaBusy("");
    syncScreenShareUi();
  }
}

async function stopLocalScreenShare({ reason = "app" } = {}) {
  if (state.screenShareBusy) return;
  state.screenShareBusy = true;
  setMediaBusy(reason === "browser" ? "" : "Finalizando presentación…");
  syncScreenShareUi();
  try {
    await setLocalScreenShareEnabled(false);
    const stopped = await releaseScreenShare(assemblyId);
    applyScreenShareState(stopped, { toast: reason !== "browser" });
    if (reason === "browser") {
      showToast("Presentación finalizada", "info");
    }
  } catch (error) {
    applyScreenShareState(
      {
        isActive: false,
        currentUserCanStart: true,
        currentUserIsPresenter: false
      },
      { toast: true }
    );
    if (error?.message) showToast(error.message, "warn");
  } finally {
    state.screenShareBusy = false;
    setMediaBusy("");
    syncScreenShareUi();
  }
}

async function forceStopRemoteScreenShare() {
  if (state.screenShareBusy) return;
  state.screenShareBusy = true;
  try {
    const stopped = await releaseScreenShare(assemblyId, { force: true });
    applyScreenShareState(stopped, { toast: true });
  } catch (error) {
    showToast(error?.message || "No se pudo detener la presentación.", "warn");
  } finally {
    state.screenShareBusy = false;
    syncScreenShareUi();
  }
}

async function toggleScreenShareFromButton() {
  const share = state.screenShare;
  if (isLocalScreenShareActive() || share?.currentUserIsPresenter) {
    await stopLocalScreenShare({ reason: "app" });
    return;
  }
  if (share?.isActive && share?.currentUserCanForceStop) {
    await forceStopRemoteScreenShare();
    return;
  }
  await startLocalScreenShare();
}

function syncHandTiles() {
  const ids = requestedHands().map((s) => s.userId).filter(Boolean);
  syncHandRaisedIndicators(els.video, ids);
}

function renderParticipantsDrawer() {
  const body = qs("#participants-drawer-body");
  if (!body) return;
  body.innerHTML = buildParticipantsListHtml();
  renderPeoplePanel();
}

function isSelfParticipant(p) {
  const uid = state.user?.userId || state.user?.id;
  return sameUserId(uid, p?.userId || p?.UserId);
}

function personConnectionState(p) {
  if (isSelfParticipant(p)) {
    if (state.connectionStatus === "connected") return "connected";
    if (state.connectionStatus === "reconnecting") return "reconnecting";
    if (state.connectionStatus === "disconnected") return "disconnected";
  }
  if (p?.isHubConnected === true || p?.IsHubConnected === true) return "connected";
  const status = String(p?.attendanceStatus || "");
  if (/^TemporarilyDisconnected$/i.test(status) || /^Left$/i.test(status)) return "disconnected";
  return "pending";
}

function dataLinkLabel(kind) {
  if (kind === "connected") return "Datos conectados";
  if (kind === "reconnecting") return "Datos reconectando";
  return "Sin datos";
}

function selfMediaLabel(p) {
  if (!isSelfParticipant(p)) return "";
  const media = getMediaConnectionState();
  if (media === "connected") return "Audio y video conectados";
  if (media === "connecting" || media === "reconnecting") return "Audio y video en curso";
  if (media === "governance-only") return "Sin audio ni video";
  return "";
}

function presenceLabel(p) {
  const status = String(p?.attendanceStatus || "");
  const desk = isDeskStaffParticipant(p);
  const coeff = Number(p?.coefficientPercent ?? p?.CoefficientPercent ?? p?.votingWeight ?? p?.VotingWeight);
  const contributes = !desk && Number.isFinite(coeff) && coeff > 0;
  if (/^Present$/i.test(status) || /^CheckedIn$/i.test(status)) {
    return contributes ? "Presente acreditado" : "Presente en mesa";
  }
  if (/^TemporarilyDisconnected$/i.test(status)) {
    return contributes ? "Acreditado, desconectado" : "Mesa desconectada";
  }
  if (/^Left$/i.test(status)) return "Salió";
  return desk ? "Personal de mesa" : "Convocado";
}

function presenceFollowUp(p) {
  if (!isSelfParticipant(p) || !/^Left$/i.test(String(p?.attendanceStatus || ""))) return "";
  const assemblyStatus = String(state.assembly?.status || "");
  if (["CheckIn", "InProgress", "Paused"].includes(assemblyStatus)) {
    return "Reingrese para recuperar la presencia. Los datos no acreditan.";
  }
  if (p?.checkedInAtUtc || p?.CheckedInAtUtc) {
    return "La presencia vuelve al entrar con la mesa abierta.";
  }
  return "";
}

function buildParticipantsListHtml() {
  const items = [...state.participants.values()];
  const currentId = state.queue?.currentSpeakerRequestId;
  const hands = new Set(requestedHands().map((s) => s.userId));
  if (!items.length) {
    return `<div class="empty-state">${escapeHtml(t("assembly.noParticipants"))}</div>`;
  }
  const roleRank = (p) => {
    const r = String(p.role || p.assemblyRole || "").toLowerCase();
    if (r.includes("president")) return 0;
    if (r.includes("secretary") || r.includes("secretario")) return 1;
    if (r.includes("represent")) return 3;
    return 2;
  };
  items.sort((a, b) => roleRank(a) - roleRank(b) || String(a.displayName || "").localeCompare(b.displayName || ""));
  return `
    <ul class="meeting-people-list">
      ${items
        .map((p) => {
          const hasFloor = state.queue?.queue?.some(
            (s) => s.id === currentId && s.userId === p.userId
          );
          const hand = hands.has(p.userId);
          const r = String(p.role || p.assemblyRole || "").toLowerCase();
          const roleLabel = r.includes("president")
            ? "Presidente"
            : r.includes("secretary")
              ? "Secretario"
              : p.unitCode || (r.includes("owner") ? "Propietario" : "");
          const connection = personConnectionState(p);
          const link = dataLinkLabel(connection);
          const mediaNote = selfMediaLabel(p);
          const status = hasFloor
            ? t("assembly.speaking") || "Hablando"
            : hand
              ? t("assembly.handRaised") || "Palabra"
              : `${presenceLabel(p)} · ${link}${mediaNote ? ` · ${mediaNote}` : ""}${presenceFollowUp(p) ? ` · ${presenceFollowUp(p)}` : ""}`;
          return `<li class="meeting-people-item">
            <div class="meeting-people-copy">
              <strong>${escapeHtml(friendlyParticipantName(p))}</strong>
              <span>${escapeHtml(roleLabel)}</span>
            </div>
            <span class="meeting-people-status">${escapeHtml(status)}</span>
          </li>`;
        })
        .join("")}
    </ul>`;
}

function renderPeoplePanel() {
  const panel = qs("#people-panel");
  if (!panel) return;
  panel.innerHTML = buildParticipantsListHtml();
  const tab = qs("#room-tab-people");
  if (tab) {
    const n = state.participants.size;
    tab.textContent = n > 0 ? `Personas · ${n}` : "Personas";
  }
}

function syncMobileOverview() {
  const titleEl = qs("#mobile-meeting-title");
  const metaEl = qs("#mobile-meeting-meta");
  const card = qs("#quorum-card");
  if (titleEl) {
    titleEl.textContent = state.assembly?.title || els.assemblyTitle?.textContent || "Asamblea";
  }
  if (metaEl) {
    const status = String(state.assembly?.status || "");
    const live =
      /InProgress|Paused/i.test(status)
        ? t("assembly.live") || "En vivo"
        : /CheckIn/i.test(status)
          ? t("assembly.checkIn") || "Presencia"
          : "En espera";
    const agenda = Array.isArray(state.agenda) ? state.agenda : state.agenda?.items;
    let point = "";
    if (Array.isArray(agenda) && agenda.length) {
      const idx = agenda.findIndex((a) => a.isActive || a.status === "Active");
      if (idx >= 0) point = ` · Punto ${idx + 1} de ${agenda.length}`;
    }
    metaEl.textContent = `${live}${point}`;
  }
  if (card) renderQuorumCard(card, state.quorum);
}

function renderQueueDrawer() {
  const root = qs("#speaker-queue-drawer-list");
  if (!root) return;
  const canModerate = hasPermission(state.user, "meeting:moderate");
  const active = activeSpeakerQueue(state.queue);
  renderSpeakerQueue(root, active, {
    canModerate,
    onGrant: async (id) => {
      try {
        await grantFloor(assemblyId, id);
        state.queue = await getQueue(assemblyId);
        refreshPanels();
        renderQueueDrawer();
        syncMeetingControlBar();
      } catch (error) {
        const mapped = mapSpeakerError(error);
        showToast(mapped.message || t("assembly.speakerGenericError"), "error");
        showError("");
        await hydrateSpeakerQueue();
      }
    },
    onComplete: async (id) => {
      try {
        await completeFloor(assemblyId, id);
        state.queue = await getQueue(assemblyId);
        refreshPanels();
        renderQueueDrawer();
        syncMeetingControlBar();
      } catch (error) {
        const mapped = mapSpeakerError(error);
        showToast(mapped.message || t("assembly.speakerGenericError"), "error");
        showError("");
        await hydrateSpeakerQueue();
      }
    },
    onReject: async (id) => {
      try {
        await rejectFloor(assemblyId, id);
        state.queue = await getQueue(assemblyId);
        refreshPanels();
        renderQueueDrawer();
        syncMeetingControlBar();
      } catch (error) {
        const mapped = mapSpeakerError(error);
        showToast(mapped.message || t("assembly.speakerGenericError"), "error");
        showError("");
        await hydrateSpeakerQueue();
      }
    },
    onSkip: async (id) => {
      try {
        await skipFloor(assemblyId, id);
        state.queue = await getQueue(assemblyId);
        refreshPanels();
        renderQueueDrawer();
        syncMeetingControlBar();
      } catch (error) {
        const mapped = mapSpeakerError(error);
        showToast(mapped.message || t("assembly.speakerGenericError"), "error");
        showError("");
        await hydrateSpeakerQueue();
      }
    }
  });
}

function wireMeetingDrawers() {
  if (drawersWired) return;
  drawersWired = true;
  document.documentElement.dataset.drawersWired = "1";
  qs("#meeting-drawer-backdrop")?.addEventListener("click", closeMeetingDrawers);
  document.querySelectorAll("[data-close-drawer]").forEach((btn) => {
    btn.addEventListener("click", closeMeetingDrawers);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMeetingDrawers();
  });
  qs("#btn-people")?.addEventListener("click", () => {
    renderParticipantsDrawer();
    openMeetingDrawer("#participants-drawer");
  });
  qs("#btn-queue")?.addEventListener("click", () => {
    renderQueueDrawer();
    openMeetingDrawer("#speaker-queue-drawer");
  });
  qs("#btn-more")?.addEventListener("click", () => openMeetingDrawer("#more-menu-drawer"));
  qs("#btn-more-screen")?.addEventListener("click", () => {
    closeMeetingDrawers();
    qs("#btn-screen")?.click();
  });
  qs("#btn-more-queue")?.addEventListener("click", () => {
    closeMeetingDrawers();
    renderQueueDrawer();
    openMeetingDrawer("#speaker-queue-drawer");
  });
  for (const [id, target] of [
    ["#more-summon", "#btn-summon-absent"],
    ["#more-admit", "#btn-admit-waiting"],
    ["#more-mute-all", "#btn-request-mute-all"]
  ]) {
    qs(id)?.addEventListener("click", () => {
      closeMeetingDrawers();
      qs(target)?.click();
    });
  }
  qs("#btn-hand")?.addEventListener("click", async () => {
    if (handActionBusy) return;
    handActionBusy = true;
    const hadFloor = Boolean(myGrantedFloor());
    const hadRequest = Boolean(mySpeakerRequest());
    try {
      showError("");
      if (hadFloor) {
        handPhase = "completing";
        syncMeetingControlBar();
        await completeOwnFloor(assemblyId);
        await hydrateSpeakerQueue();
        handPhase = "idle";
        showToast(t("assembly.floorCompletedToast") || "Tu intervención ha finalizado.", "info");
        return;
      }
      if (hadRequest) {
        handPhase = "cancelling";
        syncMeetingControlBar();
        await cancelOwnFloor(assemblyId);
        await hydrateSpeakerQueue();
        handPhase = "idle";
        showToast(t("assembly.requestCancelledToast") || "Solicitud cancelada.", "info");
        return;
      }
      handPhase = "requesting";
      syncMeetingControlBar();
      primeMicrophonePermission();
      await requestFloor(assemblyId, state.user.displayName);
      await hydrateSpeakerQueue();
      handPhase = "idle";
      const pos = myQueuePosition();
      showToast(t("assembly.requestSentToast") || "Solicitud de palabra enviada.", "success");
      if (pos != null) {
        showToast(
          t("assembly.queuedToast", { n: pos }) || `Estás en la cola de oradores · Posición ${pos}`,
          "info"
        );
      }
    } catch (error) {
      const mapped = mapSpeakerError(error);
      await hydrateSpeakerQueue();
      handPhase = "idle";
      if (mapped.kind === "hydrate") {
        // Desired state already reached (idempotent cancel / race) — no error panel.
        showError("");
        return;
      }
      if (mapped.message) {
        showToast(mapped.message, "error");
        showError(""); // never dump raw backend English into the giant room alert
      }
    } finally {
      handActionBusy = false;
      handPhase = "idle";
      syncMeetingControlBar();
    }
  });
  const questionsBtn = qs("#btn-questions");
  if (questionsBtn && questionsBtn.dataset.bound !== "1") {
    questionsBtn.dataset.bound = "1";
    questionsBtn.addEventListener("click", () => {
      Promise.resolve(liveWorkspace.openBoard(questionsBtn)).catch((error) => {
        showToast(error?.message || "No se pudo abrir las preguntas.", "error");
      });
    });
  }

  qs("#btn-leave")?.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: t("assembly.leaveMeeting") || "Salir de la reunión",
      body:
        t("assembly.confirmLeave") ||
        "Saldrá de la videoconferencia. La asamblea continúa; no se finaliza la sesión.",
      confirmLabel: t("assembly.leaveMeeting") || "Salir"
    });
    if (!ok) return;
    state.intentionalDisconnect = true;
    setConnectionLostVisible(false);
    closeMeetingDrawers();
    cancelPendingMedia();
    await state.hub?.stop(assemblyId);
    await disconnectLiveKit();
    sessionStorage.setItem(`asambleas-explicit-leave:${assemblyId}`, "1");
    location.href = `/lobby.html?assemblyId=${assemblyId}`;
  });
  qs("#btn-end-more")?.addEventListener("click", () => {
    closeMeetingDrawers();
    qs("#btn-end")?.click();
  });
  qs("#btn-device-settings")?.addEventListener("click", async () => {
    closeMeetingDrawers();
    await openDeviceSettings();
  });
  qs("#more-link-dashboard")?.setAttribute("href", `/dashboard.html?assemblyId=${assemblyId}`);
  ["pointermove", "pointerdown", "keydown", "focusin"].forEach((ev) => {
    document.addEventListener(ev, () => revealControlBar(), { passive: true });
  });
}

async function openDeviceSettings() {
  const dialog = qs("#device-settings-dialog");
  if (!dialog) return;
  const devices = await enumerateMediaDevices();
  const prefs = loadDevicePrefs();
  const fillOrEmpty = (sel, list, selected, emptyLabel) => {
    const el = qs(sel);
    if (!el) return;
    el.innerHTML = list.length
      ? list
          .map(
            (d) =>
              `<option value="${escapeHtml(d.deviceId)}" ${d.deviceId === selected ? "selected" : ""}>${escapeHtml(d.label || "Dispositivo sin nombre")}</option>`
          )
          .join("")
      : `<option value="">${escapeHtml(emptyLabel)}</option>`;
    el.disabled = !list.length;
  };
  fillOrEmpty("#device-mic-select", devices.mics, prefs.micId, "Sin micrófono disponible");
  fillOrEmpty("#device-cam-select", devices.cameras, prefs.cameraId, "Sin cámara disponible");
  const speakerWrap = qs("#device-speaker-wrap");
  if (speakerWrap) speakerWrap.hidden = !devices.supportsSinkId || !devices.speakers.length;
  fillOrEmpty("#device-speaker-select", devices.speakers, prefs.speakerId, "Sin altavoz disponible");
  const ready = dialog.querySelector('button[value="ok"]');
  const usable = devices.mics.length + devices.cameras.length > 0;
  if (ready) {
    ready.disabled = !usable;
    ready.title = usable ? "" : "No hay un dispositivo utilizable";
  }
  const hint = qs("#device-settings-hint");
  if (hint) {
    const denied = devices.micState === "denied" || devices.camState === "denied";
    const busy = devices.micState === "busy" || devices.camState === "busy";
    hint.textContent = denied
      ? "Permiso de micrófono o cámara denegado. Puede continuar sin audio ni video."
      : busy
        ? "El micrófono o la cámara están ocupados. Puede continuar sin audio ni video."
        : !usable
          ? "No hay micrófono ni cámara. Puede continuar sin audio ni video."
          : "Elija el micrófono y la cámara.";
  }
  if (!dialog.dataset.cancelBound) {
    dialog.dataset.cancelBound = "1";
    qs("#device-settings-cancel")?.addEventListener("click", () => dialog.close());
  }
  dialog.showModal();
  dialog.addEventListener(
    "close",
    async () => {
      if (dialog.returnValue !== "ok") return;
      const micId = qs("#device-mic-select")?.value;
      const cameraId = qs("#device-cam-select")?.value;
      const speakerId = qs("#device-speaker-select")?.value;
      const result = await switchLocalDevices({ micId, cameraId, speakerId });
      if (!result.ok) showToast(t("media.publishFailed"), "warn");
      else showToast(t("media.devicesUpdated") || "Dispositivos actualizados", "success");
      syncMeetingControlBar();
    },
    { once: true }
  );
}

function setMediaBusy(message) {
  const el = qs("#media-busy-hint");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = message;
}

function showError(message) {
  if (!els.alert) return;
  if (!message) {
    AppFeedback.banner.clear(els.alert);
    return;
  }
  AppFeedback.banner.show(els.alert, message, "error");
}

function setConnectionState(status) {
  state.connectionStatus = status;
  const label =
    {
      connected: "Datos conectados",
      reconnecting: t("connection.reconnectingAssembly") || "Reconectando con la asamblea…",
      disconnected: t("connection.disconnected")
    }[status] || status;

  els.connection.innerHTML = `
    <span class="status-dot ${status === "connected" ? "online" : status === "reconnecting" ? "degraded" : "offline"}" aria-hidden="true"></span>
    <span>${escapeHtml(label)}</span>
  `;

  try {
    syncContextualGuide();
  } catch {
    /* guide mount may not exist yet during boot */
  }

  // Keep the room usable during SignalR reconnect — fullscreen only on hard drop.
  if (connectionLostTimer) {
    clearTimeout(connectionLostTimer);
    connectionLostTimer = null;
  }
  if (state.intentionalDisconnect || status === "connected" || status === "reconnecting") {
    setConnectionLostVisible(false);
    return;
  }
  if (status === "disconnected") {
    connectionLostTimer = window.setTimeout(() => {
      if (!state.intentionalDisconnect) {
        setConnectionLostVisible(true);
      }
    }, 4000);
  }
}

function applyRoleChrome() {
  const operator = state.viewerRole === "Operator";
  els.room?.setAttribute("data-role", operator ? "operator" : "owner");
  els.viewMode.textContent = operator ? t("assembly.operatorView") : t("assembly.ownerView");
  document.querySelectorAll(".operator-only").forEach((el) => {
    el.hidden = !operator;
  });
  document.querySelectorAll(".owner-only").forEach((el) => {
    el.hidden = operator;
  });
  if (els.userChip && state.user?.displayName) {
    const name = state.user.displayName;
    if (operator) {
      els.userChip.textContent = /presidente|president/i.test(name)
        ? name
        : `${t("assembly.operatorRoleChip") || "Presidente"} · ${name}`;
    } else {
      els.userChip.textContent = `${t("assembly.ownerRoleChip") || "Propietario"} · ${name}`;
    }
  }
  const recControls = qs("#recording-controls");
  if (recControls) {
    recControls.hidden = !hasPermission(state.user, "recording:control");
  }
  const exp = qs("#link-expediente");
  const moreExp = qs("#more-link-expediente");
  if (exp) {
    exp.href = `/expediente.html?assemblyId=${assemblyId}`;
    exp.hidden = !hasPermission(state.user, "expediente:view");
  }
  if (moreExp) moreExp.href = `/expediente.html?assemblyId=${assemblyId}`;
  const studio = qs("#link-studio");
  const moreStudio = qs("#more-link-studio");
  if (moreStudio) moreStudio.href = `/voting-studio.html?assemblyId=${assemblyId}`;
  if (studio) {
    studio.href = `/voting-studio.html?assemblyId=${assemblyId}`;
    studio.target = "_blank";
    studio.rel = "noopener noreferrer";
    studio.title = "Abre el estudio en otra pestaña para no interrumpir la videollamada";
    studio.hidden = !hasPermission(state.user, "motion:create");
  }
}

function normalizeRecording(rec) {
  if (!rec || typeof rec !== "object") return null;
  return {
    ...rec,
    id: rec.id || rec.Id,
    assemblyId: rec.assemblyId || rec.AssemblyId,
    status: String(rec.status || rec.Status || ""),
    startedAtUtc: rec.startedAtUtc || rec.StartedAtUtc || null,
    endedAtUtc: rec.endedAtUtc || rec.EndedAtUtc || null
  };
}

function isRecordingActive(rec) {
  const status = normalizeRecording(rec)?.status;
  return ["Recording", "Starting"].includes(status);
}

function syncRecordingBanner() {
  const banner = qs("#recording-banner");
  const timer = qs("#recording-timer");
  const startBtn = qs("#btn-rec-start");
  const stopBtn = qs("#btn-rec-stop");
  const rec = normalizeRecording(state.recording);
  const status = rec?.status || "";
  const active = isRecordingActive(rec);
  const processing = status === "Processing";
  const pending = active && (!rec?.id || rec.id === "pending");

  if (banner) {
    banner.hidden = !(active || processing);
    const label = qs("#recording-banner-label");
    if (label && rec) {
      if (status === "Starting" || pending) label.textContent = "INICIANDO GRABACIÓN";
      else if (status === "Processing") label.textContent = "PROCESANDO GRABACIÓN";
      else label.textContent = "GRABANDO";
    }
  }

  if (startBtn) {
    startBtn.hidden = active || processing;
    startBtn.setAttribute("aria-label", "Iniciar grabación");
  }
  if (stopBtn) {
    // Visible while recording / starting / processing (including optimistic pending).
    stopBtn.hidden = !(active || processing);
    if (processing) {
      stopBtn.disabled = true;
      stopBtn.textContent = "Procesando…";
      stopBtn.setAttribute("aria-label", "Procesando grabación");
    } else if (pending) {
      stopBtn.disabled = true;
      stopBtn.textContent = "Iniciando…";
      stopBtn.setAttribute("aria-label", "Iniciando grabación");
    } else {
      stopBtn.disabled = false;
      stopBtn.textContent = "Detener grabación";
      stopBtn.setAttribute("aria-label", "Detener grabación");
    }
  }

  if (recordingTimer) {
    clearInterval(recordingTimer);
    recordingTimer = null;
  }
  if (active && rec?.startedAtUtc) {
    const started = new Date(rec.startedAtUtc).getTime();
    const tick = () => {
      const sec = Math.max(0, Math.floor((Date.now() - started) / 1000));
      const h = String(Math.floor(sec / 3600)).padStart(2, "0");
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      if (timer) timer.textContent = `${h}:${m}:${s}`;
    };
    tick();
    recordingTimer = window.setInterval(tick, 1000);
  } else if (timer) {
    timer.textContent = "";
  }
  ensureRecordingPoll(pending || status === "Starting");
}

let recordingPollTimer = null;
function ensureRecordingPoll(needed) {
  if (!needed) {
    if (recordingPollTimer) {
      clearInterval(recordingPollTimer);
      recordingPollTimer = null;
    }
    return;
  }
  if (recordingPollTimer) return;
  recordingPollTimer = window.setInterval(() => {
    hydrateRecording().catch(() => {});
  }, 4000);
}

async function hydrateRecording({ force = false } = {}) {
  try {
    const path = `/api/assemblies/${assemblyId}/recordings`;
    if (force) invalidateCachedGet(`GET:${path}`);
    const list = await cachedGet(path, { ttlMs: 2000, cacheKey: `GET:${path}` });
    const rows = (list || []).map(normalizeRecording);
    state.recording =
      rows.find((r) => isRecordingActive(r)) ||
      rows[0] ||
      null;
    syncRecordingBanner();
  } catch {
    /* optional */
  }
}

function friendlyParticipantName(p) {
  const raw = String(p?.displayName || p?.name || "").trim();
  const role = String(p?.roleCode || "").toLowerCase();
  if (!raw || /^(president|secretary|owner\d*|admin|phadmin)$/i.test(raw)) {
    if (role.includes("president")) return t("assembly.operatorRoleChip") || "Presidente";
    if (role.includes("secretary")) return "Secretario";
    if (role.includes("owner")) return t("assembly.ownerRoleChip") || "Propietario";
  }
  return raw || "Participante";
}

function syncParticipantsFromList(list) {
  state.participants.clear();
  for (const p of list || []) {
    const key = p.userId || p.id;
    if (key) state.participants.set(key, p);
  }
}

function isLiveRoomPresence(p) {
  return /^Present$/i.test(String(p?.attendanceStatus || ""));
}

function liveRepresentedUnits(p) {
  if (!isLiveRoomPresence(p)) return 0;
  const units = Number(p?.representationCount || 0);
  return Number.isFinite(units) && units > 0 ? units : 0;
}

function isDeskStaffParticipant(p) {
  return /President|Secretary|Operator|PHAdmin|TenantAdmin|PlatformAdmin/i.test(String(p?.roleCode || ""));
}

function renderPresenceSummary(items) {
  const el = qs("#presence-summary");
  const diagnostics = qs("#ops-diagnostics");
  if (!el) return;
  let convocados = 0;
  let desk = 0;
  let accredited = 0;
  let represented = 0;
  let connected = 0;
  for (const p of items) {
    const deskStaff = isDeskStaffParticipant(p);
    if (deskStaff) desk += 1;
    else convocados += 1;
    if (!deskStaff && ["Present", "CheckedIn", "TemporarilyDisconnected"].includes(String(p?.attendanceStatus || ""))) {
      accredited += 1;
    }
    if (personConnectionState(p) === "connected") connected += 1;
    represented += liveRepresentedUnits(p);
  }
  el.hidden = false;
  el.innerHTML = `
    <div class="presence-summary__item">
      <span class="presence-summary__label">${escapeHtml(t("assembly.invitedCount") || "Convocados")}</span>
      <span class="presence-summary__value">${convocados}</span>
    </div>
    <div class="presence-summary__item">
      <span class="presence-summary__label">Personal de mesa</span>
      <span class="presence-summary__value">${desk}</span>
    </div>
    <div class="presence-summary__item">
      <span class="presence-summary__label">${escapeHtml(t("assembly.presentCount") || "Presentes")}</span>
      <span class="presence-summary__value">${accredited}</span>
    </div>
    <div class="presence-summary__item">
      <span class="presence-summary__label">Datos conectados</span>
      <span class="presence-summary__value">${connected}</span>
    </div>
    <div class="presence-summary__item">
      <span class="presence-summary__label">${escapeHtml(t("assembly.representedCount") || "Representados")}</span>
      <span class="presence-summary__value">${represented}</span>
    </div>`;
  if (diagnostics) {
    diagnostics.hidden = state.viewerRole !== "Operator";
  }
  renderPeoplePanel();
}

function renderHybridCockpit(items) {
  const el = qs("#hybrid-cockpit");
  if (!el) return;
  if (state.viewerRole !== "Operator") {
    el.hidden = true;
    return;
  }
  let inPerson = 0;
  let virtual = 0;
  let represented = 0;
  for (const p of items) {
    const pt = (p.presenceType || "").toLowerCase();
    if (pt === "inperson") inPerson += 1;
    else if (pt === "virtual" || pt === "hybrid") virtual += 1;
    represented += liveRepresentedUnits(p);
  }
  el.hidden = false;
  el.innerHTML = `
    <strong>${escapeHtml(t("assembly.presenceDetail") || "Detalle de presencia")}</strong>
    <span>${escapeHtml(t("assembly.hybridInPerson"))}: ${inPerson}</span>
    <span>${escapeHtml(t("assembly.hybridVirtual"))}: ${virtual}</span>
    <span>${escapeHtml(t("assembly.hybridRepresented"))}: ${represented}</span>
    <span>${escapeHtml(t("assembly.enrolledTotal") || "Inscritos")}: ${items.length}</span>`;
}

function mediaSessionLabel(joinedCount) {
  const media = getMediaConnectionState();
  if (media === "connected") return `En audio y video: ${joinedCount}`;
  if (media === "connecting" || media === "reconnecting") return "Audio y video: conectando";
  return "Audio y video: sin sesión";
}

function renderMediaCockpit() {
  const el = qs("#media-cockpit");
  if (!el) return;
  if (state.viewerRole !== "Operator") {
    el.hidden = true;
    return;
  }
  const media = getLiveKitParticipantCounts();
  const attendance = state.participants.size;
  const problems = listIncidents().length;
  el.hidden = false;
  el.innerHTML = `
    <strong>${escapeHtml(t("media.diagnosticsLabel") || "Medios de la sala")}</strong>
    <span>${escapeHtml(mediaSessionLabel(media.connected))}</span>
    <span>${escapeHtml(t("media.remotes") || "Remotos")}: ${media.remotes ?? 0}</span>
    <span>${escapeHtml(t("assembly.enrolledTotal") || "Inscritos")}: ${attendance}</span>
    <span>${escapeHtml(t("media.problems"))}: ${problems}</span>
    <span>${escapeHtml(t("media.activeMics"))}: ${media.mics}</span>
    <span>${escapeHtml(t("media.cameras"))}: ${media.cameras}</span>`;
}

function renderIncidentStrip() {
  const el = qs("#incident-strip");
  if (!el) return;
  const all = listIncidents();
  const connectionOrder = ["media-down", "media-reconnect", "media-connect-fail"];
  const connection = connectionOrder.map((id) => all.find((item) => item.id === id)).find(Boolean);
  const items = connection?.id === "media-down"
    ? [connection]
    : connection
      ? [connection, ...all.filter((item) => item.id !== "media-down" && item.id !== "media-reconnect" && item.id !== "media-connect-fail" && item.id !== "local-av")]
      : all;
  if (!items.length) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.innerHTML = items
    .map((i) => {
      const retry =
        i.id === "local-av" || i.id === "media-down" || i.id === "media-connect-fail"
          ? `<button type="button" class="btn btn-sm btn-secondary incident-retry" data-retry-av="1" ${
              i.id === "local-av" ? "" : "data-retry-connection=\"1\""
            }>${escapeHtml("Reintentar")}</button>`
          : "";
      return `<div class="incident incident-${escapeHtml(i.severity)}"><span>${escapeHtml(
        i.message
      )}</span>${retry}</div>`;
    })
    .join("");
  el.querySelectorAll("[data-retry-av]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        if (btn.closest("[data-retry-connection]")) {
          if (typeof window.__asambleasRetryMedia === "function") await window.__asambleasRetryMedia();
          return;
        }
        const result = await retryLocalMedia();
        if (!result.ok) {
          showToast(
            result.code === "PERMISSION_DENIED"
              ? t("media.permissionDeniedReceiveOk") || t("media.permissionDenied")
              : t("media.publishFailedReceiveOk") || t("media.publishFailed"),
            "warn"
          );
        } else {
          showToast(t("media.devicesUpdated") || "Dispositivos actualizados", "success");
        }
      } finally {
        btn.disabled = false;
        renderIncidentStrip();
        syncMeetingControlBar();
        renderMediaCockpit();
      }
    });
  });
}

function annotateMediaRoleBadges(items) {
  if (!els.video) return;
  for (const p of items) {
    const identity = String(p.userId || "").replace(/-/g, "").toLowerCase();
    if (!identity) continue;
    const tile = els.video.querySelector(`[data-identity="${CSS.escape(identity)}"]`);
    if (!tile) continue;
    const role = String(p.roleCode || "").toLowerCase();
    const labelEl = tile.querySelector(".media-tile-label");
    const niceName = friendlyParticipantName(p);
    if (niceName && labelEl) {
      const isLocal = tile.classList.contains("is-local");
      const prefix = isLocal ? `${t("media.you") || "Usted"} · ` : "";
      labelEl.textContent = prefix + niceName;
      labelEl.removeAttribute("data-role-label");
    }
    if (role.includes("president")) {
      tile.dataset.role = "president";
    } else if (role.includes("secretary")) {
      tile.dataset.role = "secretary";
    }
  }
}

function resolvePresenceProjection(p) {
  const uid = String(p?.userId || "");
  const overlay = state.summonByUser.get(uid);
  const st = String(p?.attendanceStatus || "");
  const entry = String(p?.roomEntryStatus || "");
  const connected = /^Present$/i.test(st);

  if (overlay?.status === "notifying") {
    return { key: "notifying", label: "Avisando", title: overlay.detail || "Enviando aviso…" };
  }
  if (overlay?.status === "Dismissed") {
    return { key: "dismissed", label: "Rechazó", title: overlay.detail || "Respondió: Ahora no" };
  }
  if (overlay?.status === "NoResponse") {
    return { key: "no-response", label: "No respondió", title: overlay.detail || "Sin respuesta al aviso" };
  }
  if (overlay?.status === "OfflineNoChannel") {
    return { key: "no-channel", label: "Sin canal", title: overlay.detail || "Sin plataforma abierta ni canal externo" };
  }
  if (overlay?.status === "EmailFailed" || overlay?.status === "Error") {
    return { key: "error", label: "Error", title: overlay.detail || "No fue posible avisar" };
  }
  if (overlay?.status === "EmailSent" || overlay?.status === "Delivered" || overlay?.status === "Notified") {
    if (!connected && !/Admitted/i.test(entry) && !/Waiting/i.test(entry)) {
      return { key: "notified", label: "Avisado", title: overlay.detail || "Aviso enviado" };
    }
  }
  if (connected) {
    return { key: "present", label: "Presente", title: "Presente en la sala" };
  }
  if (/Admitted/i.test(entry)) {
    return { key: "admitted", label: "Admitido", title: "Admitido a la sala" };
  }
  if (/Waiting/i.test(entry)) {
    return { key: "lobby", label: "En lobby", title: "Esperando admisión" };
  }
  if (/TemporarilyDisconnected|^Left$/i.test(st)) {
    return { key: "absent", label: "Desconectado", title: "Desconectado de la sala" };
  }
  return { key: "absent", label: "Ausente", title: "Ausente / no en sala" };
}

function renderSummonStatusBadge(p) {
  const proj = resolvePresenceProjection(p);
  return `<span class="summon-status summon-status--${proj.key}" title="${escapeHtml(proj.title)}" aria-label="${escapeHtml(proj.title)}">
    <span class="summon-status__icon" aria-hidden="true"></span>
    <span class="summon-status__text">${escapeHtml(proj.label)}</span>
  </span>`;
}

function renderParticipants() {
  if (!els.participants) return;
  const items = [...state.participants.values()];
  const count = items.length;

  if (els.participantCount) {
    els.participantCount.hidden = state.viewerRole !== "Operator";
    els.participantCount.textContent = `${t("assembly.participants")}: ${count}`;
  }

  renderPresenceSummary(items);
  renderHybridCockpit(items);
  renderMediaCockpit();
  annotateMediaRoleBadges(items);

  if (!items.length) {
    els.participants.innerHTML = emptyState(
      t("assembly.noParticipants"),
      t("assembly.noParticipantsWhy"),
      t("assembly.noParticipantsNext")
    );
    return;
  }

  els.participants.innerHTML = items
    .map((p) => {
      const name = friendlyParticipantName(p);
      const initials = (name || "?")
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() || "")
        .join("");
      const linkKind = personConnectionState(p);
      const connected = linkKind === "connected";
      const dataLabel = dataLinkLabel(linkKind);
      const mediaNote = selfMediaLabel(p);
      const accredited = presenceLabel(p);
      const entry = String(p.roomEntryStatus || "");
      const waiting = /Waiting/i.test(entry);
      const summonBtn =
        state.viewerRole === "Operator" && canSummonParticipants(state.user)
          ? renderSummonActionsHtml({ userId: p.userId, connected })
          : "";
      const admitBtns =
        state.viewerRole === "Operator" && waiting
          ? `<div class="participant-admit-actions">
              <button type="button" class="btn btn-primary btn-sm" data-admit-user="${p.userId}">Admitir</button>
              <button type="button" class="btn btn-secondary btn-sm" data-reject-user="${p.userId}">Rechazar</button>
            </div>`
          : "";
      return `
      <article class="participant ${waiting ? "is-waiting-admission" : ""}" aria-label="${escapeHtml(name)}">
        <span class="avatar" aria-hidden="true">${escapeHtml(initials)}</span>
        <div class="participant-meta">
          <strong>${escapeHtml(name)}</strong>
          <span>${escapeHtml(p.unitCode || "—")} · ${escapeHtml(accredited)} · ${escapeHtml(dataLabel)}${mediaNote ? ` · ${escapeHtml(mediaNote)}` : ""}${presenceFollowUp(p) ? ` · ${escapeHtml(presenceFollowUp(p))}` : ""}${waiting ? " · En espera" : ""}</span>
          ${renderSummonStatusBadge(p)}
          ${summonBtn}
          ${admitBtns}
        </div>
      </article>`;
    })
    .join("");

  els.participants.querySelectorAll("[data-summon-user]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (btn.dataset.busy === "1") return;
      btn.dataset.busy = "1";
      const uid = String(btn.dataset.summonUser || "");
      state.summonByUser.set(uid, { status: "notifying", detail: "Avisando…", at: Date.now() });
      renderParticipants();
      try {
        const r = await summonParticipant(assemblyId, uid);
        showSummonToast(r);
        const st = r?.status || r?.Status || "Error";
        state.summonByUser.set(uid, {
          status: st,
          detail: r?.detail || r?.Detail || "",
          at: Date.now()
        });
        renderParticipants();
      } catch (err) {
        showToast(err.message || "No fue posible avisar.", "error");
        state.summonByUser.set(uid, { status: "Error", detail: err.message || "", at: Date.now() });
        renderParticipants();
      } finally {
        btn.dataset.busy = "0";
      }
    });
  });
  els.participants.querySelectorAll("[data-admit-user]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await runWithButton(btn, "Admitiendo…", async () => {
        try {
          await api(`/api/assemblies/${assemblyId}/attendance/lobby/admit/${btn.dataset.admitUser}`, {
            method: "POST"
          });
          showToast("Participante admitido.", "success");
          await rehydrate();
        } catch (err) {
          showToast(err.message || "No se pudo admitir.", "error");
        }
      });
    });
  });
  els.participants.querySelectorAll("[data-reject-user]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const reason = window.prompt("Motivo del rechazo (opcional):") || "";
      await runWithButton(btn, "Rechazando…", async () => {
        try {
          await api(`/api/assemblies/${assemblyId}/attendance/lobby/reject/${btn.dataset.rejectUser}`, {
            method: "POST",
            body: JSON.stringify({ reason })
          });
          showToast("Entrada rechazada.", "info");
          await rehydrate();
        } catch (err) {
          showToast(err.message || "No se pudo rechazar.", "error");
        }
      });
    });
  });
}

function setVisible(el, visible) {
  if (!el) return;
  el.hidden = !visible;
}

function syncLiveMode() {
  if (!els.room) return;
  const status = state.assembly?.status;
  if (isTerminalStatus(status)) {
    location.replace(historicalOverviewUrl(assemblyId, status));
    return;
  }
  const mode =
    status === "InProgress" ? "live" : status === "Paused" ? "paused" : "prep";
  els.room.setAttribute("data-mode", mode);
  document.body.dataset.assemblyMode = mode;

  const waiting =
    status === "Scheduled" || status === "CheckIn" || status === "Draft";
  const ownerViewer = state.viewerRole !== "Operator";
  if (els.waitingBanner) {
    const minimized = ownerViewer && isWaitingBannerMinimized();
    els.waitingBanner.hidden = !waiting || minimized;
    if (waiting && !minimized) {
      if (els.waitingTitle) {
        els.waitingTitle.textContent =
          t("assembly.notStartedTitle") || "La asamblea todavía no ha comenzado.";
      }
      if (els.waitingBody) {
        els.waitingBody.textContent =
          t("assembly.notStartedBody") ||
          "Puedes permanecer aquí. La sala se actualizará automáticamente cuando comience.";
      }
      ensureWaitingMinimizeControl(els.waitingBanner);
    }
    if (els.waitingChip) {
      if (waiting && minimized) {
        els.waitingChip.hidden = false;
        els.waitingChip.innerHTML = `
          <div class="cx-guide-stage-chip__text">
            <strong>${escapeHtml(t("assembly.notStartedTitle") || "Asamblea aún no iniciada")}</strong>
            <span>${escapeHtml(t("guide.waitingMinimizedHint") || "Toca para ver el aviso completo")}</span>
          </div>
          <button type="button" class="btn btn-secondary btn-sm cx-guide-stage-chip__cta" data-waiting-restore>
            ${escapeHtml(t("guide.restore") || "Ver estado")}
          </button>`;
        els.waitingChip.querySelector("[data-waiting-restore]")?.addEventListener("click", () => {
          setWaitingBannerMinimized(false);
          syncLiveMode();
        });
      } else {
        els.waitingChip.hidden = true;
        els.waitingChip.innerHTML = "";
      }
    }
  }

  if (status === "Paused") {
    els.speakerName.textContent = t("assembly.recessTitle");
    els.speakerMeta.textContent = t("assembly.recessBody");
  } else if (waiting && els.speakerName && !els.speakerName.textContent) {
    els.speakerName.textContent = t("assembly.waitingRoom") || "Sala en espera";
    if (els.speakerMeta) els.speakerMeta.textContent = "";
  }
}

function syncOperatorActions() {
  const status = state.assembly?.status;
  const user = state.user;
  const canManage = hasPermission(user, "assembly:manage");
  const canStart = hasPermission(user, "assembly:start");
  const canClose = hasPermission(user, "assembly:close");

  // Permission-gated (not only viewerRole) — secretary without manage won't see 403 buttons.
  const startBtn = qs("#btn-start");
  setVisible(startBtn, canStart && (status === "Draft" || status === "Scheduled" || status === "CheckIn"));
  if (startBtn && startBtn.dataset.busy !== "1") {
    startBtn.disabled = false;
    startBtn.title = status === "CheckIn"
      ? "Constituye la asamblea. Exige el quórum mínimo y no abre la llamada por sí solo."
      : "La mesa todavía no está abierta. Este botón explica el motivo; no inicia la asamblea.";
  }
  setVisible(qs("#btn-pause"), canManage && status === "InProgress");
  setVisible(qs("#btn-resume"), canManage && status === "Paused");
  setVisible(
    qs("#btn-end"),
    canClose && (status === "InProgress" || status === "Paused")
  );

  document.querySelectorAll(".control-cluster.operator-only").forEach((cluster) => {
    const any = [...cluster.querySelectorAll("button")].some((b) => !b.hidden);
    cluster.hidden = !any;
  });
}

function syncContextPriority() {
  if (!els.room) return;
  const votingOpen = state.session?.status === "Open";
  const hasMotion = Boolean(state.motion);
  const speakerActive = Boolean(state.queue?.currentSpeakerRequestId);

  let priority = "default";
  if (votingOpen) priority = "voting";
  else if (speakerActive) priority = "speaker";
  else if (hasMotion) priority = "motion";

  els.room.setAttribute("data-voting", votingOpen ? "open" : "idle");
  els.room.setAttribute("data-priority", priority);
  if (votingOpen) {
    els.room.__activateRoomTab?.("vote");
  }

  const agendaSection = els.agenda?.closest("section");
  const motionSection = els.motion?.closest("section");
  const voteSection = els.vote?.closest("section");
  const speakerSection = els.speakers?.closest("section");

  [agendaSection, motionSection, voteSection, speakerSection].forEach((s) => {
    s?.classList.remove("is-primary", "is-collapsed", "is-emphasis", "is-compact", "is-idle");
  });

  // Priority is visual order + emphasis only — never clip section bodies.
  if (votingOpen) {
    voteSection?.classList.add("is-primary", "is-emphasis");
    motionSection?.classList.add("is-emphasis");
    agendaSection?.classList.add("is-idle");
  } else if (hasMotion) {
    motionSection?.classList.add("is-primary", "is-emphasis");
    voteSection?.classList.add("is-idle");
  } else {
    agendaSection?.classList.add("is-primary");
    voteSection?.classList.add("is-idle");
    if (!hasMotion) motionSection?.classList.add("is-compact", "is-idle");
  }

  if (speakerActive) {
    speakerSection?.classList.add("is-emphasis");
  }
}

function syncFloorBanner() {
  const banner = qs("#floor-banner");
  if (!banner) return;
  const current = state.queue?.queue?.find((s) => s.id === state.queue.currentSpeakerRequestId);
  const isMine = Boolean(myGrantedFloor());
  const myRequest = mySpeakerRequest();
  const floorKey = isMine ? String(myGrantedFloor()?.id || "floor") : myRequest ? String(myRequest.id) : null;

  if (isMine) {
    banner.hidden = false;
    banner.innerHTML = `<strong>${escapeHtml(t("assembly.youHaveFloor"))}</strong>
      <span class="muted">${escapeHtml(t("assembly.floorVsMic") || "Gobernanza · distinto del micrófono")}</span>`;
    banner.classList.add("is-active");
    if (lastFloorToastId !== floorKey) {
      lastFloorToastId = floorKey;
      showToast(t("assembly.floorGrantedToast") || "El presidente te ha concedido la palabra.", "success");
    }
  } else if (myRequest) {
    banner.hidden = false;
    const pos = myQueuePosition() ?? "—";
    banner.innerHTML = `<strong>${escapeHtml(t("assembly.requestSent") || "Solicitud enviada")}</strong>
      <span>${escapeHtml(t("assembly.queuePosition", { n: pos }) || `Posición ${pos}`)}</span>`;
    banner.classList.remove("is-active");
    lastFloorToastId = floorKey;
  } else if (current && state.viewerRole === "Operator") {
    banner.hidden = true;
    lastFloorToastId = null;
  } else {
    banner.hidden = true;
    banner.classList.remove("is-active");
    lastFloorToastId = null;
  }
  syncMeetingControlBar();
}

function renderQuorumDetails() {
  const details = qs("#quorum-details");
  if (!details || !state.quorum) return;
  const q = state.quorum;
  details.innerHTML = `
    <dl class="quorum-details-list">
      <div><dt>${escapeHtml(t("quorum.status") || "Estado")}</dt><dd>${escapeHtml(
        q.quorumReached ? t("quorum.reached") || "Quórum alcanzado" : t("quorum.notReached") || "Quórum no alcanzado"
      )}</dd></div>
      <div><dt>${escapeHtml(t("quorum.coefficient"))}</dt><dd class="metric-number">${q.currentCoefficient == null ? "Consultando quórum…" : `${Number(q.currentCoefficient).toLocaleString("es-PA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`}</dd></div>
      <div><dt>${escapeHtml(t("quorum.requiredMinimum") || "Mínimo requerido")}</dt><dd class="metric-number">${q.requiredCoefficient == null ? "Consultando quórum…" : `${Number(q.requiredCoefficient).toLocaleString("es-PA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`}</dd></div>
      <div><dt>${escapeHtml(t("quorum.contributingPeople") || "Personas en el quórum")}</dt><dd>${contributingPeople(q) ?? "—"}</dd></div>
      <div><dt>${escapeHtml(t("quorum.presentUnits"))}</dt><dd>${q.presentUnits ?? "—"}</dd></div>
      <div><dt>${escapeHtml(t("quorum.coeffBasis") || "Base del PH")}</dt><dd>${escapeHtml(
        t("quorum.coeffHint", {
          pct: Number(q.requiredPercent ?? 0).toFixed(0),
          total: Number(q.eligibleCoefficientTotal ?? 0).toFixed(2)
        })
      )}</dd></div>
      <div><dt>${escapeHtml(t("quorum.lastUpdate"))}</dt><dd>${escapeHtml(
        q.capturedAtUtc || q.updatedAtUtc
          ? new Intl.DateTimeFormat(undefined, { timeStyle: "medium" }).format(
              new Date(q.capturedAtUtc || q.updatedAtUtc)
            )
          : "—"
      )}</dd></div>
    </dl>`;
}

function wireQuorumDetails() {
  const chip = els.quorum;
  const details = qs("#quorum-details");
  if (!chip || !details || chip.dataset.wired) return;
  chip.dataset.wired = "1";
  chip.tabIndex = 0;
  chip.setAttribute("aria-expanded", "false");
  const toggle = () => {
    const open = details.hidden;
    details.hidden = !open;
    chip.setAttribute("aria-expanded", String(open));
    if (open) renderQuorumDetails();
  };
  chip.addEventListener("click", (e) => {
    if (e.target.closest("button,a")) return;
    toggle();
  });
  chip.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
    if (e.key === "Escape") {
      details.hidden = true;
      chip.setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("click", (e) => {
    if (!chip.contains(e.target)) {
      details.hidden = true;
      chip.setAttribute("aria-expanded", "false");
    }
  });
}

function emptyState(what, why = "", next = "") {
  return `
    <div class="empty-state panel-compact-empty" role="status">
      <p class="empty-state-what">${escapeHtml(what)}</p>
      ${why ? `<p class="empty-state-why">${escapeHtml(why)}</p>` : ""}
      ${next ? `<p class="empty-state-next muted">${escapeHtml(next)}</p>` : ""}
    </div>`;
}

function motionStatusOf(motionOrStatus) {
  if (typeof motionOrStatus === "string") return motionOrStatus;
  return String(motionOrStatus?.status || motionOrStatus?.Status || "");
}

function isFinishedMotion(motionOrStatus) {
  const status = motionStatusOf(motionOrStatus);
  return status === "Approved" || status === "Rejected" || status === "Cancelled" || status === "NoValidDecision";
}

function rememberMotion(motion) {
  const id = String(motion?.id || motion?.Id || "");
  if (!id) return;
  const list = Array.isArray(state.motions) ? [...state.motions] : [];
  const idx = list.findIndex((m) => String(m.id || m.Id || "") === id);
  if (idx >= 0) list[idx] = { ...list[idx], ...motion, id: motion.id || motion.Id || list[idx].id };
  else list.push({ ...motion, id: motion.id || motion.Id });
  state.motions = list;
}

let finishedMotionNoticeKey = "";

function announceFinishedMotion(motionId, status) {
  const normalized = motionStatusOf(status);
  const key = `${motionId || ""}:${normalized}`;
  if (!motionId || finishedMotionNoticeKey === key) return;
  finishedMotionNoticeKey = key;
  showToast(voteResultPhrase(normalized), "info");
}

/** Drop a decided motion from the live slot. Votes and the motion row stay in history. */
function finishMotion(motionId, status) {
  const id = String(motionId || "");
  const normalized = motionStatusOf(status);
  if (id) {
    const current = (state.motions || []).find((m) => String(m.id || m.Id || "") === id) || {};
    rememberMotion({ ...current, id: current.id || motionId, status: normalized || current.status });
  }
  const activeId = String(state.motion?.id || state.motion?.Id || "");
  if (!state.motion || !activeId || activeId === id || isFinishedMotion(state.motion)) {
    const next = (state.motions || []).find((m) => {
      const mid = String(m.id || m.Id || "");
      if (id && mid === id) return false;
      const st = motionStatusOf(m);
      return st === "Presented" || st === "Voting";
    });
    state.motion = next || null;
  }
  const sessionMotion = String(state.session?.motionId || state.session?.MotionId || "");
  const sessionStatus = String(state.session?.status || state.session?.Status || "");
  if (state.session && (sessionStatus !== "Open" || sessionMotion === id)) {
    state.session = null;
    state.tally = null;
    state.myVote = null;
    state.myVoteStatus = null;
  }
}

function motionTextOverlaps(a, b) {
  const left = String(a || "").replace(/\s+/g, " ").trim().toLowerCase();
  const right = String(b || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function motionDisplayText(motion) {
  const candidates = [motion?.questionText, motion?.body, motion?.title]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  const unique = [];
  for (const text of candidates) {
    if (unique.some((kept) => motionTextOverlaps(kept, text))) continue;
    unique.push(text);
  }
  if (!unique.length) return "";
  return unique.sort((a, b) => b.length - a.length)[0];
}

function renderMotion() {
  if (!els.motion) return;
  const operator = state.viewerRole === "Operator";
  const canPresent =
    operator &&
    hasPermission(state.user, "motion:create") &&
    (state.assembly?.status === "InProgress" || state.assembly?.status === "Paused") &&
    state.session?.status !== "Open";

  const body = motionDisplayText(state.motion);
  const long = body.length > 280;
  const presentControls = canPresent
    ? `<div class="cta-row" style="margin-top:0.75rem">
         <button type="button" class="btn btn-primary" data-action="present-motion">${escapeHtml(
           t("assembly.presentMotion") || "Presentar moción"
         )}</button>
       </div>`
    : "";

  if (!state.motion || isFinishedMotion(state.motion)) {
    els.motion.innerHTML =
      emptyState(
        t("assembly.noMotion"),
        t("assembly.noMotionWhy"),
        canPresent ? t("assembly.noMotionNextPresent") || t("assembly.noMotionNext") : t("assembly.noMotionNext")
      ) + presentControls;
    wirePresentMotion();
    return;
  }

  els.motion.innerHTML = `
    <article class="motion-card" aria-label="${escapeHtml(t("assembly.motion"))}">
      <p class="badge badge-live">${escapeHtml(state.motion.code || t("assembly.motion"))}</p>
      <div class="motion-body ${long ? "is-clamped" : ""}" id="motion-body-text">${escapeHtml(body)}</div>
      ${
        long
          ? `<button type="button" class="btn btn-ghost" data-action="expand-motion">${escapeHtml(t("assembly.showMore"))}</button>`
          : ""
      }
      <p class="muted">${escapeHtml(t("assembly.motionStatus"))}: ${escapeHtml(statusLabel(state.motion.status))}</p>
      ${
        state.motion.status === "Draft" || canPresent
          ? presentControls
          : ""
      }
    </article>
  `;
  els.motion.querySelector("[data-action='expand-motion']")?.addEventListener("click", (event) => {
    const text = els.motion.querySelector("#motion-body-text");
    text?.classList.toggle("is-clamped");
    const expanded = !text?.classList.contains("is-clamped");
    event.currentTarget.textContent = expanded ? t("assembly.showLess") : t("assembly.showMore");
  });
  wirePresentMotion();
}

function wirePresentMotion() {
  els.motion?.querySelector("[data-action='present-motion']")?.addEventListener("click", presentMotionFlow);
}

async function presentMotionFlow() {
  try {
    const motions = await fetchAssemblyMotions({ force: true });
    const list = Array.isArray(motions) ? motions : motions?.items || [];
    const usable = list.filter((m) => (m.status === "Draft" || m.status === "Presented") && motionDisplayText(m).trim().length >= 8);
    const short = list.find((m) => m.status === "Draft") || list.find((m) => m.status === "Presented");
    const draft = usable[0] || null;
    if (!draft) {
      const saved = motionDisplayText(short).trim();
      showError(saved
        ? "Escribe una pregunta válida antes de publicar."
        : (t("assembly.noMotionAvailable") || "No hay mociones disponibles."));
      return;
    }
    const text = motionDisplayText(draft);
    const code = String(draft.code || "").trim();
    const lines = [];
    if (code && !motionTextOverlaps(code, text)) lines.push(code);
    if (text) lines.push(text);
    const ok = await confirmDialog({
      title: t("assembly.presentMotion") || "Presentar moción",
      body: lines.join("\n\n") || "¿Presentar esta moción?",
      confirmLabel: t("confirm")
    });
    if (!ok) return;
    const written = text.trim();
    const stored = String(draft.questionText || "").trim();
    if (stored !== written) {
      await api(`/api/assemblies/${assemblyId}/motions/${draft.id}`, {
        method: "PUT",
        body: {
          title: written.slice(0, 120),
          body: written,
          questionText: written
        }
      });
    }
    state.motion = await api(`/api/assemblies/${assemblyId}/motions/present`, {
      method: "POST",
      body: { motionId: draft.id }
    });
    invalidateCachedGet(`/api/assemblies/${assemblyId}/motions`);
    showToast(t("assembly.motionPresented") || "Moción presentada", "success");
    refreshPanels();
  } catch (error) {
    showError(error.message);
  }
}

function syncOperationalPriority() {
  syncContextPriority();
  syncLiveMode();
  syncOperatorActions();
  syncContextualGuide();
  syncFloorBanner();
}

function updateLiveHeader() {
  const live = state.assembly?.status === "InProgress";
  els.liveChip.hidden = !live;
  els.liveLabel.textContent = t("assembly.live");
  if (els.statusLine) {
    els.statusLine.textContent = state.assembly
      ? `${t("assembly.statusLabel")}: ${statusLabel(state.assembly.status)}`
      : "";
  }
}

function tickDuration() {
  if (!state.startedAtUtc || state.assembly?.status !== "InProgress") {
    els.duration.textContent = "00:00:00";
    return;
  }
  els.duration.textContent = formatDuration(Date.now() - new Date(state.startedAtUtc).getTime());
}

let refreshPanelsRaf = 0;

async function fetchAssemblyMotions({ force = false } = {}) {
  const path = `/api/assemblies/${assemblyId}/motions`;
  const cacheKey = `GET:${path}`;
  if (force) invalidateCachedGet(cacheKey);
  return cachedGet(path, { ttlMs: 2500, cacheKey });
}


function findSelfParticipant() {
  const uid = state.user?.userId || state.user?.id;
  if (!uid) return null;
  const list = state.participants instanceof Map
    ? [...state.participants.values()]
    : Array.isArray(state.participants)
      ? state.participants
      : [];
  return (
    list.find(
      (p) =>
        String(p.userId || p.UserId || "").toLowerCase() === String(uid).toLowerCase()
    ) || null
  );
}

function syncContextualGuide() {
  const guideRoot = qs("#contextual-guide");
  const stageRoot = qs("#contextual-guide-stage");
  if (!guideRoot && !stageRoot) return;

  const guideMotion = state.motion && !isFinishedMotion(state.motion) ? state.motion : null;
  const guideSession =
    state.session?.status === "Open" || state.session?.Status === "Open" ? state.session : null;
  const guide = resolveContextualGuide({
    role: state.viewerRole === "Operator" ? "Operator" : "Owner",
    user: state.user,
    assembly: state.assembly,
    motion: guideMotion,
    motions: state.motions || [],
    session: guideSession,
    quorum: state.quorum,
    self: findSelfParticipant(),
    participants:
      state.participants instanceof Map
        ? [...state.participants.values()]
        : state.participants || [],
    myVote: state.myVote,
    myVoteStatus: state.myVoteStatus,
    connection: state.connectionStatus,
    assemblyId,
    phId: state.assembly?.propertyHorizontalId || null
  });

  const onAction = async (actionId) => {
    try {
      if (actionId === "reload") { location.reload(); return; }
      if (actionId === "go-checkin") { location.href = `/checkin.html?assemblyId=${assemblyId}`; return; }
      if (actionId === "padron-diagnostic") {
        window.open(`/api/assemblies/${assemblyId}/quorum/padron-diagnostic`, "_blank", "noopener");
        return;
      }
      if (actionId === "start-assembly") { await constituteAssembly(); return; }
      if (actionId === "resume-assembly") { qs("#btn-resume")?.click(); return; }
      if (actionId === "focus-vote" || actionId === "open-voting" || actionId === "close-voting") {
        qs("#tab-vote")?.click();
        qs("#governance-sidebar")?.classList.add("is-open");
        if (actionId === "open-voting") qs('[data-action="open-vote"]')?.click();
        if (actionId === "close-voting") qs('[data-action="close-vote"]')?.click();
        return;
      }
      if (actionId === "present-motion" || actionId === "quick-question") {
        qs("#tab-vote")?.click();
        qs("#governance-sidebar")?.classList.add("is-open");
        if (actionId === "quick-question") qs('[data-lv="quick"]')?.click();
        else {
          const presentBtn = qs('[data-lq="present"]') || qs("[data-action='present-motion']") || qs('[data-lv="pick"]');
          presentBtn?.click();
        }
      }
    } catch (error) {
      const block = explainBlockCode(error?.code, error?.message);
      showError(`${block.title}: ${block.explanation}`);
    }
  };

  if (guideRoot) renderContextualGuide(guideRoot, guide, { onAction });

  const chip = els.stageGuideChip || qs("#cx-guide-stage-chip");
  if (stageRoot) {
    const operator = state.viewerRole === "Operator";
    const waitingNotice =
      guide.id === "owner-waiting-scheduled" || guide.id === "owner-checkin";
    const showStage =
      !operator &&
      !waitingNotice &&
      (String(guide.id).includes("owner") || guide.severity === "danger" || guide.severity === "warning") &&
      guide.id !== "owner-can-vote";
    if (showStage) {
      if (isStageGuideMinimized()) {
        stageRoot.hidden = true;
        stageRoot.innerHTML = "";
        renderStageGuideChip(chip, guide, {
          onRestore: () => {
            setStageGuideMinimized(false);
            syncContextualGuide();
          }
        });
      } else {
        hideStageGuideChip(chip);
        renderContextualGuide(stageRoot, guide, {
          onAction,
          onMinimize: () => {
            setStageGuideMinimized(true);
            syncContextualGuide();
          }
        });
      }
    } else {
      stageRoot.hidden = true;
      stageRoot.innerHTML = "";
      hideStageGuideChip(chip);
    }
  }
}

function ensureWaitingMinimizeControl(banner) {
  if (!banner || state.viewerRole === "Operator") return;
  if (banner.querySelector("[data-waiting-minimize]")) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-ghost btn-sm waiting-room-banner__minimize";
  btn.setAttribute("data-waiting-minimize", "1");
  btn.textContent = t("guide.minimize") || "Minimizar";
  btn.setAttribute("aria-label", btn.textContent);
  btn.addEventListener("click", () => {
    setWaitingBannerMinimized(true);
    syncLiveMode();
  });
  banner.appendChild(btn);
}

/** Coalesce SignalR/UI bursts into one paint per animation frame. */
function refreshPanels() {
  if (refreshPanelsRaf) return;
  refreshPanelsRaf = requestAnimationFrame(() => {
    refreshPanelsRaf = 0;
    refreshPanelsNow();
  });
}

function refreshPanelsNow() {
  const sidebar = els.room?.querySelector(".sidebar");
  const preservedScrollTop = sidebar?.scrollTop ?? 0;
  const operator = state.viewerRole === "Operator";
  renderQuorum(els.quorum, state.quorum, { compact: true });
  syncMobileOverview();
  renderAgenda(els.agenda, state.agenda, {
    canManage: operator && hasPermission(state.user, "agenda:manage"),
    compact: false,
    motions: state.motions || [],
    votingOpen: (state.session?.status || state.session?.Status) === "Open",
    assemblyStatus: state.assembly?.status || state.assembly?.Status || "",
    onActivate: async (id) => {
      try {
        state.agenda = await setActiveAgendaItem(assemblyId, id);
        refreshPanels();
      } catch (error) {
        showToast(error.message || "No se pudo activar el punto.", "error");
      }
    },
    onComplete: async () => {
      if (agendaAdvanceBusy) return;
      agendaAdvanceBusy = true;
      try {
        state.agenda = await completeActiveAgendaItem(assemblyId);
        refreshPanels();
      } catch (error) {
        showToast(error.message || "No se pudo finalizar el punto.", "error");
      } finally {
        agendaAdvanceBusy = false;
      }
    }
  });

  if (operator) {
    renderSpeakerQueue(els.speakers, activeSpeakerQueue(state.queue), {
      canModerate: hasPermission(state.user, "meeting:moderate"),
      onGrant: async (id) => {
        try {
          await grantFloor(assemblyId, id);
          state.queue = await getQueue(assemblyId);
          refreshPanels();
        } catch (error) {
          const mapped = mapSpeakerError(error);
          showToast(mapped.message || t("assembly.speakerGenericError"), "error");
          showError("");
          await hydrateSpeakerQueue();
        }
      },
      onComplete: async (id) => {
        try {
          await completeFloor(assemblyId, id);
          state.queue = await getQueue(assemblyId);
          refreshPanels();
        } catch (error) {
          const mapped = mapSpeakerError(error);
          showToast(mapped.message || t("assembly.speakerGenericError"), "error");
          showError("");
          await hydrateSpeakerQueue();
        }
      },
      onReject: async (id) => {
        try {
          await rejectFloor(assemblyId, id);
          state.queue = await getQueue(assemblyId);
          refreshPanels();
        } catch (error) {
          const mapped = mapSpeakerError(error);
          showToast(mapped.message || t("assembly.speakerGenericError"), "error");
          showError("");
          await hydrateSpeakerQueue();
        }
      },
      onSkip: async (id) => {
        try {
          await skipFloor(assemblyId, id);
          state.queue = await getQueue(assemblyId);
          refreshPanels();
        } catch (error) {
          const mapped = mapSpeakerError(error);
          showToast(mapped.message || t("assembly.speakerGenericError"), "error");
          showError("");
          await hydrateSpeakerQueue();
        }
      }
    });
  }

  renderMotion();

  const voteUpdating = qs("#vote-updating");
  if (voteUpdating) {
    voteUpdating.hidden = true;
  }

  const permissionCanCast = hasPermission(state.user, "vote:cast");
  const statusCode = String(state.myVoteStatus?.status || state.myVoteStatus?.Status || "").toUpperCase();
  const eligibleToShowCast =
    permissionCanCast &&
    (!state.session ||
      state.session.status !== "Open" ||
      statusCode === "ELIGIBLE" ||
      statusCode === "ALREADY_VOTED" ||
      Boolean(state.myVote?.evidenceId) ||
      // Status still loading — allow panel to render; eligibility branch waits for myStatus
      !statusCode);

  const orderedMotions = [...(state.motions || [])]
    .filter((m) => m.designStatus !== "Archived")
    .sort((a, b) => {
      const ao = Number(a.displayOrder ?? a.DisplayOrder ?? 0);
      const bo = Number(b.displayOrder ?? b.DisplayOrder ?? 0);
      if (ao !== bo) return ao - bo;
      const ac = Date.parse(a.createdAtUtc || a.CreatedAtUtc || 0) || 0;
      const bc = Date.parse(b.createdAtUtc || b.CreatedAtUtc || 0) || 0;
      if (ac !== bc) return ac - bc;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });
  const liveMotion = state.motion && !isFinishedMotion(state.motion) ? state.motion : null;
  const sessionOpen = state.session?.status === "Open" || state.session?.Status === "Open";
  const closedTally = !sessionOpen && !liveMotion ? state.closedResult : null;
  const closedMotionId = closedTally?.motionId || closedTally?.MotionId;
  const closedMotion = closedTally
    ? (state.motions || []).find((m) => String(m.id || m.Id) === String(closedMotionId)) || null
    : null;
  const activeMotionId = liveMotion?.id || (sessionOpen ? state.session?.motionId || state.session?.MotionId : null) || null;
  const questionIdx = activeMotionId
    ? orderedMotions.findIndex((m) => m.id === activeMotionId)
    : -1;

  renderVotePanel(els.vote, {
    session: sessionOpen ? state.session : closedTally ? { status: "Closed" } : null,
    tally: sessionOpen ? state.tally : closedTally,
    myVote: state.myVote,
    myStatus: state.myVoteStatus || null,
    motion: sessionOpen ? liveMotion : closedMotion || liveMotion,
    canCast: eligibleToShowCast,
    canOpen:
      operator &&
      hasPermission(state.user, "vote:open") &&
      liveMotion?.status === "Presented" &&
      state.session?.status !== "Open",
    canClose: operator && hasPermission(state.user, "vote:close"),
    operatorView: operator,
    eligibleVoters:
      state.session?.eligibleVoters ??
      state.tally?.eligibleVoters ??
      state.quorum?.eligibleUnits ??
      (state.participants.size || null),
    questionIndex: questionIdx >= 0 ? questionIdx + 1 : null,
    questionTotal: orderedMotions.length || null,
    onCast: async (choice) => {
      try {
        const receipt = await castVote(assemblyId, state.session.id, choice);
        state.myVote = {
          evidenceId: receipt.evidenceId,
          castAtUtc: receipt.castAtUtc
        };
        state.myVoteStatus = {
          ...(state.myVoteStatus || {}),
          status: "ALREADY_VOTED",
          evidenceId: receipt.evidenceId,
          castAtUtc: receipt.castAtUtc
        };
        const merged = tallyFromCastReceipt(receipt, state.tally, state.session);
        if (merged) {
          state.tally = merged;
        }
        showError("");
        ensureMobileVoting()?.sync();
        return receipt;
      } catch (error) {
        // Strip technical codes from surface message
        const human = mapCastError(error);
        const err = new Error(human);
        err.status = error?.status;
        err.code = error?.code;
        throw err;
      }
    },
    onVerify: async () => {
      if (!state.session?.id) {
        await rehydrate();
        return null;
      }
      try {
        const status = await getMyVoteStatus(assemblyId, state.session.id);
        state.myVoteStatus = status;
        if (status?.evidenceId || status?.EvidenceId) {
          state.myVote = {
            evidenceId: status.evidenceId || status.EvidenceId,
            castAtUtc: status.castAtUtc || status.CastAtUtc
          };
          return status;
        }
      } catch {
        /* fall through */
      }
      await rehydrate();
      return state.myVote;
    },
    onOpen: async (policy = "HiddenUntilClose") => {
      if (!state.motion) {
        showError(t("assembly.noMotion"));
        return;
      }
      if (state.motion.status === "Draft") {
        showError("La pregunta está en borrador. Preséntela antes de abrir la votación.");
        return;
      }
      const ok = await confirmDialog({
        title: t("assembly.openVoting"),
        body: t("assembly.confirmOpenVoting"),
        confirmLabel: t("voting.open"),
        cancelLabel: t("cancel")
      });
      if (!ok) return;
      const hidePartial = policy !== "LiveResults";
      try {
        invalidateCachedGet(`/api/assemblies/${assemblyId}/`);
        state.session = await openVoting(assemblyId, state.motion.id, hidePartial, policy);
        state.closedResult = null;
        state.tally = {
          votesCast: 0,
          eligibleVoters: state.session.eligibleVoters,
          eligibleCoefficient: state.session.eligibleCoefficient,
          trendHidden: policy !== "LiveResults",
          resultVisibilityPolicy: policy
        };
        state.myVote = null;
        state.myVoteStatus = null;
        refreshPanels();
        ensureMobileVoting()?.onOpened();
      } catch (error) {
        const mapped = mapOpenVotingError(error);
        const block = explainBlockCode(error?.code, mapped);
        showError(`${block.title}. ${block.explanation} ${block.next}`);
        syncContextualGuide();
      }
    },
    onClose: async () => {
      const cast = state.tally?.votesCast ?? 0;
      const eligible = state.session?.eligibleVoters ?? state.tally?.eligibleVoters ?? "—";
      const pending =
        typeof eligible === "number" ? Math.max(0, eligible - cast) : "—";
      const ok = await confirmDialog({
        title: t("assembly.closeVoting"),
        body: `${t("assembly.confirmCloseVoting")}\n\n${t("voting.votesReceived")}: ${cast} / ${eligible}\n${t("voting.pending")}: ${pending}`,
        confirmLabel: t("voting.close"),
        danger: true
      });
      if (!ok) return;
      const result = await closeVoting(assemblyId, state.session.id);
      const motionId = result?.motionId || result?.MotionId || state.session?.motionId || state.session?.MotionId;
      const motionStatus = result?.motionStatus || result?.MotionStatus || result?.tally?.decisionStatus;
      state.closedResult = result?.tally || result?.Tally || null;
      state.session = null;
      state.tally = null;
      ensureMobileVoting()?.onClosed();
      finishMotion(motionId, motionStatus);
      announceFinishedMotion(motionId, motionStatus);
      refreshPanels();
    }
  });

  if (els.vote) {
    if (operator) {
      liveWorkspace.mountOperatorChrome(els.vote);
      liveWorkspace.syncLockBanner(document.querySelector("#questionnaire-panel"));
    }
    liveWorkspace.renderQuestionnaire(els.vote, {
      motions: state.motions || [],
      activeMotionId,
      session: sessionOpen ? state.session : null,
      canManage:
        operator &&
        (hasPermission(state.user, "motion:create") || hasPermission(state.user, "vote:open"))
    });
  }

  const current = state.queue?.queue?.find((s) => s.id === state.queue.currentSpeakerRequestId);
  const waiting =
    state.assembly?.status === "Scheduled" ||
    state.assembly?.status === "CheckIn" ||
    state.assembly?.status === "Draft";
  if (waiting) {
    if (els.speakerName) els.speakerName.textContent = t("assembly.waitingRoom") || "Sala en espera";
    if (els.speakerMeta) els.speakerMeta.textContent = "";
  } else {
    els.speakerName.textContent = current?.displayName || t("assembly.waitingRoom");
    if (current) {
      els.speakerMeta.textContent = t("assembly.speaking");
    } else if (state.assembly) {
      els.speakerMeta.textContent = "";
    } else {
      els.speakerMeta.textContent = t("assembly.preparing");
    }
  }

  updateLiveHeader();
  renderParticipants();
  syncOperationalPriority();
  const ownerBallotOpen = !operator && state.session?.status === "Open";
  if (sidebar && !ownerBallotOpen) {
    // Realtime re-renders must not yank the operator's reading position.
    sidebar.scrollTop = preservedScrollTop;
  }

  // Owner + open vote: ballot first in rail; scroll choices into the window viewport.
  if (ownerBallotOpen && els.vote) {
    try {
      if (sidebar) sidebar.scrollTop = 0;
      const target = els.vote.querySelector(".choice-cards") || els.vote;
      target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    } catch {
      /* ignore */
    }
  }
}

function applyRoomState(room) {
  state.assembly = room.assembly || state.assembly;
  state.quorum = room.quorum;
  state.agenda = room.agenda;
  state.motion = room.motion && !isFinishedMotion(room.motion) ? room.motion : null;
  const roomSession = room.session;
  const roomSessionStatus = String(roomSession?.status || roomSession?.Status || "");
  if (roomSession && roomSessionStatus !== "Open") {
    state.session = null;
    state.tally = null;
  } else {
    state.session = roomSession;
    state.tally = room.tally;
  }
  state.queue = room.queue;
  state.myVote = room.myVote;
  state.myVoteStatus = room.myVoteStatus || state.myVoteStatus || null;
  state.startedAtUtc = room.startedAtUtc || state.startedAtUtc;
  if (room.screenShare !== undefined) {
    applyScreenShareState(room.screenShare, { toast: false });
  }
  if (room.viewerRole) {
    state.viewerRole = room.viewerRole;
  } else {
    state.viewerRole = resolveViewerRole(state.user, room);
  }
  syncParticipantsFromList(room.participants);
  if (state.assembly) {
    els.phName.textContent = state.assembly.propertyHorizontalName || "—";
    els.assemblyTitle.textContent = state.assembly.title || "";
  }
  applyRoleChrome();
  refreshPanels();
  wireQuorumDetails();
}

async function rehydrate() {
  const room = await hydrateRoomState(assemblyId, {
    userId: state.user?.userId || state.user?.id
  });
  applyRoomState(room);
  try {
    const motions = await fetchAssemblyMotions();
    if (Array.isArray(motions)) state.motions = motions;
  } catch {
    /* optional */
  }
  await hydrateRecording();
  if (room._fallbackMessage) {
    showToast(room._fallbackMessage, "info");
  }
  ensureMobileVoting();
  if (state.session?.status === "Open" && hasPermission(state.user, "vote:cast") && state.session?.id) {
    try {
      const st = await getMyVoteStatus(assemblyId, state.session.id);
      state.myVoteStatus = st;
      if (st?.evidenceId || st?.EvidenceId) {
        state.myVote = {
          evidenceId: st.evidenceId || st.EvidenceId,
          castAtUtc: st.castAtUtc || st.CastAtUtc
        };
      }
      refreshPanels();
    } catch {
      /* keep */
    }
    mobileVoting?.onOpened();
  } else {
    mobileVoting?.sync();
  }
}

/** Coalesce bursty SignalR status/presence into one authoritative snapshot. */
let rehydrateCoalesce = null;
let rehydrateQueued = false;
async function rehydrateFromRealtime(reason = "signalr") {
  if (rehydrateCoalesce) {
    rehydrateQueued = true;
    return rehydrateCoalesce;
  }
  rehydrateCoalesce = (async () => {
    do {
      rehydrateQueued = false;
      await rehydrate();
    } while (rehydrateQueued);
  })()
    .catch((err) => {
      console.warn("Realtime rehydrate failed", reason, err);
    })
    .finally(() => {
      rehydrateCoalesce = null;
    });
  return rehydrateCoalesce;
}

function applyAssemblySummary(summary) {
  if (!summary) return;
  const nextStatus = summary.status || summary.Status || state.assembly?.status;
  state.assembly = {
    ...(state.assembly || {}),
    ...summary,
    id: summary.id || summary.Id || state.assembly?.id,
    status: nextStatus
  };
}

function isQuorumNewer(incoming, current) {
  const nextTs = Date.parse(incoming?.calculatedAtUtc || incoming?.CalculatedAtUtc || 0) || 0;
  const curTs = Date.parse(current?.calculatedAtUtc || current?.CalculatedAtUtc || 0) || 0;
  if (!nextTs || !curTs) return true;
  return nextTs >= curTs;
}

function syncOfficialSpeakerHighlight() {
  const currentId = state.queue?.currentSpeakerRequestId;
  const current = state.queue?.queue?.find((s) => s.id === currentId);
  const identity = current?.userId ? String(current.userId).replace(/-/g, "") : null;
  highlightOfficialSpeaker(els.video, identity);
  return { current, identity };
}

function primeMicrophonePermission() {
  if (!navigator.mediaDevices?.getUserMedia || isMeetingModerator()) return;
  navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      stream.getTracks().forEach((track) => track.stop());
    })
    .catch(() => {
      /* the grant still tries to open the microphone */
    });
}

async function openMicrophoneForGrantedFloor() {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const result = await setLocalMicrophoneEnabled(true);
      if (result?.ok) return true;
    } catch {
      /* permission on the call may arrive a moment after the floor grant */
    }
    if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return false;
}

async function syncPublishForFloor() {
  const { current, identity } = syncOfficialSpeakerHighlight();
  const mine = Boolean(current && state.user && canUseMicrophone() && myGrantedFloor());
  if (identity) {
    setMediaViewMode("focus");
  } else {
    setMediaViewMode("grid");
  }
  if (!canUseMicrophone()) {
    lastMicGateFloorId = null;
    if (getLocalPublishIntent().mic) {
      try {
        await setLocalMicrophoneEnabled(false);
      } catch {
        /* the server grant also drops the track */
      }
    }
  } else if (mine) {
    const floorId = String(current?.id || current?.Id || "floor");
    if (lastMicGateFloorId !== floorId) {
      lastMicGateFloorId = floorId;
      const opened = await openMicrophoneForGrantedFloor();
      showToast(
        opened
          ? t("assembly.floorMicEnabled") || "Tiene la palabra. Su micrófono está activo."
          : t("assembly.floorMicEnableFailed") ||
              "Tiene la palabra. Active el micrófono si no se encendió solo.",
        opened ? "success" : "info"
      );
    }
  }
  renderMediaCockpit();
  renderIncidentStrip();
  updateMediaConnectionBanner();
  syncMeetingControlBar();
}

function finishSentence(text) {
  const clean = String(text || "").trim().replace(/\.+$/, "");
  return clean ? `${clean}.` : "";
}

function updateMediaConnectionBanner() {
  const el = qs("#media-connection-state");
  if (!el) return;
  const st = getMediaConnectionState();
  const data = state.connectionStatus || "disconnected";
  const dataLabel = data === "connected"
    ? "Datos de la sala: conectados"
    : data === "reconnecting"
      ? "Datos de la sala: reconectando"
      : "Datos de la sala: sin conexión";
  const avLabel = {
    connected: "Audio y video: conectados",
    idle: "Audio y video: sin iniciar",
    connecting: t("media.connecting") || "Audio y video: conectando",
    reconnecting: t("media.reconnecting") || "Audio y video: reconectando",
    disconnected: "Audio y video: desconectados",
    "governance-only": "Audio y video: no disponibles"
  }[st] || `Audio y video: ${st}`;
  el.hidden = false;
  el.textContent = [finishSentence(dataLabel), finishSentence(avLabel)].filter(Boolean).join(" ");
  renderPeoplePanel();
}

async function bootstrapMeeting() {
  setIncidentHandler(() => {
    renderIncidentStrip();
    renderMediaCockpit();
    updateMediaConnectionBanner();
  });

  const prefs = loadDevicePrefs();
  const micBtn = qs("#btn-mic");
  const camBtn = qs("#btn-cam");
  const screenBtn = qs("#btn-screen");
  if (!mediaControlsWired) {
    mediaControlsWired = true;
    wireMeetingDrawers();
    setLocalScreenShareEndedHandler(() => {
      stopLocalScreenShare({ reason: "browser" }).catch(() => {});
    });
    if (micBtn) {
      micBtn.addEventListener("click", async () => {
        if (!canUseMicrophone()) {
          showToast(
            t("assembly.floorMicLocked") || "Pida la palabra para activar el micrófono.",
            "info"
          );
          syncMeetingControlBar();
          return;
        }
        const next = micBtn.getAttribute("aria-pressed") !== "true";
        setMediaBusy(next ? t("media.connectingMic") || "Conectando micrófono…" : "");
        micBtn.disabled = true;
        try {
          const result = await setLocalMicrophoneEnabled(next);
          if (!result.ok) {
            if (result.code === "PERMISSION_DENIED") {
              showToast(
                t("media.permissionDenied") ||
                  "Micrófono bloqueado por el navegador. Revise la configuración del sitio.",
                "error"
              );
            } else {
              showToast(t("media.publishFailed"), "warn");
            }
          }
          await unlockRemoteAudio();
        } finally {
          setMediaBusy("");
          syncMeetingControlBar();
        }
      });
    }
    if (camBtn) {
      camBtn.addEventListener("click", async () => {
        const next = camBtn.getAttribute("aria-pressed") !== "true";
        setMediaBusy(next ? t("media.activatingCamera") || "Activando cámara…" : "");
        camBtn.disabled = true;
        try {
          const result = await setLocalCameraEnabled(next);
          if (!result.ok) {
            if (result.code === "PERMISSION_DENIED") {
              showToast(
                t("media.permissionDenied") ||
                  "Cámara bloqueada por el navegador. Revise la configuración del sitio.",
                "error"
              );
            } else {
              showToast(t("media.publishFailed"), "warn");
            }
          }
          await unlockRemoteAudio();
        } finally {
          camBtn.disabled = false;
          setMediaBusy("");
          syncMeetingControlBar();
        }
      });
    }
    if (screenBtn) {
      screenBtn.addEventListener("click", async () => {
        await toggleScreenShareFromButton();
      });
    }
    qs("#btn-view-grid")?.addEventListener("click", () => {
      setMediaViewMode("grid");
      qs("#btn-view-grid")?.setAttribute("aria-pressed", "true");
      qs("#btn-view-focus")?.setAttribute("aria-pressed", "false");
      closeMeetingDrawers();
    });
    qs("#btn-view-focus")?.addEventListener("click", () => {
      setMediaViewMode("focus");
      qs("#btn-view-grid")?.setAttribute("aria-pressed", "false");
      qs("#btn-view-focus")?.setAttribute("aria-pressed", "true");
      closeMeetingDrawers();
    });
    qs("#btn-media-fullscreen")?.addEventListener("click", async () => {
      const stage = qs(".video-stage");
      if (!stage) return;
      try {
        if (!document.fullscreenElement) await stage.requestFullscreen();
        else await document.exitFullscreen();
      } catch {
        showToast(t("media.fullscreenUnavailable") || "Fullscreen unavailable", "warn");
      }
      closeMeetingDrawers();
    });
    qs("#btn-leave-media")?.addEventListener("click", async () => {
      cancelPendingMedia();
      await disconnectLiveKit();
      if (els.video) {
        els.video.innerHTML = `<div class="empty-state" role="status"><p>${escapeHtml(t("media.leftMedia") || "Audio y video desconectados.")}</p></div>`;
      }
      updateMediaConnectionBanner();
      renderMediaCockpit();
      syncMeetingControlBar();
      closeMeetingDrawers();
    });
    document.addEventListener(
      "pointerdown",
      () => {
        unlockRemoteAudio().catch(() => {});
      },
      { once: true, passive: true }
    );
  }

  try {
    if (isTerminalStatus(state.assembly?.status)) {
      renderAvBlocked(els.video, "Asamblea finalizada — modo consulta.");
      updateMediaConnectionBanner();
      return;
    }

    const info = await fetchRoomInfo(assemblyId);
    if (!info.isAvailable) {
      renderAvBlocked(els.video, info.unavailableReason || t("lobby.avBlocked"));
      updateMediaConnectionBanner();
      return;
    }

    const token = await fetchJoinToken(assemblyId);
    const { identity } = syncOfficialSpeakerHighlight();
    const canPublish = Boolean(token.canPublish);
    const moderator = isMeetingModerator();
    const wantCam = prefs.cameraEnabled !== false;
    const wantMic = moderator && prefs.micEnabled !== false;
    await connectLiveKit(els.video, token, {
      enableCamera: wantCam && canPublish,
      enableMic: wantMic && canPublish,
      officialSpeakerIdentity: identity,
      assemblyId,
      role: state.viewerRole
    });
    // Do not force focus on join — that hid remote tiles on mobile and looked like "solo".
    // Focus is applied only when the floor is granted (syncPublishForFloor).
    try {
      window.__asambleasMediaDiagnostics = getLiveKitDiagnostics;
    } catch {
      /* ignore */
    }
    syncHandTiles();
    syncMeetingControlBar();
  } catch (error) {
    const msg = String(error?.message || "");
    const connection = /Failed to fetch|NetworkError|signal connection|pc connection|could not establish|websocket/i.test(msg);
    const friendly = connection ? t("media.signalFailed") : t("lobby.avBlocked");
    renderAvBlocked(els.video, friendly);
    if (msg && els.video) {
      const details = document.createElement("details");
      details.className = "px-3 pb-3";
      const summary = document.createElement("summary");
      summary.textContent = "Diagnóstico";
      const note = document.createElement("p");
      note.className = "text-secondary";
      note.textContent = msg;
      details.append(summary, note);
      els.video.append(details);
    }
  }
  updateMediaConnectionBanner();
  renderMediaCockpit();
  renderIncidentStrip();
  syncMeetingControlBar();
}

let chatUnread = 0;

function updateChatUnreadBadge() {
  const badge = qs("#chat-unread-badge");
  const btn = qs("#btn-chat");
  const panelOpen = qs("#panel-chat")?.classList.contains("is-open");
  const show = chatIsPhoneLayout() && chatUnread > 0 && !panelOpen;
  if (badge) {
    badge.hidden = !show;
    badge.textContent = chatUnread > 9 ? "9+" : String(chatUnread);
  }
  if (btn) {
    btn.setAttribute("aria-label", show ? `Chat, ${chatUnread} sin leer` : "Chat");
  }
}

function appendChatMessage(msg, { fromHistory = false } = {}) {
  const box = qs("#chat-messages");
  if (!box || !msg) return;
  const id = msg.id || msg.Id;
  if (id && box.querySelector(`[data-chat-id="${id}"]`)) return;
  const kind = msg.kind || msg.Kind || "Participant";
  const author = msg.authorDisplayName || msg.AuthorDisplayName || "";
  const body = msg.body || msg.Body || "";
  const at = msg.createdAtUtc || msg.CreatedAtUtc;
  const time = at ? new Date(at).toLocaleTimeString() : "";
  const el = document.createElement("article");
  el.className = `chat-msg chat-msg--${String(kind).toLowerCase()}`;
  if (id) el.dataset.chatId = id;
  el.innerHTML = `<header><strong>${escapeHtml(author)}</strong> <span class="muted">${escapeHtml(time)}</span>${kind === "Announcement" ? ' <span class="badge">Anuncio</span>' : ""}</header><p>${escapeHtml(body)}</p>`;
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
  const panelOpen = qs("#panel-chat")?.classList.contains("is-open");
  if (!fromHistory && chatIsPhoneLayout() && !panelOpen) {
    chatUnread += 1;
    updateChatUnreadBadge();
  }
}

async function loadChatHistory() {
  const box = qs("#chat-messages");
  if (!box) return;
  try {
    const rows = await api(`/api/assemblies/${assemblyId}/chat?take=80`);
    box.innerHTML = "";
    (Array.isArray(rows) ? rows : []).forEach((row) => appendChatMessage(row, { fromHistory: true }));
  } catch {
    /* chat optional */
  }
}

function chatIsPhoneLayout() {
  return window.matchMedia("(max-width: 767px)").matches;
}

function setChatOpen(open) {
  const panel = qs("#panel-chat");
  const btn = qs("#btn-chat");
  if (!panel) return;
  const phone = chatIsPhoneLayout();
  const visible = phone ? Boolean(open) : true;
  panel.classList.toggle("is-open", visible);
  panel.setAttribute("aria-hidden", visible ? "false" : "true");
  document.querySelector(".room-body")?.classList.toggle("chat-scroll-lock", phone && visible);
  if (btn) {
    btn.setAttribute("aria-expanded", String(phone && visible));
    btn.setAttribute("aria-pressed", String(phone && visible));
    btn.classList.toggle("is-active", phone && visible);
  }
  if (!phone || !visible) {
    panel.style.top = "";
    panel.style.bottom = "";
  } else {
    pinChatComposer();
  }
  if (phone && visible) {
    chatUnread = 0;
    updateChatUnreadBadge();
    qs("#chat-input")?.focus();
  }
}

function pinChatComposer() {
  const panel = qs("#panel-chat");
  if (!panel?.classList.contains("is-open") || !chatIsPhoneLayout()) return;
  const viewport = window.visualViewport;
  const header = document.querySelector(".room-header");
  const bar = document.querySelector("#meeting-control-bar");
  const keyboard = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
  const top = Math.max(viewport?.offsetTop || 0, header?.getBoundingClientRect().bottom || 0);
  const barHeight = bar?.getBoundingClientRect().height || 76;
  panel.style.top = `${Math.round(top)}px`;
  panel.style.bottom = `${Math.round(barHeight + keyboard)}px`;
}

function wireChatDock() {
  setChatOpen(false);
  const phoneQuery = window.matchMedia("(max-width: 767px)");
  qs("#btn-chat")?.addEventListener("click", () => {
    const open = qs("#panel-chat")?.classList.contains("is-open");
    setChatOpen(!open);
  });
  qs("#btn-open-chat")?.addEventListener("click", () => {
    closeMeetingDrawers();
    setChatOpen(true);
    qs("#chat-input")?.focus();
  });
  qs("#btn-close-chat")?.addEventListener("click", () => setChatOpen(false));
  phoneQuery.addEventListener?.("change", () => setChatOpen(false));
  window.visualViewport?.addEventListener("resize", pinChatComposer);
  window.visualViewport?.addEventListener("scroll", pinChatComposer);
  window.addEventListener("resize", pinChatComposer);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && chatIsPhoneLayout()) setChatOpen(false);
  });
}

function wireChat() {
  const form = qs("#chat-form");
  wireChatDock();
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = qs("#chat-input");
    const body = input?.value?.trim() || "";
    if (!body) return;
    try {
      const msg = await api(`/api/assemblies/${assemblyId}/chat`, {
        method: "POST",
        body: JSON.stringify({ body })
      });
      appendChatMessage(msg);
      if (input) input.value = "";
    } catch (err) {
      showToast(err.message || "No se pudo enviar el mensaje.", "error");
    }
  });
}

let operatorControlsWired = false;

async function constituteAssembly() {
  const btn = qs("#btn-start");
  if (btn?.dataset.busy === "1") return;
  const restore = () => {
    if (!btn) return;
    btn.dataset.busy = "0";
    btn.disabled = false;
    btn.textContent = t("assembly.startAssembly");
  };
  const fail = (message) => {
    showError(message);
    showToast(message, "error");
  };
  if (btn) {
    btn.dataset.busy = "1";
    btn.disabled = true;
    btn.textContent = "Comprobando…";
  }
  try {
    const status = state.assembly?.status;
    if (status !== "CheckIn") {
      fail("La mesa todavía no está abierta. Abre la sala desde la antesala; este botón no constituye la asamblea ni exige quórum para entrar.");
      return;
    }
    let presentRaw = state.quorum?.currentCoefficient ?? state.quorum?.CurrentCoefficient;
    let requiredRaw = state.quorum?.requiredCoefficient ?? state.quorum?.RequiredCoefficient ?? state.assembly?.requiredQuorumPercent;
    if (presentRaw == null || requiredRaw == null) {
      const quorum = await api(`/api/assemblies/${assemblyId}/quorum`);
      state.quorum = quorum;
      presentRaw = quorum?.currentCoefficient ?? quorum?.CurrentCoefficient;
      requiredRaw = quorum?.requiredCoefficient ?? quorum?.RequiredCoefficient ?? requiredRaw;
    }
    const present = presentRaw == null || presentRaw === "" ? null : Number(presentRaw);
    const required = requiredRaw == null || requiredRaw === "" ? null : Number(requiredRaw);
    if (!Number.isFinite(present) || !Number.isFinite(required)) {
      fail("No se pudo consultar el quórum. La asamblea no se inició.");
      return;
    }
    const presentLabel = present.toLocaleString("es-PA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const requiredLabel = required.toLocaleString("es-PA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (required > 0 && present < required) {
      fail(`No se puede constituir la asamblea. El quórum presente es ${presentLabel} % y el mínimo es ${requiredLabel} %. Abrir la sala no sustituye este requisito.`);
      return;
    }
    if (btn) btn.textContent = t("assembly.startAssembly");
    const ok = await confirmDialog({
      title: t("assembly.startAssembly"),
      body: `El quórum presente es ${presentLabel} % y el mínimo es ${requiredLabel} %. ¿Constituir formalmente la asamblea?`,
      confirmLabel: t("confirm")
    });
    if (!ok) {
      showToast("Inicio cancelado. La asamblea no cambió de estado.", "info");
      return;
    }
    if (btn) btn.textContent = "Iniciando…";
    state.assembly = await api(`/api/assemblies/${assemblyId}/start`, { method: "POST" });
    state.startedAtUtc = new Date().toISOString();
    showError("");
    showToast("Asamblea constituida.", "success");
    await rehydrate();
  } catch (error) {
    fail(error.message || "No se pudo iniciar la asamblea.");
  } finally {
    restore();
  }
}


function wireOperatorControls() {
  if (operatorControlsWired) return;
  operatorControlsWired = true;
  qs("#btn-summon-absent")?.addEventListener("click", async () => {
    const btn = qs("#btn-summon-absent");
    const absent = [...state.participants.values()].filter(
      (p) => !/Present|CheckedIn/i.test(String(p.attendanceStatus || ""))
    ).length;
    await runWithButton(btn, "Avisando…", async () => {
      try {
        const batch = await confirmAndSummonAll(assemblyId, absent);
        if (!batch) return;
        showToast(
          `Avisados: ${batch.notified || 0}. Ya conectados: ${batch.skippedConnected || 0}. En espera: ${batch.skippedCooldown || 0}.`,
          "success"
        );
      } catch (err) {
        showToast(err.message || "No fue posible avisar a los ausentes.", "error");
      }
    });
  });

  qs("#btn-admit-waiting")?.addEventListener("click", async () => {
    const btn = qs("#btn-admit-waiting");
    await runWithButton(btn, "Admitiendo…", async () => {
      try {
        const list = await api(`/api/assemblies/${assemblyId}/attendance/lobby/admit-authorized`, {
          method: "POST"
        });
        showToast(`Admitidos: ${Array.isArray(list) ? list.length : 0}`, "success");
        await rehydrate();
      } catch (err) {
        showToast(err.message || "No se pudo admitir.", "error");
      }
    });
  });

  qs("#btn-request-mute-all")?.addEventListener("click", async () => {
    const btn = qs("#btn-request-mute-all");
    await runWithButton(btn, "Solicitando…", async () => {
      try {
        await api(`/api/assemblies/${assemblyId}/meeting/request-device`, {
          method: "POST",
          body: JSON.stringify({ device: "microphone" })
        });
        showToast("Se solicitó a los presentes que activen su micrófono.", "info");
      } catch (err) {
        showToast(err.message || "No se pudo enviar la solicitud.", "error");
      }
    });
  });

  qs("#btn-start")?.addEventListener("click", () => {
    constituteAssembly().catch((error) => showError(error.message || "No se pudo iniciar la asamblea."));
  });

  qs("#btn-pause")?.addEventListener("click", async () => {
    try {
      state.assembly = await api(`/api/assemblies/${assemblyId}/pause`, { method: "POST" });
      refreshPanels();
    } catch (error) {
      showError(error.message);
    }
  });

  qs("#btn-resume")?.addEventListener("click", async () => {
    try {
      state.assembly = await resumeAssembly(assemblyId);
      await rehydrate();
    } catch (error) {
      // Fallback to start if resume endpoint missing
      if (error.status === 404) {
        showToast(t("apiUnavailable", { status: 404 }), "warn");
        return;
      }
      showError(error.message);
    }
  });

  qs("#btn-end")?.addEventListener("click", async () => {
    const status = state.assembly?.status;
    const sessionStatus = String(state.session?.status || state.session?.Status || "");
    if (sessionStatus === "Open") {
      const live = await api(`/api/assemblies/${assemblyId}/voting/open`);
      const liveStatus = String(live?.status || live?.Status || "");
      if (live && liveStatus === "Open") {
        showError(t("assembly.cannotEndWhileVoting"));
        return;
      }
      state.session = null;
      state.tally = null;
    }
    const agendaItems = state.agenda?.items?.length ?? 0;
    const done =
      state.agenda?.items?.filter((i) => i.isCompleted || i.completedAtUtc || i.isDone || i.status === "Done").length ?? 0;
    const quorumText = state.quorum
      ? `${Number(state.quorum.currentCoefficient).toFixed(2)}%`
      : "—";
    const speaker = state.queue?.queue?.find((s) => s.id === state.queue.currentSpeakerRequestId);
    const ok = await confirmDialog({
      title: t("assembly.endAssembly"),
      body: `Al finalizar:
• se cerrará la operación en vivo;
• no se podrán emitir nuevos votos;
• el quórum quedará sellado;
• la asamblea pasará a modo histórico.

${t("assembly.confirmEnd")}

${t("assembly.endPrecheck", {
        agenda: `${done} / ${agendaItems || "—"}`,
        voting: state.session?.status === "Open" ? "1" : "0",
        motion: state.motion ? "1" : "0",
        speaker: speaker?.displayName || t("assembly.none"),
        participants: String(state.participants?.length ?? 0),
        status: statusLabel(status),
        quorum: quorumText
      })}`,
      confirmLabel: t("assembly.endAssembly"),
      danger: true,
      typeConfirm: "FINALIZAR"
    });
    if (!ok) return;
    const endBtn = qs("#btn-end");
    try {
      const { runWithButton } = await import("./loading.js");
      await runWithButton(endBtn, "Finalizando…", async () => {
        state.assembly = await api(`/api/assemblies/${assemblyId}/complete`, { method: "POST" });
        await rehydrate();
        showToast({
          title: "Asamblea finalizada",
          message: "La asamblea quedó en modo consulta histórico.",
          variant: "success"
        });
      });
    } catch (error) {
      showError(error.message);
      showToast({ title: "No se pudo finalizar", message: error.message, variant: "error", correlationId: error.correlationId });
    }
  });

  qs("#btn-rec-start")?.addEventListener("click", async () => {
    const btn = qs("#btn-rec-start");
    try {
      if (btn) btn.disabled = true;
      // Optimistic: show banner before provider finishes starting.
      state.recording = {
        id: "pending",
        assemblyId,
        status: "Starting",
        startedAtUtc: new Date().toISOString()
      };
      syncRecordingBanner();
      showToast("Iniciando grabación…", "info");
      const started = normalizeRecording(
        await api(`/api/assemblies/${assemblyId}/recording/start`, { method: "POST" })
      );
      state.recording = started;
      syncRecordingBanner();
      const status = started?.status || "";
      if (status === "Recording" || status === "Starting") {
        showToast({
          title: "Grabación iniciada",
          message: "La sesión se está grabando. Use Detener grabación para finalizar.",
          variant: "success"
        });
      } else if (status === "Ready") {
        showToast({
          title: "Grabación guardada",
          message: "Disponible en Expediente.",
          variant: "success"
        });
      } else if (status === "Failed") {
        showToast({
          title: "No fue posible iniciar la grabación",
          message: started?.failureReason || "Inténtalo nuevamente.",
          variant: "error"
        });
      } else if (status === "Processing") {
        showToast("Procesando grabación…", "info");
      } else {
        showToast(`Grabación: ${status || "actualizada"}`, "info");
      }
    } catch (error) {
      await hydrateRecording({ force: true });
      showError(error.message);
      showToast({ title: "Grabación no iniciada", message: error.message, variant: "error" });
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  qs("#btn-rec-stop")?.addEventListener("click", async () => {
    const stopBtn = qs("#btn-rec-stop");
    if (stopBtn?.disabled) return;
    // If optimistic pending, refresh once to obtain the real recording id.
    if (!state.recording?.id || state.recording.id === "pending") {
      await hydrateRecording();
    }
    if (!state.recording?.id || state.recording.id === "pending") {
      showToast("La grabación aún se está iniciando. Espere un momento.", "info");
      return;
    }
    if (!isRecordingActive(state.recording)) {
      showToast("No hay una grabación activa para detener.", "info");
      syncRecordingBanner();
      return;
    }
    const ok = await confirmDialog({
      title: "Detener grabación",
      body: "¿Detener la grabación de esta sesión?",
      confirmLabel: "Detener",
      danger: true
    });
    if (!ok) return;
    try {
      if (stopBtn) stopBtn.disabled = true;
      state.recording = normalizeRecording({
        ...state.recording,
        status: "Processing"
      });
      syncRecordingBanner();
      state.recording = normalizeRecording(
        await api(`/api/assemblies/${assemblyId}/recording/${state.recording.id}/stop`, {
          method: "POST"
        })
      );
      syncRecordingBanner();
      const finalStatus = state.recording?.status || "";
      if (finalStatus === "Ready") {
        showToast({
          title: "Grabación detenida",
          message: "Disponible en Expediente.",
          variant: "success"
        });
      } else if (finalStatus === "Processing") {
        showToast("Grabación detenida — procesando archivo…", "info");
      } else {
        showToast("Grabación detenida / procesando", "info");
      }
    } catch (error) {
      await hydrateRecording();
      showError(error.message);
    } finally {
      if (stopBtn) stopBtn.disabled = false;
      syncRecordingBanner();
    }
  });
}

function localizeChrome() {
  qs("#heading-agenda").textContent = t("assembly.agenda");
  qs("#heading-motion").textContent = t("assembly.motion");
  qs("#heading-vote").textContent = t("assembly.voting");
  qs("#heading-speakers").textContent = t("assembly.speakers");
  qs("#btn-start").textContent = t("assembly.startAssembly");
  qs("#btn-resume").textContent = t("assembly.resume");
  qs("#btn-pause").textContent = t("assembly.pause");
  qs("#btn-end").textContent = t("assembly.endAssembly");
  qs("#btn-logout").textContent = t("logout");
  qs("#link-dashboard").textContent = t("dashboard.title");
  qs("#link-dashboard").href = `/dashboard.html?assemblyId=${assemblyId}`;
  qs("#more-link-dashboard")?.setAttribute("href", `/dashboard.html?assemblyId=${assemblyId}`);
}

async function init() {
  await initI18n();
  localizeChrome();

  if (redirectToHttpsForMedia()) {
    showError(t("lobby.redirectingHttps"));
    return;
  }

  if (!assemblyId) {
    assemblyId = await ensureAssemblyIdOrRedirect();
    if (!assemblyId) {
      showError(t("dashboard.missingId"));
      return;
    }
    return;
  }

  try {
    state.user = await me();
  } catch {
    location.href = "/";
    return;
  }

  els.userChip.textContent = state.user.displayName;
  state.viewerRole = resolveViewerRole(state.user);
  applyRoleChrome();
  if (isOperator(state.user, { viewerRole: state.viewerRole })) {
    wireOperatorControls();
  }

  await rehydrate();

  await ensureSignalR();
  state.hub = createAssemblyConnection({
    onConnectionState: (status) => {
      setConnectionState(status);
      if (status === "reconnecting") {
        showToast(t("connection.reconnectingAssembly") || "Reconectando con la asamblea…", "info");
      } else if (status === "disconnected" && !state.intentionalDisconnect) {
        showToast(
          t("connection.reconnectFailed") ||
            "No fue posible recuperar la conexión. Intentando nuevamente…",
          "warn"
        );
      }
    },
    onReconnected: async () => {
      showToast(t("connection.restoredShort") || "Conexión restablecida.", "success");
      await rehydrateFromRealtime("reconnect");
      // Never tear down LiveKit for governance reconnect.
      if (!isLiveKitConnected()) {
        try {
          await bootstrapMeeting();
        } catch {
          /* media optional */
        }
      } else {
        updateMediaConnectionBanner();
        syncMeetingControlBar();
      }
      ensureMobileVoting()?.refreshFromServer?.();
    },
    onReconnectError: () =>
      showToast(
        t("connection.reconnectFailed") ||
          "No fue posible recuperar la conexión. Intentando nuevamente…",
        "warn"
      ),
    quorumUpdated: (q) => {
      if (!isQuorumNewer(q, state.quorum)) return;
      state.quorum = q;
      renderQuorum(els.quorum, q, { compact: true });
      syncMobileOverview();
      renderQuorumDetails();
    },
    participantUpdated: (p) => {
      if (!p) return;
      const key = p.userId || p.UserId;
      if (key) state.participants.set(key, { ...state.participants.get(key), ...p, userId: key });
      renderParticipants();
      const uid = String(state.user?.userId || state.user?.id || "").toLowerCase();
      if (uid && String(key || "").toLowerCase() === uid) {
        syncContextualGuide();
        ensureMobileVoting()?.refreshFromServer?.();
        refreshPanels();
      }
    },
    agendaUpdated: (a) => {
      state.agenda = a;
      refreshPanels();
    },
    speakerQueueUpdated: (q) => {
      state.queue = q;
      // Realtime updates must not leave transient request phases stuck.
      if (!handActionBusy) handPhase = "idle";
      refreshPanels();
      syncPublishForFloor().catch(() => {});
    },
    motionUpdated: async (m) => {
      const status = motionStatusOf(m);
      if (isFinishedMotion(status)) {
        ensureMobileVoting()?.onClosed();
        finishMotion(m?.id || m?.Id, status);
        announceFinishedMotion(m?.id || m?.Id, status);
      } else if (m) {
        rememberMotion(m);
        state.motion = m;
      }
      try {
        const motions = await fetchAssemblyMotions({ force: true });
        if (Array.isArray(motions)) state.motions = motions;
        if (isFinishedMotion(status)) {
          const next = (state.motions || []).find((item) => {
            const st = motionStatusOf(item);
            return st === "Presented" || st === "Voting";
          });
          state.motion = next || null;
        }
      } catch {
        /* keep */
      }
      refreshPanels();
      liveWorkspace.handleRealtime("motionUpdated");
    },
    votingOpened: (s) => {
      const updating = qs("#vote-updating");
      if (updating) {
        updating.hidden = false;
        updating.textContent = t("voting.updating");
      }
      state.session = s;
      state.tally = {
        votesCast: 0,
        eligibleVoters: s.eligibleVoters,
        eligibleCoefficient: s.eligibleCoefficient,
        trendHidden: (s.resultVisibilityPolicy || "HiddenUntilClose") !== "LiveResults",
        resultVisibilityPolicy: s.resultVisibilityPolicy
      };
      state.myVote = null;
      state.myVoteStatus = null;
      refreshPanels();
      ensureMobileVoting();
      const finish = () => {
        if (updating) updating.hidden = true;
        mobileVoting?.onOpened();
      };
      if (hasPermission(state.user, "vote:cast") && s?.id) {
        getMyVoteStatus(assemblyId, s.id)
          .then((st) => {
            state.myVoteStatus = st;
            if (st?.evidenceId || st?.EvidenceId) {
              state.myVote = {
                evidenceId: st.evidenceId || st.EvidenceId,
                castAtUtc: st.castAtUtc || st.CastAtUtc
              };
            }
            refreshPanels();
          })
          .catch(() => {})
          .finally(finish);
      } else {
        finish();
      }
    },
    voteTallyUpdated: async (tally) => {
      const sid = tally?.votingSessionId || tally?.VotingSessionId;
      const currentSid = state.session?.id;
      if (sid && currentSid && String(sid) !== String(currentSid)) {
        return;
      }
      const incoming = Number(tally?.votesCast ?? tally?.VotesCast ?? 0);
      const current = Number(state.tally?.votesCast ?? state.tally?.VotesCast ?? 0);
      // Ignore stale out-of-order pulses for the same open session.
      if (sid && currentSid && String(sid) === String(currentSid) && incoming < current) {
        return;
      }
      state.tally = { ...(state.tally || {}), ...(tally || {}) };
      const policy =
        state.session?.resultVisibilityPolicy ||
        tally?.resultVisibilityPolicy ||
        "HiddenUntilClose";
      if (
        policy === "PresidentOnlyLive" &&
        (hasPermission(state.user, "vote:open") || hasPermission(state.user, "vote:close")) &&
        state.session?.id
      ) {
        try {
          const { getResults } = await import("./voting.js");
          state.tally = await getResults(assemblyId, state.session.id);
        } catch {
          /* keep participation pulse */
        }
      }
      refreshPanels();
    },
    votingClosed: (result) => {
      state.session = null;
      state.tally = null;
      const motionId = result?.motionId || result?.MotionId;
      const motionStatus =
        result?.motionStatus || result?.MotionStatus || result?.tally?.decisionStatus || result?.tally?.DecisionStatus;
      state.closedResult = result?.tally || result?.Tally || null;
      ensureMobileVoting()?.onClosed();
      finishMotion(motionId, motionStatus);
      announceFinishedMotion(motionId, motionStatus);
      refreshPanels();
      liveWorkspace.handleRealtime("votingClosed");
    },
    votingCancelled: (session) => {
      state.session = session;
      state.myVote = null;
      state.myVoteStatus = null;
      state.tally = null;
      showToast(
        session?.cancellationReason
          ? `Votación anulada: ${session.cancellationReason}`
          : "Votación anulada. Espere la nueva versión.",
        "info"
      );
      refreshPanels();
      liveWorkspace.handleRealtime("votingCancelled");
      ensureMobileVoting()?.onCancelled();
    },
    votingVersionCreated: (motion) => {
      showToast(
        `Nueva versión disponible: ${motion?.code || ""} v${motion?.versionNumber || ""}`,
        "success"
      );
      liveWorkspace.handleRealtime("votingVersionCreated");
      refreshPanels();
    },
    assemblyStatusChanged: async (summary) => {
      applyAssemblySummary(summary);
      refreshPanels();
      await rehydrateFromRealtime("assemblyStatusChanged");
      const live =
        state.assembly?.status === "InProgress" || state.assembly?.status === "Paused";
      // Connect media if we were waiting in prep — never tear down an existing LiveKit session.
      if (live && !isLiveKitConnected()) {
        try {
          await bootstrapMeeting();
        } catch {
          /* media optional */
        }
      } else {
        updateMediaConnectionBanner();
        syncMeetingControlBar();
      }
    },
    recordingUpdated: (rec) => {
      state.recording = normalizeRecording(rec);
      syncRecordingBanner();
    },
    screenShareUpdated: (payload) => {
      applyScreenShareState(payload, { toast: true });
    },
    joinSummonRequested: attachJoinSummonListener({
      getUserId: () => state.user?.userId || state.user?.id,
      onJoin: () => {
        // Already in room — just acknowledge.
        showToast("Ya está en la sala de la asamblea.", "success");
      },
      onDismiss: () => {}
    }),
    joinSummonStatusChanged: (status) => {
      const st = status?.status || status?.Status;
      const detail = status?.detail || status?.Detail || "";
      const uid = String(status?.targetUserId || status?.TargetUserId || "");
      if (uid && st) {
        state.summonByUser.set(uid, { status: st, detail, at: Date.now() });
        renderParticipants();
      }
      if (st === "Dismissed") showToast(detail || "Participante: Ahora no.", "warn");
      else if (st === "Accepted") showToast(detail || "Participante aceptó unirse.", "success");
      else if (st === "Notified" || st === "EmailSent" || st === "Delivered")
        showToast(detail || "Aviso entregado.", "success");
      else if (st === "OfflineNoChannel") showToast(detail || "Sin canal externo.", "warn");
      else if (st === "EmailFailed") showToast(detail || "Correo de aviso falló.", "error");
    },
    deviceActivationRequested: async (payload) => {
      const uid = String(state.user?.userId || state.user?.id || "").toLowerCase();
      const target = String(payload?.targetUserId || payload?.TargetUserId || "").toLowerCase();
      if (!uid || uid !== target) return;
      const device = String(payload?.device || payload?.Device || "microphone").toLowerCase();
      const message =
        payload?.message ||
        payload?.Message ||
        (device === "camera"
          ? "El presidente solicita que actives tu cámara."
          : "El presidente solicita que actives tu micrófono.");
      const ok = await confirmDialog({
        title: "Solicitud de la mesa",
        body: message,
        confirmLabel: device === "camera" ? "Activar cámara" : "Activar micrófono",
        cancelLabel: "Ahora no"
      });
      if (!ok) return;
      if (device !== "camera" && !canUseMicrophone()) {
        showToast(
          t("assembly.floorMicLocked") || "Pida la palabra para activar el micrófono.",
          "info"
        );
        return;
      }
      try {
        if (device === "camera") await setLocalCameraEnabled(true);
        else await setLocalMicrophoneEnabled(true);
        showToast("Dispositivo activado.", "success");
      } catch (err) {
        showToast(err.message || "No se pudo activar el dispositivo.", "error");
      }
    },
    chatMessageAppended: (msg) => {
      appendChatMessage(msg);
    },
    chatMessageRemoved: (payload) => {
      const id = payload?.messageId || payload?.MessageId;
      qs(`#chat-messages [data-chat-id="${id}"]`)?.remove();
    }
  });

  const prepStatus = ["Draft", "Scheduled"].includes(String(state.assembly?.status || ""));
  sessionStorage.removeItem(`asambleas-explicit-leave:${assemblyId}`);
  if (!prepStatus) {
    try {
      await api(`/api/assemblies/${assemblyId}/attendance/presence`, { method: "POST" });
    } catch (error) {
      showError(error.message || "No se pudo registrar el ingreso.");
    }
  }
  await state.hub.start(assemblyId, { markPresence: false, restoreOnReconnect: !prepStatus });
  window.addEventListener("pagehide", () => {
    if (state.intentionalDisconnect) return;
    try {
      state.hub?.connection?.invoke("LeaveAssembly", assemblyId);
    } catch {
      /* the server grace window covers a dropped tab */
    }
  });
  try {
    const { setLiveSessionGuard, clearLiveSessionGuard } = await import("./ph-context.js");
    setLiveSessionGuard({
      assemblyId,
      status: state.assembly?.status,
      leave: async () => {
        await disposeRoomConnections();
        clearLiveSessionGuard();
      }
    });
  } catch {
    /* ignore */
  }
  // Hub joined — refresh once; recordings use short TTL cache (no duplicate network).
  await rehydrate();
  window.__asambleasRetryMedia = () => bootstrapMeeting();
  wireMeetingDrawers();
  await bootstrapMeeting();
  wireChat();
  await loadChatHistory();

  durationTimer = window.setInterval(tickDuration, 1000);
  tickDuration();
  wireMeetingDrawers();
  syncMeetingControlBar();
  wireRoomViewportChrome();

  qs("#btn-logout")?.addEventListener("click", async () => {
    await disposeRoomConnections();
    await logout();
    location.href = "/";
  });

  if (isOperator(state.user, { viewerRole: state.viewerRole })) {
    wireOperatorControls();
  }
}

async function disposeRoomConnections() {
  state.intentionalDisconnect = true;
  setConnectionLostVisible(false);
  try {
    await state.hub?.stop(assemblyId);
  } catch {
    /* ignore */
  }
  state.hub = null;
  try {
    await disconnectLiveKit();
  } catch {
    /* ignore */
  }
  if (durationTimer) {
    window.clearInterval(durationTimer);
    durationTimer = null;
  }
  if (recordingPollTimer) {
    window.clearInterval(recordingPollTimer);
    recordingPollTimer = null;
  }
}

/** Explicit leave for hybrid soft-nav outbound from room. */
export async function disposeForHybridLeave() {
  try {
    const { clearLiveSessionGuard } = await import("./ph-context.js");
    clearLiveSessionGuard();
  } catch {
    /* ignore */
  }
  await disposeRoomConnections();
}

export async function mount() {
  await init();
}

export async function unmount() {
  await disposeForHybridLeave();
}

export async function canLeave() {
  return true;
}

export async function dispose() {
  await disposeForHybridLeave();
}

if (!window.__ASAM_SOFT_MOUNTING__) {
  init().catch((error) => {
    console.error(error);
    showError(error.message || t("networkError"));
  });
}
