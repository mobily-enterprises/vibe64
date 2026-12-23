import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FILES, deepRunAtSize, fileName } from "./deepRunAtSizeFixture.js";

// 23 Dec 2026, hot patch 2: plan reads of a pass session with ~1,300 uncommitted changes and ~150 parts took 11 to 21 s:
// their key was a `git status` of the whole source (2.5 to 5 s: it hashes each changed file again), any edit anywhere
// moved it, and then the working tree was snapshotted (6 to 9 s) and every part counted again (6 to 7 s). A plan view
// now costs what changed: nothing when nothing did, one part's files for an edit, a new uncommitted change, a helper's
// read or a commit of that part, and never a snapshot, at 15 parts as at 150.
const sizes = [{ parts: 15, dirtyPerPart: 9 }, { parts: 150, dirtyPerPart: 9 }];
// 6.6 s on a 2-CPU test machine (23 Dec 2026; 9.0 s before the fixture's start commit was one fast-import), about 8 s
// on office: both runs built, planned and counted once (5.0 s of it the 150-part run's), then five views each.
const TIMEOUT_MS = 16_000;

/** What a view cost, without the counts it gave. */
const work = ({ status: _status, ...cost }) => cost;

test("a plan view works out only the part whose file an edit, a new change, a read or a commit moved, at 15 parts as at 150", { timeout: TIMEOUT_MS }, async (t) => {
  const measured = [];
  for (const size of sizes) {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-incremental-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const run = await deepRunAtSize(t, { root, ...size });
    const label = `${size.parts} parts`;
    const first = await run.view();
    assert.deepEqual(run.readInFull(first.status), Array(size.parts).fill(FILES - 1), `${label}: all but each part's last file read`);
    assert.equal(first.snapshots, 0, `${label}: no snapshot of the working tree`);
    const events = {};
    // Nothing moved: the kept counts, one Git call.
    events.nothing = work(await run.view());
    // An edit of a file already changed, read as it was changed: no version of it the reads saw is one the session's
    // own changes are judged at (HEAD's, or as it is now), so it needs a new read, as a count of every part afresh says.
    await run.edit(2, 0);
    const edited = await run.view();
    assert.deepEqual(run.readInFull(edited.status).slice(1, 4), [FILES - 1, FILES - 2, FILES - 1], `${label}: the edited file needs a read`);
    assert.equal(edited.status.parts[2].missingFiles.includes(fileName(2, 0)), true, label);
    events.edit = work(edited);
    // A file read as HEAD has it is changed now: one more uncommitted change, the session's own, so it stays read.
    await run.edit(3, 20);
    const changed = await run.view();
    assert.equal(run.readInFull(changed.status)[3], FILES - 1, `${label}: the new own change keeps its file read`);
    events.newChange = work(changed);
    // A helper reads part 5's last file: part 5 is read in full.
    await run.helperReads(4, [fileName(4, FILES - 1)]);
    const read = await run.view();
    assert.equal(run.readInFull(read.status)[4], FILES, `${label}: the read counts`);
    events.read = work(read);
    // A commit removes part 6's unread file, which then needs no read.
    run.commitRemoval(5, FILES - 1);
    const committed = await run.view();
    assert.deepEqual(run.readInFull(committed.status).slice(4, 7), [FILES, FILES, FILES - 1], `${label}: the commit counts`);
    events.commit = work(committed);
    // The counts every part shows are the ones a view counting every part afresh gives.
    assert.deepEqual(run.readInFull(committed.status),
      Array.from({ length: size.parts }, (_, part) => [4, 5].includes(part) ? FILES : part === 2 ? FILES - 2 : FILES - 1), label);
    measured.push(events);
  }
  // The same work at 15 parts as at 150: what moved, never the tree.
  assert.deepEqual(measured[0], measured[1]);
  const [events] = measured;
  assert.deepEqual(events.nothing, { parts: [], asked: 0, queries: 0, hashed: 0, sourceReads: 0, snapshots: 0, git: ["rev-parse"] });
  // Each event: one coverage query of the one part's files, those files hashed once, no snapshot.
  for (const [name, part] of [["edit", 2], ["newChange", 3], ["read", 4], ["commit", 5]]) {
    assert.deepEqual([events[name].parts, events[name].queries, events[name].snapshots], [[part], 1, 0], name);
    assert.ok(events[name].hashed <= FILES, `${name}: ${events[name].hashed} files hashed`);
  }
  // A commit costs one diff between the two HEADs more.
  assert.deepEqual(events.commit.git.filter((command) => command === "diff"), ["diff"]);
});
