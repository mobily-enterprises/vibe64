import { writeProjectRuntimeOpenState, clearProjectRuntimeOpenState } from "../../packages/vibe64-core/src/server/projectRuntimeOpenState.js";
import assert from "node:assert/strict";
import fs, { access, copyFile, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { parseIntegrationSetupRequest } from "@local/vibe64-runtime/shared";

import {
  VIBE64_SESSION_STATUS,
  createVibe64SessionStore,
  vibe64SessionStatusIsHidden,
  vibe64SessionStatusIsOpen
} from "@local/vibe64-runtime/server/sessionStore";
import { assertVibe64SessionStatus, BACKGROUND_TASK_EVENT_LIMIT } from "@local/vibe64-runtime/server/sessionRecordRules";
import { SESSION_LOCK_OWNER_GRACE_MS } from "@local/vibe64-runtime/server/sessionLocks";
import { legacyTranscriptJson } from "@local/vibe64-runtime/server/sessionTranscriptLog";
import {
  markHistoricalConversationRewound,
  projectRuntimeRoot,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";
import {
  sessionClosingReason,
  sessionIsClosing
} from "../../packages/vibe64-runtime/src/server/sessionLifecycle.js";
import { traceDurableWrites } from "./durableWriteTrace.js";

function createStore(targetRoot, options = {}) {
  return createVibe64SessionStore({
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    ...options
  });
}

function linuxProcessStartTimeTicks(statText = "") {
  const text = String(statText || "").trim();
  const commandEnd = text.lastIndexOf(")");
  const fields = commandEnd < 0
    ? []
    : text.slice(commandEnd + 1).trim().split(/\s+/u);
  return String(fields[19] || "");
}

async function currentLinuxProcessStartTimeTicks() {
  return linuxProcessStartTimeTicks(
    await readFile(`/proc/${process.pid}/stat`, "utf8")
  );
}

function renewalWorkflowLockPath(store, sessionId = "") {
  const sessionPaths = store.paths(sessionId);
  return path.join(
    sessionPaths.sessionsRoot,
    ".locks",
    sessionId,
    "renewal-workflow.lock"
  );
}

async function writeRenewalWorkflowLockOwner(store, sessionId, owner) {
  const lockPath = renewalWorkflowLockPath(store, sessionId);
  await mkdir(lockPath, {
    mode: 0o700,
    recursive: true
  });
  await writeFile(
    path.join(lockPath, "owner.json"),
    `${JSON.stringify(owner, null, 2)}\n`,
    "utf8"
  );
}

async function createRenewalFixture(store, {
  renewalId = "renewal-1",
  sourceSessionId = "renewal-source",
  successorSessionId = "renewal-successor"
} = {}) {
  await store.createSession({
    runtimeKind: "genesis",
    sessionId: sourceSessionId
  });
  await store.quiesceSessionForRenewal({
    quiescedAt: "2026-08-24T01:00:30.000Z",
    renewalId,
    sourceSessionId
  });
  const successor = await store.createRenewalPendingSession({
    actorDisplayName: "Ada",
    actorId: "ada-owner",
    confirmedAt: "2026-08-24T01:01:00.000Z",
    renewalId,
    renewedFrom: sourceSessionId,
    runtimeKind: "genesis",
    sessionId: successorSessionId,
    startedAt: "2026-08-24T01:00:00.000Z"
  });
  return {
    renewalId,
    sourceSessionId,
    successor,
    successorSessionId
  };
}

async function commitPreparedRenewal(store, fixture, {
  committedAt = "2026-08-24T01:06:00.000Z"
} = {}) {
  await store.activateRenewalSuccessor({
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
  await store.finalizeRenewalCurrentSession({
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
  await store.commitRenewalArchive({
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
  await store.commitRenewalSuccessor({
    committedAt,
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
  await store.commitRenewalCurrentSession({
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
  await store.finalizeRenewalArchiveCommit({
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
}

/** The project's private folder, where the editor keeps the session-renewal workflow's records. */
function privateProjectRoot(targetRoot) {
  const runtimeRoot = projectRuntimeRoot(targetRoot);
  return path.join(path.dirname(path.dirname(runtimeRoot)), "editor-private", "projects", path.basename(runtimeRoot));
}

test("session state requires an explicit runtime root", () => {
  assert.throws(
    () => createVibe64SessionStore({ projectContextRoot: "/srv/host-data/kim/projects/example" }),
    (error) => error?.code === "vibe64_project_runtime_root_required"
  );
});

test("another project's session id is an unknown session with a 404 status", async () => {
  await withTemporaryRoot(async (firstRoot) => {
    await withTemporaryRoot(async (secondRoot) => {
      await createStore(firstRoot).createSession({ sessionId: "2026-10-24_07-55-25" });
      await assert.rejects(
        () => createStore(secondRoot).readSession("2026-10-24_07-55-25"),
        { code: "vibe64_session_not_found", statusCode: 404 }
      );
    });
  });
});

test("plain session status has no workflow completion state", () => {
  assert.deepEqual(VIBE64_SESSION_STATUS, {
    ACTIVE: "active",
    ARCHIVED: "archived",
    BLOCKED: "blocked",
    RENEWAL_ACTIVATING: "renewal_activating",
    RENEWAL_PENDING: "renewal_pending",
    RENEWAL_QUIESCED: "renewal_quiesced"
  });
  assert.equal(vibe64SessionStatusIsOpen(VIBE64_SESSION_STATUS.ACTIVE), true);
  assert.equal(vibe64SessionStatusIsOpen(VIBE64_SESSION_STATUS.BLOCKED), true);
  assert.equal(vibe64SessionStatusIsOpen(VIBE64_SESSION_STATUS.RENEWAL_QUIESCED), true);
  assert.equal(vibe64SessionStatusIsOpen(VIBE64_SESSION_STATUS.RENEWAL_PENDING), false);
  assert.equal(vibe64SessionStatusIsHidden(VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING), true);
  assert.equal(vibe64SessionStatusIsHidden(VIBE64_SESSION_STATUS.RENEWAL_PENDING), true);
  assert.equal(vibe64SessionStatusIsHidden(VIBE64_SESSION_STATUS.RENEWAL_QUIESCED), false);
  assert.equal(vibe64SessionStatusIsHidden(VIBE64_SESSION_STATUS.ACTIVE), false);
  assert.throws(
    () => assertVibe64SessionStatus("finished"),
    (error) => error?.code === "vibe64_invalid_session_status"
  );
});

test("a quiesced renewal predecessor is closing for launch and agent work guards", () => {
  const session = {
    metadata: {},
    sessionId: "renewal-source",
    status: VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
  };
  assert.equal(sessionClosingReason(session), "renewing");
  assert.equal(sessionIsClosing(session), true);
  assert.equal(sessionClosingReason({
    ...session,
    metadata: { session_closing_reason: "archiving" }
  }), "archiving");
});

test("session locks persist the exact live owner process identity", {
  skip: process.platform !== "linux"
}, async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    let enterOperation;
    let releaseOperation;
    const entered = new Promise((resolve) => {
      enterOperation = resolve;
    });
    const held = new Promise((resolve) => {
      releaseOperation = resolve;
    });
    const first = store.runSessionRenewalWorkflowExclusive(
      "fingerprinted-lock",
      async () => {
        enterOperation();
        await held;
        return "released";
      }
    );
    await entered;

    const owner = JSON.parse(await readFile(
      path.join(renewalWorkflowLockPath(store, "fingerprinted-lock"), "owner.json"),
      "utf8"
    ));
    assert.equal(owner.schemaVersion, 1);
    assert.equal(owner.pid, process.pid);
    assert.deepEqual(owner.processIdentity, {
      platform: "linux-proc",
      startTimeTicks: await currentLinuxProcessStartTimeTicks()
    });
    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "fingerprinted-lock",
        async () => "must-not-run"
      ),
      {
        acquired: false,
        value: null
      }
    );

    releaseOperation();
    assert.deepEqual(await first, {
      acquired: true,
      value: "released"
    });
  });
});

test("session locks record a ps start identity on macOS", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      sessionLockProcessPlatform: "darwin"
    });
    let releaseOperation;
    let enterOperation;
    const entered = new Promise((resolve) => {
      enterOperation = resolve;
    });
    const first = store.runSessionRenewalWorkflowExclusive("darwin-lock", async () => {
      enterOperation();
      await new Promise((resolve) => {
        releaseOperation = resolve;
      });
      return "released";
    });
    await entered;
    const owner = JSON.parse(await readFile(
      path.join(renewalWorkflowLockPath(store, "darwin-lock"), "owner.json"),
      "utf8"
    ));
    assert.equal(owner.processIdentity.platform, "darwin-ps");
    assert.match(owner.processIdentity.startTimeTicks, /^\d+$/u);
    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive("darwin-lock", async () => "must-not-run"),
      { acquired: false, value: null }
    );
    releaseOperation();
    assert.deepEqual(await first, { acquired: true, value: "released" });
  });
});

test("session locks use conservative pid ownership when process fingerprints are unavailable", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      sessionLockProcessPlatform: "freebsd"
    });
    let enterOperation;
    let releaseOperation;
    const entered = new Promise((resolve) => {
      enterOperation = resolve;
    });
    const held = new Promise((resolve) => {
      releaseOperation = resolve;
    });
    const first = store.runSessionRenewalWorkflowExclusive(
      "pid-only-lock",
      async () => {
        enterOperation();
        await held;
        return "released";
      }
    );
    await entered;

    const owner = JSON.parse(await readFile(
      path.join(renewalWorkflowLockPath(store, "pid-only-lock"), "owner.json"),
      "utf8"
    ));
    assert.deepEqual(owner.processIdentity, {
      platform: "pid-only",
      startTimeTicks: ""
    });
    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "pid-only-lock",
        async () => "must-not-run"
      ),
      {
        acquired: false,
        value: null
      }
    );

    releaseOperation();
    assert.deepEqual(await first, {
      acquired: true,
      value: "released"
    });
  });
});

test("pid-only session locks reclaim only a demonstrably absent owner", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      sessionLockProcessPlatform: "win32"
    });
    await writeRenewalWorkflowLockOwner(store, "live-pid-only-lock", {
      createdAt: new Date().toISOString(),
      pid: process.pid,
      processIdentity: {
        platform: "pid-only",
        startTimeTicks: ""
      },
      schemaVersion: 1,
      token: "live-owner"
    });
    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "live-pid-only-lock",
        async () => "must-not-run"
      ),
      {
        acquired: false,
        value: null
      }
    );

    await writeRenewalWorkflowLockOwner(store, "absent-pid-only-lock", {
      createdAt: new Date().toISOString(),
      pid: 2_147_483_647,
      processIdentity: {
        platform: "pid-only",
        startTimeTicks: ""
      },
      schemaVersion: 1,
      token: "absent-owner"
    });
    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "absent-pid-only-lock",
        async () => "replacement-owner"
      ),
      {
        acquired: true,
        value: "replacement-owner"
      }
    );
  });
});

test("session locks retire a stale owner after its PID is reused", {
  skip: process.platform !== "linux"
}, async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const currentStartTimeTicks = await currentLinuxProcessStartTimeTicks();
    await writeRenewalWorkflowLockOwner(store, "reused-pid-lock", {
      createdAt: new Date().toISOString(),
      pid: process.pid,
      processIdentity: {
        platform: "linux-proc",
        startTimeTicks: (BigInt(currentStartTimeTicks) + 1n).toString()
      },
      schemaVersion: 1,
      token: "stale-owner"
    });

    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "reused-pid-lock",
        async () => "replacement-owner"
      ),
      {
        acquired: true,
        value: "replacement-owner"
      }
    );
  });
});

test("session locks fail closed for a live legacy owner without a fingerprint", {
  skip: process.platform !== "linux"
}, async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await writeRenewalWorkflowLockOwner(store, "ambiguous-owner-lock", {
      createdAt: new Date().toISOString(),
      pid: process.pid,
      token: "unverifiable-live-owner"
    });

    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "ambiguous-owner-lock",
        async () => "must-not-run"
      ),
      {
        acquired: false,
        value: null
      }
    );
  });
});

test("session locks retire an owner whose process is demonstrably absent", {
  skip: process.platform !== "linux"
}, async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await writeRenewalWorkflowLockOwner(store, "exited-owner-lock", {
      createdAt: new Date().toISOString(),
      pid: 2_147_483_647,
      processIdentity: {
        platform: "linux-proc",
        startTimeTicks: "1"
      },
      schemaVersion: 1,
      token: "exited-owner"
    });

    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive(
        "exited-owner-lock",
        async () => "replacement-owner"
      ),
      {
        acquired: true,
        value: "replacement-owner"
      }
    );
  });
});

// A lock's owner record only has to be read whole while its process runs:
// after a power cut no process it names is running, so it is never synced.
test("a session lock publishes its owner record whole and never waits for the disk", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const lockPath = path.resolve(renewalWorkflowLockPath(store, "unsynced-owner-lock"));
    const ownerPath = path.join(lockPath, "owner.json");
    const events = await traceDurableWrites(t);
    let owner = null;
    assert.deepEqual(
      await store.runSessionRenewalWorkflowExclusive("unsynced-owner-lock", async () => {
        owner = JSON.parse(await readFile(ownerPath, "utf8"));
        return "held";
      }),
      { acquired: true, value: "held" }
    );
    assert.equal(owner.pid, process.pid);
    assert.ok(
      events.some((event) => event.op === "rename" && event.to === ownerPath),
      "the owner record is renamed into place whole"
    );
    assert.deepEqual(
      events.filter((event) => event.op === "fsync" && String(event.path).startsWith(lockPath)),
      [],
      "neither the owner record nor the lock folder is synced"
    );
  });
});

test("a session lock whose owner record a power cut lost is reclaimed once its folder is past the owner grace", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    for (const [sessionId, ownerText] of [["empty-owner-lock", ""], ["missing-owner-lock", null]]) {
      const lockPath = renewalWorkflowLockPath(store, sessionId);
      await mkdir(lockPath, { mode: 0o700, recursive: true });
      if (ownerText !== null) await writeFile(path.join(lockPath, "owner.json"), ownerText);
      assert.deepEqual(
        await store.runSessionRenewalWorkflowExclusive(sessionId, async () => "must-not-run"),
        { acquired: false, value: null },
        `${sessionId}: a lock just made, whose owner may still be being written, stays held`
      );
      const pastGrace = new Date(Date.now() - SESSION_LOCK_OWNER_GRACE_MS - 1_000);
      await utimes(lockPath, pastGrace, pastGrace);
      assert.deepEqual(
        await store.runSessionRenewalWorkflowExclusive(sessionId, async () => "replacement-owner"),
        { acquired: true, value: "replacement-owner" },
        `${sessionId}: reclaimed past the grace`
      );
    }
  });
});

// Session files are written through a file handle opened in their folder (so
// the same descriptor can be synced to disk); write(originalWrite, contents,
// options) stands in for that handle's writeFile for files in metadataRoot.
function mockMetadataFileWrites(t, metadataRoot, write) {
  const originalOpen = fs.open;
  const mock = t.mock.method(fs, "open", async (file, ...rest) => {
    const handle = await originalOpen(file, ...rest);
    if (path.dirname(String(file)) === metadataRoot) {
      const originalWrite = handle.writeFile.bind(handle);
      handle.writeFile = (contents, options) => write(originalWrite, contents, options);
    }
    return handle;
  });
  syncBuiltinESMExports();
  return mock;
}

for (const writeMethod of ["writeMetadataValue", "writeMetadataValueForRenewal"]) {
  test(`${writeMethod} keeps the complete previous selection readable until replacement`, async (t) => {
    await withTemporaryRoot(async (targetRoot) => {
      const store = createStore(targetRoot);
      const previous = JSON.stringify({ engineId: "codex", modelId: "gpt-6-astra" });
      const next = JSON.stringify({ engineId: "claude", modelId: "deepseek-flash" });
      await store.createSession({ sessionId: "switching", metadata: { assistant_selection: previous } });
      // The session's AI is a trusted record: the store keeps it in the editor's private state (trustedSessionRecords.js).
      const metadataRoot = store.paths("switching").trustedRecordsRoot || store.paths("switching").metadataRoot;
      let observed;
      const write = mockMetadataFileWrites(t, metadataRoot, async (originalWrite, contents, options) => {
        // Pause at the real truncate/write boundary while an ordinary reader runs.
        await originalWrite("", options);
        observed = await store.readMetadata("switching");
        return originalWrite(contents, options);
      });
      try {
        await store[writeMethod]("switching", "assistant_selection", next);
        assert.deepEqual(observed, { assistant_selection: previous });
        assert.equal(await store.readMetadataValue("switching", "assistant_selection"), next);
        assert.deepEqual(await store.readMetadataValues("switching", ["assistant_selection", "unset_name"]), {
          assistant_selection: next,
          unset_name: ""
        });
        assert.deepEqual(await fs.readdir(metadataRoot), ["assistant_selection"]);
      } finally {
        write.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });
}

// A change that carries a saved value names the session revision that holds it, so a page can show the value from the
// change and know which of its own reads already has it (assistantRoutingRecords.js). A write inside another one moves
// the revision only when that one ends, so it names none.
test("a metadata write answers the session revision that holds its value, and none inside another write", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ sessionId: "routed", metadata: {} });
    const before = (await store.readManifest("routed")).revision;
    const written = await store.writeMetadataValue("routed", "assistant_routing_request", "{}");
    assert.equal(written?.revision, before + 1);
    assert.equal((await store.readSession("routed")).revision, written.revision);
    let nested;
    await store.mutateSession("routed", async () => {
      nested = await store.writeMetadataValue("routed", "assistant_routing_request", "[]");
    });
    assert.equal(nested?.revision, undefined);
  });
});

// A write that leaves the value as the session holds it raises no revision (sessionUnchangedWrites.unit.test.js), and
// still answers the one that holds it, so the change announcing it is ordered as any other save's.
test("a metadata write of the value the session holds already answers the revision that holds it, raising none", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ sessionId: "routed", metadata: {} });
    const written = await store.writeMetadataValue("routed", "assistant_routing_request", "{}");
    const again = await store.writeMetadataValue("routed", "assistant_routing_request", "{}");
    assert.equal(again?.revision, written.revision);
    assert.equal((await store.readManifest("routed")).revision, written.revision);
  });
});

test("a session change answers the session's identity, manifest, revision and status, and its revision follows each save", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ sessionId: "announced", metadata: {} });
    const before = await store.readSessionChange("announced");
    const manifest = await store.readManifest("announced");
    assert.deepEqual(before, {
      manifest,
      revision: manifest.revision,
      sessionId: "announced",
      status: await store.readStatus("announced")
    });
    const written = await store.writeMetadataValue("announced", "label", "Renamed");
    const after = await store.readSessionChange("announced");
    assert.equal(after.revision, written.revision);
    assert.ok(after.revision > before.revision, "a save raises the revision a change announces");
    assert.deepEqual(after.manifest, await store.readManifest("announced"));
  });
});

test("session reads reuse unchanged agent-run records and reread changed ones", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ sessionId: "runs" });
    await store.writeAgentRunEvent("runs", "codex", { event: { kind: "started" }, patch: { state: "active" } });
    const file = path.join(store.paths("runs").agentRunsRoot, "codex.json");
    const realParse = JSON.parse;
    let runParses = 0;
    JSON.parse = (source, ...rest) => {
      if (typeof source === "string" && source.includes('"events"')) runParses += 1;
      return realParse(source, ...rest);
    };
    try {
      await store.readSession("runs");
      const parsed = runParses;
      assert.ok(parsed > 0, "the first read parses the run file, so the spy sees run-file parses");
      for (let index = 0; index < 3; index += 1) assert.equal((await store.readSession("runs")).agentRuns[0].state, "active");
      assert.equal(runParses, parsed, "An unchanged run file is not parsed again.");
      const saved = realParse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...saved, state: "completed", note: "changed elsewhere" }));
      const [run] = (await store.readSession("runs")).agentRuns;
      assert.equal(run.state, "completed");
      assert.equal(run.note, "changed elsewhere");
    } finally { JSON.parse = realParse; }
  });
});

test("failed metadata replacement preserves the saved value and removes the incomplete file", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ sessionId: "switching", metadata: { assistant_selection: "previous" } });
    // The session's AI is a trusted record: the store keeps it in the editor's private state (trustedSessionRecords.js).
    const metadataRoot = store.paths("switching").trustedRecordsRoot || store.paths("switching").metadataRoot;
    const write = mockMetadataFileWrites(t, metadataRoot, async (originalWrite, contents, options) => {
      await originalWrite("partial", options);
      throw Object.assign(new Error("Simulated storage failure"), { code: "ENOSPC" });
    });
    try {
      await assert.rejects(store.writeMetadataValue("switching", "assistant_selection", "next"), { code: "ENOSPC" });
      assert.equal(await store.readMetadataValue("switching", "assistant_selection"), "previous");
      assert.deepEqual(await fs.readdir(metadataRoot), ["assistant_selection"]);
    } finally {
      write.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("plain session store persists session identity and metadata without workflow state", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      clock: () => new Date("2026-05-16T01:02:03.000Z")
    });
    const created = await store.createSession({
      metadata: {
        label: "Book catalogue"
      },
      runtimeKind: "genesis",
      sessionId: "books"
    });

    assert.equal(created.sessionId, "books");
    assert.equal(created.status, VIBE64_SESSION_STATUS.ACTIVE);
    assert.equal(created.manifest.schemaVersion, 2);
    assert.equal(created.manifest.runtimeKind, "genesis");
    assert.equal(created.metadata.label, "Book catalogue");
    for (const removedField of [
      "actionResults",
      "actionsRoot",
      "agentTask",
      "agentTasksRoot",
      "artifactReadiness",
      "commandLifecycles",
      "commandLifecyclesRoot",
      "commandLogPath",
      "completedSteps",
      "currentCommandLifecycle",
      "currentStep",
      "privateInputsRoot",
      "promptContextSnapshot",
      "reportPath",
      "stepMachine",
      "stepRevision"
    ]) {
      assert.equal(Object.hasOwn(created, removedField), false, removedField);
    }
    for (const removedMethod of [
      "appendCommandLogEntry",
      "artifactExists",
      "deleteArtifact",
      "deleteArtifacts",
      "readActionResult",
      "readAgentTask",
      "readAgentTasks",
      "readArtifactReadiness",
      "readCommandLifecycle",
      "readCommandLifecycles",
      "readCommandLog",
      "readCurrentStep",
      "readCurrentAgentTask",
      "readStepState",
      "writeActionResult",
      "writeAgentTask",
      "writeCommandLifecycleEvent",
      "writeCurrentStep",
      "writeCurrentAgentTask",
      "writePrivateInput",
      "writeStepState"
    ]) {
      assert.equal(typeof store[removedMethod], "undefined", removedMethod);
    }
  });
});

test("plain session store resolves the selected active session through its managed alias", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createVibe64SessionStore({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: targetRoot
    });
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "selected-session"
    });

    assert.equal(await store.readCurrentSession(), null);
    await store.updateCurrentSession("selected-session");
    assert.equal((await store.readCurrentSession()).sessionId, "selected-session");
    await store.updateCurrentSession("");
    assert.equal(await store.readCurrentSession(), null);
  });
});

test("renewal quiescence is visible, open-counting, read-only, and explicitly reversible", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      projectSessionSourceRoot: targetRoot
    });
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "source"
    });
    await store.updateCurrentSession("source");

    const quiesced = await store.quiesceSessionForRenewal({
      quiescedAt: "2026-08-24T00:01:00.000Z",
      renewalId: "renewal-quiesce",
      sourceSessionId: "source"
    });
    assert.equal(quiesced.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal(quiesced.metadata.renewal_quiesced_id, "renewal-quiesce");
    assert.equal(quiesced.metadata.renewal_quiesced_at, "2026-08-24T00:01:00.000Z");
    assert.equal((await store.readSession("source")).status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal(await store.readStatus("source"), VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal((await store.readCurrentSession()).sessionId, "source");
    assert.deepEqual(
      (await store.listSessions({ statusGroup: "open" })).map((session) => session.sessionId),
      ["source"]
    );
    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      ["source"]
    );
    for (const operation of [
      () => store.mutateSession("source", async () => null),
      () => store.runSessionExclusive("source", "agent-write", async () => null),
      () => store.writeArtifact("source", "ordinary/value.txt", "no"),
      () => store.writeMetadataValue("source", "ordinary", "no"),
      () => store.writeStatus("source", VIBE64_SESSION_STATUS.ACTIVE)
    ]) {
      await assert.rejects(operation, {
        code: "vibe64_session_renewal_quiesced"
      });
    }
    assert.equal(
      (await store.quiesceSessionForRenewal({
        quiescedAt: "2026-08-24T00:02:00.000Z",
        renewalId: "renewal-quiesce",
        sourceSessionId: "source"
      })).metadata.renewal_quiesced_at,
      "2026-08-24T00:01:00.000Z"
    );
    await assert.rejects(
      () => store.quiesceSessionForRenewal({
        renewalId: "another-renewal",
        sourceSessionId: "source"
      }),
      { code: "vibe64_session_renewal_conflict" }
    );

    const restored = await store.restoreSessionAfterRenewalCancellation({
      renewalId: "renewal-quiesce",
      restoredAt: "2026-08-24T00:03:00.000Z",
      sourceSessionId: "source"
    });
    assert.equal(restored.status, VIBE64_SESSION_STATUS.ACTIVE);
    assert.equal(restored.metadata.renewal_restored_id, "renewal-quiesce");
    assert.equal(restored.metadata.renewal_restored_at, "2026-08-24T00:03:00.000Z");
    assert.equal(restored.metadata.renewal_quiesced_id, undefined);
    assert.equal(
      (await store.restoreSessionAfterRenewalCancellation({
        renewalId: "renewal-quiesce",
        restoredAt: "2026-08-24T00:04:00.000Z",
        sourceSessionId: "source"
      })).metadata.renewal_restored_at,
      "2026-08-24T00:03:00.000Z"
    );
  });
});

test("renewal quiescence repairs only its own status-first provenance barrier", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let interruptNextStatusWrite = true;
    const store = createStore(targetRoot, {
      async onRenewalQuiesceStep({ step }) {
        if (interruptNextStatusWrite && step === "status-written") {
          interruptNextStatusWrite = false;
          const error = new Error("Interrupted after quiesced status write");
          error.code = "simulated_quiesce_response_loss";
          throw error;
        }
      }
    });
    await store.createSession({ runtimeKind: "genesis", sessionId: "source" });
    await assert.rejects(
      () => store.quiesceSessionForRenewal({
        renewalId: "renewal-status-first",
        sourceSessionId: "source"
      }),
      { code: "simulated_quiesce_response_loss" }
    );
    const interrupted = await store.readSessionForRenewal("source");
    assert.equal(interrupted.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal(interrupted.metadata.renewal_quiesced_id, undefined);

    const recovered = await store.quiesceSessionForRenewal({
      renewalId: "renewal-status-first",
      sourceSessionId: "source"
    });
    assert.equal(recovered.metadata.renewal_quiesced_id, "renewal-status-first");
    assert.ok(recovered.metadata.renewal_quiesced_at);
    assert.equal(
      (await store.restoreSessionAfterRenewalCancellation({
        renewalId: "renewal-status-first",
        sourceSessionId: "source"
      })).status,
      VIBE64_SESSION_STATUS.ACTIVE
    );

    interruptNextStatusWrite = true;
    await store.createSession({ runtimeKind: "genesis", sessionId: "foreign" });
    await assert.rejects(
      () => store.quiesceSessionForRenewal({
        renewalId: "renewal-owner",
        sourceSessionId: "foreign"
      }),
      { code: "simulated_quiesce_response_loss" }
    );
    const foreignPaths = store.paths("foreign");
    await writeFile(
      path.join(foreignPaths.metadataRoot, "renewal_quiesced_id"),
      "another-renewal\n",
      "utf8"
    );
    await assert.rejects(
      () => store.quiesceSessionForRenewal({
        renewalId: "renewal-owner",
        sourceSessionId: "foreign"
      }),
      { code: "vibe64_session_renewal_conflict" }
    );
    assert.equal(
      (await store.readSessionForRenewal("foreign")).metadata.renewal_quiesced_id,
      "another-renewal"
    );
  });
});

test("renewal discovery includes ordinary predecessor candidates after restart", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "active" });
    await store.createSession({ runtimeKind: "genesis", sessionId: "blocked" });
    await store.writeStatus("blocked", VIBE64_SESSION_STATUS.BLOCKED);
    await store.createSession({ runtimeKind: "genesis", sessionId: "quiesced" });
    await store.quiesceSessionForRenewal({
      renewalId: "renewal-discovery",
      sourceSessionId: "quiesced"
    });
    await store.createRenewalPendingSession({
      actorId: "owner",
      confirmedAt: "2026-08-24T00:00:00.000Z",
      renewalId: "renewal-discovery",
      renewedFrom: "quiesced",
      runtimeKind: "genesis",
      sessionId: "successor"
    });

    const restarted = createStore(targetRoot);
    assert.deepEqual(
      (await restarted.listSessionsForRenewal()).map((session) => session.sessionId),
      ["active", "blocked", "quiesced", "successor"]
    );
  });
});

test("renewal successor creation ignores and removes incomplete unpublished renewal trees", async (t) => {
  const crashBoundaries = [
    {
      name: "directory only",
      prepare: async () => null
    },
    {
      name: "after manifest",
      prepare: async (stagingPath) => {
        await writeFile(path.join(stagingPath, "session.json"), `${JSON.stringify({
          createdAt: "2026-08-24T01:00:00.000Z",
          product: "vibe64",
          revision: 1,
          schemaVersion: 2,
          sessionId: "renewal-successor",
          updatedAt: "2026-08-24T01:00:00.000Z"
        }, null, 2)}\n`, "utf8");
      }
    },
    {
      name: "after status",
      prepare: async (stagingPath) => {
        await writeFile(path.join(stagingPath, "session.json"), `${JSON.stringify({
          createdAt: "2026-08-24T01:00:00.000Z",
          product: "vibe64",
          revision: 1,
          schemaVersion: 2,
          sessionId: "renewal-successor",
          updatedAt: "2026-08-24T01:00:00.000Z"
        }, null, 2)}\n`, "utf8");
        await writeFile(
          path.join(stagingPath, "status"),
          `${VIBE64_SESSION_STATUS.RENEWAL_PENDING}\n`,
          "utf8"
        );
      }
    },
    {
      name: "after renewal metadata",
      prepare: async (stagingPath) => {
        await writeFile(path.join(stagingPath, "session.json"), `${JSON.stringify({
          createdAt: "2026-08-24T01:00:00.000Z",
          product: "vibe64",
          revision: 1,
          schemaVersion: 2,
          sessionId: "renewal-successor",
          updatedAt: "2026-08-24T01:00:00.000Z"
        }, null, 2)}\n`, "utf8");
        await writeFile(
          path.join(stagingPath, "status"),
          `${VIBE64_SESSION_STATUS.RENEWAL_PENDING}\n`,
          "utf8"
        );
        await mkdir(path.join(stagingPath, "metadata"), { recursive: true });
        await writeFile(
          path.join(stagingPath, "metadata", "renewal_id"),
          "renewal-atomic\n",
          "utf8"
        );
      }
    }
  ];

  for (const crashBoundary of crashBoundaries) {
    await t.test(crashBoundary.name, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const store = createStore(targetRoot);
        await store.createSession({
          runtimeKind: "genesis",
          sessionId: "renewal-source"
        });
        await store.quiesceSessionForRenewal({
          renewalId: "renewal-atomic",
          sourceSessionId: "renewal-source"
        });
        const stagingPath = path.join(
          store.paths().activeSessionsRoot,
          ".creating",
          `renewal-successor.stale-${crashBoundary.name.replaceAll(" ", "-")}`
        );
        await mkdir(stagingPath, { recursive: true });
        await crashBoundary.prepare(stagingPath);

        const successor = await store.createRenewalPendingSession({
          actorDisplayName: "Ada",
          actorId: "ada-owner",
          confirmedAt: "2026-08-24T01:01:00.000Z",
          renewalId: "renewal-atomic",
          renewedFrom: "renewal-source",
          runtimeKind: "genesis",
          sessionId: "renewal-successor",
          startedAt: "2026-08-24T01:00:00.000Z"
        });

        assert.equal(successor.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
        assert.equal(successor.metadata.renewal_id, "renewal-atomic");
        await assert.rejects(
          () => store.readSession("renewal-successor"),
          { code: "vibe64_session_renewal_private" }
        );
        assert.deepEqual(
          (await store.listSessionsForRenewal()).map((session) => session.sessionId),
          ["renewal-source", "renewal-successor"]
        );
        await assert.rejects(() => access(stagingPath), { code: "ENOENT" });
      });
    });
  }
});

test("renewal records are private to explicit store APIs", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      projectSessionSourceRoot: targetRoot
    });
    const fixture = await createRenewalFixture(store);

    assert.equal(fixture.successor.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    assert.deepEqual(fixture.successor.metadata, {
      renewal_actor_display_name: "Ada",
      renewal_actor_id: "ada-owner",
      renewal_confirmed_at: "2026-08-24T01:01:00.000Z",
      renewal_id: fixture.renewalId,
      renewal_started_at: "2026-08-24T01:00:00.000Z",
      renewal_successor_created_at: fixture.successor.metadata.renewal_successor_created_at,
      renewed_from: fixture.sourceSessionId
    });
    assert.equal(
      (await store.readSessionForRenewal(fixture.successorSessionId)).status,
      VIBE64_SESSION_STATUS.RENEWAL_PENDING
    );
    assert.equal(
      await store.readStatusForRenewal(fixture.successorSessionId),
      VIBE64_SESSION_STATUS.RENEWAL_PENDING
    );
    assert.equal(
      await store.mutateSessionForRenewal(
        fixture.successorSessionId,
        async (sessionPaths) => {
          await store.writeArtifact(
            fixture.successorSessionId,
            "renewal/state.json",
            "private-state"
          );
          return sessionPaths.sessionId;
        }
      ),
      fixture.successorSessionId
    );
    assert.equal(
      await store.readArtifactForRenewal(
        fixture.successorSessionId,
        "renewal/state.json"
      ),
      "private-state"
    );
    await store.writeMetadataValueForRenewal(
      fixture.successorSessionId,
      "provider_seed",
      "ready"
    );
    assert.equal(
      (await store.readSessionForRenewal(fixture.successorSessionId)).metadata.provider_seed,
      "ready"
    );
    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      [fixture.sourceSessionId, fixture.successorSessionId]
    );
    assert.equal((await store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: fixture.renewalId,
      renewedFrom: fixture.sourceSessionId,
      runtimeKind: "genesis",
      sessionId: fixture.successorSessionId,
      startedAt: "2026-08-24T01:00:00.000Z"
    })).sessionId, fixture.successorSessionId);
    await assert.rejects(
      () => store.createRenewalPendingSession({
        actorId: "another-actor",
        confirmedAt: "2026-08-24T01:01:00.000Z",
        renewalId: fixture.renewalId,
        renewedFrom: fixture.sourceSessionId,
        runtimeKind: "genesis",
        sessionId: fixture.successorSessionId
      }),
      { code: "vibe64_session_renewal_already_prepared" }
    );
    await assert.rejects(
      () => store.createRenewalPendingSession({
        actorId: "ada-owner",
        confirmedAt: "2026-08-24T01:01:00.000Z",
        renewalId: "another-renewal",
        renewedFrom: fixture.sourceSessionId,
        runtimeKind: "genesis",
        sessionId: "another-successor"
      }),
      { code: "vibe64_session_renewal_predecessor_quiesced_elsewhere" }
    );

    const hiddenSetup = { turnId: "000001", requestId: "a".repeat(64) };
    const hiddenDelivery = { ...hiddenSetup, continuationMessageId: "message-1", engineId: "opencode", threadId: "thread-1" };
    for (const operation of [
      () => store.readSession(fixture.successorSessionId),
      // Every session-change announcement reads through this; a hidden successor's id, revision and status stay unannounced.
      () => store.readSessionChange(fixture.successorSessionId),
      () => store.readSessionSummary(fixture.successorSessionId),
      () => store.readAgentRunActivity(fixture.successorSessionId),
      () => store.readFirstUserMessage(fixture.successorSessionId),
      () => store.readConversationTail(fixture.successorSessionId),
      () => store.readIntegrationSetupRequest(fixture.successorSessionId, hiddenSetup.turnId),
      () => store.skipIntegrationSetupRequest(fixture.successorSessionId, hiddenSetup),
      () => store.completeIntegrationSetupRequest(fixture.successorSessionId, {
        ...hiddenSetup, configurationHash: "b".repeat(64), verifiedAt: "2026-08-24T01:02:00.000Z"
      }),
      () => store.claimIntegrationContinuation(fixture.successorSessionId, hiddenDelivery),
      () => store.acceptIntegrationContinuation(fixture.successorSessionId, hiddenDelivery),
      () => store.readSessionConversation(fixture.successorSessionId, "side-conversation"),
      () => store.listSessionConversations(fixture.successorSessionId),
      () => store.writeSessionConversation(fixture.successorSessionId, "side-conversation", { title: "Private" }),
      () => store.deleteSessionConversation(fixture.successorSessionId, "side-conversation"),
      () => store.writeJsonArtifact(fixture.successorSessionId, "test/value.json", { value: true }),
      () => store.readStatus(fixture.successorSessionId),
      () => store.updateCurrentSession(fixture.successorSessionId),
      () => store.readManifest(fixture.successorSessionId),
      () => store.readMetadata(fixture.successorSessionId),
      () => store.readMetadataValue(fixture.successorSessionId, "renewal_id"),
      () => store.readMetadataValues(fixture.successorSessionId, ["renewal_id"]),
      () => store.readSessionSourceDescriptor(fixture.successorSessionId),
      () => store.readArtifact(fixture.successorSessionId, "composer/draft.json"),
      () => store.readAgentRun(fixture.successorSessionId, "codex"),
      () => store.readAgentRuns(fixture.successorSessionId),
      () => store.readBackgroundTask(fixture.successorSessionId, "save-work"),
      () => store.readBackgroundTasks(fixture.successorSessionId),
      () => store.readConversationLog(fixture.successorSessionId),
      () => store.readConversationLogPage(fixture.successorSessionId),
      () => store.conversationMessageIdExists(fixture.successorSessionId, "message-1"),
      () => store.publishSessionArchive(fixture.successorSessionId),
      () => store.mutateSession(fixture.successorSessionId, async () => null),
      () => store.runSessionExclusive(fixture.successorSessionId, "agent-write", async () => null),
      () => store.writeMetadataValue(fixture.successorSessionId, "test", "value"),
      () => store.writeSessionLabel(fixture.successorSessionId, "Private"),
      () => store.deleteMetadataValue(fixture.successorSessionId, "test"),
      () => store.deleteMetadataValues(fixture.successorSessionId, ["test"]),
      () => store.writeArtifact(fixture.successorSessionId, "test/value.txt", "value"),
      () => store.writeAgentRunEvent(fixture.successorSessionId, "codex", {}),
      () => store.writeBackgroundTaskEvent(fixture.successorSessionId, "save-work", {}),
      () => store.writeConversationUserMessage(fixture.successorSessionId, { text: "Hello" }),
      () => store.writeConversationAssistantMessage(fixture.successorSessionId, { text: "Hello" }),
      () => store.upsertConversationAssistantMessage(fixture.successorSessionId, {
        text: "Hello",
        turnId: "000001"
      }),
      () => store.writeConversationCommentaryMessage(fixture.successorSessionId, { text: "Hello" }),
      () => store.writeConversationThinkingMessage(fixture.successorSessionId, { text: "Hello" }),
      () => store.writeConversationSystemMessage(fixture.successorSessionId, { text: "Hello" })
    ]) {
      await assert.rejects(operation, {
        code: "vibe64_session_renewal_private"
      });
    }
    assert.deepEqual(
      await store.runSessionExclusiveForRenewal(
        fixture.successorSessionId,
        "agent-write",
        async () => "renewal-locked"
      ),
      {
        acquired: true,
        value: "renewal-locked"
      }
    );
    for (const options of [
      {},
      { statusGroup: "all" },
      { statusGroup: "open" },
      { statusGroup: "archived" },
      { statuses: [VIBE64_SESSION_STATUS.RENEWAL_PENDING] }
    ]) {
      const sessions = await store.listSessions(options);
      assert.equal(
        sessions.some((session) => session.sessionId === fixture.successorSessionId),
        false
      );
      const summaries = await store.listSessionSummaries(options);
      assert.equal(
        summaries.some((session) => session.sessionId === fixture.successorSessionId),
        false
      );
    }
    await assert.rejects(
      () => store.createSession({
        runtimeKind: "genesis",
        sessionId: "ordinary-hidden-create",
        status: VIBE64_SESSION_STATUS.RENEWAL_PENDING
      }),
      { code: "vibe64_session_renewal_pending_creation_required" }
    );
    await assert.rejects(
      () => store.writeStatus(fixture.sourceSessionId, "renewing"),
      { code: "vibe64_invalid_session_status" }
    );
    await assert.rejects(
      () => store.writeStatus(fixture.successorSessionId, VIBE64_SESSION_STATUS.ACTIVE),
      { code: "vibe64_session_renewal_private" }
    );
  });
});

test("project renewal state stays mutable after the predecessor archive is committed", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createRenewalFixture(store);
    const initial = {
      renewalId: fixture.renewalId,
      revision: 7,
      sessionId: fixture.sourceSessionId,
      stage: "old_archiving"
    };
    await store.writeSessionRenewalStateRecord(fixture.sourceSessionId, initial);

    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    await store.prepareRenewalSessionArchive({
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    await store.activateRenewalSuccessor(fixture);
    await store.commitRenewalArchive(fixture);

    assert.equal(
      JSON.parse(await store.readSessionRenewalStateRecord(fixture.sourceSessionId)).revision,
      7
    );
    assert.deepEqual(
      await store.listSessionRenewalStateSessionIds(),
      [fixture.sourceSessionId]
    );
    await store.runSessionRenewalStateExclusive(fixture.sourceSessionId, async () => {
      await store.writeSessionRenewalStateRecord(fixture.sourceSessionId, {
        ...initial,
        revision: 8,
        stage: "successor_activating"
      });
    });
    assert.deepEqual(
      JSON.parse(await store.readSessionRenewalStateRecord(fixture.sourceSessionId)),
      {
        ...initial,
        revision: 8,
        stage: "successor_activating"
      }
    );
    assert.equal(
      await store.readArtifactForRenewal(fixture.sourceSessionId, "renewal/state.json"),
      ""
    );
  });
});

test("pending renewal creation requires an active predecessor and complete provenance", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "source"
    });
    const base = {
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "renewal-validation",
      renewedFrom: "source",
      runtimeKind: "genesis",
      sessionId: "successor"
    };

    await assert.rejects(
      () => store.createRenewalPendingSession({
        ...base,
        actorId: ""
      }),
      { code: "vibe64_session_renewal_actor_required" }
    );
    await assert.rejects(
      () => store.createRenewalPendingSession({
        ...base,
        confirmedAt: ""
      }),
      { code: "vibe64_session_renewal_confirmation_required" }
    );
    await assert.rejects(
      () => store.createRenewalPendingSession({
        ...base,
        renewalId: "bad id"
      }),
      { code: "vibe64_invalid_session_renewal_id" }
    );
    await assert.rejects(
      () => store.createRenewalPendingSession({
        ...base,
        sessionId: "source"
      }),
      { code: "vibe64_session_renewal_same_session" }
    );
    await store.writeStatus("source", VIBE64_SESSION_STATUS.BLOCKED);
    await assert.rejects(
      () => store.createRenewalPendingSession(base),
      { code: "vibe64_session_renewal_source_not_quiesced" }
    );
  });
});

test("a renewal handoff acts only as the renewal record's actor, never as one planted in session metadata", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      projectSessionSourceRoot: targetRoot
    });
    const fixture = await createRenewalFixture(store);
    const handoff = {
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    };
    // The successor's metadata is session-writable: a session names someone else.
    await store.writeMetadataValueForRenewal(fixture.successorSessionId, "renewal_actor_id", "mallory");
    await store.writeMetadataValueForRenewal(fixture.successorSessionId, "renewal_actor_display_name", "Mallory");

    await assert.rejects(
      () => store.transitionRenewalSuccessor(handoff),
      { code: "vibe64_session_renewal_actor_required" }
    );
    const refused = await store.readSessionForRenewal(fixture.successorSessionId);
    assert.equal(refused.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    assert.equal(refused.metadata.renewal_handover_delivered_at, undefined);
    assert.equal(
      (await store.readSessionForRenewal(fixture.sourceSessionId)).status,
      VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
    );

    await store.transitionRenewalSuccessor({
      ...handoff,
      actorDisplayName: "Ada",
      actorId: "ada-owner"
    });
    const successor = await store.readSessionForRenewal(fixture.successorSessionId);
    assert.equal(successor.metadata.renewal_actor_id, "ada-owner");
    assert.equal(successor.metadata.renewal_actor_display_name, "Ada");
    assert.equal(successor.metadata.renewal_handover_delivered_at, "2026-08-24T01:03:00.000Z");
  });
});

test("renewal handoff and private preparation preserve the predecessor projection until commit", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      projectSessionSourceRoot: targetRoot
    });
    const fixture = await createRenewalFixture(store);
    await store.updateCurrentSession(fixture.sourceSessionId);

    await assert.rejects(
      () => store.transitionRenewalSuccessor({
        actorDisplayName: "Ada",
        actorId: "ada-owner",
        renewalId: fixture.renewalId,
        sourceSessionId: fixture.sourceSessionId,
        successorSessionId: fixture.successorSessionId
      }),
      { code: "vibe64_session_renewal_handover_required" }
    );
    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewedAt: "2026-08-24T01:04:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });

    const source = await store.readSessionForRenewal(fixture.sourceSessionId);
    const successor = await store.readSessionForRenewal(fixture.successorSessionId);
    assert.equal(source.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal(successor.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    assert.equal(source.metadata.renewed_to, undefined);
    assert.equal(successor.metadata.renewed_from, fixture.sourceSessionId);
    assert.equal(
      successor.metadata.renewal_handover_delivered_at,
      "2026-08-24T01:03:00.000Z"
    );
    assert.equal(source.metadata.renewal_actor_id, undefined);
    assert.equal(source.metadata.renewal_acknowledged_at, undefined);
    assert.equal(source.metadata.renewed_at, undefined);
    assert.equal((await store.readSession(fixture.sourceSessionId)).sessionId, fixture.sourceSessionId);
    await assert.rejects(
      () => store.activateRenewalSuccessor({
        renewalId: fixture.renewalId,
        sourceSessionId: fixture.sourceSessionId,
        successorSessionId: fixture.successorSessionId
      }),
      { code: "vibe64_session_renewal_prepared_archive_required" }
    );
    assert.equal(await store.readStatus(fixture.sourceSessionId), VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      [fixture.sourceSessionId, fixture.successorSessionId]
    );
    assert.deepEqual(
      (await store.listSessions({ statusGroup: "open" })).map((session) => session.sessionId),
      [fixture.sourceSessionId]
    );
    assert.equal((await store.readCurrentSession()).sessionId, fixture.sourceSessionId);

    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T02:03:00.000Z",
      renewedAt: "2026-08-24T02:04:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    assert.equal(
      (await store.readSessionForRenewal(fixture.sourceSessionId)).status,
      VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
    );
    assert.equal(
      (await store.readSessionForRenewal(fixture.successorSessionId)).metadata.renewed_at,
      "2026-08-24T01:04:00.000Z"
    );
    const prepared = await store.prepareRenewalSessionArchive(fixture);
    assert.equal(prepared.index.metadata.renewed_to, fixture.successorSessionId);
    await store.activateRenewalSuccessor(fixture);
    assert.equal(
      (await store.readSession(fixture.sourceSessionId)).status,
      VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
    );
    assert.equal(
      (await store.readSessionForRenewal(fixture.successorSessionId)).status,
      VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING
    );
    assert.deepEqual(
      (await store.listSessions({ statusGroup: "open" })).map((session) => session.sessionId),
      [fixture.sourceSessionId]
    );
    assert.equal((await store.readCurrentSession()).sessionId, fixture.sourceSessionId);
    await store.rollbackRenewalSuccessorActivation(fixture);
    assert.equal((await store.restoreRenewalClosingSession(fixture)).restored, true);
    await store.removeRenewalPendingSession({
      renewalId: fixture.renewalId,
      sessionId: fixture.successorSessionId
    });
    await store.restoreSessionAfterRenewalCancellation(fixture);
    assert.equal((await store.readSession(fixture.sourceSessionId)).status, VIBE64_SESSION_STATUS.ACTIVE);
    assert.equal((await store.readCurrentSession()).sessionId, fixture.sourceSessionId);
  });
});

test("renewal handoff can complete after delivery without a model acknowledgement", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, {
      projectSessionSourceRoot: targetRoot
    });
    const fixture = await createRenewalFixture(store);

    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      handoverDeliveredAt: "2026-08-24T01:03:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });

    const successor = await store.readSessionForRenewal(fixture.successorSessionId);
    assert.equal(
      successor.metadata.renewal_handover_delivered_at,
      "2026-08-24T01:03:00.000Z"
    );
    assert.equal(successor.metadata.renewal_acknowledged_at, undefined);
  });
});

test("renewal archive commit resumes every reachable closing-tree interruption", async (t) => {
  const metadataNames = [
    "renewal_acknowledged_at",
    "renewal_actor_display_name",
    "renewal_actor_id",
    "renewal_archived_at",
    "renewal_confirmed_at",
    "renewal_handover_delivered_at",
    "renewal_id",
    "renewal_started_at",
    "renewal_successor_created_at",
    "renewed_at",
    "renewed_to",
    "renewal_selected_before_archive"
  ];
  const scenarios = [
    { name: "after closing rename", step: "closing-renamed" },
    ...metadataNames.map((metadataName) => ({
      metadataName,
      name: `after ${metadataName} write`,
      step: "closing-metadata-written"
    })),
    { name: "after archived status write", step: "closing-status-written" }
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        let interrupted = false;
        const store = createStore(targetRoot, {
          onRenewalArchiveCommitStep(input = {}) {
            if (
              !interrupted &&
              input.step === scenario.step &&
              (!scenario.metadataName || input.metadataName === scenario.metadataName)
            ) {
              interrupted = true;
              const error = new Error(`Interrupted ${scenario.name}`);
              error.code = "simulated_renewal_archive_commit_interruption";
              throw error;
            }
          },
          projectSessionSourceRoot: targetRoot
        });
        const fixture = await createRenewalFixture(store);
        await store.updateCurrentSession(fixture.sourceSessionId);
        await store.transitionRenewalSuccessor({
          actorDisplayName: "Ada",
          actorId: "ada-owner",
          acknowledgedAt: "2026-08-24T01:03:00.000Z",
          renewedAt: "2026-08-24T01:04:00.000Z",
          renewalId: fixture.renewalId,
          sourceSessionId: fixture.sourceSessionId,
          successorSessionId: fixture.successorSessionId
        });
        await store.prepareRenewalSessionArchive(fixture);
        await store.activateRenewalSuccessor(fixture);
        await store.finalizeRenewalCurrentSession(fixture);

        await assert.rejects(
          () => store.commitRenewalArchive(fixture),
          { code: "simulated_renewal_archive_commit_interruption" }
        );
        assert.equal(interrupted, true);
        const interruptedPredecessor = await store.readSessionForRenewal(
          fixture.sourceSessionId
        );
        assert.equal(
          interruptedPredecessor.status,
          scenario.step === "closing-status-written"
            ? VIBE64_SESSION_STATUS.ARCHIVED
            : VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
        );
        const sourcePaths = store.paths(fixture.sourceSessionId);
        const closingRoot = path.join(
          sourcePaths.closingSessionsRoot,
          fixture.sourceSessionId
        );
        await assert.rejects(access(sourcePaths.manifestPath), { code: "ENOENT" });
        await access(path.join(closingRoot, "session.json"));

        const published = await store.commitRenewalArchive(fixture);
        assert.equal(published.sessionId, fixture.sourceSessionId);
        await store.commitRenewalSuccessor({
          committedAt: "2026-08-24T01:06:00.000Z",
          ...fixture
        });
        await store.commitRenewalCurrentSession(fixture);
        await store.finalizeRenewalArchiveCommit(fixture);

        assert.equal(
          (await store.readSessionForRenewal(fixture.sourceSessionId)).archived,
          true
        );
        assert.equal(
          (await store.readCurrentSession()).sessionId,
          fixture.successorSessionId
        );
        await assert.rejects(access(closingRoot), { code: "ENOENT" });
        await assert.rejects(access(path.join(
          sourcePaths.archivedSessionsRoot,
          ".renewals",
          fixture.sourceSessionId
        )), { code: "ENOENT" });
        await assert.rejects(access(path.join(
          sourcePaths.archivedSessionsRoot,
          ".renewals",
          ".publishing",
          fixture.sourceSessionId
        )), { code: "ENOENT" });
      });
    });
  }
});

test("renewal restoration is idempotent before any private archive exists", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createRenewalFixture(store);
    const restored = await store.restoreRenewalClosingSession(fixture);
    assert.equal(restored.restored, false);
    assert.equal(restored.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal((await store.readSession(fixture.sourceSessionId)).sessionId, fixture.sourceSessionId);
  });
});

test("pending renewal removal is exact, private, and idempotent", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createRenewalFixture(store);

    await assert.rejects(
      () => store.removeRenewalPendingSession({
        renewalId: "another-renewal",
        sessionId: fixture.successorSessionId
      }),
      { code: "vibe64_session_renewal_transition_invalid" }
    );
    const removed = await store.removeRenewalPendingSession({
      renewalId: fixture.renewalId,
      sessionId: fixture.successorSessionId
    });
    assert.deepEqual(removed, {
      removed: true,
      renewalId: fixture.renewalId,
      sessionId: fixture.successorSessionId
    });
    await assert.rejects(
      () => store.readSessionForRenewal(fixture.successorSessionId),
      { code: "vibe64_session_not_found" }
    );
    assert.deepEqual(await store.removeRenewalPendingSession({
      renewalId: fixture.renewalId,
      sessionId: fixture.successorSessionId
    }), {
      removed: false,
      renewalId: fixture.renewalId,
      sessionId: fixture.successorSessionId
    });
    await assert.rejects(
      () => store.removeRenewalPendingSession({
        renewalId: fixture.renewalId,
        sessionId: fixture.sourceSessionId
      }),
      { code: "vibe64_session_renewal_transition_invalid" }
    );
  });
});

test("activation rollback clears a partially written preparation marker", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createRenewalFixture(store);
    await store.writeMetadataValueForRenewal(
      fixture.successorSessionId,
      "renewal_activation_prepared_at",
      "2026-08-24T01:02:00.000Z"
    );

    const restored = await store.rollbackRenewalSuccessorActivation({
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });

    assert.equal(restored.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    assert.equal(restored.metadata.renewal_activation_prepared_at, undefined);
    await assert.rejects(
      () => store.readSession(fixture.successorSessionId),
      { code: "vibe64_session_renewal_private" }
    );
  });
});

test("renewal refuses an activating successor without its proof, a second commit with another marker, and removing an archived predecessor as a pending successor", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot, { projectSessionSourceRoot: targetRoot });
    const fixture = await createRenewalFixture(store);
    await store.updateCurrentSession(fixture.sourceSessionId);
    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewedAt: "2026-08-24T01:04:00.000Z",
      ...fixture
    });
    await store.prepareRenewalSessionArchive(fixture);
    await store.activateRenewalSuccessor(fixture);
    // An activating successor whose proof was lost is not taken as prepared.
    await store.writeMetadataValueForRenewal(fixture.successorSessionId, "renewal_activation_prepared_at", "");
    await assert.rejects(
      () => store.activateRenewalSuccessor(fixture),
      { code: "vibe64_session_renewal_activation_proof_missing" }
    );
    await store.writeMetadataValueForRenewal(fixture.successorSessionId, "renewal_activation_prepared_at", "2026-08-24T01:05:00.000Z");
    await store.finalizeRenewalCurrentSession(fixture);
    await store.commitRenewalArchive(fixture);
    const committedAt = "2026-08-24T01:06:00.000Z";
    await store.commitRenewalSuccessor({ committedAt, ...fixture });
    assert.equal((await store.commitRenewalSuccessor({ committedAt, ...fixture })).status, VIBE64_SESSION_STATUS.ACTIVE);
    await assert.rejects(
      () => store.commitRenewalSuccessor({ committedAt: "2026-08-24T02:06:00.000Z", ...fixture }),
      { code: "vibe64_session_renewal_commit_marker_mismatch" }
    );
    await store.commitRenewalCurrentSession(fixture);
    await store.finalizeRenewalArchiveCommit(fixture);
    await assert.rejects(
      () => store.removeRenewalPendingSession({ renewalId: fixture.renewalId, sessionId: fixture.sourceSessionId }),
      { code: "vibe64_session_renewal_archived_successor_removal" }
    );
    assert.equal((await store.readSessionForRenewal(fixture.sourceSessionId)).archived, true);
  });
});

// These helpers read each temporary chat's record as conversation.json in its own folder, where upgrades ordered before
// 20261203-trusted-records find it; a store that keeps it with the session's trusted records would hide every chat.
test("the upgrade helpers that read chats' records in their former place refuse a store that keeps them with the trusted records", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const temporaryRoot = path.join(path.dirname(targetRoot), "upgrade-scratch");
    await mkdir(temporaryRoot, { recursive: true });
    await store.createSession({ runtimeKind: "genesis", sessionId: "chats" });
    await store.writeSessionConversation("chats", "temporary-1", { title: "Repair" });
    assert.ok(store.paths("chats").trustedRecordsRoot, "this store keeps each chat's record in the editor's private state");
    const logRoot = path.join(store.paths("chats").conversationsRoot, "temporary-1", "conversation-log");
    await mkdir(logRoot, { recursive: true });
    await writeFile(path.join(logRoot, "transcript.json"),
      `${JSON.stringify(legacyTranscriptJson({ metadata: {}, rewound: [], turns: new Map() }))}\n`);
    const formerPlace = /former place/u;
    await assert.rejects(() => store.prepareTemporaryConversationRemoval({ select: () => [], temporaryRoot }), formerPlace);
    await assert.rejects(() => store.prepareConversationMessageDataUpgrade({ temporaryRoot, transform: () => [] }), formerPlace);

    await store.writeStatus("chats", VIBE64_SESSION_STATUS.ARCHIVED);
    await store.publishSessionArchive("chats");
    const copy = path.join(temporaryRoot, "copies", "chats.tar.gz");
    await mkdir(path.dirname(copy), { recursive: true });
    await copyFile(path.join(store.paths().archivedSessionsRoot, "chats.tar.gz"), copy);
    await assert.rejects(() => store.readArchivedConversations({ archivePath: copy, temporaryRoot }), formerPlace);
  });
});

test("renewed session archives retain bounded handoff provenance", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createRenewalFixture(store);
    await store.writeMetadataValueForRenewal(
      fixture.sourceSessionId,
      "private_not_indexed",
      "do not list"
    );
    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewedAt: "2026-08-24T01:04:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    await store.writeMetadataValueForRenewal(
      fixture.sourceSessionId,
      "renewal_archived_at",
      "2026-08-24T01:06:00.000Z"
    );
    const prepared = await store.prepareRenewalSessionArchive({
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      [fixture.sourceSessionId, fixture.successorSessionId]
    );
    await commitPreparedRenewal(store, fixture);

    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      [fixture.successorSessionId]
    );
    await store.writeMetadataValueForRenewal(
      fixture.successorSessionId,
      "renewal_finalized_at",
      "2026-08-24T01:07:00.000Z"
    );
    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      [fixture.successorSessionId]
    );

    const archived = await store.listSessionSummaries({ statusGroup: "archived" });
    assert.equal(archived.length, 1);
    assert.equal(archived[0].sessionId, fixture.sourceSessionId);
    assert.deepEqual(archived[0].metadata, {
      renewal_acknowledged_at: "2026-08-24T01:03:00.000Z",
      renewal_actor_display_name: "Ada",
      renewal_actor_id: "ada-owner",
      renewal_archived_at: prepared.index.metadata.renewal_archived_at,
      renewal_confirmed_at: "2026-08-24T01:01:00.000Z",
      renewal_handover_delivered_at: "2026-08-24T01:03:00.000Z",
      renewal_id: fixture.renewalId,
      renewal_quiesced_at: "2026-08-24T01:00:30.000Z",
      renewal_quiesced_id: fixture.renewalId,
      renewal_started_at: "2026-08-24T01:00:00.000Z",
      renewal_successor_created_at: archived[0].metadata.renewal_successor_created_at,
      renewed_at: "2026-08-24T01:04:00.000Z",
      renewed_to: fixture.successorSessionId
    });
    assert.equal(Object.hasOwn(archived[0].metadata, "private_not_indexed"), false);
    assert.equal((await store.readSession(fixture.sourceSessionId)).archived, true);
  });
});

test("a renewal successor can later be archived and retain its predecessor link", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createRenewalFixture(store);
    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewedAt: "2026-08-24T01:04:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    await store.prepareRenewalSessionArchive({
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    await commitPreparedRenewal(store, fixture);
    await store.writeMetadataValueForRenewal(
      fixture.successorSessionId,
      "renewal_finalized_at",
      "2026-08-24T01:06:00.000Z"
    );
    await store.writeMetadataValue(
      fixture.successorSessionId,
      "agent_renewal_seed_turn_id",
      "private-turn"
    );
    await store.writeStatus(fixture.successorSessionId, VIBE64_SESSION_STATUS.ARCHIVED);

    await store.publishSessionArchive(fixture.successorSessionId);

    const successor = (await store.listSessionSummaries({ statusGroup: "archived" }))
      .find((session) => session.sessionId === fixture.successorSessionId);
    assert.equal(successor.metadata.renewal_id, fixture.renewalId);
    assert.equal(successor.metadata.renewal_finalized_at, "2026-08-24T01:06:00.000Z");
    assert.equal(successor.metadata.renewed_from, fixture.sourceSessionId);
    assert.equal(successor.metadata.renewed_to, undefined);
    assert.equal(Object.hasOwn(successor.metadata, "agent_renewal_seed_turn_id"), false);
  });
});

test("a finalized successor can renew again but an unfinished successor cannot", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const first = await createRenewalFixture(store, {
      renewalId: "renewal-generation-1",
      sourceSessionId: "generation-1",
      successorSessionId: "generation-2"
    });
    await store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewedAt: "2026-08-24T01:04:00.000Z",
      renewalId: first.renewalId,
      sourceSessionId: first.sourceSessionId,
      successorSessionId: first.successorSessionId
    });
    await store.prepareRenewalSessionArchive({
      renewalId: first.renewalId,
      sourceSessionId: first.sourceSessionId,
      successorSessionId: first.successorSessionId
    });
    await commitPreparedRenewal(store, first);
    await assert.rejects(
      () => store.quiesceSessionForRenewal({
        quiescedAt: "2026-08-24T02:00:30.000Z",
        renewalId: "renewal-generation-2",
        sourceSessionId: first.successorSessionId
      }),
      { code: "vibe64_session_renewal_source_not_active" }
    );
    await store.writeMetadataValueForRenewal(
      first.successorSessionId,
      "renewal_finalized_at",
      "2026-08-24T01:06:00.000Z"
    );
    await store.quiesceSessionForRenewal({
      quiescedAt: "2026-08-24T02:00:30.000Z",
      renewalId: "renewal-generation-2",
      sourceSessionId: first.successorSessionId
    });

    const second = await store.createRenewalPendingSession({
      actorDisplayName: "Bea",
      actorId: "bea-owner",
      confirmedAt: "2026-08-24T02:01:00.000Z",
      renewalId: "renewal-generation-2",
      renewedFrom: first.successorSessionId,
      runtimeKind: "genesis",
      sessionId: "generation-3",
      startedAt: "2026-08-24T02:00:00.000Z"
    });

    await store.transitionRenewalSuccessor({
      actorDisplayName: "Bea",
      actorId: "bea-owner",
      acknowledgedAt: "2026-08-24T02:03:00.000Z",
      renewedAt: "2026-08-24T02:04:00.000Z",
      renewalId: "renewal-generation-2",
      sourceSessionId: first.successorSessionId,
      successorSessionId: second.sessionId
    });

    const middle = await store.readSessionForRenewal(first.successorSessionId);
    assert.equal(middle.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal(middle.metadata.renewal_id, first.renewalId);
    assert.equal(middle.metadata.renewal_finalized_at, "2026-08-24T01:06:00.000Z");
    assert.equal(middle.metadata.renewed_at, "2026-08-24T01:04:00.000Z");
    assert.equal(middle.metadata.renewed_from, first.sourceSessionId);
    assert.equal(middle.metadata.renewed_to, undefined);

    const secondPrepared = await store.prepareRenewalSessionArchive({
      renewalId: "renewal-generation-2",
      sourceSessionId: first.successorSessionId,
      successorSessionId: second.sessionId
    });
    assert.equal(secondPrepared.index.metadata.renewal_id, "renewal-generation-2");
    assert.equal(secondPrepared.index.metadata.renewed_to, second.sessionId);
    await commitPreparedRenewal(store, {
      renewalId: "renewal-generation-2",
      sourceSessionId: first.successorSessionId,
      successorSessionId: second.sessionId
    }, {
      committedAt: "2026-08-24T02:06:00.000Z"
    });
    await store.writeMetadataValueForRenewal(
      second.sessionId,
      "renewal_finalized_at",
      "2026-08-24T02:06:00.000Z"
    );

    const archivedMiddle = (await store.listSessionSummaries({ statusGroup: "archived" }))
      .find((session) => session.sessionId === first.successorSessionId);
    assert.equal(archivedMiddle.metadata.renewal_id, "renewal-generation-2");
    assert.equal(archivedMiddle.metadata.renewed_from, first.sourceSessionId);
    assert.equal(archivedMiddle.metadata.renewed_to, second.sessionId);
    assert.deepEqual(
      (await store.listSessionsForRenewal()).map((session) => session.sessionId),
      [second.sessionId]
    );
  });
});

test("plain session store keeps generic artifacts without workflow readiness state", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "artifacts"
    });

    await store.writeArtifact("artifacts", "composer/draft.json", "draft");

    assert.equal(await store.readArtifact("artifacts", "composer/draft.json"), "draft");
    assert.equal(Object.hasOwn(await store.readSession("artifacts"), "artifactReadiness"), false);
  });
});

test("plain session store serializes metadata mutations", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "metadata"
    });

    await Promise.all([
      store.writeMetadataValue("metadata", "first", "one"),
      store.writeMetadataValue("metadata", "second", "two")
    ]);
    const session = await store.readSession("metadata");

    assert.equal(session.metadata.first, "one");
    assert.equal(session.metadata.second, "two");
    assert.equal(session.revision, 3);
  });
});

test("plain session store persists paged conversation messages", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "conversation"
    });
    const attachments = [{
      fileName: "screenshot.png",
      size: 2048
    }];
    await store.writeConversationUserMessage("conversation", {
      attachments,
      text: "Add search."
    });
    await store.writeConversationAssistantMessage("conversation", {
      text: "I’ll add it."
    });

    const page = await store.readConversationLogPage("conversation", {
      limit: 10
    });
    assert.equal(page.conversationLog.length, 1);
    assert.equal(page.conversationLog[0].user.text, "Add search.");
    assert.deepEqual(page.conversationLog[0].user.attachments, attachments);
    assert.equal(page.conversationLog[0].assistant.text, "I’ll add it.");
    assert.equal(page.pagination.hasMoreBefore, false);

    const reloadedConversation = await createStore(targetRoot).readConversationLog("conversation");
    assert.deepEqual(reloadedConversation[0].user.attachments, attachments);
  });
});

test("integration configuration cards restore from persisted conversation text after reopening the store", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    for (const sessionId of ["integration-request", "another-session"]) {
      await store.createSession({ runtimeKind: "genesis", sessionId });
    }
    const userTurn = await store.writeConversationUserMessage("integration-request", { text: "Add our mailbox." });
    const request = {
      messageId: "saved-integration-request",
      text: 'Configure the business mailbox.\n\n```vibe64-integration\n{"integrationId":"gmail-business"}\n```'
    };
    await store.writeConversationAssistantMessage("integration-request", request);
    const reopened = createStore(targetRoot);
    await reopened.writeConversationAssistantMessage("integration-request", request);
    const page = await reopened.readConversationLogPage("integration-request", { limit: 10 });
    assert.equal(page.conversationLog.length, 1);
    assert.equal(page.conversationLog[0].turnId, userTurn.turnId);
    assert.deepEqual(parseIntegrationSetupRequest(page.conversationLog[0].assistant), {
      integrationId: "gmail-business", text: "Configure the business mailbox."
    });
    assert.deepEqual(await reopened.readConversationLog("another-session"), []);
  });
});

test("rewound integration requests cannot resume from an old browser tab", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "rewound-setup" });
    await store.writeConversationUserMessage("rewound-setup", { text: "Configure mail." });
    const turn = await store.writeConversationAssistantMessage("rewound-setup", {
      text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
    });
    const selection = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
    assert.equal((await store.readIntegrationSetupRequest("rewound-setup", turn.turnId)).outcome, "pending");
    await markHistoricalConversationRewound(store, "rewound-setup", [turn.turnId]);
    const reopened = createStore(targetRoot);
    assert.equal(await reopened.readIntegrationSetupRequest("rewound-setup", turn.turnId), null);
    await assert.rejects(reopened.skipIntegrationSetupRequest("rewound-setup", selection),
      { code: "vibe64_integration_setup_request_changed" });
    assert.deepEqual(await reopened.readConversationLog("rewound-setup"), []);
  });
});

test("integration setup skip survives reopening, concurrent decisions and archive", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "setup-skip" });
    await store.writeConversationUserMessage("setup-skip", { text: "Configure mail." });
    const turn = await store.writeConversationAssistantMessage("setup-skip", {
      text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
    });
    assert.equal(turn.integrationSetup.outcome, "pending");
    const selection = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
    const decisions = await Promise.all([
      store.skipIntegrationSetupRequest("setup-skip", selection),
      createStore(targetRoot).skipIntegrationSetupRequest("setup-skip", selection)
    ]);
    for (const decision of decisions) assert.equal(decision.outcome, "skipped");
    const reopened = createStore(targetRoot);
    const restored = await reopened.readConversationLog("setup-skip");
    assert.equal(restored.length, 1);
    assert.equal(restored[0].integrationSetup.outcome, "skipped");
    assert.equal(restored[0].assistant.text, turn.assistant.text);
    await reopened.writeStatus("setup-skip", VIBE64_SESSION_STATUS.ARCHIVED);
    await reopened.publishSessionArchive("setup-skip");
    assert.equal((await reopened.readConversationLog("setup-skip"))[0].integrationSetup.outcome, "skipped");
    await assert.rejects(reopened.skipIntegrationSetupRequest("setup-skip", selection), { code: "vibe64_session_archived" });
  });
});

test("integration setup skip rejects stale, missing and cross-session requests", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    for (const sessionId of ["setup-skip", "other-setup"]) {
      await store.createSession({ runtimeKind: "genesis", sessionId });
      await store.writeConversationUserMessage(sessionId, { text: "Configure mail." });
    }
    const text = 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```';
    const turn = await store.writeConversationAssistantMessage("setup-skip", { text });
    const selection = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
    await assert.rejects(store.skipIntegrationSetupRequest("other-setup", selection),
      { code: "vibe64_integration_setup_request_changed" });
    await assert.rejects(store.skipIntegrationSetupRequest("setup-skip", { ...selection, turnId: "../../outside" }),
      { code: "vibe64_invalid_integration_setup_request" });
    await assert.rejects(store.skipIntegrationSetupRequest("setup-skip", { ...selection, requestId: [selection.requestId] }),
      { code: "vibe64_invalid_integration_setup_request" });
    await store.skipIntegrationSetupRequest("setup-skip", selection);
    await store.upsertConversationAssistantMessage("setup-skip", { turnId: turn.turnId, text: text.replace("Configure mail.", "Use the changed mail configuration.") });
    const changed = (await store.readConversationLog("setup-skip"))[0].integrationSetup;
    assert.equal(changed.outcome, "pending");
    assert.notEqual(changed.requestId, selection.requestId);
    await assert.rejects(store.skipIntegrationSetupRequest("setup-skip", selection),
      { code: "vibe64_integration_setup_request_changed" });
    await store.writeConversationUserMessage("setup-skip", { text: "Connect the same provider again." });
    const next = await store.writeConversationAssistantMessage("setup-skip", { text });
    assert.equal(next.integrationSetup.outcome, "pending");
    assert.notEqual(next.turnId, turn.turnId);
    await store.upsertConversationAssistantMessage("setup-skip", { turnId: turn.turnId, text: "There is no setup request now." });
    assert.equal((await store.readConversationLog("setup-skip"))[0].integrationSetup, undefined);
    await assert.rejects(store.skipIntegrationSetupRequest("setup-skip", { turnId: turn.turnId, requestId: changed.requestId }),
      { code: "vibe64_integration_setup_request_changed" });
  });
});

test("integration setup completion survives retry, reopening and archive with one continuation identity", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "setup-complete" });
    await store.writeConversationUserMessage("setup-complete", { text: "Configure mail." });
    const turn = await store.writeConversationAssistantMessage("setup-complete", {
      text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
    });
    const selection = {
      turnId: turn.turnId, requestId: turn.integrationSetup.requestId,
      configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00.000Z"
    };
    const results = await Promise.all([
      store.completeIntegrationSetupRequest("setup-complete", selection),
      createStore(targetRoot).completeIntegrationSetupRequest("setup-complete", selection)
    ]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(results[0].outcome, "completed");
    assert.match(results[0].continuationMessageId, /^[a-f0-9-]{36}$/u);
    const reopened = createStore(targetRoot);
    assert.deepEqual((await reopened.readConversationLog("setup-complete"))[0].integrationSetup, results[0]);
    assert.deepEqual(await reopened.skipIntegrationSetupRequest("setup-complete", selection), results[0]);
    await assert.rejects(reopened.completeIntegrationSetupRequest("setup-complete", {
      ...selection, configurationHash: "b".repeat(64)
    }), { code: "vibe64_integration_setup_configuration_changed" });
    // Recording completion neither creates a human message nor invokes an assistant.
    assert.equal((await reopened.readConversationLog("setup-complete")).length, 1);
    await reopened.writeStatus("setup-complete", VIBE64_SESSION_STATUS.ARCHIVED);
    await reopened.publishSessionArchive("setup-complete");
    assert.deepEqual((await reopened.readConversationLog("setup-complete"))[0].integrationSetup, results[0]);
    await assert.rejects(reopened.completeIntegrationSetupRequest("setup-complete", selection), { code: "vibe64_session_archived" });
  });
});

test("integration continuation has one durable claim and preserves uncertain delivery across reopening", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const sessionId = "setup-delivery";
    await store.createSession({ runtimeKind: "genesis", sessionId });
    await store.writeConversationUserMessage(sessionId, { text: "Configure mail." });
    const turn = await store.writeConversationAssistantMessage(sessionId, {
      text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
    });
    const selection = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
    const completed = await store.completeIntegrationSetupRequest(sessionId, {
      ...selection, configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00.000Z"
    });
    const delivery = {
      ...selection, continuationMessageId: completed.continuationMessageId,
      engineId: "opencode", threadId: "original-native-thread"
    };
    await assert.rejects(store.acceptIntegrationContinuation(sessionId, delivery),
      { code: "vibe64_integration_continuation_not_claimed" });
    const claims = await Promise.all([
      store.claimIntegrationContinuation(sessionId, delivery),
      createStore(targetRoot).claimIntegrationContinuation(sessionId, delivery)
    ]);
    assert.equal(claims.filter((claim) => claim.changed).length, 1);
    assert.deepEqual(claims[0].integrationSetup, claims[1].integrationSetup);
    const reopened = createStore(targetRoot);
    const uncertain = await reopened.claimIntegrationContinuation(sessionId, delivery);
    assert.equal(uncertain.changed, false);
    assert.equal(uncertain.integrationSetup.continuation.status, "sending");
    for (const operation of ["claimIntegrationContinuation", "acceptIntegrationContinuation"]) {
      await assert.rejects(reopened[operation](sessionId, { ...delivery, threadId: "another-thread" }),
        { code: "vibe64_integration_continuation_thread_changed" });
      await assert.rejects(reopened[operation](sessionId, { ...delivery, continuationMessageId: "another-message" }),
        { code: "vibe64_integration_completion_changed" });
    }
    const accepted = await reopened.acceptIntegrationContinuation(sessionId, delivery);
    assert.equal(accepted.changed, true);
    assert.equal(accepted.integrationSetup.continuation.status, "accepted");
    assert.equal((await reopened.acceptIntegrationContinuation(sessionId, delivery)).changed, false);
    assert.equal((await reopened.claimIntegrationContinuation(sessionId, delivery)).changed, false);
    assert.deepEqual(await createStore(targetRoot).readIntegrationSetupRequest(sessionId, turn.turnId), accepted.integrationSetup);
    assert.equal((await reopened.readConversationLog(sessionId)).length, 1);
  });
});

test("integration setup completion cannot replace Skip or complete a changed request", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "setup-complete" });
    await store.writeConversationUserMessage("setup-complete", { text: "Configure mail." });
    const text = 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```';
    const turn = await store.writeConversationAssistantMessage("setup-complete", { text });
    const selection = {
      turnId: turn.turnId, requestId: turn.integrationSetup.requestId,
      configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00.000Z"
    };
    for (const invalid of [{ configurationHash: [selection.configurationHash] }, { verifiedAt: "yesterday" }]) {
      await assert.rejects(store.completeIntegrationSetupRequest("setup-complete", { ...selection, ...invalid }),
        { code: "vibe64_invalid_integration_setup_completion" });
    }
    const skipped = await store.skipIntegrationSetupRequest("setup-complete", selection);
    assert.deepEqual(await store.completeIntegrationSetupRequest("setup-complete", selection), skipped);
    await store.upsertConversationAssistantMessage("setup-complete", { turnId: turn.turnId, text: text.replace("Configure mail.", "Changed request.") });
    await assert.rejects(store.completeIntegrationSetupRequest("setup-complete", selection),
      { code: "vibe64_integration_setup_request_changed" });
    assert.equal((await store.readConversationLog("setup-complete"))[0].integrationSetup.outcome, "pending");
  });
});

test("plain session store deduplicates durable system messages by message id", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "conversation-system-dedupe"
    });
    const first = await store.writeConversationSystemMessage("conversation-system-dedupe", {
      messageId: "codex-turn-outcome-fixed",
      text: "Codex was interrupted."
    });
    const duplicate = await store.writeConversationSystemMessage("conversation-system-dedupe", {
      messageId: "codex-turn-outcome-fixed",
      text: "Codex was interrupted."
    });

    assert.equal(first.system.messageId, "codex-turn-outcome-fixed");
    assert.equal(duplicate, null);
    const conversationLog = await store.readConversationLog("conversation-system-dedupe");
    assert.equal(conversationLog.length, 1);
    assert.equal(conversationLog[0].system.text, "Codex was interrupted.");

    await store.writeStatus("conversation-system-dedupe", VIBE64_SESSION_STATUS.ARCHIVED);
    await store.publishSessionArchive("conversation-system-dedupe");
    const archivedLog = await store.readConversationLog("conversation-system-dedupe");
    assert.equal(archivedLog.length, 1);
    assert.equal(archivedLog[0].system.messageId, "codex-turn-outcome-fixed");
  });
});

test("plain session store keeps a system message's data as its turn's metadata, which every read carries", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "conversation-system-data" });
    const entry = { cause: "crash", at: "2026-11-24T04:18:05.000Z", outcome: "resumed", crashMessage: "read ECONNRESET" };
    const written = await store.writeConversationSystemMessage("conversation-system-data", {
      messageId: "vibe64-turn-interrupted:m:t:resumed",
      text: "Vibe64 crashed at 04:18 UTC: read ECONNRESET.\nResumed after Vibe64 restarted at 04:18 UTC.",
      data: { vibe64TurnInterruption: entry }
    });
    assert.deepEqual(written.metadata.vibe64TurnInterruption, entry);
    const [turn] = await store.readConversationLog("conversation-system-data");
    assert.deepEqual(turn.metadata.vibe64TurnInterruption, entry);
    assert.equal(turn.system.data, undefined, "the message keeps only its words");
  });
});

test("plain session store gives one durable user turn to one message id", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "conversation-user-dedupe"
    });
    const first = await store.writeConversationUserMessage("conversation-user-dedupe", {
      messageId: "message_tab_test_one_1",
      text: "Apply the fix."
    });
    const duplicate = await store.writeConversationUserMessage("conversation-user-dedupe", {
      messageId: "message_tab_test_one_1",
      text: "Apply the fix."
    });

    assert.equal(first.user.messageId, "message_tab_test_one_1");
    assert.equal(duplicate, null);
    assert.equal(await store.conversationMessageIdExists(
      "conversation-user-dedupe",
      "message_tab_test_one_1"
    ), true);
    const conversationLog = await store.readConversationLog("conversation-user-dedupe");
    assert.equal(conversationLog.length, 1);
  });
});

test("plain session store keeps immutable actor attribution on each user turn", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "conversation-attribution"
    });
    const first = await store.writeConversationUserMessage("conversation-attribution", {
      messageId: "message_attribution_1",
      text: "Build the first screen.",
      turnMetadata: {
        actorDisplayName: "Ada",
        actorId: "ada"
      }
    });
    await store.writeConversationAssistantMessage("conversation-attribution", {
      text: "Done."
    });
    const second = await store.writeConversationUserMessage("conversation-attribution", {
      messageId: "message_attribution_2",
      text: "Now add search.",
      turnMetadata: {
        actorDisplayName: "Grace",
        actorId: "grace"
      }
    });

    assert.deepEqual(first.metadata, {
      actorDisplayName: "Ada",
      actorId: "ada"
    });
    assert.deepEqual(second.metadata, {
      actorDisplayName: "Grace",
      actorId: "grace"
    });
    const reloaded = await createStore(targetRoot).readConversationLog("conversation-attribution");
    assert.deepEqual(reloaded.map((turn) => turn.metadata), [first.metadata, second.metadata]);
  });
});

test("conversation turns retain their answering AI after selection changes and reload", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const sessionId = "conversation-assistant-attribution";
    await store.createSession({ runtimeKind: "genesis", sessionId });
    await store.writeConversationUserMessage(sessionId, { text: "Old question" });
    await store.writeConversationAssistantMessage(sessionId, { text: "Old answer" });
    const codex = {
      schema: "vibe64.assistant-selection.v1", agentId: "codex",
      catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex",
      modelId: "gpt-6-astra", modelProviderId: "openai", variantId: "high"
    };
    const opencode = { ...codex, agentId: "build", engineId: "opencode",
      modelId: "big-pickle", modelProviderId: "opencode", variantId: "" };
    await store.writeMetadataValue(sessionId, "assistant_selection", JSON.stringify(codex));
    await store.writeConversationUserMessage(sessionId, { text: "Codex question" });
    await store.writeConversationAssistantMessage(sessionId, { text: "Codex answer" });
    await store.writeMetadataValue(sessionId, "assistant_selection", JSON.stringify(opencode));
    await store.writeConversationUserMessage(sessionId, { text: "OpenCode question" });
    await store.writeConversationAssistantMessage(sessionId, { text: "OpenCode answer" });
    const reloaded = await createStore(targetRoot).readConversationLog(sessionId);
    assert.equal(reloaded[0].metadata?.assistantSelection, undefined);
    assert.deepEqual(reloaded[1].metadata.assistantSelection, codex);
    assert.deepEqual(reloaded[2].metadata.assistantSelection, opencode);
  });
});

test("plain session store archives sessions into the archive namespace", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({
      runtimeKind: "genesis",
      sessionId: "archived"
    });
    await store.writeStatus("archived", VIBE64_SESSION_STATUS.ARCHIVED);
    await store.publishSessionArchive("archived");

    const archiveRoot = store.paths().archivedSessionsRoot;
    const archivePath = path.join(archiveRoot, "archived.tar.gz");
    const metadataPath = path.join(archiveRoot, "archived.json");
    const session = await store.readSession("archived");
    assert.equal(session.archived, true);
    assert.equal(session.status, VIBE64_SESSION_STATUS.ARCHIVED);
    assert.equal(session.manifest.runtimeKind, "genesis");
    assert.equal(archiveRoot, path.join(projectRuntimeRoot(targetRoot), "sessions", "archived"));
    assert.deepEqual(JSON.parse(await readFile(metadataPath, "utf8")), {
      archive: {
        fileName: "archived.tar.gz",
        relativePath: "archived/archived.tar.gz"
      },
      archivedAt: session.archivedAt,
      index: {
        createdAt: session.manifest.createdAt,
        manifest: {
          createdAt: session.manifest.createdAt,
          revision: session.revision,
          runtimeKind: "genesis",
          updatedAt: session.updatedAt
        },
        metadata: {},
        revision: session.revision,
        sessionId: "archived",
        sessionName: session.sessionName,
        sessionRoot: "",
        status: "archived",
        updatedAt: session.updatedAt
      },
      kind: "vibe64.session_archive",
      metadata: {
        fileName: "archived.json",
        relativePath: "archived/archived.json"
      },
      schemaVersion: 2,
      sessionId: "archived",
      status: "archived"
    });

    await writeFile(archivePath, "not a tarball", "utf8");
    assert.deepEqual(
      (await store.listSessionSummaries({ statusGroup: "archived" })).map(({ sessionId }) => sessionId),
      ["archived"]
    );
  });
});

test("archived session lists reuse unchanged archive records and reread replaced ones", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    for (const sessionId of ["first", "second"]) {
      await store.createSession({ runtimeKind: "genesis", sessionId });
      await store.writeStatus(sessionId, VIBE64_SESSION_STATUS.ARCHIVED);
      await store.publishSessionArchive(sessionId);
    }
    const archiveRoot = store.paths().archivedSessionsRoot;
    const listed = async () => (await store.listSessionSummaries({ statusGroup: "archived" }))
      .map(({ sessionId, sessionName }) => [sessionId, sessionName]);
    const [first] = await listed();
    assert.deepEqual((await listed()).map(([sessionId]) => sessionId), ["first", "second"]);
    const reads = [];
    const realReadFile = fs.readFile;
    fs.readFile = async (file, ...rest) => {
      if (path.dirname(String(file)) === archiveRoot) reads.push(path.basename(String(file)));
      return realReadFile(file, ...rest);
    };
    syncBuiltinESMExports();
    try {
      for (let index = 0; index < 3; index += 1) assert.equal((await listed()).length, 2);
      assert.deepEqual(reads, [], "An unchanged archive record is not read again.");
      const file = path.join(archiveRoot, "second.json");
      const saved = JSON.parse(await realReadFile(file, "utf8"));
      const replacement = `${file}.replacement`;
      await writeFile(replacement, JSON.stringify({ ...saved, index: { ...saved.index, sessionName: "Renamed" } }));
      await fs.rename(replacement, file);
      assert.deepEqual(await listed(), [first, ["second", "Renamed"]]);
      assert.deepEqual(reads, ["second.json"], "Only the replaced record is read.");
      await fs.unlink(path.join(archiveRoot, "first.json"));
      assert.deepEqual((await listed()).map(([sessionId]) => sessionId), ["second"]);
    } finally {
      fs.readFile = realReadFile;
      syncBuiltinESMExports();
    }
  });
});

test("plain session store bounds durable background-task events at write time", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const sessionId = "bounded-background-task";
    const session = await store.createSession({
      runtimeKind: "genesis",
      sessionId
    });
    // The task already holds one event fewer than the cap (written as the store writes it, so this stays one file
    // replace rather than a loop of hundreds); the store's own writes then cross the cap.
    const checkpoint = (index) => ({
      at: "2026-08-24T01:00:00.000Z",
      kind: "checkpoint",
      message: `checkpoint ${index}`,
      status: "ready"
    });
    const taskFolder = path.join(session.sessionRoot, "background-tasks");
    await mkdir(taskFolder, { recursive: true });
    await writeFile(path.join(taskFolder, "checkpoint.json"), JSON.stringify({
      events: Array.from({ length: BACKGROUND_TASK_EVENT_LIMIT - 1 }, (_unused, index) => checkpoint(index)),
      id: "checkpoint",
      status: "ready"
    }));
    for (let index = BACKGROUND_TASK_EVENT_LIMIT - 1; index < BACKGROUND_TASK_EVENT_LIMIT + 2; index += 1) {
      await store.writeBackgroundTaskEvent(sessionId, "checkpoint", {
        event: {
          kind: "checkpoint",
          message: `checkpoint ${index}`
        },
        patch: {
          status: "ready"
        }
      });
    }
    const task = await store.readBackgroundTask(sessionId, "checkpoint");
    assert.equal(task.events.length, BACKGROUND_TASK_EVENT_LIMIT);
    assert.equal(task.events[0].message, "checkpoint 2");
    assert.equal(task.events.at(-1).message, `checkpoint ${BACKGROUND_TASK_EVENT_LIMIT + 1}`);
  });
});

test("plain session store starts a fresh background-task attempt when requested", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const sessionId = "retried-background-task";
    await store.createSession({
      runtimeKind: "genesis",
      sessionId
    });
    await store.writeBackgroundTaskEvent(sessionId, "save-work", {
      event: {
        kind: "save-failed",
        message: "Old failure.",
        status: "failed"
      },
      patch: {
        code: "old_failure",
        error: "Old failure.",
        operationId: "old-attempt",
        status: "failed"
      }
    });

    await store.writeBackgroundTaskEvent(sessionId, "save-work", {
      event: {
        kind: "save-started",
        message: "Saving session work.",
        status: "running"
      },
      patch: {
        operationId: "new-attempt",
        status: "running"
      },
      reset: true
    });

    const task = await store.readBackgroundTask(sessionId, "save-work");
    assert.equal(task.operationId, "new-attempt");
    assert.equal(task.status, "running");
    assert.equal(Object.hasOwn(task, "code"), false);
    assert.equal(task.error, "");
    assert.deepEqual(task.events.map((event) => event.message), ["Saving session work."]);
  });
});

test("plain session store finalizes a background task's visible summary", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const sessionId = "finalized-background-task";
    await store.createSession({
      runtimeKind: "genesis",
      sessionId
    });
    await store.writeBackgroundTaskEvent(sessionId, "save-work", {
      event: {
        kind: "reconcile",
        message: "Reconciling the session onto the saved commit.",
        status: "running"
      },
      patch: {
        kind: "reconcile",
        message: "Reconciling the session onto the saved commit.",
        stage: "reconciling",
        status: "running"
      }
    });
    await store.writeBackgroundTaskEvent(sessionId, "save-work", {
      event: {
        kind: "saved",
        message: "Session work was saved.",
        status: "ready"
      },
      patch: {
        saveCommit: "saved-commit",
        status: "ready"
      }
    });

    const task = await store.readBackgroundTask(sessionId, "save-work");
    assert.equal(task.kind, "saved");
    assert.equal(task.message, "Session work was saved.");
    assert.equal(task.status, "ready");
    assert.equal(Object.hasOwn(task, "stage"), false);
  });
});

test("exact session creation absence is read-only and validates the requested identity", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const before = await fs.readdir(targetRoot, { recursive: true });
    await assert.rejects(fs.lstat(projectRuntimeRoot(targetRoot)), { code: "ENOENT" });
    await store.assertSessionCreationAbsent("reserved-session");
    for (const sessionId of ["", "../reserved-session", "session/child"]) {
      await assert.rejects(store.assertSessionCreationAbsent(sessionId), { code: "vibe64_invalid_session_id" });
    }
    assert.deepEqual(await fs.readdir(targetRoot, { recursive: true }), before);
    await assert.rejects(fs.lstat(projectRuntimeRoot(targetRoot)), { code: "ENOENT" });

    await store.createSession({ sessionId: "reserved-session", runtimeKind: "genesis" });
    const manifestPath = store.paths("reserved-session").manifestPath;
    const manifest = await readFile(manifestPath, "utf8");
    await assert.rejects(store.assertSessionCreationAbsent("reserved-session"), {
      code: "vibe64_session_creation_state_conflict"
    });
    assert.equal(await readFile(manifestPath, "utf8"), manifest);
  });
});

test("session creation absence refuses every exact lifecycle and source residue without repairing it", async (t) => {
  const sessionId = "reserved-session";
  const cases = [
    ["manifest-less active record", "sessions/active/reserved-session"],
    ["closing record", "sessions/closing/reserved-session"],
    ["archive metadata alone", "sessions/archived/reserved-session.json", "file"],
    ["archive payload alone", "sessions/archived/reserved-session.tar.gz", "file"],
    ["creation directory stage", "sessions/active/.creating/reserved-session.123.crash"],
    ["creation file stage", "sessions/active/.creating/reserved-session.123.crash", "file"],
    ["archive stage", "sessions/archived/.packing/reserved-session-crash"],
    ["prepared renewal", "sessions/archived/.renewals/reserved-session"],
    ["building renewal", "sessions/archived/.renewals/.building/reserved-session"],
    ["publishing renewal", "sessions/archived/.renewals/.publishing/reserved-session"],
    // The renewal record is the editor's alone, in the project's private folder (Core's trustedSessionRecords.js).
    ["renewal state alone", "session-renewals/reserved-session.json", "private-file"],
    ["orphan source", "sessions/active/reserved-session/source", "source"],
    ["partial source namespace", "sessions/active/reserved-session/.vibe64-source-preparing-crash", "source"],
    ["source namespace alias", "sessions/active/reserved-session", "source-symlink"],
    ["dangling active record", "sessions/active/reserved-session", "symlink"],
    ["dangling creation stage", "sessions/active/.creating/reserved-session.123.crash", "symlink"]
  ];
  for (const [name, relativePath, kind = "directory"] of cases) {
    await t.test(name, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const sourceRoot = path.join(targetRoot, "managed-source");
        const store = createStore(targetRoot, { projectSessionSourceRoot: sourceRoot });
        const stateRoot = kind.startsWith("source") ? sourceRoot
          : kind.startsWith("private") ? privateProjectRoot(targetRoot) : projectRuntimeRoot(targetRoot);
        const residue = path.join(stateRoot, relativePath);
        await mkdir(path.dirname(residue), { recursive: true });
        if (kind.endsWith("symlink")) {
          await fs.symlink(path.join(targetRoot, "missing-target"), residue);
        } else if (kind.endsWith("file")) {
          await writeFile(residue, "preserve partial state\n");
        } else {
          await mkdir(residue);
          await writeFile(path.join(residue, "evidence"), "preserve partial state\n");
        }
        const before = await fs.readdir(stateRoot, { recursive: true });
        await assert.rejects(store.assertSessionCreationAbsent(sessionId), {
          code: "vibe64_session_creation_state_conflict"
        });
        assert.deepEqual(await fs.readdir(stateRoot, { recursive: true }), before);
        if (kind.endsWith("symlink")) {
          assert.equal(await fs.readlink(residue), path.join(targetRoot, "missing-target"));
        } else {
          assert.equal(await readFile(kind.endsWith("file") ? residue : path.join(residue, "evidence"), "utf8"), "preserve partial state\n");
        }
      });
    });
  }
});

test("session creation absence rejects malformed lifecycle containers but ignores other session identities", async (t) => {
  for (const rootOption of ["projectRuntimeRoot", "projectSessionSourceRoot"]) {
    await t.test(`dangling configured ${rootOption}`, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const configuredRoot = path.join(targetRoot, "dangling-root");
        const missingTarget = path.join(targetRoot, "missing-target");
        await fs.symlink(missingTarget, configuredRoot);
        const store = createStore(targetRoot, { [rootOption]: configuredRoot });
        await assert.rejects(store.assertSessionCreationAbsent("reserved-session"), {
          code: "vibe64_session_creation_state_conflict"
        });
        assert.equal(await fs.readlink(configuredRoot), missingTarget);
        await assert.rejects(fs.lstat(missingTarget), { code: "ENOENT" });
      });
    });
  }
  for (const relativePath of [
    "sessions", "sessions/active", "sessions/closing", "sessions/archived",
    "sessions/active/.creating", "sessions/archived/.packing", "sessions/archived/.renewals",
    "sessions/archived/.renewals/.building", "sessions/archived/.renewals/.publishing", "session-renewals"
  ]) {
    await t.test(relativePath, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const store = createStore(targetRoot);
        const container = relativePath === "session-renewals"
          ? path.join(privateProjectRoot(targetRoot), relativePath) : path.join(projectRuntimeRoot(targetRoot), relativePath);
        await mkdir(path.dirname(container), { recursive: true });
        await fs.symlink(path.join(targetRoot, "missing-target"), container);
        await assert.rejects(store.assertSessionCreationAbsent("reserved-session"), {
          code: "vibe64_session_creation_state_conflict"
        });
        assert.equal(await fs.readlink(container), path.join(targetRoot, "missing-target"));
      });
    });
  }
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const container = path.join(projectRuntimeRoot(targetRoot), "sessions");
    await mkdir(path.dirname(container), { recursive: true });
    await writeFile(container, "preserve malformed container\n");
    await assert.rejects(store.assertSessionCreationAbsent("reserved-session"), {
      code: "vibe64_session_creation_state_conflict"
    });
    assert.equal(await readFile(container, "utf8"), "preserve malformed container\n");
  });
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    for (const relativePath of [
      "sessions/active/.creating/reserved-session-other.123.crash",
      "sessions/archived/.packing/reserved-sessionother-crash"
    ]) {
      await mkdir(path.join(projectRuntimeRoot(targetRoot), relativePath), { recursive: true });
    }
    const before = await fs.readdir(projectRuntimeRoot(targetRoot), { recursive: true });
    await store.assertSessionCreationAbsent("reserved-session");
    assert.deepEqual(await fs.readdir(projectRuntimeRoot(targetRoot), { recursive: true }), before);
  });
});


// The saved practice binding the published 20261008 Learning upgrades read.
const practiceScope = () => ({ learnerId: "42", attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", noExercise: false,
  pin: { course: { courseId: "first-course", release: "0.1.0" },
    topic: { schemaVersion: 1, topicId: "getting-started", release: "0.1.0", repository: "vibe64/learn-getting-started",
      commit: "a".repeat(40), topicHash: "b".repeat(64) }, lesson: { code: "V64-START-00", hash: "c".repeat(64) } } });

async function practiceStore(root, learningScope = practiceScope()) {
  const { managedSessionSourceRoot } = await import("./vibe64TestHelpers.js");
  return createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root),
    projectSessionSourceRoot: managedSessionSourceRoot(root), learningScope });
}

test("learning binding is constructor-owned, immutable and captured before caller scope changes", async () => {
  await withTemporaryRoot(async root => {
    const input = practiceScope();
    const original = structuredClone(input);
    const store = await practiceStore(root, input);
    input.learnerId = "foreign";
    input.pin.lesson.hash = "d".repeat(64);
    const session = await store.createSession({ sessionId: "bound-lesson", runtimeKind: "genesis", metadata: { label: "Lesson0" } });
    assert.deepEqual(JSON.parse(session.metadata.learning_session), { schemaVersion: 1, ...original, conversationId: "bound-lesson" });
    assert.equal(store.learningScope.learnerId, "42");
    assert.equal(Object.isFrozen(store.learningScope.pin.lesson), true);
    const before = await store.readSession(session.sessionId);
    for (const operation of [
      () => store.writeMetadataValue(session.sessionId, "learning_session", "{}"),
      () => store.writeMetadataValueForRenewal(session.sessionId, "learning_session", "{}"),
      () => store.deleteMetadataValue(session.sessionId, "learning_session"),
      () => store.deleteMetadataValues(session.sessionId, ["learning_session"])
    ]) await assert.rejects(operation, { code: "vibe64_learning_session_binding_immutable" });
    assert.deepEqual(await store.readSession(session.sessionId), before);
    await store.writeMetadataValue(session.sessionId, "label", "Renamed lesson");
    assert.equal((await store.readSession(session.sessionId)).sessionName, "Renamed lesson");
    await assert.rejects(() => store.createSession({ sessionId: "caller-bind", runtimeKind: "genesis", metadata: { learning_session: session.metadata.learning_session } }),
      { code: "vibe64_learning_scope_metadata_forbidden" });
    // The source-less lesson scope is retired (20261022).
    assert.throws(() => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "private-learning"),
      learningScope: { ...practiceScope(), noExercise: true } }), { code: "vibe64_learning_scope_invalid" });
  });
});

test("ordinary and foreign learning stores refuse exact bound session reads and mutations without backfill", async () => {
  await withTemporaryRoot(async root => {
    const own = await practiceStore(root);
    const session = await own.createSession({ sessionId: "isolated-lesson", runtimeKind: "genesis" });
    await own.writeConversationUserMessage(session.sessionId, { messageId: "learner-original", text: "Original" });
    const before = await own.readSession(session.sessionId);
    const stores = await Promise.all([practiceStore(root, null), practiceStore(root, { ...practiceScope(), learnerId: "43" }),
      practiceStore(root, { ...practiceScope(), attemptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }),
      practiceStore(root, { ...practiceScope(), pin: { ...practiceScope().pin, lesson: { code: "OTHER", hash: "d".repeat(64) } } })]);
    for (const foreign of stores) {
      for (const operation of [() => foreign.readSession(session.sessionId), () => foreign.readSessionChange(session.sessionId),
        () => foreign.readSessionSummary(session.sessionId), () => foreign.readAgentRunActivity(session.sessionId),
        () => foreign.readFirstUserMessage(session.sessionId), () => foreign.listSessionConversations(session.sessionId),
        () => foreign.writeJsonArtifact(session.sessionId, "test/value.json", { value: true }),
        () => foreign.readMetadata(session.sessionId), () => foreign.readMetadataValue(session.sessionId, "label"),
        () => foreign.readConversationLog(session.sessionId), () => foreign.writeMetadataValue(session.sessionId, "label", "Foreign"),
        () => foreign.writeConversationUserMessage(session.sessionId, { messageId: "foreign", text: "Foreign" })]) {
        await assert.rejects(operation, { code: "vibe64_learning_session_scope_mismatch" });
      }
    }
    assert.deepEqual(await own.readSession(session.sessionId), before);
    assert.deepEqual((await own.readConversationLog(session.sessionId)).flatMap(turn => turn.messages).map(message => message.text), ["Original"]);
    // A Working list omits only a genuine lesson binding.
    const working = await practiceStore(root, null);
    assert.deepEqual((await working.listSessionSummaries()).map(summary => summary.sessionId), []);
    assert.deepEqual((await working.listSessions()).map(value => value.sessionId), []);
    assert.deepEqual(await working.listSessionsForRenewal(), []);
    await own.updateCurrentSession(session.sessionId);
    assert.equal(await working.readCurrentSession(), null);
    assert.equal((await own.readCurrentSession()).sessionId, session.sessionId);
    assert.deepEqual((await own.listSessionSummaries()).map(summary => summary.sessionId), [session.sessionId]);
  });
});

test("corrupt learning binding fails read-only and working absence is never converted into learning", async () => {
  await withTemporaryRoot(async root => {
    const own = await practiceStore(root);
    const session = await own.createSession({ sessionId: "corrupt-lesson", runtimeKind: "genesis" });
    const file = path.join(own.paths(session.sessionId).metadataRoot, "learning_session");
    const original = await readFile(file);
    for (const bytes of ["not-json\n", JSON.stringify({ ...JSON.parse(original), conversationId: "another-session" })]) {
      await writeFile(file, bytes);
      await assert.rejects(() => own.readSession(session.sessionId), { code: "vibe64_learning_session_scope_mismatch" });
      await assert.rejects(() => own.listSessionSummaries(), { code: "vibe64_learning_session_scope_mismatch" });
      await assert.rejects(async () => (await practiceStore(root, null)).listSessionSummaries(), { code: "vibe64_learning_session_scope_mismatch" });
      assert.equal(await readFile(file, "utf8"), bytes);
    }
    await writeFile(file, original);
    const normal = await practiceStore(root, null);
    const working = await normal.createSession({ sessionId: "ordinary-existing", runtimeKind: "genesis" });
    assert.equal(working.metadata.learning_session, undefined);
    await assert.rejects(() => own.readSession(working.sessionId), { code: "vibe64_learning_session_scope_mismatch" });
    assert.deepEqual(await normal.readSession(working.sessionId), working);
  });
});


test("source-bearing Learning keeps original source descriptor and alias owners with an immutable exact binding", async () => {
  await withTemporaryRoot(async root => {
    const { managedSessionSourceRoot, sourceMetadata } = await import("./vibe64TestHelpers.js");
    const scope = practiceScope();
    const options = { projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root),
      projectSessionSourceRoot: managedSessionSourceRoot(root), learningScope: scope };
    const store = createVibe64SessionStore(options);
    const session = await store.createSession({ sessionId: "practice-bound", runtimeKind: "genesis", metadata: sourceMetadata(root, "practice-bound") });
    assert.deepEqual(JSON.parse(session.metadata.learning_session), { schemaVersion: 1, ...scope, conversationId: session.sessionId });
    assert.equal(Object.isFrozen(store.learningScope.pin.lesson), true);
    const source = await store.readSessionSourceDescriptor(session.sessionId);
    const descriptor = await store.readSessionNativeDescriptor(session.sessionId);
    assert.deepEqual(descriptor, { ...source, purpose: "learning", learning: JSON.parse(session.metadata.learning_session),
      status: "active", archived: false, nativeExecutionRoot: session.metadata.source_path });
    await assert.rejects(access(path.join(session.sessionRoot, "native")), { code: "ENOENT" });
    assert.equal(store.paths().currentSessionAliasPath, path.join(managedSessionSourceRoot(root), "sessions", "selected"));
    await store.updateCurrentSession(session.sessionId);
    assert.equal((await store.readCurrentSession()).sessionId, session.sessionId);
    for (const operation of [() => store.writeMetadataValue(session.sessionId, "learning_session", "{}"),
      () => store.writeMetadataValueForRenewal(session.sessionId, "learning_session", "{}"),
      () => store.deleteMetadataValue(session.sessionId, "learning_session")]) {
      await assert.rejects(operation, { code: "vibe64_learning_session_binding_immutable" });
    }
    await store.writeMetadataValue(session.sessionId, "base_commit", "a".repeat(40));
    assert.equal((await store.readSessionSourceDescriptor(session.sessionId)).metadata.base_commit, "a".repeat(40),
      "The original source provisioning writer remains available for actual practice source");
    await store.writeStatus(session.sessionId, "archived");
    await store.publishSessionArchive(session.sessionId);
    const archived = await store.readSessionNativeDescriptor(session.sessionId);
    assert.equal(archived.archived, true); assert.equal(archived.status, "archived"); assert.equal(archived.sessionRoot, "");
    assert.equal(archived.nativeExecutionRoot, session.metadata.source_path, "Identity stays the actual source path, never an archive extraction/native substitute");
    assert.deepEqual(archived.learning, descriptor.learning);
  });
});

test("source-bearing Learning refuses missing source configuration, foreign scopes and raw metadata adoption", async () => {
  await withTemporaryRoot(async root => {
    const { managedSessionSourceRoot, sourceMetadata } = await import("./vibe64TestHelpers.js");
    const scope = practiceScope();
    assert.throws(() => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "private-learning"), learningScope: scope }),
      { code: "vibe64_learning_scope_source_root_required" });
    const options = { projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root), projectSessionSourceRoot: managedSessionSourceRoot(root) };
    const own = createVibe64SessionStore({ ...options, learningScope: scope });
    const session = await own.createSession({ sessionId: "private-practice", runtimeKind: "genesis", metadata: sourceMetadata(root, "private-practice") });
    const file = path.join(own.paths(session.sessionId).metadataRoot, "learning_session");
    const before = await readFile(file);
    for (const wrong of [null, { ...scope, learnerId: "43" }, { ...scope, attemptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      { ...scope, pin: { ...scope.pin, lesson: { ...scope.pin.lesson, hash: "d".repeat(64) } } }]) {
      const other = createVibe64SessionStore({ ...options, learningScope: wrong });
      for (const operation of [() => other.readSession(session.sessionId), () => other.readSessionSourceDescriptor(session.sessionId),
        () => other.readSessionNativeDescriptor(session.sessionId), () => other.writeMetadataValue(session.sessionId, "label", "Foreign write")]) {
        await assert.rejects(operation, { code: "vibe64_learning_session_scope_mismatch" });
      }
    }
    assert.deepEqual(await readFile(file), before);
    await assert.rejects(own.createSession({ sessionId: "caller-practice-binding", runtimeKind: "genesis", metadata: {
      ...sourceMetadata(root, "caller-practice-binding"), learning_session: session.metadata.learning_session } }),
      { code: "vibe64_learning_scope_metadata_forbidden" });
  });
});

// New offline-owner companions; the complete original file prefix is retained.
test("offline practice binding stages only the authoritative initial session and keeps ordinary metadata writes forbidden", async () => {
  await withTemporaryRoot(async root => {
    const { managedSessionSourceRoot, sourceMetadata } = await import("./vibe64TestHelpers.js");
    const { publishStateUpgradeFiles } = await import("@local/vibe64-core/server/stateUpgradeFiles");
    const scope = practiceScope();
    const id = `training-${scope.attemptId}`;
    const options = { projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root), projectSessionSourceRoot: managedSessionSourceRoot(root) };
    const legacy = createVibe64SessionStore(options);
    const session = await legacy.createSession({ sessionId: id, runtimeKind: "genesis", metadata: { ...sourceMetadata(root, id), agent_identity_conversation_id: "retained-native-thread" } });
    const other = await legacy.createSession({ sessionId: "intentional-working", runtimeKind: "genesis", metadata: sourceMetadata(root, "intentional-working") });
    await legacy.writeConversationUserMessage(id, { text: "Retain my original message", messageId: "original-practice-message" });
    const manifest = await readFile(legacy.paths(id).manifestPath);
    const history = await readFile(path.join(legacy.paths(id).conversationLogRoot, "transcript.jsonl"));
    const working = await legacy.readSession(other.sessionId);
    const scratch = path.join(path.dirname(root), "upgrade-scratch");
    await mkdir(scratch, { mode: 0o700 });
    const prepared = await legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id, learningScope: scope });
    assert.equal(prepared.found, true);
    assert.equal(prepared.updates.length, 1);
    assert.equal(prepared.updates[0].filePath, path.join(session.metadataRoot, "learning_session"));
    assert.equal(prepared.updates[0].original, null);
    await assert.rejects(access(prepared.updates[0].filePath), { code: "ENOENT" });
    await assert.rejects(legacy.writeMetadataValue(id, "learning_session", prepared.updates[0].contents), { code: "vibe64_learning_session_binding_immutable" });
    const systemRoot = path.dirname(path.dirname(projectRuntimeRoot(root)));
    await publishStateUpgradeFiles({ systemRoot, backupRoot: path.join(systemRoot, "upgrades/backups/store-binding-test"), apply: true,
      report() {}, prepareUpdates: async () => prepared.updates });
    const own = createVibe64SessionStore({ ...options, learningScope: scope });
    const adopted = await own.readSessionNativeDescriptor(id);
    assert.equal(adopted.nativeExecutionRoot, session.metadata.source_path);
    assert.deepEqual(adopted.learning, { schemaVersion: 1, ...scope, conversationId: id });
    assert.equal((await own.readSession(id)).metadata.agent_identity_conversation_id, "retained-native-thread");
    assert.deepEqual(await readFile(own.paths(id).manifestPath), manifest);
    assert.deepEqual(await readFile(path.join(own.paths(id).conversationLogRoot, "transcript.jsonl")), history);
    assert.deepEqual(await legacy.readSession(other.sessionId), working);
    assert.deepEqual((await legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id, learningScope: scope })).updates, []);
    await assert.rejects(legacy.readSession(id), { code: "vibe64_learning_session_scope_mismatch" });
    await assert.rejects(own.deleteMetadataValue(id, "learning_session"), { code: "vibe64_learning_session_binding_immutable" });
  });
});

test("offline practice archive upgrade pairs the original tar and sidecar and validates the frozen pair on retry", async () => {
  await withTemporaryRoot(async root => {
    const { managedSessionSourceRoot, sourceMetadata } = await import("./vibe64TestHelpers.js");
    const { publishStateUpgradeFiles } = await import("@local/vibe64-core/server/stateUpgradeFiles");
    const scope = practiceScope();
    const id = `training-${scope.attemptId}`;
    const options = { projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root), projectSessionSourceRoot: managedSessionSourceRoot(root) };
    const legacy = createVibe64SessionStore(options);
    await legacy.createSession({ sessionId: id, runtimeKind: "genesis", metadata: sourceMetadata(root, id) });
    await legacy.writeConversationUserMessage(id, { text: "Retained archived words" });
    await legacy.writeStatus(id, "archived");
    await legacy.publishSessionArchive(id);
    const manifest = await legacy.readManifest(id);
    const originalConversation = await legacy.readConversationLog(id);
    const jsonPath = path.join(legacy.paths().archivedSessionsRoot, `${id}.json`);
    const archivePath = path.join(legacy.paths().archivedSessionsRoot, `${id}.tar.gz`);
    const originalRecord = JSON.parse(await readFile(jsonPath, "utf8"));
    const originalArchive = await readFile(archivePath);
    const scratch = path.join(path.dirname(root), "archive-upgrade-scratch");
    await mkdir(scratch, { mode: 0o700 });
    const prepared = await legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id, learningScope: scope });
    assert.deepEqual(prepared.updates.map(value => value.filePath), [archivePath, jsonPath]);
    assert.deepEqual(await readFile(archivePath), originalArchive, "preparation does not publish the archive");
    assert.deepEqual(JSON.parse(await readFile(jsonPath, "utf8")), originalRecord);
    const systemRoot = path.dirname(path.dirname(projectRuntimeRoot(root)));
    const backupRoot = path.join(systemRoot, "upgrades/backups/archive-binding-test");
    await assert.rejects(publishStateUpgradeFiles({ systemRoot, backupRoot, apply: true,
      prepareUpdates: async () => prepared.updates, report(_level, message) {
        if (message.startsWith("Published state:") && message.endsWith(`${id}.tar.gz`)) throw new Error("interrupted between archive and sidecar");
      } }), /interrupted between archive and sidecar/u);
    assert.deepEqual(JSON.parse(await readFile(jsonPath, "utf8")), originalRecord);
    const saved = JSON.parse(await readFile(path.join(backupRoot, "manifest.json"), "utf8"));
    const frozen = saved.files.map(value => ({ filePath: path.join(systemRoot, value.path), replacementPath: path.join(backupRoot, "after", value.path) }));
    const retry = await legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id, learningScope: scope, preparedReplacements: frozen });
    assert.equal(retry.found, true);
    await publishStateUpgradeFiles({ systemRoot, backupRoot, apply: true, report() {}, prepareUpdates: () => assert.fail("frozen publisher retries do not regenerate after bytes") });
    const currentRecord = JSON.parse(await readFile(jsonPath, "utf8"));
    assert.deepEqual({ ...currentRecord, index: { ...currentRecord.index, metadata: originalRecord.index.metadata } }, originalRecord);
    assert.deepEqual(JSON.parse(currentRecord.index.metadata.learning_session), { schemaVersion: 1, ...scope, conversationId: id });
    const own = createVibe64SessionStore({ ...options, learningScope: scope });
    assert.equal((await own.readSessionNativeDescriptor(id)).archived, true);
    assert.deepEqual(await own.readManifest(id), manifest);
    assert.deepEqual(await own.readConversationLog(id), originalConversation);
    await assert.rejects(legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id,
      learningScope: { ...scope, learnerId: "43" }, preparedReplacements: frozen }), { code: "vibe64_learning_session_scope_mismatch" });
    assert.deepEqual((await legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id, learningScope: scope })).updates, []);
  });
});

test("offline practice binding refuses unrelated IDs, malformed bindings, unsafe metadata and renewal records before publishing", async () => {
  await withTemporaryRoot(async root => {
    const { sourceMetadata } = await import("./vibe64TestHelpers.js");
    const scope = practiceScope();
    const id = `training-${scope.attemptId}`;
    const legacy = createStore(root);
    await legacy.createSession({ sessionId: id, runtimeKind: "genesis", metadata: sourceMetadata(root, id) });
    const scratch = path.join(path.dirname(root), "refusal-scratch");
    await mkdir(scratch, { mode: 0o700 });
    const input = { temporaryRoot: scratch, sessionId: id, learningScope: scope };
    await assert.rejects(legacy.prepareLearningSessionBindingUpgrade({ ...input, sessionId: "ordinary-working" }), /exact saved initial/u);
    const file = path.join(legacy.paths(id).metadataRoot, "learning_session");
    await writeFile(file, "{}");
    await assert.rejects(legacy.prepareLearningSessionBindingUpgrade(input), { code: "vibe64_learning_session_scope_mismatch" });
    await fs.rm(file);
    const source = path.join(legacy.paths(id).metadataRoot, "source_kind");
    const bytes = await readFile(source);
    await fs.rm(source);
    await fs.symlink(path.join(root, "external"), source);
    await assert.rejects(legacy.prepareLearningSessionBindingUpgrade(input), /symbolic link/u);
    await fs.rm(source);
    await writeFile(source, bytes);
    await legacy.writeSessionRenewalStateRecord(id, { sessionId: id, stage: "needs-original-owner" });
    await assert.rejects(legacy.prepareLearningSessionBindingUpgrade(input), /retains renewal state/u);
    await assert.rejects(access(file), { code: "ENOENT" });
  });
});


test("offline practice binding refuses unfinished or malformed published archive operations", async () => {
  for (const marker of ["not-json", "null", JSON.stringify({ status: "failed", phase: "source" }),
    JSON.stringify({ status: "running", phase: "resources" }), JSON.stringify({ status: "running", phase: "stopping" })]) {
    await withTemporaryRoot(async root => {
      const { sourceMetadata } = await import("./vibe64TestHelpers.js");
      const scope = practiceScope();
      const id = `training-${scope.attemptId}`;
      const legacy = createStore(root);
      await legacy.createSession({ sessionId: id, runtimeKind: "genesis", metadata: sourceMetadata(root, id) });
      await legacy.writeMetadataValue(id, "session_archive_operation", marker);
      await legacy.writeStatus(id, "archived");
      await legacy.publishSessionArchive(id);
      const archivePath = path.join(legacy.paths().archivedSessionsRoot, `${id}.tar.gz`);
      const recordPath = path.join(legacy.paths().archivedSessionsRoot, `${id}.json`);
      const before = await Promise.all([readFile(archivePath), readFile(recordPath)]);
      const scratch = path.join(path.dirname(root), "invalid-archive-scratch");
      await mkdir(scratch, { mode: 0o700 });
      await assert.rejects(legacy.prepareLearningSessionBindingUpgrade({ temporaryRoot: scratch, sessionId: id, learningScope: scope }), /retains a renewal or archive operation/u);
      assert.deepEqual(await Promise.all([readFile(archivePath), readFile(recordPath)]), before);
    });
  }
});

test("pinning retains the server-selected source across tab selections and protects its lifecycle", async () => {
  await withTemporaryRoot(async root => {
    const options = { projectSessionSourceRoot: path.join(root, "source") };
    const store = createStore(root, options);
    await store.createSession({ sessionId: "pinned-source", runtimeKind: "genesis" });
    await store.createSession({ sessionId: "other-tab", runtimeKind: "genesis" });
    await store.updateCurrentSession("pinned-source");
    assert.equal(await store.readPinnedSessionId(), "");
    await assert.rejects(store.updatePinnedSession("pinned-source", true), { code: "vibe64_project_closed" });
    await writeProjectRuntimeOpenState({ projectRuntimeRoot: projectRuntimeRoot(root) });
    await store.writeMetadataValue("pinned-source", "renewal_id", "historical-completed-renewal");
    await store.updatePinnedSession("pinned-source", true);
    await assert.rejects(store.withUnpinnedProject(() => { throw new Error("must not close"); }), { code: "vibe64_project_pinned" });
    await store.updateCurrentSession("other-tab");
    await store.updateCurrentSession("");
    assert.equal((await store.readCurrentSession()).sessionId, "pinned-source");
    assert.equal(await fs.readlink(store.paths().currentSessionAliasPath), "active/pinned-source");
    assert.equal((await store.readSessionSummary("other-tab")).pinnedSessionId, "pinned-source");
    assert.equal(await createStore(root, options).readPinnedSessionId(), "pinned-source");
    await assert.rejects(store.updatePinnedSession("other-tab", true), { code: "vibe64_session_already_pinned" });
    await assert.rejects(store.writeStatus("pinned-source", "archived"), { code: "vibe64_session_pinned" });
    await assert.rejects(store.writeStatus("pinned-source", " archived "), { code: "vibe64_session_pinned" });
    await store.writeStatus("pinned-source", "");
    await store.writeStatus("pinned-source", " active ");
    assert.equal(await store.readStatus("pinned-source"), "active");
    await assert.rejects(store.assertSessionNotPinned("pinned-source"), { code: "vibe64_session_pinned" });
    await store.updatePinnedSession("pinned-source", false);
    await store.updateCurrentSession("other-tab");
    assert.equal((await store.readCurrentSession()).sessionId, "other-tab");
    await store.withUnpinnedProject(() => clearProjectRuntimeOpenState({ projectRuntimeRoot: projectRuntimeRoot(root) }));
    await assert.rejects(store.updatePinnedSession("other-tab", true), { code: "vibe64_project_closed" });
    await writeProjectRuntimeOpenState({ projectRuntimeRoot: projectRuntimeRoot(root) });
    await store.writeStatus("pinned-source", "archived");
    await assert.rejects(store.updatePinnedSession("pinned-source", true), { code: "vibe64_session_pin_unavailable" });
  });
});
