<script setup>
import { computed, ref } from "vue";
import { ROUTE_VISIBILITY_PUBLIC } from "@jskit-ai/kernel/shared/support/visibility";
import { useCommand } from "@jskit-ai/http-web/client/composables/useCommand";
import { VIBE64_SESSIONS_API_SUFFIX, VIBE64_SURFACE_ID, vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";

// The pin and the message a press while another session is pinned shows: the header's attributes go to the pin itself.
defineOptions({ inheritAttrs: false });
const props = defineProps({
  session: { type: Object, required: true },
  sessionsApiPath: { type: String, required: true },
  refresh: { type: /** @type {import("vue").PropType<() => Promise<unknown>>} */ (Function), required: true },
  // Session actions lists the pin when the header has no room for it.
  listItem: Boolean
});
const pinned = computed(() => props.session.pinnedSessionId === props.session.sessionId);
const anotherPinned = computed(() => Boolean(props.session.pinnedSessionId) && !pinned.value);
const pending = ref(false);
const label = computed(() => {
  if (pending.value) return "Updating session pin…";
  if (anotherPinned.value) return "Unpin the project's pinned session first";
  return pinned.value ? "Unpin session" : "Pin session as project source";
});
const path = vibe64SessionPath(props.sessionsApiPath, props.session.sessionId, "/pin");
const command = useCommand({
  access: "never", apiSuffix: VIBE64_SESSIONS_API_SUFFIX, placementSource: "vibe64.sessions.pin",
  buildRawPayload: () => ({ pinned: !pinned.value }),
  buildCommandOptions: () => ({ method: "PATCH", path }),
  fallbackRunError: "The session pin could not be changed.", suppressSuccessMessage: true,
  ownershipFilter: ROUTE_VISIBILITY_PUBLIC, surfaceId: VIBE64_SURFACE_ID, writeMethod: "PATCH"
});

// A press while another session is pinned says why, where touch and keyboard people see it: a disabled button never
// shows its title.
const ANOTHER_PINNED_REASON = "Another session is the project's pinned source. Unpin it before pinning this one.";
const reasonShown = ref(false);

async function press() {
  if (anotherPinned.value) {
    reasonShown.value = true;
    return;
  }
  await toggle();
}

async function toggle() {
  if (pending.value || anotherPinned.value) return;
  pending.value = true;
  try {
    await command.run();
    await props.refresh();
  } catch {
    // useCommand has already shown the failure.
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <v-list-item
    v-if="listItem"
    v-bind="$attrs"
    :prepend-icon="pinned ? '$keepFilled' : '$keep'"
    :title="pinned ? 'Unpin session' : 'Pin session'"
    :subtitle="pinned ? 'Stop using it as the project source' : label"
    :aria-pressed="pinned"
    :aria-busy="pending"
    :disabled="pending || anotherPinned"
    min-height="48"
    @click="toggle"
  />
  <v-btn
    v-else
    v-bind="$attrs"
    class="studio-autopilot__header-action"
    :class="{ 'studio-autopilot__header-action--unavailable': anotherPinned }"
    :icon="pinned ? '$keepFilled' : '$keep'"
    :aria-label="label"
    :title="label"
    :aria-pressed="pinned"
    :aria-busy="pending"
    :aria-disabled="anotherPinned ? 'true' : undefined"
    :disabled="pending"
    variant="text"
    @click="press"
  />
  <v-snackbar
    v-if="reasonShown"
    v-model="reasonShown"
    location="bottom center"
    role="status"
    :timeout="6000"
  >
    {{ ANOTHER_PINNED_REASON }}
  </v-snackbar>
</template>

<style scoped>
.studio-autopilot__header-action--unavailable {
  cursor: not-allowed;
  opacity: var(--v-disabled-opacity, 0.38);
}
</style>
