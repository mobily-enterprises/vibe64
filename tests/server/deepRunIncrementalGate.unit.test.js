import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FILES, deepRunAtSize, fileName } from "./deepRunAtSizeFixture.js";

// 23 Dec 2026, hot patch 2: ticks of a pass session with ~1,300 uncommitted changes and ~150 parts took 11 to 26 s, each
// one counting every part again (10 to 14 s) after a snapshot of the working tree (9 s), since any edit anywhere moved
// the counts' key. A tick now works out the part it ticks and the parts whose files moved, and judges each as before:
// after the plan's Review and Deslop snapshot, an edit of a file read in full, one already changed or one that was not,
// refuses the tick until the file is read again; a read lets it through; a commit that removes the part's unread file
// lets it through. The same work at 15 parts as at 150.
const sizes = [{ parts: 15, dirtyPerPart: 9 }, { parts: 150, dirtyPerPart: 9 }];
// The 150-part case: 7.0 s on a 2-CPU test machine (23 Dec 2026; 8.6 s before the fixture's start commit was one
// fast-import, 10.7 s on office then), so about 8.7 s on office: the run built, planned and counted 3.1 s, the Review's
// snapshot and the count of every part again 1.4 s, six ticks of 0.3 s. The 15-part case takes 1.4 s.
const TIMEOUT_MS = 18_000;
// Run alone, the comparison works out both sizes itself: 6.1 s on a 2-CPU test machine (23 Dec 2026), the two cases'
// measures above 8.4 s together, so about twice that.
const BOTH_TIMEOUT_MS = 17_000;

const work = ({ refused: _refused, ...cost }) => cost;

// Each size's ticks and what they cost, by size: worked out once, by whichever test first needs that size, so each test
// is whole run alone (a review reread, 23 Dec 2026: the comparison read a map the two tests before it filled, and failed
// run alone, "both sizes ran").
const measured = new Map();
const ticksAt = (t, size) => {
  if (!measured.has(size.parts)) measured.set(size.parts, ticks(t, size));
  return measured.get(size.parts);
};

/** A run of `size` through the plan's Review and Deslop, its ticks judged as before, and what each tick cost. */
async function ticks(t, size) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-gate-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const run = await deepRunAtSize(t, { root, ...size });
  const label = `${size.parts} parts`;
  await run.view();
  // The plan's Review and Deslop is sent: its snapshot is the session's own changes now, every part counted once.
  await run.sendReview();
  await run.viewSettled();
  const events = {};
  // A part read in full ticks.
  await run.helperReads(6, [fileName(6, FILES - 1)]);
  const ticked = await run.tick(6);
  assert.equal(ticked.refused, null, `${label}: the part read in full ticks`);
  events.tick = work(ticked);
  // A file read in full, already changed, edited after the snapshot: the part's tick is refused, naming it.
  await run.helperReads(7, [fileName(7, FILES - 1)]);
  await run.edit(7, 0);
  const edited = await run.tick(7);
  assert.equal(edited.refused?.code, "vibe64_deep_run_unread", `${label}: the edited file needs a read`);
  assert.match(edited.refused.message, new RegExp(`“Part 8: p7”: 1 of ${FILES} file\\(s\\) not read in full: \`src/p7/f0\\.js\``, "u"), label);
  events.editRefused = work(edited);
  // Read again, it ticks.
  await run.helperReads(7, [fileName(7, 0)]);
  const reread = await run.tick(7);
  assert.equal(reread.refused, null, `${label}: read again, the part ticks`);
  events.reread = work(reread);
  // A file read in full that was not changed is changed now: the tick is refused, naming it.
  await run.helperReads(8, [fileName(8, FILES - 1)]);
  await run.edit(8, 30);
  const changed = await run.tick(8);
  assert.match(String(changed.refused?.message), new RegExp(`“Part 9: p8”: 1 of ${FILES} file\\(s\\) not read in full: \`src/p8/f30\\.js\``, "u"), label);
  events.newChangeRefused = work(changed);
  // A commit removes part 10's unread file: its tick goes through with no read. Part 9's file moved since the counts
  // the record keeps (a refused tick keeps none), but a tick judges only the parts it raises (23 Dec 2026: after a pass
  // committed its whole working tree, each tick worked out all 150 parts): part 9 is kept stale, and the view after
  // works it out.
  assert.match(String((await run.tick(9)).refused?.message),
    new RegExp(`“Part 10: p9”: 1 of ${FILES} file\\(s\\) not read in full: \`src/p9/f${FILES - 1}\\.js\``, "u"), label);
  run.commitRemoval(9, FILES - 1);
  const committed = await run.tick(9);
  assert.equal(committed.refused, null, `${label}: the removed file needs no read`);
  events.commit = work(committed);
  // The view after them shows each part as a count of every part afresh does.
  const after = await run.view();
  assert.deepEqual(after.status.parts.slice(6, 10).map((part) => [part.mark, part.readInFull]),
    [[1, FILES], [1, FILES], [0, FILES - 1], [1, FILES]], label);
  return events;
}

for (const size of sizes) {
  test(`a tick works out only its part and the parts whose files moved, and refuses an edited file until it is read again, at ${size.parts} parts`, { timeout: TIMEOUT_MS }, async (t) => {
    await ticksAt(t, size);
  });
}

test("a tick costs the same work at 15 parts as at 150: its part's files and those that moved, never a snapshot", { timeout: BOTH_TIMEOUT_MS }, async (t) => {
  const [small, large] = [await ticksAt(t, sizes[0]), await ticksAt(t, sizes[1])];
  assert.equal(measured.size, 2, "both sizes ran");
  assert.deepEqual(small, large);
  const events = small;
  for (const [name, parts] of [["tick", [6]], ["editRefused", [7]], ["reread", [7]], ["newChangeRefused", [8]], ["commit", [9]]]) {
    assert.deepEqual([events[name].parts, events[name].snapshots], [parts, 0], name);
    assert.ok(events[name].asked <= 2 * FILES && events[name].hashed <= 2 * FILES, `${name}: ${JSON.stringify(events[name])}`);
  }
});
