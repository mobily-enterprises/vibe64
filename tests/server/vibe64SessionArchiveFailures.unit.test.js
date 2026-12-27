import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  installVibe64ManagedExecutionProvider,
  vibe64CapacityRejectedResult
} from "@local/vibe64-execution/server";
import { archiveLimitMs } from "@local/vibe64-execution/server/archiveProgress";
import { Vibe64SessionRuntime } from "../../packages/vibe64-runtime/src/server/runtime.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { saveSessionSourceRecovery } from "../../packages/vibe64-runtime/src/server/sessionSourceRecovery.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

function createStore(root) {
  return createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state") });
}

// An archived session whose publish failed stays archived but unpublished, so
// each archived listing tries to publish it again.
async function archivedUnpublished(store, sessionId) {
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  await store.writeArtifact(sessionId, "notes.txt", "Keep this");
  await store.writeStatus(sessionId, "archived");
}

// The write of `sessionId`'s archive fails as tar fails on a file it cannot read, whoever runs the test (a file mode
// would not stop root); every other command runs.
function installArchiveWriteFailure(sessionId) {
  return installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      if (request.command === "tar" && request.args[0] === "-czf" && request.args.at(-1) === sessionId) {
        const output = `tar: ${sessionId}/unreadable/file.txt: Cannot open: Permission denied`;
        return { ok: false, exitCode: 2, output, stderr: output, stdout: "" };
      }
      return context.runLocal();
    },
    async stopExecution() { return { ok: true, scopeEmpty: true }; }
  });
}

test("one archived session that cannot be published hides neither the others nor itself from recovery, and History lists it as unavailable", async (t) => {
  await withTemporaryRoot(async (root) => {
    t.after(installArchiveWriteFailure("a-broken"));
    const store = createStore(root);
    await store.createSession({ sessionId: "c-published", runtimeKind: "genesis" });
    await store.writeStatus("c-published", "archived");
    await store.publishSessionArchive("c-published");
    await archivedUnpublished(store, "a-broken");
    await archivedUnpublished(store, "b-healthy");

    const listed = await store.listSessionSummaries({ statusGroup: "archived" });
    assert.deepEqual(listed.map(({ sessionId }) => sessionId), ["b-healthy", "c-published"]);
    assert.equal((await store.readSession("b-healthy")).archived, true);

    const recovery = await store.recoverSessionArchives();
    assert.deepEqual(recovery.recovered, []);
    assert.deepEqual(recovery.failures.map(({ sessionId, code }) => ({ sessionId, code })),
      [{ sessionId: "a-broken", code: "vibe64_session_archive_write_failed" }]);
    assert.match(recovery.failures[0].error, /a-broken/u);

    // History's list (the runtime's, with its unavailable entries) names it with why and where its files are kept, and
    // tries to publish it again.
    const history = await new Vibe64SessionRuntime({ store })
      .listSessionSummaries({ statusGroup: "archived", includeUnavailable: true });
    assert.deepEqual(history.map(({ sessionId, unavailable }) => [sessionId, unavailable?.code ?? ""]), [
      ["a-broken", "vibe64_session_archive_write_failed"],
      ["b-healthy", ""],
      ["c-published", ""]
    ]);
    assert.equal(history[0].sessionRoot, path.join(store.paths().closingSessionsRoot, "a-broken"));
    assert.match(history[0].unavailable.detail, /a-broken/u);
    assert.match(history[0].unavailable.message, /could not pack it into History/u);
    assert.deepEqual(await store.listSessionSummaries({ statusGroup: "open", includeUnavailable: true }), []);
  });
});

// 27 Dec 2026: History packed a session it could not publish again on every open, blocking its list each time. A list
// shows it as unavailable for 15 minutes after a failure; startup and the host's maintenance retry whenever they run.
test("History retries an archive it could not publish 15 minutes after the failure, not on every open; recovery retries at once", async () => {
  await withTemporaryRoot(async (root) => {
    let now = Date.parse("2026-12-27T10:00:00.000Z");
    const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state"), clock: () => now });
    await archivedUnpublished(store, "a-broken");
    let packs = 0;
    const release = installVibe64ManagedExecutionProvider({
      async runCommand(request, context) {
        if (request.command === "tar" && request.args[0] === "-czf" && request.args.at(-1) === "a-broken") {
          packs += 1;
          const output = "tar: a-broken/unreadable/file.txt: Cannot open: Permission denied";
          return { ok: false, exitCode: 2, output, stderr: output, stdout: "" };
        }
        return context.runLocal();
      },
      async stopExecution() { return { ok: true, scopeEmpty: true }; }
    });
    try {
      const opens = async (count) => {
        const before = packs;
        let history;
        for (let index = 0; index < count; index += 1) {
          history = await store.listSessionSummaries({ statusGroup: "archived", includeUnavailable: true });
          assert.deepEqual(history.map(({ sessionId, unavailable }) => [sessionId, unavailable?.code]),
            [["a-broken", "vibe64_session_archive_write_failed"]]);
        }
        assert.match(history[0].unavailable.message, /History tries again shortly\./u);
        return packs - before;
      };
      assert.deepEqual([await opens(1), await opens(5)], [1, 0]);
      now += 14 * 60 * 1000;
      assert.equal(await opens(3), 0);
      now += 2 * 60 * 1000;
      assert.equal(await opens(3), 1);
      // Startup and maintenance recovery retry at once.
      assert.equal((await store.recoverSessionArchives()).failures[0].sessionId, "a-broken");
      assert.equal(packs, 3);
    } finally {
      release();
    }
    // Once it can be published, the next retry lists it as History's own.
    now += 16 * 60 * 1000;
    assert.deepEqual((await store.listSessionSummaries({ statusGroup: "archived", includeUnavailable: true }))
      .map(({ sessionId, unavailable }) => [sessionId, unavailable?.code]), [["a-broken", undefined]]);
  });
});

// One archived session's record that cannot be read (damaged, or of another format) leaves every other archive listed
// and is itself listed as unavailable, rather than History refusing the whole list.
test("an unreadable archive record leaves the other archives listed and is itself listed as unavailable", async () => {
  await withTemporaryRoot(async (root) => {
    const store = createStore(root);
    await store.createSession({ sessionId: "b-published", runtimeKind: "genesis" });
    await store.writeStatus("b-published", "archived");
    await store.publishSessionArchive("b-published");
    const archived = store.paths().archivedSessionsRoot;
    await writeFile(path.join(archived, "a-damaged.json"), "{ not json");
    await writeFile(path.join(archived, "c-other-format.json"),
      JSON.stringify({ kind: "another-kind", schemaVersion: 99, sessionId: "c-other-format" }));

    assert.deepEqual((await store.listSessionSummaries({ statusGroup: "archived" })).map(({ sessionId }) => sessionId),
      ["b-published"]);
    const runtime = new Vibe64SessionRuntime({ store });
    const history = await runtime.listSessionSummaries({ statusGroup: "archived", includeUnavailable: true });
    assert.deepEqual(history.map(({ sessionId, unavailable }) => [sessionId, unavailable?.code ?? ""]), [
      ["a-damaged", "vibe64_session_archive_record_unreadable"],
      ["b-published", ""],
      ["c-other-format", "vibe64_session_archive_record_unreadable"]
    ]);
    assert.equal(history[0].archivePath, path.join(archived, "a-damaged.tar.gz"));
    assert.match(history[0].unavailable.detail, /Invalid Vibe64 session archive metadata/u);
    assert.deepEqual(await runtime.listSessionSummaries({ statusGroup: "open", includeUnavailable: true }), []);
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

test("an archive rewritten after its artifacts expire runs while it grows, never under a fixed limit", async () => {
  await withTemporaryRoot(async (root) => {
    const store = createStore(root);
    await store.createSession({ sessionId: "session-a", runtimeKind: "genesis" });
    await store.writeArtifact("session-a", "notes.txt", "Expire this");
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
    const writes = [];
    const uninstall = installVibe64ManagedExecutionProvider({
      async runCommand(request, context) {
        if (request.command === "tar" && request.args[0] === "-czf") writes.push(request);
        return context.runLocal();
      },
      async stopExecution() { return { ok: true, scopeEmpty: true }; }
    });
    try {
      const pruned = await store.pruneArchivedSessionArtifacts("session-a", {
        relativePaths: ["notes.txt"],
        beforePrune: async () => ({ ok: true })
      });
      assert.deepEqual(pruned.paths, ["notes.txt"]);
    } finally {
      uninstall();
    }
    assert.equal(writes.length, 1);
    assert.ok(writes[0].signal, "the rewrite is watched");
    assert.ok(writes[0].timeout >= archiveLimitMs(0), `${writes[0].timeout} ms`);
  });
});

const execFileAsync = promisify(execFile);
const NESTED_BYTES = 3 * 1024 * 1024;

/**
 * A session whose source has a loose untracked file and an untracked nested repository, which Git lists as one
 * `nested/` entry that tar packs whole (`nestedCommit: false` leaves it with no commit). `snapshot()` saves its source recovery with `runCommand` as the provider.
 */
async function untrackedSourceSession(root, { nestedCommit = true } = {}) {
  const worktreePath = path.join(root, "source");
  const git = (cwd, ...args) => execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });
  await mkdir(path.join(worktreePath, "nested"), { recursive: true });
  await git(worktreePath, "init", "-q");
  await git(worktreePath, "commit", "-q", "--allow-empty", "-m", "base");
  await git(path.join(worktreePath, "nested"), "init", "-q");
  if (nestedCommit) await git(path.join(worktreePath, "nested"), "commit", "-q", "--allow-empty", "-m", "nested");
  await writeFile(path.join(worktreePath, "nested", "big.bin"), Buffer.alloc(NESTED_BYTES, 1));
  await writeFile(path.join(worktreePath, "loose.txt"), "loose");
  const store = createStore(root);
  await store.createSession({ sessionId: "session-a", runtimeKind: "genesis" });
  const artifactsRoot = store.paths("session-a").artifactsRoot;
  await mkdir(artifactsRoot, { recursive: true });
  const listPath = path.join(artifactsRoot, "recovery", "untracked-files.list");
  async function snapshot(runCommand) {
    const uninstall = installVibe64ManagedExecutionProvider({ runCommand, async stopExecution() { return { ok: true, scopeEmpty: true }; } });
    try {
      return await saveSessionSourceRecovery({
        session: { artifactsRoot, metadata: {}, sessionId: "session-a" },
        store,
        worktreeIsGitWorktree: true,
        worktreePath
      });
    } finally {
      uninstall();
    }
  }
  return { listPath, snapshot };
}

test("the untracked-files snapshot is watched and bounded by every byte it packs, a nested repository's too", async () => {
  await withTemporaryRoot(async (root) => {
    const { listPath, snapshot } = await untrackedSourceSession(root);
    let write = null;
    const details = await snapshot(async (request, context) => {
      if (request.command === "tar") write = request;
      return context.runLocal();
    });
    assert.equal(details.untrackedCount, 2);
    assert.ok(write?.signal, "the snapshot runs while its archive grows");
    assert.ok(write.timeout >= archiveLimitMs(NESTED_BYTES), `the bound counts the nested repository: ${write.timeout} ms`);
    await assert.rejects(lstat(listPath), { code: "ENOENT" });
  });
});

test("the untracked-files list is removed even when the snapshot's tar throws", async () => {
  await withTemporaryRoot(async (root) => {
    const { listPath, snapshot } = await untrackedSourceSession(root);
    await assert.rejects(snapshot(async (request, context) => {
      if (request.command === "tar") throw new Error("tar provider failed");
      return context.runLocal();
    }), /tar provider failed/u);
    await assert.rejects(lstat(listPath), { code: "ENOENT" });
  });
});

// A nested repository made with `git init` and never committed has nothing Git can record as a gitlink: the archive
// keeps its files as untracked content of the source instead of failing with "does not have a commit checked out".
test("a session source holding an untracked nested repository with no commits is archived", async () => {
  await withTemporaryRoot(async (root) => {
    const { listPath, snapshot } = await untrackedSourceSession(root, { nestedCommit: false });
    let packed = "";
    const details = await snapshot(async (request, context) => {
      if (request.command === "tar") packed = await readFile(request.args[request.args.indexOf("-T") + 1], "utf8");
      return context.runLocal();
    });
    assert.equal(details.dirty, true);
    assert.equal(details.untrackedCount, 2);
    assert.deepEqual(packed.split("\0").filter(Boolean).sort(), ["loose.txt", "nested/"]);
    await assert.rejects(lstat(listPath), { code: "ENOENT" });
  });
});
