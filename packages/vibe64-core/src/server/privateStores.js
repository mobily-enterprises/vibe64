// The stores that may hold secrets, and where they live: in the editor's private state (editor-private below the state
// root, Execution's editorPrivateState.js), which every session, agent and Preview has hidden though each runs as the
// editor's own account, so none reads a key, an Env value, a transcript, an archive or a backup there, or changes one.
// Each store is a folder of its own below editor-private, holding the paths it had below the state root before 1 Dec
// 2026:
// - AI connections: ai-connections/, with connections.json (OpenCode's providers and their keys) and
//   <engine>/<provider>/connection.json (each Codex and Claude Code provider's key);
// - Development Env values: projects/, with <key>/env/user-values.json;
// - Colleague's transcripts: colleague/, with <owner>/conversation.json and <learner>/learn/<thread>.json, and since
//   27 Dec 2026 each one's kept chats beside it (conversation-previous/, learn/<thread>-previous/);
// - the state upgrades' backups: upgrades/backups/;
// - finished project archives: project-archives/<slug>/<bundle>/, finished bundles alone (one being built is built where
//   it always was, below the state root, and its private part waits in project-archives-building; vibe64-project's
//   privateArchiveBundles.js).
// What the engines keep for their own use stays where they run (their homes, their runtime folders), and so does what
// holds no secret beside a store (ai-connections/routing.json, a provider's sign-in status).
//
// One upgrade moves them (20261201-private-secret-stores), by rename on the same filesystem, never by copy: nothing is
// read, hashed or copied, and no old copy is kept, since the ledger's begun entry keeps every earlier release off the
// state from the first change. A store that is its own folder below the state root (the backups, each finished bundle)
// is renamed into place whole; the files of a store that sit beside what stays (AI keys, Env values, Colleague
// transcripts) are gathered once, by rename, into a fixed-name folder in the private state (.<store>-gathering), which is
// renamed into place whole, so a store is there complete or not at all, and an apply stopped part way finishes the same
// gathering. Before any rename every path that moves is checked by lstat: a link, a special file, a plain file with a
// second name (a session holding it would reach the file once private) or one on another filesystem, or another mount
// of the same one (which a rename cannot cross either), is refused, naming
// each, and nothing moves. Each moved folder and file then gets the editor's modes (0700, 0600), and both parents are
// synced.
//
// Release 20 copied them instead, recording each copied file in converted-stores.json. On state its copy finished, the
// release after (20261202-former-secret-stores-removed) deletes each old copy that record names, unread. On state its
// copy was stopped in (no record of every store, and the ledger without its upgrade, so release 19 kept the old place),
// the move first deletes what that copy left in the private state, only what has the shape the copy writes, and refuses
// anything else, naming it; then it writes { version: 2, moving: true } to the same file, so an apply stopped after that
// knows the private state holds moved stores, not copies.
//
// Archived Learn transcripts: each archived lesson's teacher conversation, which Training's learning space kept in its
// practice archive bundle below the state root until 3 Dec 2026 (training/practice-archives/<learnerKey>/<attemptId>/
// conversation.json), and keeps since at the same path in the editor's private state; the bundle's record and project
// stay below the state root. 20261203-archived-learn-transcripts moves each one left there by rename, with the same
// checks before anything moves (a link, a special file, a second name, another filesystem or mount, or a place already taken is
// refused, naming each), file by file: each is in one place or the other, and an apply stopped part way moves the rest.
//
// The person's publishing store: the folder Publishing kept below the state root until 3 Dec 2026 (publishing/, with
// keys/keys.age, the npm, PyPI and GitHub tokens and Android signing keys sealed with the person's passphrase, its
// keys-index.json and licences.json), which a session could copy to guess the passphrase offline, and keeps since as
// publishing/ in the editor's private state. 20261203-publishing-private-store renames it there whole: every path in
// it is checked by lstat first (a link, a special file, a second name or an entry on another filesystem or mount anywhere in it,
// or its place there already taken, is refused, naming each), and each folder and file gets the editor's mode before
// the one rename, so an apply stopped at any point leaves the store whole in one place, which the next apply finishes.
//
// The trusted records (trustedSessionRecords.js): 20261203-trusted-records takes in every one an earlier release left
// below the state root, as it is, by rename (moveTrustedRecords); each record that joined them later is taken in by an
// upgrade of its own, the same way, and nothing else (moveLaterTrustedRecords).
//
// The browser loan's site lists (vibe64-browser-loan's browserSiteLists.js): browser-loan/site-lists.json, the lender's
// allow and block lists, written there from the start, so no upgrade moves them.
//
// No value is ever reported, only paths.

import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { EDITOR_PRIVATE_STATE_FOLDER } from "@local/vibe64-execution/server/editorPrivateState";
import { syncDirectory, writeJsonFileAtomic } from "./atomicFile.js";
import {
  entryAt,
  fileProblem,
  fingerprint,
  folderEntries,
  folderTree,
  kindProblem,
  planningContext,
  plainFolder,
  sameTree,
  storeFile,
  subfolders
} from "./privateStoreEntries.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const MOVE_RECORD_FILE = "converted-stores.json";
const PROJECTS_FOLDER = "projects";
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;
// The atomic writer's temporary file (vibe64-atomic-file), which a copy stopped part way leaves beside its file.
const TEMPORARY_FILE = /^\.vibe64-write-[0-9a-f-]+\.tmp$/u;
const BACKUPS_FOLDER = path.join("upgrades", "backups");
const ARCHIVES_FOLDER = "project-archives";
// Where a project archive's private part waits while its bundle is built, and a finished bundle is assembled before it
// joins the finished ones (vibe64-project's privateArchiveBundles.js).
const ARCHIVES_BUILDING_FOLDER = "project-archives-building";
const PRIVATE_STATE_PART = "private-state";
const PRACTICE_ARCHIVES_FOLDER = path.join("training", "practice-archives");
const PUBLISHING_FOLDER = "publishing";

/** An apply's step hook when none is given: a test's hook stops an apply after a step. */
async function noStep() {}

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

// Why an entry on another filesystem, or another mount of it, is refused: a rename cannot take it there, and nothing is
// copied.
const OTHER_FILESYSTEM = "on another filesystem than the editor's private state, or another mount of it, so it is never " +
  "copied there";

/** The mount points /proc/self/mountinfo names, in the order they were mounted; none where there is no such file. */
async function mountPoints() {
  let text;
  try {
    text = await readFile("/proc/self/mountinfo", "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  // Each line's fifth field, with a space, tab, newline or backslash in it written as an octal escape.
  return text.split("\n").filter(Boolean)
    .map(line => line.split(" ")[4].replace(/\\([0-7]{3})/gu, (_, code) => String.fromCharCode(Number.parseInt(code, 8))));
}

/**
 * Whether an entry (its path below the state root, and its st_dev) is where no rename into the editor's private state
 * reaches: another filesystem, or another mount of the same one (a bind mount), which st_dev does not tell apart and a
 * rename cannot cross either (EXDEV). A path's mount is the longest mount point above it. privateInfo is the private
 * folder's lstat, or the state root's where the folder is missing (the move makes it there); without either, nothing is
 * compared.
 * @param {string} systemRoot
 * @param {import("node:fs").Stats | null} privateInfo
 * @returns {Promise<(relative: string, dev: number) => boolean>}
 */
async function elsewhereThanPrivate(systemRoot, privateInfo) {
  if (!privateInfo) return () => false;
  const points = await mountPoints();
  const root = await realpath(systemRoot);
  const mountOf = relative => {
    const file = path.join(root, relative);
    let found = "";
    for (const point of points) {
      if (point.length > found.length && (file === point || file.startsWith(point.endsWith("/") ? point : `${point}/`))) found = point;
    }
    return found;
  };
  const privateMount = mountOf(EDITOR_PRIVATE_STATE_FOLDER);
  return (relative, dev) => dev !== privateInfo.dev || mountOf(relative) !== privateMount;
}

async function aiConnectionFiles(ctx) {
  const files = await storeFile(ctx, path.join("ai-connections", "connections.json"));
  for (const engine of await subfolders(ctx, "ai-connections")) {
    for (const provider of await subfolders(ctx, engine)) {
      files.push(...await storeFile(ctx, path.join(provider, "connection.json")));
    }
  }
  return files;
}

async function envValueFiles(ctx) {
  const files = [];
  for (const project of await subfolders(ctx, PROJECTS_FOLDER)) {
    if (await plainFolder(ctx, path.join(project, "env"))) {
      files.push(...await storeFile(ctx, path.join(project, "env", "user-values.json")));
    }
  }
  return files;
}

async function colleagueTranscriptFiles(ctx) {
  const files = [];
  for (const owner of await subfolders(ctx, "colleague")) {
    files.push(...await storeFile(ctx, path.join(owner, "conversation.json")));
    if (!await plainFolder(ctx, path.join(owner, "learn"))) continue;
    for (const entry of await folderEntries(ctx, path.join(ctx.systemRoot, owner, "learn"))) {
      if (entry.isFile() && entry.name.endsWith(".json")) files.push(...await storeFile(ctx, path.join(owner, "learn", entry.name)));
    }
  }
  return files;
}

/** The JSON in the plain file at file, or null when it is missing, not a plain file or not JSON. */
async function readSmallJson(file) {
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) return null;
    return JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle.close();
  }
}

/** Whether a bundle's lifecycle journal says its project's state is being removed: the archiver's own rule. */
function finishedLifecycle(lifecycle) {
  const steps = lifecycle?.steps || {};
  return steps["resources-removed"] === true && steps["source-removed"] === true && steps["state-removal-started"] === true;
}

/**
 * Every folder and file below the folder at relative (below the state root), to move whole. A link, a special file or
 * a plain file with a second name anywhere in it is refused, and so is an entry elsewhere than the private state, when
 * elsewhere (elsewhereThanPrivate's) is given: a mount point inside the folder, of another filesystem or of the same one,
 * which a rename would carry along, never moving its contents.
 * @param {{ systemRoot: string, refused: string[], seen: Array<[string, string]> }} ctx
 * @param {string} relative
 * @param {{ elsewhere?: (relative: string, dev: number) => boolean }} [options]
 * @returns {Promise<{ folders: string[], files: string[] }>} each relative to that folder
 */
async function treeEntries(ctx, relative, { elsewhere = () => false } = {}) {
  const folders = [];
  const files = [];
  const walk = async inside => {
    const folder = path.join(ctx.systemRoot, relative, inside);
    for (const name of (await readdir(folder)).sort()) {
      const child = path.join(inside, name);
      const info = await lstat(path.join(folder, name));
      if (elsewhere(path.join(relative, child), info.dev)) {
        ctx.refused.push(`${path.join(relative, child)}: ${OTHER_FILESYSTEM}`);
        continue;
      }
      if (info.isDirectory()) {
        ctx.seen.push([path.join(folder, name), fingerprint(info)]);
        folders.push(child);
        await walk(child);
        continue;
      }
      const problem = fileProblem(info);
      if (problem) ctx.refused.push(`${path.join(relative, child)}: ${problem}`);
      else files.push(child);
    }
  };
  await walk("");
  return { folders, files };
}

// A project archive's bundle is finished once its lifecycle journal says the project's state is being removed (the
// archiver's own rule, vibe64-project's privateArchiveBundles.js), or, from before that journal, once it has its
// manifest. One still being built stays where it is built, which the archiver moves into the private state once done.
async function finishedBundles(ctx) {
  const bundles = [];
  for (const project of await subfolders(ctx, ARCHIVES_FOLDER)) {
    for (const bundle of await subfolders(ctx, project)) {
      const lifecycle = await readSmallJson(path.join(ctx.systemRoot, bundle, "lifecycle.json"));
      const finished = lifecycle ? finishedLifecycle(lifecycle)
        : Boolean((await entryAt(path.join(ctx.systemRoot, bundle, "manifest.json")))?.isFile());
      if (finished) bundles.push(bundle);
    }
  }
  return bundles;
}

// The stores whose files sit beside what stays, each gathered once into its own folder below editor-private, with the
// shape of each path (below that folder) release 20's copy wrote there, and the old folders a move may empty.
const GATHERED_STORES = Object.freeze([
  Object.freeze({
    id: "ai-connections",
    label: "AI connection key file(s)",
    folder: "ai-connections",
    list: aiConnectionFiles,
    shape: /^(connections\.json|[^/]+\/[^/]+\/connection\.json)$/u,
    emptied: () => []
  }),
  Object.freeze({
    id: "env",
    label: "Development Env value file(s)",
    folder: PROJECTS_FOLDER,
    list: envValueFiles,
    shape: /^[^/]+\/env\/user-values\.json$/u,
    emptied: relative => [path.dirname(relative)]
  }),
  Object.freeze({
    id: "colleague",
    label: "Colleague transcript(s)",
    folder: "colleague",
    list: colleagueTranscriptFiles,
    shape: /^[^/]+\/(conversation\.json|learn\/[^/]+\.json)$/u,
    emptied: () => []
  })
]);

const gatheringFolder = store => `.${store.folder}-gathering`;

/** Each folder on relative's way below root, deepest first, ending with root itself unless keepRoot. */
function foldersBelow(relative, root, { keepRoot = false } = {}) {
  const folders = [];
  for (let folder = path.dirname(relative); folder.startsWith(`${root}${path.sep}`); folder = path.dirname(folder)) {
    folders.push(folder);
  }
  return keepRoot ? folders : [...folders, root];
}

/** Removes each folder that is empty now, deepest first; one that still holds something stays. */
async function removeEmptied(systemRoot, folders) {
  for (const folder of [...new Set(folders)].sort((a, b) => b.length - a.length)) {
    await rmdir(path.join(systemRoot, folder)).catch(error => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code)) throw error;
    });
  }
}

function refusal(lines, why) {
  return Object.assign(new Error(`${lines.length} path(s) ${why}, so nothing moves or is deleted. Inspect each as the ` +
    `editor's account with the editor stopped, remove what no session should have put there, and run the upgrade again:\n` +
    lines.map(line => `- ${line}`).join("\n")), { code: "vibe64_private_stores_refused" });
}

/**
 * The editor's private folder, refused when it is a link or another kind of file, before anything is read or made
 * through it; null when it is missing (a local installation's first start, or a check on state never started), which
 * the move makes on the state root's filesystem.
 * @param {string} systemRoot
 */
async function privateFolder(systemRoot) {
  const folder = privateStatePath(systemRoot);
  const info = await entryAt(folder);
  if (info && !info.isDirectory()) {
    throw new Error(`${folder} is not a folder (a link, or another kind of file); refusing to move the private stores ` +
      "into it. Inspect it: no session should change it.");
  }
  return info;
}

/**
 * converted-stores.json: release 20's record of its copy ({ version: 1, copied: { <path below the state root>:
 * <sha256> }, allStores }), "copied" once its copy reached every store and "partial" before; this move's mark
 * ({ version: 2, moving: true }), "moving"; or "none".
 * @param {string} systemRoot
 * @returns {Promise<{ state: "none" | "partial" | "copied" | "moving", copied: string[] }>}
 */
async function readMoveRecord(systemRoot) {
  const file = privateStatePath(systemRoot, MOVE_RECORD_FILE);
  const info = await entryAt(file);
  if (!info) return { state: "none", copied: [] };
  const record = info.isFile() ? await readSmallJson(file) : null;
  if (record?.version === 2 && record.moving === true) return { state: "moving", copied: [] };
  const copied = record?.version === 1 && record.copied !== null && typeof record.copied === "object" &&
    !Array.isArray(record.copied) ? Object.keys(record.copied) : null;
  const places = [...GATHERED_STORES.map(store => store.folder), BACKUPS_FOLDER, ARCHIVES_FOLDER];
  if (!copied || copied.some(relative => path.normalize(relative) !== relative || relative.split(path.sep).includes("..") ||
      !places.some(folder => relative.startsWith(`${folder}${path.sep}`)))) {
    throw new Error(`${file} is not a record of the stores' copy or move; inspect it before running the upgrade again.`);
  }
  return { state: record.allStores === true ? "copied" : "partial", copied };
}

/**
 * What release 20's copy left part way in the private state, on state its copy never finished: each store's private
 * folder, and its record. Every path in them must have the shape the copy writes there (or be the atomic writer's
 * temporary file); anything else, and any link or special file, is refused, named below the state root.
 */
async function copyLeftovers(ctx) {
  const roots = [];
  const check = async (folder, fits) => {
    const root = privateStatePath(ctx.systemRoot, folder);
    const info = await entryAt(root);
    if (!info) return;
    const label = relative => path.join(EDITOR_PRIVATE_STATE_FOLDER, folder, relative);
    if (!info.isDirectory()) {
      ctx.refused.push(`${label("")}: ${kindProblem(info)}`);
      return;
    }
    const walk = async inside => {
      for (const name of await readdir(path.join(root, inside))) {
        const child = path.join(inside, name);
        const entry = await lstat(path.join(root, child));
        if (entry.isDirectory()) {
          await walk(child);
        } else if (!entry.isFile()) {
          ctx.refused.push(`${label(child)}: ${kindProblem(entry)}`);
        } else if (!TEMPORARY_FILE.test(name) && !fits(child)) {
          ctx.refused.push(`${label(child)}: not what release 20's copy writes there`);
        }
      }
    };
    await walk("");
    roots.push(root);
  };
  for (const store of GATHERED_STORES) {
    await check(store.folder, relative => store.shape.test(relative));
    const gathering = await entryAt(privateStatePath(ctx.systemRoot, gatheringFolder(store)));
    if (gathering) ctx.refused.push(`${path.join(EDITOR_PRIVATE_STATE_FOLDER, gatheringFolder(store))}: a gathering folder with no move begun`);
  }
  await check(BACKUPS_FOLDER, () => true);
  await check(ARCHIVES_FOLDER, relative => relative.split(path.sep).length >= 3);
  const record = privateStatePath(ctx.systemRoot, MOVE_RECORD_FILE);
  if (await entryAt(record)) roots.push(record);
  return roots;
}

/**
 * The move's plan: what to delete first (release 20's partial copy), each gathered store's files, the backups' folder
 * and each finished bundle, every one with its old and new place; plus what was skipped and refused, and each entry it
 * read with its fingerprint, which an apply reusing the plan compares.
 */
async function planMove(systemRoot, record) {
  const ctx = planningContext(systemRoot);
  const plan = { record: record.state, leftovers: [], gathers: [], wholes: [], emptyBackups: false };
  if (record.state === "copied") return { plan, ctx };
  const elsewhere = await elsewhereThanPrivate(systemRoot, await privateFolder(systemRoot) ?? await entryAt(systemRoot));
  const moving = record.state === "moving";
  if (!moving) plan.leftovers = await copyLeftovers(ctx);
  // After the leftovers go, a store's private folder exists only once its move is done.
  const done = async folder => moving && Boolean(await entryAt(privateStatePath(systemRoot, folder)));
  const otherDevice = (relative, dev) => {
    if (elsewhere(relative, dev)) ctx.refused.push(`${relative}: ${OTHER_FILESYSTEM}`);
  };
  for (const store of GATHERED_STORES) {
    const gathering = privateStatePath(systemRoot, gatheringFolder(store));
    const resumed = moving && Boolean(await entryAt(gathering));
    if (await done(store.folder)) {
      if (resumed) ctx.refused.push(`${path.join(EDITOR_PRIVATE_STATE_FOLDER, gatheringFolder(store))}: beside its store's private folder`);
      continue;
    }
    const files = await store.list(ctx);
    for (const file of files) {
      otherDevice(file.relative, file.dev);
      const inside = path.relative(store.folder, file.relative);
      if (resumed && await entryAt(path.join(gathering, inside))) ctx.refused.push(`${file.relative}: also in ${path.join(EDITOR_PRIVATE_STATE_FOLDER, gatheringFolder(store), inside)}`);
    }
    if (files.length || resumed) plan.gathers.push({ store: store.id, files, resumed });
  }
  const backups = await entryAt(path.join(systemRoot, BACKUPS_FOLDER));
  if (backups && !backups.isDirectory()) {
    ctx.refused.push(`${BACKUPS_FOLDER}: ${kindProblem(backups)}`);
  } else if (backups) {
    ctx.seen.push([path.join(systemRoot, BACKUPS_FOLDER), fingerprint(backups)]);
    otherDevice(BACKUPS_FOLDER, backups.dev);
    const tree = await treeEntries(ctx, BACKUPS_FOLDER, { elsewhere });
    if (!await done(BACKUPS_FOLDER)) plan.wholes.push({ kind: "backups", relative: BACKUPS_FOLDER, dev: backups.dev, ino: backups.ino, ...tree });
    else if (tree.files.length) ctx.refused.push(`${BACKUPS_FOLDER}: beside ${path.join(EDITOR_PRIVATE_STATE_FOLDER, BACKUPS_FOLDER)}, which the move made`);
    else plan.wholes.push({ kind: "empty", relative: BACKUPS_FOLDER, folders: tree.folders });
  } else if (!await done(BACKUPS_FOLDER)) {
    // Missing as read: backups an upgrade before this one writes in the same apply make a reused plan stale.
    ctx.seen.push([path.join(systemRoot, BACKUPS_FOLDER), null]);
    plan.emptyBackups = true;
  }
  for (const bundle of await finishedBundles(ctx)) {
    const info = await lstat(path.join(systemRoot, bundle));
    otherDevice(bundle, info.dev);
    if (moving && await entryAt(privateStatePath(systemRoot, bundle))) {
      ctx.refused.push(`${bundle}: also in ${path.join(EDITOR_PRIVATE_STATE_FOLDER, bundle)}`);
      continue;
    }
    plan.wholes.push({ kind: "bundle", relative: bundle, dev: info.dev, ino: info.ino, ...await treeEntries(ctx, bundle, { elsewhere }) });
  }
  return { plan, ctx };
}

/**
 * Whether nothing a reused plan read has changed since: each folder it read and file it moves is as it was, and what
 * it found missing (seen null) is missing still.
 */
async function planStillHolds(planned) {
  for (const [file, seen] of planned.seen) {
    const info = await entryAt(file);
    if ((info ? fingerprint(info) : null) !== seen) return false;
  }
  return true;
}

/** Renames from to to, refusing another filesystem (never copying) or a place already taken. */
async function renameInto(systemRoot, from, to) {
  try {
    await rename(from, to);
  } catch (error) {
    const relative = path.relative(systemRoot, from);
    if (error.code === "EXDEV") throw refusal([`${relative}: on another filesystem than the editor's private state`], "cannot move by rename");
    if (["EEXIST", "ENOTEMPTY", "EISDIR", "ENOTDIR"].includes(error.code)) {
      throw refusal([`${relative}: ${path.relative(systemRoot, to)} is taken`], "cannot move by rename");
    }
    throw error;
  }
}

/** Gives a moved entry the editor's mode; one another account owns keeps its own, and is named. */
async function setMode(systemRoot, file, mode, report) {
  await chmod(file, mode).catch(error => {
    if (error.code !== "EPERM") throw error;
    report("warning", `${path.relative(systemRoot, file)} belongs to another account, so it keeps its owner and mode in ` +
      "the editor's private state; inspect it.");
  });
}

async function makePrivateFolder(folder) {
  await mkdir(folder, { recursive: true, mode: FOLDER_MODE });
}

/** Refuses, unchanged, a source that is not the entry the plan found. */
async function requireSame(systemRoot, file, { dev, ino }) {
  const info = await entryAt(file);
  // A plain file must still have one name: a second one, made since the check, is a way a session still reaches it.
  if (!info || info.dev !== dev || info.ino !== ino || info.isFile() && info.nlink !== 1) {
    throw new Error(`${path.relative(systemRoot, file)} changed since the upgrade's check; run the upgrade again.`);
  }
}

async function applyMove(systemRoot, plan, { report, afterStep }) {
  const step = async label => afterStep(label);
  let moved = 0;
  if (plan.record !== "moving") {
    for (const root of plan.leftovers) await removeTree(root);
    if (plan.leftovers.length) {
      report("info", `Deleted what release 20's copy left part way in the editor's private state (${plan.leftovers.length} ` +
        "place(s)), unread: release 19 kept using the stores below the state root, which move now.");
    }
    await writeJsonFileAtomic(
      privateStatePath(systemRoot, MOVE_RECORD_FILE),
      { version: 2, moving: true },
      { directoryMode: FOLDER_MODE, fileMode: FILE_MODE }
    );
    await step("move: begun");
  }
  for (const { store: id, files } of plan.gathers) {
    const store = GATHERED_STORES.find(entry => entry.id === id);
    const gathering = privateStatePath(systemRoot, gatheringFolder(store));
    await makePrivateFolder(gathering);
    const synced = new Set([gathering]);
    for (const file of files) {
      const from = path.join(systemRoot, file.relative);
      const to = path.join(gathering, path.relative(store.folder, file.relative));
      await requireSame(systemRoot, from, file);
      await makePrivateFolder(path.dirname(to));
      await renameInto(systemRoot, from, to);
      await setMode(systemRoot, to, FILE_MODE, report);
      synced.add(path.dirname(from));
      for (let folder = path.dirname(to); folder.startsWith(gathering); folder = path.dirname(folder)) synced.add(folder);
      await step(`move: ${file.relative}`);
    }
    for (const folder of synced) await syncDirectory(folder);
    await renameInto(systemRoot, gathering, privateStatePath(systemRoot, store.folder));
    await syncDirectory(privateStatePath(systemRoot));
    await removeEmptied(systemRoot, files.flatMap(file => store.emptied(file.relative)));
    moved += files.length;
    report("info", `Moved ${files.length} ${store.label} into the editor's private state by rename.`);
    await step(`move: ${store.folder} into place`);
  }
  if (plan.emptyBackups) await makePrivateFolder(privateStatePath(systemRoot, BACKUPS_FOLDER));
  for (const whole of plan.wholes) {
    const from = path.join(systemRoot, whole.relative);
    if (whole.kind === "empty") {
      await removeEmptied(systemRoot, [...whole.folders.map(folder => path.join(whole.relative, folder)), whole.relative, "upgrades"]);
      continue;
    }
    const to = privateStatePath(systemRoot, whole.relative);
    await requireSame(systemRoot, from, whole);
    await makePrivateFolder(path.dirname(to));
    await renameInto(systemRoot, from, to);
    await setMode(systemRoot, to, FOLDER_MODE, report);
    for (const folder of whole.folders) await setMode(systemRoot, path.join(to, folder), FOLDER_MODE, report);
    for (const file of whole.files) await setMode(systemRoot, path.join(to, file), FILE_MODE, report);
    await syncDirectory(path.dirname(from));
    await syncDirectory(path.dirname(to));
    await removeEmptied(systemRoot, [whole.kind === "backups" ? "upgrades" : path.dirname(whole.relative)]);
    moved += 1;
    report("info", whole.kind === "backups"
      ? "Moved the state upgrades' backups into the editor's private state by rename."
      : `Moved the finished project archive ${whole.relative} into the editor's private state by rename.`);
    await step(`move: ${whole.relative}`);
  }
  return moved;
}

/**
 * Moves the stores an editor before 1 Dec 2026 kept below the state root (where every session reads and writes) into
 * the editor's private state, by rename, as this file's header says. With apply false it only inspects and reports,
 * refusing what an apply refuses. planned, a plan this returned for a check, is reused by the apply when nothing it
 * read has changed since. afterStep(label) runs after each step of an apply (each rename, and the mark of
 * a move begun). Run as the editor's account, with its writers stopped. Reports counts and paths, never a value.
 * @param {string} systemRoot
 * @param {{ apply?: boolean, report?: (level: string, message: string) => void, planned?: object | null,
 *   afterStep?: (label: string) => Promise<void> | void }} [options]
 * @returns {Promise<{ moved: number, planned: object }>}
 */
async function moveFormerStores(systemRoot, { apply = true, report = () => {}, planned = null, afterStep = noStep } = {}) {
  systemRoot = requireSystemRoot(systemRoot);
  let reused = planned && await planStillHolds(planned) ? planned : null;
  if (!reused) {
    const record = await readMoveRecord(systemRoot);
    const { plan, ctx } = await planMove(systemRoot, record);
    for (const relative of ctx.skipped) {
      report("warning", `${relative} is a link or another kind of file where a store's file or folder should be; it is ` +
        "left where it is, never followed. Inspect it: no session should change it.");
    }
    if (ctx.refused.length) throw refusal(ctx.refused, "where a store moves are not plain files and folders of the stores alone");
    reused = { ...plan, seen: ctx.seen };
  }
  const plan = reused;
  if (plan.record === "copied") {
    report("info", "The stores are in the editor's private state already: release 20 copied the stores here (its record " +
      "names every one), so nothing moves, and 20261202-former-secret-stores-removed deletes the old copies.");
    return { moved: 0, planned: plan };
  }
  if (!apply) {
    if (plan.leftovers.length) {
      report("info", `Release 20's copy left ${plan.leftovers.length} place(s) in the editor's private state part way; ` +
        "the apply deletes them, unread, before the stores move.");
    }
    for (const { store: id, files } of plan.gathers) {
      if (files.length) report("info", `${files.length} ${GATHERED_STORES.find(store => store.id === id).label} to move into the editor's private state by rename.`);
    }
    const backups = plan.wholes.filter(whole => whole.kind === "backups").length;
    const bundles = plan.wholes.filter(whole => whole.kind === "bundle").length;
    if (backups) report("info", `${backups} state upgrade backups folder(s) to move into the editor's private state by rename.`);
    if (bundles) report("info", `${bundles} finished project archive(s) to move into the editor's private state by rename.`);
    return { moved: 0, planned: plan };
  }
  return { moved: await applyMove(systemRoot, plan, { report, afterStep }), planned: plan };
}

// The old folders a store held alone, which deleting release 20's old copies may empty: never one an engine runs in (a
// provider's home, a Colleague thread's folder), and never project-archives itself, where the archiver builds bundles.
function emptiedByRemoval(relative) {
  if (relative.startsWith(`${PROJECTS_FOLDER}${path.sep}`)) return [path.dirname(relative)];
  if (relative.startsWith(`${BACKUPS_FOLDER}${path.sep}`)) return foldersBelow(relative, "upgrades");
  if (relative.startsWith(`${ARCHIVES_FOLDER}${path.sep}`)) return foldersBelow(relative, ARCHIVES_FOLDER, { keepRoot: true });
  return [];
}

/** The names in folder, or none when it is missing. */
async function namesIn(folder) {
  try {
    return await readdir(folder);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * What release 20's archiver left part way in the finished store, which this release keeps for finished bundles alone:
 * a bundle's private part, kept in its private bundle while the bundle is built ("part"), and a bundle it moved entry
 * by entry and did not finish ("partWay", resumed in project-archives-building, where it is gathered). What would stop
 * one of the gathering's renames is refused here, before anything changes: a place already taken, an entry in both
 * halves, a link, a second name, or an entry on another filesystem than the private state, or another mount of it
 * (elsewhere, elsewhereThanPrivate's).
 */
async function archiveStragglers(systemRoot, ctx, recorded, elsewhere) {
  const items = [];
  const kept = privateStatePath(systemRoot, ARCHIVES_FOLDER);
  const building = privateStatePath(systemRoot, ARCHIVES_BUILDING_FOLDER);
  const bundlesIn = async root => {
    const found = [];
    for (const slug of await folderEntries(ctx, root)) {
      if (!slug.isDirectory()) continue;
      for (const bundle of await folderEntries(ctx, path.join(root, slug.name))) {
        if (bundle.isDirectory() && !bundle.name.endsWith(`.${PRIVATE_STATE_PART}`)) found.push(path.join(slug.name, bundle.name));
      }
    }
    return found;
  };
  for (const bundle of await bundlesIn(kept)) {
    const privateBundle = path.join(kept, bundle);
    if (await entryAt(path.join(privateBundle, "lifecycle.json"))) continue;
    const names = await readdir(privateBundle);
    const built = path.join(systemRoot, ARCHIVES_FOLDER, bundle);
    // Release 20's archiver moved a finished bundle's lifecycle journal last: one still where the bundle was built,
    // and not the old copy its record names, is a move it did not finish. A bundle from before the journal has none.
    const journal = path.join(ARCHIVES_FOLDER, bundle, "lifecycle.json");
    if (names.length === 1 && names[0] === PRIVATE_STATE_PART) {
      if (await entryAt(path.join(building, `${bundle}.${PRIVATE_STATE_PART}`))) {
        ctx.refused.push(`${path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_FOLDER, bundle)}: its private part is also in ${path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_BUILDING_FOLDER)}`);
      } else {
        items.push({ kind: "part", bundle });
      }
    } else if (!recorded.has(journal) && finishedLifecycle(await readSmallJson(path.join(built, "lifecycle.json")))) {
      if (await entryAt(path.join(building, bundle))) {
        ctx.refused.push(`${path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_FOLDER, bundle)}: also in ${path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_BUILDING_FOLDER, bundle)}`);
      } else {
        items.push({ kind: "partWay", bundle, start: true });
      }
    } else if (!names.includes("manifest.json")) {
      ctx.skipped.push(path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_FOLDER, bundle));
    }
  }
  // A gathering an earlier run of this upgrade began, finished from where it stopped: its built half is gone once every
  // entry has left it. This release's archiver, stopped while finishing a bundle there (privateArchiveBundles.js), leaves
  // one with no built half either, and its private part may wait beside it: that part goes inside it first, as the
  // archiver's own finishing does, so no bundle takes its place without it.
  for (const bundle of await bundlesIn(building)) {
    const built = await entryAt(path.join(systemRoot, ARCHIVES_FOLDER, bundle));
    const part = Boolean(await entryAt(`${path.join(building, bundle)}.${PRIVATE_STATE_PART}`));
    if (!built || built.isDirectory()) items.push({ kind: "partWay", bundle, start: false, part });
  }
  for (const item of items.filter(entry => entry.kind === "partWay")) {
    const built = path.join(systemRoot, ARCHIVES_FOLDER, item.bundle);
    const gathered = item.start ? path.join(kept, item.bundle) : path.join(building, item.bundle);
    const taken = new Set(await readdir(gathered));
    const builtNames = await namesIn(built);
    if (item.part && (taken.has(PRIVATE_STATE_PART) || builtNames.includes(PRIVATE_STATE_PART))) {
      ctx.refused.push(`${path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_BUILDING_FOLDER, item.bundle)}: holds a private part, and another waits beside it`);
    }
    for (const name of builtNames) {
      const info = await lstat(path.join(built, name));
      if (taken.has(name)) ctx.refused.push(`${path.join(ARCHIVES_FOLDER, item.bundle, name)}: also in its private bundle`);
      else if (!info.isDirectory() && fileProblem(info)) ctx.refused.push(`${path.join(ARCHIVES_FOLDER, item.bundle, name)}: ${fileProblem(info)}`);
      else if (elsewhere(path.join(ARCHIVES_FOLDER, item.bundle, name), info.dev)) ctx.refused.push(`${path.join(ARCHIVES_FOLDER, item.bundle, name)}: ${OTHER_FILESYSTEM}`);
    }
  }
  return items;
}

async function gatherStragglers(systemRoot, items, step) {
  const kept = privateStatePath(systemRoot, ARCHIVES_FOLDER);
  const building = privateStatePath(systemRoot, ARCHIVES_BUILDING_FOLDER);
  for (const item of items) {
    const privateBundle = path.join(kept, item.bundle);
    const assembling = path.join(building, item.bundle);
    if (item.kind === "part") {
      const to = `${assembling}.${PRIVATE_STATE_PART}`;
      await makePrivateFolder(path.dirname(to));
      await renameInto(systemRoot, path.join(privateBundle, PRIVATE_STATE_PART), to);
      await syncDirectory(path.dirname(to));
      await rmdir(privateBundle);
      await removeEmptied(systemRoot, [path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_FOLDER, path.dirname(item.bundle))]);
      await syncDirectory(kept);
      await step(`removal: ${path.join(ARCHIVES_FOLDER, item.bundle)} private part`);
      continue;
    }
    if (item.start) {
      await makePrivateFolder(path.dirname(assembling));
      await renameInto(systemRoot, privateBundle, assembling);
      await step(`removal: ${path.join(ARCHIVES_FOLDER, item.bundle)} to gather`);
    }
    const built = path.join(systemRoot, ARCHIVES_FOLDER, item.bundle);
    const names = (await namesIn(built)).sort((a, b) => Number(a === "lifecycle.json") - Number(b === "lifecycle.json") || a.localeCompare(b));
    for (const name of names) {
      await renameInto(systemRoot, path.join(built, name), path.join(assembling, name));
      await step(`removal: ${path.join(ARCHIVES_FOLDER, item.bundle, name)}`);
    }
    if (item.part) {
      await renameInto(systemRoot, `${assembling}.${PRIVATE_STATE_PART}`, path.join(assembling, PRIVATE_STATE_PART));
      await step(`removal: ${path.join(ARCHIVES_FOLDER, item.bundle)} private part inside`);
    }
    await syncDirectory(assembling);
    // Gone already where an earlier run stopped after removing it.
    await rmdir(built).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    await removeEmptied(systemRoot, [path.join(ARCHIVES_FOLDER, path.dirname(item.bundle))]);
    await makePrivateFolder(path.dirname(privateBundle));
    await renameInto(systemRoot, assembling, privateBundle);
    await syncDirectory(path.dirname(privateBundle));
    await removeEmptied(systemRoot, [path.join(EDITOR_PRIVATE_STATE_FOLDER, ARCHIVES_BUILDING_FOLDER, path.dirname(item.bundle))]);
    await step(`removal: ${path.join(ARCHIVES_FOLDER, item.bundle)} gathered`);
  }
}

/**
 * On state release 20's copy finished: deletes each old copy below the state root its record names, unread (a file
 * the person changed or a session planted there since was never read by release 20 or after, and goes with it), and
 * the folders a store held alone that this empties; gathers once, by rename, what release 20's archiver left part way
 * in the finished store; then deletes the record. A file below the state root its record does not name (planted
 * since) stays. On state this release moved, there is no old copy, and only the move's mark goes. With apply false it
 * only inspects and reports. Run as the editor's account, with its writers stopped.
 * @param {string} systemRoot
 * @param {{ apply?: boolean, report?: (level: string, message: string) => void,
 *   afterStep?: (label: string) => Promise<void> | void }} [options]
 * @returns {Promise<{ removed: number }>}
 */
async function removeFormerCopies(systemRoot, { apply = true, report = () => {}, afterStep = noStep } = {}) {
  systemRoot = requireSystemRoot(systemRoot);
  const privateInfo = await privateFolder(systemRoot);
  const step = async label => afterStep(label);
  const record = await readMoveRecord(systemRoot);
  // Only a copy release 20 finished left old copies, and only then did its editor run, and its archiver with it. A
  // partial record (its copy stopped part way) is what this release's move deletes first; in a check run beside that
  // move, before it applies, nothing here is release 20's.
  const copiedAll = record.state === "copied";
  const present = [];
  for (const relative of copiedAll ? record.copied : []) {
    const info = await entryAt(path.join(systemRoot, relative));
    if (info && !info.isDirectory()) present.push(relative);
  }
  const ctx = planningContext(systemRoot);
  const stragglers = copiedAll
    ? await archiveStragglers(systemRoot, ctx, new Set(record.copied), await elsewhereThanPrivate(systemRoot, privateInfo))
    : [];
  for (const relative of ctx.skipped) {
    report("warning", `${relative} is not a bundle this release keeps in its finished store, nor one it can gather; it is left where it is.`);
  }
  if (ctx.refused.length) throw refusal(ctx.refused, "of what release 20's archiver left part way cannot be gathered by rename");
  if (!apply) {
    if (present.length) report("info", `${present.length} old file(s) release 20 copied to delete from below the state root, unread.`);
    if (stragglers.length) report("info", `${stragglers.length} project archive(s) release 20's archiver left part way to gather by rename.`);
    return { removed: 0 };
  }
  for (const relative of present) {
    await unlink(path.join(systemRoot, relative));
    await step(`removal: ${relative}`);
  }
  await removeEmptied(systemRoot, present.flatMap(emptiedByRemoval));
  await gatherStragglers(systemRoot, stragglers, step);
  if (record.state !== "none") {
    await rm(privateStatePath(systemRoot, MOVE_RECORD_FILE), { force: true });
    await syncDirectory(privateStatePath(systemRoot));
    await step("removal: record");
  }
  return { removed: present.length };
}

/**
 * The archived Learn transcripts below the state root, training/practice-archives/<learnerKey>/<attemptId>/
 * conversation.json, each a plain file of one name or refused; a link where a folder should be is skipped and named.
 */
async function archivedLearnTranscripts(ctx) {
  const files = [];
  if (!await plainFolder(ctx, "training")) return files;
  for (const learner of await subfolders(ctx, PRACTICE_ARCHIVES_FOLDER)) {
    for (const attempt of await subfolders(ctx, learner)) files.push(...await storeFile(ctx, path.join(attempt, "conversation.json")));
  }
  return files;
}

/**
 * Moves each archived Learn transcript into the editor's private state, at its path there, by rename (the check, with
 * apply false, moves nothing). Every path is checked before anything moves; a refusal names each and moves nothing.
 * @param {string} systemRoot
 * @param {{ apply?: boolean, report?: (level: string, message: string) => void }} [options]
 * @returns {Promise<{ moved: number }>}
 */
async function moveArchivedLearnTranscripts(systemRoot, { apply = true, report = () => {} } = {}) {
  systemRoot = requireSystemRoot(systemRoot);
  const ctx = planningContext(systemRoot);
  const files = await archivedLearnTranscripts(ctx);
  for (const relative of ctx.skipped) {
    report("warning", `${relative} is a link or another kind of file where an archived Learn transcript or its folder ` +
      "should be; it is left where it is, never followed. Inspect it: no session should change it.");
  }
  const privateInfo = files.length ? await privateFolder(systemRoot) ?? await lstat(systemRoot) : null;
  const elsewhere = await elsewhereThanPrivate(systemRoot, privateInfo);
  for (const file of files) {
    if (elsewhere(file.relative, file.dev)) {
      ctx.refused.push(`${file.relative}: ${OTHER_FILESYSTEM}`);
    } else if (await entryAt(privateStatePath(systemRoot, file.relative))) {
      ctx.refused.push(`${file.relative}: its place in the editor's private state is taken`);
    }
  }
  if (ctx.refused.length) throw refusal(ctx.refused, "where an archived Learn transcript moves are not plain files of one name, or cannot take its place");
  report("info", `${files.length} archived Learn transcript(s) to move into the editor's private state by rename.`);
  if (!apply) return { moved: 0 };
  for (const file of files) {
    const from = path.join(systemRoot, file.relative);
    const to = privateStatePath(systemRoot, file.relative);
    await requireSame(systemRoot, from, file);
    await makePrivateFolder(path.dirname(to));
    await setMode(systemRoot, path.dirname(to), FOLDER_MODE, report);
    await renameInto(systemRoot, from, to);
    await setMode(systemRoot, to, FILE_MODE, report);
    await syncDirectory(path.dirname(to));
    await syncDirectory(path.dirname(from));
  }
  report("info", `${files.length} archived Learn transcript(s) moved into the editor's private state by rename; nothing was copied.`);
  return { moved: files.length };
}

/**
 * Moves the person's publishing store, publishing/ below the state root, whole into the editor's private state (the
 * check, with apply false, changes nothing), as this file's header says: every path in it is checked first, and a
 * refusal names each and changes nothing. afterStep(label) runs after each step of an apply (the modes, the rename),
 * where a test stops it.
 * @param {string} systemRoot
 * @param {{ apply?: boolean, report?: (level: string, message: string) => void,
 *   afterStep?: (label: string) => Promise<void> | void }} [options]
 * @returns {Promise<{ moved: number }>}
 */
async function movePublishingStore(systemRoot, { apply = true, report = () => {}, afterStep = noStep } = {}) {
  systemRoot = requireSystemRoot(systemRoot);
  const from = path.join(systemRoot, PUBLISHING_FOLDER);
  const store = await entryAt(from);
  if (!store) {
    report("info", "No publishing store below the state root; nothing moves.");
    return { moved: 0 };
  }
  const ctx = planningContext(systemRoot);
  const to = privateStatePath(systemRoot, PUBLISHING_FOLDER);
  let tree = { folders: [], files: [] };
  if (!store.isDirectory()) {
    ctx.refused.push(`${PUBLISHING_FOLDER}: ${kindProblem(store)}`);
  } else {
    const elsewhere = await elsewhereThanPrivate(systemRoot, await privateFolder(systemRoot) ?? await lstat(systemRoot));
    if (elsewhere(PUBLISHING_FOLDER, store.dev)) ctx.refused.push(`${PUBLISHING_FOLDER}: ${OTHER_FILESYSTEM}`);
    else tree = await treeEntries(ctx, PUBLISHING_FOLDER, { elsewhere });
    if (await entryAt(to)) {
      ctx.refused.push(`${PUBLISHING_FOLDER}: its place in the editor's private state (${path.relative(systemRoot, to)}) is taken`);
    }
  }
  if (ctx.refused.length) {
    throw refusal(ctx.refused, "where the publishing store moves are not plain files and folders of one name on the editor's " +
      "private state's filesystem, or its place there is taken");
  }
  report("info", `The publishing store (${tree.folders.length + 1} folder(s), ${tree.files.length} file(s)) to move into ` +
    "the editor's private state by rename.");
  if (!apply) return { moved: 0 };
  await setMode(systemRoot, from, FOLDER_MODE, report);
  for (const folder of tree.folders) await setMode(systemRoot, path.join(from, folder), FOLDER_MODE, report);
  for (const file of tree.files) await setMode(systemRoot, path.join(from, file), FILE_MODE, report);
  await afterStep("move: modes");
  await makePrivateFolder(path.dirname(to));
  await requireSame(systemRoot, from, store);
  await renameInto(systemRoot, from, to);
  await syncDirectory(systemRoot);
  await syncDirectory(path.dirname(to));
  report("info", "Moved the publishing store into the editor's private state by rename; nothing was copied.");
  await afterStep("move: renamed");
  return { moved: 1 };
}

/**
 * A collector of trusted records to move: take(relative, to) a plain file of one name, takeFolder(relative, to) a folder
 * whose every entry is one, each with its place in the private state (to). An item that is, or holds anywhere, an entry
 * that is not a plain file of one name stays where it is, unread: skipped holds it, with why, and the rest moves.
 */
function recordCollector(ctx) {
  const files = [];
  const folders = [];
  const skipped = [];
  const take = async (relative, to) => {
    const info = await entryAt(path.join(ctx.systemRoot, relative));
    if (!info) return;
    const problem = fileProblem(info);
    if (problem) skipped.push(`${relative}: ${problem}`);
    else files.push({ relative, to, dev: info.dev, ino: info.ino });
  };
  const takeFolder = async (relative, to) => {
    const info = await entryAt(path.join(ctx.systemRoot, relative));
    if (!info) return;
    if (!info.isDirectory()) {
      skipped.push(`${relative}: ${kindProblem(info)}`);
      return;
    }
    const walked = await folderTree(ctx.systemRoot, relative);
    if (walked.problems.length) skipped.push(...walked.problems);
    else folders.push({ relative, to, dev: info.dev, ino: info.ino, tree: walked });
  };
  return { take, takeFolder, collected: { files, folders, skipped } };
}

/**
 * Each open or closing session's folder below the state root, with the place of its trusted records in the private
 * state (relative paths both).
 */
async function sessionRecordPlaces(ctx, project) {
  const key = path.basename(project);
  const sessionsFolder = path.join(project, "sessions");
  if (!await plainFolder(ctx, sessionsFolder)) return [];
  const places = [];
  for (const group of ["active", "closing"]) {
    for (const session of await subfolders(ctx, path.join(sessionsFolder, group))) {
      places.push({ session, to: path.join(PROJECTS_FOLDER, key, "sessions", path.basename(session)) });
    }
  }
  return places;
}

/** Takes the session metadata values named in wanted from a session's metadata folder. */
async function takeSessionValues(ctx, take, { session, to }, wanted) {
  const metadata = path.join(session, "metadata");
  if (!wanted.size || !await plainFolder(ctx, metadata)) return;
  const present = (await readdir(path.join(ctx.systemRoot, metadata))).filter(name => wanted.has(name)).sort();
  for (const name of present) await take(path.join(metadata, name), path.join(to, name));
}

/**
 * The trusted records below the state root the editor takes in, each with its place in its private state: the given
 * session metadata values and each temporary chat's and AI task's record (conversations/<id>/conversation.json, as
 * conversations/<id>.json) of each open or closing session, each project's publishing/ folder and each page's refresh
 * record and refresh/ folder, and ai-connections/routing.json. An item that is, or holds anywhere, an entry that is not
 * a plain file of one name stays where it is, unread: skipped holds it, with why, and the rest moves.
 */
async function trustedRecordFiles(ctx, names) {
  const { take, takeFolder, collected } = recordCollector(ctx);
  const wanted = new Set(names);
  // ai-connections/routing.json, which engine and model each role of the owner's and the team's setups takes.
  await take(path.join("ai-connections", "routing.json"), path.join("ai-connections", "routing.json"));
  for (const project of await subfolders(ctx, PROJECTS_FOLDER)) {
    const key = path.basename(project);
    // The project's publishing records, whole: targets, confirmations, checks, builds and release history.
    await takeFolder(path.join(project, PUBLISHING_FOLDER), path.join(PROJECTS_FOLDER, key, PUBLISHING_FOLDER));
    // Each page's refresh: its record (whom each run acts as) and a command refresh's script.
    for (const page of await subfolders(ctx, path.join(project, "pages"))) {
      const to = path.join(PROJECTS_FOLDER, key, "pages", path.basename(page));
      await take(path.join(page, "refresh.json"), path.join(to, "refresh.json"));
      await takeFolder(path.join(page, "refresh"), path.join(to, "refresh"));
    }
    for (const place of await sessionRecordPlaces(ctx, project)) {
      await takeSessionValues(ctx, take, place, wanted);
      for (const conversation of await subfolders(ctx, path.join(place.session, "conversations"))) {
        const id = path.basename(conversation);
        if (/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) {
          await take(path.join(conversation, "conversation.json"), path.join(place.to, "conversations", `${id}.json`));
        }
      }
    }
  }
  return collected;
}

/**
 * The records one later move takes in (trustedSessionRecords.js's LATER_RECORD_MOVES), each with its place in the
 * private state: each project's folders named in projectFolders, whole, and each open or closing session's metadata
 * values named in sessionNames. Nothing else is looked at: what the first move took in is not looked for again.
 */
async function laterRecordFiles(ctx, { projectFolders = [], sessionNames = [] }) {
  const { take, takeFolder, collected } = recordCollector(ctx);
  const wanted = new Set(sessionNames);
  for (const project of await subfolders(ctx, PROJECTS_FOLDER)) {
    const key = path.basename(project);
    for (const folder of projectFolders) {
      await takeFolder(path.join(project, folder), path.join(PROJECTS_FOLDER, key, folder));
    }
    if (!wanted.size) continue;
    for (const place of await sessionRecordPlaces(ctx, project)) await takeSessionValues(ctx, take, place, wanted);
  }
  return collected;
}

/**
 * Moves the collected items into the editor's private state, each by one rename (a check, apply false, moves nothing).
 * Another filesystem or mount, or a taken place, refuses the move, naming each, before anything moves. Each item is
 * checked again right before its rename (a folder walked again), and a file's link count after it; an item that changed
 * is refused, loudly, and left or put back where it was, unread, while the rest moves.
 */
async function moveCollectedRecords(systemRoot, ctx, { files, folders, skipped }, { apply, report }) {
  for (const relative of ctx.skipped) {
    report("warning", `${relative} is a link or another kind of file where a project's or a session's folder should be; ` +
      "it is left where it is, never followed. Inspect it: no session should change it.");
  }
  for (const line of skipped) {
    report("warning", `${line}; that record stays where it is, unread: nothing reads that place any more.`);
  }
  const items = [...folders, ...files];
  const privateInfo = items.length ? await privateFolder(systemRoot) ?? await lstat(systemRoot) : null;
  const elsewhere = await elsewhereThanPrivate(systemRoot, privateInfo);
  for (const item of items) {
    const inside = item.tree ? item.tree.files.map(file => ({ relative: path.join(item.relative, file.name), dev: file.dev })) : [];
    const away = [item, ...inside].find(entry => elsewhere(entry.relative, entry.dev));
    if (away) {
      ctx.refused.push(`${away.relative}: on another filesystem than the editor's private state, or another mount of it`);
    } else if (await entryAt(privateStatePath(systemRoot, item.to))) {
      ctx.refused.push(`${item.relative}: its place in the editor's private state (${path.join(EDITOR_PRIVATE_STATE_FOLDER, item.to)}) is taken`);
    }
  }
  if (ctx.refused.length) {
    throw refusal(ctx.refused, "where a trusted record moves are on another filesystem or mount than the editor's private " +
      "state, or cannot take their place");
  }
  report("info", `${files.length} trusted record(s) and ${folders.length} folder(s) of them to move into the editor's ` +
    "private state by rename.");
  if (!apply) return { moved: 0, refused: [] };
  const refused = [];
  const refuse = (item, why) => {
    refused.push(item.relative);
    report("error", `${item.relative} ${why}, so it was not moved: it stays below the state root, unread. Inspect it ` +
      "as the editor's account: no session should change it.");
  };
  for (const folder of folders) {
    const from = path.join(systemRoot, folder.relative);
    const to = privateStatePath(systemRoot, folder.to);
    const info = await entryAt(from);
    if (!info?.isDirectory() || info.dev !== folder.dev || info.ino !== folder.ino || !await sameTree(systemRoot, folder)) {
      refuse(folder, "changed since the upgrade's check");
      continue;
    }
    await setMode(systemRoot, from, FOLDER_MODE, report);
    for (const inner of folder.tree.folders) await setMode(systemRoot, path.join(from, inner), FOLDER_MODE, report);
    for (const inner of folder.tree.files) await setMode(systemRoot, path.join(from, inner.name), FILE_MODE, report);
    await makePrivateFolder(path.dirname(to));
    if (!await sameTree(systemRoot, folder)) {
      refuse(folder, "changed while it was being moved");
      continue;
    }
    await renameInto(systemRoot, from, to);
    await syncDirectory(path.dirname(to));
    await syncDirectory(path.dirname(from));
  }
  for (const file of files) {
    const from = path.join(systemRoot, file.relative);
    const to = privateStatePath(systemRoot, file.to);
    const before = await entryAt(from);
    if (!before?.isFile() || before.dev !== file.dev || before.ino !== file.ino || before.nlink !== 1) {
      refuse(file, "changed since the upgrade's check, or has another name");
      continue;
    }
    await makePrivateFolder(path.dirname(to));
    await setMode(systemRoot, path.dirname(to), FOLDER_MODE, report);
    await renameInto(systemRoot, from, to);
    const after = await entryAt(to);
    if (!after || after.ino !== file.ino || after.nlink !== 1) {
      // A second name made while it moved: put it back, where nothing reads it.
      await rename(to, from);
      refuse(file, "gained another name while it was being moved");
      continue;
    }
    await setMode(systemRoot, to, FILE_MODE, report);
    await syncDirectory(path.dirname(to));
    await syncDirectory(path.dirname(from));
  }
  const moved = files.length + folders.length - refused.length;
  report("info", `${moved} trusted record(s) or folder(s) of them moved into the editor's private state by rename; ` +
    "nothing was copied.");
  return { moved, refused };
}

/**
 * Moves what trustedRecordFiles names into the editor's private state (moveCollectedRecords).
 * @param {string} systemRoot
 * @param {{ names: readonly string[], apply?: boolean, report?: (level: string, message: string) => void }} options
 * @returns {Promise<{ moved: number, refused: string[] }>}
 */
async function moveTrustedRecords(systemRoot, { names, apply = true, report = () => {} }) {
  systemRoot = requireSystemRoot(systemRoot);
  const ctx = planningContext(systemRoot);
  return moveCollectedRecords(systemRoot, ctx, await trustedRecordFiles(ctx, names), { apply, report });
}

/**
 * Moves what one later move takes in (laterRecordFiles) into the editor's private state (moveCollectedRecords), with
 * the same checks and reports as the first move.
 * @param {string} systemRoot
 * @param {{ projectFolders?: readonly string[], sessionNames?: readonly string[], apply?: boolean,
 *   report?: (level: string, message: string) => void }} options
 * @returns {Promise<{ moved: number, refused: string[] }>}
 */
async function moveLaterTrustedRecords(systemRoot, { projectFolders = [], sessionNames = [], apply = true, report = () => {} }) {
  systemRoot = requireSystemRoot(systemRoot);
  const ctx = planningContext(systemRoot);
  return moveCollectedRecords(systemRoot, ctx, await laterRecordFiles(ctx, { projectFolders, sessionNames }), { apply, report });
}

/**
 * Moves the records collect names into the editor's private state (moveCollectedRecords), with the same checks and
 * reports as the trusted records' move: collect gets take(relative, to), a plain file of one name, takeFolder(relative,
 * to), a folder whose every entry is one, each with its place in the private state (to, relative to it), and
 * subfolders(relative), the plain folders directly in a folder below the state root (each relative to the state root),
 * so an upgrade that moves a store which is not a session's or a project's folder names exactly its own records.
 * @param {string} systemRoot
 * @param {{ collect: (collector: { take: (relative: string, to: string) => Promise<void>,
 *   takeFolder: (relative: string, to: string) => Promise<void>, subfolders: (relative: string) => Promise<string[]> })
 *   => Promise<void>, apply?: boolean, report?: (level: string, message: string) => void }} options
 * @returns {Promise<{ moved: number, refused: string[] }>}
 */
async function moveRecordsIntoPrivateState(systemRoot, { collect, apply = true, report = () => {} }) {
  systemRoot = requireSystemRoot(systemRoot);
  const ctx = planningContext(systemRoot);
  const { take, takeFolder, collected } = recordCollector(ctx);
  await collect({ take, takeFolder, subfolders: (relative) => subfolders(ctx, relative) });
  return moveCollectedRecords(systemRoot, ctx, collected, { apply, report });
}

export {
  ARCHIVES_BUILDING_FOLDER,
  moveArchivedLearnTranscripts,
  moveFormerStores,
  moveLaterTrustedRecords,
  moveRecordsIntoPrivateState,
  movePublishingStore,
  moveTrustedRecords,
  privateProjectRoot,
  privateStatePath,
  removeFormerCopies
};
