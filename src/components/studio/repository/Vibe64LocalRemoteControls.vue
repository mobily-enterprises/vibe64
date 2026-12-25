<template>
  <v-sheet
    v-if="project.repositoryMode === 'local_source'"
    color="transparent"
    class="local-remotes"
    tag="section"
    aria-label="Local Git repository"
  >
    <v-skeleton-loader
      v-if="!state && busy"
      aria-label="Loading Git remote status"
      aria-busy="true"
      type="button"
      :width="xs ? 48 : 112"
      height="32"
    />
    <v-menu
      v-else
      v-model="detailsOpen"
      location="bottom start"
      :close-on-content-click="false"
      width="360"
      max-width="calc(100vw - 32px)"
    >
      <template #activator="{ props: menuProps }">
        <v-badge
          :model-value="!notRepository && !gitUnavailable && (Boolean(remoteError) || state?.incoming > 0 || state?.outgoing > 0)"
          :content="remoteError ? '!' : (state?.incoming || 0) + (state?.outgoing || 0)"
          :color="remoteError ? 'error' : 'primary'"
          max="99"
          offset-x="5"
          offset-y="5"
        >
          <v-btn
            v-bind="menuProps"
            class="local-remotes__branch"
            variant="tonal"
            rounded="lg"
            :icon="xs"
            :width="xs ? 48 : undefined"
            :prepend-icon="xs ? undefined : '$forkRight'"
            :append-icon="xs ? undefined : '$expand'"
            :aria-label="`Git details for ${state?.branch || 'this repository'}. ${syncStatus.label}`"
            :title="`${state?.branch || 'Git details'} · ${syncStatus.label}`"
          >
            <v-icon v-if="xs" icon="$forkRight" />
            <span v-else class="local-remotes__branch-name">{{ chipLabel }}</span>
          </v-btn>
        </v-badge>
      </template>
      <v-sheet v-if="gitUnavailable" class="pa-4" rounded="lg" elevation="3">
        <div class="text-label-large mb-3">Version control</div>
        <div class="d-flex ga-3 align-start">
          <v-avatar color="warning" variant="tonal" size="40" rounded="lg">
            <v-icon icon="$book" />
          </v-avatar>
          <div class="min-w-0">
            <p class="text-body-large font-weight-medium ma-0">{{ gitUnavailable.title }}</p>
            <p
              class="local-remotes__hint text-body-medium mt-1 mb-0"
              :class="stillMissing ? 'text-high-emphasis' : 'on-surface-variant'"
              aria-live="polite"
            >
              {{ stillMissing ? "Still not found. Did the command finish without errors? Then check again." : gitUnavailable.hint }}
            </p>
          </div>
        </div>
        <Vibe64CopyCommand v-if="installCommand" class="mt-4" :command="installCommand" label="Copy the install command" />
        <v-btn
          class="mt-4"
          block
          color="primary"
          variant="tonal"
          :loading="busy === 'fetch'"
          :disabled="isBusy"
          prepend-icon="$refresh"
          @click="checkAgain"
        >
          Check again
        </v-btn>
      </v-sheet>
      <v-sheet v-else-if="notRepository" class="pa-4" rounded="lg" elevation="3">
        <div class="text-label-large mb-3">Version control</div>
        <div class="d-flex ga-3 align-start">
          <v-avatar color="primary" variant="tonal" size="40" rounded="lg">
            <v-icon icon="$book" />
          </v-avatar>
          <div class="min-w-0">
            <p class="text-body-large font-weight-medium ma-0">This folder isn't using Git yet.</p>
            <p class="text-body-medium on-surface-variant mt-1 mb-0">
              Git keeps a history of every change, so sessions can save work and you can go back.
            </p>
          </div>
        </div>
        <v-btn
          class="mt-4"
          block
          color="primary"
          variant="flat"
          :loading="busy === 'init'"
          :disabled="isBusy"
          prepend-icon="$addBranch"
          @click="startVersionControl"
        >
          Start version control here
        </v-btn>
        <p class="text-body-small on-surface-variant mt-2 mb-0">Nothing is uploaded. You can connect GitHub later.</p>
      </v-sheet>
      <v-sheet v-else class="pa-4" rounded="lg" elevation="3">
        <div class="text-label-large mb-2">Local repository</div>
        <div class="local-remotes__status text-body-small mb-3" role="status" aria-live="polite">
          <v-icon :icon="syncStatus.icon" :color="syncStatus.color" size="18" />
          <span>{{ syncStatus.label }}</span>
        </div>
        <div class="d-flex flex-column ga-1">
          <v-btn variant="text" prepend-icon="$forkRight" :disabled="isBusy || !state?.head" @click="openBranch('switch')">Switch branch…</v-btn>
          <v-btn variant="text" prepend-icon="$forkRight" :disabled="isBusy || !state?.head" @click="openBranch('create')">New branch…</v-btn>
          <v-btn
            variant="text"
            prepend-icon="$refresh"
            :aria-label="busy === 'fetch' ? 'Fetching remote changes' : 'Fetch remote changes'"
            :disabled="isBusy"
            @click="refresh(false)"
          >
            {{ busy === 'fetch' ? 'Fetching…' : 'Fetch' }}
          </v-btn>
          <v-btn
            v-if="state?.upstream && state.incoming > 0"
            color="primary"
            variant="flat"
            prepend-icon="$arrowdown"
            :disabled="isBusy || Boolean(remoteError)"
            @click="review('pull')"
          >
            Pull
            <span class="local-remotes__count ms-2">{{ state.incoming }}</span>
          </v-btn>
          <v-btn
            v-if="state?.push && state.outgoing > 0"
            color="primary"
            :variant="state.incoming > 0 ? 'tonal' : 'flat'"
            prepend-icon="$arrowup"
            :disabled="isBusy || Boolean(remoteError)"
            @click="review('push')"
          >
            Push
            <span class="local-remotes__count ms-2">{{ state.outgoing }}</span>
          </v-btn>
        </div>
        <v-divider class="my-3" />
        <dl class="local-remotes__details text-body-medium">
          <dt>Branch</dt>
          <dd>{{ state?.branch || 'No branch checked out' }}</dd>
          <dt>Pull from</dt>
          <dd>{{ state?.upstream ? destination(state.upstream) : 'Not configured' }}</dd>
          <dt>Push to</dt>
          <dd>{{ state?.push ? destination(state.push) : 'Not configured' }}</dd>
          <dt>Last checked</dt>
          <dd>{{ state?.checkedAt ? new Date(state.checkedAt).toLocaleString() : 'Not checked yet' }}</dd>
        </dl>
        <p v-if="remoteError" class="text-body-medium text-error mt-3 local-remotes__message">{{ remoteError }}</p>
        <p v-else-if="!state?.upstream || !state?.push" class="text-body-small on-surface-variant mt-3">
          Set pull and push destinations to track remote changes.
        </p>
        <v-divider class="my-3" />
        <v-btn
          variant="text"
          block
          prepend-icon="$settings"
          :disabled="isBusy || !state?.branch"
          @click="openSettings"
        >
          Remote settings
        </v-btn>
      </v-sheet>
    </v-menu>

    <v-dialog :model-value="Boolean(branchAction)" :aria-labelledby="branchTitleId" max-width="560" scrollable :persistent="isBusy" @update:model-value="!$event && (branchAction = '')">
      <v-card>
        <template #title>
          <span :id="branchTitleId">{{ branchAction === 'create' ? 'Create and switch branch' : 'Switch local branch' }}</span>
        </template>
        <v-card-text class="d-flex flex-column ga-3">
          <p>Changes the opened project folder from <strong>{{ branchReview?.branch }}</strong>. The folder must be clean.</p>
          <p>Existing sessions keep their original destination. To commit or Update those sessions, switch this folder back to their branch. New sessions start on the selected branch.</p>
          <p v-if="branchAction === 'create'">The new branch starts at the current local commit. Nothing is pushed.</p>
          <v-text-field v-if="branchAction === 'create'" v-model="branchName" label="New branch name" :disabled="isBusy" maxlength="255" />
          <!-- readable-check: allow selection-field - data: the local branches of the repository state this dialog opened from, which no refresh replaces while it is open; each value is a branch name -->
          <v-select v-else v-model="branchName" :items="state?.localBranches || []" label="Local branch" :disabled="isBusy" />
          <p>Database contents stay as they are. Branch selection does not undo migrations.</p>
        </v-card-text>
        <v-card-actions class="flex-wrap">
          <v-spacer />
          <v-btn :disabled="isBusy" @click="branchAction = ''">Cancel</v-btn>
          <v-btn
            color="primary"
            variant="flat"
            :disabled="isBusy || !branchName || branchName === branchReview?.branch"
            @click="execute({ action: branchAction, branch: branchName, review: branchReview })"
          >
            {{ isBusy ? 'Switching…' : branchAction === 'create' ? 'Create & switch' : 'Switch branch' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="settingsOpen" :aria-labelledby="settingsTitleId" max-width="560" scrollable :persistent="isBusy">
      <v-card>
        <v-card-title :id="settingsTitleId">Remote settings</v-card-title>
        <v-card-text class="d-flex flex-column ga-3">
          <p class="local-remotes__message">Destinations for <strong>{{ state?.branch }}</strong>. Saved in this repository’s Git configuration, including for terminal commands.</p>
          <p v-if="!state?.remotes?.length">No remotes configured. Add one with <code>git remote add</code> in the project folder, then Fetch.</p>
          <!-- readable-check: allow selection-field - data: the remotes of the repository state these settings opened from, which no refresh replaces while they are open; each value is a remote name -->
          <v-select v-model="settings.remote" :items="state?.remotes || []" item-title="name" item-value="name" label="Pull remote" :disabled="isBusy" />
          <v-text-field v-model="settings.branch" label="Pull branch" :disabled="isBusy" />
          <!-- readable-check: allow selection-field - data: the remotes of the repository state these settings opened from, which no refresh replaces while they are open; each value is a remote name -->
          <v-select v-model="settings.pushRemote" :items="state?.remotes || []" item-title="name" item-value="name" label="Push remote" :disabled="isBusy" />
          <v-text-field v-model="settings.pushBranch" label="Push branch" :disabled="isBusy" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn :disabled="isBusy" @click="settingsOpen = false">Cancel</v-btn>
          <v-btn :disabled="isBusy || !settings.remote || !settings.branch || !settings.pushRemote || !settings.pushBranch" @click="saveSettings">{{ busy ? 'Saving…' : 'Save settings' }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog :model-value="Boolean(pendingReview)" :aria-labelledby="reviewTitleId" max-width="560" scrollable :persistent="isBusy" @update:model-value="!$event && (pendingReview = null)">
      <v-card v-if="pendingReview">
        <v-card-title :id="reviewTitleId">{{ pendingReview.action === 'push' ? 'Push saved work' : 'Pull remote changes' }}</v-card-title>
        <v-card-text>
          <p>{{ pendingReview.action === 'push' ? 'Push to' : 'Pull from' }} <strong>{{ destination(pendingReview.target) }}</strong></p>
          <p class="local-remotes__url">{{ pendingReview.target.url }}</p>
          <p v-if="pendingReview.action === 'push'">Pushes {{ pendingReview.count }} outgoing {{ pendingReview.count === 1 ? 'commit' : 'commits' }} from the local project. Unsaved session work is not included.</p>
          <p v-else-if="pendingReview.merge">Local and remote history have both advanced. Merge the remote changes into the local project, preserving both histories. Conflicts stop the operation for review.</p>
          <p v-else>Update the local project folder. Your sessions keep their work and can then use Update this session.</p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn :disabled="isBusy" @click="pendingReview = null">Cancel</v-btn>
          <v-btn :disabled="isBusy" @click="confirmOperation">{{ busy ? 'Working…' : pendingReview.action === 'push' ? 'Push saved work' : pendingReview.merge ? 'Merge remote changes' : 'Pull changes' }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-sheet>
</template>

<script setup>
import { computed, onMounted, onScopeDispose, reactive, ref, useId, watch } from "vue";
import { useDisplay } from "vuetify";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useUiFeedback } from "@jskit-ai/http-web/client/composables/useUiFeedback";
import { scopedDevelopmentApiUrl, studioApiPath } from "@/lib/studioUrls.js";
import { vibe64ApiError } from "@/lib/vibe64ApiResponses.js";
import Vibe64CopyCommand from "@/components/common/Vibe64CopyCommand.vue";

const props = defineProps({ project: { type: Object, required: true } });
const { xs } = useDisplay();
// Each dialog is named by its title.
const branchTitleId = `vibe64-local-branch-dialog-${useId()}`;
const settingsTitleId = `vibe64-remote-settings-dialog-${useId()}`;
const reviewTitleId = `vibe64-remote-review-dialog-${useId()}`;
const state = ref(null);
const busy = ref("");
const error = ref("");
const installCommand = ref("");
const errorCode = ref("");
const stillMissing = ref(false);
const isBusy = computed(() => Boolean(busy.value));
const detailsOpen = ref(false);
const settingsOpen = ref(false);
const settings = reactive({ remote: "", branch: "", pushRemote: "", pushBranch: "" });
const settingsReview = ref(null);
const pendingReview = ref(null);
const branchAction = ref("");
const branchName = ref("");
const branchReview = ref(null);
const feedback = useUiFeedback({ source: "vibe64.repository.remote" });
const endpoint = computed(() => scopedDevelopmentApiUrl(studioApiPath("vibe64/repository/remote"), props.project.slug));
let generation = 0;
let timer;
const remoteError = computed(() => error.value || state.value?.error || "");
// A folder without Git is a normal starting point, not a failure.
const notRepository = computed(() => !error.value && state.value?.repository === false);
// Git itself missing or too old: the menu becomes the install step.
const gitUnavailable = computed(() => ({
  vibe64_git_missing: { chip: "Git needed", title: "Git isn't installed on this computer.", hint: "Vibe64 uses Git to keep the history of your project. Install it, then check again." },
  vibe64_git_too_old: { chip: "Update Git", title: "This Git is too old for Vibe64.", hint: "Vibe64 needs Git 2.28 or newer. Update it, then check again." }
})[errorCode.value] || null);
const chipLabel = computed(() => gitUnavailable.value?.chip || (notRepository.value ? "No Git yet"
  : state.value?.branch || (state.value ? "No branch" : "Repository")));
const syncStatus = computed(() => {
  const current = state.value;
  if (gitUnavailable.value) return { label: gitUnavailable.value.chip, icon: "$error", color: "warning" };
  if (remoteError.value) return { label: "Check failed", icon: "$error", color: "error" };
  if (notRepository.value) return { label: "No Git yet", icon: "$book" };
  if (!current) return { label: "Not checked", icon: "$help" };
  if (!current.upstream && !current.push) return { label: current.remotes.length ? "Setup needed" : "Local only", icon: "$linkOff" };
  const changes = [];
  if (current.incoming > 0) changes.push(`${current.incoming} incoming`);
  if (current.outgoing > 0) changes.push(`${current.outgoing} outgoing`);
  if (changes.length) return { label: changes.join(" · "), icon: "$swapVert", color: "primary" };
  if (!current.upstream || !current.push) return { label: "Setup needed", icon: "$linkOff" };
  if (current.incoming === null || current.outgoing === null) return { label: "Not checked", icon: "$help" };
  return { label: "Up to date", icon: "$checkCircle", color: "success" };
});
function destination(target) { return `${target.remote}/${target.branch}`; }
function snapshot(value) { return JSON.parse(JSON.stringify(value)); }

async function request(body) {
  const result = await getHttpWebClient().request(endpoint.value, { method: "POST", body });
  if (result?.ok === false) throw vibe64ApiError(result, "The Git operation failed.");
  return result;
}
async function refresh(background = true) {
  // A check that starts by itself never greys out the menu's buttons under the person's cursor.
  if (background && detailsOpen.value) return;
  if (busy.value || settingsOpen.value || pendingReview.value || branchAction.value || document.hidden || props.project.repositoryMode !== "local_source") return;
  const current = generation;
  busy.value = "fetch";
  try {
    const result = await request({ action: "fetch", background });
    if (current !== generation) return;
    state.value = result;
    error.value = "";
    errorCode.value = "";
    installCommand.value = "";
  } catch (cause) {
    if (current === generation) {
      error.value = cause.message;
      errorCode.value = String(cause.code || "");
      installCommand.value = String(cause.details?.installCommand || "");
      if (!background && !gitUnavailable.value) feedback.error(cause, "Could not fetch remote changes.");
    }
  } finally {
    if (current === generation) busy.value = "";
  }
}
function review(action) {
  detailsOpen.value = false;
  const current = state.value;
  pendingReview.value = {
    action, review: snapshot(current.review), target: snapshot(action === "push" ? current.push : current.upstream),
    count: current.outgoing, merge: action === "pull" && current.incoming > 0 && current.localAhead > 0
  };
}
function openSettings() {
  detailsOpen.value = false;
  settingsReview.value = snapshot(state.value.review);
  const onlyRemote = state.value.remotes.length === 1 ? state.value.remotes[0].name : "";
  Object.assign(settings, {
    remote: state.value.upstream?.remote || onlyRemote,
    branch: state.value.upstream?.branch || state.value.branch,
    pushRemote: state.value.push?.remote || onlyRemote,
    pushBranch: state.value.push?.branch || state.value.branch
  });
  settingsOpen.value = true;
}
function openBranch(action) {
  detailsOpen.value = false;
  branchReview.value = snapshot(state.value.review);
  branchName.value = "";
  branchAction.value = action;
}
async function execute(body) {
  if (busy.value) return;
  const current = generation;
  busy.value = body.action;
  try {
    const result = await request(body);
    if (current !== generation) return;
    state.value = result;
    settingsOpen.value = false;
    pendingReview.value = null;
    branchAction.value = "";
    error.value = "";
  } catch (cause) {
    if (current === generation) feedback.error(cause, "The Git operation could not finish.");
  } finally {
    if (current === generation) busy.value = "";
  }
}
async function startVersionControl() {
  await execute({ action: "init" });
  if (state.value?.repository !== false && !error.value) feedback.success("Version control is on for this folder.");
}
async function checkAgain() {
  stillMissing.value = false;
  await refresh(false);
  stillMissing.value = Boolean(gitUnavailable.value);
}
async function saveSettings() {
  await execute({ action: "configure", review: settingsReview.value, settings: { ...settings } });
  if (!settingsOpen.value) await refresh(false);
}
function confirmOperation() {
  const pending = pendingReview.value;
  return execute({ action: pending.action, review: pending.review, merge: pending.merge });
}
watch(endpoint, () => {
  generation += 1;
  state.value = null;
  busy.value = "";
  error.value = "";
  pendingReview.value = null;
  settingsOpen.value = false;
  branchAction.value = "";
  detailsOpen.value = false;
  void refresh();
}, { immediate: true });
const onVisible = () => { if (!document.hidden) void refresh(); };
onMounted(() => {
  timer = setInterval(onVisible, 60_000);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
});
onScopeDispose(() => {
  generation += 1;
  clearInterval(timer);
  document.removeEventListener("visibilitychange", onVisible);
  window.removeEventListener("focus", onVisible);
});
</script>

<style scoped>
.local-remotes { flex: 0 0 auto; min-width: 0; }
.local-remotes__branch { min-width: 0; max-width: 100%; }
.local-remotes__branch-name { display: block; max-width: 8rem; overflow: hidden; text-overflow: ellipsis; }
.local-remotes__status { display: flex; align-items: center; gap: 0.375rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.local-remotes__count { font-variant-numeric: tabular-nums; }
.local-remotes__details { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0.75rem 1rem; }
.local-remotes__details dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.local-remotes__details dd, .local-remotes__message { margin: 0; overflow-wrap: anywhere; }
.local-remotes__url { overflow-wrap: anywhere; }
</style>
