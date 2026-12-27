import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createSessionsService as createService } from "./vibe64SessionsTestHelpers.js";

// Automatic save's Update stopped (a conflict, or another Update problem): it ran Fix it with AI on it itself, waits for
// that fix, and saves once it is Done. Before, it stopped at once with a note telling the person to choose Fix it with
// AI, then Save, which held a Master pass's queue on every conflict.

const OWNER = { role: "owner", username: "owner" };
const CONFLICT_NOTE_START = "Automatic save didn't run: this session needed an Update first, and it conflicts with the newer " +
  "saved work in jskit-ai: packages/a.js, packages/b.js.";
const routing = autoSave => JSON.stringify({ mode: "senior", autoSave, workInParallel: true, fullTestSuite: true });

/** A session behind main whose Update conflicts, with the Save and Update the automatic save runs, as calls. */
function conflictWorld() {
  const destination = { mode: "managed_git", repository: "test-project", branch: "main" };
  const session = { agentRuns: [], sessionId: "session-1", status: "active", metadata: { assistant_routing: routing(true) } };
  const tasks = new Map();
  const runtime = {
    async getSession() { return session; },
    getSessionChange(sessionId) { return this.getSession(sessionId); },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return [session]; },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) { return tasks.get(taskId) || null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const task = { ...(input.reset ? {} : tasks.get(taskId)), ...input.patch, id: taskId };
        tasks.set(taskId, task);
        return task;
      },
      async writeMetadataValue(_sessionId, name, value) { session.metadata[name] = value; }
    }
  };
  const world = {
    behind: true,
    saveRefusal: null,
    calls: [],
    session,
    planCompleted: null,
    conflict: () => Object.assign(new Error("2 files conflict in jskit-ai."), { code: "vibe64_connected_copy_update_failed", details: {
      connectedRepository: "jskit-ai", conflictPaths: ["packages/a.js", "packages/b.js"],
      conflictRecovery: { connectedRepository: "jskit-ai", conflictPaths: ["packages/a.js", "packages/b.js"], reviewId: "review-1" } } })
  };
  world.sessions = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    setupRunner: { async start() { return { state: { status: "ready" }, completion: Promise.resolve() }; } },
    terminals: {
      setPlanCompleted(handler) { world.planCompleted = handler; },
      async inspectSessionWork() { return { unsaved: true, destination, canonicalCommit: "main-2" }; },
      async saveSessionWork(_sessionId, input) {
        world.calls.push("save");
        await input.onRepositoryWriteAcquired();
        if (world.behind) {
          throw Object.assign(new Error("jskit-ai has newer saved work. Update this session before saving its work."),
            { code: "vibe64_session_save_update_required", details: { connectedRepository: "jskit-ai", updateRequired: true } });
        }
        if (world.saveRefusal) throw Object.assign(new Error(world.saveRefusal), { code: "vibe64_session_save_git_failed" });
        return { reconciled: true, saveCommit: "saved-1", status: "saved" };
      },
      async updateSessionWork(_sessionId, input) {
        world.calls.push("update");
        await input.onRepositoryWriteAcquired();
        throw world.conflict();
      }
    }
  });
  return world;
}

test("automatic save runs Fix it with AI on a conflicting Update itself, and saves once that fix is Done", async () => {
  const world = conflictWorld();
  const repairs = [];
  world.sessions.setUpdateRepair(async (sessionId, input) => {
    world.calls.push("fix");
    repairs.push({ sessionId, input });
    // The fix's own check ran Update, which succeeded: the session is on main now.
    world.behind = false;
    return { done: true, outcome: "Session updated. Your changes were preserved. Nothing was pushed." };
  });
  assert.equal(await world.planCompleted("session-1", { submittedBy: OWNER }),
    "Updated this session onto the newer saved work, after Fix it with AI repaired that Update, then saved automatically.");
  assert.deepEqual(world.calls, ["save", "update", "fix", "save"], "Save runs after the fix, as automatic save would have");
  assert.deepEqual(repairs, [{ sessionId: "session-1", input: { vibe64User: OWNER } }], "the fix runs as the automatic save's person");
});

test("a fix that ends Not done stops automatic save, saying the fix was tried and how it ended", async () => {
  const world = conflictWorld();
  world.sessions.setUpdateRepair(async () => {
    world.calls.push("fix");
    return { done: false, outcome: "Update still has conflicts in 1 file." };
  });
  const note = await world.planCompleted("session-1", { submittedBy: OWNER });
  assert.equal(note, `${CONFLICT_NOTE_START} Vibe64 ran Fix it with AI itself, and it ended Not done: Update still has ` +
    "conflicts in 1 file. Nothing was saved. Choose Fix it with AI on the Update notice to try again: it repairs that and " +
    "runs Update. Then choose Save.");
  assert.deepEqual(world.calls, ["save", "update", "fix"], "nothing is saved past a fix that ended Not done");
});

test("a fix that can't start stops automatic save with the refusal's words", async () => {
  const world = conflictWorld();
  world.sessions.setUpdateRepair(async () => {
    world.calls.push("fix");
    throw new AppError(409, "Save is being fixed. Finish that first.", { code: "vibe64_ai_task_open" });
  });
  const note = await world.planCompleted("session-1", { submittedBy: OWNER });
  assert.equal(note, `${CONFLICT_NOTE_START} Vibe64 couldn't start Fix it with AI: Save is being fixed. Finish that first. ` +
    "Nothing was saved. Choose Fix it with AI on the Update notice to try again: it repairs that and runs Update. Then choose Save.");
  assert.deepEqual(world.calls, ["save", "update", "fix"]);
});

test("after a Done fix, automatic save saves only while Automatically save changes is still on, and says a failed Save", async () => {
  const world = conflictWorld();
  world.sessions.setUpdateRepair(async () => {
    world.behind = false;
    // The person turned automatic save off while the fix ran.
    world.session.metadata.assistant_routing = routing(false);
    return { done: true, outcome: "Session updated." };
  });
  assert.match(await world.planCompleted("session-1", { submittedBy: OWNER }),
    /^Automatic save didn't run: Fix it with AI repaired the Update this session needed first, but Automatically save changes is off now/u);
  assert.deepEqual(world.calls, ["save", "update"], "no Save once automatic save is off");

  const failing = conflictWorld();
  failing.saveRefusal = "The pre-commit hook failed.";
  failing.sessions.setUpdateRepair(async () => {
    failing.behind = false;
    return { done: true, outcome: "Session updated." };
  });
  assert.equal(await failing.planCompleted("session-1", { submittedBy: OWNER }), "Automatic save didn't run: The pre-commit hook failed.");
  assert.deepEqual(failing.calls, ["save", "update", "save"]);
});

test("with no AI tasks in the server, automatic save stops at the conflicting Update with today's note", async () => {
  const world = conflictWorld();
  const today = `${CONFLICT_NOTE_START} Nothing was saved. Choose Fix it with AI on the Update notice: it repairs that and runs ` +
    "Update. Then choose Save.";
  assert.equal(await world.planCompleted("session-1", { submittedBy: OWNER }), today);
  // A fix that was set, then cleared at the AI tasks' shutdown, is gone again.
  world.sessions.setUpdateRepair(async () => ({ done: true, outcome: "" }));
  world.sessions.setUpdateRepair(null);
  world.calls.length = 0;
  assert.equal(await world.planCompleted("session-1", { submittedBy: OWNER }), today);
  assert.deepEqual(world.calls, ["save", "update"]);
});
