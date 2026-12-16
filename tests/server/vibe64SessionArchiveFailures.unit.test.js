import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  installVibe64ManagedExecutionProvider,
  vibe64CapacityRejectedResult
} from "@local/vibe64-execution/server";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

function createStore(root) {
  return createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state") });
}

// An archived session whose publish failed stays archived but unpublished, so
// each archived listing tries to publish it again.
async function archivedUnpublished(store, sessionId, { unreadable = false } = {}) {
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  await store.writeArtifact(sessionId, "notes.txt", "Keep this");
  if (unreadable) {
    const blocked = path.join(store.paths(sessionId).sessionRoot, "unreadable");
    await mkdir(blocked, { recursive: true });
    await writeFile(path.join(blocked, "file.txt"), "tar cannot read this");
    await chmod(path.join(blocked, "file.txt"), 0o000);
  }
  await store.writeStatus(sessionId, "archived");
}

test("one archived session that cannot be published hides neither the others nor itself from recovery", {
  skip: process.getuid?.() === 0 ? "root reads every file" : false
}, async () => {
  await withTemporaryRoot(async (root) => {
    const store = createStore(root);
    await store.createSession({ sessionId: "c-published", runtimeKind: "genesis" });
    await store.writeStatus("c-published", "archived");
    await store.publishSessionArchive("c-published");
    await archivedUnpublished(store, "a-broken", { unreadable: true });
    await archivedUnpublished(store, "b-healthy");

    const listed = await store.listSessionSummaries({ statusGroup: "archived" });
    assert.deepEqual(listed.map(({ sessionId }) => sessionId), ["b-healthy", "c-published"]);
    assert.equal((await store.readSession("b-healthy")).archived, true);

    const recovery = await store.recoverSessionArchives();
    assert.deepEqual(recovery.recovered, []);
    assert.deepEqual(recovery.failures.map(({ sessionId, code }) => ({ sessionId, code })),
      [{ sessionId: "a-broken", code: "vibe64_session_archive_write_failed" }]);
    assert.match(recovery.failures[0].error, /a-broken/u);
  });
});

// A provider that refuses each tar command `refuses` matches, as a server under
// memory pressure does, and runs every other command.
function installTarRefusal(refuses) {
  return installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      if (request.command === "tar" && refuses(request.args)) {
        return vibe64CapacityRejectedResult(request.execution, {
          code: "vibe64_capacity_rejected",
          message: "This task cannot start because the server is already under heavy memory pressure.",
          retryable: true
        });
      }
      return context.runLocal();
    },
    async stopExecution() { return { ok: true, scopeEmpty: true }; }
  });
}

for (const { name, refuses, message } of [
  { name: "a refused archive check keeps the refusal instead of calling a healthy archive invalid",
    refuses: () => true, message: /could not check session archive/u },
  // The check is admitted; only the extraction meets the refusal.
  { name: "a refused archive extraction keeps the refusal instead of reporting an unreadable archive",
    refuses: (args) => args[0] === "-xzf", message: /Cannot read Vibe64 session archive/u }
]) {
  test(name, async () => {
    await withTemporaryRoot(async (root) => {
      const store = createStore(root);
      await store.createSession({ sessionId: "session-a", runtimeKind: "genesis" });
      await store.writeStatus("session-a", "archived");
      await store.publishSessionArchive("session-a");
      const release = installTarRefusal(refuses);
      try {
        await assert.rejects(store.withArchivedSession("session-a", () => "opened"), (error) => {
          assert.equal(error.code, "vibe64_capacity_rejected");
          assert.equal(error.retryable, true);
          assert.match(error.message, message);
          assert.match(error.message, /heavy memory pressure/u);
          return true;
        });
      } finally {
        release();
      }
      assert.equal(await store.withArchivedSession("session-a", () => "opened"), "opened");
    });
  });
}

// A session archive write is stopped only when it hangs, never for its size or a fixed minute (15 Dec 2026: a 9.6 GB
// project's deletion was cut off after a fixed two minutes of tar on every try). The watcher's clock is the test's:
// nothing here sleeps, and every wait is bounded by the test's own ticks.

/** Timers the test drives: `tick(ms)` moves the clock and runs the archive watcher once. */
function fakeArchiveTimers() {
  let now = 0;
  let watcher = null;
  return {
    timers: {
      now: () => now,
      setInterval: (callback) => { watcher = callback; return 1; },
      clearInterval: () => { watcher = null; }
    },
    async tick(ms) {
      now += ms;
      await watcher?.();
    }
  };
}

// A provider that holds the session archive write (tar -czf) until the test releases it or its signal aborts; released,
// it runs the real tar. `held` answers the held request once the write has begun.
function installHeldArchiveWrite() {
  let markHeld;
  let release;
  const held = new Promise((resolve) => { markHeld = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  const uninstall = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      if (request.command !== "tar" || request.args[0] !== "-czf") return context.runLocal();
      await writeFile(request.args[1], "started");
      markHeld(request);
      const aborted = new Promise((resolve) => request.signal?.addEventListener("abort", resolve, { once: true }));
      await Promise.race([released, aborted]);
      if (request.signal?.aborted) {
        return { code: "vibe64_command_cancelled", ok: false, output: "Command cancelled.", stderr: "", stdout: "" };
      }
      return context.runLocal();
    },
    async stopExecution() { return { ok: true, scopeEmpty: true }; }
  });
  return { held, release, uninstall };
}

/** Publishes `sessionId`'s archive while the write is held; `drive(request)` runs once it is, then the write is released. */
async function publishWhileHeld(store, sessionId, drive) {
  const write = installHeldArchiveWrite();
  try {
    const publishing = store.publishSessionArchive(sessionId);
    publishing.catch(() => {});
    const request = await Promise.race([write.held, publishing.then(() => null, () => null)]);
    assert.ok(request, "the archive write began");
    try {
      await drive(request);
    } finally {
      write.release();
    }
    return { publishing, request };
  } finally {
    write.uninstall();
  }
}

test("a session archive write whose archive stops growing is stopped as stalled", async () => {
  await withTemporaryRoot(async (root) => {
    const clock = fakeArchiveTimers();
    const store = createVibe64SessionStore({
      archiveTimers: clock.timers,
      projectContextRoot: root,
      projectRuntimeRoot: path.join(root, "state")
    });
    await store.createSession({ sessionId: "session-a", runtimeKind: "genesis" });
    await store.writeStatus("session-a", "archived");
    const { publishing, request } = await publishWhileHeld(store, "session-a", async () => {
      // Six minutes without growth, past the five a hang takes.
      for (let tick = 0; tick < 72; tick += 1) await clock.tick(5_000);
    });
    await assert.rejects(publishing, (error) => {
      assert.equal(error.code, "vibe64_archive_stalled");
      return true;
    });
    assert.equal(request.signal?.aborted, true, "the stalled tar was stopped");
  });
});

test("a session archive write that keeps growing runs past the old minute and is published", async () => {
  await withTemporaryRoot(async (root) => {
    const clock = fakeArchiveTimers();
    const store = createVibe64SessionStore({
      archiveTimers: clock.timers,
      projectContextRoot: root,
      projectRuntimeRoot: path.join(root, "state")
    });
    await store.createSession({ sessionId: "session-a", runtimeKind: "genesis" });
    await store.writeStatus("session-a", "archived");
    const { publishing, request } = await publishWhileHeld(store, "session-a", async (held) => {
      // Two growing minutes, twice the old fixed limit.
      for (let tick = 0; tick < 24; tick += 1) {
        await appendFile(held.args[1], "x");
        await clock.tick(5_000);
      }
    });
    await publishing;
    assert.ok(request.timeout >= 10 * 60_000, `the write's overall bound is no fixed minute: ${request.timeout} ms`);
    assert.equal(request.signal?.aborted, false, "a growing write is never stopped");
    assert.equal(await store.withArchivedSession("session-a", () => "opened"), "opened");
  });
});
