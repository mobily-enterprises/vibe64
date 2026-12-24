import { readFileSync } from "node:fs";
import { createRenderer, h, nextTick, reactive, ssrContextKey } from "vue";
import { afterEach, expect, it, vi } from "vitest";

// Each command the card makes, and what it sent: its method, path and body.
const mocks = vi.hoisted(() => ({ commands: [], sent: [], fail: false }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    mocks.commands.push(options);
    return {
      async run() {
        if (mocks.fail) throw new Error("offline");
        mocks.sent.push({ ...options.buildCommandOptions(), body: options.buildRawPayload(), placementSource: options.placementSource });
        return { ok: true };
      }
    };
  }
}));
import { SECRET_QUESTION_LIMITS } from "@local/vibe64-terminals/shared/secretQuestions";
import { vibe64SessionSecretQuestions } from "../../src/lib/vibe64SecretQuestions.js";
import SecretQuestions from "../../src/components/studio/vibe64-session/Vibe64SecretQuestions.vue";

// How a session shows the private values its AI asks for (a card in its chat, never its header), and what it sends.

const AT = "2026-11-30T10:00:00.000Z";
const question = (name, state = "asked") => ({ name, label: `The ${name} the tests need.`, state, askedAt: AT, askedBy: "agent",
  answeredAt: state === "asked" ? "" : AT, answeredBy: state === "asked" ? "" : "ada" });
const session = (questions) => ({ sessionId: "s-1",
  metadata: questions ? { secret_questions: JSON.stringify({ schema: "vibe64.secret-questions.v1", questions }) } : {} });

let app;
let emitted;
function mount(props) {
  emitted = [];
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...SecretQuestions, render: () => null }, {
    ...props,
    onChanged: () => emitted.push("changed")
  });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}
// Mounted under a parent whose props change, as the session's page reads the session again.
function mountWithProps(initial) {
  emitted = [];
  const props = reactive({ ...initial });
  const component = { ...SecretQuestions, render: () => null };
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h(component, { ...props, onChanged: () => emitted.push("changed") }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { props, state: app._instance.subTree.component.setupState };
}
afterEach(() => {
  app?.unmount();
  mocks.commands.length = 0;
  mocks.sent.length = 0;
  mocks.fail = false;
});

it("reads the questions still waiting from a session's record", () => {
  expect(vibe64SessionSecretQuestions(session(null))).toEqual([]);
  expect(vibe64SessionSecretQuestions({ sessionId: "s-1", metadata: { secret_questions: "{not json" } })).toEqual([]);
  const waiting = vibe64SessionSecretQuestions(session([question("API_TOKEN"), question("GIVEN", "given"), question("NO", "declined")]));
  expect(waiting.map(({ name }) => name)).toEqual(["API_TOKEN"]);
});

it("gives a value in the body of its own route, forgets it from the field, and declines another; nothing empty or oversize is sent", async () => {
  const sessionsApiPath = "/api/app/shop/vibe64/sessions";
  const state = mount({ session: session([question("API_TOKEN"), question("DB_PASSWORD"), question("GIVEN", "given")]), sessionsApiPath });
  expect(state.questions.map(({ name }) => name)).toEqual(["API_TOKEN", "DB_PASSWORD"]);
  // Nothing to send yet, only blanks, or too much: nothing is sent.
  await state.run("give", "API_TOKEN");
  state.values.API_TOKEN = "   ";
  await state.run("give", "API_TOKEN");
  state.values.API_TOKEN = "é".repeat(SECRET_QUESTION_LIMITS.valueBytes / 2 + 1);
  expect(state.tooLong("API_TOKEN")).toBe(true);
  await state.run("give", "API_TOKEN");
  expect(mocks.sent).toEqual([]);

  // A failed send keeps what was typed, to try again.
  state.values.API_TOKEN = "sk_test_123";
  mocks.fail = true;
  await state.run("give", "API_TOKEN");
  expect(state.values.API_TOKEN).toBe("sk_test_123");
  mocks.fail = false;

  await state.run("give", "API_TOKEN");
  expect(mocks.sent).toEqual([{ method: "POST", path: `${sessionsApiPath}/s-1/secrets/API_TOKEN`, body: { value: "sk_test_123" },
    placementSource: "vibe64.sessions.secret.give" }]);
  expect(state.values.API_TOKEN).toBeUndefined();
  expect(state.questions.map(({ name }) => name)).toEqual(["DB_PASSWORD"]);
  expect(emitted).toEqual(["changed"]);

  await state.run("decline", "DB_PASSWORD");
  expect(mocks.sent.at(-1)).toEqual({ method: "POST", path: `${sessionsApiPath}/s-1/secrets/DB_PASSWORD/decline`, body: {},
    placementSource: "vibe64.sessions.secret.decline" });
  expect(emitted).toEqual(["changed", "changed"]);
  expect(state.questions).toEqual([]);
  for (const command of mocks.commands) expect(command).toMatchObject({ access: "never", writeMethod: "POST", suppressSuccessMessage: true });
});

// 23 Dec 2026: the card remembered each answered name for as long as the page stayed open, so a value the AI asked
// for again (the server forgets a given one, or takes a declined name again) never showed its card until a reload.
it("shows the card again when the AI asks again for a name already given or declined on this page", async () => {
  const sessionsApiPath = "/api/app/shop/vibe64/sessions";
  const mounted = mountWithProps({ session: session([question("API_TOKEN"), question("DB_PASSWORD")]), sessionsApiPath });
  const state = mounted.state;
  state.values.API_TOKEN = "sk_test_123";
  await state.run("give", "API_TOKEN");
  await state.run("decline", "DB_PASSWORD");
  // The page has not read the session again yet: the answered cards stay away.
  expect(state.questions).toEqual([]);
  const askedAgain = (name) => ({ ...question(name), askedAt: "2026-11-30T10:05:00.000Z" });
  mounted.props.session = session([askedAgain("API_TOKEN"), askedAgain("DB_PASSWORD")]);
  await nextTick();
  expect(state.questions.map(({ name }) => name)).toEqual(["API_TOKEN", "DB_PASSWORD"]);
});

it("masks each value in a field no saved sign-in fills, and says Production values never go there", () => {
  const source = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64SecretQuestions.vue", import.meta.url), "utf8")
    .replace(/\s+/gu, " ");
  expect(source).toMatch(/type="password" autocomplete="new-password"/u);
  expect(source).toContain("Never give a Production value here: type it into the Production Env form on the Production page.");
  expect(source).toContain("never into the chat");
});

it("asks in the chat, above the message box, and never in the session header", () => {
  const read = (file) => readFileSync(new URL(`../../src/components/studio/vibe64-session/${file}`, import.meta.url), "utf8");
  const chat = read("Vibe64AutopilotChat.vue");
  expect(chat).toContain('import Vibe64SecretQuestions from "./Vibe64SecretQuestions.vue";');
  // Beside the host's questions, before the next step and the message box.
  expect(chat.indexOf("<Vibe64SecretQuestions")).toBeGreaterThan(chat.indexOf("<Vibe64ProblemConsents"));
  expect(chat.indexOf("<Vibe64SecretQuestions")).toBeLessThan(chat.indexOf("<Vibe64NextStep"));
  const header = read("Vibe64AutopilotSessionHeader.vue");
  expect(header).not.toMatch(/secret|private value/iu);
});
