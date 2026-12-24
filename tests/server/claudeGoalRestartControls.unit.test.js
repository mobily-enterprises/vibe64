import assert from "node:assert/strict";
import { test } from "node:test";
import { goalHarness } from "./claudeGoalTestHelpers.js";

// Each test starts the real terminals service and synthetic Claude processes. Measured on a 2-CPU test machine on 24 Dec 2026:
// 0.9 to 4.7 s each, and up to 9.1 s when other checks shared the machine, so a test that hangs fails at 20 s, not 60 or 90.
const GOAL_TEST_MS = 20_000;

// Across a server restart, a Main chat Claude goal whose continuation fails
// is tried again, one whose AI account changed continues on the account
// connected now, one no attempt could continue stops once, paused, saying why,
// a paused one resumes at once when the person asks, and one the person
// stopped is paused, left alone until their Continue.

const goalNotices = async h => (await h.store.readConversationLog("test"))
  .filter(turn => turn.system?.messageId?.startsWith("vibe64-turn-interrupted:goal:"));

test("a goal whose continuation fails right after a restart is tried again and continues once", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    await h.startRunningGoal("All checks pass");
    const commandsBefore = await h.goalCommands();
    await h.restart();
    await h.failNextStart();
    const recovery = await h.service.recoverActiveGoals({ retryDelaysMs: [200] });
    assert.equal(recovery.ok, false, JSON.stringify(recovery));
    assert.match((await h.intent()).error, /Vibe64 tries again shortly\.$/u);
    await h.waitFor(async () => await h.goalCommands() === commandsBefore + 1, "the next attempt continues the goal");
    await h.waitFor(() => h.turnActive(), "Claude works on the goal again");
    const read = await h.service.readCanonicalAgentGoal("test", h.options);
    assert.equal(read.goal.status, "active");
    assert.equal(read.error, undefined, "the earlier failure no longer shows");
    // jskit-test: fixed-wait - the window, past the 200 ms retry delay, in which no later recovery pass may send the goal's continuation again: recoverActiveGoals (serviceGoalRecovery.js) decides in retryAfter, once the retry pass has resolved, to arm no further retry, and says so nowhere (its timer and pass are internal to state.lifecycle), so only a log or promise for the end of its retry chain would let a test wait for that decision
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await h.goalCommands(), commandsBefore + 1, "nothing is sent twice");
  });
});

test("a goal whose AI account changed while it ran continues after a restart on the account connected now, and says so", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    await h.startRunningGoal("All checks pass");
    const commandsBefore = await h.goalCommands();
    const before = (await h.intent()).connectionIdentity;
    assert.ok(before, "the goal records the AI connection it runs on");
    // The owner signs Claude in with another account in AI Accounts while the goal runs.
    await h.setAccount({ loggedIn: true, authMethod: "claude.ai", email: "second@example.test" });
    await h.restart();
    const recovery = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    assert.equal(recovery.ok, true, JSON.stringify({ recovery, warnings: h.warnings }));
    assert.equal(recovery.results.at(-1).resumed, true, JSON.stringify(recovery));
    assert.equal(await h.goalCommands(), commandsBefore + 1, "the goal continues with exactly one native command");
    const [line] = await goalNotices(h);
    assert.match(line.system.text, /^Vibe64 was restarted at \d\d:\d\d UTC; the goal carried on with the AI account connected now\.$/u);
    const after = await h.intent();
    assert.equal(after.active, true);
    assert.ok(after.connectionIdentity && after.connectionIdentity !== before, "it now runs on the account connected now");
    assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).error, undefined);
    // The next restart finds it on that account and carries it on as usual.
    await h.restart();
    const next = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    assert.equal(next.results.at(-1).resumed, true, JSON.stringify({ next, warnings: h.warnings }));
    assert.match((await goalNotices(h)).at(-1).system.text, /^Vibe64 was restarted at \d\d:\d\d UTC; the goal carried on\.$/u);
  });
});

test("a goal no attempt after a restart could continue stops once, saying why in red, and no later restart tries it again", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    await h.startRunningGoal("All checks pass");
    const commandsBefore = await h.goalCommands();
    // The project no longer authorizes the person who set it while Vibe64 restarts. (A goal a restart finds signed out
    // waits for an account instead: claudeGoalAccountSet.unit.test.js.)
    h.removeSender();
    await h.restart();
    // The last attempt (here the only one) fails.
    const recovery = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    assert.equal(recovery.ok, false, JSON.stringify(recovery));
    assert.equal(recovery.results.at(-1).stopped, true, JSON.stringify({ recovery, warnings: h.warnings }));
    const intent = await h.intent();
    assert.equal(intent.active, false, "no later restart continues it by itself");
    assert.match(intent.error, /^Goal continuation after restart failed: .+ Choose Continue to try again\.$/u);
    assert.doesNotMatch(intent.error, /tries again/u);
    const entries = await goalNotices(h);
    assert.equal(entries.length, 1, JSON.stringify(entries));
    assert.match(entries[0].system.text,
      /^Vibe64 restarted at \d\d:\d\d UTC \(it was stopped and started again\)\.\nNot resumed: .+\. Choose Continue to try again\.$/u);
    assert.equal(entries[0].metadata.vibe64TurnInterruption.outcome, "not-resumed");
    assert.equal(h.warnings.filter(record => record?.event === "vibe64.agent_goal.recovery_stopped").length, 1, JSON.stringify(h.warnings));
    // Later restarts leave it alone: the person's Continue carries it on once they can use the project again.
    for (let restart = 0; restart < 2; restart += 1) {
      await h.restart();
      const later = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
      assert.equal(later.ok, true, JSON.stringify({ later, warnings: h.warnings }));
      assert.equal(later.results.at(-1).skipped, true, JSON.stringify(later));
    }
    assert.equal(await h.goalCommands(), commandsBefore, "nothing was sent");
    assert.equal((await goalNotices(h)).length, 1, "it is told once");
    assert.match((await h.service.readCanonicalAgentGoal("test", h.options)).error, /Choose Continue to try again\.$/u,
      "the goal control shows why");
  });
});

test("Resume of a paused Claude goal after a restart answers within seconds", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    const running = await h.startRunningGoal("All checks pass");
    const paused = await h.service.updateCanonicalAgentGoal("test", { ...h.options, action: "pause",
      expectedSegmentId: running.target.segmentId, expectedGoalId: running.goal.id });
    assert.equal(paused.status, "paused", JSON.stringify(paused));
    await h.restart();
    const recovery = await h.service.recoverActiveGoals();
    assert.equal(recovery.results.at(-1).skipped, true, "a paused goal stays paused");
    const read = await h.service.readCanonicalAgentGoal("test", h.options);
    assert.equal(read.goal.status, "paused");
    const commandsBefore = await h.goalCommands();
    const resumed = await h.service.updateCanonicalAgentGoal("test", { ...h.options, action: "resume",
      expectedSegmentId: read.target.segmentId, expectedGoalId: read.goal.id, messageId: "resume-after-restart" });
    assert.equal(resumed.status, "accepted", JSON.stringify(resumed));
    // "Within seconds" is this test's own limit (GOAL_TEST_MS): a Resume that waited on a retry delay would not finish.
    assert.equal(await h.goalCommands(), commandsBefore + 1);
    assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).goal.status, "active");
  });
});

// The owner, 1 Dec 2026: "if I STOP a pass, it should only be started if I PRESS a button." A goal the person stopped
// is theirs to start again: Stop pauses it, as Pause goal does, so neither their next message (an ordinary one is
// answered as its own turn), nor Claude's own goal checker, nor a restart continues it; only Continue does.
test("Stop pauses a Claude goal: the person's next message is answered as its own turn, a restart leaves it alone, and only Continue resumes it", { timeout: GOAL_TEST_MS }, async t => {
  const h = await goalHarness(t);
  await h.inProject(async () => {
    await h.startRunningGoal("All checks pass");
    await h.service.interruptAgentTurn("test", {}, h.options);
    await h.waitFor(async () => !await h.turnActive(), "Stop ends the goal's turn");
    assert.equal((await h.intent()).active, false, "Stop ends the goal's continuation");
    assert.equal((await h.intent()).heldByPerson, true, "the goal is the person's, for their Continue alone");
    const commandsBefore = await h.goalCommands();
    // The person's next message, an ordinary one, is answered as its own turn and leaves the goal stopped.
    const sent = await h.waitFor(async () => {
      const result = await h.service.sendAgentMessage("test", { message: "Update to the latest jskit", messageId: "after-stop" }, h.options);
      return result?.code === "vibe64_agent_write_mode_busy" ? null : result;
    }, "the message is admitted once Stop's own work ends");
    assert.equal(sent.delivered, true, JSON.stringify(sent));
    await h.waitFor(async () => !await h.turnActive(), "the message's turn ends");
    assert.equal((await h.intent()).active, false, "the message does not continue the goal");
    const stopped = await h.service.readCanonicalAgentGoal("test", h.options);
    assert.equal(stopped.goal.status, "paused", "Stop paused the goal, so Claude's goal checker does not continue it either");
    // Claude reads that only the person's Continue resumes it, and not how to resume it itself.
    const asked = (await h.trace()).filter(row => row.frame?.type === "user").map(row => String(row.frame.message.content))
      .find(text => text.includes("Update to the latest jskit"));
    assert.match(asked, /goal is paused, not cleared[\s\S]*only their Continue above the message box resumes it/u, asked);
    assert.doesNotMatch(asked, /main-goal\.resume/u);
    assert.equal(await h.goalCommands(), commandsBefore, "nothing continues the goal");
    await h.restart();
    const recovery = await h.service.recoverActiveGoals({ retryDelaysMs: [] });
    assert.equal(recovery.results.at(-1).skipped, true, JSON.stringify(recovery));
    assert.equal(await h.goalCommands(), commandsBefore, "a restart after Stop sends nothing");
    // Only the person's Continue resumes it.
    const read = await h.service.readCanonicalAgentGoal("test", h.options);
    const resumed = await h.service.updateCanonicalAgentGoal("test", { ...h.options, action: "resume",
      expectedSegmentId: read.target.segmentId, expectedGoalId: read.goal.id, messageId: "continue-after-stop" });
    assert.equal(resumed.status, "accepted", JSON.stringify(resumed));
    assert.equal(await h.goalCommands(), commandsBefore + 1, "Continue resumes it with exactly one native command");
    assert.equal((await h.service.readCanonicalAgentGoal("test", h.options)).goal.status, "active");
    assert.equal((await h.intent()).heldByPerson, undefined, "Continue's goal is no longer held");
  });
});
