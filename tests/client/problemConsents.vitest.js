import { readFileSync } from "node:fs";
import { createRenderer, createSSRApp, h, nextTick, reactive, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

// Each command the card makes, and what it sent: its method, path and body.
const mocks = vi.hoisted(() => ({ commands: [], sent: [], fail: null, answer: { ok: true } }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    mocks.commands.push(options);
    return {
      async run() {
        if (mocks.fail) throw mocks.fail;
        mocks.sent.push({ ...options.buildCommandOptions(), body: options.buildRawPayload(), placementSource: options.placementSource });
        return mocks.answer;
      }
    };
  }
}));
import ProblemConsents from "../../src/components/studio/vibe64-session/Vibe64ProblemConsents.vue";

// A host's question about a problem raised in a session is a card in its chat, above the message box, until the
// signed-in person answers it: Allow sends the answer and shows the host's words, or its refusal beside the card;
// Not now puts it away. The session's header and toolbar keep no help-request flag any more: the AI raises problems.

const AT = "2026-12-01T10:00:00.000Z";
// The fake host words its question and answer as a hosting service does, naming itself as the reader.
const QUESTION = "Your AI raised ticket PR-1 to Vibe64. Let Vibe64 read shop for 14 days to diagnose it?";
const ALLOWED = "Vibe64 may read shop, without changing anything, until 15 December 2026. Withdraw it in Management → Tickets.";
const LINK = "https://help.example.test/requests/PR-1";
const consent = (id, question = QUESTION, link = "") => ({ id, question, reference: "PR-1", link, askedAt: AT });
const session = (consents) => ({ sessionId: "s-1",
  metadata: consents ? { problem_consents: JSON.stringify({ schema: "vibe64.problem-consents.v1", consents }) } : {} });
const read = (file) => readFileSync(new URL(`../../src/components/studio/vibe64-session/${file}`, import.meta.url), "utf8");

let app;
let emitted;
function mount(props) {
  emitted = [];
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...ProblemConsents, render: () => null }, { ...props, onChanged: () => emitted.push("changed") });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}
afterEach(() => {
  app?.unmount();
  mocks.commands.length = 0;
  mocks.sent.length = 0;
  mocks.fail = null;
  mocks.answer = { ok: true };
});

it("shows each waiting question; Allow sends the answer on its own route and shows the host's words", async () => {
  const sessionsApiPath = "/api/app/shop/vibe64/sessions";
  const state = mount({ session: session([consent("access-14d", QUESTION, LINK), consent("logs/7d", "Let Vibe64 read shop's logs for 7 days?")]),
    sessionsApiPath });
  // Each is about the host's reference, linked where the host gave a link.
  expect(state.consents.map(({ id, reference, link }) => [id, reference, link])).toEqual([["access-14d", "PR-1", LINK], ["logs/7d", "PR-1", ""]]);

  mocks.answer = { ok: true, sessionId: "s-1", consentId: "access-14d", message: ALLOWED };
  await state.run("allow", "access-14d");
  expect(mocks.sent).toEqual([{ method: "POST", path: `${sessionsApiPath}/s-1/problem-consents/access-14d/allow`, body: {},
    placementSource: "vibe64.problem-report.consent.allow" }]);
  expect(state.consents.map(({ id }) => id)).toEqual(["logs/7d"]);
  // Once allowed, the card is the host's answer: the question is not asked again.
  expect(state.answers).toEqual([{ id: "access-14d", message: ALLOWED }]);
  expect(emitted).toEqual(["changed"]);
  state.forget("access-14d");
  expect(state.answers).toEqual([]);

  // Not now puts it away; the id is one path segment.
  await state.run("dismiss", "logs/7d");
  expect(mocks.sent.at(-1)).toEqual({ method: "POST", path: `${sessionsApiPath}/s-1/problem-consents/logs%2F7d/dismiss`, body: {},
    placementSource: "vibe64.problem-report.consent.dismiss" });
  expect(state.consents).toEqual([]);
  expect(state.answers).toEqual([]);
  expect(emitted).toEqual(["changed", "changed"]);
  for (const command of mocks.commands) expect(command).toMatchObject({ access: "never", writeMethod: "POST", suppressSuccessMessage: true });
});

it("keeps the card when the host refuses, saying why beside it, and shows nothing without a question", async () => {
  const state = mount({ session: session([consent("access-14d")]), sessionsApiPath: "/api/app/shop/vibe64/sessions" });
  mocks.fail = new Error("Only the workspace's owner can let Vibe64 read this project.");
  await state.run("allow", "access-14d");
  expect(state.consents.map(({ id }) => id)).toEqual(["access-14d"]);
  expect(state.errors).toEqual({ "access-14d": "Only the workspace's owner can let Vibe64 read this project." });
  expect(emitted).toEqual([]);
  mocks.fail = null;
  await state.run("dismiss", "access-14d");
  expect(state.errors).toEqual({});
  expect(state.consents).toEqual([]);
  app.unmount();
  app = null;

  for (const stored of [null, { sessionId: "s-1", metadata: { problem_consents: "{not json" } }]) {
    const empty = mount({ session: stored || session(null), sessionsApiPath: "/api/app/shop/vibe64/sessions" });
    expect(empty.consents).toEqual([]);
    app.unmount();
    app = null;
  }
});

// 23 Dec 2026: the card remembered each answered id for as long as the page stayed open, so a host that asked the same
// question again later never had its card shown until a reload.
it("shows the card again when the host asks the same question again later", async () => {
  const props = reactive({ session: session([consent("access-14d"), consent("logs-7d")]), sessionsApiPath: "/api/app/shop/vibe64/sessions" });
  const component = { ...ProblemConsents, render: () => null };
  const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ render: () => h(component, { ...props }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  const state = app._instance.subTree.component.setupState;
  await state.run("allow", "access-14d");
  await state.run("dismiss", "logs-7d");
  expect(state.consents).toEqual([]);
  const later = (id) => ({ ...consent(id), askedAt: "2026-12-08T10:00:00.000Z" });
  props.session = session([later("access-14d"), later("logs-7d")]);
  await nextTick();
  expect(state.consents.map(({ id }) => id)).toEqual(["access-14d", "logs-7d"]);
  // Allowed again: one answer card, the host's latest words.
  mocks.answer = { ok: true, message: "Allowed again." };
  await state.run("allow", "access-14d");
  expect(state.answers).toEqual([{ id: "access-14d", message: "Allowed again." }]);
});

// 23 Dec 2026: a host's id may hold spaces ("access 14 days"), and the card named itself by an id built from it, which
// aria-labelledby read as several ids that do not exist: the card had no accessible name.
it("names each card by its question whatever the host's id holds", async () => {
  const ssr = createSSRApp({ render: () => h(ProblemConsents, {
    session: session([consent("access 14 days"), consent("logs/7d \"quoted\"", "Let Vibe64 read shop's logs for 7 days?")]),
    sessionsApiPath: "/api/app/shop/vibe64/sessions"
  }) });
  ssr.use(createVuetify());
  const html = await renderToString(ssr);
  const labels = [...html.matchAll(/<section[^>]*aria-labelledby="([^"]*)"/gu)].map(([, value]) => value);
  expect(labels).toHaveLength(2);
  const questions = [];
  for (const label of labels) {
    expect(label).toMatch(/^\S+$/u);
    const id = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const named = html.match(new RegExp(`<p[^>]*\\sid="${id}"[^>]*>([^<]*)</p>`, "u"));
    expect(named, label).not.toBe(null);
    questions.push(named[1]);
  }
  expect(questions).toEqual([QUESTION, "Let Vibe64 read shop&#39;s logs for 7 days?"]);
});

it("is a card in the chat above the message box, with Allow as its one filled button, and no help-request flag is left", () => {
  const card = read("Vibe64ProblemConsents.vue");
  expect(card).toMatch(/data-testid="vibe64-problem-consent"/u);
  expect(card).toMatch(/>\s*Not now\s*</u);
  expect(card).toMatch(/color="primary"[^>]*variant="flat"[^>]*>\s*Allow\s*</su);
  expect(card).toMatch(/role="alert"/u);
  // The answered card is titled Allowed, above the host's words, and never repeats the question.
  expect(card).toMatch(/<p class="text-title-small">Allowed<\/p>\s*<p v-if="answer\.message" class="text-body-small">\{\{ answer\.message \}\}<\/p>/u);
  expect(card).not.toMatch(/answer\.question/u);
  // The problem's reference opens the host's page for it, in a new tab, where the host gives one.
  expect(card).toMatch(/<a [^>]*:href="consent\.link"[^>]*rel="noopener noreferrer"[^>]*target="_blank"[^>]*>\s*\{\{ consent\.reference \}\}/u);
  const chat = read("Vibe64AutopilotChat.vue");
  expect(chat.indexOf("<Vibe64ProblemConsents")).toBeGreaterThan(-1);
  expect(chat.indexOf("<Vibe64ProblemConsents")).toBeLessThan(chat.indexOf("<Vibe64AutopilotPromptTextarea"));
  for (const file of ["Vibe64AutopilotSessionHeader.vue", "Vibe64SessionToolbar.vue"]) {
    expect(read(file), file).not.toMatch(/need.?help/iu);
  }
});
