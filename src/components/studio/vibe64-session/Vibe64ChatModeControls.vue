<script setup>
import { computed, ref, watch } from "vue";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { ModelRoutingForm } from "@local/vibe64-accounts/client";
import { ASSISTANT_FIX_MODE, ASSISTANT_MODES, assistantModeLabel, assistantRoutingAutomation, assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { ASSISTANT_FINISHING_DEFAULTS, AUTO_SAVE_SETTING, FULL_TEST_SUITE_SETTING, WORK_IN_PARALLEL_SETTING } from "@local/vibe64-runtime/shared/assistantFinishing";
import { vibe64SessionPath, VIBE64_SESSIONS_API_SUFFIX, VIBE64_SURFACE_ID } from "@/lib/vibe64SessionRequestConfig.js";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";
import { vibe64RealtimeOriginPayload } from "@/lib/vibe64BrowserTabOrigin.js";
import { vibe64AssistantSelectionLabel } from "@local/vibe64-runtime/shared";
import { requestVibe64AccountConnectionsDialog } from "@/lib/vibe64AccountConnectionsDialog.js";

const props = defineProps({
  session: { type: Object, default: null },
  goal: { type: Object, default: null },
  sessionsApiPath: { type: [String, Object, Function], default: "" },
  purposes: { type: Object, default: null },
  // readable-check: allow collaborator-prop - optional operation: an AI task chat saves its routing through its conversation; main chat has none and saves through the session's command
  savePreferences: { type: /** @type {import("vue").PropType<((preferences: Record<string, any>) => Promise<Record<string, any>>) | null>} */ (Function), default: null },
  requiredMode: { type: String, default: "" },
  temporary: Boolean,
  disabled: Boolean,
  active: Boolean,
  connecting: Boolean,
  canConfigure: Boolean,
  loading: Boolean,
  loadError: { type: String, default: "" }
});
const emit = defineEmits(["saved", "reload", "custom"]);
const preferences = computed(() => assistantRoutingFromMetadata(props.session?.metadata));
const mode = ref("");
// Automatically save changes follows the shared default unless this chat changed it.
const autoSave = ref(ASSISTANT_FINISHING_DEFAULTS.autoSave);
// Work in parallel too: on unless this chat turned it off.
const workInParallel = ref(ASSISTANT_FINISHING_DEFAULTS.workInParallel);
// Run full test suite after plan too: on unless this chat turned it off.
const fullTestSuite = ref(ASSISTANT_FINISHING_DEFAULTS.fullTestSuite);
// What the switch's help line, mode label and off confirmation say.
const autoSaveText = {
  on: "Automatic save on", offTitle: "Turn off automatic save?", offAction: "Turn off automatic save",
  what: "Automatic save runs Save once a request's work is finished; for a plan, once its Review and Deslop completes it.",
  lost: "Without it, finished work stays only in this session until you choose Save.",
  after: "Archiving a session never saves its work."
};
// What Run full test suite after plan's help line and its off confirmation say, in automatic save's shape: when the
// suite runs, and, off, what runs instead (the host's runner's runQuickCheck, in the workspace: the owner, 9 Dec 2026),
// with an example and its time, and what happens without a quick check (the plan is Done at once), never "where the
// host has one", which told the person nothing they could check.
const QUICK_CHECK_WHEN_OFF = "Off, Vibe64 runs only the project's quick check, in the workspace before saving: jskit check in a " +
  "JSKIT project, a few seconds. Without a quick check, the plan is Done straight away.";
const fullTestSuiteText = {
  help: "After a plan's Review and Deslop, Vibe64 runs the project's full test suite once, before the plan is Done. " +
    QUICK_CHECK_WHEN_OFF,
  offTitle: "Turn off the full test suite after plans?", offAction: "Turn off the full test suite",
  what: "Once a plan's Review and Deslop completes it, Vibe64 runs the project's full test suite once before the plan is Done.",
  lost: "Without it, a plan is Done and saved without the full suite proving it.",
  after: QUICK_CHECK_WHEN_OFF
};
const offConfirmTexts = { autoSave: autoSaveText, fullTestSuite: fullTestSuiteText };
// The switch whose off position the one dialog is confirming ("" while it is closed), and the text it shows; the
// text stays while the dialog closes.
const offConfirm = ref("");
const offConfirmText = ref(autoSaveText);
const modelOverride = ref(null);
const saving = ref(false);
const saveError = ref("");
const detailsOpen = ref(false);
const modeMenu = ref(null);
const routingOpen = ref(false);
// The Models dialog's team key and other-tool steps live in AI setup.
function openAccountConnections(request) {
  routingOpen.value = false;
  requestVibe64AccountConnectionsDialog(request);
}
const routingFocusRole = ref("");
const routingSaving = ref(false);
const modeIcons = { custom: "$tune", senior: "$workspacePremium", junior: "$person", auto: "$autoFix", fix: "$build" };
// Temporary chats add Fix it with AI; modes reserved for the owner are not listed.
const modes = computed(() => (props.temporary ? [...ASSISTANT_MODES.filter(({ id }) => id !== "auto"), ASSISTANT_FIX_MODE] : ASSISTANT_MODES)
  .filter(({ id }) => (!props.requiredMode || id === "custom" || id === props.requiredMode) && !decisions.value[id]?.approvalRequired));
const modeLabel = computed(() => assistantModeLabel(mode.value));
const decisions = computed(() => props.purposes || {});
const hasGoal = computed(() => Boolean(props.goal && !["completed", "complete"].includes(props.goal.status)));
// Main chat's mode, settings and model are the owner's; the server refuses a
// team member's change outside their own lesson.
const ownerOnly = computed(() => !props.temporary && decisions.value.senior?.approvalRequired === true);
// Main chat's Automatically save changes applies in every mode; temporary chats and
// lessons have none (a lesson teaches Save).
const finishingShown = computed(() => !props.temporary && props.session?.purpose !== "learning" &&
  Boolean(mode.value) && mode.value !== "fix");
const switchesAvailable = computed(() => finishingShown.value && !ownerOnly.value && !hasGoal.value);
// A temporary chat saves no finishing choice.
const updatedPreferences = computed(() => ({ mode: mode.value,
  ...(props.temporary ? {} : { autoSave: autoSave.value, workInParallel: workInParallel.value, fullTestSuite: fullTestSuite.value }),
  ...(modelOverride.value ? { override: modelOverride.value } : {}) }));
watch(preferences, (value) => {
  mode.value = value?.mode || ""; modelOverride.value = value?.override || null;
  ({ autoSave: autoSave.value, workInParallel: workInParallel.value, fullTestSuite: fullTestSuite.value } =
    assistantRoutingAutomation(value));
}, { immediate: true });
function roleLabel(role) {
  if (role === "custom" && preferences.value?.mode !== "custom") return "Choose a model and thinking level.";
  const decision = decisions.value[role === "router" ? "request_routing" : role];
  if (decision && !decision.available) return decision.message || "Unavailable";
  const selection = decision?.effectiveSelection;
  if (!selection) return canConfigureMessage();
  return vibe64AssistantSelectionLabel(selection);
}
function canConfigureMessage() {
  return props.canConfigure ? "Choose a model in Models." : "Ask the owner to configure this mode.";
}

const autoDescription = computed(() => decisions.value.auto?.available === false
  ? decisions.value.auto.message : `Senior for plans and reviews; Junior otherwise · Router: ${roleLabel("router")}`);
const description = computed(() => {
  if (!mode.value) return props.session?.assistantSelection ? `Current model · ${vibe64AssistantSelectionLabel(props.session.assistantSelection)}` : "Choose an assistant";
  if (mode.value === "auto") return autoDescription.value;
  const selectedOverride = preferences.value?.mode === mode.value && preferences.value.override;
  return selectedOverride && !decisions.value[mode.value] ? `${vibe64AssistantSelectionLabel(selectedOverride)} · custom` : roleLabel(mode.value);
});
// One sentence per part: a description may already end with a period.
const triggerLabel = computed(() => [`Chat mode${modeLabel.value ? `: ${modeLabel.value}` : ''}`, description.value,
  autoSave.value && switchesAvailable.value && autoSaveText.on
].filter(Boolean).map(part => part.replace(/\.$/u, '')).join('. '));
const switchesDescription = computed(() => {
  if (hasGoal.value) return "Auto and Chat settings apply after the current goal finishes.";
  return "";
});
const command = useCommand({
  access: "never", apiSuffix: VIBE64_SESSIONS_API_SUFFIX, placementSource: "vibe64.sessions.assistant-selection.update",
  buildCommandOptions: () => ({ method: "PATCH", path: vibe64SessionPath(readRefOrGetterValue(props.sessionsApiPath), props.session.sessionId, "/assistant-selection") }),
  buildRawPayload: () => vibe64RealtimeOriginPayload({ assistantRouting: updatedPreferences.value }),
  onRunSuccess: (result) => { if (result?.ok === false) throw new Error(result.error || "Chat mode could not be saved."); },
  fallbackRunError: "Chat mode could not be saved.", suppressSuccessMessage: true,
  ownershipFilter: ROUTE_VISIBILITY_PUBLIC, surfaceId: VIBE64_SURFACE_ID, writeMethod: "PATCH"
});
function openCustom() {
  if (props.disabled || saving.value || ownerOnly.value) return;
  detailsOpen.value = false;
  emit("custom", modeMenu.value?.activatorEl);
}
/**
 * Saves the chat's mode and any changed switch; a failed save puts both back.
 * @param {string} [nextMode]
 * @param {{ autoSave?: boolean, workInParallel?: boolean, fullTestSuite?: boolean }} [changes]
 */
async function save(nextMode = mode.value, changes = {}) {
  if (saving.value || props.disabled || !modes.value.some(({ id }) => id === nextMode) || nextMode === "auto" && props.temporary) return;
  const previous = { mode: mode.value, autoSave: autoSave.value, workInParallel: workInParallel.value, fullTestSuite: fullTestSuite.value,
    override: modelOverride.value };
  if (nextMode !== mode.value) modelOverride.value = null;
  mode.value = nextMode;
  autoSave.value = !props.temporary && (changes.autoSave ?? autoSave.value);
  workInParallel.value = changes.workInParallel ?? workInParallel.value;
  fullTestSuite.value = changes.fullTestSuite ?? fullTestSuite.value;
  saving.value = true;
  saveError.value = "";
  try {
    const result = props.savePreferences ? await props.savePreferences(updatedPreferences.value) : await command.run();
    if (result?.ok === false) throw new Error(result.error || "Chat mode could not be saved.");
    emit("saved");
  }
  catch (error) {
    mode.value = previous.mode;
    autoSave.value = previous.autoSave;
    workInParallel.value = previous.workInParallel;
    fullTestSuite.value = previous.fullTestSuite;
    modelOverride.value = previous.override;
    saveError.value = error.message || "Chat mode could not be saved.";
  }
  finally { saving.value = false; }
}
// While its off position is being confirmed a switch shows off; Cancel moves it
// back, so the switch always matches what is saved.
const shownAutoSave = computed(() => autoSave.value && offConfirm.value !== "autoSave");
const shownFullTestSuite = computed(() => fullTestSuite.value && offConfirm.value !== "fullTestSuite");
/**
 * Turning automatic save or Run full test suite after plan off is confirmed first, naming what is lost; Cancel
 * leaves it on. Turning one on saves at once.
 * @param {"autoSave" | "fullTestSuite"} setting
 * @param {boolean} enabled
 */
function changeSetting(setting, enabled) {
  if (enabled) return save(mode.value, { [setting]: true });
  offConfirmText.value = offConfirmTexts[setting];
  offConfirm.value = setting;
}
function confirmOff() {
  const setting = offConfirm.value;
  offConfirm.value = "";
  return save(mode.value, { [setting]: false });
}
function configure() {
  if (!props.canConfigure) return;
  routingFocusRole.value = "";
  detailsOpen.value = false;
  routingOpen.value = true;
}
</script>

<template>
  <v-menu ref="modeMenu" v-model="detailsOpen" :close-on-content-click="false" location="top start" :width="344" max-width="calc(100vw - 24px)">
    <template #activator="{ props: activatorProps }">
      <v-btn
        v-bind="activatorProps" class="chat-modes__trigger" variant="text" size="small"
        :icon="modeIcons[mode] || '$tune'" :aria-label="triggerLabel" :title="triggerLabel"
        :aria-busy="saving ? 'true' : undefined"
      />
    </template>
    <v-card class="chat-modes__details" rounded="lg">
      <div class="d-flex align-center justify-space-between px-4">
        <strong>Chat mode</strong>
        <div class="d-flex">
          <v-btn
            v-if="canConfigure"
            icon="$settings" variant="text"
            aria-label="Models" title="Models" @click="configure"
          />
          <v-btn icon="$close" variant="text" aria-label="Close chat mode" title="Close" @click="detailsOpen = false" />
        </div>
      </div>
      <div class="chat-modes__details-body">
        <p v-if="connecting || active || saving || !mode" class="text-body-small px-4 pb-2" role="status">{{ connecting ? 'Connecting assistant…' : saving ? 'Saving mode…' : active ? 'For your next request' : description }}</p>
        <v-alert v-if="saveError" type="error" variant="tonal" density="compact" class="mx-3 mb-2">{{ saveError }}</v-alert>
        <p v-if="ownerOnly" class="text-body-small px-4 pb-2" role="status">Main chat runs on the owner's AI. Only the owner can change its chat mode, Chat settings or model.</p>
        <p v-if="hasGoal" class="text-body-small px-4 pb-2" role="status">Model and Senior/Junior changes apply to the next goal turn. Another tool or Auto applies after this goal finishes.</p>
        <v-list :lines="false" class="py-0">
          <v-list-item
            :title="requiredMode ? 'Choose model' : 'Custom'" :prepend-icon="modeIcons.custom" :active="mode === 'custom'" role="button"
            :aria-pressed="mode === 'custom'" :disabled="disabled || saving || ownerOnly" color="primary" min-height="60"
            @click="openCustom"
          >
            <template #subtitle><span class="chat-modes__model">{{ mode === 'custom' ? description : roleLabel('custom') }}</span></template>
            <template #append><v-icon v-if="mode === 'custom'" icon="$check" size="18" aria-label="Selected" /></template>
          </v-list-item>
        </v-list>
        <v-alert v-if="loadError" type="error" variant="tonal" density="compact" class="mx-3 mb-2">{{ loadError }} <v-btn variant="text" @click="emit('reload')">Retry</v-btn></v-alert>
        <v-skeleton-loader v-else-if="loading" :type="`list-item-two-line@${modes.length - 1}`" />
        <template v-else>
          <v-list aria-label="Choose chat mode" :lines="false" class="py-0">
            <v-list-item
              v-for="choice in modes.filter(({ id }) => id !== 'custom')" :key="choice.id"
              :title="choice.label" :prepend-icon="modeIcons[choice.id]"
              :active="mode === choice.id" :aria-pressed="mode === choice.id" role="button"
              :disabled="disabled || saving || decisions[choice.id]?.available !== true" color="primary" min-height="60"
              :aria-disabled="disabled || saving || decisions[choice.id]?.available !== true ? 'true' : undefined"
              @click="save(choice.id)"
            >
              <template #subtitle>
                <span class="chat-modes__model">{{ mode === choice.id ? description : choice.id === 'auto' ? autoDescription : roleLabel(choice.id) }}</span>
              </template>
              <template #append>
                <v-icon v-if="mode === choice.id" icon="$check" size="18" aria-label="Selected" />
              </template>
            </v-list-item>
          </v-list>
          <div class="px-4 pb-3">
            <p v-if="requiredMode" class="text-body-small">Repair chats use Fix it with AI, or a model you choose. Model changes apply to the next turn.</p>
            <template v-if="finishingShown">
              <p class="text-body-small font-weight-bold">Chat settings</p>
              <!-- Comfortable switches: a 48px row whose label toggles it, Material 3's touch target, with the same switch
                   drawn (compact made the row 40px, 9 Dec 2026). -->
              <v-switch
                :model-value="shownAutoSave" :disabled="disabled || saving || connecting || !switchesAvailable"
                :label="AUTO_SAVE_SETTING" hide-details color="primary" density="comfortable" @update:model-value="changeSetting('autoSave', $event)"
              />
              <p class="text-body-small">Saves once a request's work is finished. A plan's work is finished once its Review and Deslop completes it.</p>
              <v-switch
                :model-value="workInParallel" :disabled="disabled || saving || connecting || !switchesAvailable"
                :label="WORK_IN_PARALLEL_SETTING" hide-details color="primary" density="comfortable" @update:model-value="save(mode, { workInParallel: $event })"
              />
              <p class="text-body-small">
                Each request asks the AI to split all its work into the smallest independent pieces, one helper or subagent
                each, without compromising quality. For your next request: a running turn keeps what it started with.
              </p>
              <v-switch
                :model-value="shownFullTestSuite" :disabled="disabled || saving || connecting || !switchesAvailable"
                :label="FULL_TEST_SUITE_SETTING" hide-details color="primary" density="comfortable" @update:model-value="changeSetting('fullTestSuite', $event)"
              />
              <p class="text-body-small">{{ fullTestSuiteText.help }}</p>
              <p v-if="switchesDescription" class="text-body-small">{{ switchesDescription }}</p>
            </template>
          </div>
        </template>
        <div class="px-4 pb-3"><slot :close="() => { detailsOpen = false; }" /></div>
      </div>
    </v-card>
    <!-- Inside the menu, so Vuetify counts it as the menu's child overlay: clicking in it leaves Chat mode open. -->
    <v-dialog :model-value="Boolean(offConfirm)" max-width="30rem" aria-labelledby="chat-modes-off-title" @update:model-value="offConfirm = $event ? offConfirm : ''">
      <v-card>
        <v-card-title id="chat-modes-off-title" class="text-wrap">{{ offConfirmText.offTitle }}</v-card-title>
        <v-card-text>
          <p class="mb-3">{{ offConfirmText.what }}</p>
          <p class="mb-3"><strong>{{ offConfirmText.lost }}</strong> {{ offConfirmText.after }}</p>
          <p>Cancel keeps it on.</p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="flat" color="primary" autofocus @click="offConfirm = ''">Cancel</v-btn>
          <v-btn variant="text" color="error" @click="confirmOff">{{ offConfirmText.offAction }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-menu>
  <v-dialog v-if="canConfigure" v-model="routingOpen" max-width="38rem" :persistent="routingSaving" scrollable aria-label="Models" @after-enter="routingFocusRole = decisions.auto?.missingRoles?.[0] || ''" @after-leave="modeMenu?.activatorEl?.focus()">
    <v-card>
      <v-card-text>
        <ModelRoutingForm
          v-if="routingOpen" :focus-role="routingFocusRole" @busy="routingSaving = $event" @close="routingOpen = false" @saved="routingSaving = false; routingOpen = false"
          @add-team-key="openAccountConnections({ providerId: 'ai', section: 'team' })" @connect-provider="openAccountConnections({ providerId: $event })"
        />
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.chat-modes__trigger { flex-shrink: 0; }
.chat-modes__details { display: flex; flex-direction: column; max-height: min(560px, 75dvh); }
.chat-modes__details-body { overflow-y: auto; min-height: 0; }
.chat-modes__model { white-space: normal; overflow-wrap: anywhere; }
</style>
