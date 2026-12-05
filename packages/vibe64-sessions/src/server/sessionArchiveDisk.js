import { lstat, readdir, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

// A session its archive keeps closed (it saved the session's recovery, and may have removed its files) is finished
// by the archive's record-keeping: the session's record written, its folder moved from active to archived. What can
// stop that is on disk, in Vibe64's own state, so Fix it with AI is told that state and Vibe64 checks it afterwards.

// Room the archive's move needs beyond the session's own folder: its index and the archive's own records.
const RECORD_HEADROOM_BYTES = 1024 * 1024;

/** Bytes in `folder` and below, links not followed; 0 when it is gone. */
async function folderBytes(folder) {
  const info = await lstat(folder).catch(() => null);
  if (!info) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await readdir(folder).catch(() => [])) total += await folderBytes(path.join(folder, name));
  return total;
}

async function freeBytes(folder) {
  const { bavail, bsize } = await statfs(folder);
  return Number(bavail) * Number(bsize);
}

function megabytes(bytes) {
  return `${Math.ceil(bytes / (1024 * 1024))} MB`;
}

/**
 * The session's folders where the archive keeps them (active, closing, archived: each entry named for it), its
 * recovery record, the throwaway files it left, and the room on the disk.
 * @param {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 */
async function archiveDiskState(runtime, sessionId) {
  const roots = runtime.store.paths();
  const places = [];
  for (const [place, root] of [
    ["active", roots.activeSessionsRoot],
    ["closing", roots.closingSessionsRoot],
    ["archived", roots.archivedSessionsRoot]
  ]) {
    const entries = (await readdir(root).catch(() => [])).filter((name) => name.startsWith(sessionId));
    places.push({ place, root, entries });
  }
  const metadata = (await runtime.store.readSession(sessionId).catch(() => null))?.metadata || {};
  const recovery = Object.fromEntries(Object.entries(metadata)
    .filter(([name]) => name.startsWith("source_recovery_") || name.startsWith("source_removed")));
  return {
    freeBytes: await freeBytes(roots.sessionsRoot).catch(() => null),
    places,
    recovery,
    sessionRoot: runtime.store.paths(sessionId).sessionRoot,
    temporaryLeftover: normalizeText(metadata.session_temp_leftover)
  };
}

/** The disk state, one fact a line, for the AI. */
function archiveDiskLines(disk) {
  return [
    ...disk.places.map(({ place, root, entries }) => `In ${place} (${root}): ${entries.length ? entries.join(", ") : "nothing of this session"}`),
    `Recovery record: ${Object.keys(disk.recovery).length ? JSON.stringify(disk.recovery) : "none saved"}`,
    `Throwaway files left: ${disk.temporaryLeftover || "none recorded"}`,
    `Free on the disk of the session records: ${disk.freeBytes === null ? "unknown" : megabytes(disk.freeBytes)}`
  ];
}

/**
 * What would stop the archive's record-keeping now, "" when nothing does: each folder it writes in takes a file,
 * and the disk has room for the session's folder.
 * @param {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 */
async function recordKeepingObstacle(runtime, sessionId) {
  const roots = runtime.store.paths();
  const { sessionRoot } = runtime.store.paths(sessionId);
  for (const folder of [sessionRoot, roots.closingSessionsRoot, roots.archivedSessionsRoot]) {
    if (!await lstat(folder).then((info) => info.isDirectory(), () => false)) continue;
    const probe = path.join(folder, `.vibe64-archive-check-${process.pid}`);
    try {
      await writeFile(probe, "");
    } catch (error) {
      return `Vibe64 can't write in ${folder}: ${normalizeText(error?.message)}`;
    } finally {
      await rm(probe, { force: true }).catch(() => null);
    }
  }
  const needed = await folderBytes(sessionRoot) + RECORD_HEADROOM_BYTES;
  const free = await freeBytes(roots.sessionsRoot);
  if (free < needed) {
    return `The disk of ${roots.sessionsRoot} has ${megabytes(free)} free; archiving this session's ${megabytes(needed)} folder needs more.`;
  }
  return "";
}

export { archiveDiskLines, archiveDiskState, recordKeepingObstacle };
