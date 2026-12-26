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

// A pass run's steps keep commit ids a save would rewrite (the owner, 22 Dec 2026, for a Master pass; 26 Dec 2026, H4:
// passes came out of plans, and the hold read only a Master pass request, which no request is any more): while
// Genesis's status shows a run open in the session, automatic saves wait, first of all, and the notice says whether the
// pass's finish saves its work, Main chat's Automatically save changes switch (the catch-up review, 23 Dec 2026: the
// notice promised a save that never came). The routing's own pass runs say whether a run is open.
const passRuns = (open, stateDir) => ({
  stateDir: () => stateDir,
  status: async () => ({ run: open ? { pass: "security-pass", title: "Security pass", runId: "r1" } : null, queue: null })
});
test("automatic saves wait while a pass run is open, first of all, and run once it has finished", async (t) => {
  const routing = (autoSave) => ({ assistant_routing: JSON.stringify({ mode: "senior", autoSave }) });
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-automatic-save-pass-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  const withSource = async (metadata) => {
    const context = await session(t, [], metadata);
    // The session as its record reads, whose metadata names its source.
    return { ...context, session: { sessionId: "session-1", metadata: { source_path: sourceRoot,
      source_path_authority: "managed_session_source", source_kind: "session_clone", ...metadata } } };
  };
  const on = await withSource(routing(true));
  // The plan's Checking holds saves too: the open run comes first.
  await writePlanState(on, { on: true, phase: "checking", at: AT });
  assert.deepEqual(await automaticSaveWait(on, { passRun: passRuns(true, root) }), {
    state: "pass-run",
    plan: "Security pass's open run",
    notice: "Automatic save waits: Security pass's run is open. Vibe64 saves its work once, when it finishes."
  });
  assert.deepEqual(await automaticSaveWait(await withSource(routing(false)), { passRun: passRuns(true, root) }), {
    state: "pass-run",
    plan: "Security pass's open run",
    notice: "Automatic save waits: Security pass's run is open. Automatically save changes is off, so nothing saves its " +
      "work when it finishes: choose Save once it finishes."
  });
  assert.equal(await automaticSaveWait(await withSource(routing(true)), { passRun: passRuns(false, root) }), null, "finished");
  // A Master pass request from before passes came out of plans holds nothing: only Genesis's status does.
  const request = JSON.stringify({ messageId: "m1", status: "working", task: "master-pass" });
  const old = await withSource({ ...routing(true), assistant_routing_request: request });
  assert.equal(await automaticSaveWait(old, { passRun: passRuns(false, root) }), null, "an old Master pass request");
});
