import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { automaticSaveWait } from "../../packages/vibe64-terminals/src/server/automaticSaveWait.js";
import { writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";

// A plan's work is never saved that no check looked at (the owner, 8 Dec 2026). 9 Dec 2026: a plan stopped because its
// quick check couldn't run, and the next request's automatic save saved its unchecked files anyway. Every save the
// person didn't choose reads automaticSaveWait: while the session's Main chat plan is Checking, Waiting for you or
// Paused (15 Dec 2026: where it used to be Stopped) it waits, and says why in words the person can act on, never Retry;
// otherwise it runs.

const AT = "2026-12-09T07:00:00.000Z";

/** A session whose temporary chats and AI tasks are `conversations`, as its store lists them. */
async function session(t, conversations = [], metadata = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-automatic-save-wait-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionRoot = path.join(root, "session-1");
  const store = {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }),
    listSessionConversations: async () => conversations,
    readMetadataValue: async (_sessionId, name) => metadata[name] || ""
  };
  return { runtime: { store }, session: { sessionId: "session-1" } };
}
/** The context of one of the session's temporary chats, whose plan it keeps beside its own records. */
const chat = (context, conversationId) => ({ ...context, routingConversationId: conversationId });

test("automatic saves run while no plan runs or the plan is being built", async (t) => {
  const context = await session(t);
  assert.equal(await automaticSaveWait(context), null, "no plan running");
  await writePlanState(context, { on: true, phase: "building", at: AT });
  assert.equal(await automaticSaveWait(context), null, "Building");
});

test("automatic saves wait while the plan is Checking, Waiting or Paused, saying what carries the plan on", async (t) => {
  const waiting = (kind, fields = {}) => ({ on: true, phase: "checking", at: AT, waiting: planWaiting({ kind, ...fields }) });
  const carries = "Your next message carries it on; its work is saved once its final check passes.";
  const paused = "Automatic save waits: the plan is paused before its final check passed. Resume carries it on.";
  for (const [name, planState, state, notice] of [
    ["Checking", { on: true, phase: "checking", at: AT }, "checking",
      "Automatic save waits: the plan's final check is running. Its work is saved once the check passes."],
    ["its check couldn't run", waiting("check-not-run", { message: "The plan's final check couldn't run (jskit check): refused." }),
      "waiting", `Automatic save waits: the plan is waiting for you: the final check couldn't run. ${carries}`],
    ["its check failed", waiting("check-failed"), "waiting",
      `Automatic save waits: the plan is waiting for you: the final check failed. ${carries}`],
    ["the person's Stop", { ...waiting("ended", { why: "you stopped the AI's turn" }), phase: "building" }, "waiting",
      `Automatic save waits: the plan is waiting for you: you stopped the AI's turn. ${carries}`],
    // The AI's wait for something outside the chat names what it waits for, as the bar's "Waiting for: <what>" does.
    ["the AI waits outside the chat", waiting("outside", { why: "the deploy to finish" }), "waiting",
      `Automatic save waits: the plan is waiting for the deploy to finish. ${carries}`],
    ["Paused", { on: false, phase: "checking", at: AT }, "paused", paused],
    // Paused hides why it waited: Resume carries it on, and the reason shows again then.
    ["Paused while it waited", { ...waiting("question"), on: false }, "paused", paused]
  ]) {
    const context = await session(t);
    await writePlanState(context, planState);
    const wait = await automaticSaveWait(context);
    assert.deepEqual(wait, { state, plan: "the plan", notice }, name);
    assert.doesNotMatch(wait.notice, /Retry/u, name);
  }
});

test("a temporary chat's save reads the session's Main chat plan: automatic save saves the whole session", async (t) => {
  const context = await session(t);
  await writePlanState(context, { on: true, phase: "checking", at: AT });
  const temporary = { ...context, routingConversationId: "temporary-1" };
  assert.equal((await automaticSaveWait(temporary))?.state, "checking");
});

// The owner, 9 Dec 2026: "fix EVERYTHING". A temporary chat keeps its own plan, and its work is in the same source that
// automatic save saves, so an open temporary chat's plan Checking, Waiting or Paused holds automatic saves too, naming
// the chat.
test("an open temporary chat's plan Checking, Waiting or Paused holds automatic saves too, naming the chat; once it is Done they run", async (t) => {
  const waiting = { on: true, phase: "building", at: AT, waiting: planWaiting({ kind: "ended" }) };
  const context = await session(t, [
    { conversationId: "closing-1", number: 1, state: "closing" },
    { conversationId: "task-1", status: "ready", task: { active: false, kind: "save", title: "Fix Save" } },
    { conversationId: "chat-2", number: 2, status: "ready", title: "Try the menu" },
    { conversationId: "chat-3", number: 3, status: "ready" }
  ]);
  // A closing chat's plan no longer counts, and an AI task is not a temporary chat.
  await writePlanState(chat(context, "closing-1"), waiting);
  await writePlanState(chat(context, "task-1"), waiting);
  assert.equal(await automaticSaveWait(context), null);
  await writePlanState(chat(context, "chat-2"), waiting);
  assert.deepEqual(await automaticSaveWait(context), {
    state: "waiting",
    plan: 'the plan in the chat "Try the menu"',
    notice: 'Automatic save waits: the plan in the chat "Try the menu" is waiting for you. ' +
      "Automatic save runs again once that plan is Done."
  });
  await writePlanState(chat(context, "chat-2"), { ...waiting, on: false });
  assert.deepEqual(await automaticSaveWait(context), {
    state: "paused",
    plan: 'the plan in the chat "Try the menu"',
    notice: 'Automatic save waits: the plan in the chat "Try the menu" is paused. ' +
      "Automatic save runs again once that plan is Done."
  });
  // Done (archived) drops the plan's state: the next chat's plan is the one that holds, an untitled chat by its number.
  await writePlanState(chat(context, "chat-2"), null);
  await writePlanState(chat(context, "chat-3"), { on: true, phase: "checking", at: AT });
  assert.deepEqual(await automaticSaveWait(context), {
    state: "checking",
    plan: 'the plan in the chat "Temporary 3"',
    notice: 'Automatic save waits: the plan in the chat "Temporary 3" is running its final check. ' +
      "Automatic save runs again once that plan is Done."
  });
  await writePlanState(chat(context, "chat-3"), null);
  assert.equal(await automaticSaveWait(context), null, "every plan Done: automatic saves run");
  // Main chat's plan is named first.
  await writePlanState(chat(context, "chat-2"), waiting);
  await writePlanState(context, { on: true, phase: "checking", at: AT });
  assert.equal((await automaticSaveWait(context)).plan, "the plan");
});

// A Master pass's passes keep commit ids a save would rewrite (the owner, 22 Dec 2026): while the session's Master pass
// request runs, automatic saves wait, and Vibe64 saves its work once, when it ends (assistantRoutingPlanFinish.js), only
// when the chat that runs it has Automatically save changes on (sessionMasterPassRunning's `autoSave`, the switch its end
// reads). With it off nothing saves it then, so the notice says to choose Save once it ends, as Save's own refusal does
// (the catch-up review, 23 Dec 2026: the notice promised a save that never came).
const MASTER_PASS_NOTICE = {
  state: "master-pass",
  plan: "the Master pass",
  notice: "Automatic save waits: the Master pass is running. Vibe64 saves its work once, when it ends."
};
const MASTER_PASS_UNSAVED_NOTICE = {
  state: "master-pass",
  plan: "the Master pass",
  notice: "Automatic save waits: the Master pass is running. Its chat's Automatically save changes is off, so nothing " +
    "saves its work when it ends: choose Save once it ends."
};
test("automatic saves wait while the session's Master pass request runs, and run once it has ended", async (t) => {
  const routing = (autoSave) => ({ assistant_routing: JSON.stringify({ mode: "senior", autoSave }) });
  const request = (status, autoSave = true) => ({
    assistant_routing_request: JSON.stringify({ messageId: "m1", status, task: "master-pass" }),
    ...routing(autoSave)
  });
  for (const status of ["routing", "working", "finish"]) {
    assert.deepEqual(await automaticSaveWait(await session(t, [], request(status))), MASTER_PASS_NOTICE, status);
  }
  assert.equal(await automaticSaveWait(await session(t, [], request("complete"))), null, "ended");
  const review = { assistant_routing_request: JSON.stringify({ messageId: "m1", status: "working", task: "review" }) };
  assert.equal(await automaticSaveWait(await session(t, [], review)), null, "another request");
  // A temporary chat keeps its request in its own record: its Master pass holds the session's automatic saves too.
  const inChat = (status, autoSave = true) => [{ conversationId: "chat-1", state: "open", routingMetadata: request(status, autoSave) }];
  assert.deepEqual(await automaticSaveWait(await session(t, inChat("working"))), MASTER_PASS_NOTICE, "a temporary chat's");
  assert.equal(await automaticSaveWait(await session(t, inChat("complete"))), null, "a temporary chat's, ended");
  // The switch read is the running chat's, never the asking chat's: Main chat's off, or the temporary chat's off while
  // Main chat's is on, promises no save.
  assert.deepEqual(await automaticSaveWait(await session(t, [], request("working", false))), MASTER_PASS_UNSAVED_NOTICE,
    "Main chat's, its switch off");
  assert.deepEqual(await automaticSaveWait(await session(t, inChat("working", false), routing(true))), MASTER_PASS_UNSAVED_NOTICE,
    "a temporary chat's, its switch off");
  assert.deepEqual(await automaticSaveWait(await session(t, inChat("working", true), routing(false))), MASTER_PASS_NOTICE,
    "a temporary chat's, its switch on while Main chat's is off");
});

// An ended Master pass's own save (`masterPass`, its request) looks past only its own pass plan: the plan of the chat that
// ran it whose record names that request (startPassPlan records `masterPass`). A plan of the person's still holds it, also
// once its `at` moved while the Master pass ran (a Pause, then Resume), and so does a pass plan of another request's
// (the catch-up review, 23 Dec 2026: the Program described a time test the code had rejected).
test("an ended Master pass's save skips only its own pass plan, by the record naming its request, never a plan by its time", async (t) => {
  const masterPass = { masterPass: { messageId: "m1" } };
  const waiting = (fields = {}) => ({ on: true, phase: "building", at: AT, waiting: planWaiting({ kind: "ended" }), ...fields });
  const own = await session(t);
  await writePlanState(own, waiting({ masterPass: "m1" }));
  assert.equal(await automaticSaveWait(own, masterPass), null, "its own pass plan, left waiting by a Stop mid pass");
  assert.equal((await automaticSaveWait(own))?.state, "waiting", "any other save still waits for it");
  // The person's plan, paused and resumed while the Master pass ran: its `at` is after the request, and it still holds.
  const person = await session(t);
  await writePlanState(person, waiting({ at: "2026-12-23T12:00:00.000Z" }));
  assert.equal((await automaticSaveWait(person, masterPass))?.state, "waiting", "the person's plan holds the end save");
  const other = await session(t);
  await writePlanState(other, waiting({ masterPass: "m0" }));
  assert.equal((await automaticSaveWait(other, masterPass))?.state, "waiting", "another request's pass plan holds it");
  // In a temporary chat, only the chat that ran it: the same record in another chat holds the save.
  const chats = await session(t, [{ conversationId: "chat-1", number: 1, status: "ready" }, { conversationId: "chat-2", number: 2, status: "ready" }]);
  await writePlanState(chat(chats, "chat-1"), waiting({ masterPass: "m1" }));
  assert.equal(await automaticSaveWait(chat(chats, "chat-1"), masterPass), null, "its own chat's pass plan");
  assert.equal((await automaticSaveWait(chat(chats, "chat-2"), masterPass))?.plan, 'the plan in the chat "Temporary 1"',
    "a save asked from another chat looks past nothing");
});
