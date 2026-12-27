<template>
  <v-btn
    :aria-busy="label === WORDS.button.opening ? 'true' : undefined"
    class="vibe64-ai-task-button"
    data-vibe64-ai-task-button
    :disabled="disabled"
    prepend-icon="$smartToy"
    size="small"
    :title="title"
    type="button"
    variant="tonal"
    @click="activate"
  >
    {{ label }}
    <template v-if="linked" #append><v-icon icon="$arrowForward" size="16" aria-hidden="true" /></template>
  </v-btn>
</template>

<script setup>
import { computed, inject, watch } from "vue";
import { AI_TASK_MESSAGES as WORDS } from "./aiTaskMessages.js";
import { VIBE64_AI_TASKS_KEY } from "./aiTaskKey.js";
import { AI_TASK_PHASES, aiTaskEnded } from "../shared/aiTaskPhases.js";

const props = defineProps({
  kind: {
    required: true,
    type: String
  },
  // Whether this person may start one. An open task can always be looked at.
  allowed: {
    required: true,
    type: Boolean
  },
  title: {
    required: true,
    type: String
  },
  // What only this page knows about the problem; most kinds read it all on the server.
  input: {
    required: true,
    type: Object
  }
});

// A view reloads what its fix changed once the fix is proved Done.
const emit = defineEmits(["done"]);
const tasks = /** @type {import("./useAiTaskHost.js").AiTaskHost} */ (inject(VIBE64_AI_TASKS_KEY));
const own = computed(() => tasks.task?.kind === props.kind ? tasks.task : null);
const linked = computed(() => Boolean(own.value));
const label = computed(() => {
  if (tasks.starting) return WORDS.button.opening;
  if (!own.value) return WORDS.button.fix;
  return tasks.projection.ended ? WORDS.button.result : WORDS.button.busy;
});
const disabled = computed(() => !own.value && (!props.allowed || tasks.starting));

watch(() => own.value?.phase === AI_TASK_PHASES.DONE ? own.value.id : "", (doneId) => {
  if (doneId) emit("done");
});

/**
 * The open task of this kind shows at once; a person who may start one still sends their press while it runs, which the
 * server counts for the open task (one Colleague opened, say) and answers with it. The server refuses it when the
 * kind's problem moved while the task works (the AI's edits changed what its key reads): the press then only shows the
 * task, quietly, since the window shows the very task the refusal names. An ended task's press (See result) asks the
 * server, which shows that task while its kind has no problem or still has the task's own, so its fix never runs again
 * on its own result; a newer problem of its kind (Update failed again, say) closes it and starts that problem's fix.
 * A person who may not start one only looks at it.
 * @param {MouseEvent} event
 */
function activate(event) {
  const opener = /** @type {HTMLElement} */ (event.currentTarget);
  if (!own.value) {
    void tasks.start(props.kind, opener, props.input);
    return;
  }
  if (aiTaskEnded(own.value) && props.allowed) {
    void tasks.start(props.kind, opener, props.input, { showEnded: true });
    return;
  }
  void tasks.show(opener);
  if (props.allowed) void tasks.start(props.kind, opener, props.input, { quiet: true });
}
</script>

<style scoped>
.vibe64-ai-task-button {
  block-size: auto;
  max-inline-size: 100%;
  min-block-size: 1.75rem;
  min-inline-size: min(8.5rem, 100%);
  white-space: normal;
}
</style>
