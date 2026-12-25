<script setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { clearTrainingGuide, currentTrainingGuideElement, trainingGuide, useTrainingGuideOverlay } from "./trainingGuide.js";
import { placeGuideCaption } from "./guideCaptionPlacement.js";
import { hasWindowFunction } from "./browser.js";

// A coach mark over one real Vibe64 control: a soft spotlight, a ring with a
// ripple and a short caption pointing at it. It never takes input: the
// learner clicks the control underneath themselves, also through the
// translucent caption. A timed guide clears on the first click or key that acts or cancels (not Tab or the arrows, which a keyboard
// learner presses to reach the control).
useTrainingGuideOverlay();
const rect = ref(null);
const caption = ref(null);
const captionSize = ref(null);
const keepClear = ref([]);
const lifetime = ref(0);
const reducedMotion = ref(hasWindowFunction("matchMedia") && Boolean(globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches));
let frame = 0;
let timer = null;
let element = null;

function stop() {
  if (frame && hasWindowFunction("cancelAnimationFrame")) globalThis.cancelAnimationFrame(frame);
  frame = 0;
  clearTimeout(timer);
  timer = null;
  globalThis.document?.removeEventListener("pointerdown", dismiss, true);
  globalThis.document?.removeEventListener("keydown", dismissOnKey, true);
}
function dismiss() {
  clearTrainingGuide(trainingGuide.value?.id);
}
// Keys a keyboard learner uses to reach the ringed control keep the guide on; only a key that acts or cancels clears it.
const NAVIGATION_KEYS = new Set(["Tab", "Shift", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
function dismissOnKey(event) {
  if (!NAVIGATION_KEYS.has(event?.key)) dismiss();
}
// The caption stays off the lesson step bar the learner is reading.
const KEEP_CLEAR_SELECTOR = '[data-vibe64-guide="lesson-bar"]';
function box(target) {
  const { top, left, width, height } = target.getBoundingClientRect();
  return { top, left, width, height };
}
function measure() {
  const guide = trainingGuide.value;
  if (!guide) return;
  // The learner moved on (or the view changed): the ring would point at nothing.
  element = currentTrainingGuideElement({ ...guide, element });
  if (!element) {
    clearTrainingGuide(guide.id);
    return;
  }
  rect.value = box(element);
  keepClear.value = [...(globalThis.document?.querySelectorAll(KEEP_CLEAR_SELECTOR) || [])].map(box);
  captionSize.value = caption.value?.getBoundingClientRect ? box(caption.value) : null;
  if (hasWindowFunction("requestAnimationFrame")) frame = globalThis.requestAnimationFrame(measure);
}
watch(trainingGuide, guide => {
  stop();
  rect.value = null;
  element = guide?.element || null;
  if (!guide) return;
  // A guide without a time limit stays until its owner clears it.
  if (Number.isFinite(guide.expiresAt)) {
    lifetime.value = Math.max(0, guide.expiresAt - Date.now());
    timer = setTimeout(() => clearTrainingGuide(guide.id), lifetime.value);
    globalThis.document?.addEventListener("pointerdown", dismiss, true);
    globalThis.document?.addEventListener("keydown", dismissOnKey, true);
  }
  measure();
}, { immediate: true });
onBeforeUnmount(stop);

const pad = 6;
const gap = 14;
const captionMaxWidth = 352;
const ring = computed(() => rect.value && {
  top: rect.value.top - pad, left: rect.value.left - pad,
  width: rect.value.width + pad * 2, height: rect.value.height + pad * 2
});
const ringStyle = computed(() => ring.value && {
  top: `${ring.value.top}px`, left: `${ring.value.left}px`, width: `${ring.value.width}px`, height: `${ring.value.height}px`
});
// Until the caption has rendered once, its size is estimated at full width.
const captionWidth = computed(() => Math.min(captionMaxWidth, (globalThis.innerWidth || captionMaxWidth + 16) - 16));
const placement = computed(() => ring.value && placeGuideCaption({
  ring: ring.value,
  caption: captionSize.value || { width: captionWidth.value, height: 56 },
  viewport: { width: globalThis.innerWidth || 0, height: globalThis.innerHeight || 0 },
  avoid: keepClear.value,
  gap
}));
const captionStyle = computed(() => placement.value && {
  top: `${placement.value.top}px`, left: `${placement.value.left}px`, maxWidth: `${captionWidth.value}px`,
  "--training-guide-arrow": `${placement.value.arrow}px`, "--training-guide-lifetime": `${lifetime.value}ms`
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="trainingGuide && rect"
      class="training-guide-overlay"
      :class="{ 'training-guide-overlay--still': reducedMotion }"
      :data-guide-step="trainingGuide.step"
      aria-live="polite"
    >
      <div class="training-guide-overlay__spotlight" :style="ringStyle" aria-hidden="true" />
      <div class="training-guide-overlay__ring" :style="ringStyle" />
      <div
        v-if="trainingGuide.caption"
        ref="caption"
        class="training-guide-overlay__caption"
        :class="`training-guide-overlay__caption--${placement.side}`"
        :style="captionStyle"
      >
        <v-icon class="training-guide-overlay__caption-icon" icon="$touchApp" size="20" aria-hidden="true" />
        <span class="training-guide-overlay__caption-text">{{ trainingGuide.caption }}</span>
        <span v-if="Number.isFinite(trainingGuide.expiresAt)" class="training-guide-overlay__timer" aria-hidden="true" />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.training-guide-overlay {
  --training-guide-accent-rgb: var(--v-theme-primary, 37, 99, 235);
  --training-guide-accent: rgb(var(--training-guide-accent-rgb));
  --training-guide-on-accent: rgb(var(--v-theme-on-primary, 255, 255, 255));
  --training-guide-radius: var(--v64-shape-md, 12px);
  --training-guide-ease: var(--v64-ease-emphasized-decelerate, cubic-bezier(0.05, 0.7, 0.1, 1));
  --training-guide-enter: var(--v64-duration-long, 500ms);
  inset: 0;
  pointer-events: none;
  position: fixed;
  z-index: 3000;
}

/* A gentle scrim with a hole over the control: the rest of the app recedes. */
.training-guide-overlay__spotlight {
  animation: training-guide-scrim var(--training-guide-enter) var(--training-guide-ease) both;
  border-radius: var(--training-guide-radius);
  box-shadow: 0 0 0 200vmax rgba(var(--v-theme-scrim), 0.24);
  position: fixed;
}

/* The ring lands on the control, haloed in the lowest surface tone so it reads on any surface. */
.training-guide-overlay__ring {
  animation: training-guide-land var(--training-guide-enter) var(--training-guide-ease) both;
  border: 3px solid var(--training-guide-accent);
  border-radius: var(--training-guide-radius);
  box-shadow:
    inset 0 0 0 1.5px rgba(var(--v-theme-surface-container-lowest), 0.9),
    0 0 0 1.5px rgba(var(--v-theme-surface-container-lowest), 0.9),
    0 0 22px 3px rgba(var(--training-guide-accent-rgb), 0.5);
  position: fixed;
}
/* Two staggered ripples radiate outward from the ring. */
.training-guide-overlay__ring::before,
.training-guide-overlay__ring::after {
  animation: training-guide-ripple 2s var(--training-guide-ease) var(--training-guide-enter) infinite both;
  border: 2px solid rgba(var(--training-guide-accent-rgb), 0.6);
  border-radius: calc(var(--training-guide-radius) + 5px);
  content: "";
  inset: -6px;
  position: absolute;
}
.training-guide-overlay__ring::after {
  animation-delay: calc(var(--training-guide-enter) + 1s);
}

/* The coach-mark caption: a filled M3 rich tooltip with a pointer, slightly
   translucent because clicks pass through it to the controls underneath. */
.training-guide-overlay__caption {
  align-items: center;
  animation: training-guide-caption-below var(--training-guide-enter) var(--training-guide-ease) 90ms both;
  background: rgba(var(--training-guide-accent-rgb), 0.88);
  border-radius: var(--training-guide-radius);
  box-shadow: var(--v64-elevation-3),
    0 10px 28px rgba(var(--training-guide-accent-rgb), 0.28);
  box-sizing: border-box;
  color: var(--training-guide-on-accent);
  display: flex;
  font: var(--v64-type-label-lg, 500 0.875rem/1.25rem system-ui, sans-serif);
  font-weight: 650;
  gap: var(--v64-space-2, 8px);
  letter-spacing: 0.01em;
  padding: 10px 16px 13px 10px;
  position: fixed;
  width: max-content;
}
.training-guide-overlay__caption--above {
  animation-name: training-guide-caption-above;
}
.training-guide-overlay__caption--right {
  animation-name: training-guide-caption-right;
}
.training-guide-overlay__caption--left {
  animation-name: training-guide-caption-left;
}
/* The pointer sits on the edge facing the ring, at --training-guide-arrow.
   Only its outer half is drawn, so the translucent fills never double up. */
.training-guide-overlay__caption::before {
  background: inherit;
  border-radius: 2px;
  clip-path: polygon(0 0, 100% 0, 0 100%);
  content: "";
  height: 12px;
  left: calc(var(--training-guide-arrow, 24px) - 6px);
  position: absolute;
  top: -6px;
  transform: rotate(45deg);
  width: 12px;
}
.training-guide-overlay__caption--above::before {
  bottom: -6px;
  clip-path: polygon(100% 0, 100% 100%, 0 100%);
  top: auto;
}
.training-guide-overlay__caption--right::before,
.training-guide-overlay__caption--left::before {
  top: calc(var(--training-guide-arrow, 24px) - 6px);
}
.training-guide-overlay__caption--right::before {
  clip-path: polygon(0 0, 100% 100%, 0 100%);
  left: -6px;
}
.training-guide-overlay__caption--left::before {
  clip-path: polygon(0 0, 100% 0, 100% 100%);
  left: auto;
  right: -6px;
}
.training-guide-overlay__caption--inside::before {
  display: none;
}
.training-guide-overlay__caption-icon {
  background: color-mix(in srgb, var(--training-guide-on-accent) 22%, transparent);
  border-radius: 999px;
  box-sizing: content-box;
  flex: 0 0 auto;
  padding: 5px;
}
.training-guide-overlay__caption-text {
  min-width: 0;
  overflow-wrap: anywhere;
}
/* The ring's real remaining time, draining along the caption's lower edge. */
.training-guide-overlay__timer {
  animation: training-guide-timer var(--training-guide-lifetime, 8000ms) linear both;
  background: currentColor;
  border-radius: 999px;
  bottom: 5px;
  height: 2px;
  left: 50px;
  opacity: 0.5;
  position: absolute;
  right: 16px;
  transform-origin: left center;
}

.training-guide-overlay--still *,
.training-guide-overlay--still *::before,
.training-guide-overlay--still *::after {
  animation: none !important;
}
.training-guide-overlay--still .training-guide-overlay__ring::before,
.training-guide-overlay--still .training-guide-overlay__ring::after,
.training-guide-overlay--still .training-guide-overlay__timer {
  display: none;
}

@keyframes training-guide-scrim {
  from { box-shadow: 0 0 0 200vmax rgba(var(--v-theme-scrim), 0); }
}
@keyframes training-guide-land {
  from { opacity: 0; transform: scale(1.4); }
}
@keyframes training-guide-ripple {
  0% { opacity: 0.85; transform: scale(1); }
  70%, 100% { opacity: 0; transform: scale(1.22); }
}
@keyframes training-guide-caption-below {
  from { opacity: 0; transform: translateY(-10px) scale(0.94); }
}
@keyframes training-guide-caption-above {
  from { opacity: 0; transform: translateY(10px) scale(0.94); }
}
@keyframes training-guide-caption-right {
  from { opacity: 0; transform: translateX(-10px) scale(0.94); }
}
@keyframes training-guide-caption-left {
  from { opacity: 0; transform: translateX(10px) scale(0.94); }
}
@keyframes training-guide-timer {
  from { transform: scaleX(1); }
  to { transform: scaleX(0); }
}
@media (prefers-reduced-motion: reduce) {
  .training-guide-overlay *,
  .training-guide-overlay *::before,
  .training-guide-overlay *::after { animation: none !important; }
  .training-guide-overlay__ring::before,
  .training-guide-overlay__ring::after,
  .training-guide-overlay__timer { display: none; }
}
</style>
