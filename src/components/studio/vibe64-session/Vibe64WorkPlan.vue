<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, unref, watch, watchEffect } from "vue";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import { parseLongTextReviewBlocks } from "@jskit-ai/assistant-core/shared/conversation";
import {
  parseWorkPlanLines, workPlanFreshness, workPlanItems, workPlanQueuedLines, workPlanStateWord, workPlanWaiting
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
import Vibe64WorkPlanQueue from "./Vibe64WorkPlanQueue.vue";

const props = defineProps({ active: Boolean, busy: Boolean, session: { type: Object, default: null },
  sessionsApiPath: { type: [Function, Object, String], default: "" },
  // The viewer owns Main chat: only they move, remove and resume its queued plans; everyone else reads them.
  canChangeQueue: Boolean });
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
// The queued plan the person reads (Read in the Queued tab), with its text once read.
const queueId = ref("");
const queuedPlan = ref(null);
const showQueue = computed(() => view.value === "queued" && !queueId.value);
// What the person pressed in the Queued tab that is still under way (Vibe64WorkPlanQueue's pending).
const queuePending = ref("");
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
// The plans queued after the current one, in order, as the summary reads them; null until it is read.
const queue = computed(() => overview.value?.queue || null);
// The plan the queue starts next, and whether the queue is paused, for the chat's plan line ("Next: <title>").
const nextQueued = computed(() => {
  const head = queue.value?.entries?.[0];
  return head ? { title: head.title, paused: queue.value.paused === true } : null;
});
// A paused queue with no plans has nothing to show.
const visible = computed(() => Boolean(overview.value?.available || overview.value?.history?.length || queue.value?.entries?.length ||
  summaryResource.loadError.value));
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
// check running, or waiting for the person, or paused (9 Dec 2026: a plan its Review and Deslop completed, whose check
// couldn't run, showed a plain button, as if nothing were left).
const currentActive = computed(() => {
  const record = step.value?.planState;
  return overview.value?.current?.status === "active" ||
    Boolean(record) && (record.phase === "checking" || Boolean(record.waiting) || record.on === false);
});
const label = computed(() => currentActive.value ? "View active plan" : "View plan and history");
// What the button's yellow means, in words a person sees: its Material 3 plain tooltip, on hover and keyboard focus (the
// owner keeps the yellow on purpose, 9 Dec 2026: "this plan needs work or you"). Screen readers hear it as the button's
// description, after its name.
const tooltip = computed(() => currentActive.value ? "View active plan: it still needs work or you" : label.value);
// With no current plan the view opens on History, or on Queued when only plans wait in the queue.
function defaultView() {
  if (overview.value?.current) return "current";
  return overview.value?.history?.length || !queue.value?.entries?.length ? "history" : "queued";
}
function showPlan(requestedView = "default") {
  archiveId.value = "";
  queueId.value = "";
  view.value = requestedView === "default" ? defaultView() : requestedView;
  open.value = true;
}
// The current plan's state in a word (Working, Checking, Waiting for you, Paused or Done), never "Completed" while its
// final check runs; an archived plan keeps Completed or Unfinished.
const planStateWord = computed(() => (archiveId.value ? "" : workPlanStateWord(step.value)));
// A waiting plan's line under its chip ("Waiting for you: <why>", or "Waiting for: <what>"): the AI's reply in the chat
// says more, and the person's next message carries it on.
const planWaitingLine = computed(() => (archiveId.value ? null : workPlanWaiting(step.value)));
// The chip's tone and icon by the plan's state, as the card above the message box draws it (15 Dec 2026): Working and
// Checking are work in progress (warning); Waiting for you is information, with the clock; Paused is neutral, with the
// pause icon; Done is success. A chip with a part ("Checking · part 2 of 9") is Checking.
const PLAN_CHIP = Object.freeze({
  "Waiting for you": { color: "info", icon: "$pending" },
  Paused: { color: undefined, icon: "$pause" },
  Done: { color: "success", icon: "$checkCircle" }
});
const planChip = computed(() => PLAN_CHIP[planStateWord.value] || { color: "warning", icon: undefined });
// When the AI last brought the active plan up to date and how many files changed since: the facts that keep a plan
// behind its work from looking current. The minutes move on with the clock; the count with each change event. The
// Queued tab's "queued by Ana 5 min ago" moves on with the same clock.
const now = ref(Date.now());
let clock = null;
onMounted(() => {
  clock = setInterval(() => { now.value = Date.now(); }, 30_000);
});
onBeforeUnmount(() => clearInterval(clock));
const freshness = computed(() => workPlanFreshness(overview.value?.current, now.value));
// The current plan's revision, which the chat's Implement plan approves.
const revision = computed(() => overview.value?.current?.revision || "");
defineExpose({ showPlan, step, freshness, revision, nextQueued });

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
    if (!overview.value?.current && !overview.value?.history?.length && !queue.value?.entries?.length) {
      throw new Error("This session has no current plan or plan history, and no queued plans.");
    }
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
/**
 * One request of the Queued tab, made as the person pressed it: its pending mark, its failure through the shared action
 * feedback, and the plan read again after a change, or after a refusal, since the queue may have changed under it (a
 * plan started or was removed). Nothing is reported once the viewer shows another session.
 * @param {string} pending the mark Vibe64WorkPlanQueue shows on the pressed button
 * @param {string} failure what the person reads when it fails without saying why
 * @param {(target: string) => Promise<{ ok?: boolean, error?: string, notice?: string }>} send
 * @param {{ changes?: boolean }} [options] changes: false for a read, which changes nothing to read again
 */
async function queueRequest(pending, failure, send, { changes = true } = {}) {
  if (queuePending.value) return null;
  const target = endpoint.value;
  const actor = actorKey.value;
  const current = () => target === endpoint.value && actor === actorKey.value;
  queuePending.value = pending;
  try {
    const result = await send(target);
    if (result?.ok === false) throw new Error(result.error || failure);
    if (!current()) return null;
    if (result.notice) notice.value = result.notice;
    if (changes) await reloadPlan();
    return result;
  } catch (error) {
    if (!current()) return null;
    feedback.report({ source: "vibe64.work-plan.queue", intent: "action-feedback", severity: "error", message: error.message || failure });
    void summaryResource.reload();
    return null;
  } finally {
    if (current()) queuePending.value = "";
  }
}
/** Move up or Move down of a queued plan. */
function moveQueued({ entry, direction }) {
  return queueRequest(`move:${entry.id}:${direction}`, "The queued plan could not be moved.", (target) =>
    getHttpWebClient().request(`${target}/queue/${encodeURIComponent(entry.id)}/move`, { method: "POST", body: { direction } }));
}
/** Remove of a queued plan, once the person confirmed it in the Queued tab. */
function removeQueued(entry) {
  return queueRequest(`remove:${entry.id}`, "The queued plan could not be removed.", (target) =>
    getHttpWebClient().request(`${target}/queue/${encodeURIComponent(entry.id)}`, { method: "DELETE" }));
}
/** Resume queue: the queue's pause ends, and its next plan starts when nothing is building. */
function resumeQueue() {
  return queueRequest("resume", "The queue could not be resumed.", (target) =>
    getHttpWebClient().request(`${target}/queue/resume`, { method: "POST", body: {} }));
}
/** Read of a queued plan: its whole text, read only, shown as History shows an archived plan. */
async function readQueued(entry) {
  const result = await queueRequest(`read:${entry.id}`, "The queued plan could not be read.", (target) =>
    getHttpWebClient().request(`${target}?${new URLSearchParams({ queueId: entry.id })}`), { changes: false });
  if (!result?.queued) return;
  queuedPlan.value = result.queued;
  queueId.value = entry.id;
}
// Who queued the plan being read, when and from where, above its text.
const queuedPlanLine = computed(() => {
  if (!queuedPlan.value) return "";
  const { queuedBy, from } = workPlanQueuedLines(queuedPlan.value, now.value);
  return [queuedBy[0].toUpperCase() + queuedBy.slice(1), from].filter(Boolean).join(" · ");
});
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
  // A queued plan the person reads has no Progress yet and no item checks: its text alone.
  const reading = queueId.value ? queuedPlan.value : null;
  const text = (reading ? reading.text : planDocument.value === "progress" ? plan.value?.progressText : plan.value?.text) || "";
  // Each item's status (working on, built, built with its tests passing…), read from its mark and the State and Checked
  // lines under it, which show as its status rather than as text.
  // Built, tests pass comes only from an item check Vibe64 recorded; a check that could not pass says why and the fix.
  // An item proven by hand shows its Checked line's words, never green.
  const checks = !reading && planDocument.value === "plan" && Array.isArray(plan.value?.itemChecks) ? plan.value.itemChecks : [];
  const { items, progressLines } = workPlanItems(text, { passed: checks.filter((check) => check.passed).map((check) => check.item) });
  const checkOf = (number) => checks.find((check) => check.item === number);
  let item = 0;
  for (const [index, line] of parseWorkPlanLines(text, { markTechnicalDetails: Boolean(reading) || planDocument.value === "plan" }).entries()) {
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
watch([planDocument, archiveId, queueId, () => plan.value?.revision], () => { technicalPanel.value = null; });
// A queued plan being read that leaves the queue (it started, or was removed) is read no more.
watch(queue, (current) => {
  if (queueId.value && current && !current.entries.some((entry) => entry.id === queueId.value)) queueId.value = "";
});
watch([sessionId, sessionsPath, actorKey], () => {
  open.value = false;
  technicalPanel.value = null;
  archiveId.value = "";
  queueId.value = "";
  queuedPlan.value = null;
  queuePending.value = "";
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
      <v-tabs :model-value="view" color="primary" grow height="48" class="flex-grow-0 flex-shrink-0" aria-label="Plan views" @update:model-value="view = $event; archiveId = ''; queueId = ''">
        <v-tab value="current" prepend-icon="$description">Current plan</v-tab>
        <v-tab value="history" prepend-icon="$history">History</v-tab>
        <v-tab value="queued" prepend-icon="$schedule">Queued</v-tab>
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
      <v-sheet v-if="queueId && queuedPlan" color="surface" class="work-plan-archive-context px-4 py-3">
        <v-btn variant="text" @click="queueId = ''">Queued plans</v-btn>
        <div class="work-plan-archive-copy">
          <v-chip color="primary" variant="tonal" size="small" class="mb-1">Queued · read-only</v-chip>
          <p class="text-body-small on-surface-variant">{{ queuedPlanLine }}</p>
        </div>
      </v-sheet>
      <v-divider v-if="queueId" />
      <v-card-text class="work-plan-content pa-4 pa-sm-6" :class="{ 'd-flex flex-column': showQueue || showHistory && !history.length }">
        <v-alert v-if="resource.loadError.value && !showQueue && !queueId" type="warning" variant="tonal" class="mb-4">
          {{ resource.loadError.value }}
          <v-btn variant="text" @click="resource.reload()">Retry</v-btn>
        </v-alert>
        <Vibe64WorkPlanQueue
          v-if="showQueue" :queue="queue" :load-error="summaryResource.loadError.value" :current="Boolean(overview?.current)"
          :can-change="canChangeQueue" :now="now" :pending="queuePending"
          @read="readQueued" @move="moveQueued" @remove="removeQueued" @resume="resumeQueue" @retry="summaryResource.reload()"
        />
        <template v-else-if="queueId && queuedPlan">
          <Vibe64WorkPlanSections :sections="overviewSections" />
          <v-expansion-panels v-if="technicalSections.length" v-model="technicalPanel" class="mt-4" variant="accordion">
            <v-expansion-panel value="technical" title="Technical details">
              <v-expansion-panel-text>
                <Vibe64WorkPlanSections :sections="technicalSections" />
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>
        <template v-else-if="showHistory">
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
              :color="planChip.color"
              variant="tonal" size="small"
              :prepend-icon="planChip.icon"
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
          <!-- What the plan waits for is a state: a full-width tonal information banner with its icon (Material 3), its line
               as the title, whole, and how it goes on under it. -->
          <v-alert
            v-if="planWaitingLine" type="info" icon="$pending"
            variant="tonal" class="work-plan-waiting mb-5" data-testid="vibe64-plan-waiting"
          >
            <p class="text-title-small mb-1">{{ planWaitingLine.line }}</p>
            <p class="text-body-medium mb-0">Your next message carries the plan on.</p>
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
.work-plan-waiting { overflow-wrap: anywhere; }
.work-plan-empty { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; min-height: 12rem; }
</style>
