import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { automaticSaveWait } from "../../packages/vibe64-terminals/src/server/automaticSaveWait.js";
import { writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planStopRecord } from "../../packages/vibe64-terminals/src/shared/planState.js";

// A plan's work is never saved that no check looked at (the owner, 8 Dec 2026). 9 Dec 2026: a plan stopped because its
// quick check couldn't run, and the next request's automatic save saved its unchecked files anyway. Every save the
// person didn't choose reads automaticSaveWait: while the session's Main chat plan is Checking or Stopped it waits, and
// says why in words the person can act on; otherwise it runs.

const AT = "2026-12-09T07:00:00.000Z";

async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-automatic-save-wait-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionRoot = path.join(root, "session-1");
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  return { runtime: { store }, session: { sessionId: "session-1" } };
}

test("automatic saves run while no plan runs or the plan is being built", async (t) => {
  const context = await session(t);
  assert.equal(await automaticSaveWait(context), null, "no plan running");
  await writePlanState(context, { state: "building", at: AT });
  assert.equal(await automaticSaveWait(context), null, "Building");
});

test("automatic saves wait while the plan is Checking or Stopped, saying what carries the plan on", async (t) => {
  const stopped = (reason, message) => ({ state: "stopped", at: AT, stopped: planStopRecord({ reason, message, stoppedIn: "checking" }) });
  const retry = "Automatic save waits: the plan's final check hasn't passed. Retry the plan to check and save its work.";
  for (const [name, planState, notice] of [
    ["Checking", { state: "checking", at: AT }, "Automatic save waits: the plan's final check is running. Its work is saved once the check passes."],
    ["its check couldn't run", stopped("check-not-run", "The plan's final check couldn't run (jskit check): refused."), retry],
    ["its check failed", stopped("check-failed", "The plan's final check failed in one part."), retry],
    ["the person's Stop", stopped("stop", "Stopped at your request."), retry],
    // The card offers Resume after a message paused the plan, and no button at a question: the answer carries it on.
    ["a message paused it", stopped("message", "The code changed while the plan's final check ran."),
      "Automatic save waits: the plan's final check hasn't passed. Resume the plan to check and save its work."],
    ["the AI asked something", stopped("question", "The AI asked you something."),
      "Automatic save waits: the plan's final check hasn't passed. Answer the AI's question to carry the plan on."]
  ]) {
    const context = await session(t);
    await writePlanState(context, planState);
    assert.deepEqual(await automaticSaveWait(context), { state: planState.state, notice }, name);
  }
});

test("a temporary chat's save reads the session's Main chat plan: automatic save saves the whole session", async (t) => {
  const context = await session(t);
  await writePlanState(context, { state: "checking", at: AT });
  const temporary = { ...context, routingConversationId: "temporary-1" };
  assert.equal((await automaticSaveWait(temporary))?.state, "checking");
});
