import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { EDITOR_PRIVATE_STATE_FOLDER } from "@local/vibe64-execution/server/editorPrivateState";
import { syncDirectory, writeFileAtomic } from "./atomicFile.js";
import { isPlainObject } from "./isPlainObject.js";
import { sha256Hex } from "./sha256Hex.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

export async function readUpgradeFile(filePath) {
  try {
    if (!(await lstat(filePath)).isFile()) throw new Error(`Upgrade requires a regular file: ${filePath}`);
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
// The upgrades' own folders, never a state file an upgrade changes: upgrades/, where editors before 1 Dec 2026 kept the
// ledger and the backups, and its place in the editor's private state, which holds them now.
const UPGRADES_OWN_FOLDERS = Object.freeze(["upgrades", path.join(EDITOR_PRIVATE_STATE_FOLDER, "upgrades")]);

function upgradesOwn(relative) {
  return UPGRADES_OWN_FOLDERS.some(folder => relative === folder || relative.startsWith(`${folder}${path.sep}`));
}

/**
 * Where an upgrade stages what it prepares: a folder of its own below the editor's private state, which every session
 * has hidden. Until 24 Dec 2026 it was in the temporary folder, which every session's commands write as the editor's
 * own user, so a session could replace a staged file before the apply copied it into the state; a 0700 folder there
 * cannot keep out the same user. stateRoot is the state root, never the filesystem's root (an upgrade that publishes
 * files outside its state, the provider credentials' clearing, still stages in its own state). A state root with no
 * private state yet (a new one) gets it, 0700, for the run, and loses it again, with each folder made for it, with the
 * last staging folder (removeStaging). A check that publishes nothing (create false) makes nothing for a state root that
 * does not exist: it gets the folder it would have, which is not there, since there is no state to read into it.
 * @param {string} stateRoot
 * @param {{ create: boolean }} run
 * @returns {Promise<{ temporaryRoot: string, privateRoot: string, madeRoot: string | null, made: boolean }>}
 */
async function makeStaging(stateRoot, { create }) {
  if (typeof stateRoot !== "string" || !path.isAbsolute(stateRoot) || path.resolve(stateRoot) === path.parse(stateRoot).root) {
    throw new Error(`A state upgrade stages below its state root's private state, and was given no state root (${JSON.stringify(stateRoot)}). ` +
      "Give it the absolute state root it upgrades.");
  }
  const privateRoot = path.join(stateRoot, EDITOR_PRIVATE_STATE_FOLDER);
  if (!create && !await lstat(stateRoot).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) return { temporaryRoot: path.join(privateRoot, "state-upgrade-staging-none"), privateRoot, madeRoot: null, made: false };
  const madeRoot = await mkdir(privateRoot, { recursive: true, mode: 0o700 }) ?? null;
  const temporaryRoot = await mkdtemp(path.join(privateRoot, "state-upgrade-staging-"));
  return { temporaryRoot, privateRoot, madeRoot, made: true };
}

/** Removes a staging folder, and each folder makeStaging made for it once nothing else is in it. */
async function removeStaging({ temporaryRoot, privateRoot, madeRoot = null, made = true }) {
  if (!made) return;
  await removeTree(temporaryRoot);
  if (!madeRoot) return;
  for (let folder = privateRoot; folder.startsWith(madeRoot); folder = path.dirname(folder)) {
    const removed = await rmdir(folder).then(() => true, (error) => {
      if (["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) return false;
      throw error;
    });
    if (!removed || folder === madeRoot) return;
  }
}

export async function verifyUpgradeParents(root, filePath) {
  const relative = path.relative(root, path.dirname(filePath));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("State upgrade path is outside its state directory.");
  }
  let current = root;
  for (const part of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    try {
      if (!(await lstat(current)).isDirectory()) throw new Error(`State upgrade requires a regular directory: ${current}`);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
  }
}
function parse(source, label) {
  if (source === null) return null;
  try {
    const value = JSON.parse(source);
    if (isPlainObject(value)) return value;
  } catch { /* Do not log saved content. */ }
  throw new Error(`${label} is invalid. Inspect it before upgrading state.`);
}
async function fileDigest(filePath) {
  try {
    if (!(await lstat(filePath)).isFile()) throw new Error(`Upgrade requires a regular file: ${filePath}`);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}
/**
 * Replaces destination with a copy of source, durably: the copy's data reaches the disk before it is renamed over
 * destination, and its folder after, with each folder made for it, so a power cut leaves the old file or the whole new
 * one, and a backup or manifest this returned for is on the disk.
 */
async function atomicCopy(source, destination) {
  const folder = path.dirname(destination);
  const made = await mkdir(folder, { recursive: true, mode: 0o700 });
  // The writer syncs the copy before its rename and its folder after.
  await writeFileAtomic(destination, (temporaryPath) => copyFile(source, temporaryPath), { directoryMode: 0o700, fileMode: 0o600 });
  await syncMadeFolders(folder, made);
}

/** Syncs each parent holding a folder mkdir just made (made: the first it made, or undefined). */
async function syncMadeFolders(folder, made) {
  if (made) for (let child = folder; child.startsWith(made); child = path.dirname(child)) await syncDirectory(path.dirname(child));
}

/**
 * Refuses, in the check before an apply's first change, an apply whose writes do not fit: what each pending upgrade's
 * check says its apply copies into its backups (upgradeWrites, each changed file before and after), what its
 * publication adds to the state (publishedBytes: what its files grow by, and the largest copy it writes beside the
 * file it replaces), and the most any one of them stages again below the private state, against the free space statfs
 * reports on each filesystem. Otherwise a full disk would stop the apply after it has begun, every rerun the same.
 * @param {{ backupRoot: string, backupBytes: number, stagedBytes: number, stateRoot?: string, stagingRoot?: string, publishedBytes?: number }[]} upgradeWrites
 */
export async function refuseShortSpace(upgradeWrites) {
  const needs = new Map();
  const add = async (folder, bytes) => {
    if (!bytes) return;
    let existing = folder;
    while (!await lstat(existing).then(() => true, (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) existing = path.dirname(existing);
    const { dev } = await stat(existing);
    const need = needs.get(dev) ?? { folder: existing, bytes: 0 };
    need.bytes += bytes;
    needs.set(dev, need);
  };
  const staging = new Map();
  for (const { backupRoot, backupBytes, stateRoot, stagingRoot = stateRoot, publishedBytes, stagedBytes } of upgradeWrites) {
    await add(backupRoot, backupBytes);
    if (!stateRoot) continue;
    await add(stateRoot, publishedBytes);
    // Staged where makeStaging stages it.
    const folder = path.join(stagingRoot, EDITOR_PRIVATE_STATE_FOLDER);
    staging.set(folder, Math.max(staging.get(folder) ?? 0, stagedBytes));
  }
  for (const [folder, bytes] of staging) await add(folder, bytes);
  const mib = (bytes) => Math.ceil(bytes / (1024 * 1024));
  for (const { folder, bytes } of needs.values()) {
    const { bavail, bsize } = await statfs(folder);
    const free = Number(bavail) * Number(bsize);
    if (free < bytes) {
      throw new Error(`Not enough free space for this apply: its backups, staged files and published state need ${mib(bytes)} MiB on the ` +
        `filesystem of ${folder}, which has ${mib(free)} MiB free. Free space there before upgrading.`);
    }
  }
}

// The file holding the begun time of the apply whose backups a folder holds (stateUpgradeRunBackupRoots).
const BEGUN_MARK = "begun-at";

/**
 * An update that holds none of a file's text, for an upgrade whose files together are too big to hold: its contents
 * written to temporaryRoot now when the preparation is staged, or left unstaged for a check that publishes nothing,
 * with the digest of what was read (original: the file's text or bytes, null for none; or originalDigest, its digest,
 * for a preparation that let the text go).
 * @param {{ temporaryRoot: string, stage: boolean, filePath: string, original?: string | Buffer | null, originalDigest?: string | null, contents: string | Buffer }} file
 */
export async function stagedUpgradeFile({ temporaryRoot, stage, filePath, original, contents, ...read }) {
  const originalDigest = Object.hasOwn(read, "originalDigest") ? read.originalDigest : original === null ? null : sha256Hex(original);
  if (!stage) return { filePath, originalDigest, unstaged: true };
  const replacementPath = path.join(temporaryRoot, randomUUID());
  await writeFile(replacementPath, contents, { flag: "wx", mode: 0o600 });
  return { filePath, originalDigest, replacementPath };
}

/**
 * This run's backup folder and the earlier runs' ones, for an upgrade that prepares again from what the state holds
 * whenever it runs: backupRoot the first time. An apply marks its folder with its begun time (begunAt, the ledger's
 * begun entry the runner gives it) before its first copy; a rerun of that begun apply, its check and its apply, resumes
 * in that folder, keeping the copies it made, since no earlier release starts on state an apply has begun. A folder
 * without that mark (a run before the ledger recorded begun entries, which the previous release, put back by a
 * rollout's rollback, may have made stale by writing since) or with another apply's mark is kept as it is, and the run
 * takes a new retry-N folder inside backupRoot. A check marks nothing.
 * @param {string} backupRoot
 * @param {{ begunAt?: string | null, apply?: boolean }} [run]
 * @returns {Promise<{ current: string, earlier: string[], resumed: boolean }>}
 */
export async function stateUpgradeRunBackupRoots(backupRoot, { begunAt = null, apply = false } = {}) {
  const earlier = [];
  let resumed = null;
  for (let attempt = 1; ; attempt += 1) {
    const candidate = attempt === 1 ? backupRoot : path.join(backupRoot, `retry-${attempt}`);
    try {
      await lstat(candidate);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (resumed) return { current: resumed, earlier, resumed: true };
      if (apply && begunAt) {
        await mkdir(candidate, { recursive: true, mode: 0o700 });
        await writeFileAtomic(path.join(candidate, BEGUN_MARK), begunAt, { directoryMode: 0o700, fileMode: 0o600 });
      }
      return { current: candidate, earlier, resumed: false };
    }
    if (begunAt && !resumed && await readUpgradeFile(path.join(candidate, BEGUN_MARK)) === begunAt) resumed = candidate;
    else earlier.push(candidate);
  }
}

/**
 * What everything below some state folders is now: each entry's path, type and mode, identity (device and inode), size,
 * and modification and change times to the nanosecond, as lstat gives them, never following a link. Any write, rename,
 * new or removed entry or change of mode below one changes it; reading changes nothing. One lstat per entry, far less
 * than reading what the entries hold.
 * @param {string} systemRoot
 * @param {string[]} folders absolute folders inside systemRoot, outside its upgrades folder
 */
async function stateFingerprint(systemRoot, folders) {
  const hash = createHash("sha256");
  const line = (entryPath, info) => hash.update(info
    ? `${entryPath}\0${info.mode}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\n`
    : `${entryPath}\0missing\n`);
  const status = (entryPath) => lstat(entryPath, { bigint: true }).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const visit = async (directory) => {
    const names = (await readdir(directory)).sort();
    const infos = await Promise.all(names.map((name) => status(path.join(directory, name))));
    for (const [index, name] of names.entries()) line(path.join(directory, name), infos[index]);
    for (const [index, name] of names.entries()) if (infos[index]?.isDirectory()) await visit(path.join(directory, name));
  };
  for (const folder of folders) {
    const relative = path.relative(systemRoot, folder || "");
    if (!path.isAbsolute(folder || "") || !relative || relative.startsWith("..") || path.isAbsolute(relative) ||
        upgradesOwn(relative)) {
      throw new Error("A state upgrade's inputs must be folders of its own state.");
    }
    const info = await status(folder);
    line(folder, info);
    if (info?.isDirectory()) await visit(folder);
  }
  return hash.digest("hex");
}

/**
 * One upgrade's hand-over from its check to its apply inside one apply (runStateUpgrades): the preparation its check
 * made, kept for an apply whose inputs have not changed since, so the apply publishes it instead of reading everything
 * again. Whatever is not taken goes with discard().
 */
export function createStateUpgradePlan() {
  const kept = new Map();
  // A preparation is what an upgrade's check made: staged files below its temporaryRoot, or, for an upgrade that
  // stages nothing (the stores' move keeps its plan of renames), none to remove.
  const remove = (preparation) => preparation?.temporaryRoot ? removeStaging(preparation) : undefined;
  async function keep(backupRoot, preparation) {
    if (kept.has(backupRoot)) await remove(kept.get(backupRoot));
    kept.set(backupRoot, preparation);
  }
  function take(backupRoot) {
    const preparation = kept.get(backupRoot) || null;
    kept.delete(backupRoot);
    return preparation;
  }
  async function discard() {
    const preparations = [...kept.values()];
    kept.clear();
    for (const preparation of preparations) await remove(preparation);
  }
  return Object.freeze({
    keep,
    take,
    discard
  });
}

/**
 * A single upgrade-owned manifest retains both sides of every file replacement.
 * This is intentionally separate from the general runner's lock and ledger.
 *
 * Each update names its `filePath` and either its new `contents` (null removes the file) or a `replacementPath` staged in
 * `temporaryRoot`, with what it read of the file: `original` (its text, null for none) or `originalDigest` (its sha256,
 * null for none), which an upgrade that must not hold every file's text gives instead.
 * `prepareUpdates(temporaryRoot, { stage })` returns the updates, or `{ updates, reusable }`. `stage` is false only for a
 * check whose preparation nothing publishes (a standalone check): the upgrade still reads and inspects everything an
 * apply would, refusing what an apply refuses, but may leave a replacement it would only discard unbuilt (an archive's
 * repacking), as `{ filePath, unstaged: true }`, which is counted and never published. An upgrade that names its `inputs`
 * (an async function giving the folders of its state its preparation reads, and nothing else) and is given a `plan`
 * (the runner gives one to the check and the apply of each upgrade it applies) prepares once: its check keeps what it
 * prepared with a fingerprint of those folders, and its apply publishes that when the fingerprint is unchanged (an
 * earlier upgrade of the same apply changed nothing there). It prepares again when they changed, or when its check's
 * preparation said `reusable: false` (it accepted, for the check, a state an apply refuses). Either way the apply
 * re-verifies each file it changes against what the check read, and backs it up, before the first change.
 */
export async function publishStateUpgradeFiles({
  systemRoot, stateRoot = systemRoot, apply, backupRoot, report, prepareUpdates, inputs = null, plan = null, upgradeWrites = null
}) {
  const manifestPath = path.join(backupRoot, "manifest.json");
  await verifyUpgradeParents(systemRoot, manifestPath);
  let manifest = parse(await readUpgradeFile(manifestPath), "State upgrade backup manifest");
  const relativeFile = (filePath) => {
    const relative = path.relative(systemRoot, filePath);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
        upgradesOwn(relative)) throw new Error("State upgrade contains a path outside its owned state.");
    return relative;
  };
  const handsOver = typeof inputs === "function" && Boolean(plan);
  const fingerprint = async () => stateFingerprint(systemRoot, await inputs());
  async function prepare(withFingerprint) {
    const read = withFingerprint ? await fingerprint() : null;
    const stage = apply || handsOver;
    const staging = await makeStaging(stateRoot, { create: stage });
    const { temporaryRoot } = staging;
    try {
      const prepared = await prepareUpdates(temporaryRoot, { stage });
      const { updates, reusable = true } = Array.isArray(prepared) ? { updates: prepared } : prepared;
      const changed = updates.filter((entry) => entry.replacementPath || entry.unstaged || entry.original !== entry.contents);
      if (stage && changed.some((entry) => entry.unstaged)) {
        throw new Error("A state upgrade left a file unstaged for a preparation that is published.");
      }
      report("info", `${changed.length} state file(s) to change.`);
      // What the apply copies into backupRoot (each file before and after) and stages again if it prepares again: an
      // unstaged replacement (an archive a check does not repack) counts as big as the file it replaces. Its publication
      // then adds to the state what each published file grows by (all of a new one), and a full copy of the file it
      // is publishing beside the one it replaces until the rename frees that.
      let backupBytes = 0;
      let stagedBytes = 0;
      let publishedBytes = 0;
      let publishingBytes = 0;
      for (const update of changed) {
        const before = Number((await lstat(update.filePath).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }))?.size ?? 0);
        const after = update.replacementPath ? Number((await lstat(update.replacementPath)).size)
          : update.unstaged ? before : update.contents === null ? 0 : Buffer.byteLength(update.contents);
        backupBytes += before + after;
        stagedBytes += after;
        publishedBytes += Math.max(0, after - before);
        publishingBytes = Math.max(publishingBytes, Math.min(before, after));
      }
      for (const update of changed) {
        update.relative = relativeFile(update.filePath);
        await verifyUpgradeParents(systemRoot, update.filePath);
        update.before = await fileDigest(update.filePath);
        // What the preparation read: its text, or (an upgrade that keeps no file's text) its digest, null for none.
        const read = Object.hasOwn(update, "originalDigest") ? update.originalDigest
          : Object.hasOwn(update, "original") ? (update.original === null ? null : sha256Hex(update.original)) : update.before;
        if (update.before !== read) {
          throw new Error(`Application state changed during preparation: ${update.relative}. Stop all writers before retrying.`);
        }
        const beforePath = path.join(backupRoot, "before", update.relative);
        await verifyUpgradeParents(backupRoot, beforePath);
        const saved = await fileDigest(beforePath);
        if (saved && saved !== update.before) {
          throw new Error(`State backup differs from the original: ${update.relative}. Inspect it before retrying.`);
        }
      }
      const published = publishedBytes + publishingBytes;
      const usable = reusable !== false;
      return {
        ...staging, changed, fingerprint: read, reusable: usable, backupBytes, stagedBytes, publishedBytes: published
      };
    } catch (error) {
      await removeStaging(staging);
      throw error;
    }
  }
  if (!manifest) {
    let preparation = null;
    if (handsOver && apply) {
      const checked = plan.take(backupRoot);
      if (checked) {
        if (checked.fingerprint === await fingerprint()) {
          preparation = checked;
          report("info", `Publishing the ${checked.changed.length} state file(s) the check prepared: nothing it read has changed since.`);
        } else {
          await removeStaging(checked);
          report("info", "What the check read has changed since (an earlier upgrade wrote there): preparing again.");
        }
      }
    }
    preparation ||= await prepare(handsOver && !apply);
    const { changed, temporaryRoot } = preparation;
    if (!apply) {
      const { backupBytes, stagedBytes, publishedBytes } = preparation;
      upgradeWrites?.push({ backupRoot, backupBytes, stagedBytes, stateRoot: systemRoot, stagingRoot: stateRoot, publishedBytes });
    }
    try {
      if (!apply && handsOver && preparation.reusable) {
        // Each file's digest stands for what the check read of it from here on.
        for (const update of changed) delete update.original;
        await plan.keep(backupRoot, preparation);
        preparation = null;
        return;
      }
      if (!apply || !changed.length) return;
      // No application file changes before every before/after copy is durable.
      manifest = { version: 1, files: [] };
      for (const update of changed) {
        const { relative, before } = update;
        if (await fileDigest(update.filePath) !== before) {
          throw new Error(`Application state changed during preparation: ${relative}. Stop all writers before retrying.`);
        }
        const beforePath = path.join(backupRoot, "before", relative);
        await verifyUpgradeParents(backupRoot, beforePath);
        if (before !== null) {
          const saved = await fileDigest(beforePath);
          if (saved && saved !== before) {
            throw new Error(`State backup differs from the original: ${relative}. Inspect it before retrying.`);
          }
          if (!saved) await atomicCopy(update.filePath, beforePath);
          if (await fileDigest(beforePath) !== before) throw new Error(`State backup could not be verified: ${relative}.`);
        }
        const afterPath = path.join(backupRoot, "after", relative);
        await verifyUpgradeParents(backupRoot, afterPath);
        let after = null;
        if (update.contents !== null) {
          const staged = update.replacementPath || path.join(temporaryRoot, randomUUID());
          if (!update.replacementPath) await writeFile(staged, update.contents, { mode: 0o600, flag: "wx" });
          await atomicCopy(staged, afterPath);
          after = await fileDigest(afterPath);
        }
        manifest.files.push({ path: relative, before, after });
      }
      const stagedManifest = path.join(temporaryRoot, "manifest.json");
      await writeFile(stagedManifest, json(manifest), { mode: 0o600 });
      await atomicCopy(stagedManifest, manifestPath);
    } finally {
      // A preparation kept for the apply stays until the apply takes it or the runner discards it.
      if (preparation) await removeStaging(preparation);
    }
  }
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.length ||
      new Set(manifest.files.map((entry) => entry?.path)).size !== manifest.files.length) {
    throw new Error(
      "State upgrade backup manifest is unsupported."
    );
  }
  // Preflight every original, replacement and destination before resuming writes.
  for (const entry of manifest.files) {
    if (!isPlainObject(entry) || typeof entry.path !== "string" || relativeFile(path.join(systemRoot, entry.path)) !== entry.path ||
        [entry.before, entry.after].some((value) => value !== null && !/^[a-f0-9]{64}$/u.test(value))) {
      throw new Error(
        "State upgrade backup manifest has an invalid file entry."
      );
    }
    await verifyUpgradeParents(systemRoot, path.join(systemRoot, entry.path));
    for (const side of ["before", "after"]) {
      await verifyUpgradeParents(backupRoot, path.join(backupRoot, side, entry.path));
      if (await fileDigest(path.join(backupRoot, side, entry.path)) !== entry[side]) {
        throw new Error(`State upgrade ${side} copy is missing or changed: ${entry.path}. Restore the backup before retrying.`);
      }
    }
    const current = await fileDigest(path.join(systemRoot, entry.path));
    if (current !== entry.before && current !== entry.after) {
      throw new Error(`Application state differs from both upgrade copies: ${entry.path}. Inspect it before retrying.`);
    }
  }
  report("info", `Verified ${manifest.files.length} backed-up state changes${apply ? "; finishing publication" : "; ready to resume"}.`);
  if (!apply) return;
  // Preserve the owner's publication order and prepared bytes on every retry.
  for (const entry of manifest.files) {
    const destination = path.join(systemRoot, entry.path);
    if (await fileDigest(destination) === entry.after) continue;
    if (entry.after === null) {
      await rm(destination);
      await syncDirectory(path.dirname(destination));
    } else {
      await atomicCopy(path.join(backupRoot, "after", entry.path), destination);
    }
    report("info", `Published state: ${entry.path}`);
  }
}

