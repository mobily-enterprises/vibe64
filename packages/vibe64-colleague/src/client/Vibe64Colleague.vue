<script setup>
import { useVibe64Voice } from "@local/vibe64-voice/client";
import { ConversationDialog, VoiceConversationControls, VoiceConversationSettings, useVoiceLauncher } from "@jskit-ai/assistant-voice/client";
import { useDisplay } from "vuetify";
import { VNavigationDrawer } from "vuetify/components";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { useRealtimeEvent, useRealtimeSocket } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { VIBE64_TRAINING_LEARNER_CHANGED_EVENT } from "@local/vibe64-training/shared/learner-events";
import { LOCAL_ASSISTANT_VIEWER, VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_COLLEAGUE_LAUNCHER_KEY, VIBE64_COLLEAGUE_VIEW_KEY, VIBE64_LEARNING_KEY, VIBE64_PAGE_ACTIVITY_KEY } from "/src/lib/vibe64AssistantHost.js";
import { AssistantConversationElement, AssistantConversationStatus, AssistantPromptInput, AssistantTranscript } from "@jskit-ai/assistant-core/client/conversation";
import { useShellWebErrorRuntime } from "@jskit-ai/shell-web/client/error";
import Vibe64SessionAssistantMenu from "/src/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue";
import Vibe64SecureRequests from "/src/components/studio/Vibe64SecureRequests.vue";
import { AiOnboardingNudge, requestVibe64AiOnboarding } from "@local/vibe64-accounts/client";
import { useVibe64ColleagueModel } from "/src/lib/vibe64ColleagueModelBridge.js";
import { createColleagueFocusBinding } from "./colleagueFocusBinding.js";
import { createColleagueNavigation, navigateColleagueBrowser } from "./colleagueNavigation.js";
import { watchColleagueLearningRequests } from "./colleagueLearningRequests.js";
import { createColleagueModel } from "./colleagueModel.js";
import { HISTORY_UNCONFIRMED_DELIVERY_NOTE, composerNotice, historyConversationLabel } from "./colleagueText.js";
import { isColleagueBinding, useColleagueConversation } from "./useColleagueConversation.js";
import { useColleagueFreshStart } from "./useColleagueFreshStart.js";
import { useColleagueHistory } from "./useColleagueHistory.js";
import { useColleagueLearning } from "./useColleagueLearning.js";
import { useColleagueTeachMe } from "./useColleagueTeachMe.js";
import { useColleagueWatchesAndOperations } from "./useColleagueWatchesAndOperations.js";
import ColleagueFreshDialog from "./ColleagueFreshDialog.vue";
import ColleagueOperationsDialog from "./ColleagueOperationsDialog.vue";
import ColleagueWatchesDialog from "./ColleagueWatchesDialog.vue";
import { pageRandomUUID } from "@local/vibe64-core/shared/pageRandomUUID";

const props = defineProps({
  name: { type: String, default: "Colleague" },
  holdToTalk: Boolean,
  request: { type: /** @type {import("vue").PropType<(url: string, options: object) => Promise<any>>} */ (Function), required: true },
  navigate: { type: /** @type {import("vue").PropType<import("./colleagueNavigation.js").ColleagueNavigator>} */ (Function), required: true },
  focus: { type: Object, default: () => ({}) }
});
const emit = defineEmits(["message-submit", "voice-visual"]);
const open = ref(false);
const { xs } = useDisplay();
const voice = useVibe64Voice();
const inlineVoice = computed(() => voice.controller.state.binding?.presentation === "inline"
  && !isColleagueBinding(voice.controller.state.binding)
  && !voice.controller.state.nextTarget);
const shown = computed(() => open.value || Boolean(voice.controller.state.visible && !inlineVoice.value));
const minimizedVoice = computed(() => Boolean(voice.controller.state.session && !shown.value && !inlineVoice.value));
const listeningVoice = computed(() => Boolean(minimizedVoice.value && voice.controller.state.session.voice.listening.value && !voice.controller.state.session.microphoneMuted.value));
/** @type {import("/src/lib/vibe64AssistantHost.js").AssistantViewerSource} */
const viewer = inject(VIBE64_ASSISTANT_VIEWER_KEY, LOCAL_ASSISTANT_VIEWER);
const voiceTranscript = ref(null);
/** @type {import("/src/lib/vibe64AssistantHost.js").ShellSlot<any>} */
const companionView = inject(VIBE64_COLLEAGUE_VIEW_KEY);
/**
 * Opening Colleague is page activity a lesson's do beat can wait for.
 * @type {import("/src/types.js").PageActivity}
 */
const pageActivity = inject(VIBE64_PAGE_ACTIVITY_KEY);
watch(shown, (value, was) => {
  if (value !== was) pageActivity.report(value ? "colleague-opened" : "colleague-minimised", { projectSlug: props.focus?.projectSlug });
});
/** @type {import("/src/types.js").Vibe64Learning} The shared Learning controller (L and Courses). */
const learning = inject(VIBE64_LEARNING_KEY);
const learningController = computed(() => learning);
const { learningStep, stepButton, showLearningStep, leaveForLearning } = useColleagueLearning({
  learningController, xs, shown, toggleConversation, reopenConversation, reportFailure
});
/** Shows Colleague again, revealing its own voice chat when one holds the conversation. */
function reopenConversation() {
  if (shown.value) return;
  if (voice.controller.state.session && !inlineVoice.value && !staleVoice.value) voice.controller.reveal();
  else open.value = true;
}
const { holding: holdingAvatar, pointerDown: startAvatarPress, pointerUp: endAvatarPress,
  cancel: cancelAvatarPress, click: avatarClick } = useVoiceLauncher({
  open: () => openVoice(), enabled: () => props.holdToTalk && !shown.value && !voice.controller.state.session, onError: reportFailure
});
async function toggleConversation() {
  const opening = !shown.value;
  if (shown.value) {
    voice.controller.minimize();
    open.value = false;
    launcher.value?.$el?.focus();
  } else if (voice.controller.state.session && !inlineVoice.value && !staleVoice.value) voice.controller.reveal();
  else {
    open.value = true;
    await openVoice();
  }
  if (opening && bodyVisible.value) await focusConversationComposer();
}
// A link the person follows opens a file or a page: a plain click on a link
// that is not a place in the conversation (#…). A modified or new-tab click
// leaves everything open.
function followsLink({ event, href }) {
  return !href.startsWith("#") && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
}
// A phone shows one surface: a link followed from the conversation shows what it opens.
function followLink(link) {
  if (xs.value && shown.value && followsLink(link)) toggleConversation().catch(reportFailure);
}
// Previous conversations cover the page at every width: a link followed in one
// hides them, keeping that conversation for the history button, and on a phone
// the conversation under them gives way too.
function followHistoryLink(link) {
  if (!followsLink(link)) return;
  hideHistory();
  followLink(link);
}
async function closeText() {
  try {
    if (voice.controller.state.session) await voice.controller.end({ discard: true });
    open.value = false;
    launcher.value?.$el?.focus();
  } catch (error) { reportFailure(error); }
}
/** @type {import("/src/lib/vibe64AssistantHost.js").ShellSlot<HTMLElement>} */
const launcherTarget = inject(VIBE64_COLLEAGUE_LAUNCHER_KEY);
const launcher = ref(null);
const composerInput = ref(null);
async function focusConversationComposer() {
  await nextTick();
  composerInput.value?.focus({ preventScroll: true });
}
const panelTarget = ref(null);
const desktopPanelTarget = ref(null);
const conversationTarget = computed(() => xs.value ? panelTarget.value : desktopPanelTarget.value);
const voicePanelTarget = ref(null);
const voiceToolsTarget = ref(null);
const voiceFeedbackTarget = ref(null);
// The face starts as the person last left it; only Minimise and Show change it.
const avatarVisible = computed(() => voice.avatarVisibleFor("colleague") ?? null);
const avatarSize = computed({
  get: () => avatarVisible.value === false ? "hidden" : "compact",
  set: size => voice.setAvatarVisible("colleague", size !== "hidden")
});
const product = ref({ conversationId: "", error: "" });
const productError = ref("");
const pointerNotice = ref("");
const actorKey = computed(() => viewer?.value?.actorKey || viewer?.actorKey || "");
const feedback = useShellWebErrorRuntime();
const watchButton = ref(null);
const operationButton = ref(null);
const modelMenu = ref(false);
const modelButton = ref(null);
const sendButton = ref(null);
const clientId = pageRandomUUID();
let mounted = true;
const isMounted = () => mounted;

function reportFailure(error) {
  const message = String(error?.message || error || "Colleague could not complete this request.");
  feedback.report({ source: "vibe64.colleague", intent: "action-feedback", severity: "error", message,
    dedupeKey: `vibe64.colleague:${message}`, dedupeWindowMs: 1000 });
}

async function requestColleague(suffix = "", options = {}) {
  const result = await props.request(`/api/vibe64/colleague${suffix}`, options);
  if (result?.ok === false) throw new Error(result.error || result.errors?.[0]?.message || "Colleague could not complete this request.");
  return result;
}
const colleagueNavigation = createColleagueNavigation({
  scope: () => ({ mounted, actorKey: actorKey.value, clientId }),
  navigate: command => navigateColleagueBrowser(command, { learning, companionView, navigate: props.navigate }),
  beforeNavigate(command) {
    // A phone shows one surface: reveal Courses, the Lesson pane, the app or the guide ring.
    if (xs.value && shown.value && typeof command.learning?.open === "boolean") return leaveForLearning();
    if (xs.value && shown.value && command.learning) return toggleConversation();
    if (xs.value && shown.value && command.guide) return toggleConversation();
  },
  acknowledge: body => requestColleague("/navigation/ack", { method: "POST", body }),
  error: productError
});
const handleNavigation = colleagueNavigation.handle;
const realtimeSocket = useRealtimeSocket();
const { conversation, working, voiceSession, staleVoice, voicePreview, bodyVisible, adapter, draft, sending, connectionError,
  turnError, nextRevision, apply, refresh, sendMessage, waitForConversation, openVoice, submit, stop, saveSelection, selectModel
} = useColleagueConversation({
  request: (url, options) => props.request(url, options), requestColleague, clientId, actorKey, socket: realtimeSocket, voice, open,
  voiceTranscript, voicePanelTarget, product, productError, pointerNotice, handleNavigation,
  readName: () => props.name, readFocus: () => props.focus,
  readFreshOperation: () => freshOperation.value, readFreshBusy: () => freshBusy.value,
  onMessageSubmit: messageId => emit("message-submit", messageId), onVoiceVisual: visual => emit("voice-visual", visual),
  isMounted, reportFailure, openLink: followLink
});
/** What the composer says about a failure: the turn's, a refused read in the server's words, or a dropped connection. */
const notice = computed(() => composerNotice({ turnError: turnError.value, productError: productError.value,
  connectionError: connectionError.value, conversationError: adapter.value.conversation.error }));
// A screen reader reads the launcher's name, never what is inside it: the launcher says it is working in its
// description, so its name (Open, Minimize, Reopen …) stays the one people and voice commands use.
const workingDescriptionId = `vibe64-colleague-working-${useId()}`;
// While a switch away from Colleague's voice waits for its answer, the voice
// host's one window shows this conversation with that choice, so Colleague's own
// drawer and dialog stay closed until Stay here or the switch answers it.
const frameOpen = computed(() => bodyVisible.value
  && !(voice.controller.state.nextTarget && isColleagueBinding(voice.controller.state.binding)));
// The side drawer shows the Colleague beside the page; a phone shows it in a dialog instead. Closed, the drawer stays in
// the page past the right edge, so it is inert: its off-screen buttons can't be focused, clicked or read.
const drawerOpen = computed(() => frameOpen.value && !xs.value);
// A shown Colleague stays shown and its voice controls follow to the new thread.
watch(() => conversation.runtime.value?.identity.conversationId, (id, previous) => {
  if (!id || !previous || !staleVoice.value || !voice.controller.state.visible) return;
  waitForConversation().then(() => staleVoice.value && openVoice()).catch(reportFailure);
});
const { historyOpen, historyLoading, historyError, historyConversations, historyHasMore, historyId, historyPages,
  historyUnconfirmed, historyUnconfirmedDelivery, historyTurns, historyPagination, closeHistory, hideHistory, loadHistory,
  readHistoryPage, reopenHistory
} = useColleagueHistory({ actorKey, requestColleague, isMounted });
const { freshConfirm, freshBusy, freshError, freshOperation, freshBlocked, showFreshConfirmation, closeFreshConfirmation, startFresh } =
  useColleagueFreshStart({ conversation, voice, voiceSession, voiceTranscript, actorKey, product, productError, pointerNotice, open,
    working, sending, isMounted, nextRevision, requestColleague, apply, openVoice, closeHistory, reportFailure });
realtimeSocket.on("connect", refresh);
// The server picks the thread from the mode and the current lesson.
useRealtimeEvent({
  event: VIBE64_TRAINING_LEARNER_CHANGED_EVENT,
  matches: ({ payload } = {}) => ["learning-mode", "lesson"].includes(payload?.reason),
  onEvent: () => { void refresh(); }
});
// Teach me on a step: reveal this conversation (voice stays as it is) and send
// the step's fixed message through the ordinary send with the current browser focus.
const { teachNeedsModel, revealForLearning } = useColleagueTeachMe({ product, refresh, reopenConversation, waitForConversation,
  bodyVisible, focusConversationComposer });
const stopLearningRequests = watchColleagueLearningRequests({ learning: learningController.value, actorKey: () => actorKey.value,
  reveal: revealForLearning, report: reportFailure,
  send: async message => sendMessage(message, { focus: { ...props.focus } }) });
onBeforeUnmount(stopLearningRequests);
// AI onboarding reads and switches this Colleague's model through the bridge.
const colleagueModel = createColleagueModel({ product, productError, refresh, requestColleague, saveSelection, waitForConversation,
  sendMessage, reopenConversation, focusConversationComposer, readFocus: () => props.focus });
const colleagueModels = useVibe64ColleagueModel();
let unregisterModel = null;
const { watchDetails, operationDetails, changingWatches, watches, operations, assignments, watchControlCount, changeWatch,
  openOperationTarget, prepareOperationRecovery } = useColleagueWatchesAndOperations({ product, draft, requestColleague, refresh, reportFailure,
  navigate: target => props.navigate(target) });
watch(open, value => { if (value) void refresh(); });
watch(actorKey, () => {
  nextRevision();
  freshOperation.value = null;
  freshConfirm.value = false;
  freshBusy.value = false;
  freshError.value = "";
  closeHistory();
  watchDetails.value = false;
  product.value = { conversationId: "", error: "" };
  productError.value = "";
  pointerNotice.value = "";
  colleagueNavigation.reset();
  voiceTranscript.value = null;
  void refresh();
}, { flush: "sync" });
const focusBinding = createColleagueFocusBinding({ socket: realtimeSocket,
  readFocus: () => ({ clientId, focus: props.focus }),
  onError: message => { if (mounted) productError.value = message; }
});
watch([actorKey, () => props.focus], ([actor], [previousActor]) => {
  if (previousActor !== undefined && actor !== previousActor) focusBinding.release();
  focusBinding.update();
}, { deep: true, immediate: true });
onMounted(() => {
  voice.launcher.value = launcher.value?.$el;
  void refresh();
  unregisterModel = colleagueModels.register(colleagueModel);
  window.addEventListener("blur", cancelAvatarPress);
  window.addEventListener("pagehide", cancelAvatarPress);
});
onBeforeUnmount(() => {
  if (voice.launcher.value === launcher.value?.$el) voice.launcher.value = null;
  realtimeSocket.off("connect", refresh);
  focusBinding.close();
  unregisterModel?.();
  mounted = false;
  if (isColleagueBinding(voice.controller.state.binding)) void voice.controller.end({ discard: true });
  cancelAvatarPress();
  nextRevision();
  window.removeEventListener("blur", cancelAvatarPress);
  window.removeEventListener("pagehide", cancelAvatarPress);
});
</script>

<template>
  <Teleport :to="launcherTarget || 'body'" :disabled="!launcherTarget">
    <v-btn
      ref="launcher" class="vibe64-colleague__launcher" :class="{ 'vibe64-colleague__launcher--floating': !launcherTarget, 'vibe64-colleague__launcher--listening': holdingAvatar }"
      icon variant="text" data-vibe64-guide="colleague"
      :aria-label="shown ? `Minimize ${voice.controller.state.binding?.label || name}` : minimizedVoice ? `Reopen ${voice.controller.state.binding.label || 'Assistant'} voice chat${listeningVoice ? ' · Listening' : ''}` : `Open ${name}`"
      :title="shown ? 'Minimize conversation' : listeningVoice ? 'Listening · Reopen voice chat' : minimizedVoice ? 'Reopen voice chat' : holdToTalk ? `${name} · Hold to talk` : name" aria-haspopup="dialog"
      :aria-expanded="shown" :aria-describedby="working ? workingDescriptionId : undefined"
      @pointerdown="startAvatarPress" @pointerup="endAvatarPress" @pointercancel="cancelAvatarPress" @lostpointercapture="cancelAvatarPress"
      @click.capture="avatarClick" @click="toggleConversation($event).catch(reportFailure)" @contextmenu.prevent
    >
      <span class="vibe64-colleague__launcher-avatar"><slot name="avatar" :state="working ? 'thinking' : 'idle'" /></span>
      <span v-if="minimizedVoice" class="vibe64-colleague__voice-badge" :class="{ 'vibe64-colleague__voice-badge--listening': listeningVoice }" aria-hidden="true"><v-icon :icon="listeningVoice ? '$mic' : '$headphones'" size="14" /></span>
      <span v-if="working" class="vibe64-colleague__working" aria-hidden="true" />
      <span v-if="working" :id="workingDescriptionId" class="d-sr-only">{{ name }} is working</span>
    </v-btn>
    <v-btn
      v-if="minimizedVoice" class="vibe64-colleague__voice-stop" :class="{ 'vibe64-colleague__voice-stop--floating': !launcherTarget }"
      icon="$close" variant="text" aria-label="Stop voice chat" title="Stop voice chat" @click="closeText"
    />
  </Teleport>
  <VNavigationDrawer
    :model-value="drawerOpen" :inert="!drawerOpen" location="right" :width="380" :order="1" :mobile="false" :scrim="false"
    disable-resize-watcher disable-route-watcher touchless tag="section" :aria-label="`${name} conversation`"
    @keydown.esc.stop="closeText"
  >
    <div class="vibe64-colleague__drawer">
      <header class="vibe64-colleague__drawer-header">
        <span class="text-title-large">{{ name }}</span>
        <v-btn v-if="learningStep && !xs" v-bind="stepButton" @click="showLearningStep">
          <v-icon :icon="learningStep.passed ? '$check' : '$school'" size="18" start />Step {{ learningStep.position }}/{{ learningStep.total }}
        </v-btn>
        <v-btn icon="$minus" variant="text" aria-label="Minimize conversation" title="Minimize conversation" @click="toggleConversation($event).catch(reportFailure)" />
        <v-btn icon="$close" variant="text" :aria-label="`Close ${name}`" :title="`Close ${name}`" @click="closeText" />
      </header>
      <ConversationDialog presentation="inline" :title="name" class="vibe64-colleague__inline">
        <div ref="desktopPanelTarget" class="vibe64-colleague__panel" />
      </ConversationDialog>
    </div>
  </VNavigationDrawer>
  <ConversationDialog
    :model-value="frameOpen && xs" :title="name" :close-label="`Close ${name}`" minimizable
    :activator="launcher?.$el" :open-on-click="false" eager
    @update:model-value="value => !value && closeText()" @minimize="toggleConversation($event).catch(reportFailure)"
  >
    <template v-if="learningStep && xs" #header-actions>
      <v-btn v-bind="stepButton" @click="showLearningStep">
        <v-icon :icon="learningStep.passed ? '$check' : '$school'" size="18" start />Step {{ learningStep.position }}/{{ learningStep.total }}
      </v-btn>
    </template>
    <div ref="panelTarget" class="vibe64-colleague__panel" />
  </ConversationDialog>
  <Teleport :to="voicePanelTarget || conversationTarget || 'body'" :disabled="!voicePanelTarget && !conversationTarget">
    <aside v-show="bodyVisible" class="vibe64-colleague" :aria-label="name">
      <div v-if="!product.modelSetupRequired" class="vibe64-colleague__nudge"><AiOnboardingNudge /></div>
      <v-alert v-if="voiceSession && !voicePanelTarget && voice.controller.state.error" type="error" density="compact" role="alert">{{ voice.controller.state.error }}</v-alert>
      <v-alert v-if="pointerNotice" variant="tonal" type="info" role="status">
        <p>{{ pointerNotice }}</p>
        <v-btn :disabled="Boolean(voiceSession?.hasUnsentSpeech.value)" @click="refresh({ allowRetarget: true })">Refresh conversation</v-btn>
      </v-alert>
      <v-alert v-if="product.modelSetupRequired" class="vibe64-colleague__notice" variant="tonal" type="warning" role="status">
        <p v-if="teachNeedsModel" data-test="colleague-teach-needs-model">Connect an AI first, then press Teach me again. Nothing was sent.</p>
        <p v-else>Connect an AI first. Your message stays here until you do.</p>
        <v-btn variant="flat" color="primary" @click="requestVibe64AiOnboarding()">Set up your AI</v-btn>
      </v-alert>
      <div class="vibe64-colleague__conversation">
        <AssistantConversationElement :adapter="adapter" :label="`${name} conversation`" v-model:avatar-size="avatarSize">
          <template v-if="$slots.avatar && avatarVisible !== null" #avatar="size">
            <slot name="avatar" v-bind="voiceSession?.avatarVisual.value || { state: working ? 'thinking' : 'idle' }" :size="size.size" :height="size.height" />
          </template>
          <template #avatar-tools>
            <div ref="voiceToolsTarget" class="vibe64-colleague__voice-tools" />
          </template>
          <template #avatar-control>
            <span v-if="avatarSize === 'hidden' && voiceSession?.voice.listening.value && !voiceSession.microphoneMuted.value" role="img" aria-label="Listening" title="Listening" class="d-inline-flex align-center text-primary">
              <v-icon size="20" icon="$mic" />
            </span>
            <span v-if="avatarSize === 'hidden' && voiceSession?.voice.speaking.value" role="img" aria-label="Speaking" title="Speaking" class="d-inline-flex align-center text-primary">
              <v-icon size="20" icon="$volumeHigh" />
            </span>
          </template>
          <template #system-message="{ message }">
            <AssistantConversationStatus :message="message" @check-delivery="adapter.actions.checkDelivery($event)" />
            <v-btn v-if="message.delivery" variant="tonal" :disabled="freshBusy" @click="showFreshConfirmation">Start fresh</v-btn>
          </template>
          <!-- An uncertain delivery of your own message shows on that message, so Start fresh sits there too. -->
          <template #user-message-actions="{ turn }">
            <v-btn v-if="turn.user && turn.system?.delivery?.messageId === turn.user.messageId" variant="tonal" :disabled="freshBusy" @click="showFreshConfirmation">Start fresh</v-btn>
          </template>
          <template #composer="{ adapter: { composer } }">
            <div class="vibe64-colleague__composer-region">
              <!-- Colleague's secure requests (a secret), each a card above the message box, read while Colleague
                   shows. -->
              <Vibe64SecureRequests v-if="bodyVisible" asker="colleague" :send="props.request" />
              <!-- Keep the dialog from handling Tab again after the input focuses Send. -->
              <AssistantPromptInput
                ref="composerInput" v-model="draft" class="vibe64-colleague__composer" :aria-label="composer.ariaLabel" :placeholder="composer.placeholder"
                :disabled="composer.disabled" :submit-enabled="composer.canSend" :rows="composer.rows" :density="composer.density"
                tab-to-submit @submit="submit" @tab-to-submit="sendButton?.$el?.focus()"
                @keydown.tab="$event.defaultPrevented && $event.stopPropagation()"
              >
                <template #input-start>
                  <span v-if="notice?.kind === 'turn'" class="text-body-small text-error" role="alert">{{ notice.text }}</span>
                  <span v-else-if="notice?.kind === 'refused'" class="vibe64-colleague__refusal text-body-small text-error" role="alert" data-test="colleague-refusal">
                    <span>{{ notice.text }}</span>
                    <v-btn size="small" variant="text" @click="refresh()">Try again</v-btn>
                  </span>
                  <span v-else-if="notice" class="text-body-small" role="status" :title="connectionError">{{ notice.text }}</span>
                </template>
                <template #footer>
                  <div class="vibe64-colleague__composer-actions">
                    <v-btn
                      ref="modelButton" icon="$tune" size="small" variant="text"
                      :aria-label="`Choose ${name} model`" :title="product.assistantSelection?.modelId || 'Choose model'"
                      :disabled="working || sending || Boolean(freshOperation)" @click="modelMenu = true"
                    />
                    <v-btn icon="$history" size="small" variant="text" aria-label="Previous conversations" title="Previous conversations" @click="reopenHistory()" />
                    <v-btn
                      v-if="operations.length" ref="operationButton" size="small" variant="text"
                      :aria-label="`Recent operations (${operations.length})`" title="Recent operations"
                      aria-haspopup="dialog" :aria-expanded="operationDetails" @click="operationDetails = true"
                    >
                      Operations {{ operations.length }}
                    </v-btn>
                    <v-btn
                      v-if="watches.length || assignments.length" ref="watchButton" size="small" variant="text"
                      :aria-label="`Watches and assignments (${watchControlCount})`" title="Watches and assignments"
                      aria-haspopup="dialog" :aria-expanded="watchDetails" @click="watchDetails = true"
                    >
                      <v-icon icon="$visibility" /><span class="ms-1">{{ watchControlCount }}</span>
                    </v-btn>
                    <v-btn v-if="freshOperation" variant="text" :disabled="freshBusy" @click="showFreshConfirmation">Resume fresh operation</v-btn>
                    <div class="vibe64-colleague__delivery">
                      <v-btn v-if="composer.canStop" icon="$stop" size="small" variant="text" :aria-label="`Stop ${name}`" title="Stop assistant" @click="stop" />
                      <v-btn
                        ref="sendButton" :icon="working ? '$arrowOutward' : '$send'" size="small" variant="flat" color="primary"
                        :aria-label="composer.submitAriaLabel" :title="composer.submitLabel"
                        :disabled="!composer.canSend" @click="submit"
                      />
                    </div>
                  </div>
                  <div ref="voiceFeedbackTarget" class="vibe64-colleague__voice-feedback" />
                </template>
              </AssistantPromptInput>
              <VoiceConversationControls
                v-if="voiceSession" :key="voice.controller.state.binding.id" :session="voiceSession"
                :disabled="voice.controller.state.busy" compact icon-only :tools-target="voiceToolsTarget" :feedback-target="voiceFeedbackTarget" :review-in-transcript="Boolean(voicePreview)"
              >
                <template #settings-control>
                  <VoiceConversationSettings :voice="voiceSession.voice" compact @error="reportFailure">
                    <template v-if="voice.Settings" #default="settings"><component :is="voice.Settings" v-bind="settings" :binding="voice.controller.state.binding" /></template>
                  </VoiceConversationSettings>
                </template>
              </VoiceConversationControls>
            </div>
          </template>
        </AssistantConversationElement>
      </div>
      <Vibe64SessionAssistantMenu
        v-model="modelMenu" :target="modelButton?.$el" :selection="product.assistantSelection"
        :save-selection="selectModel" catalog-path="/api/vibe64/colleague/models" :changes-disabled="working || sending || Boolean(freshOperation)"
      />
    </aside>
  </Teleport>
  <ColleagueWatchesDialog
    v-model="watchDetails" :activator="watchButton?.$el || modelButton?.$el" :fullscreen="xs"
    :watches="watches" :assignments="assignments" :changing-watches="changingWatches" @change-watch="changeWatch"
  />
  <ColleagueOperationsDialog
    v-model="operationDetails" :activator="operationButton?.$el || modelButton?.$el" :fullscreen="xs"
    :operations="operations"
    @open-target="openOperationTarget" @prepare-recovery="prepareOperationRecovery"
  />
  <ColleagueFreshDialog
    :open="freshConfirm" :busy="freshBusy" :blocked="freshBlocked" :error="freshError" :resuming="Boolean(freshOperation)"
    @close="closeFreshConfirmation" @start="startFresh"
  />
  <ConversationDialog :model-value="historyOpen" title="Previous conversations" close-label="Close previous conversations" @update:model-value="value => !value && closeHistory()">
    <div class="vibe64-colleague__history">
      <p>Read-only history. Unconfirmed words are annotations, not accepted messages.</p>
      <p v-if="historyError" role="alert">{{ historyError }}</p>
      <v-btn v-if="historyError && !historyId && !historyConversations.length && !historyLoading" variant="tonal" data-test="colleague-history-retry" @click="loadHistory()">Try again</v-btn>
      <v-skeleton-loader v-if="historyLoading && !historyId && !historyConversations.length" type="list-item-two-line@3" aria-label="Loading previous conversations" />
      <template v-if="!historyId">
        <v-btn variant="tonal" :disabled="freshBusy || Boolean(freshBlocked)" @click="showFreshConfirmation">Start fresh</v-btn>
        <p v-if="freshBlocked" role="status">{{ freshBlocked }}</p>
        <v-btn v-for="item in historyConversations" :key="item.conversationId" variant="text" :disabled="historyLoading" @click="readHistoryPage(item.conversationId)">
          {{ historyConversationLabel(item) }}
        </v-btn>
        <p v-if="!historyLoading && !historyConversations.length && !historyError">No previous conversations.</p>
        <v-btn v-if="historyHasMore" :disabled="historyLoading" :loading="historyLoading" @click="loadHistory({ more: true })">More conversations</v-btn>
      </template>
      <template v-else>
        <v-btn :disabled="historyLoading" @click="loadHistory()">All previous conversations</v-btn>
        <AssistantTranscript
          :turns="historyTurns"
          :assistant-label="name"
          :scroll-key="historyId"
          :loading="historyLoading && !historyPages.length"
          :has-more-before="historyPagination.hasMoreBefore"
          :loading-more="historyLoading && Boolean(historyPages.length)"
          :load-more-error="historyError"
          @load-more="readHistoryPage(historyId, { more: true, complete: $event.complete })"
          @link-click="followHistoryLink"
        >
          <template #system-message="{ message }"><p>{{ message.text }}</p></template>
        </AssistantTranscript>
        <div v-for="message in historyUnconfirmed" :key="message.messageId" class="vibe64-colleague__history-annotation">
          <strong>Unconfirmed · client-reported words</strong><p>{{ message.text }}</p>
        </div>
        <p v-if="historyUnconfirmedDelivery">{{ HISTORY_UNCONFIRMED_DELIVERY_NOTE }}</p>
      </template>
    </div>
  </ConversationDialog>
</template>

<style scoped>
.vibe64-colleague { position: relative; display: flex; flex-direction: column; width: 100%; height: 100%; overflow: hidden; background: rgb(var(--v-theme-surface)); color: rgb(var(--v-theme-on-surface)); }
.vibe64-colleague__notice { flex: 0 0 auto; margin: 12px 12px 0; }
.vibe64-colleague__notice p { margin-bottom: 12px; }
.vibe64-colleague__nudge { flex: 0 0 auto; padding: 12px 12px 0; }
.vibe64-colleague__nudge:empty { display: none; }
.vibe64-colleague__conversation { flex: 1; min-height: 0; display: flex; padding: 12px; }
.vibe64-colleague__conversation :deep(.assistant-conversation) { width: 100%; min-height: 0; }
.vibe64-colleague__conversation :deep(.assistant-conversation__avatar) { position: relative; align-self: flex-end; flex: 0 0 auto; }
.vibe64-colleague__conversation :deep(.assistant-conversation__avatar--hidden) { min-height: 48px; }
.vibe64-colleague__conversation :deep(.assistant-conversation__avatar--hidden .assistant-conversation__avatar-controls) { position: static; }
.vibe64-colleague__conversation :deep(.assistant-transcript__avatar--user) { display: none; }
.vibe64-colleague__conversation :deep(.assistant-transcript__assistant-header) { margin-bottom: 6px; }
.vibe64-colleague__conversation :deep(.studio-long-text-review__blocks > * + *) { margin-top: 0.6rem; }
.vibe64-colleague__composer { flex: 0 0 auto; }
.vibe64-colleague__composer-region { position: relative; flex: 0 0 auto; }
.vibe64-colleague__composer-actions, .vibe64-colleague__delivery { display: flex; align-items: center; gap: 4px; min-width: 0; }
.vibe64-colleague__composer-actions { width: 100%; flex-wrap: wrap; }
.vibe64-colleague__delivery { margin-inline-start: auto; flex-shrink: 0; }
.vibe64-colleague__refusal { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
/* A touch screen gets the 48px hit area the composer's small buttons lack; Stop and Send stay a gap apart. */
@media (pointer: coarse) {
  .vibe64-colleague__composer-actions .v-btn { min-width: 48px; min-height: 48px; }
  .vibe64-colleague__composer-actions, .vibe64-colleague__delivery { gap: 8px; }
}
.vibe64-colleague__voice-tools { display: flex; min-width: 0; }
.vibe64-colleague__launcher { flex: 0 0 48px; touch-action: none; user-select: none; -webkit-touch-callout: none; }
.vibe64-colleague__launcher--listening { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.vibe64-colleague__launcher--floating { position: fixed; right: 8px; top: env(safe-area-inset-top, 0px); z-index: 1800; }
.vibe64-colleague__voice-stop { flex: 0 0 48px; }
.vibe64-colleague__voice-stop--floating { position: fixed; right: 56px; top: env(safe-area-inset-top, 0px); z-index: 1800; }
.vibe64-colleague__launcher-avatar { display: block; width: 36px; height: 36px; overflow: hidden; border-radius: 50%; }
.vibe64-colleague__launcher-avatar :deep(svg) { width: 100%; height: 100%; }
.vibe64-colleague__working { position: absolute; right: 5px; bottom: 5px; width: 8px; height: 8px; border-radius: 50%; background: rgb(var(--v-theme-primary)); }
.vibe64-colleague__drawer { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.vibe64-colleague__drawer-header { display: flex; align-items: center; gap: 4px; padding: 8px 12px; flex: 0 0 auto; }
.vibe64-colleague__drawer-header > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vibe64-colleague__inline { flex: 1; overflow: hidden; }
.vibe64-colleague__inline :deep(.conversation-dialog__surface) { flex: 1; }
.vibe64-colleague__panel { display: flex; flex: 1; height: 100%; min-height: 0; min-width: 0; }
.vibe64-colleague__voice-badge { position: absolute; right: 0; bottom: 0; display: grid; place-items: center; width: 20px; height: 20px; border: 2px solid rgb(var(--v-theme-surface)); border-radius: 50%; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.vibe64-colleague__voice-badge--listening { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.vibe64-colleague__history { display: flex; flex-direction: column; gap: 8px; padding: 16px; min-height: 0; overflow: auto; }
.vibe64-colleague__history-annotation p { white-space: pre-wrap; overflow-wrap: anywhere; }
.vibe64-colleague__voice-feedback { flex: 1 1 100%; min-width: 0; }
.vibe64-colleague__step-button { flex: 0 0 auto; min-width: 0; padding: 0 12px; font-size: 0.875rem; line-height: 1.25rem; background: var(--v64-learning) !important; color: var(--v64-on-learning) !important; font-weight: 700; letter-spacing: 0; text-transform: none; }
.vibe64-colleague__step-button--passed { background: var(--v64-learning-container) !important; color: var(--v64-on-learning-container, inherit) !important; }
</style>
