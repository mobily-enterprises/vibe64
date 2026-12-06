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
import NextStep from "../../src/components/studio/vibe64-session/Vibe64NextStep.vue";

// The next step above Main chat's message box, rendered from assistantNextStep as the chat gives it: what waits, its
// one action, and the action that stops it starting by itself.
let app;
afterEach(() => { app?.unmount(); feedback.report.mockReset(); problemReport.available = false; });
function mount(request, { width } = {}) {
  const props = ref({ request, step: assistantNextStep({ request, mode: "auto" }), active: true });
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  // One component for the whole test: a new one per render would mount a new card each time the props change.
  const component = { ...NextStep, render: () => null };
  app = renderer.createApp({ render: () => h(component, props.value) });
  app.use(width ? vuetify(width) : createVuetify());
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { props };
}

const request = (stage = "review", delivery = "pending", extra = {}) => ({ messageId: "workflow", status: "waiting",
  stage, workflow: true, delivery, resolvedMode: "junior", followup: { messageId: "followup" }, ...extra });
// A phone (360 px) or a computer's width, as Vuetify's display reads it.
const vuetify = (width = 1280) => createVuetify({ ssr: { clientWidth: width, clientHeight: 800 } });
async function render(value, selection, { mode = "auto", busy = "", pendingAction = "", actionError = "", width } = {}) {
  const step = assistantNextStep({ request: value, selection, mode, busy, pendingAction });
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

it("offers Continue for every stage, with Stop and the reason, on its one row", async () => {
  for (const stage of ["planning", "implementation", "review"]) {
    const value = request(stage, "pending", { error: "Scheduling disconnected before the handoff was sent." });
    const html = await render(value, null, { mode: "senior" });
    expect(html).toMatch(CONTINUE); expect(html).toMatch(STOP);
    expect(html).not.toContain("Implement plan"); expect(html).not.toContain(`Continue ${stage}`);
    expect(html).toContain(value.error); expect(html).toContain("vibe64-next-step__actions");
  }
});

it("keeps a long explanation under Details, closed, with the step's action outside it", async () => {
  const value = request("planning", "pending", { error: "Planning finished; explicit implementation authorization is required.",
    workPlan: { status: "active", revision: "saved-plan" } });
  const html = await render(value);
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/u)?.[0];
  expect(details).toContain("Details"); expect(details).toContain(value.error);
  expect(details).not.toMatch(/<details[^>]*\bopen/u);
  expect(details).not.toContain("Implement plan");
  // The Details are behind More, closed; the action is on the row.
  expect(more(html)).toContain(details); expect(more(html)).toMatch(/^<div[^>]*style="display:none;?"/u);
  expect(row(html)).toContain("Implement plan");
});

it("keeps a waiting outcome in the conversation, with only its action above the message box", async () => {
  const explanation = "The saved plan needs implementation approval.";
  const html = await render(request("planning", "pending", { error: explanation,
    outcome: { decision: "wait", explanation }, workPlan: { status: "active", revision: "saved-plan" } }));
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
  const html = await render(request("review", "pending"), null, { actionError: "The retained plan changed." });
  expect(html).toMatch(CONTINUE);
  expect(html).toContain("The retained plan changed.");
  expect(html).toContain('role="alert"');
});

it("can continue a stopped first implementation without an existing follow-up", async () => {
  const value = request("implementation", "accepted", { stopped: true, followup: null, error: "Paused at your request." });
  expect(assistantNextStep({ request: value }).primary.kind).toBe("continue");
  const html = await render(value); expect(html).toMatch(CONTINUE); expect(html).toContain("Paused at your request.");
  expect(html).toContain("It was stopped."); expect(html).not.toMatch(STOP);
});

it("offers Implement plan and View plan only for a saved active plan at the waiting planning stage", async () => {
  const value = request("planning", "pending", { workflow: false, workPlan: { status: "active", revision: "saved-plan" } });
  const html = await render(value);
  expect(html).toContain("Implement plan"); expect(html).toContain("View plan"); expect(html).not.toMatch(CONTINUE);
  for (const changed of [
    { delivery: "uncertain" }, { status: "working" }, { stage: "implementation" }, { stage: "review" },
    { workPlan: null }, { workPlan: { status: "completed", revision: "done" } }, { helper: { executionId: "pending-cleanup" } }
  ]) expect(await render({ ...value, ...changed })).not.toContain("Implement plan");
  expect(await render(value, null, { mode: "senior" })).not.toContain("Implement plan");
  const busy = await render(value, null, { busy: "turn" });
  expect(busy).toMatch(/disabled[^>]*>[\s\S]*?Implement plan/u);
  // A held action says why beside it, and the button points at that reason.
  expect(busy).toContain("Implement plan is available when this answer ends.");
  expect(busy).toMatch(/aria-describedby="([^"]+)"[\s\S]*?Implement plan[\s\S]*$/u);
  const described = busy.match(/<button[^>]*aria-describedby="([^"]+)"/u)[1];
  expect(busy).toContain(`id="${described}"`);
});

it("says why Continue can't be pressed while an answer runs, and when it can", async () => {
  // Seen on 25 Nov 2026: a greyed-out Continue implementation with no reason, while the assistant answered a question.
  const paused = request("implementation", "pending");
  const html = await render(paused, null, { mode: "senior", busy: "turn" });
  expect(html).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Continue/u);
  expect(html).toContain("Continue is available when this answer ends.");
  expect(html).toMatch(STOP);
  for (const [busy, reason] of [["message", "Continue is available once your message is sent."], ["voice", "Continue is available once your spoken message is sent."]]) {
    expect(await render(paused, null, { mode: "senior", busy })).toContain(reason);
  }
  const idle = await render(paused, null, { mode: "senior" });
  expect(idle).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Continue/u);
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

it("reports a newly stopped active workflow once through the snackbar", async () => {
  const f = mount(request("review", "accepted", { status: "working" }));
  f.props.value = { ...f.props.value, request: request("review", "accepted", { stopped: true }) }; await nextTick();
  expect(feedback.report).toHaveBeenCalledWith(expect.objectContaining({ message: "Paused at your request.", channel: "snackbar" }));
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
  const value = request("planning", "pending", { workPlan: { status: "active", revision: "saved-plan" } });
  for (const [pendingAction, label] of [["continue", "Continuing…"], ["implement", "Starting…"]]) {
    const html = await render({ ...value, ...(pendingAction === "continue" ? { workPlan: null } : {}) }, null, { pendingAction });
    expect(html).toContain(label);
    // Pending, not disabled: the pressed button keeps keyboard focus (v-pending).
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?(Implement plan|Continue)/u);
    expect(html).not.toContain("View plan"); expect(html).not.toMatch(STOP);
    expect(await render({ ...value, ...(pendingAction === "continue" ? { workPlan: null } : {}) }, null, { pendingAction, width: 360 }),
      "nor behind More on a phone").not.toContain("View plan");
  }
  expect(await render({ ...value, delivery: "uncertain" }, null, { pendingAction: "continue" })).toContain("Checking…");
  expect(await render(value)).not.toContain("Continuing…");
});

it("offers no Continue while the workflow waits for the person's answer", async () => {
  const value = request("implementation", "accepted", { followup: undefined, awaitingAnswer: true,
    error: "Waiting for your answer. Reply in chat to continue." });
  const html = await render(value);
  expect(html).toContain("Needs you: your request"); expect(html).not.toMatch(CONTINUE);
  const planning = await render(request("planning", "accepted", { followup: undefined, awaitingAnswer: true, error: value.error,
    workPlan: { status: "active", revision: "saved-plan" } }));
  expect(planning).toContain("Implement plan"); expect(planning).not.toMatch(CONTINUE);
});

it("asks once a plan is finished whether to run the full test suite, with Yes and No", async () => {
  const asked = { messageId: "finished-plan", status: "complete", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", wholeChecks: { status: "asked", plan: "Required-field validation" } };
  const html = await render(asked);
  expect(html).toContain("Run the full test suite?");
  expect(html).toMatch(/>\s*Yes\s*</u); expect(html).toMatch(/>\s*No\s*</u);
  expect(html).not.toMatch(CONTINUE); expect(html).not.toMatch(STOP);
  // While an answer runs, both wait, and Yes says when it can be pressed.
  const busy = await render(asked, null, { busy: "turn" });
  expect(busy).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Yes/u); expect(busy).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?No/u);
  expect(busy).toContain("Yes is available when this answer ends.");
  expect(await render(asked, null, { pendingAction: "run-checks" })).toContain("Starting…");
  // Once answered or ended by another message, and for a plan finished before this question existed, it is gone.
  for (const status of ["declined", "run", "offered"]) {
    expect(await render({ ...asked, wholeChecks: { status, plan: "Required-field validation" } })).not.toContain("Run the full test suite?");
  }
  expect(await render({ ...asked, wholeChecks: undefined })).not.toContain("vibe64-next-step");
});

it("offers Stop for running work, a small JSKIT button that shows Stopping… and keeps its focus, with a refusal beside it", async () => {
  // The owner's card for running work had no Stop (29 Nov 2026): "Even if the answer is 'Just use the stop button in
  // the chat', we STILL need one here."
  const running = request("implementation", "accepted", { status: "working", followup: undefined });
  const step = assistantNextStep({ request: running, step: { step: "implementation", items: 2, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Required-name validation" }], blocked: [], waiting: [] },
    running: true, mode: "auto" });
  const card = (props) => renderToString(createSSRApp(NextStep, { request: running, step, ...props }).use(vuetify()));
  const html = await card();
  expect(html).toContain("Plan: 0 of 2 built, 0 tested · working on: Required-name validation"); expect(html).toMatch(STOP);
  // JSKIT's own small button, which keeps the 48dp touch target on a touch screen.
  expect(html).toMatch(/<button[^>]*v-btn--size-small[^>]*>[\s\S]*?>\s*Stop\s*</u);
  // Pressed: Stopping…, pending rather than disabled, so the button keeps keyboard focus (v-pending).
  const stopping = await card({ stopping: true });
  expect(stopping).toContain("Stopping…");
  expect(stopping).not.toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?Stop/u);
  // Refused, the reason stays beside it on the row, and Stop can be pressed again.
  const refused = await card({ actionError: "It did not stop. Try Stop again." });
  expect(row(refused)).toMatch(/role="alert"[^>]*>It did not stop\. Try Stop again\.</u); expect(refused).toMatch(STOP);
  // Waiting work's Stop shows Stopping… the same way, and Continue waits meanwhile.
  const waiting = request("implementation", "pending");
  const both = await renderToString(createSSRApp(NextStep, { request: waiting, step: assistantNextStep({ request: waiting }), stopping: true })
    .use(vuetify()));
  expect(both).toContain("Stopping…"); expect(both).not.toMatch(CONTINUE);
});

// The owner, 5 Dec 2026, of the long card a stopped plan showed: "This takes 2/3 of the screen on my phone! I had a ticket
// about having only one line and only read the rest if clicked." Running, stopped, paused or waiting, on a phone and a
// computer, the card is one row; More opens the rest.
it("is one row whether its work runs, is stopped, paused or waits, with the rest behind More, closed", async () => {
  const plan = { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: LONG_TITLE }], blocked: [], waiting: [] };
  const runningRequest = { messageId: "item-3", status: "working", stage: "implementation", workflow: true, delivery: "accepted", mode: "auto" };
  const cases = [
    ["running", runningRequest, { step: plan, running: true }],
    ["stopped", request("implementation", "accepted", { stopped: true, followup: null, error: "Paused at your request." }), { step: plan }],
    ["paused plan", { messageId: "answer", status: "complete", planPaused: { stage: "implementation", stoppedBy: null } },
      { step: plan, running: true }],
    ["waiting", request("implementation", "pending", { error: "Scheduling disconnected before the handoff was sent." }), { step: plan }],
    ["plan ready", request("planning", "pending", { workflow: false, workPlan: { status: "active", revision: "saved-plan" } }),
      { step: { ...plan, built: 0 } }]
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
// the card's own width, not the window's, decides whether View plan, Don't start it and Report a problem fit on its row.
it("moves the secondary actions behind More when the chat's column is too narrow for them, on a computer too", async () => {
  const ready = request("planning", "pending", { workflow: false, workPlan: { status: "active", revision: "saved-plan" } });
  mount(ready, { width: 1280 });
  const card = app._instance.subTree.component.setupState;
  expect([card.rowSecondary, card.movedSecondary], "a wide column keeps View plan on the row").toEqual([true, false]);
  card.cardWidth = 300; await nextTick();
  expect([card.rowSecondary, card.movedSecondary, card.hasMore], "a 320 px column moves it behind More").toEqual([false, true, true]);
  card.cardWidth = 600; await nextTick();
  expect([card.rowSecondary, card.movedSecondary]).toEqual([true, false]);
});

it("keeps No beside Yes and Stop on the row on a phone, and moves Don't start it and Report a problem behind More", async () => {
  problemReport.available = true;
  const asked = { messageId: "finished-plan", status: "complete", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", wholeChecks: { status: "asked", plan: "Required-field validation" } };
  const owed = request("review", "pending", { followup: { messageId: "f", owed: true }, error: "Paused for the planned restart." });
  const waiting = request("implementation", "pending", { error: "Scheduling disconnected before the handoff was sent." });
  for (const width of [360, 1280]) {
    const checks = await render(asked, null, { width });
    expect(row(checks)).toMatch(/>\s*Yes\s*</u); expect(row(checks)).toMatch(/>\s*No\s*</u);
    const skip = await render(owed, null, { width });
    expect(width === 360 ? more(skip) : row(skip), `Don't start it at ${width} px`).toContain("Don&#39;t start it");
    expect(width === 360 ? row(skip) : more(skip), `Don't start it at ${width} px`).not.toContain("Don&#39;t start it");
    const report = await render(waiting, null, { width });
    expect(row(report)).toMatch(STOP); expect(row(report)).toMatch(CONTINUE);
    expect(width === 360 ? more(report) : row(report), `Report a problem at ${width} px`).toContain("Report a problem");
    expect(width === 360 ? row(report) : more(report), `Report a problem at ${width} px`).not.toContain("Report a problem");
    // More controls the panel it opens.
    const controls = report.match(/aria-controls="([^"]+)"/u)?.[1];
    expect(controls).toBeTruthy(); expect(more(report)).toMatch(new RegExp(`^<div[^>]*id="${controls}"`, "u"));
  }
});

it("More opens the rest, and the card closes again when its step changes", async () => {
  const stopped = request("implementation", "accepted", { stopped: true, followup: null, error: "Paused at your request." });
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
  const implementing = assistantNextStep({ request: running, step: { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title: LONG_TITLE }], blocked: [], waiting: [] },
    freshness: { behind: true, changed: "17 files changed since" }, running: true, busy: "turn", mode: "auto" });
  const headline = `Plan: 2 of 6 built, 0 tested · working on: ${LONG_TITLE} · 17 files changed since the plan's last update`;
  expect(implementing.headline).toBe(headline);
  // Every card the bar shows has the one status line: running work with its Stop, a plan's line, a paused step with
  // Continue, a step waiting for a restart, and a plan waiting for Implement plan.
  const steps = [implementing,
    { state: "plan", icon: "$checklist", headline, supporting: "", next: "" },
    { state: "paused", icon: "$pending", headline: `Paused: 2 of 6 built, 0 tested · ${LONG_TITLE}`, supporting: "It was stopped. Continue carries it on.",
      next: "", primary: { kind: "plan", label: "Continue", enabled: true, waits: "", progress: "" }, secondary: { kind: "stop", label: "Stop" } },
    { state: "owed", icon: "$skipNext", headline: "After the restart: Review and Deslop", supporting: "It starts by itself.", next: "" },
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
