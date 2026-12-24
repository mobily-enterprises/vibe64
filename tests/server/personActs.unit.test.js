// The acts only the person does (the owner, 22 Dec 2026): Save, publish to Staging, publish the packages, deploy to
// Production and accept a deep run's part as it is, each done by the person's own typed yes to the AI's question, as
// them; never by Colleague (in-app or MCP), another session, an automation or the AI itself.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { measureNothing } from "../../packages/vibe64-sessions/src/server/conversationSize.js";
import { createSessionMessages } from "../../packages/vibe64-sessions/src/server/sessionMessages.js";
import { PERSON_ACTS_INSTRUCTION } from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { personTyped } from "@local/vibe64-core/server/actionContext";
import { manageWorkPlan, readDeepRunStatus, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createServiceAgentConversations } from "../../packages/vibe64-terminals/src/server/serviceAgentConversations.js";
import {
  answeringPersonActs, PERSON_ACTS, personActQuestion, personActsAnswered, personActsFromAnswer
} from "../../packages/vibe64-terminals/src/server/personActs.js";

const PERSON = Object.freeze({ channel: "api", surface: "app", requestMeta: { request: {} }, projectSlug: "shop" });
const ASKING = "Everything is checked.\n\n[1] Save this session's work? The form's 3 files.\n[2] Deploy to Production? Commit abc1234, $12 a month.";

/** The acts' owners, faked: each action run is recorded with its input and the context it ran as. */
function owners({ asking = ASKING, actions = {}, tail = null } = {}) {
  const runs = [];
  const reads = [];
  const context = { runtime: { store: { readConversationTail: async () => {
    reads.push("tail");
    return tail || [{ assistant: { messageId: "a-1", text: asking }, messages: [{ role: "user", messageId: "m-0", text: "Finish it." },
      { role: "assistant", messageId: "a-1", text: asking }] }];
  } } } };
  const known = {
    "vibe64.sessions.work.inspect": () => ({ unsaved: true, changes: "3 files", destination: { mode: "main" } }),
    "vibe64.sessions.work.save": () => ({ ok: true }),
    ...actions
  };
  return {
    runs, reads,
    assistantContext: { assistantSessionOptions: async () => context },
    executeAction: async (actionId, input, as) => {
      runs.push({ actionId, input, channel: as.channel, projectSlug: as.projectSlug });
      if (!known[actionId]) throw new Error(`No action ${actionId} is registered.`);
      return known[actionId](input);
    },
    acceptParts: async () => ["Accepted “Part 2: client” as it is."]
  };
}

test("each act's question is in the Main chat's instructions word for word, and an act is read only from its own question", () => {
  for (const act of PERSON_ACTS) assert.ok(PERSON_ACTS_INSTRUCTION.includes(personActQuestion(act)), act.act);
  assert.deepEqual(personActsAnswered(ASKING, "[1] Yes\n[2] No, not yet").map(({ act, asked }) => [act.act, asked]),
    [["save", "The form's 3 files."]]);
  assert.deepEqual(personActsAnswered(ASKING, "[1] yes please\n[2] Yes").map(({ act }) => act.act), ["save", "deploy-production"]);
  // A no, an answer that isn't a yes, no answer to it, and a question in other words do nothing.
  for (const answer of ["[1] No", "[1] Sure", "[2] Later", "Why?"]) assert.deepEqual(personActsAnswered(ASKING, answer), [], answer);
  assert.deepEqual(personActsAnswered("[1] Shall I save the work?", "Yes"), []);
  assert.deepEqual(personActsAnswered("[1] Publish to Staging? The saved commit abc1234.", "Yes, go")
    .map(({ act, asked }) => [act.act, asked]), [["publish-staging", "The saved commit abc1234."]]);
  assert.deepEqual(personActsAnswered("[1] Accept “Part 2: client” as it is? Generated.", "Yes").map(({ act }) => act.act), ["accept-part"]);
  // Several parts in one question, as the instructions word it.
  assert.ok(PERSON_ACTS_INSTRUCTION.includes("`[1] Accept these parts as they are? “<a part's title>”, “<another's>” "));
  assert.deepEqual(personActsAnswered("[1] Accept these parts as they are? “A”, “B” Generated.", "Yes").map(({ act }) => act.act), ["accept-part"]);
});

test("accept is a yes only to accepting a deep run's part: to any other act it does nothing", () => {
  for (const answer of ["[2] Accept", "[2] Accepted", "[1] Accept it\n[2] Accept as it is"]) {
    assert.deepEqual(personActsAnswered(ASKING, answer), [], answer);
  }
  for (const answer of ["Accept", "Accepted", "accept it as it is"]) {
    assert.deepEqual(personActsAnswered("[1] Accept “Part 2: client” as it is? Generated.", answer).map(({ act }) => act.act),
      ["accept-part"], answer);
  }
});

test("each act runs once, however many of the AI's questions ask it", async () => {
  const asking = "Ready.\n\n[1] Deploy to Production? Commit abc1234.\n[2] Save this session's work? The form.\n" +
    "[3] Deploy to Production? Commit abc1234, $12 a month.\n[4] Save this session's work? The form's 3 files.";
  const f = owners({ asking, actions: { "vibe64.production.deploy.answered": () => ({ ok: true, message: "Deploy started." }) } });
  const outcomes = await personActsFromAnswer(f, "s1", { message: "[1] Yes\n[2] Yes\n[3] Yes\n[4] Yes" }, {}, PERSON);
  assert.deepEqual(f.runs.map(({ actionId, input }) => [actionId, input]), [
    ["vibe64.production.deploy.answered", { asked: "Commit abc1234." }],
    ["vibe64.sessions.work.inspect", { sessionId: "s1" }],
    ["vibe64.sessions.work.save", { sessionId: "s1", destinationReview: { mode: "main" } }]
  ]);
  assert.deepEqual(outcomes, ["Deploy started.", "Saved 3 files to this project's main."]);
});

test("only the person's own typed message is theirs: never Colleague's, an MCP client's, an automation's or Vibe64's own", () => {
  assert.equal(personTyped(PERSON), true);
  for (const context of [null, {}, { channel: "internal" }, { channel: "automation" }, { ...PERSON, colleague: { autonomous: false } },
    { ...PERSON, orchestrator: { client: "Claude Code", forPerson: "Ada" } }]) {
    assert.equal(personTyped(context), false, JSON.stringify(context));
  }
});

test("the person's yes saves as them with Save's own checks, and an act this editor has no action for says so", async () => {
  const f = owners();
  const outcomes = await personActsFromAnswer(f, "s1", { message: "[1] Yes\n[2] Yes" }, {}, PERSON);
  assert.deepEqual(f.runs.map(({ actionId, input, channel, projectSlug }) => [actionId, input, channel, projectSlug]), [
    ["vibe64.sessions.work.inspect", { sessionId: "s1" }, "api", "shop"],
    ["vibe64.sessions.work.save", { sessionId: "s1", destinationReview: { mode: "main" } }, "api", "shop"],
    ["vibe64.production.deploy.answered", { asked: "Commit abc1234, $12 a month." }, "api", "shop"]
  ]);
  assert.deepEqual(outcomes, ["Saved 3 files to this project's main.",
    "Deploy to Production did not run: No action vibe64.production.deploy.answered is registered."]);
  // A host's action answers for its act; Save with nothing to save says so.
  const g = owners({ actions: { "vibe64.sessions.work.inspect": () => ({ unsaved: false }),
    "vibe64.production.deploy.answered": () => ({ ok: true, message: "Deploy to Production started: commit abc1234." }) } });
  assert.deepEqual(await personActsFromAnswer(g, "s1", { message: "[1] Yes\n[2] Yes" }, {}, PERSON),
    ["Save had nothing to save.", "Deploy to Production started: commit abc1234."]);
});

test("a message not the person's own typed one does no act and reads nothing, whatever it says", async () => {
  for (const context of [null, { channel: "internal" }, { ...PERSON, colleague: {} }, { ...PERSON, orchestrator: { client: "x", forPerson: "Ada" } }]) {
    const f = owners();
    assert.deepEqual(await personActsFromAnswer(f, "s1", { message: "[1] Yes\n[2] Yes" }, {}, context), []);
    assert.deepEqual([f.runs, f.reads], [[], []], JSON.stringify(context));
  }
});

test("the message goes on with what the acts did leading it for the AI, the chat keeping the person's words", async () => {
  const sent = [];
  const send = answeringPersonActs({ sendAgentMessage: async (_id, input, options) => { sent.push({ input, options }); return { ok: true }; } },
    async (_id, _input, _options, personContext) => (personContext ? ["Saved 3 files to this project's main."] : []), silentLogger);
  await send("s1", { messageId: "m-1", message: "[1] Yes" }, { personContext: PERSON, vibe64User: { username: "ada" } });
  assert.deepEqual(sent[0].input, { messageId: "m-1", displayMessage: "[1] Yes",
    message: "[Vibe64: the person's answer did this: Saved 3 files to this project's main.]\n\n[1] Yes" });
  assert.deepEqual(sent[0].options, { vibe64User: { username: "ada" } }, "the person's context never reaches the routing");
  await send("s1", { messageId: "m-2", message: "[1] Yes" }, {});
  assert.deepEqual(sent[1].input, { messageId: "m-2", message: "[1] Yes" });
});

test("the Main chat's send gives its person's own context only to the person's own typed message", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-person-acts-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state/projects/shop") });
  await store.createSession({ runtimeKind: "genesis", sessionId: "main", metadata: { source_path: "/source/main" } });
  const options = [];
  const messages = createSessionMessages({
    conversationSize: measureNothing, logger: silentLogger, mainBrowserAuthority: () => ({}),
    project: { createRuntimeWithoutSource: async () => ({ store, getSessionChange: async () => null }) },
    publishProjectChanged: async () => null, publishSessionChanged: async () => null, setupRunner: { wait: () => null }, sourceEditor: {},
    terminals: { openProjectRuntime: async () => ({ ok: true }), sendAgentMessage: async (_id, input, given) => {
      options.push(given.personContext || null);
      return { ok: true, delivered: true, messageId: input.messageId };
    } }
  });
  t.after(() => messages.closeHeldMessages());
  const colleague = { ...PERSON, colleague: { autonomous: false } };
  const orchestrator = { ...PERSON, orchestrator: { client: "Claude Code", forPerson: "Ada" } };
  for (const context of [PERSON, colleague, orchestrator, { channel: "internal" }]) {
    await messages.sendMainChatMessage({ sessionId: "main", message: "[1] Yes" }, context);
  }
  assert.deepEqual(options, [PERSON, null, null, null]);
});

// A session with a deep run's plan of three parts, none read, and the Main chat's last reply `asking`: the person's own
// answers go through personActsFromAnswer and the real acceptance (serviceAgentConversations.js acceptPartsFromAnswer).
const DEEP_REQUEST = "Review the whole app deeply.";
const DEEP_PLAN = [`# Review`, "", `Deep run: ${DEEP_REQUEST}`, "", "- [ ] Part 1: server", "  Files: `src/server.js`",
  "- [ ] Part 2: client", "  Files: `src/client.js`", "- [ ] Part 3: docs", "  Files: `README.md`", ""].join("\n");

async function deepRun(t, { plan = DEEP_PLAN } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-person-acts-deep-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sessionId = "deep-run-session";
  const source = path.join(root, "sessions", "active", sessionId, "source");
  for (const [name, text] of Object.entries({ "src/server.js": "export {};\n", "src/client.js": "export {};\n", "README.md": "# Shop\n" })) {
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), text);
  }
  execFileSync("git", ["init", "-q", source]);
  let asking = "";
  // The conversation's turns, oldest first, when a test gives them (tail); else one turn whose reply is `asking`.
  let turns = null;
  // What the chat shows of Vibe64's own notices (writeConversationSystemMessage).
  const chat = [];
  const context = {
    session: { sessionId, metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } },
    runtime: { store: {
      paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") }),
      readConversationTail: async (_id, { userLimit = 2 } = {}) => {
        if (!turns) return [{ user: { messageId: "m-0", text: DEEP_REQUEST }, assistant: { messageId: "a-0", text: asking },
          messages: [{ role: "user", messageId: "m-0", text: DEEP_REQUEST }, { role: "assistant", messageId: "a-0", text: asking }] }];
        // As the store reads it: back from the newest turn to the userLimit-th with a user message.
        let users = 0;
        const read = [];
        for (const turn of [...turns].reverse()) {
          read.unshift(turn);
          if (turn.user && ++users >= userLimit) break;
        }
        return read;
      },
      writeConversationSystemMessage: async (_id, notice) => {
        chat.push(notice.text);
        return { turnId: `system-${chat.length}`, messages: [{ role: "system", text: notice.text }] };
      }
    } }
  };
  const sources = { sourceRoot: source, connectedRoots: [], requestText: DEEP_REQUEST,
    transcripts: async () => ({ main: [], helpers: [], unmeasured: [] }),
    git: async (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }) };
  await manageWorkPlan(context, { operation: "new", text: plan }, "senior", { deepRun: async () => sources });
  const notices = [];
  const conversations = createServiceAgentConversations({
    deepRunHomes: { claudeConfigRoot: () => path.join(root, "claude-home"), codexHome: path.join(root, "codex-home") },
    assistantContext: { assistantSessionOptions: async () => context },
    publishAgentSessionChanged: async (_id, event) => notices.push(event.payload.planNotice)
  });
  const owners = { assistantContext: { assistantSessionOptions: async () => context }, executeAction: async () => ({ ok: true }),
    acceptParts: conversations.acceptPartsFromAnswer };
  const sent = [];
  const send = answeringPersonActs({ sendAgentMessage: async (_id, input) => sent.push(input) },
    (id, input, options, personContext) => personActsFromAnswer(owners, id, input, options, personContext), silentLogger);
  return {
    context, notices, sent, chat, sources,
    ask: (text) => { asking = text; },
    tail: (given) => { turns = given; },
    answer: (message, input = {}) => send(sessionId, { messageId: `m-${sent.length + 1}`, message, ...input },
      { personContext: PERSON, vibe64User: { preferredName: "Ada" } }),
    accepted: async () => (await readDeepRunStatus(context, async () => sources)).parts.map((part) => part.accepted?.by || null)
  };
}

test("a yes to one question listing several parts accepts every one of them, in one Progress section", async (t) => {
  const f = await deepRun(t);
  f.ask("Three parts are generated.\n\n[1] Accept these parts as they are? “Part 1: server”, “Part 2: client” and “Part 3: docs” They are generated.");
  await f.answer("Yes");
  assert.deepEqual(await f.accepted(), ["Ada", "Ada", "Ada"]);
  assert.deepEqual(f.notices, ["Accepted “Part 1: server”, “Part 2: client” and “Part 3: docs” as they are."]);
  assert.equal((await readWorkPlan(f.context)).progressText.match(/## Accepted as is/gu).length, 1);
});

test("the person's own message naming parts accepts them, with no question before it", async (t) => {
  const f = await deepRun(t);
  f.ask("The server part is done.");
  await f.answer("Accept “Part 1: server” and “Part 3: docs” as they are, the build writes them.");
  assert.deepEqual(await f.accepted(), ["Ada", null, "Ada"]);
  assert.match((await readWorkPlan(f.context)).progressText, /“Part 3: docs”: accepted as is by Ada .*Reason: the build writes them\./u);
  assert.match(f.sent[0].message, /^\[Vibe64: the person's answer did this: Accepted “Part 1: server” and “Part 3: docs” as they are\.\]/u);
});

test("a yes that accepted no part says why, to the AI and the person: a wrong title, no active plan, or several questions without [N]", async (t) => {
  const f = await deepRun(t);
  const note = (why) => `[Vibe64: your answer accepted no part: ${why}.]`;
  f.ask("[1] Accept “Part 9: nothing” as it is? Generated.");
  await f.answer("Yes");
  const wrong = "no part of the plan is titled “Part 9: nothing”";
  assert.equal(f.sent.at(-1).message, `${note(wrong)}\n\nYes`);
  assert.equal(f.sent.at(-1).displayMessage, "Yes", "the chat keeps the person's words");
  assert.equal(f.notices.at(-1), `Your answer accepted no part: ${wrong}.`);
  f.ask("[1] Accept “Part 2: client” as it is? Generated.\n[2] Go on with the cross-subsystem pass?");
  await f.answer("Yes");
  const unnumbered = "the AI asked 2 questions and your answer numbers none of them: answer each as `[N] Yes`";
  assert.equal(f.sent.at(-1).message, `${note(unnumbered)}\n\nYes`);
  assert.deepEqual(await f.accepted(), [null, null, null]);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "archive", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "user");
  f.ask("[1] Accept “Part 2: client” as it is? Generated.");
  await f.answer("Yes");
  assert.equal(f.sent.at(-1).message, `${note("there is no active plan")}\n\nYes`);
});

// 23 Dec 2026 (the plan's review): a yes to an accept question listing parts without their quotes, and the person's own
// words meant to accept that named no part as Vibe64 reads them, accepted nothing and said nothing.
test("a yes to a list question naming no part by title, and own words naming none, say they accepted no part", async (t) => {
  const f = await deepRun(t);
  const note = (why) => `[Vibe64: your answer accepted no part: ${why}.]`;
  f.ask("[1] Accept these parts as they are? Part 1: server and Part 2: client. They are generated.");
  await f.answer("Yes");
  assert.equal(f.sent.at(-1).message, `${note("the question named no part by title")}\n\nYes`);
  f.ask("The server part is done.");
  await f.answer("Accept Part 2 as it is, the build writes it.");
  assert.equal(f.sent.at(-1).message, `${note("your words named no part: name each part by its title in quotes, as " +
    "`Accept “<the part's title>” as it is`")}\n\nAccept Part 2 as it is, the build writes it.`);
  assert.deepEqual(await f.accepted(), [null, null, null]);
  assert.equal(f.notices.length, 2, "the person is told too");
});

// 23 Dec 2026, the plan's second review: a single-part accept question without the title's quotes was no accept question
// to the person's acts, so its "Yes" accepted nothing and said nothing.
test("a yes to a single-part accept question without quotes says it accepted no part, and why", async (t) => {
  const f = await deepRun(t);
  f.ask("[1] Accept Part 2: client as it is? Generated.");
  assert.deepEqual(personActsAnswered("[1] Accept Part 2: client as it is? Generated.", "Yes").map((entry) => entry.act.act), ["accept-part"]);
  await f.answer("Yes");
  assert.equal(f.sent.at(-1).message, "[Vibe64: your answer accepted no part: the question named no part by title.]\n\nYes");
  assert.deepEqual(await f.accepted(), [null, null, null]);
  assert.deepEqual(f.notices, ["Your answer accepted no part: the question named no part by title."]);
});

// 23 Dec 2026, the plan's third review: any “Accept … as it is?” question was a deep run's accept question, so a yes to
// one about anything else (artwork, with no plan or a plan that is no deep run) told the AI and the person that it
// accepted no part.
test("a yes to an untitled “Accept … as it is?” question outside a deep run is only the person's yes", async (t) => {
  const asking = "[1] Accept the new empty-state artwork as it is? It follows the seed colour.";
  const plain = await deepRun(t, { plan: ["# Artwork", "", "- [ ] Draw the empty state", ""].join("\n") });
  plain.ask(asking);
  await plain.answer("Yes");
  assert.equal(plain.sent.at(-1).message, "Yes", "a plan that is no deep run");
  assert.deepEqual(plain.notices, []);
  const none = await deepRun(t);
  const plan = await readWorkPlan(none.context);
  await manageWorkPlan(none.context, { operation: "archive", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "user");
  none.ask(asking);
  await none.answer("Yes");
  assert.equal(none.sent.at(-1).message, "Yes", "no plan");
  assert.deepEqual(none.notices, []);
});

// 23 Dec 2026, production (two sessions): a deep run's turn ended asking `[1] Accept “Part …” as it is?`, the plan went on
// at once with Vibe64's own "Continue implementation.", and the person's answer arrived while the AI worked: as a steer,
// or the option picked in the composer, which steers too. Their answer read no question, since Vibe64's own message
// and the AI's later words came after it, so nothing was accepted and nothing said so; the AI's tick stayed refused.
const MIRROR = "Part 122: V1/, the legacy mirror: the old app’s pages";
const MIRROR_PLAN = [`# Review`, "", `Deep run: ${DEEP_REQUEST}`, "", "- [ ] Part 1: server", "  Files: `src/server.js`",
  `- [ ] ${MIRROR}`, "  Files: `src/client.js`", "- [ ] Part 3: docs", "  Files: `README.md`", ""].join("\n");
const MIRROR_ASKED = `Part 1 is read.\n\n[1] Accept “${MIRROR}” as it is? Its pages are a copy of the old app’s.\n` +
  "Possible answers:\n- Yes, accept V1/ as it is\n- No, read it in full";
/** The turn that asked, then Vibe64's own next turn of the plan, in which the AI works on (its words after the question). */
const askedThenWentOn = (asked) => [
  { user: { messageId: "m-0", text: DEEP_REQUEST }, assistant: { messageId: "a-0", text: asked },
    messages: [{ role: "user", messageId: "m-0", text: DEEP_REQUEST }, { role: "assistant", messageId: "a-0", text: asked }] },
  { user: { messageId: "f-1", text: "Continue implementation." }, metadata: { assistantRouting: { parentMessageId: "m-0" } },
    messages: [{ role: "user", messageId: "f-1", text: "Continue implementation." },
      { role: "commentary", messageId: "c-1", text: "Reading Part 123 next." }] }
];

test("the person's answer to the accept question counts while the AI works on: a steer, or the option picked in the composer", async (t) => {
  const f = await deepRun(t, { plan: MIRROR_PLAN });
  f.tail(askedThenWentOn(MIRROR_ASKED));
  // The composer's picked option, with the person's added context, sent as a steer of the running turn.
  await f.answer("[1] Yes, accept V1/ as it is\n\nIt is only kept for reference.", { submissionKind: "steer" });
  assert.deepEqual(await f.accepted(), [null, "Ada", null]);
  assert.match(f.sent.at(-1).message, /^\[Vibe64: the person's answer did this: Accepted “Part 122: V1\/, the legacy mirror: the old app’s pages” as it is\.\]/u);
  assert.equal(f.sent.at(-1).submissionKind, "steer", "it still steers the running turn");
  assert.deepEqual(f.chat, [], "an acceptance that went through shows only on the plan");
});

test("a later message of the person's own closes the accept question: an answer after it accepts nothing", async (t) => {
  const f = await deepRun(t, { plan: MIRROR_PLAN });
  const [asked, wentOn] = askedThenWentOn(MIRROR_ASKED);
  // The person's own steer of Vibe64's turn, after the question: their next "Yes" is no answer to it.
  f.tail([asked, { ...wentOn, messages: [...wentOn.messages, { role: "user", messageId: "s-1", text: "How far is it?" }] }]);
  await f.answer("[1] Yes", { submissionKind: "steer" });
  assert.deepEqual(await f.accepted(), [null, null, null]);
  assert.equal(f.sent.at(-1).message, "[1] Yes");
  // Nor is a message that is not the person's own (Colleague's), whatever it says.
  f.tail(askedThenWentOn(MIRROR_ASKED));
  await f.answer("[1] Yes, accept V1/ as it is", { submissionKind: "steer", turnMetadata: { source: "orchestrator" } });
  assert.deepEqual(await f.accepted(), [null, null, null]);
  // It is told so, and the chat says so, where the person reads it.
  const refused = "only the person's own message, typed in the chat, accepts a part as it is, and this one is not theirs";
  assert.equal(f.chat.at(-1), `This message accepted no part: ${refused}.`);
  assert.equal(f.sent.at(-1).message, `[Vibe64: your answer accepted no part: ${refused}.]\n\n[1] Yes, accept V1/ as it is`);
});

// The operator, 23 Dec 2026, when the tab's own messages became the person's: whatever context it is sent with, a yes
// that is another session's message, a lesson's, Colleague's, or a plan or review action's accepts no part.
test("a yes from another session, a lesson, Colleague, a plan action or a review action accepts nothing, sent with the person's context", async (t) => {
  for (const [label, input] of [
    ["another session's message", { turnMetadata: { projectMessage: { fromSession: "other" } } }],
    ["a lesson's", { turnMetadata: { source: "lesson" } }],
    ["Colleague's", { turnMetadata: { orchestrator: { client: "Claude Code", forPerson: "Ada" } } }],
    ["a plan action's", { planAction: "resume" }],
    ["a review action's", { reviewAction: "deslop" }]
  ]) {
    const f = await deepRun(t, { plan: MIRROR_PLAN });
    f.tail(askedThenWentOn(MIRROR_ASKED));
    await f.answer("[1] Yes, accept V1/ as it is", input);
    assert.deepEqual(await f.accepted(), [null, null, null], label);
  }
});

test("the person's own words accept the part while the AI works on, the part's title typed with straight quotes", async (t) => {
  const f = await deepRun(t, { plan: MIRROR_PLAN });
  f.tail(askedThenWentOn(MIRROR_ASKED));
  await f.answer("accept \"Part 122: V1/, the legacy mirror: the old app's pages\" as it is, it is the old app kept for reference",
    { submissionKind: "steer" });
  assert.deepEqual(await f.accepted(), [null, "Ada", null]);
  assert.match((await readWorkPlan(f.context)).progressText, /Reason: it is the old app kept for reference/u);
});

test("an acceptance that fails says so in the chat, where the person reads it, and tells the AI it accepted nothing", async (t) => {
  const f = await deepRun(t, { plan: MIRROR_PLAN });
  f.tail(askedThenWentOn(MIRROR_ASKED));
  // The acceptance itself fails: the session's source can't be read for the part's files.
  f.context.session = { ...f.context.session, metadata: {} };
  await f.answer("[1] Yes, accept V1/ as it is", { submissionKind: "steer" });
  assert.equal(f.chat.length, 1);
  assert.match(f.chat[0], /^Your answer accepted no part: “Part 122: V1\/, the legacy mirror: the old app’s pages” was not accepted: ./u);
  assert.match(f.sent.at(-1).message, /^\[Vibe64: your answer accepted no part: “Part 122: V1\/, the legacy mirror: the old app’s pages” was not accepted: ./u);
  assert.equal(f.notices.at(-1), f.chat[0], "the plan's notice says the same");
  // A yes that matched no part says so in the chat too.
  const g = await deepRun(t);
  g.ask("[1] Accept “Part 9: nothing” as it is? Generated.");
  await g.answer("Yes");
  assert.deepEqual(g.chat, ["Your answer accepted no part: no part of the plan is titled “Part 9: nothing”."]);
});

// 23 Dec 2026 (a review of 39777aed): the look-back for an accept question the AI's later words
// followed handed on its whole message, so `[1] Yes\n[2] Yes` answering an old `[1] Accept “Part …” as it is?` and
// `[2] Deploy to Production?` deployed as the person. Every act but accepting a part closes at the AI's next words.
test("a yes to an accept question looked back for accepts the part and does no other act its message asked", async () => {
  const asked = `[1] Accept “${MIRROR}” as it is? Its pages are a copy.\n` +
    "[2] Deploy to Production? Commit abc1234, the form, $12 a month.\n[3] Save this session's work? The form's 3 files.\n" +
    "[4] Publish to Staging? Commit abc1234.";
  const answer = "[1] Yes\n[2] Yes\n[3] Yes\n[4] Yes";
  const deploy = { "vibe64.production.deploy.answered": () => ({ ok: true, message: "Deploy to Production started." }),
    "vibe64.staging.publish.answered": () => ({ ok: true, message: "Publish to Staging started." }) };
  const later = owners({ actions: deploy, tail: askedThenWentOn(asked) });
  assert.deepEqual(await personActsFromAnswer(later, "s1", { message: answer }, {}, PERSON), ["Accepted “Part 2: client” as it is."]);
  assert.deepEqual(later.runs, [], "no Deploy, Save or Publish");
  // The same question still open (no later words of the AI's): each act it asked runs, as today.
  const open = owners({ actions: deploy, tail: askedThenWentOn(asked).slice(0, 1) });
  assert.deepEqual(await personActsFromAnswer(open, "s1", { message: answer }, {}, PERSON), ["Accepted “Part 2: client” as it is.",
    "Deploy to Production started.", "Saved 3 files to this project's main.", "Publish to Staging started."]);
  assert.deepEqual(open.runs.map(({ actionId }) => actionId), ["vibe64.production.deploy.answered", "vibe64.sessions.work.inspect",
    "vibe64.sessions.work.save", "vibe64.staging.publish.answered"]);
});
