import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { FILES, deepRunAtSize, fileName } from "./deepRunAtSizeFixture.js";

// 23 Dec 2026, after hot patch 2's editor restart: the first plan read of a 152-part run over 5,673 files counted for
// 94 s (84 s of counts), and the reads that joined that count waited 55 and 40 s. The counts are kept in the deep run's
// record with what they were worked out from, so a fresh process counts only what moved since
// (deepRunCountsRefreshing.unit.test.js: a view that must count every part again does not wait for it).
const FIXTURE = pathToFileURL(fileURLToPath(new URL("./deepRunAtSizeFixture.js", import.meta.url))).href;
const SIZE = { parts: 150, dirtyPerPart: 9 };
// 3.5 s alone on a 2-CPU test machine (23 Dec 2026, twice), 5.6 s there beside another at-size test file: building the
// 5,550-file run and its first view, then two plan views, each in a new Node process.
const TIMEOUT_MS = 11_000;

/** One plan view in a new Node process over the same session: what it found and what it cost. */
async function viewInNewProcess(root, run) {
  const config = JSON.stringify({ root, source: run.source, parts: SIZE.parts, metadata: run.metadata });
  const script = `const { atSizeSources } = await import(${JSON.stringify(FIXTURE)});
const run = atSizeSources(JSON.parse(process.argv[1]));
const viewed = await run.view();
process.stdout.write(JSON.stringify({ ...viewed, readInFull: viewed.status.parts.map((part) => part.readInFull) }));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, config], { maxBuffer: 64 * 1024 * 1024 });
  const { status: _status, ...viewed } = JSON.parse(stdout);
  return viewed;
}

test("after a restart, a plan view over a kept record counts only what moved since, at 150 parts over 5,550 files", { timeout: TIMEOUT_MS }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-restart-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const run = await deepRunAtSize(t, { root, ...SIZE });
  const first = await run.view();
  assert.equal(first.status.parts.length, SIZE.parts);
  // A new process, nothing moved: the record's counts, one Git call.
  const kept = await viewInNewProcess(root, run);
  assert.deepEqual(kept.readInFull, Array(SIZE.parts).fill(FILES - 1));
  assert.deepEqual([kept.queries, kept.hashed, kept.sourceReads, kept.snapshots, kept.git], [0, 0, 0, 0, ["rev-parse"]]);
  // While it was down a helper read part 12's last file and the session edited part 13's file, read as it was changed:
  // a new process counts their parts alone.
  await run.helperReads(11, [fileName(11, FILES - 1)]);
  await run.edit(12, 3);
  const moved = await viewInNewProcess(root, run);
  assert.deepEqual([moved.readInFull[11], moved.readInFull[12]], [FILES, FILES - 2]);
  assert.deepEqual([moved.parts, moved.queries, moved.snapshots], [[11, 12], 1, 0]);
  assert.ok(moved.hashed <= 2 * FILES, `${moved.hashed} files hashed`);
});
