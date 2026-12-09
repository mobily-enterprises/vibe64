<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, unref, watch, watchEffect } from "vue";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { parseLongTextReviewBlocks } from "@jskit-ai/assistant-core/shared/conversation";
import {
  parseWorkPlanLines, planStopFailed, workPlanFreshness, workPlanItems, workPlanStateWord, workPlanStopped
} from "@local/vibe64-terminals/shared/assistantWorkPlan";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useVibe64ProjectSlug } from "@/composables/useVibe64ProjectScope.js";
import { VIBE64_SESSION_CHANGED_EVENT, vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";
import { LOCAL_ASSISTANT_VIEWER, VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_COLLEAGUE_PLAN_KEY } from "@/lib/vibe64AssistantHost.js";
import Vibe64WorkPlanSections from "./Vibe64WorkPlanSections.vue";
import Vibe64DeepRunParts from "./Vibe64DeepRunParts.vue";

const props = defineProps({ active: Boolean, busy: Boolean, session: { type: Object, default: null },
  sessionsApiPath: { type: [Function, Object, String], default: "" } });
const projectSlug = useVibe64ProjectSlug();
/** @type {import("@/lib/vibe64AssistantHost.js").AssistantViewerSource} */
const viewer = inject(VIBE64_ASSISTANT_VIEWER_KEY, LOCAL_ASSISTANT_VIEWER);
const actorKey = computed(() => unref(viewer)?.actorKey || "");
const sessionId = computed(() => props.session?.sessionId || "");
const sessionsPath = computed(() => String(readRefOrGetterValue(props.sessionsApiPath) || ""));
const enabled = computed(() => props.active && Boolean(sessionId.value && sessionsPath.value && actorKey.value));
const endpoint = computed(() => vibe64SessionPath(sessionsPath.value, sessionId.value, "/work-plan"));
const open = ref(false);
const archiveId = ref("");
const notice = ref("");
const view = ref("current");
const planDocument = ref("plan");
const showHistory = computed(() => view.value === "history" && !archiveId.value);
const pendingOperation = ref("");
const feedback = useShellWebErrorRuntime();
// The plan button needs only whether there is a current plan, its status and
// the history list. The plan's text is read only while the dialog shows it;
// the work-plan-changed event, not window focus, reads either again.
const summaryResource = useEndpointResource({
  enabled, path: endpoint,
  queryKey: computed(() => ["vibe64-work-plan-summary", projectSlug.value, sessionsPath.value, sessionId.value, actorKey.value]),
  readQuery: { summary: "true" },
  fallbackLoadError: "The plan could not be loaded.",
  queryOptions: { meta: { jskit: { requestRecovery: false } }, retry: false, refetchOnMount: "always", refetchOnWindowFocus: false }
});
const resource = useEndpointResource({
  enabled: computed(() => enabled.value && open.value), path: endpoint,
  queryKey: computed(() => ["vibe64-work-plan", projectSlug.value, sessionsPath.value, sessionId.value, actorKey.value, archiveId.value]),
  fallbackLoadError: "The plan could not be loaded.",
  queryOptions: {
    meta: { jskit: { requestRecovery: false } }, retry: false,
    refetchOnMount: "always", refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const selectedArchive = archiveId.value;
      const path = endpoint.value;
      const read = (query) => getHttpWebClient().request(path + "?" + new URLSearchParams(query), { signal });
      const first = await read({ limit: "16000", ...(selectedArchive ? { archiveId: selectedArchive } : {}) });
      let page = first;
      let text = first.text || "";
      let progressText = first.progressText || "";
      while (page.hasMore) {
        page = await read({ limit: "16000", offset: String(page.nextOffset), expectedRevision: first.revision, expectedProgressRevision: first.progressRevision || "",
          ...(selectedArchive ? { archiveId: selectedArchive } : {}) });
        text += page.text;
        progressText += page.progressText || "";
      }
      return { ...first, text, progressText };
    }
  }
});
// The summary holds the plan's files, its mark and how many of the session's files changed since: every plan write
// announces itself (work-plan-changed), and a turn's checkpoint, recorded or failed, follows the turn that changed the
// files. Routing's saves change none of it.
useRealtimeEvent({
  enabled, event: VIBE64_SESSION_CHANGED_EVENT,
  matches: ({ payload = {} } = {}) => payload.projectSlug === projectSlug.value && payload.sessionId === sessionId.value &&
    ["work-plan-changed", "session-turn-checkpoint-updated", "session-turn-checkpoint-failed"].includes(payload.reason),
  onEvent: ({ payload = {} } = {}) => {
    if (payload.planNotice) notice.value = payload.planNotice;
    void reloadPlan();
  }
});
function reloadPlan() {
  return Promise.all([summaryResource.reload(), open.value ? resource.reload() : null]);
}
const plan = computed(() => resource.data.value || null);
const overview = computed(() => summaryResource.data.value || null);
const visible = computed(() => Boolean(overview.value?.available || overview.value?.history?.length || summaryResource.loadError.value));
/** A plan's progress: its built items (half-ticked or proven) and proven items, of every requirement. */
function requirementsProgress({ built = 0, checked = 0, total = 0 }) {
  return `${built} built · ${checked} proven of ${total} ${total === 1 ? "requirement" : "requirements"}`;
}
const history = computed(() => (plan.value?.history || []).map(item => ({ ...item,
  archivedDate: new Date(item.archivedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
  requirements: requirementsProgress(item)
})));
const planRequirements = computed(() => plan.value ? requirementsProgress(plan.value) : "");
// The plan files the server skipped because it cannot use them, each named, so History says why a plan is missing.
const planFileWarning = computed(() => plan.value?.planFileProblems?.length ? String(plan.value.warning || "") : "");
const selectedArchive = computed(() => history.value.find(item => item.id === archiveId.value));
const selectedPlanReady = computed(() => Boolean(plan.value) && (plan.value.archiveId || "") === archiveId.value);
const canChangePlan = computed(() => !props.busy && !pendingOperation.value && selectedPlanReady.value);
// The current plan's step, read from the plan on each change, for the chat's status line.
const step = computed(() => overview.value?.current?.step || null);
// The plan button is yellow while the current plan still needs work or the person: being built, or built with its final
// check running or stopped (9 Dec 2026: a plan its Review and Deslop completed, whose check couldn't run, showed a plain
// button, as if nothing were left).
const currentActive = computed(() => overview.value?.current?.status === "active"
  || ["checking", "stopped"].includes(step.value?.planState?.state));
const label = computed(() => currentActive.value ? "View active plan" : "View plan and history");
// What the button's yellow means, in words a person sees: its Material 3 plain tooltip, on hover and keyboard focus (the
// owner keeps the yellow on purpose, 9 Dec 2026: "this plan needs work or you"). Screen readers hear it as the button's
// description, after its name.
const tooltip = computed(() => currentActive.value ? "View active plan: it still needs work or you" : label.value);
function showPlan(requestedView = "default") {
  archiveId.value = "";
  view.value = requestedView === "default" ? (overview.value?.current ? "current" : "history") : requestedView;
  open.value = true;
}
// The current plan's state in the plan machine's word (Building, Checking, Done or Stopped), never "Completed" while its
// final check runs; an archived plan keeps Completed or Unfinished.
const planStateWord = computed(() => (archiveId.value ? "" : workPlanStateWord(step.value)));
// A Stopped plan's line and why it stopped, under its chip, in full where the card above the message box cuts it (9 Dec
// 2026); a final check's stop shows its line alone, as the card does: the AI's reply in the chat says why.
const planStopped = computed(() => (archiveId.value ? null : workPlanStopped(step.value)));
// Its banner's and chip's tone, as the card above the message box draws it (planStopFailed): a real failure is an error,
// with the stop icon; a stop that only waits for the person (their Stop, a message, a question, a turn that ended or was
// interrupted) is information, with the clock.
const planStoppedWaits = computed(() => Boolean(step.value?.planState?.stopped) && !planStopFailed(step.value.planState.stopped));
// When the AI last brought the active plan up to date and how many files changed since: the facts that keep a plan
// behind its work from looking current. The minutes move on with the clock; the count with each change event.
const now = ref(Date.now());
let clock = null;
onMounted(() => {
  clock = setInterval(() => { now.value = Date.now(); }, 30_000);
});
onBeforeUnmount(() => clearInterval(clock));
const freshness = computed(() => workPlanFreshness(overview.value?.current, now.value));
// The current plan's revision, which the chat's Implement plan approves.
const revision = computed(() => overview.value?.current?.revision || "");
defineExpose({ showPlan, step, freshness, revision });

/** @type {import("@/lib/vibe64AssistantHost.js").ShellSlot<typeof planViewer>} */
const colleaguePlan = inject(VIBE64_COLLEAGUE_PLAN_KEY);
const planViewer = {
  get projectSlug() { return projectSlug.value; },
  get sessionId() { return sessionId.value; },
  get ready() { return enabled.value && Boolean(overview.value) && !summaryResource.isFetching.value; },
  get error() { return summaryResource.loadError.value; },
  get open() { return enabled.value && open.value; },
  get view() { return view.value; },
  async openPlan(requestedView = "default", isCurrent = () => true) {
    const target = endpoint.value;
    const actor = actorKey.value;
    if (!enabled.value || !isCurrent()) throw new Error("This session's plan viewer is no longer available.");
    archiveId.value = "";
    await summaryResource.reload();
    if (!enabled.value || !isCurrent() || target !== endpoint.value || actor !== actorKey.value) {
      throw new Error("The selected session changed before its plan opened.");
    }
    if (summaryResource.loadError.value) throw new Error(summaryResource.loadError.value);
    if (!overview.value?.current && !overview.value?.history?.length) throw new Error("This session has no current plan or plan history.");
    showPlan(requestedView);
    await nextTick();
    if (!planViewer.open || !isCurrent() || target !== endpoint.value || actor !== actorKey.value) {
      throw new Error("The plan viewer closed or its session changed before it opened.");
    }
  }
};
watchEffect(() => {
  if (enabled.value) colleaguePlan.value = planViewer;
  else if (colleaguePlan.value === planViewer) colleaguePlan.value = null;
});
onBeforeUnmount(() => {
  if (colleaguePlan.value === planViewer) colleaguePlan.value = null;
});
async function changePlan(operation) {
  if (!canChangePlan.value) return;
  const restoring = operation === "restore";
  if (restoring) {
    if (!archiveId.value || plan.value?.current) return;
  } else if (!plan.value?.current || archiveId.value) return;
  const target = endpoint.value;
  const actor = actorKey.value;
  pendingOperation.value = operation;
  try {
    const result = await getHttpWebClient().request(target + "/" + operation, {
      method: "POST", body: restoring ? { archiveId: archiveId.value } : { expectedRevision: plan.value.current.revision, expectedProgressRevision: plan.value.current.progressRevision || "" }
    });
    if (result?.ok === false) throw new Error(result.error || "The plan could not be updated.");
    if (target !== endpoint.value || actor !== actorKey.value) return;
    notice.value = result.notice || (restoring ? "The plan is now current and active." : "The plan is archived and remains available in History.");
    if (restoring) archiveId.value = "";
    await reloadPlan();
    if (target === endpoint.value && actor === actorKey.value) view.value = restoring ? "current" : "history";
  } catch (error) {
    if (target === endpoint.value && actor === actorKey.value) feedback.report({
      source: "vibe64.work-plan." + operation, intent: "action-feedback", severity: "error", message: error.message
    });
  } finally {
    if (target === endpoint.value && actor === actorKey.value) pendingOperation.value = "";
  }
}
// The person accepts a deep run's part as it is, with a reason the plan then shows.
async function acceptPart({ item, reason }) {
  if (!canChangePlan.value || !plan.value?.current || archiveId.value) return;
  const target = endpoint.value;
  const actor = actorKey.value;
  pendingOperation.value = "accept-part";
  try {
    const result = await getHttpWebClient().request(target + "/accept-part", {
      method: "POST",
      body: { item, reason, expectedRevision: plan.value.current.revision, expectedProgressRevision: plan.value.current.progressRevision || "" }
    });
    if (result?.ok === false) throw new Error(result.error || "The part could not be accepted.");
    if (target !== endpoint.value || actor !== actorKey.value) return;
    notice.value = result.notice || "The part is accepted as it is.";
    await reloadPlan();
  } catch (error) {
    if (target === endpoint.value && actor === actorKey.value) feedback.report({
      source: "vibe64.work-plan.accept-part", intent: "action-feedback", severity: "error", message: error.message
    });
  } finally {
    if (target === endpoint.value && actor === actorKey.value) pendingOperation.value = "";
  }
}
const technicalPanel = ref(null);
const sections = computed(() => {
  const result = [];
  let prose = [];
  let technical = false;
  const flush = () => {
    if (prose.length) {
      result.push({ technical, blocks: parseLongTextReviewBlocks(prose.join("\n")) });
      prose = [];
    }
  };
  const text = (planDocument.value === "progress" ? plan.value?.progressText : plan.value?.text) || "";
  // Each item's status (working on, built, built with its tests passing…), read from its mark and the State and Checked
  // lines under it, which show as its status rather than as text.
  // Built, tests pass comes only from an item check Vibe64 recorded; a check that could not pass says why and the fix.
  // An item proven by hand shows its Checked line's words, never green.
  const checks = planDocument.value === "plan" && Array.isArray(plan.value?.itemChecks) ? plan.value.itemChecks : [];
  const { items, progressLines } = workPlanItems(text, { passed: checks.filter((check) => check.passed).map((check) => check.item) });
  const checkOf = (number) => checks.find((check) => check.item === number);
  let item = 0;
  for (const [index, line] of parseWorkPlanLines(text, { markTechnicalDetails: planDocument.value === "plan" }).entries()) {
    if (line.technicalDetails) {
      flush();
      technical = true;
      continue;
    }
    if (line.checked !== undefined) {
      flush();
      const { status, reason, byHand } = items[item];
      item += 1;
      const check = checkOf(item);
      let detail = reason;
      if (status === "tested" || status === "proven" && check?.passed) {
        detail = check.red?.dependencies ? `${check.command}. Before the change: ${check.red.dependencies}` : check.command;
      } else if (status === "byHand") detail = byHand;
      else if (status === "built" && check && !check.passed) detail = [check.reason, check.fix && `Fix: ${check.fix}`].filter(Boolean).join(". ");
      result.push({ technical, checked: line.checked, built: line.built, status, detail, blocks: parseLongTextReviewBlocks(line.text) });
    } else if (!progressLines.has(index) && !/^Status: (active|completed)\s*$/u.test(line.text)) {
      prose.push(line.text);
    }
  }
  flush();
  return result;
});
const overviewSections = computed(() => sections.value.filter(section => !section.technical));
const technicalSections = computed(() => sections.value.filter(section => section.technical));
watch([planDocument, archiveId, () => plan.value?.revision], () => { technicalPanel.value = null; });
watch([sessionId, sessionsPath, actorKey], () => {
  open.value = false;
  technicalPanel.value = null;
  archiveId.value = "";
  notice.value = "";
  view.value = "current";
  planDocument.value = "plan";
  pendingOperation.value = "";
});
watch(() => props.active, (active) => {
  if (!active) open.value = false;
});
</script>

<template>
  <div v-if="visible" class="work-plan-control">
    <v-tooltip :text="tooltip" location="top">
      <template #activator="{ props: tooltipProps }">
        <v-btn
          v-bind="tooltipProps" icon="$description" :variant="currentActive ? 'tonal' : 'text'"
          :color="currentActive ? 'warning' : undefined" :aria-label="label" size="small" @click="showPlan()"
        />
      </template>
    </v-tooltip>
    <span v-if="notice" class="d-sr-only" role="status">{{ notice }}</span>
  </div>
  <v-dialog v-model="open" max-width="880" height="min(760px, calc(100dvh - 48px))" scrollable aria-label="Plan and history">
    <v-card rounded="xl" height="100%">
      <v-card-title class="d-flex align-center ga-2 px-4 py-2 flex-shrink-0">
        <span class="text-title-large">Plan</span>
        <v-spacer />
        <v-btn
          v-if="view === 'current' && plan?.current"
          prepend-icon="$archive" :disabled="!canChangePlan"
          :aria-busy="pendingOperation === 'archive'" variant="text" size="small" width="120"
          aria-label="Archive plan" title="Move this plan to History without marking it completed" @click="changePlan('archive')"
        >
          {{ pendingOperation === 'archive' ? 'Archiving…' : 'Archive' }}
        </v-btn>
        <v-btn
          v-if="archiveId && !plan?.current"
          prepend-icon="$restartAlt" :disabled="!canChangePlan"
          :aria-busy="pendingOperation === 'restore'" variant="text" color="primary" size="small" width="128"
          aria-label="Make current" title="Move this archived plan back to Current plan and reopen it as Active" @click="changePlan('restore')"
        >
          {{ pendingOperation === 'restore' ? 'Restoring…' : 'Make current' }}
        </v-btn>
        <v-btn icon="$close" variant="text" aria-label="Close plan" title="Close plan" @click="open = false" />
      </v-card-title>
      <v-tabs :model-value="view" color="primary" grow height="48" class="flex-grow-0 flex-shrink-0" aria-label="Plan views" @update:model-value="view = $event; archiveId = ''">
        <v-tab value="current" prepend-icon="$description">Current plan</v-tab>
        <v-tab value="history" prepend-icon="$history">History</v-tab>
      </v-tabs>
      <v-divider />
      <v-sheet v-if="archiveId" color="surface" class="work-plan-archive-context px-4 py-3">
        <v-btn variant="text" @click="archiveId = ''">Plan history</v-btn>
        <div class="work-plan-archive-copy">
          <v-chip color="primary" variant="tonal" size="small" class="mb-1">Archived · read-only</v-chip>
          <p class="text-body-small on-surface-variant">{{ selectedArchive ? `Archived ${selectedArchive.archivedDate}` : 'Saved snapshot' }}</p>
        </div>
      </v-sheet>
      <v-divider v-if="archiveId" />
      <v-card-text class="work-plan-content pa-4 pa-sm-6" :class="{ 'd-flex flex-column': showHistory && !history.length }">
        <v-alert v-if="resource.loadError.value" type="warning" variant="tonal" class="mb-4">
          {{ resource.loadError.value }}
          <v-btn variant="text" @click="resource.reload()">Retry</v-btn>
        </v-alert>
        <template v-if="showHistory">
          <v-alert v-if="planFileWarning" type="warning" variant="tonal" density="compact" class="work-plan-file-warning mb-4" data-vibe64-plan-file-warning>
            {{ planFileWarning }}
          </v-alert>
          <v-list v-if="history.length" aria-label="Archived plans" class="pa-0 bg-transparent">
            <v-list-item
              v-for="item in history" :key="item.id" :aria-label="`Open archived plan: ${item.title}`" role="button"
              rounded="lg" border class="mb-2 pa-4"
              @click="archiveId = item.id"
            >
              <div class="d-flex align-start ga-2">
                <v-list-item-title class="work-plan-history-title text-title-medium">{{ item.title }}</v-list-item-title>
                <v-icon icon="$chevronRight" class="flex-shrink-0" />
              </div>
              <p class="text-body-small on-surface-variant mt-1">Archived {{ item.archivedDate }}</p>
              <div class="d-flex align-center flex-wrap ga-2 mt-2">
                <v-chip :color="item.status === 'completed' ? 'success' : undefined" size="small" variant="tonal">
                  <span class="text-high-emphasis">{{ item.status === 'completed' ? 'Completed' : 'Unfinished' }}</span>
                </v-chip>
                <span v-if="typeof item.total === 'number'" class="text-body-small on-surface-variant">{{ item.requirements }}</span>
              </div>
            </v-list-item>
          </v-list>
          <div v-else class="work-plan-empty text-center pa-4">
            <v-icon icon="$history" size="48" class="on-surface-variant mb-4" />
            <p class="text-title-medium mb-2">No archived plans</p>
            <p class="text-body-medium on-surface-variant">Archive a plan to keep it here.</p>
          </div>
        </template>
        <v-skeleton-loader v-else-if="!selectedPlanReady && !resource.loadError.value" type="heading, paragraph, paragraph, paragraph" aria-label="Loading plan" aria-busy="true" />
        <template v-else-if="plan?.available && selectedPlanReady">
          <div class="d-flex align-center flex-wrap ga-3 mb-5" role="status">
            <v-chip
              v-if="planStateWord"
              :color="planStateWord === 'Done' ? 'success' : planStateWord === 'Stopped' ? (planStoppedWaits ? 'info' : 'error') : 'warning'"
              variant="tonal" size="small"
              :prepend-icon="planStateWord === 'Done' ? '$checkCircle' : planStateWord === 'Stopped' ? (planStoppedWaits ? '$pending' : '$stopCircle') : undefined"
            >
              <span class="text-high-emphasis">{{ planStateWord }}</span>
            </v-chip>
            <v-chip
              v-else
              :color="plan.status === 'completed' ? 'success' : 'warning'" variant="tonal" size="small"
              :prepend-icon="plan.status === 'completed' ? '$checkCircle' : undefined"
            >
              <span class="text-high-emphasis">{{ plan.status === 'completed' ? 'Completed' : archiveId ? 'Unfinished' : 'Active' }}</span>
            </v-chip>
            <span class="text-body-small on-surface-variant">{{ planRequirements }}</span>
            <!-- The minutes move on with the clock: not read out each time, as the rest of this status is. -->
            <span v-if="!archiveId && freshness" class="d-inline-flex align-center flex-wrap ga-2" aria-live="off" data-testid="vibe64-plan-freshness">
              <span class="text-body-small on-surface-variant">{{ freshness.updated }}</span>
              <v-chip v-if="freshness.changed" :color="freshness.behind ? 'warning' : undefined" variant="tonal" size="small">
                <span class="text-high-emphasis">{{ freshness.changed }}</span>
              </v-chip>
            </span>
          </div>
          <!-- Why the plan stopped is a state: a full-width tonal banner with its icon (Material 3), its line as the title and
               why under it, whole. -->
          <v-alert
            v-if="planStopped" :type="planStoppedWaits ? 'info' : 'error'" :icon="planStoppedWaits ? '$pending' : '$stopCircle'"
            variant="tonal" class="work-plan-stopped mb-5" data-testid="vibe64-plan-stopped-reason"
          >
            <p class="text-title-small mb-1">{{ planStopped.line }}</p>
            <p v-if="planStopped.why" class="text-body-medium mb-0">{{ planStopped.why }}</p>
          </v-alert>
          <Vibe64DeepRunParts
            v-if="!archiveId && plan.deepRun" :deep-run="plan.deepRun" :can-accept="plan.status === 'active'"
            :pending="!canChangePlan" @accept="acceptPart"
          />
          <v-tabs v-model="planDocument" grow height="48" aria-label="Plan documents" class="mb-4">
            <v-tab value="plan">Plan</v-tab>
            <v-tab value="progress">Progress</v-tab>
          </v-tabs>
          <p v-if="planDocument === 'progress' && !plan.progressAvailable" class="text-body-medium mb-4">This historical plan has no separate Progress document. Its original evidence remains in Plan.</p>
          <Vibe64WorkPlanSections :sections="overviewSections" :legend="planDocument === 'plan'" />
          <v-expansion-panels v-if="technicalSections.length" v-model="technicalPanel" class="mt-4" variant="accordion">
            <v-expansion-panel value="technical" title="Technical details">
              <v-expansion-panel-text>
                <Vibe64WorkPlanSections :sections="technicalSections" />
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>
        <div v-else-if="!resource.loadError.value" class="work-plan-empty text-center pa-4">
          <v-icon icon="$inventory2" size="48" class="on-surface-variant mb-4" />
          <p class="text-title-medium mb-2">No current plan</p>
          <p class="text-body-medium on-surface-variant">Ask Senior in chat to create a plan or reopen one from History.</p>
        </div>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.work-plan-control { display: inline-flex; align-items: center; flex: 0 0 auto; }
.work-plan-content { min-height: 0; overflow-wrap: anywhere; }
.work-plan-archive-context { display: flex; align-items: center; gap: 0.5rem; flex: 0 0 auto; }
.work-plan-archive-copy { min-width: 0; }
.work-plan-history-title { flex: 1; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.work-plan-file-warning { overflow-wrap: anywhere; }
.work-plan-stopped { overflow-wrap: anywhere; }
.work-plan-empty { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; min-height: 12rem; }
</style>
