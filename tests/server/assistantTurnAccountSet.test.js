import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createServiceTurnsAfterAccountSet } from "../../packages/vibe64-terminals/src/server/serviceTurnsAfterAccountSet.js";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";

// 28 Nov: a turn its AI account stopped while it ran (the person switched the workspace's Claude account, and the
// account connected partway through could not be used; or the account was signed out) waited for Continue even after
// the person set an account they could use. The owner's rule: such a turn is marked, on its interruption, as stopped
// by the account, and setting an account the person can use tells every turn so marked to continue, once, through the
// one resume every interrupted turn takes, whatever it was doing (a plan's step, a plain request, a temporary chat).
// A chat that was idle when the account changed, even with an active plan, is never continued by it.

const ACCOUNT_CHANGED = "The signed-in Claude account changed.";
const SIGNED_OUT = "Not logged in · Please run /login";
const RESUME = "Continue after the interruption.";
const end = (turnId, state = "completed", error = "") =>
  ({ payload: { agentRun: { active: false, state, error, providerTurnId: turnId } } });
const running = (turnId) => async () => ({ turn: { active: true, id: turnId } });
const idle = async () => ({ turn: { active: false } });
const noticeTexts = (f) => [...f.notices.values()].map((turn) => turn.system.text);

/** The account behind Senior's connection: another one, which `change` may make unusable (`{ available: false }`). */
const switchAccount = (f, change) => {
  const { engineId, modelProviderId } = f.assignments.senior;
  f.connections.set(`${engineId}:${modelProviderId}`, { connectionIdentity: "replacement-account", ...change });
};

/** Senior's account signed out in AI Accounts: Vibe64 reads it as not connected. */
const signOut = (f) => {
  const { engineId, modelProviderId } = f.assignments.senior;
  f.connections.set(`${engineId}:${modelProviderId}`, { available: false, connectionIdentity: "" });
};

/** Claude Code's own refusal of an account that isn't signed in, as reading its goal or resolving its AI throws it. */
const claudeSignInRefusal = () => Object.assign(new Error("Sign in to Claude Code with your Claude account before continuing."),
  { code: "vibe64_claude_account_required" });

/** A request sent and running as turn-1: `mode` is the chat's, `routerSays` Auto's classification. */
async function working(t, { mode = "senior", message = "Execute the plan", routerSays, allowAuto = true } = {}) {
  const f = await fixture(t, { mode }, { allowAuto });
  if (routerSays) f.router.respond = async () => ({ ok: true, text: JSON.stringify(routerSays) });
  await f.service.send("session-1", { messageId: "request-1", message, submissionKind: "send" }, f.context);
  assert.deepEqual([f.state().status, f.state().turnId], ["working", "turn-1"], f.state().error);
  f.agent.sessionState = running("turn-1");
  return f;
}

// Each turn the account stopped: how it runs, and how the account stops it.
const STOPPED_BY_THE_ACCOUNT = [
  ["a plan's step", { mode: "senior" }, "switch"],
  ["a plain request", { mode: "auto", message: "How does the form validate names?", routerSays: { mode: "senior", reason: "conversation" } }, "switch"],
  ["a temporary chat's request", { mode: "senior", message: "How does the form validate names?", allowAuto: false }, "switch"],
  ["a plain request the AI account was signed out of", { mode: "auto", message: "How does the form validate names?",
    routerSays: { mode: "senior", reason: "conversation" } }, "sign-out"]
];

/**
 * The account stops the running turn: switched to one that can't be used yet, or signed out in AI Accounts (Vibe64
 * reads it as not connected, and Claude Code refuses the turn's next request).
 */
async function stopByTheAccount(f, how) {
  f.agent.sessionState = idle;
  if (how === "switch") {
    switchAccount(f, { available: false });
    await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  } else {
    signOut(f);
    await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  }
}

for (const [name, start, how] of STOPPED_BY_THE_ACCOUNT) {
  test(`${name} its AI account stopped waits for an account, and setting one continues it once, with no Continue`, async (t) => {
    const f = await working(t, start);
    const isPlan = f.state().workflow === true && f.state().stage === "implementation";
    assert.equal(isPlan, name === "a plan's step", "a plan's step and a plain request take the same path");
    await stopByTheAccount(f, how);
    assert.equal(f.sends.length, 1, "nothing is sent while the account can't be used");
    assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
    assert.ok(f.state().followup?.messageId, "its resume is prepared");
    assert.match(f.state().error, /Vibe64 continues this turn once .*AI Accounts|in AI Accounts, and Vibe64 continues this turn/u);
    assert.ok(noticeTexts(f).some((text) => /\nNot resumed yet: .*Vibe64 continues it/u.test(text)), noticeTexts(f).join("\n---\n"));

    // An account the person can use is set: the turn continues by itself, through the resume any interrupted turn takes.
    switchAccount(f);
    const result = await f.service.continueAfterAccountSet("session-1", f.context);
    assert.deepEqual(result, { resumed: true });
    assert.equal(f.sends.length, 2, f.state().error);
    assert.equal(f.sends[1].input.displayMessage, RESUME);
    assert.match(f.sends[1].input.message, /\[Vibe64 note: your previous turn was interrupted\./u);
    assert.deepEqual([f.state().status, f.state().delivery, f.state().turnId], ["working", "accepted", "turn-2"]);
    assert.equal(f.state().error, undefined);
    assert.ok(noticeTexts(f).some((text) => /\nResumed after .*, with the AI account connected now\.$/u.test(text)),
      noticeTexts(f).join("\n---\n"));

    // The same account event again, here and on another server sharing the session's lock: nothing continues twice.
    f.agent.sessionState = running("turn-2");
    const again = await Promise.all([
      f.service.continueAfterAccountSet("session-1", f.context),
      f.restart().continueAfterAccountSet("session-1", f.context)
    ]);
    assert.deepEqual(again.map((outcome) => outcome.skipped), [true, true]);
    assert.equal(f.sends.length, 2);
  });
}

test("two account events at once continue a waiting turn once", async (t) => {
  const f = await working(t);
  await stopByTheAccount(f, "switch");
  switchAccount(f);
  const results = await Promise.all([
    f.service.continueAfterAccountSet("session-1", f.context),
    f.service.continueAfterAccountSet("session-1", f.context),
    f.restart().continueAfterAccountSet("session-1", f.context)
  ]);
  assert.equal(results.filter((outcome) => outcome.resumed).length, 1, JSON.stringify(results));
  assert.equal(f.sends.length, 2);
});

test("an account the person still can't use leaves the turn waiting, saying what to do, until one they can use is set", async (t) => {
  const f = await working(t);
  await stopByTheAccount(f, "switch");
  // Another account is set, but the turn's own still can't be used.
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { waiting: true });
  assert.equal(f.sends.length, 1);
  assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
  assert.equal(f.state().error,
    "The selected AI connection is unavailable. Vibe64 continues this turn once an AI account you can use is set in AI Accounts.");
  assert.ok(noticeTexts(f).some((text) => text.endsWith(
    "\nNot resumed yet: The selected AI connection is unavailable. Vibe64 continues it once an AI account you can use is set in AI Accounts.")),
  noticeTexts(f).join("\n---\n"));
  assert.ok(!noticeTexts(f).some((text) => /\nResumed after/u.test(text)), "no entry says it resumed while nothing was sent");
  switchAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { resumed: true });
  assert.equal(f.sends.length, 2, f.state().error);
  assert.equal(f.state().status, "working");
});

// 29 Nov: a Deep plan's Senior pass was running when the person changed the AI login in AI Accounts. The sign-out
// ended the turn, and its end was decided only after the new account was set: the account set found nothing waiting,
// the turn then waited for an account set that had already happened, and the red entry's "Vibe64 continues it" never
// came true. Whichever comes first, the account set or the turn's end, the turn continues once on the account now set.
const SET_WHILE_IT_RAN = STOPPED_BY_THE_ACCOUNT.filter(([, , how]) => how === "switch").map(([name, start]) => [name, start]);

for (const [name, start] of SET_WHILE_IT_RAN) {
  test(`${name} signed out and given an account again while it ran continues once when its end comes after, with no Continue`, async (t) => {
    const f = await working(t, start);
    signOut(f);
    // An account the person can use is set while the turn still runs: nothing waits yet, so nothing is sent.
    switchAccount(f);
    assert.equal((await f.service.continueAfterAccountSet("session-1", f.context)).skipped, true);
    assert.equal(f.sends.length, 1);
    // The turn's end, refused by the sign-out, is decided after that.
    f.agent.sessionState = idle;
    await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
    assert.equal(f.sends.length, 2, f.state().error);
    assert.equal(f.sends[1].input.displayMessage, RESUME);
    assert.match(f.sends[1].input.message, /\[Vibe64 note: your previous turn was interrupted\. The AI account needs signing in again/u);
    assert.deepEqual([f.state().status, f.state().delivery, f.state().turnId], ["working", "accepted", "turn-2"]);
    assert.ok(noticeTexts(f).some((text) =>
      /\nResumed after the AI account was signed out at .*, with the AI account connected now\.$/u.test(text)), noticeTexts(f).join("\n---\n"));
    assert.ok(!noticeTexts(f).some((text) => /Not resumed yet/u.test(text)), "it never says it waits for an account set that came already");
    // The same account event again finds it sent.
    f.agent.sessionState = running("turn-2");
    assert.equal((await f.service.continueAfterAccountSet("session-1", f.context)).skipped, true);
    assert.equal(f.sends.length, 2);
  });
}

test("a turn signed out while it ran whose end comes while it is still signed out waits, and the account set after continues it once", async (t) => {
  const f = await working(t);
  signOut(f);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.equal(f.sends.length, 1, "nothing is sent while the account is signed out");
  assert.equal(f.state().error, "Sign in to the AI account again in AI Accounts, and Vibe64 continues this turn.");
  switchAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { resumed: true });
  assert.equal(f.sends.length, 2, f.state().error);
});

test("a turn whose end comes while its goal can't be read (the account signed out) is still decided: it waits, and an account set continues it once", async (t) => {
  // Claude's goal can't be read while it is signed out: reading it, the turn's end used to fail and leave the request
  // at work, which no account set ever continued ("Automatic review needs attention").
  const f = await working(t);
  signOut(f);
  f.agent.readGoal = async () => { throw claudeSignInRefusal(); };
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
  assert.equal(f.sends.length, 1);
  assert.ok(noticeTexts(f).some((text) => /\nNot resumed yet: sign in to the AI account again in AI Accounts, and Vibe64 continues it\.$/u.test(text)),
    noticeTexts(f).join("\n---\n"));
  f.agent.readGoal = async () => ({ goal: null });
  switchAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { resumed: true });
  assert.equal(f.sends.length, 2, f.state().error);
});

test("Claude Code's own refusal of an account that isn't signed in leaves a turn waiting for an account, which continues it once", async (t) => {
  const f = await working(t);
  // AI Accounts' connection check and Claude Code's own sign-in disagree: resolving the AI refuses it as not signed in.
  const resolve = f.agent.resolveAssistantPurpose;
  f.agent.resolveAssistantPurpose = async () => { throw claudeSignInRefusal(); };
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().error,
    "Sign in to Claude Code with your Claude account before continuing. Vibe64 continues this turn once an AI account you can use is set in AI Accounts.");
  f.agent.resolveAssistantPurpose = resolve;
  switchAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { resumed: true });
  assert.equal(f.sends.length, 2, f.state().error);
});

test("a turn the AI says isn't signed in while AI Accounts shows its account connected continues once, then waits, saying so, and never loops", async (t) => {
  const f = await working(t);
  f.agent.sessionState = idle;
  // Nothing changed in AI Accounts: the AI's refusal may be its own process's, which a fresh turn does not share.
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  assert.ok(noticeTexts(f).some((text) => /\nResumed after the AI account was signed out at \d\d:\d\d UTC\.$/u.test(text)),
    noticeTexts(f).join("\n---\n"));
  // Refused again on the same account, with no account set since: it waits for one, and says why.
  await f.service.afterTurn("session-1", end("turn-2", "failed", SIGNED_OUT), f.context);
  assert.equal(f.sends.length, 2, "a second refusal in a row is not resumed by itself");
  assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
  assert.equal(f.state().error, "The AI still says it isn't signed in, although AI Accounts shows the account connected. " +
    "Sign in to it again in AI Accounts, and Vibe64 continues this turn, or choose Continue to try again now.");
  assert.ok(noticeTexts(f).some((text) => text.endsWith("\nNot resumed yet: the AI still says it isn't signed in, although AI " +
    "Accounts shows the account connected. Sign in to it again in AI Accounts, and Vibe64 continues it, or choose Continue to try again now.")),
  noticeTexts(f).join("\n---\n"));
  // Signing in again continues it, once.
  switchAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { resumed: true });
  assert.equal(f.sends.length, 3, f.state().error);
});

test("a continued turn refused sign-in again continues once more only when an account was set again while it ran", async (t) => {
  const f = await working(t);
  // turn-1: signed out and given an account again while it ran, then refused: continued as turn-2.
  signOut(f);
  switchAccount(f);
  await f.service.continueAfterAccountSet("session-1", f.context);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  // turn-2: the same again, so it is continued again, as turn-3.
  f.agent.sessionState = running("turn-2");
  signOut(f);
  switchAccount(f, { connectionIdentity: "third-account" });
  await f.service.continueAfterAccountSet("session-1", f.context);
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end("turn-2", "failed", SIGNED_OUT), f.context);
  assert.equal(f.sends.length, 3, f.state().error);
  // turn-3: refused with no account set while it ran: it waits for one instead of looping.
  await f.service.afterTurn("session-1", end("turn-3", "failed", SIGNED_OUT), f.context);
  assert.equal(f.sends.length, 3, "nothing changed since the last continuation, so it is not sent again by itself");
  assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
});

// Each account refusal of an automatic step: the account not connected (signed out in AI Accounts), and Claude Code's
// own refusal of an account that isn't signed in.
const REFUSED_STEP = [
  ["signed out in AI Accounts", (f) => signOut(f), /^.+\. Vibe64 starts this step once an AI account you can use is set in AI Accounts\.$/u],
  ["refused by Claude Code's own sign-in check", (f) => {
    const resolve = f.agent.resolveAssistantPurpose;
    f.agent.resolveAssistantPurpose = async () => { throw claudeSignInRefusal(); };
    return () => { f.agent.resolveAssistantPurpose = resolve; };
  }, /^Sign in to Claude Code with your Claude account before continuing\. Vibe64 starts this step once an AI account you can use is set in AI Accounts\.$/u]
];

for (const [name, refuse, waits] of REFUSED_STEP) {
  test(`a plan's automatic step its AI account refused (${name}) starts once, by itself, when an account is set`, async (t) => {
    // Auto: Junior implements, and Senior's review follows by itself.
    const f = await working(t, { mode: "auto" });
    // The chat as it records Junior's turn: the request's message and its answer.
    f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "request-1", text: "Execute the plan" },
      messages: [{ role: "assistant", text: "Every item is built; Senior reviews the plan next." }] }];
    // The implementation turn hands the plan to Senior's review, an automatic step Senior's account refuses.
    await reportOutcome(f, "handoff", { involved: true });
    const restore = refuse(f);
    f.agent.sessionState = idle;
    await f.service.afterTurn("session-1", end("turn-1"), f.context);
    assert.equal(f.sends.length, 1, "nothing is sent while the account can't be used");
    assert.deepEqual([f.state().status, f.state().delivery, f.state().stage], ["waiting", "pending", "review"]);
    assert.match(f.state().error, waits);

    // An account the person can use is set: the step starts by itself, as the person it ran for.
    if (typeof restore === "function") restore();
    switchAccount(f);
    const result = await f.service.continueAfterAccountSet("session-1", f.context);
    assert.deepEqual(result, { resumed: true }, f.state().error);
    assert.equal(f.sends.length, 2, f.state().error);
    assert.match(f.sends[1].input.message, /^\[Vibe64 role: Senior review\./u);
    assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId, "on Senior");
    assert.deepEqual([f.state().status, f.state().delivery, f.state().stage], ["working", "accepted", "review"]);
    assert.equal(f.state().error, undefined);

    // The same account event again, here and on another server: it starts once.
    f.agent.sessionState = running(f.state().turnId);
    const again = await Promise.all([
      f.service.continueAfterAccountSet("session-1", f.context),
      f.restart().continueAfterAccountSet("session-1", f.context)
    ]);
    assert.deepEqual(again.map((outcome) => outcome.skipped), [true, true]);
    assert.equal(f.sends.length, 2);
  });
}

test("a plan's automatic step whose message may have left is never started again by an account set", async (t) => {
  const f = await working(t, { mode: "auto" });
  await reportOutcome(f, "handoff", { involved: true });
  f.agent.sessionState = idle;
  f.failAdmission();
  await f.service.afterTurn("session-1", end("turn-1"), f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().stage], ["waiting", "uncertain", "review"]);
  assert.doesNotMatch(f.state().error, /AI Accounts/u, "its words promise nothing");
  switchAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { skipped: true });
  assert.equal(f.sends.length, 2, "the step it may have sent is checked, never sent again");
});

test("a turn the person stopped stays stopped when an account is set", async (t) => {
  const f = await working(t);
  await stopByTheAccount(f, "switch");
  // The person's Stop, as it leaves the waiting request.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stopped: true, error: "Paused at your request." });
  switchAccount(f);
  assert.equal((await f.service.continueAfterAccountSet("session-1", f.context)).skipped, true);
  assert.equal(f.sends.length, 1);
  assert.deepEqual([f.state().stopped, f.state().status, f.state().error], [true, "waiting", "Paused at your request."]);
});

test("a chat that was idle when the account changed is not continued, even with an active plan waiting for Continue", async (t) => {
  // Its turn ended with nothing to say (no account stopped it): the plan's step waits for Continue.
  const waiting = await working(t);
  waiting.agent.sessionState = idle;
  await waiting.service.afterTurn("session-1", end("turn-1", "interrupted"), waiting.context);
  assert.deepEqual([waiting.state().status, waiting.state().error], ["waiting", "The implementation turn interrupted. Resume when ready."]);
  assert.ok(waiting.state().followup?.messageId, "Continue has a step to send");
  switchAccount(waiting);
  assert.equal((await waiting.service.continueAfterAccountSet("session-1", waiting.context)).skipped, true);
  assert.equal(waiting.sends.length, 1);
  assert.equal(waiting.state().error, "The implementation turn interrupted. Resume when ready.");

  // Its request finished before the change.
  const finished = await working(t, { mode: "senior", message: "How does the form validate names?" });
  finished.agent.sessionState = idle;
  await finished.service.afterTurn("session-1", end("turn-1"), finished.context);
  assert.equal(finished.state().status, "complete");
  switchAccount(finished);
  assert.equal((await finished.service.continueAfterAccountSet("session-1", finished.context)).skipped, true);
  assert.equal(finished.sends.length, 1);
});

test("a turn the loop rule stopped, or one whose resume may have reached the AI, is not continued by an account set", async (t) => {
  // The engine stops the turn three times in a row, each just after its resume: the third is the loop rule's.
  const looping = await working(t);
  for (const turnId of ["turn-1", "turn-2", "turn-3"]) {
    looping.agent.sessionState = idle;
    await looping.service.afterTurn("session-1", end(turnId, "interrupted", ACCOUNT_CHANGED), looping.context);
  }
  assert.equal(looping.sends.length, 3);
  assert.match(looping.state().error, /^Stopped: the AI engine stopped three times in a row/u);
  assert.equal((await looping.service.continueAfterAccountSet("session-1", looping.context)).skipped, true);
  assert.equal(looping.sends.length, 3);

  // The resume's send was lost on the way: only Retry, which checks its receipt, may go on.
  const unsure = await working(t);
  unsure.agent.sessionState = idle;
  unsure.failAdmission();
  await unsure.service.afterTurn("session-1", end("turn-1", "interrupted", ACCOUNT_CHANGED), unsure.context);
  assert.equal(unsure.state().delivery, "uncertain");
  unsure.failAdmission(false);
  const sent = unsure.sends.length;
  assert.equal((await unsure.service.continueAfterAccountSet("session-1", unsure.context)).skipped, true);
  assert.equal(unsure.sends.length, sent);
});

test("an AI account set reaches every open session's chats whose turn waits for an account or is at work, as the person it ran for, and every goal that waits, and no other", async (t) => {
  const f = await working(t);
  await stopByTheAccount(f, "switch");
  const marked = { assistant_routing_request: JSON.stringify({ ...f.state(), submittedBy: { id: "7", username: "member" } }) };
  // A goal whose turn its account stopped, its intent marked; one its person paused or stopped; one never stopped by it.
  const goal = (id, { active = true, mark = true } = {}) => JSON.stringify({ version: 1, id, active, pending: null,
    interruptions: [{ key: `goal:${id}:sign-in`, at: "2026-11-28T12:05:00.000Z", cause: "sign-in", resumedAt: null,
      ...(mark ? { awaitsAccount: id } : {}) }] });
  // Waiting for Continue, as a chat idle when the account changed is: nothing marked.
  const unmarked = { assistant_routing_request: JSON.stringify({ ...f.state(), interruptions: [] }) };
  // A turn still at work: should an account have stopped it, its end comes after this set, which it must not miss.
  const atWork = (fields = {}) => ({ assistant_routing_request: JSON.stringify({ ...f.state(), status: "working", delivery: "accepted",
    turnId: "turn-9", interruptions: [], submittedBy: { id: "7", username: "member" }, ...fields }) });
  const sessions = {
    "session-1": { metadata: marked, chats: [
      { conversationId: "chat-marked", routingMetadata: marked },
      { conversationId: "chat-unmarked", routingMetadata: unmarked },
      { conversationId: "chat-ai-task", task: { id: "task-1" }, routingMetadata: marked },
      { conversationId: "chat-closing", state: "closing", routingMetadata: marked },
      { conversationId: "chat-at-work", routingMetadata: atWork() },
      { conversationId: "chat-stopped-at-work", routingMetadata: atWork({ stopped: true }) }
    ] },
    "session-2": { metadata: { ...unmarked, assistant_goal_intent: goal("goal-2") }, chats: [] },
    // Its Main chat fails to continue; the next session still goes on.
    "session-3": { metadata: { ...marked, assistant_goal_intent: goal("goal-3", { active: false }) }, chats: [] },
    "session-4": { metadata: { ...marked, assistant_goal_intent: goal("goal-4", { mark: false }) }, chats: [] },
    "session-5": { metadata: atWork(), chats: [] }
  };
  const calls = [];
  const continued = (chat) => async (sessionId, options) => {
    calls.push([sessionId, chat || options.conversationId, options.vibe64User]);
    if (sessionId === "session-3") throw new Error("The session closed.");
    return { resumed: true };
  };
  const continueTurnsAfterAccountSet = createServiceTurnsAfterAccountSet({
    state: { lifecycle: { closing: false }, trackShutdownWork: (work) => work,
      assistantRuntime: { authorizeProjectMessage: async (sender, projectSlug) => ({ ...sender, projectSlug }) } },
    logger: silentLogger,
    project: {
      listProjects: async () => ({ projects: [{ slug: "open", runtime: { open: true } }, { slug: "dormant", runtime: { open: false } }] }),
      runInProjectContext: async (_slug, operation) => operation()
    },
    sessionAccess: {
      listOpenProjectRuntimeSessions: async () => Object.keys(sessions).map((sessionId) => ({ sessionId })),
      projectRuntimeContext: () => ({ projectSlug: "open" })
    },
    assistantContext: { assistantSessionOptions: async (sessionId) => ({ session: { metadata: sessions[sessionId].metadata },
      runtime: { store: { listSessionConversations: async () => sessions[sessionId].chats } } }) },
    mainChatRouting: { continueAfterAccountSet: continued("main") },
    sessionConversations: { continueTemporaryTurnAfterAccountSet: continued("") },
    // A goal continues as the person who set it, whom its own continuation authorizes.
    goals: { readGoalIntent: (session) => JSON.parse(session.metadata.assistant_goal_intent || "null"),
      continueGoalAfterAccountSet: async (sessionId) => {
        calls.push([sessionId, "goal"]);
        return { sessionId, resumed: true };
      } }
  });
  await continueTurnsAfterAccountSet();
  const member = { id: "7", username: "member", projectSlug: "open" };
  assert.deepEqual(calls, [
    ["session-1", "main", member],
    ["session-1", "chat-marked", member],
    ["session-1", "chat-at-work", member],
    ["session-2", "goal"],
    ["session-3", "main", member],
    ["session-4", "main", member],
    ["session-5", "main", member]
  ]);
});
