import assert from "node:assert/strict";
import test from "node:test";

import { createProjectSessionWork } from "../../packages/vibe64-project/src/server/projectSessionWork.js";

// Source work for a session runs holding the session's agent write lock: a lock another operation holds refuses the
// work (a 409 naming what holds it), never lets it read as done.
function sessionWork({ lock = async (_sessionId, _lockName, operation) => ({ acquired: true, value: await operation() }) } = {}) {
  const locked = [];
  const store = {
    learningScope: null,
    async runSessionExclusive(sessionId, lockName, operation, options) {
      locked.push({ sessionId, lockName, options });
      return lock(sessionId, lockName, operation, options);
    }
  };
  const selection = {
    requireSelectedTargetRoot: () => "/projects/notes",
    selectedProjectRuntimeRoot: () => "/state/projects/notes",
    selectedSessionSourceRoot: () => "/sessions/notes",
    sessionStore: () => store
  };
  const environment = { promptEnvironment: async () => ({}), sessionPromptEnvironment: async () => ({}) };
  return { locked, store, work: createProjectSessionWork({ environment, selection }) };
}

test("session source work holds the session's agent write lock and answers what the work answered", async () => {
  const { locked, work } = sessionWork();
  const ran = [];
  assert.equal(await work.runSessionSourceWorkExclusive({ sessionId: " s1 " }, async () => {
    ran.push("work");
    return "saved";
  }, "template-apply", { waitMs: 250 }), "saved");
  assert.deepEqual(ran, ["work"]);
  assert.deepEqual(locked, [{ sessionId: "s1", lockName: "agent-write-mode", options: { operation: "template-apply", waitMs: 250 } }]);

  assert.equal(await work.runSessionSourceWorkExclusive({ sessionId: "s2" }, async () => "default"), "default");
  assert.deepEqual(locked.at(-1).options, { operation: "project-source-write", waitMs: 0 });
});

test("session source work refuses with a 409 naming what holds the lock, and never runs", async () => {
  for (const [holder, message] of [
    ["save-session-work", "This session is being saved. Try again when Save finishes."],
    ["something-else", "Another assistant operation is starting. Try again in a moment."]
  ]) {
    const { work } = sessionWork({ lock: async () => ({ acquired: false, blockingOperation: holder }) });
    let ran = false;
    await assert.rejects(
      work.runSessionSourceWorkExclusive({ sessionId: "s1" }, async () => { ran = true; return "done"; }),
      (error) => error.code === "vibe64_agent_write_mode_busy" && error.status === 409 && error.retryable === true && error.message === message,
      holder
    );
    assert.equal(ran, false, "the work did not run beside the holder");
  }
});

test("source work with no session takes no lock, and work that is not a function is refused", async () => {
  const { locked, work } = sessionWork();
  for (const input of [{}, { sessionId: "" }, { sessionId: "   " }]) {
    assert.equal(await work.runSessionSourceWorkExclusive(input, async () => "no lock"), "no lock");
  }
  assert.deepEqual(locked, []);
  await assert.rejects(work.runSessionSourceWorkExclusive({ sessionId: "s1" }, "not a function"), {
    name: "TypeError", message: "Session source work requires an operation."
  });
  assert.deepEqual(locked, []);
});

test("a runtime is made from the project's roots and store, and the retired inspectSource option is refused", async () => {
  const { store, work } = sessionWork();
  const runtime = await work.createRuntime();
  assert.equal(runtime.store, store);
  assert.equal(runtime.stateRoot, "/state/projects/notes");
  assert.equal(runtime.projectContextRoot, "/projects/notes");
  assert.equal(runtime.inspectSourceByDefault, true);
  assert.equal((await work.createRuntimeWithoutSource()).inspectSourceByDefault, false);
  await assert.rejects(
    work.createRuntime({ inspectSource: false }),
    (error) => error instanceof TypeError && /createRuntime takes no inspectSource option/u.test(error.message)
  );
});
