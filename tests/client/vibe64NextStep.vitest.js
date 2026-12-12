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
import { PLAN_STOP_AFTER_FIX, planStopRecord } from "../../packages/vibe64-terminals/src/shared/planState.js";
import NextStep from "../../src/components/studio/vibe64-session/Vibe64NextStep.vue";

// The next step above Main chat's message box, rendered from assistantNextStep as the chat gives it: what waits, its
// one action, and the action that stops it starting by itself.
let app;
afterEach(() => { app?.unmount(); feedback.report.mockReset(); problemReport.available = false; });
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

// whs2, 10 Dec 2026: "Waits for you: changing the plan", Continue, and the same answer again. A request that ended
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
  expect(html).toContain("Implement plan"); expect(html).toContain("View plan"); expect(html).not.toMatch(CONTINUE);
  for (const changed of [{ delivery: "uncertain" }, { status: "working" }, { helper: { executionId: "pending-cleanup" } }]) {
    expect(await render({ ...value, ...changed }, null, { step: READY })).not.toContain("Implement plan");
  }
  for (const step of [null, { ...READY, built: 1 }, { ...READY, planState: { state: "building" } }]) {
    expect(await render(value, null, { step })).not.toContain("Implement plan");
  }
  expect(await render(value, null, { mode: "senior", step: READY })).not.toContain("Implement plan");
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
    planState: { state: "building", at: "2026-12-07T09:12:03.000Z" } }, running: true, mode: "auto" });
  const card = (props) => renderToString(createSSRApp(NextStep, { request: running, step, ...props }).use(vuetify()));
  const html = await card();
  expect(html).toContain("Plan: building · 0 of 2 built"); expect(html).toMatch(STOP);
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
// about having only one line and only read the rest if clicked." Running, stopped or waiting, on a phone and a
// computer, the card is one row; More opens the rest. A stopped plan is the one exception: its one message, in view.
it("is one row whether its work runs, is stopped or waits, with the rest behind More, closed", async () => {
  const plan = { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: LONG_TITLE }], blocked: [], waiting: [] };
  const runningRequest = { messageId: "item-3", status: "working", stage: "implementation", workflow: true, delivery: "accepted", mode: "auto" };
  const cases = [
    ["running", runningRequest, { step: plan, running: true }],
    ["ended early", request("implementation", "accepted", { error: "The implementation turn interrupted. Send a message to go on." }), { step: plan }],
    ["unconfirmed", request("implementation", "uncertain", { error: "Scheduling disconnected before the handoff was sent." }), { step: plan }],
    ["plan ready", request("planning", "accepted", { workflow: false }), { step: { ...plan, built: 0 } }]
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
      } else if (!step.secondary || ["stop", "no"].includes(step.secondary.kind) || width > 360) {
        // Nothing more to read and nothing moved behind it: no More.
        expect(html, label).not.toContain("Show more");
      }
      // Its action and Stop stay on the row, one tap away.
      if (step.primary) expect(row(html), label).toContain(step.primary.label);
      if (step.secondary?.kind === "stop") expect(row(html), label).toMatch(STOP);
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
    planState: { state: "building", at: "2026-12-07T09:12:03.000Z" } }, freshness, running: true, busy: "turn", mode: "auto" });
  expect(implementing.headline).toBe("Plan: building · 2 of 6 built · 17 files changed since the plan's last update");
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
  const tip = effectScope().run(() => useTruncatedTooltip(() => "status"));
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
    // A label cut at its last line (a stopped plan's two-line headline) is cut too.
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

// The owner's simple plan machine (7 Dec 2026): "A failure in the tests should stop things, with the correct message,
// and then the retry is up to the user." A stopped plan's card is its headline and its actions, Fix it and Retry (8 Dec
// 2026): a failed check's commands, check ids, file lists and error lines stay in the plan's record, for the AI.
const FIRST_LINES = ["✖ tests/threads.test.js", "  AssertionError: expected 2 to equal 3", "    at threads.test.js:41:7"];
const stoppedStep = ({ reason = "check-failed", primary = { kind: "fix", label: "Fix it" }, secondary = { kind: "retry", label: "Retry" },
  headline = "Plan stopped: unit tests failed", supporting = "", message = "The plan's final check stopped at its first failing part: unit tests (npm test) exited 1.",
  firstLines = FIRST_LINES, log = "vibe64-helper check follow c-1234" } = {}) => ({
  state: "stopped", icon: "$stopCircle", headline, supporting, next: "",
  primary: primary && { ...primary, enabled: true, waits: "", progress: "" }, secondary, label: "", details: "", report: false,
  // A card built before the stopped card lost its details may still carry them: none of it shows.
  stopped: { reason, message, part: "unit tests", firstLines, ...(log ? { log } : {}) }
});
const renderStopped = (step, props = {}, width = 1280) =>
  renderToString(createSSRApp(NextStep, { request: null, step, ...props }).use(vuetify(width)));
function mountStopped(step) {
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h({ ...NextStep, render: () => null }, { step, active: true }) });
  app.use(createVuetify());
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.subTree.component.setupState;
}
const text = (html) => html.replace(/<[^>]+>/gu, " ").replaceAll("&#39;", "'").replaceAll("&quot;", "\"").replace(/\s+/gu, " ");

it("shows a stopped plan as its headline and Fix it and Retry: no message, error lines, log or command, even when the record has them", async () => {
  for (const width of [390, 1280]) {
    const label = `at ${width} px`;
    const html = await renderStopped(stoppedStep(), {}, width);
    expect(html, label).toMatch(/data-state="stopped"/u);
    expect(text(html), label).toContain("Plan stopped: unit tests failed");
    expect(text(html), label).not.toContain("The plan's final check stopped");
    expect(html, label).not.toMatch(/<pre\b/u);
    expect(html, label).not.toContain("✖ tests/threads.test.js");
    expect(text(html), label).not.toContain("Full log");
    expect(html, label).not.toContain("vibe64-helper");
    // All of it in view: nothing behind More, no Details, no Stop, no Report a problem.
    expect(html, label).not.toContain("Show more");
    expect(html, label).not.toContain("display:none");
    expect(html, label).not.toContain("Details");
    expect(html, label).not.toMatch(STOP);
    // Two actions: Fix it, the one filled button, and Retry beside it; nothing to copy.
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gu)].map(([, attributes, inner]) => ({ attributes, label: text(inner).trim() }));
    expect(buttons.map(({ label: name }) => name), label).toEqual(["Retry", "Fix it"]);
    expect(buttons[1].attributes, label).toMatch(/v-btn--variant-flat/u);
    expect(buttons[0].attributes, label).not.toMatch(/v-btn--variant-flat/u);
  }
  // Every other stop's card says why under its headline (9 Dec 2026), the step's supporting line: its message.
  const stalled = await renderStopped(stoppedStep({ reason: "stalled", headline: "Plan stopped: 2 turns without progress",
    supporting: "Two turns reported no progress: the tests need a database.", firstLines: [], log: "" }));
  expect(text(stalled)).toContain("Two turns reported no progress: the tests need a database.");
});

// The owner, 9 Dec 2026: "AI fixes it, re-checks once, AND if it STILL fails, Stop, but always explained clearly why
// something isn't quite right and what the user should do -- written in the ai message, not in a ... banner at the
// bottom". A plan its final check stopped, failed after one automatic fix or not run, shows its short plain headline and
// Fix it and Retry: no part's internal label and no explanation under it, even when its record has them.
it("shows a plan its final check stopped as its short headline and Fix it and Retry: no part label, nothing under it", async () => {
  const cases = [
    [planStopRecord({ reason: "check-failed", stoppedIn: "checking", summary: PLAN_STOP_AFTER_FIX, part: "shop's tests (its connected copy, else at the pin)",
      message: "The plan's final check failed in one part: shop's tests (its connected copy, else at the pin) (npm test) exited 1." }),
    "Plan stopped: tests still failing after one fix"],
    [planStopRecord({ reason: "check-failed", stoppedIn: "checking", part: "shop's tests (its connected copy, else at the pin)",
      message: "The plan's final check failed in one part: shop's tests (its connected copy, else at the pin) (npm test) exited 1." }),
    "Plan stopped: the final check failed"],
    [planStopRecord({ reason: "check-not-run", stoppedIn: "checking", part: "jskit check",
      message: "The plan's final check couldn't run (jskit check): the test machine refused the check: its /dev/shm is 64 MB." }),
    "Plan stopped: the final check couldn't run"]
  ];
  for (const [stopped, headline] of cases) {
    const step = assistantNextStep({ step: { step: "review", items: 3, planState: { state: "stopped", stopped } }, planContinues: true });
    for (const width of [360, 1280]) {
      const label = `${headline} at ${width} px`;
      const html = await renderStopped(step, {}, width);
      expect(text(html).trim(), label).toContain(headline);
      expect(html, label).not.toContain("vibe64-next-step__stopped-why");
      expect(html, label).not.toContain("connected copy");
      expect(html, label).not.toContain("jskit check");
      expect(html.match(/<p\b/gu), label).toHaveLength(1);
      expect(rows(html), label).toHaveLength(1);
      const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gu)].map(([, inner]) => text(inner).trim());
      expect(buttons, label).toEqual(["Retry", "Fix it"]);
    }
  }
});

// The owner, 8 Dec 2026: "I just want to be able to *talk* about shit." A stopped card sat in the composer with no
// height limit and pushed the message box out of view. Every stopped card, whatever stopped it, is one compact row:
// its icon, its headline and its actions, with no line saying why an action waits; under it, why the plan stopped (its
// stop's message, 9 Dec 2026), except for a final check's stop (its report turn's reply says why), a question and a
// message.
const WITH_WHY = ["stalled", "stop", "ended", "interrupted"];
// The stops where something failed for the AI to fix: Fix it comes first, and the card is an error.
const REAL_FAILURES = ["check-failed", "check-not-run", "stalled"];
const STOP_REASONS = {
  "check-failed": "unit tests failed", "check-not-run": "the final check couldn't run", stalled: "2 turns without progress",
  question: "the AI needs your answer: reply, then press Retry", stop: "you pressed Stop", ended: "the AI's turn ended", interrupted: "the AI's turn was interrupted",
  message: "you sent a message"
};
const stoppedPlan = (reason, summary = STOP_REASONS[reason]) => ({ step: "review", items: 3, planState: { state: "stopped",
  stopped: { reason, summary, message: reason === "question" ? "The AI needs your answer: reply in chat, then press Retry to carry the plan on." : `Stopped: ${summary}.` } } });
const rows = (html) => html.match(/class="[^"]*\bvibe64-next-step__row\b/gu) || [];
// What is inside the one row: from its opening to the end of the card.
const inRow = (html) => html.slice(html.search(/<div[^>]*class="[^"]*\bvibe64-next-step__row\b/u));

it("shows every stopped plan as one compact row: its headline and actions, why it stopped under it, no line saying why one waits", async () => {
  for (const width of [360, 1280]) {
    for (const reason of Object.keys(STOP_REASONS)) {
      for (const busy of ["", "turn"]) {
        const label = `${reason}${busy ? " while an answer runs" : ""} at ${width} px`;
        const step = assistantNextStep({ step: stoppedPlan(reason), planContinues: true, busy, running: Boolean(busy) });
        const html = await renderStopped(step, {}, width);
        expect(html, label).toMatch(/<section\b[^>]*class="[^"]*\bvibe64-next-step--one-row\b/u);
        expect(rows(html), label).toHaveLength(1);
        const row = inRow(html);
        expect(text(row), label).toContain(step.headline);
        for (const action of [step.primary, step.secondary].filter(Boolean)) expect(row, label).toMatch(new RegExp(`<button[^>]*>[\\s\\S]*?${action.label}`, "u"));
        // A final check's, a question's and a message's headline says it: no second paragraph. Every other stop's
        // message is one paragraph under the row.
        const why = WITH_WHY.includes(reason);
        expect(text(html), label).not.toContain("answer in chat");
        expect(text(html).includes(`Stopped: ${STOP_REASONS[reason]}.`), label).toBe(why);
        expect(html.match(/<p\b/gu), label).toHaveLength(why ? 2 : 1);
        if (why) expect(html, label).toMatch(/<p\b[^>]*\bvibe64-next-step__stopped-why\b[^>]*>\s*Stopped: /u);
        // Why a held action waits is never a visible line.
        expect([...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gu)].map(([, inner]) => text(inner)).join(" "), label).not.toContain("available");
        // A real failure (Material 3 review, 9 Dec 2026) is on the error container with the stop circle; a stop that only
        // waits for the person (their Stop, a message, a question, a turn that ended or was interrupted) keeps the card's
        // own look, with the clock, as the plan view's blue banner does.
        const failed = REAL_FAILURES.includes(reason);
        expect(html, label).toMatch(failed ? /<section\b[^>]*class="[^"]*\bvibe64-next-step--failed\b/u : /<section\b(?![^>]*vibe64-next-step--failed)[^>]*>/u);
        expect(html.includes("vibe64-next-step__icon--stopped"), label).toBe(failed);
        expect(step.icon, label).toBe(failed ? "$stopCircle" : "$pending");
      }
    }
  }
});

// The owner, 11 Dec 2026 ("if keeping the structure simple means answering and then clicking a button, be it. But it
// should say 'retry'"): where the AI needs the person, its card says to reply, then press Retry, and offers Retry, as
// every stop that only waits for the person does (item 33's card, "Plan waiting" with no Retry, is retired).
it("a plan the AI stopped needing the person's answer says to reply, then press Retry, and offers Retry", async () => {
  const step = assistantNextStep({ step: stoppedPlan("question"), planContinues: true });
  expect([step.headline, step.primary?.label, step.secondary]).toEqual(["Plan stopped: the AI needs your answer: reply, then press Retry", "Retry", null]);
  const html = await renderStopped(step);
  expect(text(html)).toContain("Plan stopped: the AI needs your answer: reply, then press Retry");
  expect(html).toMatch(/<button\b[^>]*>[\s\S]*?Retry/u);
});

// A held Retry, at a plan the person's Stop stopped (a question's plan offers none, item 33).
it("a held Retry says why as its tooltip and its accessible description", async () => {
  const step = assistantNextStep({ step: stoppedPlan("stop"), planContinues: true, busy: "turn", running: true });
  const html = await renderStopped(step);
  const button = html.match(/<button\b([^>]*)>[\s\S]*?Retry[\s\S]*?<\/button>/u);
  expect(button[1]).toMatch(/\bdisabled\b/u);
  const described = button[1].match(/aria-describedby="([^"]+)"/u)?.[1];
  expect(described).toBeTruthy();
  // The description is the reason, read by screen readers and kept off screen.
  expect(html).toMatch(new RegExp(`<span[^>]*id="${described}"[^>]*class="[^"]*\\bd-sr-only\\b[^"]*"[^>]*>Retry is available when this answer ends\\.</span>|<span[^>]*class="[^"]*\\bd-sr-only\\b[^"]*"[^>]*id="${described}"[^>]*>Retry is available when this answer ends\\.</span>`, "u"));
  // Its tooltip: the disabled button sits in the tooltip's activator, since a disabled button takes no hover.
  expect(html).toMatch(/<span\b[^>]*class="vibe64-next-step__held"[^>]*aria-describedby="v-tooltip-[^"]+"[^>]*>\s*<button\b[^>]*>[\s\S]*?Retry/u);
  const card = mountStopped(step);
  expect(card.heldReason(step.primary)).toBe("Retry is available when this answer ends.");
  expect(card.heldReason({ ...step.primary, waits: "" })).toBe("");
  // An action that isn't held has neither.
  const free = await renderStopped(assistantNextStep({ step: stoppedPlan("stop"), planContinues: true }));
  expect(free).not.toContain("available when this answer ends");
  expect(free.match(/<button\b([^>]*)>[\s\S]*?Retry/u)[1]).not.toContain("aria-describedby");
  expect(free).not.toMatch(/class="vibe64-next-step__held"[^>]*aria-describedby/u);
});

// 12 Dec 2026: the person's message after the AI engine stopped a plan started a turn that went on with the plan's work,
// while Retry was greyed out. A turn that can carry the plan takes the press (planActionJoinsTurn): Retry is not held.
it("a stopped plan's Retry can be pressed while a turn that can carry the plan runs", async () => {
  const running = { messageId: "continue-1", status: "working", delivery: "accepted", workflow: true, stage: "implementation",
    mode: "auto", reviewsPlan: true, turnId: "turn-2" };
  const step = assistantNextStep({ step: stoppedPlan("interrupted"), planContinues: true, busy: "turn", running: true, request: running });
  const html = await renderStopped(step);
  const button = html.match(/<button\b([^>]*)>[\s\S]*?Retry[\s\S]*?<\/button>/u);
  expect(button[1]).not.toMatch(/\bdisabled\b/u);
  expect(html).not.toContain("available when this answer ends");
  // A reply that may only answer can't carry it: Retry waits for that answer to end.
  const answering = assistantNextStep({ step: stoppedPlan("interrupted"), planContinues: true, busy: "turn", running: true,
    request: { ...running, workflow: false, stage: null } });
  expect(answering.primary).toMatchObject({ kind: "retry", enabled: false, waits: "available when this answer ends" });
});

it("cuts a long stopped headline at two lines, keeping the compact row and its whole text for screen readers and its tooltip", async () => {
  const summary = `${["database tests", "browser tests", "public-address browser tests", "unit tests", "client tests"].join(", ")} and ${LONG_TITLE} failed`;
  const step = assistantNextStep({ step: stoppedPlan("check-failed", summary), planContinues: true });
  for (const width of [360, 1280]) {
    const html = await renderStopped(step, {}, width);
    expect(html).toMatch(/<section\b[^>]*class="[^"]*\bvibe64-next-step--one-row\b/u);
    const headline = html.match(/<p\b([^>]*)>([\s\S]*?)<\/p>/u);
    expect(headline[1]).toMatch(/\bvibe64-next-step__headline--clamped\b/u);
    // Whole in the page, cut only on screen: its accessible name is all of it.
    expect(text(headline[2]).trim()).toBe(text(`Plan stopped: ${summary}`).trim());
    expect(rows(html)).toHaveLength(1);
  }
});

it("a stopped plan's Fix it and Retry tell the chat which was pressed, and a pressed one keeps its focus while it is sent", async () => {
  // This suite renders on the server, where nothing is clicked: the card's own press of each action is what its two
  // buttons call (the browser spec plan-stopped.spec.ts clicks them).
  const pressed = [];
  const step = stoppedStep();
  const props = ref({ step, active: true, onPrimary: (kind) => pressed.push(["primary", kind]), onSecondary: (kind) => pressed.push(["secondary", kind]) });
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h({ ...NextStep, render: () => null }, props.value) });
  app.use(createVuetify());
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  const card = app._instance.subTree.component.setupState;
  card.press("secondary");
  card.press("primary");
  expect(pressed).toEqual([["secondary", "retry"], ["primary", "fix"]]);
  // Retry pressed: it says Retrying… and keeps its focus (v-pending), and Fix it waits.
  const retrying = await renderStopped(step, { pendingAction: "retry" });
  expect(retrying).toContain("Retrying…");
  expect(retrying).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Retry/u);
  // Fix it pressed: its own progress label, from the step.
  const fixing = await renderStopped({ ...step, primary: { ...step.primary, progress: "Starting…" } }, { pendingAction: "fix" });
  expect(fixing).toContain("Starting…");
});

it("a plan paused by a message says so in one line, with Resume alone, and no error lines or log", async () => {
  const step = stoppedStep({ reason: "message", headline: "Plan is paused. A message was received. Press 'Resume'.",
    primary: { kind: "retry", label: "Resume" }, secondary: null, message: "", firstLines: [], log: "" });
  for (const width of [390, 1280]) {
    const html = await renderStopped(step, {}, width);
    expect(text(html)).toContain("Plan is paused. A message was received. Press 'Resume'.");
    expect(html).not.toContain("display:none");
    expect(html).not.toMatch(/<pre\b/u);
    expect(html).not.toContain("Full log");
    expect(text(html)).not.toContain("Fix it");
    expect(text(html)).not.toContain("Retry");
    expect(html).toMatch(/<button[^>]*v-btn--variant-flat[^>]*>[\s\S]*?Resume/u);
  }
});

it("a refused Fix it or Retry says why beside them", async () => {
  for (const width of [390, 1280]) {
    const html = await renderStopped(stoppedStep(), { actionError: "The plan isn't stopped any more." }, width);
    // Whole, beside the actions: never cut to one line, as the one-row card cuts its own.
    const alert = html.match(/<p\b([^>]*)role="alert"([^>]*)>The plan isn&#39;t stopped any more\.<\/p>/u);
    expect(alert, `at ${width} px`).toBeTruthy();
    expect(alert[1] + alert[2], `at ${width} px`).not.toContain("text-truncate");
    expect(html.split("The plan isn&#39;t stopped any more.").length - 1, "said once").toBe(1);
  }
});

// A host shows its session-checks icon on the plan line (vibe64SessionChecks.js): given checksHostId, the card keeps one
// empty place with that id first among its actions, on the closed row and on a stopped one, and none without it. On a
// stopped row it is inside the actions, so where they wrap under the headline (a phone) the icon goes with Retry instead
// of staying behind on the headline's line (the owner, 10 Dec 2026: beside the play or Retry button).
it("keeps one place for the host's checks icon first among its actions, closed or stopped, and none without checksHostId", async () => {
  const id = "plan-checks-host";
  // Rendered without its comments, so what sits next to what reads plainly.
  const renderWith = async (step, props = {}) =>
    (await renderToString(createSSRApp(NextStep, { request: null, step, ...props }).use(vuetify()))).replace(/<!--[\s\S]*?-->/gu, "");
  const places = (html) => html.match(/<span\b[^>]*\bid="plan-checks-host"[^>]*>/gu) || [];
  const quiet = { state: "running", icon: "$pending", headline: "Working on the plan", supporting: "", next: "", primary: null,
    secondary: null, label: "", details: "", report: false };
  const closed = assistantNextStep({ request: request("review", "uncertain"), mode: "auto" });
  expect(closed.primary).toBeTruthy();
  for (const [label, step, actions] of [["closed, with its action", closed, "vibe64-next-step__actions"],
    ["closed, with no action", quiet, "vibe64-next-step__actions"],
    ["stopped", stoppedStep(), "vibe64-next-step__stopped-actions"]]) {
    const html = await renderWith(step, { checksHostId: id });
    expect(places(html), label).toHaveLength(1);
    expect(places(html)[0], label).toMatch(/\bclass="vibe64-next-step__checks"/u);
    expect(places(html)[0], label).toMatch(/\bdata-testid="vibe64-next-step-checks"/u);
    // Closed: the actions' first child, before the card's action, or alone. Stopped: the stopped actions' first child,
    // just before Retry and Fix it (each in its tooltip's wrapper).
    if (step === quiet) expect(html, label).toMatch(/<div class="vibe64-next-step__actions"[^>]*><span\b[^>]*id="plan-checks-host"[^>]*><\/span><\/div>/u);
    else if (step === closed) expect(html, label).toMatch(/<div class="vibe64-next-step__actions"[^>]*><span\b[^>]*id="plan-checks-host"[^>]*><\/span><button\b/u);
    else expect(html, label).toMatch(new RegExp(`<div class="${actions}"[^>]*><span\\b[^>]*id="plan-checks-host"[^>]*></span><span class="vibe64-next-step__held"`, "u"));
    const without = await renderWith(step);
    expect(without, label).not.toContain("vibe64-next-step__checks");
    expect(without, label).not.toContain("plan-checks-host");
  }
  // With no action and no host, the closed row has no actions at all, as before.
  expect(await renderWith(quiet)).not.toContain("vibe64-next-step__actions");
  // A stopped row with no actions still keeps the place, alone where its actions go; with no host either, there is none.
  const waiting = await renderWith(stoppedStep({ primary: null, secondary: null }), { checksHostId: id });
  expect(places(waiting)).toHaveLength(1);
  expect(waiting).toMatch(/<div class="vibe64-next-step__stopped-actions"[^>]*><span\b[^>]*id="plan-checks-host"[^>]*><\/span><\/div>/u);
  expect(await renderWith(stoppedStep({ primary: null, secondary: null }))).not.toContain("vibe64-next-step__stopped-actions");
});
