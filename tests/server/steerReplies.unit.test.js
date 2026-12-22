import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { fixture as routingFixture } from "../fixtures/assistantRouting.js";
import {
  STEER_REPLY_MAX_CHARACTERS,
  steerReplyLine,
  withSteerReplyRequest
} from "../../packages/vibe64-terminals/src/server/steerReplies.js";
import {
  REPLY_USAGE,
  createAgentReplyCommand,
  replyCommandInput
} from "../../packages/vibe64-terminals/src/server/agentReplyCommand.js";

// A message the person steers into a running turn asks the AI to answer it with `vibe64-helper reply`, which Vibe64
// records in the steered message's own turn, so the chat shows the answer instead of folding it into progress.

/** A Senior chat whose request's turn, turn-1, is running. */
async function working(t) {
  const f = await routingFixture(t, { mode: "senior" });
  await f.service.send("session-1", { messageId: "request-1", message: "Build the form", submissionKind: "send" }, f.context);
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  return f;
}

test("a person's steer reaches the AI with one added line naming it and the reply command; the chat keeps only their words", async (t) => {
  const f = await working(t);
  assert.equal(f.sends[0].input.message.includes("vibe64-helper reply"), false, "a new request asks for no reply");
  f.deliverNextAs({ deliveryMode: "steer", turnId: "turn-1" });
  await f.service.send("session-1", { messageId: "steer-1", message: "Use blue buttons", submissionKind: "steer" }, f.context);
  const sent = f.sends.at(-1).input;
  assert.equal(sent.message, `Use blue buttons\n\n${steerReplyLine("steer-1")}`);
  assert.equal(sent.displayMessage, "Use blue buttons", "the person's bubble shows only what they typed");
  assert.equal(sent.turnMetadata.replyRequested, true);
  assert.match(steerReplyLine("steer-1"), /`vibe64-helper reply --to steer-1 "<your answer>"`/);
  // The reply is the answer: said again at the turn's end, it showed twice (22 Dec 2026, mercbot-online).
  assert.match(steerReplyLine("steer-1"), /Then carry on, without saying it again at the end\.\]$/);
  // The steering list keeps the typed words too.
  assert.deepEqual(f.state().steering.map(({ text }) => text), ["Use blue buttons"]);
});

test("a steer from Vibe64 (a note, another session's message, a slash command) and a new request ask for no reply", async (t) => {
  const f = await working(t);
  f.deliverNextAs({ deliveryMode: "steer", turnId: "turn-1" });
  await f.service.send("session-1", { messageId: "note-1", message: "Update rebased this session.", submissionKind: "steer",
    turnMetadata: { vibe64Note: true } }, { ...f.context, purpose: "junior" });
  assert.equal(f.sends.at(-1).input.message, "Update rebased this session.");
  assert.equal(f.sends.at(-1).input.turnMetadata?.replyRequested, undefined);
  const fromSession = { messageId: "project-1", message: "From project other\n\nCheck the API.", displayMessage: "Check the API.",
    submissionKind: "steer", turnMetadata: { projectMessage: { sourceProject: "other", direction: "received" } } };
  const typed = { messageId: "typed-1", message: "Shorter, please.", submissionKind: "steer" };
  for (const input of [fromSession, { messageId: "goal-1", message: "/goal Tests pass", submissionKind: "steer" },
    { ...typed, submissionKind: "send" }, { ...typed, messageId: "" }, { ...typed, message: "  " }]) {
    assert.equal(withSteerReplyRequest(input), input, input.messageId);
  }
  // An orchestrator's steer is the person's request through MCP: it asks for a reply too.
  const orchestrated = withSteerReplyRequest({ ...typed, turnMetadata: { source: "orchestrator" } });
  assert.equal(orchestrated.message, `Shorter, please.\n\n${steerReplyLine("typed-1")}`);
  assert.deepEqual(orchestrated.turnMetadata, { source: "orchestrator", replyRequested: true });
});

/** A real session store with one chat: a request, then two messages steered into its turn. */
async function chat(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "v64-steer-replies-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state/projects/shop") });
  await store.createSession({ sessionId: "s1", runtimeKind: "genesis" });
  const say = (scope, role, messageId, text, turnMetadata) => store[`writeConversation${role}Message`](scope,
    { messageId, text, ...(turnMetadata ? { turnMetadata } : {}) });
  await say("s1", "User", "request-1", "Build the checkout form");
  await say("s1", "Commentary", "c-1", "Reading the form component.");
  await say("s1", "User", "steer-a", "Use blue buttons", { replyRequested: true });
  await say("s1", "Commentary", "c-2", "Changing the colours.");
  await say("s1", "User", "steer-b", "Is the total right?", { replyRequested: true });
  const published = [];
  const reply = createAgentReplyCommand({
    runInSessionProject: (_id, operation) => operation({ store, binding: {} }),
    requestTurn: async () => ({ turnId: "native-turn-1" }),
    publishSessionChanged: async (sessionId, event) => { published.push({ sessionId, ...structuredClone(event) }); },
    now: () => new Date("2026-12-06T10:00:00.000Z")
  });
  const turnOf = async (scope, messageId) => (await store.readConversationLog(scope)).find((turn) => turn.user?.messageId === messageId);
  return { store, say, reply, published, turnOf };
}

test("the reply command's input: text, an optional --to, refused when empty, unknown or too long, each naming the usage", () => {
  assert.deepEqual(replyCommandInput(["Yes,", "blue."]), { to: "", text: "Yes, blue." });
  assert.deepEqual(replyCommandInput(["--to", "steer-a", "Yes."]), { to: "steer-a", text: "Yes." });
  assert.deepEqual(replyCommandInput(["--to=steer-a", "--", "-1 is wrong."]), { to: "steer-a", text: "-1 is wrong." });
  const refused = (args, code) => assert.throws(() => replyCommandInput(args), (error) => error.code === code, JSON.stringify(args));
  refused([], "vibe64_steer_reply_text_required");
  refused(["   "], "vibe64_steer_reply_text_required");
  refused(["--to", "steer-a"], "vibe64_steer_reply_text_required");
  refused(["--to"], "vibe64_steer_reply_option_value_missing");
  refused(["--to="], "vibe64_steer_reply_option_value_missing");
  refused(["--loud", "Yes."], "vibe64_steer_reply_option_unknown");
  refused(["x".repeat(STEER_REPLY_MAX_CHARACTERS + 1)], "vibe64_steer_reply_text_too_long");
  assert.match(REPLY_USAGE, /^Usage: vibe64-helper reply \[--to <messageId>\] <text>/);
});

test("a reply is recorded against the right steered message: the newest waiting by default, or the one --to names", async (t) => {
  const f = await chat(t);
  const newest = await f.reply("s1", { args: ["The", "total", "includes", "tax."] });
  assert.deepEqual(newest, { ok: true, messageId: "steer-b", conversationId: "", text: "Reply recorded for the message steer-b." });
  const named = await f.reply("s1", { args: ["--to", "steer-a", "Done: the buttons are blue."] });
  assert.equal(named.messageId, "steer-a");
  // Kept in each steered message's own turn, which the chat's history read returns after a reload.
  assert.deepEqual((await f.turnOf("s1", "steer-b")).metadata.steerReply,
    { text: "The total includes tax.", at: "2026-12-06T10:00:00.000Z", turnId: "native-turn-1" });
  assert.equal((await f.turnOf("s1", "steer-a")).metadata.steerReply.text, "Done: the buttons are blue.");
  assert.equal((await f.turnOf("s1", "request-1")).metadata?.steerReply, undefined);
  // Open chats see it live: the steered turn, as an upsert of the conversation log.
  assert.deepEqual(f.published.map(({ sessionId, reason, payload }) => [sessionId, reason, payload.conversationLogPatch.type,
    payload.conversationLogPatch.turn.user.messageId, payload.conversationLogPatch.turn.metadata.steerReply.text]), [
    ["s1", "steer-reply-recorded", "upsert-turn", "steer-b", "The total includes tax."],
    ["s1", "steer-reply-recorded", "upsert-turn", "steer-a", "Done: the buttons are blue."]
  ]);
});

test("a steered message in a temporary chat takes its reply there, and the chat is named in the live update", async (t) => {
  const f = await chat(t);
  await f.store.writeSessionConversation("s1", "temporary-1", { title: "Side question" });
  const scope = { sessionId: "s1", conversationId: "temporary-1" };
  await f.say(scope, "User", "side-request", "Look at the logs");
  await f.say(scope, "User", "side-steer", "Only the last hour", { replyRequested: true });
  const result = await f.reply("s1", { args: ["--to", "side-steer", "Only the last hour, yes."] });
  assert.deepEqual([result.messageId, result.conversationId], ["side-steer", "temporary-1"]);
  assert.equal((await f.turnOf(scope, "side-steer")).metadata.steerReply.text, "Only the last hour, yes.");
  assert.equal(f.published[0].payload.conversationId, "temporary-1");
});

test("a reply is refused when no steered message waits for it, naming why", async (t) => {
  const f = await chat(t);
  const refused = async (args, code) => assert.rejects(f.reply("s1", { args }), (error) => error.code === code, JSON.stringify(args));
  await refused(["--to", "unknown-message", "Yes."], "vibe64_steer_reply_message_unknown");
  await refused(["--to", "request-1", "Yes."], "vibe64_steer_reply_not_steered");
  await refused(["--to", "c-1", "Yes."], "vibe64_steer_reply_not_steered");
  await f.reply("s1", { args: ["--to", "steer-a", "Blue it is."] });
  await refused(["--to", "steer-a", "Again."], "vibe64_steer_reply_already_answered");
  await f.reply("s1", { args: ["Yes, with tax."] });
  // Both are answered: nothing waits.
  await refused(["Anything else?"], "vibe64_steer_reply_nothing_waiting");
  // A steered message of an earlier request never takes a reply by default once a new request started.
  await f.say("s1", "User", "steer-c", "Also the footer", { replyRequested: true });
  await f.say("s1", "Assistant", "answer-1", "The form is done.");
  await f.say("s1", "User", "request-2", "Now the invoice page");
  await refused(["The footer too."], "vibe64_steer_reply_nothing_waiting");
  assert.equal(f.published.length, 2, "a refusal publishes nothing");
  assert.equal((await f.turnOf("s1", "request-1")).metadata?.steerReply, undefined);
});
