import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";

import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { acquireSessionLock, sessionLockIsAbandoned, sessionLockPath } from "@local/vibe64-runtime/server/sessionLocks";
import { projectRuntimeRoot, withTemporaryRoot } from "./vibe64TestHelpers.js";

function createStore(targetRoot) {
  return createVibe64SessionStore({
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot)
  });
}

async function treeEntries(root, prefix = "") {
  const entries = await readdir(root, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    const relative = path.join(prefix, entry.name);
    found.push(relative);
    if (entry.isDirectory()) found.push(...await treeEntries(path.join(root, entry.name), relative));
  }
  return found.sort();
}

test("a path, name or id that could leave the session's folder is refused by every write that takes one, and writes nothing", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "paths" });
    const { sessionsRoot, sessionRoot } = store.paths("paths");
    const beforeSession = await treeEntries(sessionRoot);
    const beforeSessions = await treeEntries(sessionsRoot);

    for (const artifactPath of ["../x", "../../x", "a/../b", "a//b", "/abs", "a\\b", "", ".hidden", "a/.hidden"]) {
      await assert.rejects(
        store.writeArtifact("paths", artifactPath, "text"),
        (error) => error.code === "vibe64_invalid_artifact_path",
        `artifact ${JSON.stringify(artifactPath)}`
      );
    }
    for (const name of ["../x", "a/b", "a\\b", "", ".hidden"]) {
      await assert.rejects(
        store.writeMetadataValue("paths", name, "value"),
        (error) => error.code === "vibe64_invalid_metadata_name",
        `metadata ${JSON.stringify(name)}`
      );
      await assert.rejects(
        store.writeAgentRunEvent("paths", name, { event: { kind: "started" } }),
        (error) => error.code === "vibe64_invalid_agent_run_id",
        `agent run ${JSON.stringify(name)}`
      );
      await assert.rejects(
        store.writeBackgroundTaskEvent("paths", name, { event: { kind: "started" } }),
        (error) => error.code === "vibe64_invalid_background_task_id",
        `background task ${JSON.stringify(name)}`
      );
    }

    assert.deepEqual(await treeEntries(sessionRoot), beforeSession);
    assert.deepEqual(await treeEntries(sessionsRoot), beforeSessions);
    await store.writeArtifact("paths", "notes/ok.txt", "text");
    assert.equal(await store.readArtifact("paths", "notes/ok.txt"), "text");
  });
});

test("a session lock name that is not a plain name is refused before any lock folder is made", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "locks" });
    const sessionPaths = store.paths("locks");
    for (const lockName of ["../escape", "a/b", "", ".hidden", "x".repeat(200)]) {
      assert.throws(
        () => sessionLockPath(sessionPaths, lockName),
        (error) => error.code === "vibe64_session_lock_name_invalid"
      );
      await assert.rejects(
        acquireSessionLock(sessionPaths, lockName, {}),
        (error) => error.code === "vibe64_session_lock_name_invalid"
      );
    }
    assert.equal(
      sessionLockPath(sessionPaths, "agent-write-mode"),
      path.join(sessionPaths.sessionsRoot, ".locks", "locks", "agent-write-mode.lock")
    );
  });
});

test("a session write that cannot get the session's mutation lock in time is refused and never runs unlocked", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "timeout" });
    const release = await acquireSessionLock(store.paths("timeout"), "mutation", {});
    assert.equal(typeof release, "function");
    t.after(() => release());
    assert.equal(await sessionLockIsAbandoned(sessionLockPath(store.paths("timeout"), "mutation")), false);

    // The store waits a minute for the lock; a clock that runs half a minute on every reading makes the wait over
    // after a few polls, with no real wait.
    const realNow = Date.now;
    let skew = 0;
    const skewed = mock.method(Date, "now", () => realNow() + (skew += 30_000));
    t.after(() => skewed.mock.restore());
    await assert.rejects(
      store.writeMetadataValue("timeout", "note", "never written"),
      (error) => error.code === "vibe64_session_mutation_lock_timeout" && /timeout/u.test(error.message) &&
        // Busy, not a bad request, and the person is told that trying again works.
        error.statusCode === 409 && error.message.endsWith(". Another change is still running; try again in a moment.")
    );
    skewed.mock.restore();
    assert.equal((await store.readMetadata("timeout")).note, undefined);

    await release();
    await store.writeMetadataValue("timeout", "note", "written");
    assert.equal((await store.readMetadata("timeout")).note, "written");
  });
});
