<template>
  <div
    v-show="!createTeleportTarget || allSessions.length > 0"
    class="studio-ai-sessions__toolbar"
    :class="{
      'studio-ai-sessions__toolbar--compact': compact
    }"
  >
    <div class="studio-ai-sessions__tabs">
      <v-chip
        v-for="sessionItem in visibleSessions"
        :key="sessionItem.sessionId"
        class="studio-ai-sessions__tab"
        :class="{
          'studio-ai-sessions__tab--active': sessionItem.sessionId === selectedSessionId,
          'studio-ai-sessions__tab--thinking': !sessionItem.archiving && (sessionItem.agentThinking || sessionItem.planChecking),
          'studio-ai-sessions__tab--checking': !sessionItem.archiving && sessionItem.planChecking,
          'studio-ai-sessions__tab--needs-you': needsYou(sessionItem),
          'studio-ai-sessions__tab--archiving': sessionItem.archiving
        }"
        :size="compact ? 'small' : 'large'"
        :aria-label="sessionTabAriaLabel(sessionItem)"
        :aria-describedby="sessionWaitsFor(sessionItem) ? `${infoId}-waits-${sessionItem.sessionId}` : undefined"
        :disabled="sessionItem.archiving"
        :data-vibe64-session-id="sessionItem.sessionId"
        variant="flat"
        @click="selectSession(sessionItem.sessionId, $event)"
        @focusin="tabFocused(sessionItem.sessionId, $event)"
      >
        <span class="studio-ai-sessions__tab-main">
          <!-- A session that needs the person shows an icon where the dot is, in the warning colour: its shape says it as
               well as its colour (Material 3: status is never colour alone). -->
          <v-icon
            v-if="needsYou(sessionItem)"
            class="studio-ai-sessions__needs-you"
            icon="$errorFilled"
            color="warning"
            :size="compact ? 12 : 14"
            aria-hidden="true"
          />
          <!-- A blocked or failed session shows an icon in the error colour where its dot is, as the needs-you one does:
               its shape says it, not only its colour, and its accessible name carries the status. -->
          <v-icon
            v-else-if="stoppedStatus(sessionItem)"
            class="studio-ai-sessions__status-icon"
            icon="$error"
            color="error"
            :size="compact ? 12 : 14"
            aria-hidden="true"
          />
          <span
            v-else
            class="studio-ai-sessions__status-dot"
            :class="`studio-ai-sessions__status-dot--${sessionItem.status}`"
          />
          <!-- What the session waits for, its accessible description: read after its short name, never as part of it. -->
          <span v-if="sessionWaitsFor(sessionItem)" :id="`${infoId}-waits-${sessionItem.sessionId}`" class="d-sr-only">{{
            sessionWaitsFor(sessionItem) }}</span>
          <span class="studio-ai-sessions__tab-label">{{ sessionItem.archiving ? `${sessionTabLabel(sessionItem)} · Archiving…`
            : sessionItem.archiveError ? `${sessionTabLabel(sessionItem)} · Archive stopped` : sessionTabLabel(sessionItem) }}</span>
          <!-- The work-state icon is the tab's info button on every device: a click, tap, Enter or Space opens
               the session info without selecting the tab, whose own Enter and Space would select it instead. -->
          <v-btn
            class="studio-ai-sessions__repository-state"
            :class="[
              `studio-ai-sessions__repository-state--${repositoryWorkState(sessionItem)}`,
              { 'studio-ai-sessions__repository-state--provisional': repositoryWorkStateProvisional(sessionItem) }
            ]"
            :aria-label="`Session info: ${sessionTabLabel(sessionItem)}. ${repositoryWorkStateDescription(sessionItem)}`"
            :aria-expanded="infoSessionId === sessionItem.sessionId"
            :aria-describedby="`${infoId}-${sessionItem.sessionId}`"
            icon
            size="x-small"
            :title="repositoryWorkStateDescription(sessionItem)"
            variant="text"
            @click.stop="toggleSessionInfo(sessionItem.sessionId)"
            @keydown.enter.space.stop
          >
            <v-icon :icon="repositoryWorkStateIcon(sessionItem)" size="14" />
          </v-btn>
        </span>
        <span
          v-if="sessionItem.sessionId === selectedSessionId"
          class="studio-ai-sessions__tab-close-slot"
        >
          <!-- A pinned session's Archive stays focusable and says why it is unavailable: a disabled button never shows
               its title, by pointer or keyboard. -->
          <v-btn
            v-if="sessionPinned(sessionItem)"
            class="studio-ai-sessions__tab-archive studio-ai-sessions__tab-archive--unavailable"
            density="comfortable"
            :disabled="selectionArchived || archive.command.isRunning"
            aria-disabled="true"
            icon="$inventory2"
            size="small"
            :title="ARCHIVE_PINNED_REASON"
            variant="text"
            :aria-label="`Archive session. ${ARCHIVE_PINNED_REASON}`"
            @click.stop="archiveReasonShown = true"
            @keydown.enter.space.stop
          />
          <v-btn
            v-else
            class="studio-ai-sessions__tab-archive"
            density="comfortable"
            :disabled="selectionArchived || archive.command.isRunning"
            icon="$inventory2"
            size="small"
            title="Archive session"
            variant="text"
            aria-label="Archive session"
            @click.stop="archive.request"
            @keydown.enter.space.stop
          />
        </span>
        <v-tooltip
          :id="`${infoId}-${sessionItem.sessionId}`"
          activator="parent"
          :model-value="infoSessionId === sessionItem.sessionId"
          :disabled="!active"
          :open-delay="1000"
          :close-delay="150"
          :open-on-click="false"
          open-on-focus
          interactive
          color="surface-variant"
          location="bottom"
          :max-width="320"
          @update:model-value="(!$event || sessionTooltip.opensBySelf(sessionItem.sessionId)) && setSessionInfo(sessionItem.sessionId, $event)"
        >
          <div class="studio-ai-sessions__info">
            <strong>{{ sessionTabLabel(sessionItem) }}</strong>
            <dl class="studio-ai-sessions__info-facts">
              <template v-for="fact in sessionInfoFacts(sessionItem)" :key="fact.key">
                <dt>{{ fact.label }}</dt>
                <dd v-if="fact.saveTarget"><Vibe64SessionSaveTarget :target="fact.saveTarget" /></dd>
                <dd v-else>{{ fact.value }}</dd>
              </template>
            </dl>
            <v-btn
              v-if="repositoryWorkStateProblem(sessionItem) && sessionItem.sessionId === selectedSessionId && showRepositoryProblem"
              variant="text" prepend-icon="$error"
              @click.stop="showProblemNotice(sessionItem)"
            >
              Show {{ repositoryWorkStateProblem(sessionItem).operation === "update" ? "Update" : "Save" }} notice
            </v-btn>
            <v-btn
              v-if="mainBehind(sessionItem) && sessionItem.sessionId === selectedSessionId && bringInBranch"
              variant="text" prepend-icon="$merge"
              @click.stop="bringInMain(sessionItem)"
            >
              Bring in {{ mainBehind(sessionItem).branch }}
            </v-btn>
            <v-btn
              v-if="toolbar.sessionsApiPath" variant="text" prepend-icon="$edit"
              :disabled="sessionItem.archiving || selectionArchived" @click.stop="renameSession(sessionItem)"
            >
              Rename session
            </v-btn>
          </div>
        </v-tooltip>
      </v-chip>

      <Teleport
        v-if="createVisible && (sessionLimit < 1 || allSessions.length < sessionLimit)"
        :disabled="!createTeleportTarget"
        :to="createTeleportTarget || 'body'"
        defer
      >
        <Vibe64CreateSessionButton
          aria-label="New session"
          :button-class="createSessionButtonClass"
          icon-only
          :toolbar="toolbar"
        />
      </Teleport>

      <slot name="after-sessions" />
    </div>
    <div
      v-for="closing in closingSessions"
      :key="closing.sessionId"
      class="studio-ai-sessions__archive-progress"
    >
      <v-progress-circular indeterminate size="16" width="2" aria-hidden="true" />
      <div>
        <div role="status">Closing {{ closing.title }} — {{ closing.stage }}</div>
        <div class="studio-ai-sessions__archive-detail">
          {{ closing.elapsed }}You can keep working in another session.
          <span v-if="closing.slow">Completion has not been confirmed; the last reported stage is shown above.</span>
        </div>
      </div>
    </div>
    <v-snackbar
      v-if="archiveReasonShown"
      v-model="archiveReasonShown"
      location="bottom center"
      role="status"
      :timeout="6000"
    >
      {{ ARCHIVE_PINNED_REASON }}
    </v-snackbar>
    <Vibe64RenameSessionDialog
      v-if="renamingSession" :session="renamingSession" :sessions-api-path="renamingSessionsApiPath"
      @close="renamingSession = null" @renamed="toolbar.refreshSessionData({ includeList: true, reason: 'session-renamed' })"
    />
  </div>
</template>

<script setup>
import { computed, inject, onMounted, ref, useId, watch } from "vue";
import { VIBE64_AGENT_PROVIDERS } from "@local/vibe64-runtime/shared";
import { sessionWaitsForPerson } from "@local/vibe64-terminals/shared/assistantWorkPlan";
import Vibe64RenameSessionDialog from "./Vibe64RenameSessionDialog.vue";
import Vibe64SessionSaveTarget from "./Vibe64SessionSaveTarget.vue";
import Vibe64CreateSessionButton from "@/components/studio/vibe64-session/Vibe64CreateSessionButton.vue";
import { BACKGROUND_WORK_SHORT } from "@/lib/vibe64BackgroundWorkLabel.js";
import { vibe64SessionInfoFacts } from "@/lib/vibe64SessionInfo.js";
import { vibe64SessionSaveTarget } from "@/lib/vibe64SessionSaveTarget.js";
import { vibe64SessionDisplayTitle, vibe64SessionStatusLabel } from "@/lib/vibe64SessionViewModel.js";
import { VIBE64_SESSION_TOOLTIP_KEY } from "@/lib/vibe64SessionTooltip.js";
import { placedVibe64SessionFocus } from "@/lib/vibe64SessionFocus.js";
import {
  repositoryWorkState,
  repositoryWorkStateDescription,
  repositoryWorkStateIcon,
  repositoryWorkStateLabel,
  repositoryWorkStateProblem,
  repositoryWorkStateProvisional
} from "@/lib/vibe64SessionRepositoryWorkState.js";
import {
  visibleVibe64ToolbarSessions
} from "@/lib/vibe64SessionToolbarVisibility.js";

const props = defineProps({
  active: {
    default: true,
    type: Boolean
  },
  // The selected session's archive confirmation and request (useVibe64SessionDialogs).
  archive: {
    required: true,
    type: /** @type {import("vue").PropType<import("vue").ShallowUnwrapRef<import("@/types.js").Vibe64SessionDialogs>>} */ (Object)
  },
  selectedSessionId: {
    default: "",
    type: String
  },
  selectionArchived: {
    default: false,
    type: Boolean
  },
  toolbar: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64SessionPanel.js").Vibe64SessionToolbarContract>} */ (Object)
  },
  compact: {
    default: false,
    type: Boolean
  },
  createAttention: {
    default: false,
    type: Boolean
  },
  createTeleportTarget: {
    default: "",
    type: String
  },
  createVisible: {
    default: true,
    type: Boolean
  },
  maxVisibleSessions: {
    default: 3,
    type: Number
  },
  // Brings back the selected session's dismissed Save or Update notice.
  // readable-check: allow collaborator-prop - optional operation: the session panel's empty-state toolbar has no session whose notice it could bring back
  showRepositoryProblem: {
    default: null,
    type: /** @type {import("vue").PropType<(() => void) | null>} */ (Function)
  },
  // Brings a branch into the selected session, through its Update.
  // readable-check: allow collaborator-prop - optional operation: the session panel's empty-state toolbar has no session to bring a branch into
  bringInBranch: {
    default: null,
    type: /** @type {import("vue").PropType<((branch: string) => unknown) | null>} */ (Function)
  }
});

const emit = defineEmits(["select-session"]);
const infoSessionId = ref("");
const renamingSession = ref(null);
const renamingSessionsApiPath = ref("");
/** @type {ReturnType<typeof import("@/lib/vibe64SessionTooltip.js").createVibe64SessionTooltipState>} */
const sessionTooltip = inject(VIBE64_SESSION_TOOLTIP_KEY);
const infoId = useId();

const ARCHIVE_PINNED_REASON = "Unpin this session before archiving it.";
// A press on a pinned session's Archive says why it is unavailable, where touch and keyboard people see it.
const archiveReasonShown = ref(false);

function sessionPinned(sessionItem = {}) {
  return Boolean(sessionItem.sessionId) && sessionItem.pinnedSessionId === sessionItem.sessionId;
}

function renameSession(session) {
  const sessionsApiPath = props.toolbar.sessionsApiPath;
  if (!sessionsApiPath) return;
  renamingSessionsApiPath.value = sessionsApiPath;
  infoSessionId.value = "";
  sessionTooltip.suppressedSessionId.value = session.sessionId;
  renamingSession.value = { ...session };
}

function showProblemNotice(session) {
  infoSessionId.value = "";
  sessionTooltip.suppressedSessionId.value = session.sessionId;
  props.showRepositoryProblem();
}

// A session saving to another branch: how many commits of the project's branch it lacks.
function mainBehind(sessionItem) {
  return sessionItem.repositoryWorkState?.mainBehind || null;
}

function mainBehindWords(behind) {
  return behind ? `${behind.behind} ${behind.behind === 1 ? "commit" : "commits"} behind ${behind.branch}` : "";
}

function bringInMain(session) {
  infoSessionId.value = "";
  sessionTooltip.suppressedSessionId.value = session.sessionId;
  props.bringInBranch(mainBehind(session).branch);
}

function setSessionInfo(sessionId, visible) {
  if (visible && !props.active) return;
  if (visible || infoSessionId.value === sessionId) {
    infoSessionId.value = visible ? sessionId : "";
  }
}

// Details closed with their button stay closed while the pointer stays on that
// tab: the tooltip's hover delay, which began when the pointer (or a tap's
// emulated mouse) reached the tab, would otherwise reopen them a second later.
function toggleSessionInfo(sessionId) {
  const visible = infoSessionId.value !== sessionId;
  if (!visible) sessionTooltip.suppressedSessionId.value = sessionId;
  setSessionInfo(sessionId, visible);
}

// The person's own keyboard focus on a tab opens its details after the tooltip's delay. The focus Vibe64 places on a
// new session's tab keeps them closed, like details closed with their button: they would open a second after the
// session is created, over the chat's controls, and stay while the tab keeps its focus, though nobody asked for them
// (10 Dec 2026: created from the keyboard, the new tab's details covered Reload chat). They stay closed for that focus
// even when the pointer leaves the panel before the tooltip's delay ends (createVibe64SessionTooltipState).
function tabFocused(sessionId, event) {
  if (placedVibe64SessionFocus(event.target)) {
    sessionTooltip.placeFocus(sessionId);
  } else if (props.active && event.target.matches(":focus-visible")) {
    sessionTooltip.personFocus();
  }
}

watch(() => props.toolbar.sessionsApiPath, () => {
  renamingSession.value = null;
});

watch(() => props.active, (active) => {
  if (!active) infoSessionId.value = "";
}, { flush: "sync" });

function sessionInfoFacts(sessionItem) {
  const selection = sessionItem.assistantSelection || {};
  const assistant = VIBE64_AGENT_PROVIDERS.find((provider) => provider.id === selection.engineId);
  // The tooltip names the whole session and branch; Session info writes the creation time for reading already.
  const details = vibe64SessionInfoFacts(sessionItem)
    .filter((fact) => ["session", "branch", "created-at"].includes(fact.key))
    .map((fact) => fact.key === "created-at" ? fact : { ...fact, value: fact.copyValue });
  // Every session says where Save goes, from its server-resolved work destination.
  const saveTarget = vibe64SessionSaveTarget(sessionItem.repositoryWorkState?.destination, props.toolbar.projectContext);
  return [
    {
      key: "status",
      label: "Status",
      value: sessionItem.agentThinking ? "Working"
        : sessionItem.planChecking ? BACKGROUND_WORK_SHORT
          : needsYou(sessionItem) ? NEEDS_YOU
            : sessionItem.planPaused === true ? PLAN_PAUSED
              : vibe64SessionStatusLabel(sessionItem.status)
    },
    { key: "waits-for", label: "Waits for", value: sessionWaitsFor(sessionItem) },
    {
      key: "assistant",
      label: "Assistant",
      value: assistant?.label || selection.engineId
    },
    { key: "model", label: "Model", value: selection.modelId },
    { key: "saved-work", label: "Work", value: repositoryWorkStateLabel(sessionItem) },
    { key: "work-problem", label: "Why", value: repositoryWorkStateProblem(sessionItem)?.message },
    { key: "work-next", label: "Next", value: repositoryWorkStateProblem(sessionItem)?.nextStep },
    {
      key: "save-target",
      label: "Saves to",
      saveTarget,
      value: saveTarget?.text || (repositoryWorkState(sessionItem) === "checking" ? "Checking…" : "Unknown")
    },
    { key: "main-behind", label: "Project branch", value: mainBehindWords(mainBehind(sessionItem)) },
    ...details
  ].filter((fact) => fact.value);
}

function selectSession(sessionId = "") {
  sessionTooltip.suppressedSessionId.value = sessionId;
  infoSessionId.value = "";
  emit("select-session", sessionId);
  props.toolbar.selectSession(sessionId);
}

function sessionTabLabel(sessionItem = {}) {
  return vibe64SessionDisplayTitle(sessionItem);
}

// A session that waits for the person: its tab's status, and what its accessible name adds.
const NEEDS_YOU = "Needs you";
// A session whose plan the person paused, with nothing of it running: its status says so. It needs no one: only their
// Resume turns the plan back on (15 Dec 2026).
const PLAN_PAUSED = "Plan paused";

/**
 * Whether a session's tab shows it needs the person (sessionWaitsForPerson: its request waits for their reply, or its
 * plan is on and waiting for them, which their next message carries on; 9 Dec 2026: a plan stopped at its final check
 * looked like any idle session), while nothing of it runs: an AI at work or the plan's suite in the background shows
 * that instead. A paused plan never needs them.
 * @param {object} sessionItem
 */
function needsYou(sessionItem = {}) {
  if (sessionItem.archiving || sessionItem.agentThinking || sessionItem.planChecking) return false;
  return sessionWaitsForPerson(sessionItem).needsPerson;
}

/**
 * What a session that needs the person waits for (a waiting plan's line, "Waiting for you: <why>"), the tab's
 * accessible description; "" for one that waits for a reply in chat, or needs no one.
 */
function sessionWaitsFor(sessionItem = {}) {
  return needsYou(sessionItem) ? sessionWaitsForPerson(sessionItem).waitsFor : "";
}

/** "blocked" or "failed" for a session whose status says it stopped (and that nothing else shows for), else "". */
function stoppedStatus(sessionItem = {}) {
  if (sessionItem.archiving || needsYou(sessionItem)) return "";
  const status = String(sessionItem.status || "").trim();
  return status === "blocked" || status === "failed" ? status : "";
}

// The tab's accessible name stays short (Material 3 review, 9 Dec 2026: the whole stop message was its name, read on every
// focus): what it waits for is its description (sessionWaitsFor).
function sessionTabAriaLabel(sessionItem = {}) {
  if (sessionItem.archiving) {
    return `${sessionTabLabel(sessionItem)}. Inactive. Archiving session.`;
  }
  const work = repositoryWorkStateDescription(sessionItem).replace(/\.$/u, "");
  const background = sessionItem.planChecking && !sessionItem.agentThinking
    ? `, ${BACKGROUND_WORK_SHORT.toLowerCase()}`
    : "";
  const waiting = needsYou(sessionItem) ? `, ${NEEDS_YOU.toLowerCase()}` : "";
  const stopped = stoppedStatus(sessionItem) ? `, ${stoppedStatus(sessionItem)}` : "";
  return `${sessionTabLabel(sessionItem)}. ${work}${background}${waiting}${stopped}.`;
}

const allSessions = computed(() => Array.isArray(props.toolbar.sessions) ? props.toolbar.sessions : []);
const archiveNow = ref(Date.now());
const hasClosingSessions = computed(() => props.active && allSessions.value.some((session) => session.archiving));
onMounted(() => {
  watch(hasClosingSessions, (running, _previous, onCleanup) => {
    archiveNow.value = Date.now();
    if (!running) return;
    const timer = setInterval(() => { archiveNow.value = Date.now(); }, 1000);
    onCleanup(() => clearInterval(timer));
  }, { immediate: true });
});
const closingSessions = computed(() => allSessions.value.filter((session) => session.archiving).map((session) => {
  const startedAt = Date.parse(session.archiveStartedAt || "");
  const seconds = Number.isFinite(startedAt) ? Math.max(0, Math.floor((archiveNow.value - startedAt) / 1000)) : null;
  return {
    sessionId: session.sessionId,
    title: sessionTabLabel(session),
    stage: ({
      stopping: "Stopping preview, AI and tools (1/3)",
      resources: "Archiving resources (2/3)",
      source: "Archiving workspace and history (3/3)"
    })[session.archiveOperation?.phase] || "Waiting for the server to begin",
    elapsed: seconds === null ? "" : `${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed. `,
    slow: seconds !== null && seconds >= 60
  };
}));
const sessionLimit = computed(() => Math.max(0, Number(props.maxVisibleSessions || 0)));
const createSessionButtonClass = computed(() => [
  "studio-ai-sessions__create-button",
  {
    "studio-ai-sessions__create-button--attention": props.createAttention
  }
]);
const visibleSessions = computed(() => {
  return visibleVibe64ToolbarSessions({
    limit: sessionLimit.value,
    selectedSessionId: props.selectedSessionId,
    sessions: allSessions.value
  });
});
</script>

<style scoped>
.studio-ai-sessions__archive-progress {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  width: 100%;
  padding: 0.5rem;
  border-radius: 0.5rem;
  background: rgba(var(--v-theme-primary), 0.08);
  font-size: 0.8rem;
  overflow-wrap: anywhere;
}
.studio-ai-sessions__archive-detail {
  margin-top: 0.2rem;
  opacity: 0.8;
}

.studio-ai-sessions__toolbar {
  align-items: center;
  flex-wrap: wrap;
  display: flex;
  gap: 0.75rem;
  justify-content: flex-start;
  min-width: 0;
  width: 100%;
}

.studio-ai-sessions__tabs {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  min-width: 0;
  width: 100%;
}

.studio-ai-sessions__tab {
  align-items: stretch;
  background: transparent !important;
  border: 0;
  border-radius: 999px;
  box-shadow: none !important;
  color: var(--studio-control-text, rgb(var(--v-theme-on-surface))) !important;
  font-weight: 500;
  max-width: 18rem;
  overflow: visible;
  padding: 0 !important;
  position: relative;
}

.studio-ai-sessions__tab :deep(.v-chip__content) {
  align-items: stretch;
  display: inline-flex;
  min-width: min-content;
}

/* Unselected chips rest on a neutral (untinted) tone with an outline-variant
   edge, so the selected chip's secondary container stands out clearly. */
.studio-ai-sessions__tab-main {
  --studio-ai-sessions-chip-rest: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 5%, rgb(var(--v-theme-surface)));
  align-items: center;
  background: var(--studio-ai-sessions-chip-rest);
  border: 1px solid rgb(var(--v-theme-outline-variant));
  border-radius: 999px;
  box-sizing: border-box;
  color: var(--studio-control-text, rgb(var(--v-theme-on-surface)));
  display: inline-grid;
  flex: 1 1 auto;
  grid-auto-columns: max-content;
  grid-auto-flow: column;
  /* The name's track adds the name's whole width to the tab's natural width and nothing to its minimum: the name is
     the one part of a tab that gives way, to an ellipsis, and a tab never shrinks below its dot and its icons, whose
     tracks hold their whole width, which would otherwise spill over the next tab. */
  grid-template-columns: max-content minmax(0, max-content);
  min-width: min-content;
  padding-inline: 0.85rem;
}

.studio-ai-sessions__tab--active {
  color: var(--studio-control-text, rgb(var(--v-theme-on-surface))) !important;
  font-weight: 560;
}

.studio-ai-sessions__tab--archiving .studio-ai-sessions__tab-main {
  background: rgba(var(--v-theme-on-surface), 0.06);
  color: rgba(var(--v-theme-on-surface), 0.55);
}

.studio-ai-sessions__tab--archiving .studio-ai-sessions__status-dot {
  background: currentColor;
}

.studio-ai-sessions__tab-main,
.studio-ai-sessions__tab-close-slot {
  transition:
    background-color var(--v64-duration-short) var(--v64-ease-standard),
    color var(--v64-duration-short) var(--v64-ease-standard);
}

/* M3 selected input chip: secondary container with its on-colour. */
.studio-ai-sessions__tab--active .studio-ai-sessions__tab-main {
  background: var(--studio-control-active-bg, rgb(var(--v-theme-secondary-container)));
  border-color: transparent;
  border-radius: 999px 0 0 999px;
  color: rgb(var(--v-theme-on-secondary-container));
  padding-inline-end: 0.34rem;
}

/* Hover and keyboard focus add the M3 state layer over the chip's own tone
   instead of flooding it with primary. */
.studio-ai-sessions__tab:not(.studio-ai-sessions__tab--active) .studio-ai-sessions__tab-main:hover {
  background: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 8%, var(--studio-ai-sessions-chip-rest));
}

.studio-ai-sessions__tab--active .studio-ai-sessions__tab-main:hover,
.studio-ai-sessions__tab--active .studio-ai-sessions__tab-main:hover + .studio-ai-sessions__tab-close-slot {
  background: color-mix(in srgb, rgb(var(--v-theme-on-secondary-container)) 8%, var(--studio-control-active-bg, rgb(var(--v-theme-secondary-container))));
}

.studio-ai-sessions__tab:focus-visible {
  outline: var(--v64-focus-ring-width) solid rgb(var(--v-theme-primary));
  outline-offset: var(--v64-focus-ring-offset);
}

.studio-ai-sessions__tab :deep(.v-chip__overlay),
.studio-ai-sessions__tab :deep(.v-chip__underlay) {
  display: none;
}

.studio-ai-sessions__tab-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The work-state icon button is the chip's trailing icon, as large as the icon itself, as Material 3 draws a chip's
   trailing icon (not a 32dp icon button), so a tab is as wide as when the icon was not a button; JSKIT draws its 48dp
   touch target around it. */
.studio-ai-sessions__repository-state {
  color: rgba(var(--v-theme-on-surface), 0.4);
  flex: 0 0 auto;
  height: auto;
  margin-inline-start: 0.42rem;
  min-height: 0;
  min-width: 0;
  width: auto;
}

/* JSKIT centres a 48dp touch target on the icon, which reached over the end of the tab's name: on a short tab a click
   or tap on the tab, or on its name, opened the session info instead of selecting the session. The target starts at
   the icon's own edge on the name's side, as JSKIT's own rule does for a button that follows another, and still
   reaches away from the name. */
.studio-ai-sessions__repository-state::before {
  inset-inline-start: 0;
}

.studio-ai-sessions__info {
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 0.25rem;
}

.studio-ai-sessions__info-facts {
  display: grid;
  gap: 0.3rem 0.75rem;
  grid-template-columns: auto minmax(0, 1fr);
  margin: 0.5rem 0 0;
}

.studio-ai-sessions__info-facts dt {
  opacity: 0.75;
}

.studio-ai-sessions__info-facts dd {
  margin: 0;
}

.studio-ai-sessions__repository-state--saved {
  color: rgb(var(--v-theme-success));
}

/* A running turn can still change source, so the saved tick stays in the
   theme's disabled grey until that turn ends. */
.studio-ai-sessions__repository-state--saved.studio-ai-sessions__repository-state--provisional {
  color: rgba(var(--v-theme-on-surface), var(--v-disabled-opacity));
}

.studio-ai-sessions__repository-state--unsaved,
.studio-ai-sessions__repository-state--unavailable {
  color: rgb(var(--v-theme-error));
}

.studio-ai-sessions__tab-close-slot {
  align-items: center;
  background: var(--studio-control-active-bg, rgb(var(--v-theme-secondary-container)));
  border: 1px solid transparent;
  border-left: 0;
  border-radius: 0 999px 999px 0;
  box-sizing: border-box;
  color: rgba(var(--v-theme-on-surface), 0.68);
  display: inline-flex;
  flex: 0 0 auto;
  justify-content: center;
  padding-inline: 0.14rem 0.28rem;
}

.studio-ai-sessions__tab-archive {
  background: transparent !important;
  color: currentColor !important;
  flex: 0 0 1.38rem;
  height: 1.38rem !important;
  min-height: 1.38rem;
  min-width: 1.38rem;
  padding: 0 !important;
  width: 1.38rem !important;
}

.studio-ai-sessions__tab-archive:hover,
.studio-ai-sessions__tab-archive:focus-visible {
  background: color-mix(in srgb, currentColor 14%, transparent) !important;
  opacity: 1;
  pointer-events: auto;
}

.studio-ai-sessions__tab-archive--unavailable {
  cursor: not-allowed;
  opacity: var(--v-disabled-opacity, 0.38);
}

.studio-ai-sessions__tab-archive :deep(.v-icon) {
  font-size: 0.98rem;
}

/* The selected chip's Archive follows the work-state icon, and JSKIT's 48dp touch target of the later button covers
   its neighbour: Archive sits in the next slot, out of reach of JSKIT's rule for a button that follows another, so its
   target stops at its own start edge here as that rule's does, and a tap anywhere on the icon opens the session info,
   never Archive. Archive's own box still answers its own press, as it paints over the icon's target. */
.studio-ai-sessions__tab-archive::before {
  inset-inline-start: 0;
}

.studio-ai-sessions__status-dot {
  background: rgb(var(--v-theme-primary));
  border-radius: 999px;
  contain: paint;
  display: inline-block;
  flex: 0 0 auto;
  height: 0.52rem;
  margin-right: 0.42rem;
  position: relative;
  width: 0.52rem;
}

/* The small paint-contained dot fades on a layer of its own, only while the agent really works or the plan's
   suite runs in the background. */
.studio-ai-sessions__tab--thinking .studio-ai-sessions__status-dot {
  animation: studio-ai-sessions-thinking-pulse 1.3s steps(2, end) infinite;
  will-change: opacity;
}

.studio-ai-sessions__status-icon {
  flex: 0 0 auto;
  margin-right: 0.3rem;
}

/* A session that waits for the person (a question, or a plan waiting until their next message): an icon in the warning
   colour in its dot's place, its status and accessible name saying so. */
.studio-ai-sessions__needs-you {
  flex: 0 0 auto;
  margin-right: 0.3rem;
}

@keyframes studio-ai-sessions-thinking-pulse {
  0%,
  100% {
    opacity: 0.45;
  }

  50% {
    opacity: 1;
  }
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tabs {
  flex-wrap: nowrap;
  gap: 0.34rem;
}

.studio-ai-sessions__toolbar--compact {
  min-height: 2rem;
}

/* Compact chips size to their names; the session header gives names its
   room before any action, so ellipsis is only the last resort. A chip, the
   strip and the toolbar never shrink below the tabs' dots and icons. */
.studio-ai-sessions__toolbar--compact,
.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tabs {
  min-width: min-content;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab {
  flex: 0 1 auto;
  font-size: 0.86rem;
  height: 1.75rem;
  letter-spacing: 0;
  max-width: 15rem;
  min-height: 1.75rem;
  min-width: min-content;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab :deep(.v-chip__content) {
  flex: 1 1 auto;
  width: 100%;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab-main {
  padding-inline: 0.45rem 0.4rem;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab--active .studio-ai-sessions__tab-main {
  padding-inline-end: 0.18rem;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab-close-slot {
  padding-inline: 0 0.14rem;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__status-dot {
  height: 0.38rem;
  margin-right: 0.3rem;
  width: 0.38rem;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__repository-state {
  margin-inline-start: 0.22rem;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab-archive :deep(.v-icon) {
  font-size: 0.82rem;
}

.studio-ai-sessions__toolbar--compact .studio-ai-sessions__tab-archive {
  flex-basis: 1.2rem;
  height: 1.2rem !important;
  min-height: 1.2rem;
  min-width: 1.2rem;
  opacity: 0.7;
  width: 1.2rem !important;
}

@media (max-width: 640px) {
  .studio-ai-sessions__toolbar {
    align-items: stretch;
    flex-direction: column;
  }
}

@media (hover: none), (pointer: coarse) {
  .studio-ai-sessions__tab .studio-ai-sessions__tab-archive {
    box-shadow: none;
    opacity: 1;
    pointer-events: auto;
  }
}

@media (prefers-reduced-motion: reduce) {
  /* Still, a busy dot is a hollow ring in the primary colour, so it never reads as the idle filled dot. The ring is
     inset because the dot is paint-contained. */
  .studio-ai-sessions__tab--thinking .studio-ai-sessions__status-dot {
    animation: none;
    background: transparent;
    box-shadow: inset 0 0 0 0.13rem rgb(var(--v-theme-primary));
    opacity: 1;
    will-change: auto;
  }
}

</style>
