import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startConnectedSync, stopConnectedSync } from "../../packages/vibe64-project/src/server/connectedAdapters/sync.js";

// A session has one watcher: two starts that overlap (two Preview starts, a restart racing a plain
// start) leave one, and stopping the session closes every watcher either started.
test("connected sync: overlapping starts of one session leave no watcher that stopping it cannot close", async t => {
  const source = await mkdtemp(path.join(tmpdir(), "vibe64-connected-sync-"));
  const sessionId = `sync-${path.basename(source)}`;
  const entries = [];
  t.after(async () => {
    await stopConnectedSync(sessionId);
    for (const entry of entries) await entry?.watcher.close();
    await rm(source, { recursive: true, force: true });
  });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reads = 0;
  // The first start's adapter reads are slow: the second start runs while they are under way.
  const watched = async () => {
    reads += 1;
    if (reads === 1) await gate;
    return new Map([[source, "https://github.com/example/lib"]]);
  };
  const start = () => startConnectedSync({ sessionId, sessionSourceRoot: source, watched, sync: async () => 0, reapply: async () => {} });
  const first = start();
  const second = start();
  release();
  entries.push(...await Promise.all([first, second]));
  await stopConnectedSync(sessionId);
  assert.deepEqual(entries.map(entry => entry.closed), [true, true]);
});
