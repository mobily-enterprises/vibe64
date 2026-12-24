<script setup>
import { computed } from "vue";
import { LongTextPreviewBlocks } from "@jskit-ai/assistant-core/client/conversation";
import { WORK_PLAN_ITEM_STATUS } from "@local/vibe64-terminals/shared/assistantWorkPlan";

// One run of a plan document in reading order: prose blocks and checklist items, each item with its status in words
// and an icon (workPlanItems): not started, waiting, working on, needs you, built, built with its tests passing,
// proven, or proven by hand, with the reason it needs the person or how it was proven by hand. Green is only for tests
// a run Vibe64 recorded, so the person tells test-proven from hand-proven at a glance. With `legend`, a short legend
// first says what each status shown means.
const props = defineProps({ sections: { type: Array, required: true }, legend: { type: Boolean, default: false } });

const STATUS = Object.freeze({
  ready: { icon: "$circle", color: undefined, meaning: "ready to start" },
  waiting: { icon: "$pending", color: undefined, meaning: "waits for an item it depends on" },
  working: { icon: "$playCircle", color: "primary", meaning: "being worked on now" },
  blocked: { icon: "$block", color: "warning", meaning: "waits for your answer or action" },
  built: { icon: "$build", color: undefined, meaning: "the code is written" },
  tested: { icon: "$checkCircleFilled", color: "success", meaning: "built, and a test run Vibe64 recorded passed" },
  proven: { icon: "$verified", color: "success", meaning: "its tests passed in a run Vibe64 recorded" },
  byHand: { icon: "$personCheck", color: undefined, meaning: "its Checked line names the run that proved it, or how it was proven where no automated check covers it" }
});

// The statuses this run shows, in the order work moves through them.
const shown = computed(() => Object.keys(STATUS).filter((status) => props.sections.some((section) => section.status === status)));
</script>

<template>
  <ul v-if="legend && shown.length" class="work-plan-legend text-body-small on-surface-variant mb-4" aria-label="Item statuses">
    <li v-for="status in shown" :key="status" class="work-plan-legend__entry">
      <v-icon :icon="STATUS[status].icon" :color="STATUS[status].color" size="16" aria-hidden="true" />
      <span><span class="text-high-emphasis">{{ WORK_PLAN_ITEM_STATUS[status] }}</span>: {{ STATUS[status].meaning }}</span>
    </li>
  </ul>
  <div
    v-for="(section, index) in sections" :key="index" :class="{ 'work-plan-item': section.status }"
    :data-status="section.status || undefined"
  >
    <template v-if="section.status">
      <v-icon class="work-plan-item__icon" :icon="STATUS[section.status].icon" :color="STATUS[section.status].color" size="20" aria-hidden="true" />
      <div class="work-plan-item__body">
        <p class="text-label-medium on-surface-variant work-plan-item__status" data-testid="vibe64-plan-item-status">
          {{ WORK_PLAN_ITEM_STATUS[section.status] }}<template v-if="section.detail"> · {{ section.detail }}</template>
        </p>
        <LongTextPreviewBlocks :blocks="section.blocks" />
      </div>
    </template>
    <LongTextPreviewBlocks v-else :blocks="section.blocks" />
  </div>
</template>

<style scoped>
.work-plan-legend { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; padding: 0; margin: 0; list-style: none; }
.work-plan-legend__entry { display: inline-flex; align-items: center; gap: 0.375rem; }
.work-plan-item { display: flex; align-items: flex-start; gap: 0.75rem; margin-block: 0.75rem; }
.work-plan-item__icon { flex: none; margin-top: 0.125rem; }
.work-plan-item__body { min-width: 0; flex: 1; }
.work-plan-item__status { margin: 0 0 0.125rem; overflow-wrap: anywhere; }
</style>
