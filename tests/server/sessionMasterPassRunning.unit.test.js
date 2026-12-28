import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionPassRunOpen } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";

// The review of passes out of plans (26 Dec 2026, H4): Save and Update no longer waited while a pass run was open, since
// the hold read only a Master pass request (task "master-pass"), which no request is any more. The hold is a pass run's
// now, read from Genesis's status: the open run (the queue's running item first), with whether its finish saves its
// work (Main chat's Automatically save changes, the catch-up review of 23 Dec 2026).

const routing = (autoSave) => JSON.stringify({ mode: "senior", autoSave });

/**
 * A session whose store has its record, with a managed source, and Genesis's pass runs as a stand-in: `open` is the run
 * its status shows, and the state folder exists only once `kept`.
 */
async function sessionWith(t, { metadata = {}, open = null, findings = [], kept = true, source = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-run-open-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  const stateDir = path.join(root, "state", "passes");
  if (kept) await mkdir(stateDir, { recursive: true });
  const record = {
    sessionId: "session-1",
    metadata: {
      ...(source ? { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" } : {}),
      ...metadata
    }
  };
  const asked = [];
  const passRun = {
    stateDir: () => stateDir,
    status: async (context, input) => {
      asked.push({ sourceRoot: context.sourceRoot, input });
      return open ? { run: open, findings, queue: null } : { run: null, queue: null };
    }
  };
  const runtime = { store: {} };
  return {
    runOpen: createSessionPassRunOpen({ passRun }),
    runtime, record, asked, sourceRoot, stateDir
  };
}

const RUN = { pass: "security-pass", title: "Security pass", runId: "security-pass-20261226T000000Z", queueId: null };

test("a pass run Genesis's status shows open holds Save and Update, naming it and whether its finish saves", async (t) => {
  const off = await sessionWith(t, { open: RUN });
  assert.deepEqual(await off.runOpen(off.runtime, off.record),
    { pass: "security-pass", title: "Security pass", autoSave: false });
  assert.deepEqual(off.asked, [{ sourceRoot: off.sourceRoot, input: {} }], "Genesis's status with no pass, in the session's source");
  const on = await sessionWith(t, { open: RUN, metadata: { assistant_routing: routing(true) } });
  assert.deepEqual(await on.runOpen(on.runtime, on.record), { pass: "security-pass", title: "Security pass", autoSave: true });
});

test("nothing holds Save and Update without an open run, a source or any pass state, nor where Genesis can't say", async (t) => {
  const none = await sessionWith(t);
  assert.equal(await none.runOpen(none.runtime, none.record), null, "no run open");
  const neverRan = await sessionWith(t, { open: RUN, kept: false });
  assert.equal(await neverRan.runOpen(neverRan.runtime, neverRan.record), null, "no pass state kept");
  assert.deepEqual(neverRan.asked, [], "Genesis isn't asked about a session that never ran a pass");
  const noSource = await sessionWith(t, { open: RUN, source: false });
  assert.equal(await noSource.runOpen(noSource.runtime, noSource.record), null, "no source");
  const failing = await sessionWith(t, { open: RUN });
  const broken = createSessionPassRunOpen({ passRun: { stateDir: () => failing.stateDir,
    status: async () => { throw Object.assign(new Error("Genesis failed."), { code: "vibe64_genesis_pass_failed" }); } } });
  assert.equal(await broken(failing.runtime, failing.record), null, "a status Genesis fails to give names no run");
});

