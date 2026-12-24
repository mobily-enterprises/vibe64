import { createRenderer, createSSRApp, h, nextTick, ref, shallowRef, ssrContextKey } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ options: null, reads: [], realtime: null, resource: null, request: vi.fn(), report: vi.fn() }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({ useEndpointResource(options) { mocks.options = options; mocks.reads.push(options); return mocks.resource; } }));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent(options) { mocks.realtime = options; } }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
vi.mock("@jskit-ai/shell-web/client/error", () => ({ useShellWebErrorRuntime: () => ({ report: mocks.report }) }));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => ({ value: "fixture" }) }));
import WorkPlan from "../../src/components/studio/vibe64-session/Vibe64WorkPlan.vue";
import WorkPlanSections from "../../src/components/studio/vibe64-session/Vibe64WorkPlanSections.vue";
import DeepRunParts from "../../src/components/studio/vibe64-session/Vibe64DeepRunParts.vue";
import { VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_COLLEAGUE_PLAN_KEY } from "../../src/lib/vibe64AssistantHost.js";
import { parseWorkPlanLines, workPlanStatusLine } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { backgroundTasksLabel, quietWaitMinutes } from "../../src/lib/vibe64BackgroundWorkLabel.js";

let app;
afterEach(() => { app?.unmount(); mocks.request.mockReset(); mocks.report.mockReset(); });
function mount(data) {
  mocks.reads = [];
  mocks.resource = { data: ref(data), loadError: ref(""), isFetching: ref(false), reload: vi.fn() };
  const props = ref({ active: true, session: { sessionId: "one" }, sessionsApiPath: "/api/projects/fixture/sessions" });
  const actor = ref({ actorKey: "local" });
  const colleague = shallowRef(null);
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const notice = ref();
  const component = { ...WorkPlan, render: () => null };
  app = renderer.createApp({ render: () => h(component, { ...props.value, ref: notice }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, actor);
  app.provide(VIBE64_COLLEAGUE_PLAN_KEY, colleague);
  app.mount({});
  return { props, actor, colleague, state: () => notice.value.$.setupState, exposed: () => notice.value };
}
const active = { available: true, status: "active", current: { status: "active" }, history: [],
  built: 0, checked: 0, total: 1, text: "Status: active\n# Reporting\n- [ ] Prove privacy\n\nEvidence will appear here." };

it("keeps the document open while live ticks and unticks arrive, and keeps completed plans accessible", async () => {
  const f = mount(active);
  expect(f.state().visible).toBe(true);
  expect(f.state().currentActive).toBe(true);
  f.state().open = true;
  mocks.resource.data.value = { ...active, text: active.text.replace("[ ]", "[x]"), checked: 1 };
  await nextTick();
  expect(f.state().sections.filter(row => row.checked !== undefined).map(row => row.checked)).toEqual([true]);
  expect(f.state().open).toBe(true);
  mocks.resource.data.value = { ...active, text: active.text + "\n- [ ] Review discovered gap" };
  await nextTick();
  expect(f.state().sections.filter(row => row.checked !== undefined).map(row => row.checked)).toEqual([false, false]);
  mocks.resource.data.value = { ...active, status: "completed", current: { status: "completed" } };
  await nextTick();
  expect(f.state().currentActive).toBe(false);
  expect(f.state().visible).toBe(true);
  expect(f.state().open).toBe(true);
  expect(f.state().label).toBe("View plan and history");
});

// A plan's v2 record (shared/planState.js): on until the person pauses it, its phase, and why it waits, when it does.
const record = (fields = {}) => ({ schemaVersion: 2, on: true, phase: "building", at: "2026-12-07T09:12:03.000Z", ...fields });

it("exposes the current plan's step from its summary read, for the chat's status line, as the plan changes", async () => {
  // The plan's record rides on its step (planState), so the line follows Working, Checking, Waiting for you and Paused.
  const implementing = { step: "implementation", items: 1, built: 0, tested: 0, working: [{ item: 1, title: "Prove privacy" }], ready: [], blocked: [], waiting: [],
    planState: record() };
  const f = mount({ ...active, current: { status: "active", step: implementing } });
  expect(f.exposed().step).toEqual(implementing);
  expect(workPlanStatusLine(f.exposed().step)).toBe("Plan: working · 0 of 1 built");
  expect(f.state().planStateWord).toBe("Working");
  expect(f.state().planChip).toEqual({ color: "warning", icon: undefined });
  mocks.resource.data.value = { ...active, current: { status: "active", step: { ...implementing, built: 1, working: [],
    planState: record({ phase: "checking", part: { index: 2, count: 4, label: "unit tests" } }) } } };
  await nextTick();
  expect(workPlanStatusLine(f.exposed().step)).toBe("Plan: waiting on background commands · the full test suite, part 2 of 4 (unit tests)");
  expect(f.state().planChip).toEqual({ color: "warning", icon: undefined });
  mocks.resource.data.value = { ...active, current: { status: "active", step: { ...implementing, built: 1, working: [],
    planState: record({ phase: "checking", waiting: { kind: "check-failed", why: "the final check failed", message: "" } }) } } };
  await nextTick();
  expect(workPlanStatusLine(f.exposed().step)).toBe("Waiting for you: the final check failed");
  expect(f.state().planStateWord).toBe("Waiting for you");
  expect(f.state().planChip).toEqual({ color: "info", icon: "$pending" });
  // Paused hides why it waited (it shows again on Resume): a neutral chip with the pause icon.
  mocks.resource.data.value = { ...active, current: { status: "active", step: { ...implementing, built: 1, working: [],
    planState: record({ on: false, waiting: { kind: "question", why: "the AI asked you something", message: "" } }) } } };
  await nextTick();
  expect(workPlanStatusLine(f.exposed().step)).toBe("Paused · 1 of 1 built");
  expect(f.state().planStateWord).toBe("Paused");
  expect(f.state().planChip).toEqual({ color: undefined, icon: "$pause" });
  expect(f.state().planWaitingLine).toBe(null);
  // E79, 8 Dec 2026: a plan its Review and Deslop completed reads as Checking while its full test suite runs, never
  // Completed; the chip leaves the part's label out, so it doesn't wrap.
  mocks.resource.data.value = { ...active, status: "completed", current: { status: "completed", step: { step: "completed",
    planState: record({ phase: "checking" }) } } };
  await nextTick();
  expect(f.state().planStateWord).toBe("Checking");
  mocks.resource.data.value = { ...active, status: "completed", current: { status: "completed", step: { step: "completed",
    planState: record({ phase: "checking", part: { index: 2, count: 9, label: "lint" } }) } } };
  await nextTick();
  expect(f.state().planStateWord).toBe("Checking · part 2 of 9");
  mocks.resource.data.value = { ...active, status: "completed", current: { status: "completed", step: { step: "completed", planState: null } } };
  await nextTick();
  // Done: no record; the panel's own chip says Completed.
  expect(f.state().planStateWord).toBe("");
  mocks.resource.data.value = { available: false, current: null, history: [] };
  await nextTick();
  expect(f.exposed().step).toBe(null);
  expect(workPlanStatusLine(f.exposed().step)).toBe("");
});

// 9 Dec 2026: a plan its Review and Deslop completed, whose final check couldn't run, showed a plain plan button, as if
// nothing were left. The button stays yellow while that plan's check runs, waits for the person or is paused, and goes
// plain once it is Done.
it("keeps the plan button yellow while a completed plan's final check runs, waits for the person or is paused", async () => {
  const completed = (planState) => ({ ...active, status: "completed", current: { status: "completed", step: { step: "completed", planState } } });
  const f = mount(completed(record({ phase: "checking", waiting: { kind: "check-not-run", why: "the final check couldn't run", message: "" } })));
  expect(f.state().currentActive).toBe(true);
  expect(f.state().label).toBe("View active plan");
  // What its yellow means is in words the person sees, its tooltip, not only its colour and its accessible name.
  expect(f.state().tooltip).toBe("View active plan: it still needs work or you");
  for (const planState of [record({ phase: "checking" }), record({ on: false })]) {
    mocks.resource.data.value = completed(planState);
    await nextTick();
    expect(f.state().currentActive, JSON.stringify(planState)).toBe(true);
  }
  mocks.resource.data.value = completed(null);
  await nextTick();
  expect(f.state().currentActive).toBe(false);
  expect(f.state().label).toBe("View plan and history");
  expect(f.state().tooltip).toBe("View plan and history");
});

// 9 Dec 2026: the plan panel's chip said nothing of why the plan stopped. Since 15 Dec 2026 a plan that can't go on by
// itself waits for the person: under its chip, the waiting line in an information banner, whatever it waits on (a final
// check's commands, check ids and error lines stay the AI's, whose reply says why), and a paused plan has none.
it("shows a waiting plan's line under its chip, never the wait's message, and none while paused", async () => {
  const waitingStep = (waiting, fields = {}) => ({ step: "completed", planState: record({ phase: "checking", waiting, ...fields }) });
  const f = mount({ ...active, current: { status: "active", step: waitingStep({ kind: "check-not-run", why: "the final check couldn't run",
    message: "The plan's final check couldn't run (jskit check): the test machine refused the check." }) } });
  expect(f.state().planStateWord).toBe("Waiting for you");
  expect(f.state().planWaitingLine).toEqual({ line: "Waiting for you: the final check couldn't run" });
  mocks.resource.data.value = { ...active, current: { status: "active", step: waitingStep({ kind: "check-failed",
    why: "the final check still fails after one fix", message: "unit tests (npm test) exited 1; its log: vibe64-helper check follow c-1" }) } };
  await nextTick();
  expect(f.state().planWaitingLine).toEqual({ line: "Waiting for you: the final check still fails after one fix" });
  // The AI's wait for something outside the chat says what, in its words.
  mocks.resource.data.value = { ...active, current: { status: "active", step: waitingStep({ kind: "outside", why: "the DNS change to propagate",
    message: "" }, { phase: "building" }) } };
  await nextTick();
  expect(f.state().planWaitingLine).toEqual({ line: "Waiting for: the DNS change to propagate" });
  mocks.resource.data.value = { ...active, current: { status: "active", step: waitingStep({ kind: "stalled", why: "2 turns without progress",
    message: "Two turns reported no progress." }, { on: false }) } };
  await nextTick();
  expect(f.state().planWaitingLine).toBe(null);
  mocks.resource.data.value = { ...active, current: { status: "active", step: { step: "completed", planState: record({ phase: "checking" }) } } };
  await nextTick();
  expect(f.state().planWaitingLine).toBe(null);
});

it("exposes how current the plan is from its summary's facts, for the dialog and the status line, as the clock and the plan move", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-11-24T12:00:00Z") });
  try {
    const step = { step: "implementation", items: 1, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Prove privacy" }], blocked: [], waiting: [],
      planState: record({ at: "2026-11-24T11:00:00Z" }) };
    const behind = { status: "active", step, updatedAt: "2026-11-24T11:13:00Z", updatedHow: "updated", changedSince: { files: 12, more: false } };
    const f = mount({ ...active, current: behind });
    expect(f.exposed().freshness).toEqual({ text: "Updated 47 min ago · 12 files changed since", updated: "Updated 47 min ago",
      changed: "12 files changed since", behind: true });
    expect(workPlanStatusLine(f.exposed().step, { freshness: f.exposed().freshness }))
      .toBe("Plan: working · 0 of 1 built · 12 files changed since the plan's last update");
    vi.advanceTimersByTime(60_000);
    await nextTick();
    expect(f.exposed().freshness.updated).toBe("Updated 48 min ago");
    // The AI checked the plan: current, and the status line says only where the plan is.
    mocks.resource.data.value = { ...active, current: { ...behind, updatedAt: "2026-11-24T12:01:00Z", updatedHow: "checked",
      changedSince: { files: 0, more: false } } };
    await nextTick();
    expect(f.exposed().freshness).toEqual({ text: "Checked just now · no files changed since", updated: "Checked just now",
      changed: "no files changed since", behind: false });
    expect(workPlanStatusLine(f.exposed().step, { freshness: f.exposed().freshness })).toBe("Plan: working · 0 of 1 built");
    // A plan read without the facts (an older server) or not active shows none.
    mocks.resource.data.value = { ...active, current: { status: "active", step } };
    await nextTick();
    expect(f.exposed().freshness).toBe(null);
  } finally {
    vi.useRealTimers();
  }
});

it("shows history with no current plan and keeps code examples separate from checklist claims", async () => {
  const f = mount({ available: false, current: null, history: [{ id: "a".repeat(64), title: "Archived", status: "active", archivedAt: "2026-09-29T00:00:00Z" }] });
  expect(f.state().visible).toBe(true);
  expect(f.state().history[0].title).toBe("Archived");
  f.state().view = "history";
  expect(f.state().showHistory).toBe(true);
  f.state().archiveId = "a".repeat(64);
  expect(f.state().showHistory).toBe(false);
  expect(f.state().selectedArchive.title).toBe("Archived");
  expect(f.state().selectedPlanReady).toBe(false);
  mocks.resource.data.value = { ...active, text: active.text + "\n```md\n- [ ] An example, not a requirement\n```", archiveId: "a".repeat(64), current: null };
  await nextTick();
  expect(f.state().sections.filter(row => row.checked !== undefined)).toHaveLength(1);
  expect(f.state().currentActive).toBe(false);
  f.props.value.session = { sessionId: "two" };
  await nextTick();
  expect(f.state().archiveId).toBe("");
  expect(f.state().view).toBe("current");
  expect(f.state().open).toBe(false);
});

it("archives the displayed current revision without starting AI and opens preserved history", async () => {
  const revision = "c".repeat(64);
  const f = mount({ ...active, current: { status: "active", revision } });
  mocks.request.mockResolvedValueOnce({ ok: true, notice: "Archived Reporting. Available in Plan history." });
  await f.state().changePlan("archive");
  expect(mocks.request).toHaveBeenCalledWith("/api/projects/fixture/sessions/one/work-plan/archive", {
    method: "POST", body: { expectedRevision: revision, expectedProgressRevision: "" }
  });
  expect(mocks.resource.reload).toHaveBeenCalledOnce();
  expect(f.state().showHistory).toBe(true);
  expect(f.state().pendingOperation).toBe("");
  expect(f.state().notice).toContain("Archived Reporting");
});

it("keeps the plan visible when archiving fails or the assistant is busy", async () => {
  const f = mount({ ...active, current: { status: "active", revision: "d".repeat(64) } });
  mocks.request.mockResolvedValueOnce({ ok: false, error: "The plan changed" });
  await f.state().changePlan("archive");
  expect(mocks.report).toHaveBeenCalledWith(expect.objectContaining({
    source: "vibe64.work-plan.archive", intent: "action-feedback", severity: "error", message: "The plan changed"
  }));
  expect(f.state().showHistory).toBe(false);
  expect(f.state().visible).toBe(true);
  f.props.value.busy = true;
  await nextTick();
  await f.state().changePlan("archive");
  expect(mocks.request).toHaveBeenCalledOnce();
});

it("live notifications refresh only the matching session and show archive notices", () => {
  const f = mount(active);
  const payload = { projectSlug: "fixture", sessionId: "one", reason: "work-plan-changed", planNotice: "Archived Reporting. Available in Plan history." };
  expect(mocks.realtime.matches({ payload })).toBe(true);
  expect(mocks.realtime.matches({ payload: { ...payload, sessionId: "other" } })).toBe(false);
  mocks.realtime.onEvent({ payload });
  expect(mocks.resource.reload).toHaveBeenCalledOnce();
  expect(f.state().notice).toContain("Archived Reporting");
});

// The plan summary holds the plan's files (its status, step, revision and history), when the AI last brought it up to
// date and how many of the session's files changed since. Every plan write announces itself (work-plan-changed), and a
// turn's checkpoint, recorded or failed, follows the files a turn changed; routing's saves (about five a message, ten in Auto) change none of
// it, and each summary read asks Git what changed.
it("reads the plan summary again for a plan change and a turn's checkpoint, never for a routing save", () => {
  mount(active);
  const change = (reason, payload = {}) => ({ payload: { projectSlug: "fixture", sessionId: "one", reason, ...payload } });
  for (let save = 0; save < 5; save += 1) {
    expect(mocks.realtime.matches(change("assistant-routing-changed", { assistantRoutingRequest: { status: "working" } }))).toBe(false);
  }
  expect(mocks.realtime.matches(change("assistant-routing-changed"))).toBe(false);
  expect(mocks.realtime.matches(change("work-plan-changed", { planNotice: "Plan updated." }))).toBe(true);
  expect(mocks.realtime.matches(change("session-turn-checkpoint-updated", { turnChangedPaths: ["src/app.js"] }))).toBe(true);
  expect(mocks.realtime.matches(change("session-turn-checkpoint-failed"))).toBe(true);
  expect(mocks.realtime.matches({ payload: { ...change("session-turn-checkpoint-updated").payload, sessionId: "other" } })).toBe(false);
});

it("makes an archive current only into an empty slot and leaves a failed restore visible", async () => {
  const id = "a".repeat(64);
  const f = mount({ ...active, archiveId: id, current: null, history: [{ id, title: "Archived", archivedAt: "2026-09-29T00:00:00Z" }] });
  f.state().view = "history";
  f.state().archiveId = id;
  mocks.request.mockRejectedValueOnce(new Error("There is already a current plan"));
  await f.state().changePlan("restore");
  expect(f.state().archiveId).toBe(id);
  expect(f.state().view).toBe("history");
  expect(mocks.report).toHaveBeenCalledWith(expect.objectContaining({ source: "vibe64.work-plan.restore" }));
  mocks.request.mockResolvedValueOnce({ ok: true });
  await f.state().changePlan("restore");
  expect(mocks.request).toHaveBeenLastCalledWith("/api/projects/fixture/sessions/one/work-plan/restore", { method: "POST", body: { archiveId: id } });
  expect(f.state().archiveId).toBe("");
  expect(f.state().view).toBe("current");
  mocks.resource.data.value = { ...active, archiveId: id };
  f.state().archiveId = id;
  await f.state().changePlan("restore");
  expect(mocks.request).toHaveBeenCalledTimes(2);
});

// 23 Dec 2026: the view read a 225 KB plan in pages of 16000 characters, 15 requests for each look at it.
it("reads a 200 KB plan whole in one request and targets the selected archive", async () => {
  const f = mount(active);
  f.state().archiveId = "a".repeat(64);
  const text = "- [ ] Keep part of the ledger in order\n".repeat(5500);
  expect(text.length).toBeGreaterThan(200 * 1024);
  mocks.request.mockResolvedValueOnce({ available: true, revision: "b".repeat(64), text, progressText: "# Progress\n", hasMore: false });
  const result = await mocks.options.queryOptions.queryFn({ signal: new AbortController().signal });
  expect(mocks.request).toHaveBeenCalledOnce();
  expect([result.text, result.progressText]).toEqual([text, "# Progress\n"]);
  const query = new URLSearchParams(mocks.request.mock.calls[0][0].split("?")[1]);
  expect(Object.fromEntries(query)).toEqual({ all: "true", archiveId: "a".repeat(64) });
  mocks.request.mockRejectedValueOnce(new Error("The plan changed"));
  await expect(mocks.options.queryOptions.queryFn({ signal: new AbortController().signal })).rejects.toThrow("plan changed");
});


it.each([
  [active, "current"],
  [{ current: null, history: [{ id: "a".repeat(64), title: "Archived" }] }, "history"]
])("opens through Colleague with the plan button's default and no mutation (%s)", async (data, expectedView) => {
  const f = mount(data);
  const viewer = f.colleague.value;
  expect(viewer.projectSlug).toBe("fixture");
  expect(viewer.sessionId).toBe("one");
  f.state().showPlan();
  expect(f.state().view).toBe(expectedView);
  f.state().open = false;
  await viewer.openPlan();
  expect(viewer.open).toBe(true);
  expect(viewer.view).toBe(expectedView);
  expect(mocks.resource.reload).toHaveBeenCalledOnce();
  expect(mocks.request).not.toHaveBeenCalled();
  f.state().open = false;
  await nextTick();
  expect(viewer.open).toBe(false);
});

it("selects the requested native tab and leaves an archived document through the normal read", async () => {
  const f = mount({ ...active, history: [{ id: "a".repeat(64), title: "Archived" }] });
  f.state().archiveId = "a".repeat(64);
  await f.colleague.value.openPlan("history");
  expect(f.state().archiveId).toBe("");
  expect(f.state().showHistory).toBe(true);
  await f.colleague.value.openPlan("current");
  expect(f.state().view).toBe("current");
  expect(mocks.request).not.toHaveBeenCalled();
});

it.each([
  [{ current: null, history: [] }, "", "no current plan or plan history"],
  [active, "Access denied", "Access denied"],
  [active, "The plan could not be loaded", "could not be loaded"]
])("does not open an unavailable plan (%s)", async (data, error, expectedError) => {
  const f = mount(data);
  mocks.resource.loadError.value = error;
  await expect(f.colleague.value.openPlan()).rejects.toThrow(expectedError);
  expect(f.state().open).toBe(false);
  expect(mocks.request).not.toHaveBeenCalled();
});

it.each(["session", "actor", "inactive", "superseded"])("rejects a %s change during its fresh read", async (change) => {
  const f = mount(active);
  let finish;
  mocks.resource.reload.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  let current = true;
  const pending = f.colleague.value.openPlan("default", () => current);
  if (change === "session") f.props.value.session = { sessionId: "two" };
  if (change === "actor") f.actor.value = { actorKey: "other" };
  if (change === "inactive") f.props.value.active = false;
  if (change === "superseded") current = false;
  await nextTick();
  finish();
  await expect(pending).rejects.toThrow("changed before its plan opened");
  expect(f.state().open).toBe(false);
  expect(mocks.request).not.toHaveBeenCalled();
});

it("publishes only its active lifetime and does not clear a replacement owner on unmount", async () => {
  const f = mount(active);
  const viewer = f.colleague.value;
  f.props.value.active = false;
  await nextTick();
  expect(f.colleague.value).toBe(null);
  expect(viewer.open).toBe(false);
  f.props.value.active = true;
  await nextTick();
  expect(f.colleague.value).toBe(viewer);
  const replacement = {};
  f.colleague.value = replacement;
  app.unmount();
  app = null;
  expect(f.colleague.value).toBe(replacement);
});


it("Plan and Progress select the same artifact and read the pair whole in one request", async () => {
  const f = mount({ ...active, progressAvailable: true, progressRevision: "e".repeat(64), progressText: "# Progress\nVerified evidence" });
  expect(f.state().planDocument).toBe("plan");
  f.state().planDocument = "progress";
  await nextTick();
  expect(f.state().sections.flatMap(section => section.blocks)).not.toEqual([]);
  expect(f.state().archiveId).toBe("");
  mocks.request.mockResolvedValueOnce({ ...active, revision: "b".repeat(64), progressRevision: "e".repeat(64), progressText: "Actual complete companion", hasMore: false });
  const result = await mocks.options.queryOptions.queryFn({ signal: new AbortController().signal });
  expect(mocks.request).toHaveBeenCalledOnce();
  expect(result.text).toBe(active.text);
  expect(result.progressText).toBe("Actual complete companion");
  expect(result.progressRevision).toBe("e".repeat(64));
});

it("keeps the summary and checklist visible while retaining the complete technical plan in a collapsed section", async () => {
  const text = "# Reporting\nShort user summary\n- [ ] Prove privacy\n\n## Technical details\n### Ownership\nUse the existing authorization owner.\n- [ ] Reject foreign access\n```js\nconst retained = true;\n```";
  const f = mount({ ...active, revision: "b".repeat(64), text });
  expect(f.state().technicalPanel).toBe(null);
  expect(f.state().overviewSections.map(section => section.checked)).toEqual([undefined, false, undefined]);
  expect(f.state().technicalSections.map(section => section.checked)).toEqual([undefined, false, undefined]);
  expect(JSON.stringify(f.state().overviewSections)).toContain("Short user summary");
  expect(JSON.stringify(f.state().overviewSections)).not.toContain("authorization owner");
  expect(JSON.stringify(f.state().technicalSections)).toContain("authorization owner");
  expect(JSON.stringify(f.state().technicalSections)).toContain("const retained = true;");
  expect(mocks.resource.data.value.text).toBe(text, "Collapse is presentation only; canonical Plan is unchanged");
  f.state().technicalPanel = "technical";
  mocks.resource.data.value = { ...mocks.resource.data.value, progressText: "New evidence", progressRevision: "e".repeat(64) };
  await nextTick();
  expect(f.state().technicalPanel).toBe("technical", "Progress updates do not collapse the same Plan");
  mocks.resource.data.value = { ...mocks.resource.data.value, revision: "c".repeat(64) };
  await nextTick();
  expect(f.state().technicalPanel).toBe(null);
});

it("keeps an earlier plan's Passes section, after Technical details, collapsed with them: a plan has no passes now", () => {
  const text = "# Reporting\nShort user summary\n- [x] Prove privacy\n\n## Technical details\nUse the existing authorization owner.\n\n## Passes\n\n- [x] Review: the plan's changes\n- [ ] Deslop: whole app";
  const f = mount({ ...active, revision: "b".repeat(64), text });
  expect(f.state().overviewSections.map(section => section.checked)).toEqual([undefined, true, undefined]);
  expect(JSON.stringify(f.state().overviewSections)).not.toContain("Deslop: whole app");
  expect(JSON.stringify(f.state().technicalSections)).toContain("Deslop: whole app");
});

it("never mistakes a fenced heading for the technical boundary or hides unmarked legacy content", () => {
  const text = "# Legacy\n```md\n## Technical details\n- [ ] Code example only\n```\n- [ ] Actual requirement\nLegacy detailed instructions remain visible.";
  const f = mount({ ...active, text });
  expect(f.state().technicalSections).toEqual([]);
  expect(f.state().overviewSections).toEqual(f.state().sections);
  expect(JSON.stringify(f.state().overviewSections)).toContain("Legacy detailed instructions");
  expect(f.state().sections.filter(section => section.checked !== undefined)).toHaveLength(1);
  expect(parseWorkPlanLines(text, { markTechnicalDetails: true })).toEqual(parseWorkPlanLines(text));
  const heading = "## Technical details\n- [ ] Step";
  expect(parseWorkPlanLines(heading)).toEqual([{ text: "## Technical details" }, { text: "Step", checked: false, built: false }]);
  expect(parseWorkPlanLines(heading, { markTechnicalDetails: true })[0].technicalDetails).toBe(true);
});

it("keeps Progress fully visible and resets expansion across documents, archives and sessions", async () => {
  const text = "# Plan\n- [ ] Deliver\n## Technical details\nExact implementation instructions";
  const f = mount({ ...active, revision: "b".repeat(64), text, progressText: text, progressAvailable: true });
  f.state().technicalPanel = "technical";
  f.state().planDocument = "progress";
  await nextTick();
  expect(f.state().technicalPanel).toBe(null);
  expect(f.state().technicalSections).toEqual([]);
  expect(JSON.stringify(f.state().overviewSections)).toContain("Exact implementation instructions");
  f.state().planDocument = "plan";
  await nextTick();
  f.state().technicalPanel = "technical";
  f.state().archiveId = "a".repeat(64);
  await nextTick();
  expect(f.state().technicalPanel).toBe(null);
  f.state().technicalPanel = "technical";
  f.props.value.session = { sessionId: "two" };
  await nextTick();
  expect(f.state().technicalPanel).toBe(null);
});


it("uses the same native viewer to show automatically archived plans while preserving both documents", () => {
  const f = mount({ available: false, current: null, history: [{ id: "b".repeat(64), title: "Completed scope", status: "completed", archivedAt: "2026-10-09T00:00:00Z" }] });
  f.state().showPlan("history");
  expect(f.state().open).toBe(true);
  expect(f.state().showHistory).toBe(true);
  expect(f.state().history[0].status).toBe("completed");
  expect(mocks.request).not.toHaveBeenCalled();
});

it("reads only the plan summary for its button and the plan text only while the dialog is open, never on focus", async () => {
  const f = mount(active);
  const [summary, document] = mocks.reads;
  expect(summary.queryKey.value[0]).toBe("vibe64-work-plan-summary");
  expect(summary.readQuery).toEqual({ summary: "true" });
  expect(summary.enabled.value).toBe(true);
  expect(summary.queryOptions.refetchOnWindowFocus).toBe(false);
  expect(document.queryOptions.refetchOnWindowFocus).toBe(false);
  expect(document.enabled.value).toBe(false, "The text is not read for the button.");
  f.state().showPlan();
  await nextTick();
  expect(document.enabled.value).toBe(true);
  mocks.realtime.onEvent({ payload: { projectSlug: "fixture", sessionId: "one", reason: "work-plan-changed" } });
  expect(mocks.resource.reload).toHaveBeenCalledTimes(2);
  f.state().open = false;
  await nextTick();
  expect(document.enabled.value).toBe(false);
});

it("shows a half-ticked item as built but not yet proven, and counts built and proven requirements", async () => {
  const text = "Status: active\n# Reporting\n- [x] Prove privacy\n- [~] Export the report\n- [ ] Email the report";
  const id = "a".repeat(64);
  const f = mount({ ...active, text, built: 2, checked: 1, total: 3,
    history: [{ id, title: "Earlier", status: "active", built: 1, checked: 0, total: 1, archivedAt: "2026-09-29T00:00:00Z" }] });
  expect(f.state().sections.filter(row => row.checked !== undefined).map(row => [row.checked, row.built]))
    .toEqual([[true, true], [false, true], [false, false]]);
  expect(f.state().planRequirements).toBe("2 built · 1 proven of 3 requirements");
  expect(f.state().history[0].requirements).toBe("1 built · 0 proven of 1 requirement");
  mocks.resource.data.value = { ...mocks.resource.data.value, text: text.replace("[~] Export", "[x] Export"), built: 2, checked: 2 };
  await nextTick();
  expect(f.state().planRequirements).toBe("2 built · 2 proven of 3 requirements");
});

it("shows each item's status in words beside an icon, never a bare checkbox, under a short legend of the statuses shown", async () => {
  const text = "Status: active\n# Shop launch\n- [ ] Console message\n  Depends on: none\n  State: working\n" +
    "- [~] Credit grants\n  Depends on: none\n- [~] Upload avatars\n  Depends on: none\n  Checked: npm test -- tests/server/avatars.test.js, 6 pass\n" +
    "- [x] Signup form\n  Depends on: none\n- [ ] Storage bucket\n  Depends on: none\n  State: blocked: the owner binds a bucket\n" +
    "- [ ] Export\n  Depends on: 5\n- [ ] Receipts\n  Depends on: none\n";
  const f = mount({ ...active, text, built: 3, checked: 1, total: 7 });
  const items = f.state().sections.filter((row) => row.status);
  expect(items.map((row) => [row.status, row.detail])).toEqual([["working", ""], ["built", ""],
    ["built", ""], ["proven", ""], ["blocked", "the owner binds a bucket"], ["waiting", ""], ["ready", ""]]);
  // The State and Checked lines show as the item's status, not as text of their own.
  expect(JSON.stringify(f.state().sections)).not.toMatch(/State: |Checked: /u);
  const page = createSSRApp(WorkPlanSections, { sections: f.state().sections, legend: true });
  page.use(createVuetify({ ssr: true }));
  const html = (await renderToString(page)).replace(/<!--[\s\S]*?-->/gu, "").replaceAll("&#39;", "'");
  expect(html).not.toContain("<input");
  const statuses = [...html.matchAll(/data-testid="vibe64-plan-item-status"[^>]*>([^<]*)</gu)].map((match) => match[1].replace(/\s+/gu, " ").trim());
  // An agent's Checked line is its word: only a test run Vibe64 records shows Built, tests pass.
  expect(statuses).toEqual(["Working on", "Built", "Built", "Proven",
    "Needs you · the owner binds a bucket", "Waiting", "Not started"]);
  expect(html).toContain('aria-label="Item statuses"');
  expect(html).not.toContain("Built, tests pass");
  for (const entry of ["Working on</span>: being worked on now", "Built</span>: the code is written",
    "Proven</span>: its tests passed in a run Vibe64 recorded", "Needs you</span>: waits for your answer or action"]) {
    expect(html).toContain(entry);
  }
});

it("an item the agent marks working on shows as Working on in the view as soon as the plan changes", async () => {
  const f = mount(active);
  expect(f.state().sections.filter((row) => row.status).map((row) => row.status)).toEqual(["ready"]);
  mocks.resource.data.value = { ...active, text: active.text.replace("- [ ] Prove privacy", "- [ ] Prove privacy\n  State: working") };
  await nextTick();
  expect(f.state().sections.filter((row) => row.status).map((row) => row.status)).toEqual(["working"]);
  const page = createSSRApp(WorkPlanSections, { sections: f.state().sections });
  page.use(createVuetify({ ssr: true }));
  expect(await renderToString(page)).toMatch(/data-status="working"[\s\S]*Working on/u);
});

it("names the plan files Vibe64 cannot use above History, which still lists every other archived plan", () => {
  const warning = "Vibe64 skipped a plan file it cannot use: /state/plans/archive/" + "c".repeat(64) +
    ".json (Vibe64 is not allowed to read it: it belongs to another account or its permissions changed).";
  const f = mount({ available: false, current: null, history: [{ id: "a".repeat(64), title: "Archived", status: "active", archivedAt: "2026-09-29T00:00:00Z" }],
    planFileProblems: [{ path: "/state/plans/archive/" + "c".repeat(64) + ".json", problem: "Vibe64 is not allowed to read it" }], warning });
  f.state().showPlan("history");
  expect(f.state().showHistory).toBe(true);
  expect(f.state().planFileWarning).toBe(warning);
  expect(f.state().history.map(item => item.title)).toEqual(["Archived"]);
  mocks.resource.data.value = { available: false, current: null, history: [] };
  expect(f.state().planFileWarning).toBe("");
});

// A deep run's parts as Vibe64 counts them from its agents' recorded reads, and who accepted one as it is: the person's
// answer to the AI's question in the chat accepts it (22 Dec 2026), so the plan view offers no Accept button.
const deepRun = { request: "Review the whole app deeply.", inventory: 30, unmeasured: [], parts: [
  { item: 0, title: "Part 1: screens", files: 28, readInFull: 20, missing: 8, missingFiles: ["src/pages/home.vue"], key: "a", accepted: null },
  { item: 1, title: "Part 2: server", files: 2, readInFull: 1, missing: 1, missingFiles: ["server/index.js"], key: "b",
    accepted: { reason: "Generated code.", by: "Ada", at: "2026-12-06T10:00:00Z" } }
] };

it("shows each deep run part's files, read in full and missing, and who accepted one as it is and why, with no button", async () => {
  const deepRunApp = createSSRApp(DeepRunParts, { deepRun });
  deepRunApp.use(createVuetify({ ssr: true }));
  const html = (await renderToString(deepRunApp)).replace(/<!--[\s\S]*?-->/gu, "");
  expect(html).toContain("30 files in its inventory, without generated or vendored files, as .gitattributes marks them");
  expect(html).toContain("8 not read in full");
  expect(html).toMatch(/Files 28<\/span>.*Read in full 20<\/span>.*Missing 8/su);
  expect(html).toContain("src/pages/home.vue");
  expect(html).toContain("Accepted by Ada: Generated code.");
  expect(html).not.toMatch(/<button|Accept as is<\/span>|aria-label="Accept /u);
});

it("an item shows Built, tests pass only from a check Vibe64 recorded, and a refused check says why and how to fix it", async () => {
  const text = "Status: active\n# Shop launch\n- [~] Refuse a blank name\n  Tests: `tests/form.test.js`\n- [~] Export threads\n  Tests: `tests/export.test.js`\n";
  const itemChecks = [
    { item: 1, passed: true, reason: "", fix: "", command: "node --test tests/form.test.js", exit: 0, red: { exit: 1 } },
    { item: 2, passed: false, reason: "make test: no test runner Vibe64 can ask which files it would run", fix: "declare a ## Test files entry", command: "" }
  ];
  const f = mount({ ...active, text, built: 2, total: 2, itemChecks });
  expect(f.state().sections.filter((row) => row.status).map((row) => [row.status, row.detail])).toEqual([
    ["tested", "node --test tests/form.test.js"],
    ["built", "make test: no test runner Vibe64 can ask which files it would run. Fix: declare a ## Test files entry"]
  ]);
});

// The owner, 9 Dec 2026: only proven, or not provable / otherwise proved, things go to Review and Deslop; the person tells
// which at a glance.
it("a full tick shows how it was proven: green with the command for a recorded check, the Checked line's words and never green by hand", async () => {
  const text = "Status: active\n# Shop launch\n- [x] Refuse a blank name\n  Tests: `tests/form.test.js`\n" +
    "- [x] Phone layout\n  Tests: refactor\n  Checked: by hand — a real phone only: tapped through every screen on one\n";
  const itemChecks = [{ item: 1, passed: true, reason: "", fix: "", command: "node --test tests/form.test.js", exit: 0, red: { exit: 1 } }];
  const f = mount({ ...active, text, built: 2, checked: 2, total: 2, itemChecks });
  expect(f.state().sections.filter((row) => row.status).map((row) => [row.status, row.detail])).toEqual([
    ["proven", "node --test tests/form.test.js"],
    ["byHand", "a real phone only: tapped through every screen on one"]
  ]);
  const page = createSSRApp(WorkPlanSections, { sections: f.state().sections, legend: true });
  page.use(createVuetify({ ssr: true }));
  const html = (await renderToString(page)).replace(/<!--[\s\S]*?-->/gu, "").replaceAll("&#39;", "'");
  const statuses = [...html.matchAll(/data-testid="vibe64-plan-item-status"[^>]*>([^<]*)</gu)].map((match) => match[1].replace(/\s+/gu, " ").trim());
  expect(statuses).toEqual(["Proven · node --test tests/form.test.js", "Proven by hand · a real phone only: tapped through every screen on one"]);
  expect(html).toContain("Proven by hand</span>: no automated check covers it: its Checked line says how it was proven");
  const item = (status) => html.split(`data-status="${status}"`)[1].split("data-status=")[0];
  expect(item("proven")).toContain("text-success");
  expect(item("byHand")).not.toContain("text-success");
});

it("a tested item whose check ran before the change on the session's dependencies says so on its one line", async () => {
  const text = "Status: active\n# Shop launch\n- [~] Refuse a blank name\n  Tests: `tests/form.test.js`\n";
  const itemChecks = [{ item: 1, passed: true, reason: "", fix: "", command: "node --test tests/form.test.js", exit: 0,
    red: { exit: 1, dependencies: "base dependencies differ from the session's (package-lock.json)" } }];
  const f = mount({ ...active, text, built: 1, total: 1, itemChecks });
  expect(f.state().sections.filter((row) => row.status).map((row) => [row.status, row.detail])).toEqual([
    ["tested", "node --test tests/form.test.js. Before the change: base dependencies differ from the session's (package-lock.json)"]
  ]);
});

// A turn waiting only on its background tasks, all quiet for 10 minutes or more (the server's quiet-wait watchdog),
// carries its quiet stretch with the turn overlay; Main chat's working line in the composer (useVibe64AutopilotView's
// thinkingLabel) says how long it has been quiet, as useVibe64AutopilotViewComposerDraft.vitest.js shows. These are the
// line's own helpers.
it("a quiet stretch of 12 minutes shows how long the background tasks have been quiet on the working line", () => {
  const nowMs = Date.parse("2026-12-23T10:12:30.000Z");
  const quietWait = { since: "2026-12-23T10:00:00.000Z", items: 1 };
  expect(quietWaitMinutes(quietWait, nowMs)).toBe(12);
  expect(backgroundTasksLabel(1, { quietMinutes: quietWaitMinutes(quietWait, nowMs) })).toBe("Still working · waiting on 1 background task, quiet for 12 min…");
  expect(backgroundTasksLabel(3, { quietMinutes: 15 })).toBe("Still working · waiting on 3 background tasks, quiet for 15 min…");
  // No quiet stretch, or one the page can't read, leaves the line as it was.
  expect(quietWaitMinutes(null, nowMs)).toBe(0);
  expect(quietWaitMinutes({ since: "not a time" }, nowMs)).toBe(0);
  expect(backgroundTasksLabel(1, { quietMinutes: 0 })).toBe("Still working · waiting on 1 background task…");
  expect(backgroundTasksLabel(0, { quietMinutes: 12 })).toBe("Still working · waiting on background tasks…");
});
