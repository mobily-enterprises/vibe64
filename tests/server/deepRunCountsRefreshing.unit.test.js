import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FILES, deepRunAtSize } from "./deepRunAtSizeFixture.js";

// 23 Dec 2026, after hot patch 2's editor restart: the first plan read of a 152-part run over 5,673 files counted for
// 94 s, and the reads that joined that count waited 55 and 40 s. Where every part must be counted again (here: the
// plan's Review and Deslop was sent, so the session's own changes moved), a view whose count takes over 2 s answers with
// the counts the record last kept, marked `refreshing`, and so does each view that joins it, while the count goes on.
const SIZE = { parts: 150, dirtyPerPart: 9 };
// 8.1 s on a 2-CPU test machine (23 Dec 2026; 9.9 s before the fixture's start commit was one fast-import), about
// 10 s on office: building the 5,550-file run 1.2 s, the plan and its first count 2.6 s, the Review's snapshot 1.0 s,
// the views that answer from the record after the 2 s they wait for a count, and the count of every part again.
const TIMEOUT_MS = 20_000;

test("a view that must count every part again answers with the last counts rather than wait, refreshing, and so does a view that joins it", { timeout: TIMEOUT_MS }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const run = await deepRunAtSize(t, { root, ...SIZE });
  const first = await run.view();
  // The plan's Review and Deslop is sent: the session's own changes moved, so every part is counted again.
  await run.sendReview();
  let release;
  run.counted.hold = new Promise((resolve) => { release = resolve; });
  try {
    let bound;
    // jskit-test: fixed-wait - a failure bound only: a view that waits for the count never answers before it
    const waited = new Promise((resolve) => { bound = setTimeout(() => resolve("waited"), 5000); });
    const answered = await Promise.race([Promise.all([run.view(), run.view()]), waited]);
    clearTimeout(bound);
    assert.notEqual(answered, "waited", "a view waited for the count of every part");
    for (const viewed of answered) {
      assert.equal(viewed.status.refreshing, true);
      assert.deepEqual(viewed.status.parts.map((part) => part.readInFull), first.status.parts.map((part) => part.readInFull));
    }
  } finally {
    release();
    run.counted.hold = null;
  }
  // Once counted, the view is the count's, with nothing refreshing, and the record keeps it.
  const settled = await run.viewSettled();
  assert.equal(settled.status.refreshing, undefined);
  assert.deepEqual(run.readInFull(settled.status), Array(SIZE.parts).fill(FILES - 1));
  const record = JSON.parse(await readFile(path.join(root, "at-size-session", "plans", "deep-run.json"), "utf8"));
  assert.equal(record.counts.parts.length, SIZE.parts);
  const again = await run.view();
  assert.deepEqual([again.queries, again.git], [0, ["rev-parse"]]);
});
