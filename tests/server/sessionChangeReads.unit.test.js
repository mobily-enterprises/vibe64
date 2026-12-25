import assert from "node:assert/strict";
import fsPromises, { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { createSessionChangedPublisher } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";

// A session change reaches the pages showing the session as its identity, revision and status. Work that publishes
// one (each step of a save or an update, a repository check, a pull request, a turn's checkpoint) read the whole
// session for it: every metadata value, agent run and background task, 76 KB on a session open for two months and
// 1.7 MB after a metadata write. The session's change is now read from its manifest and status alone.

/**
 * The names of the files read below `root` while `operation` runs. On Linux the session's files are opened through
 * their folder held open (/proc/self/fd/<n>/<name>, Execution's filesBeneath.js, since 800d6daca's Security pass): such
 * a name is the held folder's place and its own, and a folder opened to be held is no file read.
 */
async function filesReadBelow(root, operation) {
  const { open, readFile } = fsPromises;
  const read = [];
  // What each open handle's descriptor was opened as, for the names given through it.
  const opened = new Map();
  const place = (file) => {
    const held = /^\/proc\/self\/fd\/(\d+)\/(.+)$/u.exec(String(file));
    return held && opened.has(Number(held[1])) ? path.join(opened.get(Number(held[1])), held[2]) : String(file);
  };
  const note = (file) => {
    if (file.startsWith(`${root}${path.sep}`)) read.push(path.relative(root, file));
  };
  fsPromises.readFile = function countedReadFile(file, ...rest) {
    note(place(file));
    return readFile.call(this, file, ...rest);
  };
  fsPromises.open = async function countedOpen(file, ...rest) {
    const named = place(file);
    const handle = await open.call(this, file, ...rest);
    opened.set(handle.fd, named);
    if (!(await handle.stat()).isDirectory()) note(named);
    return handle;
  };
  syncBuiltinESMExports();
  try {
    return { value: await operation(), read };
  } finally {
    Object.assign(fsPromises, { open, readFile });
    syncBuiltinESMExports();
  }
}

/** The realtime payloads a publish of `session` sends: to the session's viewers, and its project's summary. */
async function publishedPayloads(sessionId, session) {
  const published = [];
  const publish = createSessionChangedPublisher({ events: { async publish(event) { published.push(event.realtime.payload); } } });
  await publish(sessionId, { originId: "page-1", projectSlug: "shop", reason: "session-save-progress", session });
  return published;
}

test("a session change is read from the session's manifest and status, and publishes what the whole session does", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    await runtime.createSession({ metadata: sourceMetadata(targetRoot, "work"), sessionId: "work" });
    await runtime.store.writeMetadataValue("work", "canonical_commit", "0123abc");
    await runtime.store.writeAgentRunEvent("work", "codex_app_server", { event: { kind: "turn" }, patch: { state: "active" } });
    await runtime.store.writeBackgroundTaskEvent("work", "turn-checkpoint", { event: { kind: "created" }, patch: { status: "ready" } });
    const sessionRoot = runtime.store.paths("work").sessionRoot;
    const { value: change, read } = await filesReadBelow(sessionRoot, () => runtime.getSessionChange("work"));
    assert.deepEqual(read.sort(), ["session.json", "status"]);
    assert.deepEqual(await publishedPayloads("work", change), await publishedPayloads("work", await runtime.getSessionWithoutSource("work")));
    assert.equal(change.revision, (await runtime.store.readManifest("work")).revision);
  });
});

test("a session change is refused as the whole session's read is", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    await assert.rejects(runtime.getSessionChange("missing"), (error) => error?.code === "vibe64_session_not_found");
    await runtime.createSession({ metadata: sourceMetadata(targetRoot, "work"), sessionId: "work" });
    // A renewal's successor, hidden until its renewal commits.
    await writeFile(runtime.store.paths("work").statusPath, "renewal_pending\n");
    const refusal = (read) => read.then(() => "", (error) => error.code);
    assert.equal(await refusal(runtime.getSessionWithoutSource("work")), "vibe64_session_renewal_private");
    assert.equal(await refusal(runtime.getSessionChange("work")), "vibe64_session_renewal_private");
  });
});
