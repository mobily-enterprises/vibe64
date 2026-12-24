import { createRenderer, createSSRApp, h, nextTick, ref, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

const feedback = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("@jskit-ai/shell-web/client/error", () => ({ useShellWebErrorRuntime: () => feedback }));
// Report a problem, available only where a test gives the card the app's shell.
const problemReport = vi.hoisted(() => ({ available: false, open: vi.fn() }));
vi.mock("../../src/composables/useProblemReport.js", () => ({ useProblemReport: () => problemReport }));
import { assistantNextStep } from "@local/vibe64-terminals/shared/assistantNextStep";
import { workPlanStatusLine } from "@local/vibe64-terminals/shared/assistantWorkPlan";
import { CHECK_FAILED_AFTER_FIX, planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import NextStep from "../../src/components/studio/vibe64-session/Vibe64NextStep.vue";

// The next step above Main chat's message box, rendered from assistantNextStep as the chat gives it: what waits, its
// one action, and the action that stops it starting by itself.
let app;
// Each mounted card is unmounted once, by the test that mounted it.
afterEach(() => { app?.unmount(); app = null; feedback.report.mockReset(); problemReport.available = false; });
function mount(request, { width, step = null } = {}) {
  const props = ref({ request, step: assistantNextStep({ request, step, mode: "auto" }), active: true });
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  // One component for the whole test: a new one per render would mount a new card each time the props change.
  const component = { ...NextStep, render: () => null };
  app = renderer.createApp({ render: () => h(component, props.value) });
  app.use(width ? vuetify(width) : createVuetify());
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { props };
}

// A request runs or it ended (10 Dec 2026: none waits for a Continue): an ended one, unless a test says otherwise.
const request = (stage = "review", delivery = "pending", extra = {}) => ({ messageId: "workflow", status: "complete",
  stage, workflow: true, delivery, resolvedMode: "junior", followup: { messageId: "followup" }, ...extra });
// A plan ready to start: Implement plan is its next step, once what answered has ended.
const READY = { step: "implementation", items: 2, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Required-name validation" }],
  blocked: [], waiting: [] };
// A phone (360 px) or a computer's width, as Vuetify's display reads it.
const vuetify = (width = 1280) => createVuetify({ ssr: { clientWidth: width, clientHeight: 800 } });
async function render(value, selection, { mode = "auto", busy = "", pendingAction = "", actionError = "", width, step: plan = null } = {}) {
  const step = assistantNextStep({ request: value, step: plan, selection, mode, busy, pendingAction });
  const instance = createSSRApp(NextStep, { request: value, step, actionError });
  instance.use(vuetify(width));
  return renderToString(instance);
}
// The card's one row, and what More holds (closed: v-show's display: none).
const ROW_END = /<div[^>]*vibe64-next-step__more-text/u;
const row = (html) => html.slice(0, html.search(ROW_END));
const more = (html) => html.slice(html.search(ROW_END));
const STOP = />\s*Stop\s*</u;
const CONTINUE = />\s*Continue\s*</u;

it("keeps normal routing and active review in chat, with no step above the message box", async () => {
  for (const delivery of ["routing", "sending", "accepted"]) {
    const value = request("review", delivery, { status: "working", outcome: { decision: "handoff", explanation: "Ready for review." } });
    const html = await render(value);
    expect(html).not.toContain("vibe64-next-step"); expect(html).not.toContain("Ready for review.");
  }
});

// A project, 10 Dec 2026: "Waits for you: changing the plan", Continue, and the same answer again. A request that ended
// without finishing says why, and offers nothing to press: the person's next message goes on.
it("says why a request ended early, with no Continue and no Stop, at every stage", async () => {
  for (const stage of ["planning", "implementation", "review"]) {
    const value = request(stage, "accepted", { error: `The ${stage} turn ended without reporting how far it got. Send a message to go on.` });
    const html = await render(value, null, { mode: "senior" });
    expect(html).not.toMatch(CONTINUE); expect(html).not.toMatch(STOP);
    expect(html).not.toContain("Implement plan"); expect(html).not.toContain("Waits for you");
    expect(html).toContain("Stopped before it finished."); expect(html).toContain(value.error);
  }
});

it("keeps a long explanation under Details, closed, with the step's action outside it", async () => {
  const value = request("planning", "accepted", { error: "Planning finished; explicit implementation authorization is required." });
  const html = await render(value, null, { step: READY });
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/u)?.[0];
  expect(details).toContain("Details"); expect(details).toContain(value.error);
  expect(details).not.toMatch(/<details[^>]*\bopen/u);
  expect(details).not.toContain("Implement plan");
  // The Details are behind More, closed; the action is on the row.
  expect(more(html)).toContain(details); expect(more(html)).toMatch(/^<div[^>]*style="display:none;?"/u);
  expect(row(html)).toContain("Implement plan");
});

it("keeps the AI's wait in the conversation, with only Implement plan above the message box", async () => {
  const explanation = "The saved plan needs implementation approval.";
  const html = await render(request("planning", "accepted", { outcome: { decision: "wait", explanation } }), null, { step: READY });
  expect(html).toContain("Implement plan"); expect(html).toContain("View plan");
  expect(html).not.toContain(explanation); expect(html).not.toContain("Details");
  expect(html).not.toContain("Planning waiting");
  const recovery = await render(request("planning", "uncertain", { error: "Delivery receipt lost.", outcome: { explanation } }));
  expect(recovery).toContain("Delivery receipt lost."); expect(recovery).toContain("Check delivery");
});

it("shows Check delivery without Stop for an unconfirmed delivery", async () => {
  for (const stage of ["planning", "implementation", "review"]) {
    const html = await render(request(stage, "uncertain"));
    expect(html).toContain("Check delivery"); expect(html).not.toMatch(STOP);
  }
});

it("keeps a refused action visible beside it", async () => {
  const html = await render(request("review", "uncertain"), null, { actionError: "The delivery check was refused." });
  expect(html).toContain("Check delivery");
  expect(html).toContain("The delivery check was refused.");
  expect(html).toContain('role="alert"');
});

it("offers no Continue for a request the person stopped: it ended, and their next message goes on", async () => {
  const value = request("implementation", "accepted", { stopped: true, followup: null });
  expect(assistantNextStep({ request: value })?.primary ?? null).toBe(null);
  const html = await render(value); expect(html).not.toMatch(CONTINUE); expect(html).not.toContain("Paused");
});

it("offers Implement plan and View plan only for a plan ready to start, once what answered has ended", async () => {
  const value = request("planning", "accepted", { workflow: false });
  const html = await render(value, null, { step: READY });
  // Nothing runs, so it offers no Stop: Stop is only for what runs.
  expect(html).not.toMatch(STOP);
  expect(html).toContain("Implement plan"); expect(html).toContain("View plan"); expect(html).not.toMatch(CONTINUE);
  for (const changed of [{ delivery: "uncertain" }, { status: "working" }, { helper: { executionId: "pending-cleanup" } }]) {
    expect(await render({ ...value, ...changed }, null, { step: READY })).not.toContain("Implement plan");
  }
  for (const step of [null, { ...READY, built: 1 }, { ...READY, planState: record() }]) {
    expect(await render(value, null, { step })).not.toContain("Implement plan");
  }
  // A Senior or Junior chat's ready plan offers it too (21 Dec 2026, mobilynet: every stop shows its action); a Custom
  // chat's doesn't, since Vibe64 starts no building turn there.
  expect(await render(value, null, { mode: "senior", step: READY })).toContain("Implement plan");
  expect(await render(value, null, { mode: "custom", step: READY })).not.toContain("Implement plan");
  const busy = await render(value, null, { busy: "turn", step: READY });
  expect(busy).toMatch(/disabled[^>]*>[\s\S]*?Implement plan/u);
  // A held action says why beside it, and the button points at that reason.
  expect(busy).toContain("Implement plan is available when this answer ends.");
  expect(busy).toMatch(/aria-describedby="([^"]+)"[\s\S]*?Implement plan[\s\S]*$/u);
  const described = busy.match(/<button[^>]*aria-describedby="([^"]+)"/u)[1];
  expect(busy).toContain(`id="${described}"`);
});

it("says why an action can't be pressed while an answer runs, and when it can", async () => {
  // Seen on 25 Nov 2026: a greyed-out action with no reason, while the assistant answered a question.
  const ready = request("planning", "accepted", { workflow: false });
  const html = await render(ready, null, { busy: "turn", step: READY });
  expect(html).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Implement plan/u);
  expect(html).toContain("Implement plan is available when this answer ends.");
  for (const [busy, reason] of [["message", "Implement plan is available once your message is sent."],
    ["voice", "Implement plan is available once your spoken message is sent."]]) {
    expect(await render(ready, null, { busy, step: READY })).toContain(reason);
  }
  const idle = await render(ready, null, { step: READY });
  expect(idle).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Implement plan/u);
  expect(idle).not.toContain("is available");
  // Check delivery only reads the saved attempt, so it stays available, with no reason, during an answer.
  const checking = await render(request("implementation", "uncertain"), null, { mode: "senior", busy: "turn" });
  expect(checking).toContain("Check delivery"); expect(checking).not.toContain("is available");
  expect(checking).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Check delivery/u);
});

it("keeps first delivery failures in their message bubble", () => {
  expect(assistantNextStep({ request: request(null, "failed", { followup: null, workflow: false, error: "Reconnect the AI" }) })).toBe(null);
});

it("keeps a cleanup failure until the helper's ownership is resolved", async () => {
  const value = request(null, "failed", { stopped: true, workflow: false, followup: null, helper: { executionId: "owned" }, error: "Cleanup failed" });
  expect(await render(value)).toContain("Cleanup failed");
  expect(assistantNextStep({ request: { ...value, helper: null } })).toBe(null);
});

it("does not replay waiting or stopped steps when restored or when hidden", async () => {
  const f = mount(request("review", "pending", { stopped: true })); await nextTick(); expect(feedback.report).not.toHaveBeenCalled();
  f.props.value = { active: false, request: request("review", "accepted", { status: "working" }) }; await nextTick();
  f.props.value = { ...f.props.value, request: request("review", "accepted", { stopped: true }) }; await nextTick();
  expect(feedback.report).not.toHaveBeenCalled();
});

it("reports a newly stopped active workflow once through the snackbar, naming who stopped it, never you", async () => {
  const f = mount(request("review", "accepted", { status: "working" }));
  const stoppedBy = { by: "person", name: "Ana", at: "2026-12-03T14:03:00.000Z" };
  f.props.value = { ...f.props.value, request: request("review", "accepted", { stopped: true, stoppedBy }) }; await nextTick();
  expect(feedback.report).toHaveBeenCalledWith(expect.objectContaining({ message: "Stopped by Ana.", channel: "snackbar" }));
  f.props.value = { ...f.props.value, request: { ...f.props.value.request } }; await nextTick(); expect(feedback.report).toHaveBeenCalledTimes(1);
});

it("explains an old unconfirmed attempt after changing assistants, keeping its receipt", async () => {
  const original = { engineId: "claude", modelProviderId: "anthropic", modelId: "opus", agentId: "claude", variantId: "medium" };
  const selection = { engineId: "codex", modelProviderId: "openai", modelId: "gpt-6-astra", agentId: "codex", variantId: "high" };
  const value = request("implementation", "uncertain", { stopped: true, attemptedMessageId: "original-delivery", deliverySelection: original, error: "Original receipt unknown." });
  expect(assistantNextStep({ request: value }).headline).not.toBe("Previous assistant delivery unconfirmed");
  const html = await render(value, selection); expect(html).toContain("Previous assistant delivery unconfirmed");
  expect(html).toContain("Send a new message to continue with your selected assistant."); expect(html).toContain("Check delivery only checks the previous attempt.");
  expect(html).toContain("Check delivery"); expect(value.attemptedMessageId).toBe("original-delivery");
});

it("labels the submitted action at once, keeping its focus, and offers nothing else meanwhile", async () => {
  const value = request("planning", "accepted", { workflow: false });
  const html = await render(value, null, { pendingAction: "implement", step: READY });
  expect(html).toContain("Starting…");
  // Pending, not disabled: the pressed button keeps keyboard focus (v-pending).
  expect(html).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Implement plan/u);
  expect(html).not.toContain("View plan"); expect(html).not.toMatch(STOP);
  expect(await render(value, null, { pendingAction: "implement", step: READY, width: 360 }), "nor behind More on a phone").not.toContain("View plan");
  expect(await render({ ...value, delivery: "uncertain" }, null, { pendingAction: "check" })).toContain("Checking…");
  expect(await render(value, null, { step: READY })).not.toContain("Starting…");
});

it("says the AI asked the person something once its request ended asking, with no Continue: their reply goes on", async () => {
  const value = request("implementation", "accepted", { followup: undefined, awaitingAnswer: true });
  const html = await render(value);
  expect(html).toContain("Needs you: your request"); expect(html).not.toMatch(CONTINUE);
  const planning = await render(request("planning", "accepted", { followup: undefined, awaitingAnswer: true }), null, { step: READY });
  expect(planning).toContain("Implement plan"); expect(planning).not.toMatch(CONTINUE);
});

it("asks nothing once a plan is finished: a request an earlier release left asking about the full test suite shows no Yes or No", async () => {
  const asked = { messageId: "finished-plan", status: "complete", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", wholeChecks: { status: "asked", plan: "Required-field validation" } };
  const html = await render(asked);
  expect(html).not.toContain("Run the full test suite?");
  expect(html).not.toMatch(/>\s*Yes\s*</u); expect(html).not.toMatch(/>\s*No\s*</u);
});

it("offers Stop for running work, a small JSKIT button that shows Stopping… and keeps its focus, with a refusal beside it", async () => {
  // The owner's card for running work had no Stop (29 Nov 2026): "Even if the answer is 'Just use the stop button in
  // the chat', we STILL need one here."
  const running = request("implementation", "accepted", { status: "working", followup: undefined });
  const step = assistantNextStep({ request: running, step: { step: "implementation", items: 2, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Required-name validation" }], blocked: [], waiting: [],
    planState: { schemaVersion: 2, on: true, phase: "building", at: "2026-12-07T09:12:03.000Z" } }, running: true, mode: "auto" });
  const card = (props) => renderToString(createSSRApp(NextStep, { request: running, step, ...props }).use(vuetify()));
  const html = await card();
  expect(html).toContain("Plan: working · 0 of 2 built"); expect(html).toMatch(STOP);
  // JSKIT's own small button, which keeps the 48dp touch target on a touch screen.
  expect(html).toMatch(/<button[^>]*v-btn--size-small[^>]*>[\s\S]*?>\s*Stop\s*</u);
  // Pressed: Stopping…, pending rather than disabled, so the button keeps keyboard focus (v-pending).
  const stopping = await card({ stopping: true });
  expect(stopping).toContain("Stopping…");
  expect(stopping).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Stop/u);
  // Refused, the reason stays beside it on the row, and Stop can be pressed again.
  const refused = await card({ actionError: "It did not stop. Try Stop again." });
  expect(row(refused)).toMatch(/role="alert"[^>]*>It did not stop\. Try Stop again\.</u); expect(refused).toMatch(STOP);
});

// The owner, 5 Dec 2026, of the long card a stopped plan showed: "This takes 2/3 of the screen on my phone! I had a ticket
// about having only one line and only read the rest if clicked." Running, waiting or paused, on a phone and a computer,
// the card is one row; More opens the rest. Since 15 Dec 2026 a plan waiting for the person is no exception.
it("is one row whether its work runs, waits or is paused, with the rest behind More, closed", async () => {
  const plan = { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: LONG_TITLE }], blocked: [], waiting: [] };
  const runningRequest = { messageId: "item-3", status: "working", stage: "implementation", workflow: true, delivery: "accepted", mode: "auto" };
  const cases = [
    ["running", runningRequest, { step: plan, running: true }],
    ["ended early", request("implementation", "accepted", { error: "The implementation turn interrupted. Send a message to go on." }), { step: plan }],
    ["unconfirmed", request("implementation", "uncertain", { error: "Scheduling disconnected before the handoff was sent." }), { step: plan }],
    ["plan ready", request("planning", "accepted", { workflow: false }), { step: { ...plan, built: 0 } }],
    ["plan waiting", null, { step: { ...plan, planState: record({ waiting: planWaiting({ kind: "stalled", message: "Two turns reported no progress." }) }) },
      planControls: true }],
    ["plan paused", null, { step: { ...plan, planState: record({ on: false }) }, planControls: true }]
  ];
  for (const width of [360, 1280]) {
    for (const [name, value, input] of cases) {
      const step = assistantNextStep({ request: value, mode: "auto", ...input });
      expect(step, name).toBeTruthy();
      const html = await renderToString(createSSRApp(NextStep, { request: value, step }).use(vuetify(width)));
      const label = `${name} at ${width} px`;
      // The row: its headline cut to one line, and More when there is more to read.
      expect(row(html), label).toMatch(/<p\b[^>]*class="[^"]*\btext-truncate\b[^"]*vibe64-next-step__headline/u);
      const hidden = [step.supporting, step.next, step.details].filter(Boolean);
      if (hidden.length) {
        expect(row(html), label).toMatch(/aria-label="Show more"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*aria-label="Show more"/u);
        // Closed: none of it is on the row, and the rest is hidden until More opens it.
        expect(more(html), label).toMatch(/^<div[^>]*style="display:none;?"/u);
        for (const text of hidden) expect(row(html), label).not.toContain(text);
      } else if (!step.secondary || ["stop", "pause"].includes(step.secondary.kind) || width > 360) {
        // Nothing more to read and nothing moved behind it: no More.
        expect(html, label).not.toContain("Show more");
      }
      // Its action and Stop stay on the row, one tap away.
      if (step.primary) expect(row(html), label).toContain(step.primary.label);
      if (step.secondary?.kind === "stop") expect(row(html), label).toMatch(STOP);
      if (step.secondary?.kind === "pause") expect(row(html), label).toMatch(/>\s*Pause\s*</u);
      // View plan has room on a computer's row; on a phone it moves behind More.
      if (step.secondary?.kind === "view-plan") {
        expect(width === 360 ? more(html) : row(html), label).toContain("View plan");
        expect(width === 360 ? row(html) : more(html), label).not.toContain("View plan");
      }
    }
  }
});

// The chat's column on a computer can be narrowed to 320 px (useVibe64ChatColumnResize), narrower than a phone's screen:
// the card's own width, not the window's, decides whether View plan and Report a problem fit on its row.
it("moves the secondary actions behind More when the chat's column is too narrow for them, on a computer too", async () => {
  const ready = request("planning", "accepted", { workflow: false });
  mount(ready, { width: 1280, step: READY });
  const card = app._instance.subTree.component.setupState;
  expect([card.rowSecondary, card.movedSecondary], "a wide column keeps View plan on the row").toEqual([true, false]);
  card.cardWidth = 300; await nextTick();
  expect([card.rowSecondary, card.movedSecondary, card.hasMore], "a 320 px column moves it behind More").toEqual([false, true, true]);
  card.cardWidth = 600; await nextTick();
  expect([card.rowSecondary, card.movedSecondary]).toEqual([true, false]);
});

it("keeps the card's action on the row on a phone, and moves Report a problem behind More", async () => {
  problemReport.available = true;
  const unconfirmed = request("implementation", "uncertain", { error: "Scheduling disconnected before the handoff was sent." });
  for (const width of [360, 1280]) {
    const report = await render(unconfirmed, null, { width });
    expect(row(report)).toContain("Check delivery");
    expect(width === 360 ? more(report) : row(report), `Report a problem at ${width} px`).toContain("Report a problem");
    expect(width === 360 ? row(report) : more(report), `Report a problem at ${width} px`).not.toContain("Report a problem");
    // More controls the panel it opens.
    const controls = report.match(/aria-controls="([^"]+)"/u)?.[1];
    expect(controls).toBeTruthy(); expect(more(report)).toMatch(new RegExp(`^<div[^>]*id="${controls}"`, "u"));
  }
});

it("More opens the rest, and the card closes again when its step changes", async () => {
  const stopped = request("implementation", "accepted", { error: "The implementation turn interrupted. Send a message to go on." });
  const f = mount(stopped);
  const card = app._instance.subTree.component.setupState;
  expect(card.open).toBe(false);
  expect(card.hasMore).toBe(true);
  card.open = true; await nextTick();
  f.props.value = { ...f.props.value, request: { ...stopped, messageId: "next" } }; await nextTick();
  expect(card.open, "a new step starts closed").toBe(false);
});

// The owner's bar of 1 Dec 2026, above the message box while Junior built item 3 of 6, read "Plan: implementing item 3 of
// 6, On a computer: a panel beside the chats …" in full and wrapped over five lines. Their words: "The writing must be
// "Plan: implementing item 3 of 6, On a computer: a panel beside the (...)" then on hover, display the lot."
const LONG_TITLE = "On a computer: a panel beside the chats with a tab per open app (its icon and name), close, \"Open in new " +
  "window\" and \"Open full screen\", resizable and remembered; it floats over the chat when the window is too narrow for " +
  "both. A pinned app in the sidebar opens there";

it("shows every status on one line, cut with an ellipsis, with a tooltip of the whole of it, which screen readers read too", async () => {
  const running = { messageId: "item-3", status: "working", stage: "implementation", workflow: true, delivery: "accepted",
    resolvedMode: "junior", mode: "auto" };
  const freshness = { behind: true, changed: "17 files changed since" };
  const implementing = assistantNextStep({ request: running, step: { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: LONG_TITLE }], blocked: [], waiting: [],
    planState: { schemaVersion: 2, on: true, phase: "building", at: "2026-12-07T09:12:03.000Z" } }, freshness, running: true, busy: "turn", mode: "auto" });
  expect(implementing.headline).toBe("Plan: working · 2 of 6 built · 17 files changed since the plan's last update");
  // A plan not started yet names the items Implement plan starts: the longest line the bar shows.
  const headline = workPlanStatusLine({ step: "implementation", items: 6, built: 0, tested: 0, working: [], ready: [{ item: 3, title: LONG_TITLE }], blocked: [], waiting: [] }, { freshness });
  expect(headline).toBe(`Plan ready: approve it to start ${LONG_TITLE} · 17 files changed since the plan's last update`);
  // Every card the bar shows as a row has the one status line: running work with its Stop, a plan's line, and a plan
  // waiting for Implement plan.
  const steps = [implementing,
    { state: "plan", icon: "$checklist", headline, supporting: "", next: "" },
    { state: "plan-ready", icon: "$checklist", headline: "Plan ready: 6 items", supporting: `Implement plan starts ${LONG_TITLE}.`, next: "",
      primary: { kind: "implement", label: "Implement plan", enabled: true, waits: "", progress: "" }, secondary: { kind: "view-plan", label: "View plan" } }];
  for (const step of steps) {
    const html = await renderToString(createSSRApp(NextStep, { request: running, step }).use(createVuetify()));
    const line = html.match(/<p\b[^>]*vibe64-next-step__headline[^>]*>([\s\S]*?)<\/p>/u);
    expect(line, step.state).toBeTruthy();
    // One line, cut with an ellipsis where it runs out of width (Vuetify's text-truncate), and the tooltip that holds
    // the whole of it is attached (Vuetify gives its activator aria-describedby).
    expect(line[0], step.state).toMatch(/class="[^"]*\btext-truncate\b/u);
    expect(line[0], step.state).toMatch(/aria-describedby="v-tooltip-/u);
    // The whole text is in the page, cut only on screen, so a screen reader reads all of it.
    expect(line[1].replaceAll("&quot;", "\"").replaceAll("&#39;", "'").trim(), step.state).toBe(step.headline);
    if (step.secondary?.kind === "stop") expect(html, step.state).toMatch(STOP);
  }
});

it("keeps a focused label focusable once it is shown whole, and closes its tooltip then", async () => {
  const { effectScope } = await import("vue");
  const { useTruncatedTooltip } = await import("../../src/composables/useTruncatedTooltip.js");
  const scope = effectScope();
  try {
    const tip = scope.run(() => useTruncatedTooltip(() => "status"));
    const element = { scrollWidth: 900, clientWidth: 300, matches: () => true };
    tip.activatorProps({ ref: vi.fn() }).ref(element);
    tip.measure();
    expect(tip.focusable.value).toBe(true);
    tip.on.focusin();
    tip.request(true);
    expect(tip.open.value).toBe(true);
    // A wider column, or a new text: whole now, yet still focusable while it has focus, so focus never falls to the page.
    element.scrollWidth = 120;
    tip.measure();
    expect([tip.truncated.value, tip.focusable.value, tip.open.value]).toEqual([false, true, false]);
    tip.on.focusout();
    expect(tip.focusable.value).toBe(false);
  } finally {
    scope.stop();
  }
});

it("opens the status's tooltip as Material 3 does: on hover and keyboard focus when cut, on a long press on a touch screen, never on a tap", async () => {
  vi.useFakeTimers();
  try {
    const { effectScope } = await import("vue");
    const { useTruncatedTooltip } = await import("../../src/composables/useTruncatedTooltip.js");
    const scope = effectScope();
    const tip = scope.run(() => useTruncatedTooltip(() => "status"));
    let focusVisible = false;
    const element = { scrollWidth: 120, clientWidth: 300, matches: (selector) => selector === ":focus-visible" && focusVisible };
    // The label takes Vuetify's activator props, whose own ref (which places the tooltip) still gets it, and is measured.
    const vuetifyRef = vi.fn();
    const props = tip.activatorProps({ ref: vuetifyRef, "aria-describedby": "v-tooltip-1" });
    expect(props["aria-describedby"]).toBe("v-tooltip-1");
    props.ref(element);
    expect(vuetifyRef).toHaveBeenCalledWith(element);
    expect(tip.element.value).toBe(element);
    expect(tip.activatorProps({ ref: vuetifyRef }).ref).toBe(props.ref);
    await nextTick();
    const pointer = (name, pointerType) => tip.on[name]({ pointerType, preventDefault: vi.fn() });
    // Whole on screen: nothing to show, and no stop of its own for the keyboard.
    tip.measure();
    expect(tip.truncated.value).toBe(false);
    pointer("pointerenter", "mouse"); tip.request(true);
    expect(tip.open.value).toBe(false);
    // Cut: hovering it with a mouse shows the whole of it, and leaving hides it.
    element.scrollWidth = 900; tip.measure();
    expect(tip.truncated.value).toBe(true);
    tip.request(true); expect(tip.open.value).toBe(true);
    tip.request(false); expect(tip.open.value).toBe(false);
    // A label cut at its last line (a two-line headline) is cut too.
    Object.assign(element, { scrollWidth: 120, scrollHeight: 60, clientHeight: 40 }); tip.measure();
    expect(tip.truncated.value).toBe(true);
    element.scrollHeight = 40; tip.measure(); expect(tip.truncated.value).toBe(false);
    element.scrollWidth = 900; tip.measure();
    // A tap is no hover: the mouse events a touch screen sends after it open nothing.
    pointer("pointerdown", "touch"); pointer("pointerup", "touch"); tip.request(true);
    expect(tip.open.value).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(tip.open.value).toBe(false);
    // A long press shows it, and it goes 1.5 s after the finger lifts; its context menu doesn't come up meanwhile.
    pointer("pointerdown", "touch");
    vi.advanceTimersByTime(499); expect(tip.open.value).toBe(false);
    vi.advanceTimersByTime(1); expect(tip.open.value).toBe(true);
    const menu = { pointerType: "touch", preventDefault: vi.fn() };
    tip.on.contextmenu(menu); expect(menu.preventDefault).toHaveBeenCalled();
    pointer("pointerup", "touch");
    vi.advanceTimersByTime(1499); expect(tip.open.value).toBe(true);
    vi.advanceTimersByTime(1); expect(tip.open.value).toBe(false);
    // A press that moves on (a scroll) or is cancelled shows nothing.
    pointer("pointerdown", "touch"); pointer("pointercancel", "touch");
    vi.advanceTimersByTime(1000); expect(tip.open.value).toBe(false);
    // Keyboard focus shows it, after a touch too.
    focusVisible = true; tip.request(true); expect(tip.open.value).toBe(true);
    tip.request(false);
    scope.stop();
  } finally {
    vi.useRealTimers();
  }
});

// A plan is on until the person pauses it (15 Dec 2026): no Stopped card and no Fix it. A plan that can't go on by itself
// waits for the person: Retry, or their next message, carries it on (every stop shows its reason and Retry, the owner,
// 21 Dec 2026); Pause holds it, Resume turns it back on. Its card
// is the same one-row card as every other step: a failed check's commands, check ids, file lists and error lines stay in
// the plan's record, for the AI (8 Dec 2026), whose reply says why (the owner, 9 Dec 2026).
const FIRST_LINES = ["✖ tests/threads.test.js", "  AssertionError: expected 2 to equal 3", "    at threads.test.js:41:7"];
// A plan's v2 record (shared/planState.js): on, its phase, and why it waits, when it does.
const record = (fields = {}) => ({ schemaVersion: 2, on: true, phase: "building", at: "2026-12-07T09:12:03.000Z", ...fields });
const BUILT = { step: "review", items: 3 };
const waitingPlan = (waiting, fields = {}) => ({ ...BUILT, planState: record({ waiting: planWaiting(waiting), ...fields }) });
// Every kind of wait, with a message of its own: the AI reads it; only a wait no AI explains has it behind Details.
const WAITS = {
  question: [{ kind: "question" }, "Waiting for you: the AI asked you something", false],
  ended: [{ kind: "ended", why: "you stopped the AI's turn" }, "Waiting for you: you stopped the AI's turn", true],
  stalled: [{ kind: "stalled" }, "Waiting for you: 2 turns without progress", true],
  interrupted: [{ kind: "interrupted" }, "Waiting for you: the AI's turn was interrupted", true],
  outside: [{ kind: "outside", why: "the DNS change to propagate" }, "Waiting for: the DNS change to propagate", false],
  "check-failed": [{ kind: "check-failed", why: CHECK_FAILED_AFTER_FIX, part: "shop's tests (its connected copy, else at the pin)",
    firstLines: FIRST_LINES, checkId: "c-1234" }, "Waiting for you: the final check still fails after one fix", false],
  "check-not-run": [{ kind: "check-not-run", part: "jskit check" }, "Waiting for you: the final check couldn't run", false],
  "check-stopped": [{ kind: "check-stopped" }, "Waiting for you: the final check was stopped", false],
  "check-stale": [{ kind: "check-stale" }, "Waiting for you: the code changed while the final check ran", false]
};
const renderStep = (step, props = {}, width = 1280) =>
  renderToString(createSSRApp(NextStep, { request: null, step, ...props }).use(vuetify(width)));
const text = (html) => html.replace(/<[^>]+>/gu, " ").replaceAll("&#39;", "'").replaceAll("&quot;", "\"").replace(/\s+/gu, " ");
const buttonsOf = (html) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gu)]
  .map(([, attributes, inner]) => ({ attributes, label: text(inner).trim() })).filter(({ label }) => label);
const rows = (html) => html.match(/class="[^"]*\bvibe64-next-step__row\b/gu) || [];

it("shows every waiting plan as the one-row card: its line, Pause and Retry, and its message behind More only where no AI says it", async () => {
  for (const width of [360, 1280]) {
    for (const [name, [waiting, headline, withMessage]] of Object.entries(WAITS)) {
      const message = `The wait's own message for ${name}: unit tests (npm test) exited 1; vibe64-helper check follow c-1234.`;
      const step = assistantNextStep({ step: waitingPlan({ ...waiting, message }), planControls: true });
      const label = `${name} at ${width} px`;
      expect([step.state, step.icon, step.headline, step.supporting], label)
        .toEqual(["waiting", "$pending", headline, "Your next message carries the plan on."]);
      expect([step.primary, step.secondary], label).toEqual([{ kind: "retry", label: "Retry", enabled: true, waits: "", progress: "" },
        { kind: "pause", label: "Pause", progress: "" }]);
      const html = await renderStep(step, {}, width);
      expect(html, label).toMatch(/data-state="waiting"/u);
      expect(rows(html), label).toHaveLength(1);
      // The line on the row, cut to one line; how it goes on behind More, closed.
      expect(row(html), label).toMatch(/<p\b[^>]*class="[^"]*\btext-truncate\b[^"]*vibe64-next-step__headline/u);
      expect(text(row(html)), label).toContain(headline);
      expect(text(row(html)), label).not.toContain("Your next message carries the plan on.");
      expect(text(more(html)), label).toContain("Your next message carries the plan on.");
      // Pause and Retry stay on the row, one tap away, on a phone too: Pause a text button, Retry the filled next step.
      expect(buttonsOf(row(html)).map(({ label: button }) => button), label).toEqual(["Pause", "Retry"]);
      expect(buttonsOf(row(html))[0].attributes, label).not.toMatch(/v-btn--variant-flat/u);
      expect(buttonsOf(row(html))[1].attributes, label).toMatch(/v-btn--variant-flat/u);
      expect(text(html), label).not.toMatch(/Fix it|Plan stopped/u);
      // The wait's message: in Details behind More where no AI explains it, never for a final check, a question or the
      // AI's wait for something outside the chat. A final check's error lines and part never reach the card.
      expect(text(more(html)).includes(message), label).toBe(withMessage);
      expect(text(row(html)), label).not.toContain(message);
      expect(html, label).not.toContain("✖ tests/threads.test.js");
      expect(html, label).not.toContain("connected copy");
    }
  }
});

// The owner's decision (15 Dec 2026): the AI's wait for something outside the chat says "Waiting for: <what>", and the
// line under it says the person's next message carries the plan on: only the person's messages do.
it("says the AI's wait for something outside the chat in its words, carried on by the person's next message", () => {
  const step = assistantNextStep({ step: waitingPlan({ kind: "outside", why: "the DNS change to propagate" }), planControls: true });
  expect([step.headline, step.supporting]).toEqual(["Waiting for: the DNS change to propagate", "Your next message carries the plan on."]);
});

it("shows a paused plan as its progress and Resume, the one filled button, and Stop beside it while the turn Pause let finish runs", async () => {
  const paused = { ...BUILT, planState: record({ on: false, waiting: planWaiting({ kind: "question" }) }) };
  for (const width of [360, 1280]) {
    const step = assistantNextStep({ step: paused, planControls: true });
    expect([step.state, step.icon, step.headline, step.supporting]).toEqual(["paused", "$pause", "Paused · 3 of 3 built", "Resume carries the plan on."]);
    const html = await renderStep(step, {}, width);
    // Paused hides why it waited: Resume shows it again.
    expect(text(html)).not.toContain("the AI asked you something");
    const buttons = buttonsOf(row(html));
    expect(buttons.map(({ label }) => label)).toEqual(["Resume"]);
    expect(buttons[0].attributes).toMatch(/v-btn--variant-flat/u);
    // Resume is never held by the turn Pause let finish: Stop sits beside it until that turn ends.
    const finishing = assistantNextStep({ step: paused, planControls: true, running: true, busy: "turn" });
    expect(finishing.primary).toMatchObject({ kind: "resume", enabled: true, waits: "" });
    const during = await renderStep(finishing, {}, width);
    expect(buttonsOf(row(during)).map(({ label }) => label)).toEqual(["Stop", "Resume"]);
  }
  // Resume pressed: Resuming…, pending rather than disabled, so it keeps its focus.
  const resuming = await renderStep(assistantNextStep({ step: paused, planControls: true, pendingAction: "resume" }));
  expect(resuming).toContain("Resuming…");
  expect(resuming).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Resum/u);
});

it("offers Pause beside a working or checking plan's Stop, as a text button, and Pausing… once pressed", async () => {
  const running = { messageId: "item-3", status: "working", stage: "implementation", workflow: true, delivery: "accepted", mode: "auto" };
  const working = { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: "Threads" }], blocked: [], waiting: [],
    planState: record() };
  const checking = { step: "completed", planState: record({ phase: "checking", part: { index: 2, count: 9, label: "lint" } }) };
  for (const [name, input] of [["working", { request: running, step: working, running: true, busy: "turn" }], ["checking", { step: checking }]]) {
    const step = assistantNextStep({ ...input, planControls: true, mode: "auto" });
    expect([step.state, step.primary?.kind, step.primary?.enabled, step.secondary], name).toEqual(["running", "pause", true, { kind: "stop", label: "Stop" }]);
    const html = await renderStep(step);
    const buttons = buttonsOf(row(html));
    expect(buttons.map(({ label }) => label), name).toEqual(["Stop", "Pause"]);
    expect(buttons[1].attributes, name).not.toMatch(/v-btn--variant-flat/u);
    const pausing = await renderStep(assistantNextStep({ ...input, planControls: true, pendingAction: "pause", mode: "auto" }));
    expect(pausing, name).toContain("Pausing…");
    // Stop stays where it was while Pause is sent: the row neither loses it nor shifts under the person's finger.
    expect(buttonsOf(row(pausing)).map(({ label }) => label)[0], name).toBe("Stop");
  }
  // A plain chat's answer, or a plan not started, has Stop alone; so has a chat that can't control its plan.
  expect(assistantNextStep({ request: running, step: { ...working, planState: null, built: 0 }, running: true, planControls: true }).primary).toBe(null);
  expect(assistantNextStep({ request: running, step: working, running: true }).primary).toBe(null);
});

it("tells the chat which action was pressed: a waiting plan's Pause as its secondary, and it says Pausing… while it is sent", async () => {
  const pressed = [];
  const step = assistantNextStep({ step: waitingPlan({ kind: "question" }), planControls: true });
  const props = ref({ step, active: true, onPrimary: (kind) => pressed.push(["primary", kind]), onSecondary: (kind) => pressed.push(["secondary", kind]) });
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h({ ...NextStep, render: () => null }, props.value) });
  app.use(createVuetify());
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  const card = app._instance.subTree.component.setupState;
  expect([card.rowSecondary, card.movedSecondary]).toEqual([true, false]);
  card.emit("secondary", step.secondary.kind);
  expect(pressed).toEqual([["secondary", "pause"]]);
  const pausing = await renderStep(assistantNextStep({ step: waitingPlan({ kind: "question" }), planControls: true, pendingAction: "pause" }));
  expect(pausing).toContain("Pausing…");
  expect(pausing).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Paus/u);
});

// The AI asked numbered questions while the plan is on: the person's reply is the plan's next turn, which answers them
// first and carries it on.
it("says a question asked while the plan is on waits for the person, whose reply carries the plan on", async () => {
  const step = assistantNextStep({ request: request("implementation", "accepted", { awaitingAnswer: true }),
    step: { ...READY, built: 1, planState: record() }, questions: 2, planControls: true });
  expect([step.state, step.headline, step.supporting, step.secondary?.kind]).toEqual(["needs-you",
    "Waiting for you: 1 of 2 built, 0 tested · Required-name validation", "It asked 2 questions. Answer below; your reply carries the plan on.", "pause"]);
  // Off, it is an ordinary request's question.
  const plain = assistantNextStep({ request: request("implementation", "accepted", { awaitingAnswer: true }), step: { ...READY, built: 1 }, questions: 2 });
  expect([plain.headline, plain.supporting]).toEqual(["Needs you: 1 of 2 built, 0 tested · Required-name validation",
    "It asked 2 questions. Answer below; your reply goes back to it."]);
});

it("cuts a long waiting line to one row, keeping its whole text for screen readers and its tooltip", async () => {
  const why = `${["database tests", "browser tests", "unit tests"].join(", ")} and ${LONG_TITLE} to be fixed by the provider`;
  const step = assistantNextStep({ step: waitingPlan({ kind: "outside", why }), planControls: true });
  for (const width of [360, 1280]) {
    const html = await renderStep(step, {}, width);
    const headline = html.match(/<p\b([^>]*vibe64-next-step__headline[^>]*)>([\s\S]*?)<\/p>/u);
    expect(headline[1]).toMatch(/\btext-truncate\b/u);
    expect(headline[1]).toMatch(/aria-describedby="v-tooltip-/u);
    expect(text(headline[2]).trim()).toBe(text(`Waiting for: ${why}`).trim());
    expect(rows(html)).toHaveLength(1);
  }
});

it("a refused Pause or Resume says why beside it, on the row", async () => {
  for (const width of [390, 1280]) {
    const html = await renderStep(assistantNextStep({ step: waitingPlan({ kind: "question" }), planControls: true }),
      { actionError: "There's no running plan to pause." }, width);
    expect(row(html), `at ${width} px`).toMatch(/role="alert"[^>]*>There&#39;s no running plan to pause\.</u);
  }
});

// A host shows its session-checks icon on the plan line (vibe64SessionChecks.js): given checksHostId, the card keeps one
// empty place with that id first among its actions, whatever the step (the owner, 10 Dec 2026: beside the play button),
// and none without it. Since 15 Dec 2026 the card has one layout, so the place is the same whether the plan runs, waits
// or is paused.
it("keeps one place for the host's checks icon first among its actions, whatever the step, and none without checksHostId", async () => {
  const id = "plan-checks-host";
  // Rendered without its comments, so what sits next to what reads plainly.
  const renderWith = async (step, props = {}) =>
    (await renderToString(createSSRApp(NextStep, { request: null, step, ...props }).use(vuetify()))).replace(/<!--[\s\S]*?-->/gu, "");
  const places = (html) => html.match(/<span\b[^>]*\bid="plan-checks-host"[^>]*>/gu) || [];
  const quiet = { state: "running", icon: "$pending", headline: "Working on the plan", supporting: "", next: "", primary: null,
    secondary: null, label: "", details: "", report: false };
  const closed = assistantNextStep({ request: request("review", "uncertain"), mode: "auto" });
  expect(closed.primary).toBeTruthy();
  const waiting = assistantNextStep({ step: waitingPlan({ kind: "question" }), planControls: true });
  const paused = assistantNextStep({ step: { ...BUILT, planState: record({ on: false }) }, planControls: true });
  for (const [label, step] of [["with its action", closed], ["with no action", quiet], ["waiting", waiting], ["paused", paused]]) {
    const html = await renderWith(step, { checksHostId: id });
    expect(places(html), label).toHaveLength(1);
    expect(places(html)[0], label).toMatch(/\bclass="vibe64-next-step__checks"/u);
    expect(places(html)[0], label).toMatch(/\bdata-testid="vibe64-next-step-checks"/u);
    // The actions' first child, before the card's actions, or alone.
    if (step === quiet) expect(html, label).toMatch(/<div class="vibe64-next-step__actions"[^>]*><span\b[^>]*id="plan-checks-host"[^>]*><\/span><\/div>/u);
    else expect(html, label).toMatch(/<div class="vibe64-next-step__actions"[^>]*><span\b[^>]*id="plan-checks-host"[^>]*><\/span><button\b/u);
    const without = await renderWith(step);
    expect(without, label).not.toContain("vibe64-next-step__checks");
    expect(without, label).not.toContain("plan-checks-host");
  }
  // With no action and no host, the row has no actions at all, as before.
  expect(await renderWith(quiet)).not.toContain("vibe64-next-step__actions");
});
