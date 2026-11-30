import { readFileSync } from "node:fs";
import { createRenderer, ssrContextKey } from "vue";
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
import { vibe64SecretQuestionsPresentation, vibe64SessionSecretQuestions } from "../../src/lib/vibe64SecretQuestions.js";
import SecretQuestionDialog from "../../src/components/studio/vibe64-session/Vibe64SecretQuestionDialog.vue";

// How a session shows the private values its AI asks for (the header's chip and the card), and what the card sends.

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
  app = renderer.createApp({ ...SecretQuestionDialog, render: () => null }, {
    ...props,
    onClose: () => emitted.push("close"),
    onChanged: () => emitted.push("changed")
  });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}
afterEach(() => {
  app?.unmount();
  mocks.commands.length = 0;
  mocks.sent.length = 0;
  mocks.fail = false;
});

it("reads the questions still waiting from a session's record, and says how many in its header", () => {
  expect(vibe64SessionSecretQuestions(session(null))).toEqual([]);
  expect(vibe64SessionSecretQuestions({ sessionId: "s-1", metadata: { secret_questions: "{not json" } })).toEqual([]);
  const waiting = vibe64SessionSecretQuestions(session([question("API_TOKEN"), question("GIVEN", "given"), question("NO", "declined")]));
  expect(waiting.map(({ name }) => name)).toEqual(["API_TOKEN"]);
  expect(vibe64SecretQuestionsPresentation([])).toBeNull();
  expect(vibe64SecretQuestionsPresentation(waiting).label).toBe("Private value asked");
  expect(vibe64SecretQuestionsPresentation([...waiting, question("DB_PASSWORD")]).label).toBe("2 private values asked");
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
  expect(emitted).toEqual(["changed", "changed", "close"]);
  for (const command of mocks.commands) expect(command).toMatchObject({ access: "never", writeMethod: "POST", suppressSuccessMessage: true });
});

it("masks each value in a field no saved sign-in fills, and says Production values never go there", () => {
  const source = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64SecretQuestionDialog.vue", import.meta.url), "utf8");
  expect(source).toMatch(/type="password"\s+autocomplete="new-password"/u);
  expect(source).toContain("Never give a Production value here: type it into the Production Env form on the Deploy page.");
  expect(source).toContain("never into the chat");
});
