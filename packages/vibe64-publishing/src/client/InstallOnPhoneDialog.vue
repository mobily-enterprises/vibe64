<script setup>
// Install on my phone: this computer shares the one signed APK on the local
// network for ten minutes at an unguessable address; the phone scans the QR.
// Opened on an Android phone itself, the page downloads it directly instead.
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { qrSvg } from "@local/vibe64-packaging/shared/qr";
import { apkDownloadUrl } from "./usePublishing.js";

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  releaseId: { type: String, default: "" },
  targetId: { type: String, default: "" },
  title: { type: String, default: "" },
  version: { type: String, default: "" },
  call: { type: Function, required: true }
});
const emit = defineEmits(["update:modelValue"]);

// On an Android phone the QR would point at the phone itself.
const onThisPhone = typeof navigator !== "undefined" && /Android/iu.test(navigator.userAgent || "");
const showQr = ref(!onThisPhone);
const share = ref(null);
const busy = ref(false);
const error = ref("");
const left = ref(0);
const expired = ref(false);
let timer = null;
// Each start and stop counts here, so a share that answers after the dialog closed is stopped, not shown, and one that
// answers or fails after a newer start changes nothing the newer one shows.
let attempt = 0;
let closed = false;

const qr = computed(() => share.value?.url ? qrSvg(share.value.url, { level: "M", margin: 2, title: "QR code that downloads the app" }) : "");
const minutes = computed(() => `${Math.floor(left.value / 60)}:${String(left.value % 60).padStart(2, "0")}`);

function tick() {
  left.value = Math.max(0, Math.round((Date.parse(share.value?.expiresAt || "") - Date.now()) / 1000));
  if (!left.value && share.value) {
    share.value = null;
    expired.value = true;
    clearInterval(timer);
    timer = null;
  }
}

async function start() {
  const started = ++attempt;
  closed = false;
  busy.value = true;
  expired.value = false;
  error.value = "";
  try {
    const answered = (await props.call("/share", { body: { releaseId: props.releaseId, targetId: props.targetId }, refreshAfter: false })).share;
    if (started !== attempt) {
      // Closed meanwhile: stop what just started. Opened again: the newer start replaces it.
      if (closed) await stopSharing(answered);
      return;
    }
    share.value = answered;
    tick();
    clearInterval(timer);
    timer = setInterval(tick, 1000);
  } catch (failure) {
    // A share the dialog gave up on changes nothing the newer one shows.
    if (started === attempt) error.value = failure.message;
  } finally {
    if (started === attempt) busy.value = false;
  }
}

// Best effort: the share expires on its own within minutes anyway. The stop names its share, so one that reaches the
// server after a newer start leaves the newer share running.
const stopSharing = (shared) => props.call("/share", { method: "DELETE", body: { shareId: shared?.id || "" }, refreshAfter: false })
  .catch(() => {});

// The dialog forgets its share before stopping it, so a newer share shown while the stop is answered stays shown.
async function stop() {
  attempt += 1;
  closed = true;
  busy.value = false;
  clearInterval(timer);
  timer = null;
  expired.value = false;
  const stopping = share.value;
  share.value = null;
  if (stopping) await stopSharing(stopping);
}

watch(() => props.modelValue, (open) => (open ? (showQr.value ? start() : null) : stop()));
function revealQr() {
  showQr.value = true;
  void start();
}
onBeforeUnmount(stop);
</script>

<template>
  <v-dialog :model-value="modelValue" max-width="520" @update:model-value="emit('update:modelValue', $event)">
    <v-card class="publish-install" rounded="xl">
      <v-card-title class="publish-dialog__title publish-install__title">
        <span class="publish-install__badge"><v-icon icon="$installMobile" size="22" /></span>
        <span>
          {{ title ? `Install ${title}` : "Install on your phone" }}
          <small v-if="version">Version {{ version }} · signed with your install key</small>
        </span>
      </v-card-title>
      <v-card-text>
        <div v-if="onThisPhone" class="publish-install__here">
          <v-btn :href="apkDownloadUrl(releaseId, targetId)" prepend-icon="$download" block color="success" rounded="pill" size="large" variant="flat">
            Download {{ title || "the app" }}
          </v-btn>
          <ol class="publish-install__steps">
            <li><strong>Download</strong> it here. Android asks once to allow installs from your browser.</li>
            <li><strong>Install.</strong> Later versions install over it and keep its data.</li>
          </ol>
          <v-btn v-if="!showQr" prepend-icon="$qrCode" rounded="pill" variant="text" @click="revealQr">Show a QR code for another phone</v-btn>
        </div>
        <div v-if="showQr" class="publish-install__layout">
          <!-- The code is dark on a light tile in either appearance, as phone cameras read it. -->
          <v-sheet class="publish-install__qr" :class="{ 'is-waiting': !qr }" color="surface-container-lowest" theme="light">
            <!-- eslint-disable-next-line vue/no-v-html -- qrSvg escapes its only text -->
            <div v-if="qr" class="publish-install__code" v-html="qr" />
            <v-progress-circular v-else-if="busy" color="primary" indeterminate />
            <v-btn v-else prepend-icon="$wifi" rounded="pill" variant="tonal" @click="start">Share again</v-btn>
          </v-sheet>
          <ol class="publish-install__steps">
            <li><strong>Scan</strong> with your Android phone's camera, on the same Wi-Fi as this computer.</li>
            <li><strong>Download</strong> {{ title || "the app" }}. Android asks once to allow installs from your browser.</li>
            <li><strong>Install.</strong> Later versions install over it and keep its data.</li>
          </ol>
        </div>
        <p v-if="share && showQr" class="publish-install__expiry">
          <v-icon icon="$wifi" size="16" /> Shared on your network for {{ minutes }}. Closing this stops it.
        </p>
        <p v-if="expired && showQr" class="publish-install__expiry" role="status">
          <v-icon icon="$schedule" size="16" /> This share ended after ten minutes. Share again for a new code.
        </p>
        <v-alert v-if="error" class="mt-3" type="warning" variant="tonal">{{ error }}</v-alert>
      </v-card-text>
      <v-card-actions class="publish-dialog__actions">
        <v-btn v-if="!onThisPhone" :href="apkDownloadUrl(releaseId, targetId)" prepend-icon="$download" rounded="pill" variant="text">Download APK</v-btn>
        <v-spacer />
        <v-btn color="primary" rounded="pill" variant="flat" @click="emit('update:modelValue', false)">Done</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.publish-install__layout {
  align-items: center;
  display: grid;
  gap: 20px;
  grid-template-columns: 200px minmax(0, 1fr);
}

.publish-install__qr {
  align-items: center;
  aspect-ratio: 1;
  border-radius: var(--v64-shape-lg, 16px);
  box-shadow: 0 0 0 1px rgb(var(--v-theme-outline-variant)), var(--v64-elevation-1);
  display: flex;
  justify-content: center;
  padding: 10px;
}

.publish-install__qr.is-waiting {
  background: rgb(var(--v-theme-surface-container-low));
}

.publish-install__code,
.publish-install__code :deep(svg) {
  display: block;
  height: 100%;
  width: 100%;
}

.publish-install__title {
  align-items: center;
  gap: 12px !important;
}

.publish-install__title small {
  color: rgb(var(--v-theme-on-surface-variant));
  display: block;
  font: var(--v64-type-body-md);
  font-size: 0.8125rem;
}

.publish-install__badge {
  align-items: center;
  background: rgb(var(--v-theme-success-container));
  border-radius: var(--v64-shape-md, 12px);
  color: rgb(var(--v-theme-success));
  display: inline-flex;
  flex: 0 0 auto;
  height: 40px;
  justify-content: center;
  width: 40px;
}

.publish-install__here {
  display: grid;
  gap: 16px;
  justify-items: start;
  margin-bottom: 8px;
}

.publish-install__here .v-btn--block {
  justify-self: stretch;
}

.publish-install__steps {
  counter-reset: step;
  display: grid;
  gap: 12px;
  list-style: none;
  margin: 0;
  padding: 0;
}

.publish-install__steps li {
  color: rgb(var(--v-theme-on-surface-variant));
  counter-increment: step;
  font: var(--v64-type-body-md);
  padding-left: 34px;
  position: relative;
}

.publish-install__steps li::before {
  align-items: center;
  background: rgb(var(--v-theme-success-container));
  border-radius: 50%;
  color: rgb(var(--v-theme-success));
  content: counter(step);
  display: inline-flex;
  font: var(--v64-type-label-lg);
  height: 24px;
  justify-content: center;
  left: 0;
  position: absolute;
  top: -1px;
  width: 24px;
}

.publish-install__steps strong {
  color: rgb(var(--v-theme-on-surface));
}

.publish-install__expiry {
  align-items: center;
  color: rgb(var(--v-theme-on-surface-variant));
  display: flex;
  font: var(--v64-type-body-md);
  font-size: 0.8125rem;
  gap: 6px;
  margin: 16px 0 0;
}

@media (max-width: 520px) {
  .publish-install__layout {
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
  }

  .publish-install__qr {
    width: min(240px, 100%);
  }
}
</style>
