import { readFileSync } from "node:fs";
import { createRenderer, nextTick, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ realtime: [] }));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent: (options) => mocks.realtime.push(options) }));
import { SECRET_QUESTION_LIMITS } from "@local/vibe64-terminals/shared/secretQuestions";
import SecureRequestCard from "../../src/components/studio/Vibe64SecureRequestCard.vue";
import SecureRequests from "../../src/components/studio/Vibe64SecureRequests.vue";
import SecureRequestScreen from "../../src/components/studio/Vibe64SecureRequestScreen.vue";

// A secure request's card (Colleague's chat and the request's page), what it sends, and the page around it.

const secretRequest = (extra = {}) => ({ id: "req-1", kind: "secret", projectSlug: "shop", purpose: "Stripe's test key",
  asker: { kind: "mcp", name: "Claude Code" }, createdAt: "2026-12-05T10:00:00.000Z", expiresAt: "2026-12-05T10:15:00.000Z",
  secret: { name: "STRIPE_SECRET_KEY", destination: "staging", sessionId: "" },
  state: "pending", outcome: "Waiting for the person.", answeredAt: "", ...extra });

let app;
let emitted;
// One macrotask turn: every microtask the component queued has run when it ends, however many awaits that took. Used
// only where a test asserts that something did NOT change, which no state can be waited for.
const drainMicrotasks = () => new Promise((resolve) => { setTimeout(resolve, 0); });
function mount(component, props) {
  emitted = [];
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...component, render: () => null }, { ...props, onAnswered: (request) => emitted.push(request) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}
afterEach(() => {
  app?.unmount();
  mocks.realtime.length = 0;
});

it("sets a secret in the answer's body, forgets it from the field, and sends nothing empty or oversize", async () => {
  const sent = [];
  let fail = false;
  const send = async (url, options) => {
    if (fail) throw new Error("The destination refused it.");
    sent.push({ url, ...options });
    return { ok: true, request: { ...secretRequest(), state: "set", outcome: "STRIPE_SECRET_KEY is set in Staging Env." } };
  };
  const state = mount(SecureRequestCard, { secureRequest: secretRequest(), send });
  expect(state.title).toBe("Claude Code asks for STRIPE_SECRET_KEY");
  await state.answer("give");
  state.value = "   ";
  await state.answer("give");
  state.value = "é".repeat(SECRET_QUESTION_LIMITS.valueBytes / 2 + 1);
  expect(state.tooLong).toBe(true);
  await state.answer("give");
  expect(sent).toEqual([]);

  state.value = "sk_test_123";
  fail = true;
  await state.answer("give");
  expect(state.value).toBe("sk_test_123");
  expect(state.error).toBe("The destination refused it.");
  fail = false;
  await state.answer("give");
  expect(sent).toEqual([{ url: "/api/app/shop/vibe64/secure-requests/req-1/answer", method: "POST",
    body: { decision: "give", value: "sk_test_123" } }]);
  expect(state.value).toBe("");
  expect(emitted.map(({ state: answered }) => answered)).toEqual(["set"]);
  await state.answer("decline");
  expect(sent.at(-1)).toEqual({ url: "/api/app/shop/vibe64/secure-requests/req-1/answer", method: "POST", body: { decision: "decline" } });
});

it("masks the value in a field no saved sign-in fills, and says it never reaches a chat or an AI", () => {
  const source = readFileSync(new URL("../../src/components/studio/Vibe64SecureRequestCard.vue", import.meta.url), "utf8").replace(/\s+/gu, " ");
  expect(source).toMatch(/type="password" autocomplete="new-password"/u);
  expect(source).toContain("never into a chat or to any AI");
});

it("lists the person's requests from one asker, reads them again on each change, and drops an answered one", async () => {
  const calls = [];
  const send = async (url, options) => {
    calls.push({ url, ...options });
    return { ok: true, requests: [secretRequest(), secretRequest({ id: "req-2", secret: { name: "MAIL_PASSWORD", destination: "development", sessionId: "" } })] };
  };
  const state = mount(SecureRequests, { asker: "colleague", send });
  await vi.waitFor(() => expect(state.requests.map(({ id }) => id)).toEqual(["req-1", "req-2"]));
  expect(calls).toEqual([{ url: "/api/vibe64/secure-requests?asker=colleague", method: "GET" }]);
  expect(mocks.realtime.map(({ event }) => event)).toEqual(["vibe64.secure-request.changed"]);
  mocks.realtime[0].onEvent();
  await vi.waitFor(() => expect(calls.length).toBe(2));
  state.answered("req-1");
  expect(state.requests.map(({ id }) => id)).toEqual(["req-2"]);
});

it("shows the newest read of the list when two reads answer out of order", async () => {
  const reads = [];
  const send = () => new Promise((resolve) => { reads.push(resolve); });
  const state = mount(SecureRequests, { asker: "colleague", send });
  await nextTick();
  reads[0]({ ok: true, requests: [] });
  await drainMicrotasks();
  mocks.realtime[0].onEvent();
  mocks.realtime[0].onEvent();
  expect(reads).toHaveLength(3);
  // The newer read (the request was answered) arrives first; the older one, still listing it, arrives last.
  reads[2]({ ok: true, requests: [] });
  await drainMicrotasks();
  reads[1]({ ok: true, requests: [secretRequest()] });
  await drainMicrotasks();
  expect(state.requests).toEqual([]);
});

it("the page shows the card while it waits, then its outcome, and a refusal in its own words", async () => {
  const replies = [{ ok: true, request: secretRequest({ state: "set", outcome: "STRIPE_SECRET_KEY is set in Staging Env." }) }];
  const calls = [];
  const send = async (url, options) => { calls.push({ url, ...options }); return replies.shift(); };
  const state = mount(SecureRequestScreen, { requestId: "req-1", send });
  await vi.waitFor(() => expect(state.ended).toBe(true));
  expect(calls).toEqual([{ url: "/api/vibe64/secure-requests/req-1", method: "GET" }]);
  expect(state.secureRequest.outcome).toBe("STRIPE_SECRET_KEY is set in Staging Env.");
  replies.push({ ok: false, error: "This request is for another person: only the person it asks can open or answer it." });
  await state.load();
  expect(state.loadError).toBe("This request is for another person: only the person it asks can open or answer it.");
});

// The page's one line shows once it has read the request (16 Dec 2026), and a request is a secret (22 Dec 2026).
it("the page's line is the secret line once the request is read, and none before", async () => {
  let reply = () => {};
  const send = () => new Promise((resolve) => { reply = resolve; });
  const state = mount(SecureRequestScreen, { requestId: "req-1", send });
  expect(state.introduction).toBe("");
  reply({ ok: true, request: secretRequest() });
  await vi.waitFor(() => expect(state.introduction).toBe("Answer it here: a secret goes straight to where it is kept, never to any AI."));
});

it("Colleague's chat shows its cards above the message box", () => {
  const chat = readFileSync(new URL("../../packages/vibe64-colleague/src/client/Vibe64Colleague.vue", import.meta.url), "utf8");
  // Read only while Colleague shows, not on every page the person opens.
  expect(chat).toContain('<Vibe64SecureRequests v-if="bodyVisible" asker="colleague"');
  expect(chat.indexOf("<Vibe64SecureRequests")).toBeLessThan(chat.indexOf("<AssistantPromptInput"));
});
