import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import { archiveDiskLines, recordKeepingObstacle } from "../../packages/vibe64-sessions/src/server/sessionArchiveDisk.js";

const MEGABYTE = 1024 * 1024;

async function sessionFolder(t, bytes) {
  const sessionsRoot = await mkdtemp(path.join(tmpdir(), "vibe64-archive-disk-"));
  t.after(() => rm(sessionsRoot, { force: true, recursive: true }));
  const sessionRoot = path.join(sessionsRoot, "active", "disk-session");
  await mkdir(sessionRoot, { recursive: true });
  await writeFile(path.join(sessionRoot, "data.bin"), Buffer.alloc(bytes));
  const runtime = {
    store: {
      paths: (sessionId) => sessionId
        ? { sessionRoot }
        : {
          archivedSessionsRoot: path.join(sessionsRoot, "archived"),
          closingSessionsRoot: path.join(sessionsRoot, "closing"),
          sessionsRoot
        }
    }
  };
  return { runtime };
}

// The disk's free room, as statfs reports it: free blocks times block size.
function diskWithFreeBytes(t, free) {
  const statfs = mock.method(fsPromises, "statfs", async () => ({ bavail: free / 1024, bsize: 1024 }));
  syncBuiltinESMExports();
  t.after(() => {
    statfs.mock.restore();
    syncBuiltinESMExports();
  });
}

test("archive record-keeping is refused, with the room it needs, when the disk has less free than the session's folder and headroom", async (t) => {
  const { runtime } = await sessionFolder(t, 2 * MEGABYTE);
  diskWithFreeBytes(t, 2 * MEGABYTE);
  const obstacle = await recordKeepingObstacle(runtime, "disk-session");
  assert.match(obstacle, /^The disk of .+ has 2 MB free; archiving this session's 3 MB folder needs more\.$/u);
});

test("archive record-keeping finds no obstacle when the disk has room for the session's folder and headroom", async (t) => {
  const { runtime } = await sessionFolder(t, 2 * MEGABYTE);
  diskWithFreeBytes(t, 3 * MEGABYTE + 1024);
  assert.equal(await recordKeepingObstacle(runtime, "disk-session"), "");
});

test("the archive's disk lines say where the session's files are, what was saved and how much room is left", () => {
  const lines = archiveDiskLines({
    freeBytes: 5 * MEGABYTE,
    places: [
      { place: "active", root: "/s/active", entries: ["one", "one.tmp"] },
      { place: "archived", root: "/s/archived", entries: [] }
    ],
    recovery: { source_recovery_saved: "yes" },
    temporaryLeftover: ""
  });
  assert.deepEqual(lines, [
    "In active (/s/active): one, one.tmp",
    "In archived (/s/archived): nothing of this session",
    'Recovery record: {"source_recovery_saved":"yes"}',
    "Throwaway files left: none recorded",
    "Free on the disk of the session records: 5 MB"
  ]);
  const bare = archiveDiskLines({ freeBytes: null, places: [], recovery: {}, temporaryLeftover: "/tmp/x" });
  assert.deepEqual(bare, [
    "Recovery record: none saved",
    "Throwaway files left: /tmp/x",
    "Free on the disk of the session records: unknown"
  ]);
});
