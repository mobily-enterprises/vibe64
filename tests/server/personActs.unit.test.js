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
import {
  answeringPersonActs, PERSON_ACTS, personActQuestion, personActsAnswered, personActsFromAnswer
} from "../../packages/vibe64-terminals/src/server/personActs.js";

const PERSON = Object.freeze({ channel: "api", surface: "app", requestMeta: { request: {} }, projectSlug: "shop" });
const ASKING = "Everything is checked.\n\n[1] Save this session's work? The form's 3 files.\n[2] Deploy to Production? Commit abc1234, $12 a month.";

/** The acts' owners, faked: each action run is recorded with its input and the context it ran as. */
function owners({ asking = ASKING, actions = {} } = {}) {
  const runs = [];
  const reads = [];
  const context = { runtime: { store: { readConversationTail: async () => {
    reads.push("tail");
    return [{ assistant: { messageId: "a-1", text: asking }, messages: [{ role: "user", messageId: "m-0", text: "Finish it." },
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
