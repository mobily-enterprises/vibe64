// The npm adapter: a connected npm repository's packages take the place of every installed copy
// of them in the session's trees. Each copy becomes exactly the files `npm pack` would publish from
// the connected package, in place, so the package keeps resolving its own dependencies from the
// tree it is installed in: one Vue, one knex. A link would resolve them from the checkout instead.
// The published copy is kept aside, with any dependency npm nested in it for its own pins that the
// connected package does not accept, and put back when the connection goes. package.json and
// lockfiles are never written; npm installs a dependency the tree lacks without saving it.
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import semver from "semver";
import { vibe64Error } from "@local/vibe64-core/server/core";
import {
  lstatBeneath,
  mkdirBeneath,
  openFileBeneath,
  readdirBeneath,
  readFileBeneath,
  renameBeneath,
  rmBeneath,
  statBeneath,
  writeFileBeneath
} from "@local/vibe64-execution/server/filesBeneath";
import { archiveLimitMs } from "@local/vibe64-execution/server/archiveProgress";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { notUsed } from "./adapterResults.js";
import { commandFailure, commandFailureReason, commandLines, commandSaid } from "./commandOutput.js";
import { connectedNpmPackages, installedCopies, missingDependencies, swapPlan } from "./npmPackages.js";

const STATE_DIRECTORY = ".vibe64-connected";
const STATE_FILE = "npm-swaps.json";
const STATE_SCHEMA = "vibe64.connected-npm-swaps.v1";
const NPM_TIMEOUT_MS = 10 * 60_000;

// A session can change its trees, links included, and npm-swaps.json, which names each swapped copy, the published copy
// kept aside and the source copied from, is one of its files. So every file of a tree is read, written, moved and
// removed through filesBeneath with the tree as its root, by its path relative to the tree: a record's path that climbs
// out, or a link out of the tree, is refused, and nothing outside the tree is touched. A connected copy's files are read
// the same way, with the package folder as the root, and only a package folder of the connection is a source.
const TREE_FILES = Object.freeze({ area: "the session's tree" });
const SOURCE_FILES = Object.freeze({ area: "the connected copy" });
// The state folder, relative to its tree.
const STATE_FOLDER = path.join("node_modules", STATE_DIRECTORY);

/** The published copy a record keeps aside, relative to its tree. */
function backupPath(record) {
  return path.join(STATE_FOLDER, record.backup);
}

async function readState(tree) {
  const value = await readFileBeneath(tree, path.join(STATE_FOLDER, STATE_FILE), { ...TREE_FILES, encoding: "utf8" })
    .then(JSON.parse)
    .catch(() => null);
  return value?.schema === STATE_SCHEMA && Array.isArray(value.copies)
    ? { ...value, installedDependencies: value.installedDependencies || {} }
    : { schema: STATE_SCHEMA, copies: [], installedDependencies: {} };
}

async function writeState(tree, state) {
  const modes = vibe64SharedModes();
  await writeFileBeneath(tree, path.join(STATE_FOLDER, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, {
    ...TREE_FILES, directoryMode: modes.inheritingDirectory, fileMode: modes.file, durable: false
  });
}

/** What the entry at `relative` below `root` is itself, or null when it is not there. */
async function entryAt(root, relative) {
  return lstatBeneath(root, relative, TREE_FILES).catch(error => {
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) return null;
    throw error;
  });
}

async function removeAt(tree, relative) {
  await rmBeneath(tree, relative, { ...TREE_FILES, recursive: true, force: true });
}

async function fileDigest(root, relative, options = TREE_FILES) {
  const { handle } = await openFileBeneath(root, relative, options);
  try {
    const hash = createHash("sha256");
    await pipeline(handle.createReadStream({ autoClose: false, start: 0 }), hash);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/** A file's record: what it holds and when it last changed, so a later check hashes only what changed. */
async function fileRecord(root, relative, options = TREE_FILES) {
  const info = await statBeneath(root, relative, options);
  return { size: info.size, mtimeMs: info.mtimeMs, sha256: await fileDigest(root, relative, options) };
}

async function unchanged(root, relative, record, options = TREE_FILES) {
  const info = await statBeneath(root, relative, options).catch(() => null);
  if (!info?.isFile() || info.size !== record.size) return false;
  if (info.mtimeMs === record.mtimeMs) return true;
  return await fileDigest(root, relative, options).catch(() => "") === record.sha256;
}

/** Every file below `prefix` of `root`, relative to `prefix`, except node_modules and Git metadata. */
async function listFiles(root, prefix = "", below = "") {
  const files = [];
  for (const entry of await readdirBeneath(root, path.join(prefix, below), { ...TREE_FILES, withFileTypes: true }).catch(() => [])) {
    const relative = below ? `${below}/${entry.name}` : entry.name;
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    if (entry.isDirectory()) files.push(...await listFiles(root, prefix, relative));
    else files.push(relative);
  }
  return files;
}

/** A JSON file of a tree, or null when it is not there. */
async function optionalJson(root, relative) {
  return readFileBeneath(root, relative, { ...TREE_FILES, encoding: "utf8" }).then(JSON.parse, error => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
}

/** The connection's package folders: the only sources a swap of it copies from. */
async function packageFolders(connection) {
  return new Set((await connectedNpmPackages(connection).catch(() => [])).map(entry => path.resolve(entry.dir)));
}

/** The packlist of each package: the files `npm pack` would publish, by npm's own rules. */
async function npmPacklists(connection, packages, runCommand) {
  if (!packages.length) return new Map();
  const result = await runCommand({
    command: "npm",
    args: ["pack", "--dry-run", "--json", "--ignore-scripts", ...packages.map(entry => entry.dir)],
    cwd: connection.sourceRoot,
    timeout: NPM_TIMEOUT_MS
  });
  let packed;
  try {
    packed = JSON.parse(String(result?.stdout || ""));
  } catch {
    packed = null;
  }
  if (result?.ok !== true || !Array.isArray(packed)) {
    throw vibe64Error(
      commandFailure(`Connected ${connection.name}: npm could not list the files its packages publish.`, result),
      "vibe64_connected_npm_packlist_failed"
    );
  }
  const lists = new Map();
  for (const entry of packed) {
    // Bundled dependencies stay as npm installed them, in the copy's own node_modules.
    lists.set(entry.name, (entry.files || []).map(file => file.path).filter(file => !file.startsWith("node_modules/")).sort());
  }
  for (const entry of packages) {
    if (!lists.has(entry.name)) throw vibe64Error(`Connected ${connection.name}: npm listed no files for ${entry.name}.`, "vibe64_connected_npm_packlist_failed");
  }
  return lists;
}

/**
 * One answer per session status call: `reads`, a Map the caller keeps for the call (null elsewhere), holds each read by
 * key, so every npm connection's proof shares one walk of each tree and one read of each connection's packages.
 */
function readOnce(reads, key, read) {
  if (!reads) return read();
  if (!reads.has(key)) reads.set(key, read());
  return reads.get(key);
}

function packagesOf(connection, reads) {
  return readOnce(reads, `npm-packages\0${connection.repository}\0${connection.sourceRoot}`, () => connectedNpmPackages(connection));
}

/** The installed copies of this connection's packages in every tree, by package; with `reads`, each tree is walked once for all. */
async function copiesByPackage(packages, trees, reads = null) {
  const names = new Set(packages.map(entry => entry.name));
  const copies = [];
  for (const tree of trees) {
    const installed = reads ? await readOnce(reads, `npm-installed\0${tree}`, () => installedCopies(tree, null)) : await installedCopies(tree, names);
    copies.push(...installed.filter(copy => names.has(copy.name)));
  }
  return copies;
}

function dependencyText(needs) {
  return needs.map(need => `${need.from} needs ${need.name}@${need.range}, ${need.found ? `found ${need.found}` : "not installed"}`).join("; ");
}

/** Installs what the trees lack, without saving: package.json and lockfiles stay as they are. */
async function installDependencies({ connection, needs, runCommand }) {
  const lines = [];
  for (const tree of [...new Set(needs.map(need => need.tree))]) {
    const state = await readState(tree);
    // npm removes what it did not save, so every dependency installed this way goes in each install.
    const wanted = { ...state.installedDependencies };
    for (const need of needs.filter(candidate => candidate.tree === tree)) wanted[need.name] = need.range;
    const result = await runCommand({
      command: "npm",
      args: ["install", "--no-save", "--no-audit", "--no-fund", ...Object.entries(wanted).map(([name, range]) => `${name}@${range}`)],
      cwd: tree,
      timeout: NPM_TIMEOUT_MS
    });
    if (result?.ok !== true) {
      throw vibe64Error(
        commandFailure(
          `Connected ${connection.name}: ${dependencyText(needs.filter(need => need.tree === tree))}, and npm could not install ${Object.keys(wanted).join(", ")} without saving.`,
          result
        ),
        "vibe64_connected_npm_dependency_failed"
      );
    }
    await writeState(tree, { ...await readState(tree), installedDependencies: wanted });
    lines.push(`[Connected] ${connection.name}: installed ${Object.entries(wanted).map(([name, range]) => `${name}@${range}`).join(", ")} in ${tree} without saving.`);
  }
  return lines;
}

/**
 * Writes `file` of the connected copy at `sourceDir` to `target` of `tree` in one step, with the session's file mode.
 * The copy is the session's to change and the file's name comes from the session's own npm, so it is read only from
 * inside the copy, and written only inside the tree, through links that stay there (filesBeneath): one out of either,
 * or a name climbing out, is refused.
 */
async function publishFile(sourceDir, file, tree, target) {
  const modes = vibe64SharedModes();
  const { handle } = await openFileBeneath(sourceDir, file, SOURCE_FILES);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw vibe64Error(`The connected copy's ${file} is not a regular file.`, "vibe64_connected_npm_file_invalid");
    await writeFileBeneath(tree, target, handle.createReadStream({ autoClose: false, start: 0 }), {
      ...TREE_FILES,
      directoryMode: modes.inheritingDirectory,
      durable: false,
      fileMode: info.mode & 0o111 ? modes.directory : modes.file
    });
  } finally {
    await handle.close();
  }
}

/**
 * Makes one installed copy hold exactly `files` from `sourceDir`. The first swap moves the published
 * copy aside (its nested node_modules stays where npm installed it, except the dependencies in
 * `aside`, which go with it); a later one copies only what changed. A copy that is no longer this
 * swap (npm put a published copy back) is swapped afresh.
 * Returns the copy's record: each file's state in the copy and in the source when it was copied.
 */
async function swapCopy({ copy, files, sourceDir, record, tree, aside = [] }) {
  const modes = vibe64SharedModes();
  const folders = { ...TREE_FILES, recursive: true, mode: modes.inheritingDirectory };
  // The copy's place in its tree: a record's, or one found below the tree's node_modules.
  const dir = path.relative(tree, copy.dir);
  const ours = Boolean(record) && !copy.link && Boolean(record.files?.["package.json"]) &&
    await unchanged(tree, path.join(dir, "package.json"), record.files["package.json"]);
  const copied = {};
  const sources = {};
  let changed = !ours;
  // The source's state is read before its copy: a save in between leaves the source newer than its
  // record, which the next proof and sync see.
  const copyFrom = async (file, target) => {
    sources[file] = await fileRecord(sourceDir, file, SOURCE_FILES);
    await publishFile(sourceDir, file, tree, target);
    const info = await statBeneath(tree, target, TREE_FILES);
    copied[file] = { size: info.size, mtimeMs: info.mtimeMs, sha256: sources[file].sha256 };
  };
  let backup = record?.backup || "";
  if (!ours) {
    backup = `originals/${createHash("sha256").update(dir).digest("hex").slice(0, 24)}`;
    const backupDir = path.join(STATE_FOLDER, backup);
    const incoming = `${dir}.${randomUUID()}.vibe64-swap`;
    await removeAt(tree, backupDir);
    await mkdirBeneath(tree, path.dirname(backupDir), folders);
    await mkdirBeneath(tree, incoming, folders);
    try {
      for (const file of files) await copyFrom(file, path.join(incoming, file));
      if (!copy.link && (await entryAt(tree, path.join(dir, "node_modules")))) {
        await renameBeneath(tree, path.join(dir, "node_modules"), path.join(incoming, "node_modules"), TREE_FILES);
      }
      await renameBeneath(tree, dir, backupDir, TREE_FILES);
      await renameBeneath(tree, incoming, dir, TREE_FILES);
    } catch (error) {
      await removeAt(tree, incoming);
      throw error;
    }
  } else {
    const wanted = new Set(files);
    for (const file of await listFiles(tree, dir)) {
      if (!wanted.has(file)) {
        await rmBeneath(tree, path.join(dir, file), TREE_FILES);
        changed = true;
      }
    }
    for (const file of files) {
      const target = path.join(dir, file);
      const previousSource = record.sources?.[file];
      const previousCopy = record.files?.[file];
      if (previousSource && previousCopy && await unchanged(sourceDir, file, previousSource, SOURCE_FILES) &&
          await unchanged(tree, target, previousCopy)) {
        sources[file] = previousSource;
        copied[file] = previousCopy;
        continue;
      }
      await copyFrom(file, target);
      changed = true;
    }
  }
  for (const name of backup ? aside : []) {
    const nested = path.join(dir, "node_modules", name);
    if (!(await entryAt(tree, nested))) continue;
    const kept = path.join(STATE_FOLDER, backup, "node_modules", name);
    if (await entryAt(tree, kept)) {
      // The published copy already keeps its own.
      await removeAt(tree, nested);
    } else {
      await mkdirBeneath(tree, path.dirname(kept), folders);
      await renameBeneath(tree, nested, kept, TREE_FILES);
    }
    changed = true;
  }
  return {
    changed,
    record: {
      path: dir,
      name: copy.name,
      backup,
      source: sourceDir,
      files: copied,
      sources,
      sourceFiles: (await listFiles(sourceDir)).sort()
    }
  };
}

/**
 * Vite keeps the packages it bundled ahead in node_modules/.vite and checks only the lockfile to
 * reuse them, so a swap would not reach the browser. Without its metadata the next start bundles
 * them again (a running one keeps serving what it has).
 */
async function forgetViteDependencies(tree) {
  const cache = path.join("node_modules", ".vite");
  for (const entry of await readdirBeneath(tree, cache, { ...TREE_FILES, withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await rmBeneath(tree, path.join(cache, entry.name, "_metadata.json"), { ...TREE_FILES, force: true });
  }
}

/**
 * Puts a published copy back where a swap replaced it. A copy npm has replaced since is left as npm
 * installed it. Resolves to whether that place holds a published copy now.
 */
async function restoreCopy(tree, record) {
  const dir = record.path;
  const backupDir = backupPath(record);
  const ours = Boolean(record.files?.["package.json"]) && await unchanged(tree, path.join(dir, "package.json"), record.files["package.json"]);
  if (!ours) {
    await removeAt(tree, backupDir);
    return Boolean(await entryAt(tree, dir));
  }
  if (!(await entryAt(tree, backupDir))) {
    await removeAt(tree, dir);
    return false;
  }
  const nested = path.join(dir, "node_modules");
  const aside = path.join(backupDir, "node_modules");
  // What the swap moved aside goes back into the nested node_modules npm made, which goes back with it.
  if ((await entryAt(tree, nested)) && (await entryAt(tree, aside))) {
    await moveEntriesInto(tree, aside, nested);
    await removeAt(tree, aside);
  }
  if ((await entryAt(tree, nested)) && !(await entryAt(tree, aside))) await renameBeneath(tree, nested, aside, TREE_FILES);
  await removeAt(tree, dir);
  await renameBeneath(tree, backupDir, dir, TREE_FILES);
  return true;
}

/** Moves each entry of `from` into `to` (inside a scope too), in place of an entry of the same name; both below `tree`. */
async function moveEntriesInto(tree, from, to) {
  for (const entry of await readdirBeneath(tree, from, { ...TREE_FILES, withFileTypes: true })) {
    const target = path.join(to, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory() && (await entryAt(tree, target))?.isDirectory()) {
      await moveEntriesInto(tree, path.join(from, entry.name), target);
    } else {
      await removeAt(tree, target);
      await renameBeneath(tree, path.join(from, entry.name), target, TREE_FILES);
    }
  }
}

/** Refuses a tracked copy, and keeps an untracked one out of Git. */
async function keepCopiesOutOfGit({ connection, copies, runCommand, writeGitExcludes }) {
  for (const tree of [...new Set(copies.map(copy => copy.tree))]) {
    const relative = copies.filter(copy => copy.tree === tree).map(copy => path.relative(tree, copy.dir));
    const tracked = await runCommand({ command: "git", args: ["ls-files", "-z", "--", ...relative], cwd: tree, timeout: 60_000 });
    if (tracked?.ok !== true) {
      throw vibe64Error(
        commandFailure(`Connected ${connection.name}: Git could not say whether ${tree} tracks its installed packages.`, tracked),
        "vibe64_connected_npm_git_unavailable"
      );
    }
    if (String(tracked.stdout || "").trim()) {
      throw vibe64Error(
        `Connected ${connection.name}: ${tree} tracks ${String(tracked.stdout).split("\0")[0]} in Git, so Vibe64 will not swap it. Stop tracking node_modules.`,
        "vibe64_connected_npm_tracked"
      );
    }
    // `-z` needs --stdin; installed package paths hold no newline. Exit 1 means none is ignored.
    const ignored = await runCommand({ command: "git", args: ["check-ignore", "--", ...relative], cwd: tree, timeout: 60_000 });
    const ignoredPaths = new Set(String(ignored?.stdout || "").split("\n").filter(Boolean));
    // A tree that does not ignore its installed packages would commit the swapped files with its work.
    if (relative.some(entry => !ignoredPaths.has(entry))) await writeGitExcludes(tree, ["node_modules"]);
  }
}

/**
 * The adapter's context: this connection, every typed npm dependency (for the versions they
 * install), the session's trees and its managed command runner.
 * @typedef {object} NpmAdapterContext
 * @property {{ name: string, repository: string, sourceRoot: string }} connection
 * @property {Array<{ name: string, repository: string, sourceRoot: string }>} npmConnections
 * @property {string[]} trees
 * @property {(request: object) => Promise<object>} runCommand
 * @property {(tree: string, paths: string[]) => Promise<void>} writeGitExcludes
 */

/**
 * Every typed npm connection's packages by name: what a swap puts in place of each published copy. A package two
 * connections hold (a fork beside the original) is refused: each would swap the same installed copy, and the second
 * swap would take the published copy the first kept aside for one of its own.
 */
async function connectedPackagesOf(npmConnections, reads = null) {
  const connected = new Map();
  const holders = new Map();
  for (const other of npmConnections) {
    for (const entry of await packagesOf(other, reads).catch(() => [])) {
      const twin = holders.get(entry.name);
      if (twin && twin.repository !== other.repository) {
        throw vibe64Error(
          `Connected ${other.name} and ${twin.name} both hold the npm package ${entry.name}; connect it once.`,
          "vibe64_connected_npm_duplicate"
        );
      }
      holders.set(entry.name, other);
      connected.set(entry.name, entry);
    }
  }
  return connected;
}

/** Why a connection nothing installs is unused: what a tree would have to install. */
function unusedReason(packages) {
  return `No tree of this session installs any of its packages (${packages.map(entry => entry.name).join(", ")}).`;
}

/**
 * Puts the connection's packages in effect in every tree, idempotently; a connection no tree
 * installs is unused.
 * @param {NpmAdapterContext} context
 */
async function applyNpm({ connection, npmConnections, trees, runCommand, writeGitExcludes }) {
  const packages = await connectedNpmPackages(connection);
  const found = await copiesByPackage(packages, trees);
  if (!found.length) return { lines: [], unused: unusedReason(packages) };
  const lines = [];
  const connected = await connectedPackagesOf(npmConnections);
  // Dependencies are judged as they resolve after the swap, which moves aside what it plans to.
  let plan = await swapPlan({ connected, copies: found, packages });
  const needs = await missingDependencies({ connected, packages, ...plan });
  if (needs.length) {
    lines.push(...await installDependencies({ connection, needs, runCommand }));
    // npm put the lockfile's published copies back (nesting what their own pins need); find them again.
    plan = await swapPlan({ connected, copies: await copiesByPackage(packages, trees), packages });
    const still = await missingDependencies({ connected, packages, ...plan });
    if (still.length) {
      throw vibe64Error(
        `Connected ${connection.name}: ${dependencyText(still)}. npm installed it without saving, but the copy still cannot reach a compatible version; align the versions in the connected repository or the application.`,
        "vibe64_connected_npm_dependency_incompatible"
      );
    }
  }
  const { copies, aside } = plan;
  await keepCopiesOutOfGit({ connection, copies, runCommand, writeGitExcludes });
  const used = packages.filter(entry => copies.some(copy => copy.name === entry.name));
  const packlists = await npmPacklists(connection, used, runCommand);
  for (const tree of trees) {
    const state = await readState(tree);
    const records = [];
    let treeChanged = false;
    for (const copy of copies.filter(candidate => candidate.tree === tree)) {
      const entry = packages.find(candidate => candidate.name === copy.name);
      const relative = path.relative(tree, copy.dir);
      const previous = state.copies.find(record => record.path === relative && record.repository === connection.repository);
      const { changed, record } = await swapCopy({
        copy, files: packlists.get(copy.name), sourceDir: entry.dir, record: previous, tree, aside: aside.get(copy.dir)
      });
      if (changed) treeChanged = true;
      records.push({ ...record, repository: connection.repository, version: entry.version });
    }
    // A copy this connection swapped before and no longer installs (its package left the repository)
    // gets its published copy back.
    for (const record of state.copies.filter(candidate => candidate.repository === connection.repository &&
        !records.some(current => current.path === candidate.path))) {
      if (await entryAt(tree, record.path)) {
        await restoreCopy(tree, record);
        treeChanged = true;
      }
    }
    if (treeChanged) await forgetViteDependencies(tree);
    const others = state.copies.filter(record => record.repository !== connection.repository);
    if (records.length || others.length !== state.copies.length) {
      await writeState(tree, { ...await readState(tree), copies: [...others, ...records].sort((a, b) => a.path.localeCompare(b.path)) });
    }
  }
  for (const entry of used) {
    const count = copies.filter(copy => copy.name === entry.name).length;
    lines.push(`[Connected] ${connection.name}: ${entry.name} ${entry.version} in effect in ${count} installed ${count === 1 ? "copy" : "copies"}.`);
  }
  return { lines };
}

/**
 * Whether the connection's packages are in effect: every installed copy is the connected package's
 * packlist as last swapped, the connected source has not changed since, and each dependency it
 * needs resolves from where it is installed. Reads files only; cheap enough for status, whose
 * `reads` lets the proofs of all its npm connections share one walk of each tree.
 * @param {Omit<NpmAdapterContext, "runCommand" | "writeGitExcludes"> & { reads?: Map<string, Promise<unknown>> | null }} context
 */
async function proveNpm({ connection, npmConnections, trees, reads = null }) {
  const packages = await packagesOf(connection, reads);
  const copies = await copiesByPackage(packages, trees, reads);
  if (!copies.length) return notUsed(unusedReason(packages));
  const connected = await connectedPackagesOf(npmConnections, reads);
  const states = new Map();
  for (const tree of trees) states.set(tree, await readState(tree));
  for (const copy of copies) {
    const relative = path.relative(copy.tree, copy.dir);
    const record = states.get(copy.tree).copies
      .find(candidate => candidate.path === relative && candidate.repository === connection.repository);
    const where = path.join(copy.tree, relative);
    if (!record || copy.link) {
      const installed = await optionalJson(copy.tree, path.join(relative, "package.json")).catch(() => null) ?? {};
      return { inEffect: false, reason: `${where} is ${copy.link ? "a link, not a copy of the connected source" : `the published ${copy.name} ${installed.version || ""}`.trim()}; prepare the workspace to swap it.` };
    }
    const entry = packages.find(candidate => candidate.name === copy.name);
    if (path.resolve(record.source) !== path.resolve(entry.dir)) {
      return { inEffect: false, reason: `${where} was swapped from another checkout; prepare the workspace again.` };
    }
    const files = Object.keys(record.files);
    const present = new Set(await listFiles(copy.tree, relative));
    for (const file of files) {
      if (!(await unchanged(copy.tree, path.join(relative, file), record.files[file]))) {
        return { inEffect: false, reason: `${where}/${file} no longer holds the connected source.` };
      }
      present.delete(file);
    }
    if (present.size) return { inEffect: false, reason: `${where} holds ${[...present][0]}, which the connected package does not publish.` };
    for (const file of files) {
      if (!(await unchanged(entry.dir, file, record.sources[file], SOURCE_FILES))) {
        return { inEffect: false, reason: `${entry.name}'s ${file} changed in the connected copy and is not synced yet.` };
      }
    }
    const sourceFiles = (await listFiles(entry.dir)).sort();
    if (JSON.stringify(sourceFiles) !== JSON.stringify(record.sourceFiles)) {
      return { inEffect: false, reason: `Files were added to or removed from ${entry.name} in the connected copy and are not synced yet.` };
    }
  }
  const needs = await missingDependencies({ connected, copies, packages });
  if (needs.length) return { inEffect: false, reason: `${dependencyText(needs)}.` };
  const used = [...new Set(copies.map(copy => copy.name))];
  return { inEffect: true, reason: "", packages: used, copies: copies.length };
}

/**
 * Puts the published copy back wherever a swap belongs to a repository that is no longer a typed npm
 * dependency of this session.
 * @param {{ keep: string[], trees: string[] }} input repositories whose swaps stay
 */
async function restoreNpm({ keep, trees }) {
  const lines = [];
  for (const tree of trees) {
    const state = await readState(tree);
    const gone = state.copies.filter(record => !keep.includes(record.repository));
    if (!gone.length) continue;
    for (const record of gone) {
      const restored = await restoreCopy(tree, record);
      const at = path.join(tree, record.path);
      lines.push(restored
        ? `[Connected] Put back the published ${record.name} at ${at} in place of the removed connection's copy.`
        : `[Connected] Removed the connected copy of ${record.name} at ${at}: npm's published copy was not kept, so install the project's dependencies again.`);
    }
    await writeState(tree, { ...state, copies: state.copies.filter(record => keep.includes(record.repository)) });
    await forgetViteDependencies(tree);
  }
  return lines;
}

/**
 * Copies the files that changed in a swapped package's source into each of its copies; null when
 * the change needs a new packlist (a file added or removed, or package.json changed), which only a
 * whole apply gives, and when npm has put a published copy back since: only a whole apply judges
 * the dependencies a swap of it would resolve.
 * @param {{ tree: string, repository: string, sourceDir: string }} input
 */
async function syncNpmCopies({ connection, repository, sourceDir, trees }) {
  // A record names its source, and the record is the session's file: only a package folder of the
  // connection is ever copied from.
  if (!(await packageFolders(connection)).has(path.resolve(sourceDir))) return 0;
  let synced = 0;
  for (const tree of trees) {
    const state = await readState(tree);
    const records = state.copies
      .filter(record => record.repository === repository && path.resolve(record.source) === path.resolve(sourceDir));
    if (!records.length) continue;
    const sourceFiles = (await listFiles(sourceDir)).sort();
    for (const record of records) {
      if (JSON.stringify(sourceFiles) !== JSON.stringify(record.sourceFiles)) return null;
      if (record.files["package.json"] && !(await unchanged(sourceDir, "package.json", record.sources["package.json"], SOURCE_FILES))) return null;
      if (!record.files["package.json"] || !(await unchanged(tree, path.join(record.path, "package.json"), record.files["package.json"]))) return null;
    }
    const updated = [];
    let treeChanged = false;
    for (const record of records) {
      const files = Object.keys(record.files);
      const copy = { dir: path.join(tree, record.path), name: record.name, link: false };
      const next = await swapCopy({ copy, files, sourceDir, record, tree });
      updated.push({ ...record, ...next.record });
      if (next.changed) {
        treeChanged = true;
        synced += 1;
      }
    }
    if (treeChanged) await forgetViteDependencies(tree);
    const latest = await readState(tree);
    await writeState(tree, { ...latest, copies: latest.copies.map(record => updated.find(next => next.path === record.path) || record) });
  }
  return synced;
}

/**
 * The swapped package directories of a session's trees that are package folders of `connection`, for its watcher: a
 * record naming another folder is the session's word and is not watched.
 */
async function swappedNpmSources(trees, connection) {
  const folders = await packageFolders(connection);
  const sources = new Map();
  for (const tree of trees) {
    for (const record of (await readState(tree)).copies) {
      const source = path.resolve(String(record.source || ""));
      if (folders.has(source)) sources.set(source, record.repository);
    }
  }
  return sources;
}

/** The project's own declaration of a package (`dependencies` first), or "". */
function declaredSpec(manifest, name) {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (manifest?.[field] && Object.hasOwn(manifest[field], name)) return String(manifest[field][name]);
  }
  return "";
}

/**
 * Whether the session runs other files than the registry published at the locked version: the swap
 * keeps the published copy it replaced (what `npm ci` installed from the lockfile), so the session
 * tree's own copy is compared file by file with it. Null when the tree holds no swapped copy of it.
 */
async function npmUnreleased(sessionSourceRoot, name, locked) {
  const record = (await readState(sessionSourceRoot)).copies.find(copy => copy.path === path.join("node_modules", name));
  if (!record?.backup || !record.files) return null;
  const backupDir = backupPath(record);
  // The copy kept aside must be the version the lockfile names.
  if ((await optionalJson(sessionSourceRoot, path.join(backupDir, "package.json")))?.version !== locked) return null;
  const published = (await listFiles(sessionSourceRoot, backupDir)).sort();
  // A bundled dependency stays in the copy's node_modules, which neither side lists.
  const running = Object.keys(record.files).filter(file => !file.startsWith("node_modules/")).sort();
  if (!published.length) return null;
  if (published.join("\0") !== running.join("\0")) return true;
  for (const file of published) {
    if (await fileDigest(sessionSourceRoot, path.join(backupDir, file)) !== record.files[file].sha256) return true;
  }
  return false;
}

/**
 * The versions behind the gap Vibe64 shows: each package of the connection the project declares,
 * with the version the connected copy carries and the one the project's tracked lockfile installs
 * (what Staging and Production install). Files only.
 */
async function lockedNpm({ connection, sessionSourceRoot }) {
  const manifest = await optionalJson(sessionSourceRoot, "package.json");
  if (!manifest) return [];
  const lock = await optionalJson(sessionSourceRoot, "package-lock.json");
  const entries = [];
  for (const entry of await connectedNpmPackages(connection)) {
    if (!declaredSpec(manifest, entry.name)) continue;
    const versions = {
      package: entry.name,
      connected: entry.version || null,
      locked: lock?.packages?.[`node_modules/${entry.name}`]?.version || null
    };
    const unreleased = versions.locked && versions.connected === versions.locked
      ? await npmUnreleased(sessionSourceRoot, entry.name, versions.locked)
      : null;
    entries.push(unreleased === null ? versions : { ...versions, unreleased });
  }
  return entries;
}

/**
 * On Save: when the connected copy carries a version the registry has published and the project's
 * lockfile names another, the project's package.json and lockfile move to it. `--package-lock-only`
 * leaves node_modules (and so the swap) as it is. An unpublished version changes nothing.
 */
async function bumpNpm(context) {
  const { connection, sessionSourceRoot, runCommand } = context;
  const lines = [];
  const bumped = [];
  const manifest = await optionalJson(sessionSourceRoot, "package.json");
  for (const entry of await lockedNpm(context)) {
    if (!entry.connected || entry.connected === entry.locked) continue;
    const wanted = `${entry.package}@${entry.connected}`;
    const view = await runCommand({
      command: "npm",
      // A publish check asks the registry, never a cached answer.
      args: ["view", wanted, "version", "--json", "--prefer-online"],
      cwd: sessionSourceRoot,
      timeout: NPM_TIMEOUT_MS
    });
    const said = result => commandLines(result, ["stderr"]).join(" ");
    if (view?.ok !== true && !/\bE404\b/u.test(said(view ?? {}))) {
      lines.push(`[Connected] ${connection.name}: could not check whether ${wanted} is published: ${commandFailureReason(view, result => said(result).slice(-300))}`);
      continue;
    }
    let published = null;
    try {
      published = JSON.parse(String(view?.stdout || "").trim() || "null");
    } catch {
      published = null;
    }
    if ((Array.isArray(published) ? published : [published]).includes(entry.connected) !== true) continue;
    const exact = Boolean(semver.valid(declaredSpec(manifest, entry.package)));
    const installed = await runCommand({
      command: "npm",
      args: [
        "install",
        "--package-lock-only",
        "--prefer-online",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        ...(exact ? ["--save-exact"] : []),
        wanted
      ],
      cwd: sessionSourceRoot,
      timeout: NPM_TIMEOUT_MS
    });
    if (installed?.ok !== true) {
      lines.push(`[Connected] ${connection.name}: could not move this project to the published ${wanted}: ${commandFailureReason(installed, result => commandSaid(result).trim().slice(-300))}`);
      continue;
    }
    bumped.push({ package: entry.package, from: entry.locked, to: entry.connected });
    lines.push(`[Connected] ${connection.name}: Staging and Production now use the published ${entry.package} ${entry.connected}.`);
    const kept = await keepPublishedCopy({ sessionSourceRoot, name: entry.package, spec: wanted, runCommand });
    if (kept) lines.push(`[Connected] ${connection.name}: ${kept}`);
  }
  return { bumped, lines };
}

/**
 * After Save moved the lockfile, the published copy the swap keeps aside is the one the lockfile
 * now names, downloaded from the registry: what a disconnection puts back, and what the session's
 * copy is compared with for unreleased changes at the same version. Resolves to a line on failure, and
 * never throws: the lockfile has moved by then, which Save reports whatever happens here. The copy
 * kept aside is replaced only once its replacement is unpacked, and comes back if the move fails.
 */
async function keepPublishedCopy({ sessionSourceRoot, name, spec, runCommand }) {
  const state = await readState(sessionSourceRoot);
  const record = state.copies.find(copy => copy.path === path.join("node_modules", name));
  if (!record?.backup) return "";
  const backupDir = backupPath(record);
  const download = `${backupDir}.${randomUUID()}.download`;
  const downloadPath = path.join(sessionSourceRoot, download);
  const failed = reason => `could not keep the published ${spec} aside: ${String(reason || "").trim().slice(-300)}`;
  const said = result => commandFailureReason(result);
  try {
    await mkdirBeneath(sessionSourceRoot, download, { ...TREE_FILES, recursive: true, mode: vibe64SharedModes().inheritingDirectory });
    // npm and tar run as the session, which reaches nothing more than it can itself.
    const packed = await runCommand({
      command: "npm",
      args: ["pack", spec, "--json", "--pack-destination", downloadPath],
      cwd: sessionSourceRoot,
      timeout: NPM_TIMEOUT_MS
    });
    if (packed?.ok !== true) return failed(said(packed));
    let filename = "";
    try {
      filename = String(JSON.parse(String(packed.stdout || "[]"))[0]?.filename || "");
    } catch {
      filename = "";
    }
    if (!filename) return failed("npm pack did not name the tarball it wrote.");
    const tarball = path.join(downloadPath, filename);
    // Bounded by the tarball's size, like every archive read: only a hang stops it.
    const { size } = await statBeneath(sessionSourceRoot, path.join(download, filename), TREE_FILES);
    const extracted = await runCommand({
      command: "tar", args: ["-xzf", tarball, "-C", downloadPath], cwd: downloadPath, timeout: archiveLimitMs(size)
    });
    if (extracted?.ok !== true) return failed(said(extracted));
    // npm's tarballs hold the package below `package/`.
    const unpacked = path.join(download, "package");
    if (!(await entryAt(sessionSourceRoot, unpacked))?.isDirectory()) return failed(`${filename} holds no package/ folder.`);
    const previous = path.join(download, `previous-${randomUUID()}`);
    const kept = Boolean(await entryAt(sessionSourceRoot, backupDir));
    if (kept) await renameBeneath(sessionSourceRoot, backupDir, previous, TREE_FILES);
    try {
      await renameBeneath(sessionSourceRoot, unpacked, backupDir, TREE_FILES);
    } catch (error) {
      if (kept) await renameBeneath(sessionSourceRoot, previous, backupDir, TREE_FILES);
      throw error;
    }
    return "";
  } catch (error) {
    return failed(error?.message || error);
  } finally {
    await removeAt(sessionSourceRoot, download);
  }
}

const npmAdapter = Object.freeze({
  type: "npm",
  runtimeRequirements: Object.freeze(["nodejs", "git"]),
  apply: applyNpm,
  proof: proveNpm,
  locked: lockedNpm,
  bump: bumpNpm,
  // The installed copies are copies, so a save reaches them only through the watcher.
  watch: Object.freeze({
    sources: ({ connection, trees }) => swappedNpmSources(trees, connection),
    sync: ({ connection, repository, sourceDir, trees }) => syncNpmCopies({ connection, repository, sourceDir, trees })
  }),
  restore: ({ connections, trees }) => restoreNpm({ keep: connections.map(entry => entry.repository), trees })
});

export { npmAdapter, restoreNpm, swappedNpmSources, syncNpmCopies, STATE_DIRECTORY as NPM_STATE_DIRECTORY };
