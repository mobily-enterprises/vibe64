// The acts only the person does (the owner, 22 Dec 2026): Save, publish to Staging, publish the packages, deploy to
// Production and accept a deep run's part as it is, each done by the person's own typed yes to the AI's question, as
// them; never by Colleague (in-app or MCP), another session, an automation or the AI itself.
import assert from "node:assert/strict";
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
import { manageWorkPlan, planDirectory, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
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

// A session with a plan, with or without an open pass ledger (24 Dec 2026: the deep-run gate and its parts are gone, so a
// pass's files are its ledger's and nothing accepts a part as it is), and the Main chat's last reply `asking`: the
// person's own answers go through personActsFromAnswer and the real answer (serviceAgentConversations.js
// acceptPartsFromAnswer). The accept act itself goes with the plan's item 12.
const REQUEST = "Review the whole app.";
const PLAN = ["# Review", "", "- [ ] 1. Read the server", "  Tests: refactor", ""].join("\n");
// What the person's yes is answered while a pass is open.
const NO_PARTS = "a pass no longer accepts a part as it is: its files are on its ledger, and a file you want left out is " +
  "left out there at your word (vibe64-helper pass leave-out --person --reason <why> <file>), which the AI does for you";

async function passRun(t, { ledger = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-person-acts-pass-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sessionId = "pass-session";
  let asking = "";
  // The conversation's turns, oldest first, when a test gives them (tail); else one turn whose reply is `asking`.
  let turns = null;
  // What the chat shows of Vibe64's own notices (writeConversationSystemMessage).
  const chat = [];
  const context = {
    session: { sessionId, metadata: {} },
    runtime: { store: {
      paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") }),
      readConversationTail: async (_id, { userLimit = 2 } = {}) => {
        if (!turns) return [{ user: { messageId: "m-0", text: REQUEST }, assistant: { messageId: "a-0", text: asking },
          messages: [{ role: "user", messageId: "m-0", text: REQUEST }, { role: "assistant", messageId: "a-0", text: asking }] }];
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
  await manageWorkPlan(context, { operation: "new", text: PLAN }, "senior");
  if (ledger) {
    await createPassLedger(planDirectory(context), { pass: "review", request: REQUEST, run: "first", base: "a".repeat(40),
      start: "2026-12-24T09:00:00.000Z" }, [{ path: "src/server.js" }]);
  }
  const notices = [];
  const conversations = createServiceAgentConversations({
    assistantContext: { assistantSessionOptions: async () => context },
    publishAgentSessionChanged: async (_id, event) => notices.push(event.payload.planNotice)
  });
  const owners = { assistantContext: { assistantSessionOptions: async () => context }, executeAction: async () => ({ ok: true }),
    acceptParts: conversations.acceptPartsFromAnswer };
  const sent = [];
  const send = answeringPersonActs({ sendAgentMessage: async (_id, input) => sent.push(input) },
    (id, input, options, personContext) => personActsFromAnswer(owners, id, input, options, personContext), silentLogger);
  return {
    context, notices, sent, chat,
    ask: (text) => { asking = text; },
    tail: (given) => { turns = given; },
    answer: (message, input = {}) => send(sessionId, { messageId: `m-${sent.length + 1}`, message, ...input },
      { personContext: PERSON, vibe64User: { preferredName: "Ada" } })
  };
}

test("while a pass is open, a yes to an accept question or own words accepting a part accept nothing, and say how a file is left out", async (t) => {
  const f = await passRun(t);
  const note = `[Vibe64: your answer accepted no part: ${NO_PARTS}.]`;
  f.ask("[1] Accept “Part 2: client” as it is? Generated.");
  await f.answer("Yes");
  assert.equal(f.sent.at(-1).message, `${note}\n\nYes`);
  assert.equal(f.sent.at(-1).displayMessage, "Yes", "the chat keeps the person's words");
  assert.deepEqual(f.chat, [`Your answer accepted no part: ${NO_PARTS}.`], "the person reads it in the chat");
  assert.equal(f.notices.at(-1), f.chat[0], "the plan's notice says the same");
  f.ask("The server part is done.");
  await f.answer("Accept “Part 1: server” as it is, the build writes it.");
  assert.equal(f.sent.at(-1).message, `${note}\n\nAccept “Part 1: server” as it is, the build writes it.`);
  assert.equal((await readWorkPlan(f.context)).text.includes("Accepted"), false, "the plan is as it was");
});

// 23 Dec 2026, the plan's third review: any “Accept … as it is?” question was a deep run's accept question, so a yes to
// one about anything else (artwork) told the AI and the person that it accepted no part. Outside a pass it still says
// nothing.
test("a yes to an “Accept … as it is?” question outside a pass is only the person's yes", async (t) => {
  const plain = await passRun(t, { ledger: false });
  plain.ask("[1] Accept the new empty-state artwork as it is? It follows the seed colour.");
  await plain.answer("Yes");
  assert.equal(plain.sent.at(-1).message, "Yes", "no pass is open");
  assert.deepEqual([plain.notices, plain.chat], [[], []]);
});

// 23 Dec 2026, production (two sessions): a deep run's turn ended asking `[1] Accept “Part …” as it is?`, the plan went on
// at once with Vibe64's own "Continue implementation.", and the person's answer arrived while the AI worked: as a steer,
// or the option picked in the composer, which steers too. Their answer still reads the question it answers.
const MIRROR = "Part 122: V1/, the legacy mirror: the old app’s pages";
const MIRROR_ASKED = `Part 1 is read.\n\n[1] Accept “${MIRROR}” as it is? Its pages are a copy of the old app’s.\n` +
  "Possible answers:\n- Yes, accept V1/ as it is\n- No, read it in full";
/** The turn that asked, then Vibe64's own next turn of the plan, in which the AI works on (its words after the question). */
const askedThenWentOn = (asked) => [
  { user: { messageId: "m-0", text: REQUEST }, assistant: { messageId: "a-0", text: asked },
    messages: [{ role: "user", messageId: "m-0", text: REQUEST }, { role: "assistant", messageId: "a-0", text: asked }] },
  { user: { messageId: "f-1", text: "Continue implementation." }, metadata: { assistantRouting: { parentMessageId: "m-0" } },
    messages: [{ role: "user", messageId: "f-1", text: "Continue implementation." },
      { role: "commentary", messageId: "c-1", text: "Reading Part 123 next." }] }
];

test("the person's answer to the accept question is read while the AI works on: a steer, or the option picked in the composer", async (t) => {
  const f = await passRun(t);
  f.tail(askedThenWentOn(MIRROR_ASKED));
  await f.answer("[1] Yes, accept V1/ as it is\n\nIt is only kept for reference.", { submissionKind: "steer" });
  assert.match(f.sent.at(-1).message, /^\[Vibe64: your answer accepted no part: a pass no longer accepts a part as it is: /u);
  assert.equal(f.sent.at(-1).submissionKind, "steer", "it still steers the running turn");
});

test("a later message of the person's own closes the accept question, and a message not theirs is told it is not", async (t) => {
  const f = await passRun(t);
  const [asked, wentOn] = askedThenWentOn(MIRROR_ASKED);
  // The person's own steer of Vibe64's turn, after the question: their next "Yes" is no answer to it.
  f.tail([asked, { ...wentOn, messages: [...wentOn.messages, { role: "user", messageId: "s-1", text: "How far is it?" }] }]);
  await f.answer("[1] Yes", { submissionKind: "steer" });
  assert.equal(f.sent.at(-1).message, "[1] Yes");
  // Nor is a message that is not the person's own (Colleague's), whatever it says: it is told so, and the chat says so.
  f.tail(askedThenWentOn(MIRROR_ASKED));
  await f.answer("[1] Yes, accept V1/ as it is", { submissionKind: "steer", turnMetadata: { source: "orchestrator" } });
  const refused = "only the person's own message, typed in the chat, accepts a part as it is, and this one is not theirs";
  assert.equal(f.chat.at(-1), `This message accepted no part: ${refused}.`);
  assert.equal(f.sent.at(-1).message, `[Vibe64: your answer accepted no part: ${refused}.]\n\n[1] Yes, accept V1/ as it is`);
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
