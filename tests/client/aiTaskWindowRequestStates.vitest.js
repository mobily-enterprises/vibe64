// The AI task window's quiet states: a button whose request is on its way cannot be pressed again, the steps say
// their state in words, and the tray's spinner stands still for a person who asks for less motion.
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectAiTask } from "../../packages/vibe64-ai-tasks/src/client/aiTaskProjection.js";
import { VIBE64_AI_TASKS_KEY } from "../../packages/vibe64-ai-tasks/src/client/aiTaskKey.js";
import Vibe64AiTaskProgress from "../../packages/vibe64-ai-tasks/src/client/Vibe64AiTaskProgress.vue";
import Vibe64AiTaskTray from "../../packages/vibe64-ai-tasks/src/client/Vibe64AiTaskTray.vue";
import Vibe64AiTaskWindow from "../../packages/vibe64-ai-tasks/src/client/Vibe64AiTaskWindow.vue";

// The dialog's overlay renders nothing on a server; this one shows its content while open.
vi.mock("vuetify/components/VDialog", async () => {
  const { defineComponent: define, h: render } = await import("vue");
  return {
    VDialog: define({
      inheritAttrs: false,
      props: { modelValue: Boolean },
      setup: (props, { slots }) => () => render("div", { "data-dialog": "" }, props.modelValue ? slots.default?.() : [])
    })
  };
});

function task(fields = {}) {
  return {
    id: "task-1", kind: "publish", title: "Fix Publish", noun: "fix", tray: "Fixing Publish…",
    steps: ["The AI repairs what stopped Publish", "Vibe64 checks Publish"],
    check: { by: "vibe64", label: "Checking Publish…", retryLimit: 3, output: "", unstoppable: "", whileAiWorks: null },
    revision: 1, phase: "working", active: true, reason: "", message: "", waiting: false, checkRunning: false,
    mainChatSince: "", problem: { key: "publish", summary: "Publish can't start.", details: "" }, conflictReview: "",
    conflictPaths: [], startedBy: null, endedBy: null, attempt: 1, report: "", log: [], diagnostic: "",
    ...fields
  };
}

async function html(component, props, provided = null) {
  const app = createSSRApp(defineComponent({ render: () => h(component, props) }));
  app.use(createVuetify({ ssr: true }));
  if (provided) app.provide(VIBE64_AI_TASKS_KEY, provided);
  return (await renderToString(app)).replace(/<!--[\s\S]*?-->/g, "");
}

function windowHtml(fields, sourceFields = {}) {
  const shown = task(fields);
  const noop = () => {};
  const source = {
    task: shown, projection: projectAiTask(shown, { viewerId: "ana" }), open: true, view: "progress",
    cancelRequested: false, closing: false, acting: false, transcriptOpen: false, error: "",
    setView: noop, setTranscript: noop, hide: noop, cancel: async () => {}, close: async () => {}, run: noop,
    returnFocusTarget: () => null, ...sourceFields
  };
  return html(Vibe64AiTaskWindow, { source, commentary: [], output: false });
}

/** The opening tag of the first button that carries `marker`. */
function buttonTag(page, marker) {
  const found = page.match(new RegExp(`<button[^>]*${marker}[^>]*>`));
  expect(found, `no button carries ${marker}`).not.toBeNull();
  return found[0];
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the AI task window's buttons while a request is on its way", () => {
  const STUCK = { phase: "needs_you", reason: "check_stuck", message: "Publish still can't start." };

  it("lets Check now be pressed when nothing is on its way, and holds it while its request is", async () => {
    expect(buttonTag(await windowHtml(STUCK), "data-vibe64-ai-task-action=\"check\"")).not.toMatch(/disabled/);
    expect(buttonTag(await windowHtml(STUCK, { acting: true }), "data-vibe64-ai-task-action=\"check\"")).toMatch(/disabled/);
  });

  it("holds Close while it closes, so a second press never reaches a task that has gone", async () => {
    const ended = { phase: "done", active: false, message: "Publish can start." };
    expect(buttonTag(await windowHtml(ended), "data-vibe64-ai-task-close")).not.toMatch(/disabled/);
    expect(buttonTag(await windowHtml(ended, { closing: true }), "data-vibe64-ai-task-close")).toMatch(/disabled/);
  });

  it("never holds Cancel back while another request is on its way", async () => {
    expect(buttonTag(await windowHtml({}, { acting: true }), "data-vibe64-ai-task-cancel")).not.toMatch(/disabled/);
  });
});

describe("the steps of a task say their state in words", () => {
  it("names done, in progress and not started for a person who cannot see the icons", async () => {
    const shown = task({ phase: "checking", checkRunning: true });
    const projection = projectAiTask(shown, { viewerId: "ana" });
    const page = await html(Vibe64AiTaskProgress, { task: shown, projection, output: false, commentary: [] });
    const steps = [...page.matchAll(/<li[^>]*ai-task-progress__step[^>]*>([\s\S]*?)<\/li>/g)].map(([, inner]) => inner);
    expect(steps).toHaveLength(2);
    const states = steps.map(inner => inner.match(/class="ai-task-progress__state"[^>]*>([^<]*)</)?.[1]);
    expect(states).toEqual(["Done", "In progress"]);
    expect(page.match(/<li[^>]*aria-current="step"/g)).toHaveLength(1);
  });

  it("names a failed step and one still to come", async () => {
    const shown = task({ phase: "needs_you", reason: "ai_stuck" });
    const projection = { ...projectAiTask(shown, { viewerId: "ana" }), steps: [
      { label: "First", state: "failed", attempt: "" }, { label: "Second", state: "pending", attempt: "" }
    ] };
    const page = await html(Vibe64AiTaskProgress, { task: shown, projection, output: false, commentary: [] });
    expect([...page.matchAll(/class="ai-task-progress__state"[^>]*>([^<]*)</g)].map(([, word]) => word))
      .toEqual(["Failed", "Not started yet"]);
  });
});

describe("the tray's spinner and reduced motion", () => {
  const tray = { task: { title: "Fix Publish" }, projection: { glyph: "working", tray: "Fixing Publish…" }, show() {} };

  it("spins for a person who has not asked for less motion", async () => {
    expect(await html(Vibe64AiTaskTray, {}, tray)).toContain("v-progress-circular--indeterminate");
  });

  it("stands still, as a ring, for a person who has", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const page = await html(Vibe64AiTaskTray, {}, tray);
    expect(page).toContain("v-progress-circular");
    expect(page).not.toContain("v-progress-circular--indeterminate");
  });
});
