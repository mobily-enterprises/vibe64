import { createRenderer, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ save: null, feedback: null }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: () => ({ save: mocks.save })
}));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => mocks.feedback }));

import Vibe64CreatePullRequestDialog from "../../src/components/studio/vibe64-session/Vibe64CreatePullRequestDialog.vue";

// The dialog without its template: the same component on every render, so a changed prop updates the one instance.
const dialogState = { ...Vibe64CreatePullRequestDialog, render: () => null };
const destination = (branch) => ({ mode: "github", repository: "acme/shop", branch, sessionId: "session-1" });
let app;
// The dialog's state as its template reads it, with the events it emits; Vuetify's widgets are not part of it.
function mountDialog(context, { modelValue = true } = {}) {
  const emitted = [];
  const props = reactive({ modelValue, dashboardContext: context });
  const instance = ref();
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h(dialogState, {
    ...props, ref: instance,
    "onUpdate:modelValue": (value) => emitted.push(["update:modelValue", value]),
    onCreated: (value) => emitted.push(["created", value])
  }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { dialog: instance.value.$.setupState, emitted, props };
}
function dashboardContext(workState) {
  return reactive({
    projectContext: { repository: { defaultBranch: "main", owner: "acme", name: "shop" } },
    refreshSessionWork: vi.fn(async () => null),
    session: { sessionId: "session-1", metadata: {} },
    sessionId: "session-1",
    sessionsApiPath: "/api/sessions",
    workState
  });
}

beforeEach(() => {
  mocks.save = vi.fn(async () => ({ ok: true, pullRequest: { number: 7 } }));
  mocks.feedback = { success: vi.fn(), error: vi.fn() };
});
afterEach(() => { app?.unmount(); app = null; });

// Opened while the session's repository status was not read yet, the dialog said "Refresh repository status before
// creating a pull request." and kept Create disabled after the status arrived; a destination that changed while it was
// open showed its new branch but was sent as the old one.
it("reviews the destination it shows: the first one read while it is open, kept until it opens again", async () => {
  const context = dashboardContext(null);
  const { dialog, props } = mountDialog(context);
  expect(dialog.destinationReview, "nothing to review yet: Create waits").toBeNull();
  context.workState = { destination: destination("feature/cart") };
  await nextTick();
  expect(dialog.destinationReview, "the status arrived: Create can send it").toEqual(destination("feature/cart"));
  expect(dialog.branch).toBe("feature/cart");
  context.workState = { destination: destination("feature/checkout") };
  await nextTick();
  expect(dialog.branch, "the branch shown is the one reviewed").toBe("feature/cart");
  dialog.title = "Add the cart";
  await dialog.submit();
  expect(mocks.save.mock.calls[0][0].destinationReview, "what the dialog shows is what it sends").toEqual(destination("feature/cart"));

  props.modelValue = false;
  await nextTick();
  props.modelValue = true;
  await nextTick();
  expect(dialog.branch, "opened again, it reviews the destination as it is now").toBe("feature/checkout");
});

it("one Create sends one request with its own id, which its repeats keep; then it closes, says so and refreshes the session's work", async () => {
  mocks.save.mockResolvedValueOnce({ ok: true, creating: true, waitingFor: "creating" });
  const context = dashboardContext({ destination: destination("feature/cart") });
  const { dialog, emitted } = mountDialog(context);
  dialog.title = "  Add the cart  ";
  dialog.body = "Lets people keep items.";
  dialog.draft = false;
  await Promise.all([dialog.submit(), dialog.submit()]);
  expect(mocks.save, "the held answer is repeated once, with the same requestId and repeat: true").toHaveBeenCalledTimes(2);
  const [[first, options], [repeat]] = mocks.save.mock.calls;
  expect(first).toEqual({ title: "Add the cart", body: "Lets people keep items.", draft: false,
    destinationReview: destination("feature/cart"), requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
  expect(options).toEqual({ method: "POST" });
  expect(repeat).toEqual({ ...first, repeat: true });
  expect(emitted).toEqual([["created", { number: 7 }], ["update:modelValue", false]]);
  expect(mocks.feedback.success).toHaveBeenCalledWith("Pull request created. Future commits update its source branch.");
  expect(context.refreshSessionWork).toHaveBeenCalledTimes(1);
  expect(dialog.pending).toBe(false);

  // The next Create is a creation of its own.
  await dialog.submit();
  expect(mocks.save.mock.calls[2][0].requestId).not.toBe(first.requestId);
});

it("a refused Create keeps the dialog open with the server's reason, and creates nothing without a title", async () => {
  const refusal = Object.assign(new Error("Review this session's repository and branch again before saving."), {
    code: "vibe64_session_repository_review_changed", status: 409
  });
  mocks.save.mockRejectedValueOnce(refusal);
  const context = dashboardContext({ destination: destination("feature/cart") });
  const { dialog, emitted } = mountDialog(context);
  dialog.title = "Add the cart";
  await dialog.submit();
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(mocks.feedback.error).toHaveBeenCalledWith(refusal, "The pull request could not be confirmed. Retry to check GitHub and continue.");
  expect(emitted).toEqual([]);
  expect(context.refreshSessionWork).not.toHaveBeenCalled();
  expect(dialog.pending).toBe(false);
  dialog.title = "   ";
  await dialog.submit();
  expect(mocks.save).toHaveBeenCalledTimes(1);
});
