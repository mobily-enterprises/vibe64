<template>
  <div class="project-preview">
    <v-alert
      v-if="!props.archived && (loadError || state === 'attention')"
      class="project-preview__warning"
      color="warning-container"
      density="compact"
      role="status"
      type="warning"
      variant="flat"
    >
      <strong>{{ loadError ? 'Project setup could not be read' : 'Project setup needs attention' }}</strong>
      <p v-if="loadError">{{ loadError }}</p>
      <template v-else>
        <p v-for="(diagnostic, index) in onboarding.inspection.diagnostics" :key="index">{{ diagnostic.message }}</p>
        <p v-if="onboarding.inspection.nextAction === 'update-genesis'">Use an installation with a newer Genesis version to update setup.</p>
        <p v-if="updateFirst" data-testid="project-setup-update-first">{{ updateFirst.message }}</p>
      </template>
      <div class="project-preview__warning-actions">
        <v-btn :disabled="!enabled || resource.isFetching.value" size="small" variant="text" @click="resource.reload()">
          {{ resource.isFetching.value ? 'Checking setup…' : 'Recheck setup' }}
        </v-btn>
        <Vibe64AiTaskButton
          v-if="!updateFirst"
          :allowed="!askDisabled"
          :input="{ mode: 'repair' }"
          kind="project-setup"
          title="Fix project setup with the AI"
        />
      </div>
    </v-alert>
    <v-alert
      v-if="!props.archived && (environmentSetup?.missingKeys.length || environmentSetup?.warning)"
      class="project-preview__warning"
      color="warning-container"
      density="compact"
      role="status"
      type="warning"
      variant="flat"
    >
      <h2 class="text-title-medium">Set up your project's environment</h2>
      <p v-if="environmentSetup.warning">{{ environmentSetup.warning }}</p>
      <template v-if="environmentSetup.missingKeys.length">
        <p>This project requires environment values. Add them in Env, then recheck setup.</p>
        <details>
          <summary>Required configuration</summary>
          <ul>
            <li v-for="key in environmentSetup.missingKeys" :key="key"><code>{{ key }}</code></li>
          </ul>
        </details>
      </template>
      <div class="project-preview__warning-actions">
        <v-btn :to="projectAppPath(projectSlug, '/dashboard/env')" size="small" variant="flat" color="primary">Open Development Env</v-btn>
        <v-btn :disabled="!enabled || resource.isFetching.value" size="small" variant="text" @click="resource.reload()">
          {{ resource.isFetching.value ? 'Checking setup…' : 'Recheck setup' }}
        </v-btn>
      </div>
    </v-alert>
    <div v-if="showPreview" class="project-preview__output">
      <slot />
    </div>
    <section v-else class="project-onboarding" aria-label="Project setup" :aria-busy="pending">
      <v-skeleton-loader v-if="!onboarding" type="heading, paragraph, card" />
      <template v-else-if="state === 'new'">
        <p class="project-onboarding__eyebrow">Your starting point</p>
        <h2>What would you like to build with?</h2>
        <p>Choose a ready-made app, or describe your idea in the conversation.</p>
        <div v-for="group in groups" :key="group.technology" class="project-onboarding__group">
          <h3>{{ group.label }}</h3>
          <div class="project-onboarding__choices">
            <button
              v-for="template in group.templates"
              :key="template.id"
              type="button"
              class="project-onboarding__choice"
              :disabled="starterDisabled"
              @click="apply(template)"
            >
              <strong>{{ template.name }}</strong>
              <span>{{ template.description }}</span>
              <small v-if="groupsHaveMultipleSources">Source: {{ template.namespace }}</small>
              <span class="project-onboarding__choose">{{ applying === template.id ? 'Preparing your starter…' : 'Use this starter →' }}</span>
            </button>
          </div>
        </div>
        <p v-if="!groups.length">No starters are configured for this installation yet.</p>
        <v-btn :disabled="askDisabled" variant="text" @click="ask('create', $event)">Start through conversation</v-btn>
      </template>
      <template v-else-if="state === 'adoption'">
        <p class="project-onboarding__eyebrow">Bring your project</p>
        <h2>Set up this existing project</h2>
        <p>Tell the AI what this project does and what you want to run. It will work out the setup from your code and preserve your source and Git history.</p>
        <v-textarea
          v-model="purpose"
          label="What is this project?"
          placeholder="For example: a Python tool that processes invoices. I want to run its command line."
          rows="3"
          auto-grow
          :disabled="askDisabled"
        />
        <div class="project-onboarding__actions">
          <v-btn :disabled="askDisabled || !purpose.trim()" color="primary" @click="ask('adopt', $event)">Set up project</v-btn>
          <v-btn :disabled="askDisabled" variant="text" @click="ask('inspect', $event)">Inspect it for me</v-btn>
        </div>
      </template>
      <p v-if="pending" role="status">{{ applying ? 'Adding the starter to this session…' : 'Opening the AI…' }}</p>
    </section>
  </div>
</template>

<script setup>
import { computed, inject, onBeforeUnmount, ref, watch, watchEffect } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { VIBE64_AI_TASKS_KEY, Vibe64AiTaskButton } from "@local/vibe64-ai-tasks/client";
import { AI_TASK_PHASES } from "@local/vibe64-ai-tasks/shared";
import { useVibe64ProjectSlug } from "@/composables/useVibe64ProjectScope.js";
import { projectAppPath } from "@/lib/vibe64ProjectScope.js";
import { VIBE64_COLLEAGUE_PREVIEW_KEY } from "@/lib/vibe64AssistantHost.js";
import { resolveStudioRequestUrl } from "@/lib/studioUrls.js";
import { vibe64ResourceResponseError } from "@/lib/vibe64ApiResponses.js";
import { VIBE64_PROJECT_CHANGED_EVENT } from "@/lib/studioGateApi.js";
import {
  VIBE64_SESSION_CHANGED_EVENT,
  VIBE64_SURFACE_ID,
  vibe64ProjectSetupQueryKey,
  vibe64SessionEventMatchesScope
} from "@/lib/vibe64SessionRequestConfig.js";

const props = defineProps({
  active: Boolean,
  archived: Boolean,
  busy: Boolean,
  canAsk: Boolean,
  sessionId: { type: String, required: true }
});
/** @type {import("@local/vibe64-ai-tasks/client/types").AiTaskHost} */
const aiTasks = inject(VIBE64_AI_TASKS_KEY);
// Setup is inspected again after a turn and after each Update outcome, so a
// repair waiting for Update is offered against the updated session.
const SETUP_RECHECK_REASONS = [
  "temporary-agent-turn-idle", "session-update-started", "session-update-completed", "session-update-failed"
];
const projectSlug = useVibe64ProjectSlug();
const purpose = ref("");
const applying = ref("");
let disposed = false;
onBeforeUnmount(() => { disposed = true; });
const enabled = computed(() => props.active && !props.archived && Boolean(props.sessionId));
const resource = useEndpointResource({
  enabled,
  path: computed(() => resolveStudioRequestUrl("/api/vibe64/onboarding")),
  readQuery: computed(() => ({ sessionId: props.sessionId })),
  // Choosing Preview marks it stale (useVibe64AppPage.js), so a Preview that never left re-reads too.
  queryKey: computed(() => vibe64ProjectSetupQueryKey(projectSlug.value, props.sessionId)),
  // Each read runs Genesis's inspection and its Git commands on the host. Coming back to the tab reads again, for a
  // change Vibe64 could not announce, at most once a minute; every announced change still reads at once.
  queryOptions: {
    refetchOnMount: "always",
    refetchOnWindowFocus: (query) => Date.now() - query.state.dataUpdatedAt >= 60_000
  },
  realtime: {
    events: [VIBE64_PROJECT_CHANGED_EVENT, VIBE64_SESSION_CHANGED_EVENT],
    // A project change that names a reason opens or closes the runtime, or follows GitHub, the pull request workflow
    // or main chat's approvals: none changes the source, Env or prepared resources the check reads. An action's
    // save (Env values, a starter, Project settings) names none.
    matches: ({ event, payload = {} } = {}) => vibe64SessionEventMatchesScope(payload, { projectSlug: projectSlug.value }) &&
      (event === VIBE64_PROJECT_CHANGED_EVENT ? !payload.reason
        : payload.sessionId === props.sessionId && SETUP_RECHECK_REASONS.includes(payload.reason))
  },
  refreshOnPull: true,
  fallbackLoadError: "Project setup could not be read."
});
const command = useCommand({
  access: "never",
  apiSuffix: "vibe64",
  buildCommandOptions: () => ({ method: "POST", path: resolveStudioRequestUrl("/api/vibe64/templates/apply") }),
  buildRawPayload: (_model, { context }) => ({ sessionId: context.sessionId, templateId: context.templateId }),
  fallbackRunError: "The starter could not be applied. Your existing work was preserved.",
  messages: { success: "Starter added to this session. Use Save to keep it in the project.", error: "The starter could not be applied." },
  ownershipFilter: ROUTE_VISIBILITY_PUBLIC,
  placementSource: "vibe64.project.templates.apply",
  surfaceId: VIBE64_SURFACE_ID,
  writeMethod: "POST"
});
const onboarding = computed(() => resource.data.value?.ok === true ? resource.data.value : null);
const state = computed(() => onboarding.value?.inspection?.state || "");
const environmentSetup = computed(() => onboarding.value?.environmentSetup);
// While Update owns the session, its Update notice is the one repair offered.
const updateFirst = computed(() => onboarding.value?.updateFirst || null);
const loadError = computed(() => vibe64ResourceResponseError(resource.data.value) || resource.loadError.value);
const showPreview = computed(() => {
  if (props.archived || onboarding.value?.available === false || loadError.value) return true;
  return onboarding.value !== null && state.value !== "new" && state.value !== "adoption";
});
/** @type {import("@/lib/vibe64AssistantHost.js").ShellSlot<typeof displayedPreview>} */
const colleaguePreview = inject(VIBE64_COLLEAGUE_PREVIEW_KEY);
const displayedPreview = {
  get projectSlug() { return projectSlug.value; },
  get sessionId() { return props.sessionId; },
  get screen() {
    if (showPreview.value) return !props.archived && (loadError.value || state.value === "attention")
      ? "outputs-with-setup-warning" : "outputs";
    if (state.value === "adoption") return "existing-project-setup";
    if (state.value === "new") return "new-project-setup";
    return "checking-project-setup";
  }
};
watchEffect(() => {
  if (props.active) colleaguePreview.value = displayedPreview;
  else if (colleaguePreview.value === displayedPreview) colleaguePreview.value = null;
});
onBeforeUnmount(() => {
  if (colleaguePreview.value === displayedPreview) colleaguePreview.value = null;
});
const pending = computed(() => Boolean(applying.value || aiTasks.starting));
const starterDisabled = computed(() => pending.value || props.busy || !enabled.value);
const askDisabled = computed(() => pending.value || !enabled.value || !props.canAsk);
const groups = computed(() => {
  const grouped = new Map();
  for (const template of onboarding.value?.templates || []) {
    if (!grouped.has(template.technology)) grouped.set(template.technology, []);
    grouped.get(template.technology).push(template);
  }
  return [...grouped].map(([technology, templates]) => ({ technology, templates, label: technologyLabel(technology, templates) }));
});
const groupsHaveMultipleSources = computed(() => new Set((onboarding.value?.templates || []).map(({ namespace }) => namespace)).size > 1);

// Catalogue names read "<Technology> · <variant>"; a shared prefix is the
// technology's display name, otherwise the catalogue identifier is shown.
function technologyLabel(technology, templates) {
  const prefixes = new Set(templates.map(({ name = "" }) => name.includes(" · ") ? name.split(" · ")[0].trim() : ""));
  const [prefix] = prefixes;
  return prefixes.size === 1 && prefix ? prefix : technology;
}

async function apply(template) {
  if (starterDisabled.value) return;
  const sessionId = props.sessionId;
  applying.value = template.id;
  try {
    try {
      await command.run({ sessionId, templateId: template.id });
    } catch {
      // The command already reports this failure through shared action feedback.
      return;
    }
    if (disposed || props.sessionId !== sessionId || !enabled.value) return;
    await resource.reload();
  } finally {
    applying.value = "";
  }
}

// Starting, adopting or inspecting the project is an AI task too; its window holds the conversation.
function ask(mode, event) {
  if (askDisabled.value) return;
  void aiTasks.start("project-setup", /** @type {HTMLElement} */ (event.currentTarget), { mode, purpose: purpose.value });
}

// A finished setup task changed the project: read its setup again.
watch(() => aiTasks.task?.kind === "project-setup" && aiTasks.task.phase === AI_TASK_PHASES.DONE, (done) => {
  if (done) void resource.reload();
});

watch(() => props.sessionId, () => { purpose.value = ""; });
watch(() => props.busy, (busy, previous) => {
  if (previous && !busy && enabled.value) void resource.reload();
});
</script>

<style scoped>
.project-preview { display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0; }
.project-preview__output { flex: 1; min-height: 0; }
.project-preview__warning { flex: 0 0 auto; max-height: 35%; overflow-y: auto; overflow-wrap: anywhere; }
.project-preview__warning p { margin: .25rem 0; }
.project-preview__warning-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .5rem; margin-top: .25rem; }
.project-preview__warning-actions button:disabled { opacity: .6; }
.project-onboarding { width: min(100%, 52rem); margin: auto; padding: clamp(1rem, 3vw, 2.5rem); overflow-y: auto; }
.project-onboarding h2 { font-size: 1.6rem; line-height: 1.25; margin-bottom: 1rem; }
.project-onboarding p { margin-bottom: 1.25rem; line-height: 1.6; }
.project-onboarding__eyebrow { font-size: .8rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; opacity: .65; }
.project-onboarding__group { margin-block: 1.5rem; }
.project-onboarding__group h3 { margin-bottom: .75rem; }
.project-onboarding__choices { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: 1rem; }
.project-onboarding__choice { display: flex; flex-direction: column; gap: .7rem; text-align: left; padding: 1.25rem; border: 1px solid rgba(var(--v-theme-on-surface), .16); border-radius: 1rem; background: rgb(var(--v-theme-surface)); color: inherit; }
.project-onboarding__choice:not(:disabled):hover { border-color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .05); }
.project-onboarding__choice:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 3px; }
.project-onboarding__choice:disabled { opacity: .55; }
.project-onboarding__choice span { font-size: .9rem; line-height: 1.5; }
.project-onboarding__choose { margin-top: auto; padding-top: .5rem; color: rgb(var(--v-theme-primary)); font-weight: 600; }
.project-onboarding__actions { display: flex; flex-wrap: wrap; gap: .75rem; }
</style>
