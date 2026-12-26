import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createSessionPassRunOpen,
  createSessionPassUnproven
} from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";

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
    unproven: createSessionPassUnproven({ passRun }),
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

// F46 (27 Dec 2026): Save folds the session's commits since the last Save into one, and a fix check needs each fix
// commit with its own parent and the run's start commit in HEAD's history, so every Save waits while the open run has
// findings added but neither proven nor dismissed. It reads them from the same Genesis status the pass commands read.
const finding = (n, state, summary = `Finding ${n}`) => ({ n, summary, state, files: [], tests: [`tests/f${n}.test.js`] });

test("the open run's findings neither proven nor dismissed are named, from Genesis's status in the session's source", async (t) => {
  const world = await sessionWith(t, { open: RUN, findings: [
    finding(1, "proven"), finding(3, "open", "Login button unlabeled"), finding(5, "dismissed"), finding(7, "open", "Empty list says nothing")
  ] });
  assert.deepEqual(await world.unproven(world.runtime, world.record), {
    pass: "security-pass",
    title: "Security pass",
    unproven: [{ n: 3, summary: "Login button unlabeled" }, { n: 7, summary: "Empty list says nothing" }]
  });
  assert.deepEqual(world.asked, [{ sourceRoot: world.sourceRoot, input: {} }]);
});

test("nothing holds Save once every finding is proven or dismissed, with no run, no source or no pass state", async (t) => {
  const settled = await sessionWith(t, { open: RUN, findings: [finding(1, "proven"), finding(2, "dismissed")] });
  assert.equal(await settled.unproven(settled.runtime, settled.record), null, "every finding proven or dismissed");
  const noFindings = await sessionWith(t, { open: RUN });
  assert.equal(await noFindings.unproven(noFindings.runtime, noFindings.record), null, "a run with no findings");
  // As Genesis's status reads after `finish --no-next`, when Vibe64's own save after a pass runs.
  const finished = await sessionWith(t);
  assert.equal(await finished.unproven(finished.runtime, finished.record), null, "no run open");
  const neverRan = await sessionWith(t, { open: RUN, findings: [finding(1, "open")], kept: false });
  assert.equal(await neverRan.unproven(neverRan.runtime, neverRan.record), null, "no pass state kept");
  assert.deepEqual(neverRan.asked, [], "Genesis isn't asked about a session that never ran a pass");
  const noSource = await sessionWith(t, { open: RUN, findings: [finding(1, "open")], source: false });
  assert.equal(await noSource.unproven(noSource.runtime, noSource.record), null, "no source");
});

test("a pass status that can't be read is no answer: it throws, saying what failed", async (t) => {
  const world = await sessionWith(t, { open: RUN });
  const failing = createSessionPassUnproven({ passRun: { stateDir: () => world.stateDir,
    status: async () => { throw Object.assign(new Error("Genesis failed (exit 1): state damaged."), { code: "vibe64_genesis_pass_failed" }); } } });
  await assert.rejects(failing(world.runtime, world.record),
    { code: "vibe64_pass_status_unreadable", message: "Genesis failed (exit 1): state damaged." });
  const shapeless = createSessionPassUnproven({ passRun: { stateDir: () => world.stateDir, status: async () => ({ run: RUN }) } });
  await assert.rejects(shapeless(world.runtime, world.record), { code: "vibe64_pass_status_unreadable" },
    "an open run whose status lists no findings");
  // A state folder Vibe64 can't look at (not one that is missing) is unreadable too.
  const blocked = createSessionPassUnproven({ passRun: { stateDir: () => path.join(world.stateDir, "\0"), status: async () => ({ run: null }) } });
  await assert.rejects(blocked(world.runtime, world.record), { code: "vibe64_pass_status_unreadable" });
});
