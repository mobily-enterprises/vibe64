import path from "node:path";
import { lstat, mkdir, readFile, readdir, realpath, rm, unlink } from "node:fs/promises";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { tryAcquireExclusiveFileLock } from "@jskit-ai/kernel/server/support";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { isBeneathRefusal, withFolderBeneath } from "@local/vibe64-execution/server/filesBeneath";

const BACKUP_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
// The entries one run visits, each folder's in name order. A run that reaches it stops there with what it has removed,
// and records the entry it stopped at (BACKUP_SCAN_RESUME_FILE, in the project's runtime folder): the next run goes on
// from that entry, and one that reaches the end starts again at the top.
const BACKUP_SCAN_LIMIT = 100_000;
const BACKUP_SCAN_RESUME_FILE = "project-backups-resume.json";
const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

/** The names leading to the entry the last run stopped at, or none. */
async function readScanResume(file) {
  try {
    const names = JSON.parse(await readFile(file, "utf8"));
    return Array.isArray(names) && names.every((name) => typeof name === "string" && name) ? names : [];
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return [];
    throw error;
  }
}

/**
 * A project area's writes hold its lock; a second writer is told it is busy.
 */
async function withProjectAreaLock(stateRoot, name, busy, operation) {
  if (!path.isAbsolute(stateRoot) || path.resolve(stateRoot) === path.parse(stateRoot).root) {
    throw new Error("Project file areas require a project runtime directory.");
  }
  const lockRoot = path.join(stateRoot, "locks");
  await mkdir(lockRoot, { recursive: true, mode: 0o700 });
  if (await realpath(lockRoot) !== lockRoot) throw new Error("Project lock directory must not contain links.");
  const release = await tryAcquireExclusiveFileLock(path.join(lockRoot, `${name}.lock`));
  if (!release) throw new AppError(409, busy.message, { code: busy.code });
  try {
    return await operation();
  } finally {
    await release();
  }
}

/**
 * Project Backups mutations share this lock with retention maintenance.
 */
function withProjectBackupsLock(stateRoot, operation) {
  return withProjectAreaLock(stateRoot, "project-backups", {
    message: "Project backups are busy. Try again shortly.",
    code: "project_backups_busy"
  }, operation);
}

function withProjectDropZoneLock(stateRoot, operation) {
  return withProjectAreaLock(stateRoot, "project-drop-zone", {
    message: "Project Dropzone is busy. Try again shortly.",
    code: "project_drop_zone_busy"
  }, operation);
}

/**
 * Files expire individually. Never follow links or recursively remove a folder:
 * an agent can write here directly, independently of a browser upload's lease.
 * Each folder is held open while its entries are read, checked and removed
 * (withFolderBeneath), so a folder an agent swaps for a link meanwhile cannot
 * send a removal anywhere else.
 */
async function maintainProjectBackups({ stateRoot, dryRun = false, now = Date.now(), signal, scanLimit = BACKUP_SCAN_LIMIT } = {}) {
  const root = path.join(stateRoot, "backups");
  const result = { status: "success", reclaimedBytes: 0, eligibleBytes: 0, retainedBytes: 0, issues: [] };
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (error.code === "ENOENT") return result;
    throw error;
  }
  if (!rootInfo.isDirectory() || await realpath(root) !== root) {
    return { ...result, status: "partial", issues: [{ code: "project_backups_path_unverified" }] };
  }
  // Each kind of entry the run cannot verify is one issue with its count, however many such entries there are.
  const unverified = (code) => {
    const issue = result.issues.find((entry) => entry.code === code);
    if (issue) issue.count += 1;
    else result.issues.push({ code, count: 1 });
  };
  const resumeFile = path.join(stateRoot, BACKUP_SCAN_RESUME_FILE);
  const inspect = async () => {
    let entries = 0;
    let stoppedAt = null;
    const cutoff = Number(now) - BACKUP_RETENTION_MS;
    if (!Number.isFinite(cutoff)) throw new Error("Invalid backup maintenance time.");
    const resume = await readScanResume(resumeFile);
    async function visit(relativeDirectory, resumeAt) {
      signal?.throwIfAborted();
      try {
        await withFolderBeneath(root, relativeDirectory, ({ at, realPath }) => {
          if (realPath !== path.join(root, relativeDirectory)) throw new Error("project_backups_path_changed");
          return visitHeld(relativeDirectory, at, resumeAt);
        }, { links: "none" });
      } catch (error) {
        if (isBeneathRefusal(error)) throw new Error("project_backups_path_changed");
        throw error;
      }
    }
    // `resumeAt`: the names, from this folder down, of the entry the last run stopped at; the entries before it were
    // checked then, and are passed over.
    async function visitHeld(relativeDirectory, at, resumeAt) {
      for (const entry of (await readdir(at(), { withFileTypes: true })).sort(byName)) {
        signal?.throwIfAborted();
        if (stoppedAt) return;
        if (resumeAt.length && entry.name < resumeAt[0]) continue;
        const below = entry.name === resumeAt[0] ? resumeAt.slice(1) : [];
        resumeAt = [];
        if (++entries > scanLimit) {
          stoppedAt = [...relativeDirectory.split(path.sep).filter(Boolean), entry.name];
          result.issues.push({ code: "project_backups_scan_limit" });
          return;
        }
        const target = at(entry.name);
        let info;
        try {
          info = await lstat(target);
        } catch (error) {
          if (error.code === "ENOENT") continue;
          throw error;
        }
        if (info.isDirectory() && info.dev === rootInfo.dev) {
          await visit(path.join(relativeDirectory, entry.name), below);
        } else if (info.isFile() && info.dev === rootInfo.dev && info.nlink === 1) {
          const bytes = info.blocks * 512;
          if (Math.max(info.mtimeMs, info.ctimeMs) > cutoff) {
            result.retainedBytes += bytes;
            continue;
          }
          // Recheck identity in the held folder before unlinking. A newly
          // copied old file gets a fresh ctime and a full retention window.
          const current = await lstat(target).catch(error => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (!current || current.dev !== info.dev || current.ino !== info.ino ||
              current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) continue;
          result.eligibleBytes += bytes;
          if (!dryRun) {
            await unlink(target);
            result.reclaimedBytes += bytes;
          } else {
            result.retainedBytes += bytes;
          }
        } else {
          unverified("project_backups_entry_unverified");
        }
      }
    }
    await visit("", resume);
    if (!dryRun) {
      if (stoppedAt) await writeFileAtomic(resumeFile, JSON.stringify(stoppedAt), { fileMode: 0o600 });
      else if (resume.length) await rm(resumeFile, { force: true });
    }
    if (result.issues.length) result.status = "partial";
    return result;
  };
  return dryRun ? inspect() : withProjectBackupsLock(stateRoot, inspect);
}

export { BACKUP_RETENTION_MS, maintainProjectBackups, withProjectBackupsLock, withProjectDropZoneLock };
