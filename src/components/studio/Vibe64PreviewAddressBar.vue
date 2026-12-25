<template>
  <form
    aria-label="Preview page"
    class="vibe64-launch-controls__preview-nav"
    :class="{ 'vibe64-launch-controls__preview-nav--invalid': previewAddressError }"
    :title="previewAddressError || 'Preview URL'"
    @submit.prevent="submitPreviewAddress"
  >
    <v-btn
      aria-label="Go back in preview"
      :disabled="!previewBackAvailable"
      icon="$arrowBack"
      size="small"
      title="Go back in preview"
      type="button"
      variant="text"
      @click="goPreviewBack"
    />
    <input
      v-model="previewAddressDraft"
      aria-label="Preview URL"
      :aria-describedby="previewAddressError ? addressErrorId : undefined"
      :aria-invalid="previewAddressError ? 'true' : 'false'"
      autocapitalize="off"
      autocomplete="off"
      class="vibe64-launch-controls__preview-address"
      :disabled="!previewBaseUrl"
      :placeholder="previewDisplayedAddress ? '' : 'Preview URL unavailable'"
      spellcheck="false"
      type="text"
      @blur="previewAddressBlur"
      @focus="previewAddressFocus"
      @keydown.esc.prevent="resetPreviewAddressDraft"
    >
    <!-- Why the address was refused, as text under the bar: a tooltip never shows on touch or by keyboard. -->
    <p
      v-if="previewAddressError"
      :id="addressErrorId"
      class="vibe64-launch-controls__preview-address-error"
      role="alert"
    >
      {{ previewAddressError }}
    </p>
    <v-btn
      icon="$refresh"
      size="small"
      :disabled="previewSuspended"
      title="Reload preview"
      data-vibe64-guide="reload-preview"
      type="button"
      variant="text"
      @click="reloadPreview"
    />
    <v-btn
      :aria-pressed="previewPicking ? 'true' : 'false'"
      aria-label="Pick element"
      :color="previewPicking ? 'primary' : undefined"
      :disabled="previewPickBusy || (!previewPicking && !previewPickAvailable)"
      icon="$adsClick"
      :loading="previewPickBusy"
      size="small"
      title="Show what this element uses"
      type="button"
      :variant="previewPicking ? 'tonal' : 'text'"
      @click="togglePreviewPick"
    />
    <v-btn
      :aria-describedby="previewSuspended ? undefined : suspendWarningId"
      :aria-label="previewSuspended ? 'Resume preview' : 'Suspend preview'"
      :icon="previewSuspended ? '$play' : '$pause'"
      size="small"
      :title="previewSuspended ? 'Resume preview' : 'Suspend preview — unload this page; unsaved page changes may be lost'"
      type="button"
      variant="text"
      @click="previewSuspended ? resumePreview() : suspendPreview()"
    />
    <!-- The title says this on hover only; a screen reader hears it with the button. -->
    <span :id="suspendWarningId" hidden>It unloads this page, and unsaved page changes may be lost.</span>
    <v-btn
      :disabled="!previewDisplayedAddress"
      icon="$contentCopy"
      size="small"
      title="Copy preview URL"
      type="button"
      variant="text"
      @click.prevent="copyPreviewUrl"
    />
    <v-btn
      v-for="action in launchActions"
      :key="action.id || action.href"
      :aria-label="action.label || 'Open in new tab'"
      icon="$openInNew"
      size="small"
      :title="action.label || action.href"
      type="button"
      variant="text"
      @click="openAction(action)"
    />
  </form>
</template>

<script setup>
// The Preview's client group: the page shown in this browser, its address,
// history and the actions on that page.
import { useId } from "vue";

const props = defineProps({
  surface: {
    required: true,
    type: /** @type {import("vue").PropType<import("@/composables/useVibe64OutputControlsSurface.js").Vibe64OutputControlsSurface>} */ (Object)
  }
});

const suspendWarningId = `vibe64-preview-suspend-warning-${useId()}`;
const addressErrorId = `vibe64-preview-address-error-${useId()}`;

/** @type {import("@/composables/useVibe64OutputControlsSurface.js").Vibe64OutputControlsSurface} */
const {
  copyPreviewUrl,
  goPreviewBack,
  launchActions,
  openAction,
  previewAddressBlur,
  previewAddressDraft,
  previewAddressError,
  previewAddressFocus,
  previewBackAvailable,
  previewBaseUrl,
  previewDisplayedAddress,
  previewPickAvailable,
  previewPickBusy,
  previewPicking,
  previewSuspended,
  reloadPreview,
  resetPreviewAddressDraft,
  resumePreview,
  submitPreviewAddress,
  suspendPreview,
  togglePreviewPick
} = props.surface;
</script>

<style scoped>
.vibe64-launch-controls__preview-nav {
  align-items: center;
  background: rgba(var(--v-theme-on-surface), 0.045);
  border: 1px solid rgb(var(--v-theme-outline-variant));
  border-radius: 8px;
  display: flex;
  flex: 1 1 19rem;
  gap: 0.02rem;
  max-width: min(23rem, 42vw);
  min-height: 2.05rem;
  min-width: min(13rem, 34vw);
  padding: 0 0.12rem;
  position: relative;
}

.vibe64-launch-controls__preview-address-error {
  background: rgb(var(--v-theme-error-container));
  border-radius: 6px;
  color: rgb(var(--v-theme-on-error-container));
  font-size: 0.78rem;
  left: 0;
  margin: 0;
  max-width: min(22rem, calc(100vw - 1.5rem));
  overflow-wrap: anywhere;
  padding: 0.25rem 0.5rem;
  position: absolute;
  top: calc(100% + 0.25rem);
  width: max-content;
  z-index: 5;
}

.vibe64-launch-controls__toolbar--teleported .vibe64-launch-controls__preview-nav {
  flex: 1 1 clamp(12rem, 24vw, 20rem);
  max-width: clamp(12rem, 24vw, 20rem);
  /* Never narrower than its buttons and the shortest address. */
  min-width: auto;
}

.vibe64-launch-controls__preview-nav:focus-within {
  border-color: rgba(var(--v-theme-primary), 0.42);
}

.vibe64-launch-controls__preview-nav--invalid {
  border-color: rgba(var(--v-theme-error), 0.48);
}

.vibe64-launch-controls__preview-address {
  background: transparent;
  border: 0;
  color: rgba(var(--v-theme-on-surface), 0.82);
  flex: 1 1 auto;
  font: inherit;
  font-size: 0.78rem;
  min-width: 5rem;
  outline: none;
  overflow: hidden;
  padding: 0 0.12rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vibe64-launch-controls__preview-address:focus {
  color: rgba(var(--v-theme-on-surface), 0.95);
}

@media (max-width: 980px) {
  .vibe64-launch-controls__toolbar--teleported.vibe64-launch-controls__toolbar--mobile-expanded .vibe64-launch-controls__preview-nav {
    grid-column: 2;
    grid-row: 1;
    max-width: none;
    min-width: 0;
    width: 100%;
  }

  .vibe64-launch-controls__preview-nav {
    flex: 0 0 min(18rem, 62vw);
    max-width: none;
    min-width: min(16rem, 58vw);
  }

  .vibe64-launch-controls__toolbar--teleported .vibe64-launch-controls__preview-nav {
    flex: 0 0 min(16rem, 66vw);
    max-width: none;
    min-width: min(13rem, 58vw);
  }
}
</style>
