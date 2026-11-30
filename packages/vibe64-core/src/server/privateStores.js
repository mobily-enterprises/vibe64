// The stores that may hold secrets, and where they live: in the editor's private state (editor-private below the state
// root, Execution's editorPrivateState.js), which every session, agent and Preview has hidden though each runs as the
// editor's own account, so none reads a key, an Env value, a transcript, an archive or a backup there, or changes one.
// Each store keeps below editor-private the path it had below the state root before 1 Dec 2026:
// - AI connections: ai-connections/connections.json (OpenCode's providers and their keys) and
//   ai-connections/<engine>/<provider>/connection.json (each Codex and Claude Code provider's key);
// - Development Env values: projects/<key>/env/user-values.json;
// - Colleague's transcripts: colleague/<owner>/conversation.json and colleague/<learner>/learn/<thread>.json;
// - the state upgrades' backups: upgrades/backups/;
// - finished project archives: project-archives/ (a bundle is built where it was, and moves in once finished).
// What the engines keep for their own use stays where they run (their homes, their runtime folders), and so does what
// holds no secret beside a store (ai-connections/routing.json, a provider's sign-in status).
//
// Two releases move them. The first copies each file a store holds in the old place into the private state, reads the
// copy back and compares it, and records what it copied (its digest) in converted-stores.json there; from then on only
// the private copy is read or written. Copying is one way and once: a private copy is never replaced, and a file
// recorded as copied is never copied again, so a key the person removed since stays removed. State that old can come
// back at any time (a restore of an archive or a backup, a dev machine's state, a local installation's next start), so
// every place that takes such state in converts it first, for good (convertFormerStores), and the upgrade command's
// apply does too (the numbered upgrade 20261201-private-secret-stores). The release after removes each old copy, only
// where its private copy was verified, and refuses, naming each file, where it was not (removeFormerStores, the numbered
// upgrade 20261202-former-secret-stores-removed).
//
// Nothing is read through a link or as anything but a plain file or folder: a link or another kind of file where a
// store's folder or file should be is skipped and named, never followed. No value is ever reported, only paths.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, rm, rmdir, statfs } from "node:fs/promises";
import path from "node:path";
import { EDITOR_PRIVATE_STATE_FOLDER } from "@local/vibe64-execution/server/editorPrivateState";
import { writeFileAtomic, writeJsonFileAtomic } from "./atomicFile.js";

const CONVERTED_STORES_FILE = "converted-stores.json";
const PROJECTS_FOLDER = "projects";
// Room a copy leaves on the disk beyond what it copies, so the editor can still write after it.
const COPY_HEADROOM_BYTES = 256 * 1024 * 1024;

function requireSystemRoot(systemRoot) {
  if (!path.isAbsolute(systemRoot || "") || path.resolve(systemRoot) === path.parse(systemRoot).root) {
    throw new Error("The private stores require an absolute, non-root Vibe64 system directory.");
  }
  return path.resolve(systemRoot);
}

/**
 * A path below the editor's private state.
 * @param {string} systemRoot
 * @param {...string} parts
 */
function privateStatePath(systemRoot, ...parts) {
  return path.join(requireSystemRoot(systemRoot), EDITOR_PRIVATE_STATE_FOLDER, ...parts);
}

/**
 * The private folder of a project's runtime state, for a project runtime root <state root>/projects/<key>: the
 * secrets of that project (its Development Env values) are kept there.
 * @param {string} projectRuntimeRoot
 */
function privateProjectRoot(projectRuntimeRoot) {
  const root = path.resolve(String(projectRuntimeRoot || "").trim() || ".");
  const projects = path.dirname(root);
  if (!path.isAbsolute(String(projectRuntimeRoot || "")) || path.basename(projects) !== PROJECTS_FOLDER ||
      !path.basename(root) || root === projects) {
    throw Object.assign(
      new Error("A project's private state needs its runtime root below the state root's projects folder."),
      { code: "vibe64_project_private_root_invalid" }
    );
  }
  return privateStatePath(path.dirname(projects), PROJECTS_FOLDER, path.basename(root));
}

/** The entry at file, or null when it, or a folder on its way, is missing. */
function entryAt(file) {
  return lstat(file).catch(error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}

/**
 * The folders and plain files directly in folder, or [] when it is missing. A link or another kind of file is skipped
 * and named (relative to the state root).
 */
async function folderEntries(systemRoot, folder, skipped) {
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
  const kept = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() || entry.isFile()) kept.push(entry);
    else skipped.push(path.relative(systemRoot, path.join(folder, entry.name)));
  }
  return kept;
}

/** Whether the folder at relative (below the state root) is a plain folder: a link or another kind is skipped. */
async function plainFolder(systemRoot, relative, skipped) {
  const info = await entryAt(path.join(systemRoot, relative));
  if (!info) return false;
  if (info.isDirectory()) return true;
  skipped.push(relative);
  return false;
}

/** relative, when it is a plain file below the state root; a link or another kind of file is skipped. */
async function plainFile(systemRoot, relative, skipped) {
  const info = await entryAt(path.join(systemRoot, relative));
  if (!info) return [];
  if (info.isFile()) return [relative];
  skipped.push(relative);
  return [];
}

/** Every plain file below the folder at relative, at any depth. */
async function treeFiles(systemRoot, relative, skipped) {
  if (!await plainFolder(systemRoot, relative, skipped)) return [];
  const files = [];
  for (const entry of await folderEntries(systemRoot, path.join(systemRoot, relative), skipped)) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await treeFiles(systemRoot, child, skipped));
    else files.push(child);
  }
  return files;
}

/** The plain folders directly in the folder at relative. */
async function subfolders(systemRoot, relative, skipped) {
  if (!await plainFolder(systemRoot, relative, skipped)) return [];
  return (await folderEntries(systemRoot, path.join(systemRoot, relative), skipped))
    .filter(entry => entry.isDirectory()).map(entry => path.join(relative, entry.name));
}

async function aiConnectionFiles(systemRoot, skipped) {
  const files = await plainFile(systemRoot, path.join("ai-connections", "connections.json"), skipped);
  for (const engine of await subfolders(systemRoot, "ai-connections", skipped)) {
    for (const provider of await subfolders(systemRoot, engine, skipped)) {
      files.push(...await plainFile(systemRoot, path.join(provider, "connection.json"), skipped));
    }
  }
  return files;
}

async function envValueFiles(systemRoot, skipped) {
  const files = [];
  for (const project of await subfolders(systemRoot, PROJECTS_FOLDER, skipped)) {
    if (await plainFolder(systemRoot, path.join(project, "env"), skipped)) {
      files.push(...await plainFile(systemRoot, path.join(project, "env", "user-values.json"), skipped));
    }
  }
  return files;
}

async function colleagueTranscriptFiles(systemRoot, skipped) {
  const files = [];
  for (const owner of await subfolders(systemRoot, "colleague", skipped)) {
    files.push(...await plainFile(systemRoot, path.join(owner, "conversation.json"), skipped));
    if (!await plainFolder(systemRoot, path.join(owner, "learn"), skipped)) continue;
    for (const entry of await folderEntries(systemRoot, path.join(systemRoot, owner, "learn"), skipped)) {
      if (entry.isFile() && entry.name.endsWith(".json")) files.push(path.join(owner, "learn", entry.name));
    }
  }
  return files;
}

/** The JSON in the plain file at relative below the state root, or null when it is missing or not JSON. */
async function readJsonFile(systemRoot, relative, skipped) {
  if (!(await plainFile(systemRoot, relative, skipped)).length) return null;
  let handle;
  try {
    handle = await open(path.join(systemRoot, relative), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(await handle.readFile("utf8"));
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

// A project archive's bundle is finished once its lifecycle journal says the project's state is being removed (the
// archiver's own rule, vibe64-project's privateArchiveBundles.js), or, from before that journal, once it has its
// manifest. One still being built stays where it is built, which the archiver moves into the private state once done.
async function finishedArchiveFiles(systemRoot, skipped) {
  const files = [];
  for (const project of await subfolders(systemRoot, "project-archives", skipped)) {
    for (const bundle of await subfolders(systemRoot, project, skipped)) {
      const lifecycle = await readJsonFile(systemRoot, path.join(bundle, "lifecycle.json"), skipped);
      const steps = lifecycle?.steps || {};
      const finished = lifecycle
        ? steps["resources-removed"] === true && steps["source-removed"] === true && steps["state-removal-started"] === true
        : (await plainFile(systemRoot, path.join(bundle, "manifest.json"), [])).length > 0;
      if (finished) files.push(...await treeFiles(systemRoot, bundle, skipped));
    }
  }
  return files;
}

// Each store, by the files it holds below the state root, which its private copy holds below editor-private.
const PRIVATE_STORES = Object.freeze([
  Object.freeze({ id: "ai-connections", label: "AI connection key file(s)", list: aiConnectionFiles }),
  Object.freeze({ id: "env", label: "Development Env value file(s)", list: envValueFiles }),
  Object.freeze({ id: "colleague", label: "Colleague transcript(s)", list: colleagueTranscriptFiles }),
  Object.freeze({
    id: "upgrade-backups",
    label: "state upgrade backup file(s)",
    list: (systemRoot, skipped) => treeFiles(systemRoot, path.join("upgrades", "backups"), skipped)
  }),
  Object.freeze({ id: "project-archives", label: "finished project archive file(s)", list: finishedArchiveFiles })
]);

/**
 * The sha256 of the plain file at file, read through no link and never waiting on a FIFO, with its size; null when
 * nothing is there. Refuses, naming it, anything that is not a plain file.
 */
async function fileDigest(file, label = file) {
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    if (error.code === "ELOOP") throw new Error(`${label} is not a plain file; refusing to read it.`);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${label} is not a plain file; refusing to read it.`);
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return { digest: hash.digest("hex"), size: info.size };
  } finally {
    await handle.close();
  }
}

/**
 * Refuses an editor-private that is a link or another kind of file, before anything is read or made through it.
 * @param {string} systemRoot
 */
async function requirePrivateFolder(systemRoot) {
  const folder = privateStatePath(systemRoot);
  const info = await entryAt(folder);
  if (info && !info.isDirectory()) {
    throw new Error(`${folder} is not a folder (a link, or another kind of file); refusing to read or write the ` +
      "private stores through it. Inspect it: no session should change it.");
  }
}

/**
 * What converted-stores.json records: each file copied into the private state, by its path below the state root, with
 * the digest it had when it was copied and verified; allStores, once a conversion of every store has run on this
 * state (one of the upgrades' backups alone, before the upgrades, leaves it false).
 * @param {string} systemRoot
 * @returns {Promise<{ version: 1, copied: Record<string, string>, allStores: boolean }>}
 */
async function readConvertedStores(systemRoot) {
  const file = privateStatePath(systemRoot, CONVERTED_STORES_FILE);
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { version: 1, copied: {}, allStores: false };
    throw error;
  }
  let record = null;
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${file} is not a plain file.`);
    record = JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  } finally {
    await handle.close();
  }
  if (record?.version !== 1 || record.copied === null || typeof record.copied !== "object" || Array.isArray(record.copied) ||
      Object.values(record.copied).some(digest => !/^[a-f0-9]{64}$/u.test(String(digest))) ||
      ![undefined, true, false].includes(record.allStores)) {
    throw new Error(`${file} is not a record of the copied stores; inspect it before converting or removing them.`);
  }
  return { version: 1, copied: { ...record.copied }, allStores: record.allStores === true };
}

function writeConvertedStores(systemRoot, record) {
  return writeJsonFileAtomic(
    privateStatePath(systemRoot, CONVERTED_STORES_FILE),
    record,
    { directoryMode: 0o700, fileMode: 0o600 }
  );
}

/**
 * Copies one file into the private state, exclusively (never over a private copy), checks the copy's digest before it
 * is published and reads it back after.
 */
async function copyIntoPrivateState(systemRoot, relative, expected) {
  const former = path.join(systemRoot, relative);
  const target = privateStatePath(systemRoot, relative);
  const handle = await open(former, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const published = await writeFileAtomic(target, handle.createReadStream({ autoClose: false }), {
      directoryMode: 0o700,
      exclusive: true,
      fileMode: 0o600,
      beforePublish: async temporaryPath => (await fileDigest(temporaryPath))?.digest === expected
    });
    if (published === null) throw new Error(`${relative} changed while it was copied into the private state; retry.`);
  } finally {
    await handle.close();
  }
  const copied = await fileDigest(target, relative);
  if (copied?.digest !== expected) {
    throw new Error(`The private copy of ${relative} does not read back as the file it copies; inspect it.`);
  }
}

/**
 * Every store's files in the old place, with what its conversion would do to each: "copy" (no private copy yet),
 * "current" (copied already, or its private copy holds the same bytes), "kept" (left unread beside a private copy that
 * differs from it, or changed since it was copied).
 */
async function inspectFormerStores(systemRoot, record, storeIds = null) {
  const stores = [];
  const skipped = [];
  for (const store of PRIVATE_STORES.filter(entry => !storeIds || storeIds.includes(entry.id))) {
    const files = [];
    for (const relative of await store.list(systemRoot, skipped)) {
      const former = await fileDigest(path.join(systemRoot, relative), relative);
      if (!former) continue;
      const recorded = record.copied[relative];
      const copy = recorded === former.digest ? null : await fileDigest(privateStatePath(systemRoot, relative), relative);
      const action = recorded === former.digest || copy?.digest === former.digest ? "current"
        : copy || recorded ? "kept" : "copy";
      files.push({ relative, ...former, recorded, action, changed: Boolean(recorded) && recorded !== former.digest });
    }
    stores.push({ store, files });
  }
  return { stores, skipped };
}

async function requireRoomFor(systemRoot, bytes) {
  if (bytes === 0) return;
  const info = await statfs(requireSystemRoot(systemRoot));
  const available = Number(info.bavail) * Number(info.bsize);
  if (available < bytes + COPY_HEADROOM_BYTES) {
    throw new Error(`Copying the stores into the editor's private state needs ${bytes} bytes and leaves ` +
      `${COPY_HEADROOM_BYTES} free, but only ${available} bytes are available on its disk. Free some space first.`);
  }
}

/**
 * Converts state an editor before 1 Dec 2026 wrote: each store's files in the old place (where every session reads
 * and writes) are copied into the editor's private state, the copy read back and compared, and recorded. One way and
 * once: a private copy is never replaced, a file recorded as copied is never copied again (so one the editor removed
 * since stays removed), and the old copy stays, unread, until the release after removes it. With apply false it only
 * inspects and reports. Run as the editor's account, with its writers stopped. Reports counts and paths, never a value.
 * stores names the stores to convert (PRIVATE_STORES ids); every one by default.
 * @param {string} systemRoot
 * @param {{ apply?: boolean, report?: (level: string, message: string) => void, stores?: string[] | null }} [options]
 * @returns {Promise<{ copied: number, current: number, kept: number, skipped: number }>}
 */
async function convertFormerStores(systemRoot, { apply = true, report = () => {}, stores: storeIds = null } = {}) {
  requireSystemRoot(systemRoot);
  await requirePrivateFolder(systemRoot);
  const record = await readConvertedStores(systemRoot);
  const { stores, skipped } = await inspectFormerStores(systemRoot, record, storeIds);
  const counts = { copied: 0, current: 0, kept: 0, skipped: skipped.length };
  for (const relative of skipped) {
    report("warning", `${relative} is a link or another kind of file where a store's file or folder should be; ` +
      "it is not copied into the private state. Inspect it: no session should change it.");
  }
  const toCopy = stores.flatMap(({ files }) => files.filter(file => file.action === "copy"));
  await requireRoomFor(systemRoot, toCopy.reduce((sum, file) => sum + file.size, 0));
  for (const { store, files } of stores) {
    const pending = files.filter(file => file.action === "copy");
    for (const file of files.filter(entry => entry.action === "kept")) {
      report("warning", file.changed
        ? `${file.relative} changed since it was copied into the editor's private state; the private copy is the one read, and this one stays, unread.`
        : `${file.relative} differs from its copy in the editor's private state, which is the one read; this one stays, unread.`);
    }
    counts.current += files.filter(file => file.action === "current").length;
    counts.kept += files.filter(file => file.action === "kept").length;
    if (!pending.length) continue;
    if (!apply) {
      report("info", `${pending.length} ${store.label} to copy into the editor's private state.`);
      continue;
    }
    for (const file of pending) {
      await copyIntoPrivateState(systemRoot, file.relative, file.digest);
      record.copied[file.relative] = file.digest;
      counts.copied += 1;
    }
    report("info", `Copied ${pending.length} ${store.label} into the editor's private state, each read back and compared.`);
  }
  const recordedNow = stores.flatMap(({ files }) => files.filter(file => file.action === "current" && !file.recorded));
  for (const file of recordedNow) record.copied[file.relative] = file.digest;
  // A conversion of every store records that it ran, even when it copied nothing.
  if (!storeIds) record.allStores = true;
  if (apply && (!storeIds || counts.copied || recordedNow.length)) await writeConvertedStores(systemRoot, record);
  return counts;
}

/** Each folder on relative's way below root, deepest first, ending with root itself unless keepRoot. */
function foldersBelow(relative, root, { keepRoot = false } = {}) {
  const folders = [];
  for (let folder = path.dirname(relative); folder.startsWith(`${root}${path.sep}`); folder = path.dirname(folder)) {
    folders.push(folder);
  }
  return keepRoot ? folders : [...folders, root];
}

// The folders a store holds alone, which removing its old copies may empty: never one an engine runs in (a provider's
// home, a Colleague thread's folder), and never project-archives itself, where the archiver still builds each bundle.
const EMPTIED_FOLDERS = Object.freeze({
  "ai-connections": () => [],
  env: relative => [path.dirname(relative)],
  colleague: () => [],
  "upgrade-backups": relative => foldersBelow(relative, "upgrades"),
  "project-archives": relative => foldersBelow(relative, "project-archives", { keepRoot: true })
});

function unverifiedReason(file) {
  if (file.action === "copy") return "never copied into the editor's private state";
  return file.changed ? "changed since it was copied into the editor's private state"
    : "differs from its copy in the editor's private state";
}

/**
 * Removes each old copy below the state root of a store that is in the editor's private state now, only where its
 * private copy is verified: its sha256 is the one recorded when it was copied, or its private copy's. Any other old
 * file, and any link or other kind of file where a store's file or folder should be, refuses it, check and apply alike
 * and before anything is removed, naming each and why, never a value. A finished project archive never copied is one
 * the archiver has not moved in yet (it builds each where it always did and moves it in itself): it is left to the
 * archiver. Then removes the folders a store held alone that this emptied. With apply false it only inspects and
 * reports. Run as the editor's account, with its writers stopped.
 * @param {string} systemRoot
 * @param {{ apply?: boolean, report?: (level: string, message: string) => void }} [options]
 * @returns {Promise<{ removed: number }>}
 */
async function removeFormerStores(systemRoot, { apply = true, report = () => {} } = {}) {
  requireSystemRoot(systemRoot);
  await requirePrivateFolder(systemRoot);
  const record = await readConvertedStores(systemRoot);
  const { stores, skipped } = await inspectFormerStores(systemRoot, record);
  // A check in the same run as 20261201-private-secret-stores, before that applies (state taken in from before it): the
  // files it will copy are verified by its copy, and the apply, which follows it, checks them again.
  const copiedFirst = file => !apply && !record.allStores && file.action === "copy";
  const archiversOwn = (store, file) => store.id === "project-archives" && file.action === "copy";
  const unverified = [
    ...skipped.map(relative => `${relative}: a link or another kind of file, never read or removed`),
    ...stores.flatMap(({ store, files }) => files
      .filter(file => file.action !== "current" && !copiedFirst(file) && !archiversOwn(store, file))
      .map(file => `${file.relative}: ${unverifiedReason(file)}`))
  ];
  if (unverified.length) {
    throw Object.assign(new Error(`${unverified.length} old store file(s) below the state root are not verified as copied ` +
      "into the editor's private state, so none is removed. Inspect each, keep what matters in the private state, and " +
      `remove it by hand:\n${unverified.map(line => `- ${line}`).join("\n")}`), { code: "vibe64_former_stores_unverified" });
  }
  let removed = 0;
  for (const { store, files } of stores) {
    const verified = files.filter(file => file.action === "current");
    const left = files.length - verified.length;
    if (left && apply) report("info", `${left} ${store.label} not moved into the private state yet are left to the archiver.`);
    if (!verified.length) continue;
    if (!apply) {
      report("info", `${verified.length} ${store.label} to remove from below the state root, each verified in the private state.`);
      continue;
    }
    const emptied = new Set();
    for (const file of verified) {
      await rm(path.join(systemRoot, file.relative), { force: true });
      removed += 1;
      for (const folder of EMPTIED_FOLDERS[store.id](file.relative)) emptied.add(folder);
    }
    for (const folder of [...emptied].sort((a, b) => b.length - a.length)) {
      await rmdir(path.join(systemRoot, folder)).catch(error => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      });
    }
    report("info", `Removed ${verified.length} ${store.label} from below the state root, each verified in the private state.`);
  }
  return { removed };
}

export {
  PRIVATE_STORES,
  convertFormerStores,
  fileDigest,
  inspectFormerStores,
  privateProjectRoot,
  privateStatePath,
  readConvertedStores,
  removeFormerStores,
  requirePrivateFolder
};
