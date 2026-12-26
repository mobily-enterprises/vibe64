// Where an agent's Git command acts: the repository its working directory,
// `-C`, `--git-dir`, `--work-tree`, GIT_DIR and GIT_WORK_TREE name (for init
// and clone, the repository they make; for push and fetch, a remote on this
// computer), placed in one of the session's places: its source, one of its
// connected copies or its own temporary folder. A command decides by those
// places, never by its working directory alone.
//
// - Wholly in the source, or wholly in one copy: that place's rules, as before;
//   so too in a linked worktree it made in the temporary folder, its own.
// - Changing only the temporary folder, reading at most the source or a copy:
//   plain local Git, with none of the session's credentials or identity.
// - Anything else (another session, another project, the rest of the
//   temporary folder that holds the session's, or a change to the source or a
//   copy made from outside it): refused.

import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { pathInsideOrEqual } from "@local/vibe64-core/server/core";
import { sessionPathFromUnit, sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { GIT_READ_ONLY_OPERATIONS } from "./codexGitCommandOperations.js";
import { parseGitInvocation } from "./gitInvocation.js";
import { commandFailure } from "./commandFailure.js";

// What the wrapper sends from the command's own environment: where its
// repository and work tree are, and the identity plain local Git's commits take.
const GIT_LOCATION_ENV_NAMES = Object.freeze(["GIT_DIR", "GIT_WORK_TREE"]);
const GIT_PLAIN_IDENTITY_ENV_NAMES = Object.freeze([
  "GIT_AUTHOR_DATE",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_NAME",
  "GIT_COMMITTER_DATE",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_NAME"
]);
const CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES = Object.freeze([...GIT_LOCATION_ENV_NAMES, ...GIT_PLAIN_IDENTITY_ENV_NAMES]);
// The shell's variables that give Git config of its own. Real Git in the temporary folder keeps them (the wrapper's plan
// adds its config after them), but the place check runs in the editor, which gets no GIT_CONFIG_KEY_<n> or the file one
// names, so it can't read the remotes and URL rewrites they set. Vibe64's own GIT_CONFIG_COUNT=0 gives none.
const GIT_SHELL_CONFIG_ENV_NAMES = Object.freeze(["GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM"]);
// Where the shell's Git finds its global config: ~/.gitconfig and $XDG_CONFIG_HOME/git/config (~/.config/git/config
// when that is unset or empty). An assistant's shell has a HOME of its own, which the AI writes, not the editor's, so
// the place check's Git reads the shell's (shellGitConfigHome); the wrapper sends them, never as the command's env.
const CODEX_GIT_COMMAND_SHELL_HOME_ENV_NAMES = Object.freeze(["HOME", "XDG_CONFIG_HOME"]);

// Each subcommand's options that take the next argument, so its positional
// arguments can be found; the ones that name a repository are read below.
const FETCH_VALUE_OPTIONS = ["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-j", "--jobs",
  "--negotiation-tip", "--upload-pack", "-o", "--server-option", "--refmap"];
const SUBCOMMAND_VALUE_OPTIONS = Object.freeze({
  clone: new Set(["-o", "--origin", "-b", "--branch", "-u", "--upload-pack", "--reference", "--reference-if-able",
    "--separate-git-dir", "--depth", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "-c", "--config",
    "--template", "--server-option", "--filter", "--bundle-uri", "--ref-format", "--revision"]),
  fetch: new Set(FETCH_VALUE_OPTIONS),
  init: new Set(["--template", "--separate-git-dir", "-b", "--initial-branch", "--object-format", "--ref-format"]),
  "ls-remote": new Set(["-u", "--upload-pack", "-o", "--server-option"]),
  pull: new Set([...FETCH_VALUE_OPTIONS, "-s", "--strategy", "-X", "--strategy-option"]),
  push: new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"])
});
const REMOTE_OPERATIONS = new Set(["fetch", "ls-remote", "pull", "push"]);
const REWRITE_LIST_ARGS = Object.freeze(["config", "-z", "--get-regexp", "^url\\..*\\.(push)?insteadof$"]);
const PROBE_TOPLEVEL_ARGS = Object.freeze(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir",
  "--is-bare-repository", "--show-toplevel"]);

function ownUid() {
  // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * The forwarded names the wrapper sent, as plain strings with no NUL.
 * @param {unknown} value
 */
function forwardedGitEnv(value) {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return Object.fromEntries(CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES
    .filter((name) => typeof record[name] === "string" && record[name] !== "" && !record[name].includes("\0"))
    .map((name) => [name, record[name]]));
}

function shellRecord(shellEnv) {
  return shellEnv && typeof shellEnv === "object" && !Array.isArray(shellEnv) ? shellEnv : {};
}

/**
 * The GIT_SHELL_CONFIG_ENV_NAMES the command's shell sets: each a non-empty string, GIT_CONFIG_COUNT anything but 0;
 * and a HOME or XDG_CONFIG_HOME that is not absolute, which Git resolves from where it runs.
 * @param {unknown} shellEnv what the wrapper sent from the command's shell
 */
function shellGitConfigNames(shellEnv) {
  const record = shellRecord(shellEnv);
  const set = (name) => typeof record[name] === "string" && record[name] !== "";
  return [
    ...GIT_SHELL_CONFIG_ENV_NAMES.filter((name) => set(name) && (name !== "GIT_CONFIG_COUNT" || Number(record[name]) !== 0)),
    ...CODEX_GIT_COMMAND_SHELL_HOME_ENV_NAMES.filter((name) => set(name) && !path.isAbsolute(record[name]))
  ];
}

/**
 * The home and config folder whose global config real Git in the shell reads, as the editor finds them (a path under
 * /tmp is the session's temporary folder on a managed host: fromSession), or null when the shell names no absolute
 * home (such a Git reads no global config of its own, and the editor's own is only more to check).
 * @param {unknown} shellEnv what the wrapper sent from the command's shell
 * @param {(given: string) => string} fromSession
 * @returns {{ configRoot: string, home: string } | null}
 */
function shellGitConfigHome(shellEnv, fromSession = (given) => given) {
  const record = shellRecord(shellEnv);
  const [home, xdg] = CODEX_GIT_COMMAND_SHELL_HOME_ENV_NAMES.map((name) => typeof record[name] === "string" ? record[name] : "");
  if (!path.isAbsolute(home)) return null;
  const configRoot = path.isAbsolute(xdg) ? xdg : path.join(home, ".config");
  return { configRoot: path.resolve(fromSession(configRoot)), home: path.resolve(fromSession(home)) };
}

/**
 * `given` as the operating system resolves it from `base`: each existing part
 * through its link, and `..` from where that leads. A missing part is kept as
 * written, as nothing can lead elsewhere through it.
 * @param {string} base an absolute folder
 * @param {string} given
 */
async function physicalPath(base, given = "") {
  const joined = path.isAbsolute(given) ? given : `${base}/${given}`;
  try {
    return await realpath(joined);
  } catch {
    let current = path.isAbsolute(given) ? "/" : await realpath(base).catch(() => path.resolve(base));
    for (const part of String(given).split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        current = path.dirname(current);
        continue;
      }
      const next = path.join(current, part);
      current = await realpath(next).catch(() => next);
    }
    return current;
  }
}

/**
 * A repository a remote command or clone names: a path on this computer, or a remote URL.
 * @param {string} value
 */
function repositoryArgument(value = "") {
  if (/^file:\/\//iu.test(value)) return { local: value.replace(/^file:\/\/(?:localhost)?/iu, "") || "/" };
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) || /^[^/]*:/u.test(value)) return { remote: value };
  return { local: value };
}

/** The folder `git clone <repository>` makes when it names none. */
function cloneDirectoryName(repository = "") {
  const trimmed = repository.replace(/\/+$/u, "").replace(/\/\.git$/u, "");
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(":")) + 1).replace(/\.git$/u, "");
  return name || "repository";
}

function subcommandArguments(values, start, valueOptions = new Set()) {
  const options = new Map();
  const positionals = [];
  const add = (name, value) => options.set(name, [...(options.get(name) || []), value]);
  for (let index = start; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--") {
      positionals.push(...values.slice(index + 1));
      break;
    }
    if (value.startsWith("-") && value !== "-") {
      const equals = value.indexOf("=");
      if (value.startsWith("--") && equals > 0) {
        add(value.slice(0, equals), value.slice(equals + 1));
      } else if (valueOptions.has(value)) {
        add(value, values[index + 1] ?? "");
        index += 1;
      }
      continue;
    }
    positionals.push(value);
  }
  return { options, positionals };
}

/**
 * The session's places, read only as far as a command needs them: a command
 * that stays in the source reads no connected copies. Where the session's
 * units see its temporary folder at /tmp (`tmpIsSessionTemp`, a managed
 * host's), a path the command names under /tmp is that folder's (fromSession).
 * @param {{ readCopies: () => Promise<Array<{ name: string, path: string }>>, sourceRoot: string,
 *   tmpIsSessionTemp?: boolean }} options
 */
function createSessionGitPlaces({ readCopies, sourceRoot, tmpIsSessionTemp = false }) {
  const tempRoot = sessionTempPath(sourceRoot);
  /** A path the session's command named, as this editor finds it. @param {string} given */
  const fromSession = (given) => tmpIsSessionTemp ? sessionPathFromUnit(given, sourceRoot) : given;
  let source = null;
  let temp = null;
  let copies = null;
  const physicalSource = () => (source ||= physicalPath("/", sourceRoot));
  // The temporary folder counts only as the real folder this account made: a
  // link put in its place leads somewhere else, and another account's is not
  // the session's.
  const physicalTemp = () => (temp ||= lstat(tempRoot).then(
    (entry) => entry.isDirectory() && !entry.isSymbolicLink() && entry.uid === ownUid() ? realpath(tempRoot) : "",
    () => ""
  ));
  const physicalCopies = () => (copies ||= readCopies().then((list) => Promise.all(list.map(async (copy) => ({
    copy,
    root: await physicalPath("/", path.resolve(copy.path))
  })))));

  /**
   * @param {string} location a physical path
   * @returns {Promise<{ kind: "source" | "copy" | "temp" | "other", root: string, copy?: object, path: string }>}
   */
  async function placeOf(location) {
    if (pathInsideOrEqual(sourceRoot, location) || pathInsideOrEqual(await physicalSource(), location)) {
      return { kind: "source", path: location, root: sourceRoot };
    }
    const tempFolder = await physicalTemp();
    if (tempFolder && pathInsideOrEqual(tempFolder, location)) return { kind: "temp", path: location, root: tempRoot };
    const copy = (await physicalCopies()).find((entry) => pathInsideOrEqual(entry.root, location));
    if (copy) return { copy: copy.copy, kind: "copy", path: location, root: path.resolve(copy.copy.path) };
    return { kind: "other", path: location, root: "" };
  }

  // Inside the source as written, which needs no file system read.
  function insideSource(location) {
    return pathInsideOrEqual(sourceRoot, location);
  }

  // Where Git's repository discovery stops: the session's own folder, around
  // its source and copies, and the folder that holds its temporary folder.
  async function discoveryCeilings() {
    const tempFolder = await physicalTemp();
    return [path.dirname(await physicalSource()), ...(tempFolder ? [path.dirname(tempFolder)] : [])].join(":");
  }

  return Object.freeze({
    discoveryCeilings,
    fromSession,
    insideSource,
    placeOf,
    sourceRoot,
    tempRoot
  });
}

/**
 * Where gh and vibe64-github run: by their working directory, which is all
 * they name. Only the source runs them; a copy refuses them below.
 */
async function placeGithubCommand(places, cwd) {
  const place = places.insideSource(cwd) ? { kind: "source", path: cwd, root: places.sourceRoot } : await places.placeOf(cwd);
  if (place.kind === "source" || place.kind === "copy") return { env: {}, place };
  return {
    failure: commandFailure(
      `The AI's gh and vibe64-github run in this session's source, not in ${cwd}.`,
      "vibe64_codex_git_command_cwd_invalid",
      { cwd, statusCode: 403 }
    )
  };
}

function outsideFailure(place, tempRoot, { cwd = false } = {}) {
  return commandFailure(
    `The AI's Git works in this session's source, its connected copies and its own temporary folder, not in ${place.path}. ` +
      `Make throwaway repositories in ${tempRoot}, this session's temporary folder (its TMPDIR).`,
    cwd ? "vibe64_codex_git_command_cwd_invalid" : "vibe64_codex_git_command_place_invalid",
    { cwd: place.path, statusCode: 403, tempRoot }
  );
}

function severalPlacesFailure(places) {
  const named = places.map((place) => place.kind === "copy" ? `connected repository ${place.copy.name}` : "this session's source");
  return commandFailure(
    `This Git command acts on both ${named.join(" and ")}. Run it in one of them: Save saves the copies to their main and Update brings in their main.`,
    "vibe64_codex_git_command_place_mixed",
    { statusCode: 403 }
  );
}

function mixedFailure(place, tempRoot) {
  const where = place.kind === "copy" ? `connected repository ${place.copy.name} (${place.root})` : `this session's source (${place.root})`;
  return commandFailure(
    `This Git command would change ${where} from outside it. Run it there, for example with git -C ${place.root}, ` +
      `where the session's own Git rules apply; from ${tempRoot} Git only reads the source and the copies.`,
    "vibe64_codex_git_command_place_mixed",
    { cwd: place.path, statusCode: 403, tempRoot }
  );
}

// A work tree in the temporary folder that keeps its index and HEAD in a Git folder of the source or a copy that no
// worktree of it made there (its own Git folder through a `.git` file, or another worktree's `.git/worktrees/<name>`)
// changes that folder's index with every write, so the write stays refused. Running it there instead, as mixedFailure
// advises, would change the session's own index, so this names the copy that works: a repository of its own. On 23 Dec
// 2026 Genesis 1.10.66's `genesis break run` was refused here with the advice to run it in the source; its copy, a
// linked worktree the source made, now runs by the source's rules (ownLinkedWorktree).
function borrowedRepositoryFailure(place, workTree, tempRoot) {
  const where = place.kind === "copy" ? `connected repository ${place.copy.name}` : "this session's source";
  return commandFailure(
    `This Git command would change ${where} from outside it: ${workTree.path} keeps its index and HEAD in ${place.path}, ` +
      "a Git folder of that repository's reached through a .git file, not a worktree it made there. Make a throwaway copy " +
      `a repository of its own instead, for example git clone --shared --no-checkout ${place.root} <folder in ${tempRoot}>, ` +
      `which only reads ${place.root}; from ${tempRoot} Git only reads the source and the copies.`,
    "vibe64_codex_git_command_place_mixed",
    { cwd: place.path, statusCode: 403, tempRoot }
  );
}

/**
 * Whether the work tree Git found in the temporary folder is a linked worktree the source or a copy made there with
 * `git worktree add` (Genesis's `genesis break run` makes its throwaway copy so): its Git folder is that repository's
 * `.git/worktrees/<name>`, whose `gitdir` names this very work tree back, so its index, HEAD and logs are its own and
 * none of the source's or another worktree's. It is that repository's own, so its writes run by its rules, as if run
 * there (its identity, its refusals), as long as they touch nothing but the work tree.
 * @param {Array<{ kind: string, path: string, root: string }>} found its Git folder, common folder and work tree
 * @param {Array<{ path: string }>} touched what the command names, which must all be in the work tree
 * @param {(given: string) => string} fromSession
 */
async function ownLinkedWorktree([gitFolder, commonFolder, workTree], touched, fromSession) {
  if (!isSessionPlace(commonFolder) || gitFolder.root !== commonFolder.root) return false;
  if (path.dirname(gitFolder.path) !== path.join(commonFolder.path, "worktrees")) return false;
  if (!touched.every((place) => pathInsideOrEqual(workTree.path, place.path))) return false;
  // Git writes the path as the session's units name it (under /tmp on a managed host).
  const named = await readFile(path.join(gitFolder.path, "gitdir"), "utf8").then((text) => text.trim(), () => "");
  if (!named || !path.isAbsolute(named)) return false;
  return await physicalPath("/", fromSession(named)) === await physicalPath("/", path.join(workTree.path, ".git"));
}

/**
 * The repositories and folders a Git command changes or only reads, each as a
 * physical path: its repository (for init and clone, the one they make) and
 * the repositories clone copies from.
 */
async function gitCommandLocations({ cwd, env, fromSession, invocation, values }) {
  // Each path as the session names it: under /tmp, on a managed host, its temporary folder (fromSession).
  const located = (base, given) => physicalPath(base, fromSession(given));
  let dir = cwd;
  for (const given of invocation.chdirs) dir = await located(dir, given);
  const givenGitDir = invocation.gitDir ?? env.GIT_DIR ?? null;
  const givenWorkTree = invocation.workTree ?? env.GIT_WORK_TREE ?? null;
  const gitDir = givenGitDir !== null ? await located(dir, givenGitDir) : invocation.bare ? dir : "";
  const workTree = givenWorkTree !== null ? await located(dir, givenWorkTree) : "";
  const operation = invocation.operation;
  const { options, positionals } = subcommandArguments(values, invocation.operationIndex + 1, SUBCOMMAND_VALUE_OPTIONS[operation]);
  const named = (...names) => names.flatMap((name) => options.get(name) || []);
  const writes = [];
  const reads = [];
  // A work tree named without a git folder works on the repository Git finds
  // from the working directory, which the command changes as much as the work tree.
  const repositoryEntries = gitDir || workTree ? [gitDir || dir, workTree] : [dir];
  // A git folder named without a work tree works on the working directory
  // unless it is bare, which the temporary folder's probe tells.
  if (gitDir && !workTree && !invocation.bare) reads.push(dir);
  if (operation === "init" && positionals[0] !== undefined) {
    writes.push(await located(dir, positionals[0]), gitDir, workTree);
  } else if (operation === "clone") {
    const source = positionals[0] ?? "";
    writes.push(await located(dir, positionals[1] ?? cloneDirectoryName(source)), gitDir, workTree);
    const local = repositoryArgument(source).local;
    if (local !== undefined && source) reads.push(await located(dir, local));
    for (const reference of named("--reference", "--reference-if-able")) reads.push(await located(dir, reference));
  } else {
    (GIT_READ_ONLY_OPERATIONS.has(operation) ? reads : writes).push(...repositoryEntries);
  }
  for (const separate of named("--separate-git-dir")) writes.push(await located(dir, separate));
  return {
    dir,
    env: {
      ...(givenGitDir !== null ? { GIT_DIR: gitDir } : {}),
      ...(workTree ? { GIT_WORK_TREE: workTree } : {})
    },
    located,
    named,
    positionals,
    reads: reads.filter(Boolean),
    writes: writes.filter(Boolean)
  };
}

/**
 * The remotes on this computer a temporary folder's push, fetch, pull or
 * ls-remote reaches, as the command names them or its repository's remotes
 * list them: push changes them, the others read them.
 */
async function remoteLocations({ found, listRemotes, listRewrites, locations, operation, shellConfig = [] }) {
  if (!REMOTE_OPERATIONS.has(operation)) return { reached: [] };
  // Config the shell gives real Git may name any remote or rewrite, which neither listing below sees.
  if (shellConfig.length > 0) return { failure: shellConfigFailure(shellConfig, operation) };
  // Git also takes a remote from its repository's legacy files (remotes/<name>, branches/<name>), which `remote -v`
  // never lists: a repository keeping any has remotes this check can't see.
  const [gitDir, commonDir] = found;
  for (const folder of [...new Set([gitDir, commonDir].filter(Boolean))]) {
    for (const legacy of ["remotes", "branches"]) {
      if ((await readdir(path.join(folder, legacy)).catch(() => [])).length > 0) {
        return { failure: legacyRemotesFailure(path.join(folder, legacy), operation) };
      }
    }
  }
  const given = locations.named("--repo").at(-1) ?? locations.positionals[0];
  const direction = operation === "push" ? "push" : "fetch";
  let known = new Map();
  if (given === undefined || !repositoryArgument(given).remote) {
    const listed = await listRemotes();
    // A repository whose remotes can't be listed may have any; with no repository there are none to list.
    if (!listed && found.length > 0) return { failure: unlistedRemotesFailure(operation) };
    known = listed || known;
  }
  const remote = given === undefined ? undefined : known.get(given);
  let urls = given === undefined ? [...known.values()].flatMap((listed) => listed[direction]) : remote?.[direction];
  if (!urls) {
    // A repository given on the command line, a URL or a path, is rewritten by url.<base>.insteadOf, and a push's by
    // pushInsteadOf, as `remote -v` already prints a remote's URLs: it may reach where any rewrite leads.
    const rewrites = await listRewrites();
    if (!rewrites) return { failure: unreadableRewritesFailure(operation) };
    urls = rewrittenUrls(given, rewrites, direction);
  }
  // Git resolves a relative path from where it runs once it has found its repository (its top level, or a bare
  // repository's own folder), not from the command's folder: each of them is checked.
  const bases = [...new Set([locations.dir, ...found])];
  const reached = [];
  for (const url of urls) {
    const local = url ? repositoryArgument(url).local : undefined;
    if (local === undefined) continue;
    for (const base of path.isAbsolute(local) ? [locations.dir] : bases) reached.push(await locations.located(base, local));
  }
  return { reached };
}

/**
 * `url` and where Git's URL rewrites take it: the longest insteadOf prefix it starts with, and for a push also the
 * longest pushInsteadOf one.
 * @param {string} url
 * @param {Array<{ base: string, kind: string, prefix: string }>} rewrites
 * @param {"fetch" | "push"} direction
 */
function rewrittenUrls(url, rewrites, direction) {
  const urls = [url];
  for (const kind of direction === "push" ? ["insteadof", "pushinsteadof"] : ["insteadof"]) {
    const longest = rewrites
      .filter((rewrite) => rewrite.kind === kind && url.startsWith(rewrite.prefix))
      .reduce((best, rewrite) => (!best || rewrite.prefix.length > best.prefix.length ? rewrite : best), null);
    if (longest) urls.push(`${longest.base}${url.slice(longest.prefix.length)}`);
  }
  return [...new Set(urls)];
}

/** `git config -z --get-regexp` output for url.<base>.insteadOf and pushInsteadOf: "key\nvalue\0" each. */
function parseRewrites(stdout = "") {
  const rewrites = [];
  for (const entry of String(stdout).split("\0")) {
    const newline = entry.indexOf("\n");
    if (newline < 0) continue;
    const key = entry.slice(0, newline);
    const dot = key.lastIndexOf(".");
    rewrites.push({ base: key.slice("url.".length, dot), kind: key.slice(dot + 1).toLowerCase(), prefix: entry.slice(newline + 1) });
  }
  return rewrites;
}

function unreadableRewritesFailure(operation) {
  return commandFailure(
    `Vibe64 could not read this repository's URL rewrites (git config url.<base>.insteadOf failed), so it can't tell ` +
      `where this git ${operation} would reach and refused it.`,
    "vibe64_codex_git_command_remotes_unreadable",
    { statusCode: 403 }
  );
}

function legacyRemotesFailure(folder, operation) {
  return commandFailure(
    `This repository keeps legacy remote files (${folder}), which name remotes Vibe64 can't check, so it refused this ` +
      `git ${operation}. Remove them and name the remote with git remote add instead.`,
    "vibe64_codex_git_command_remote_legacy",
    { statusCode: 403 }
  );
}

function shellConfigFailure(names, operation) {
  const one = names.length === 1;
  return commandFailure(
    `This shell sets ${names.join(", ")}, which give${one ? "s" : ""} Git config Vibe64 can't read, so it can't tell where ` +
      `this git ${operation} would reach and refused it. Unset ${one ? "it" : "them"} for this command ` +
      `(env ${names.map((name) => `-u ${name}`).join(" ")} git ...), or give the config with git -c.`,
    "vibe64_codex_git_command_remotes_unreadable",
    { statusCode: 403 }
  );
}

function unlistedRemotesFailure(operation) {
  return commandFailure(
    `Vibe64 could not list this repository's remotes (git remote -v failed), so it can't tell where this git ${operation} ` +
      "would reach and refused it.",
    "vibe64_codex_git_command_remotes_unreadable",
    { statusCode: 403 }
  );
}

function parseRemotes(stdout = "") {
  const remotes = new Map();
  for (const line of String(stdout).split("\n")) {
    const match = /^(\S+)\t(.*) \((fetch|push)\)$/u.exec(line);
    if (!match) continue;
    const remote = remotes.get(match[1]) || { fetch: [], push: [] };
    remote[match[3]].push(match[2]);
    remotes.set(match[1], remote);
  }
  return remotes;
}

/**
 * Where a session's AI Git command runs, by what it acts on.
 * @param {object} request
 * @param {string[]} request.args
 * @param {string} request.cwd the command's physical working directory
 * @param {Record<string, string>} request.env what the wrapper forwarded (forwardedGitEnv)
 * @param {string[]} [request.shellConfig] the shell's variables that give Git config of its own (shellGitConfigNames)
 * @param {ReturnType<typeof createSessionGitPlaces>} request.places
 * @param {((request: { cwd: string, fromSession: (given: string) => string, globalArgs: string[], lookupEnv: Record<string, string> }, list: () => Promise<Map<string, { fetch: string[], push: string[] }> | null>) => Promise<Map<string, { fetch: string[], push: string[] }> | null>) | null} [request.remotesCache]
 *   the service's reuse of the temporary folder's `remote -v` while what Git reads for it is unchanged
 * @param {ReturnType<typeof import("./codexGitProbeCache.js").createProbeCache> | null} [request.probeCache] the
 *   service's reuse of the temporary folder's probe while what Git's discovery reads is unchanged
 * @param {(args: string[], env: Record<string, string>) => Promise<{ ok?: boolean, stdout?: string, outputEncoding?: string }>} request.runPlainGit
 *   runs plain local Git, as the temporary folder's commands run, from the command's working directory, with the
 *   shell's HOME and XDG_CONFIG_HOME (shellGitConfigHome), so it reads the global config real Git there reads
 */
async function placeGitCommand({ args, cwd, env, places, probeCache = null, remotesCache = null, runPlainGit, shellConfig = [] }) {
  const values = Array.isArray(args) ? args.map((arg) => String(arg)) : [];
  const invocation = parseGitInvocation(values);
  const explicit = invocation.chdirs.length > 0 || invocation.gitDir !== null || invocation.workTree !== null ||
    invocation.bare || Boolean(env.GIT_DIR || env.GIT_WORK_TREE) || ["clone", "init"].includes(invocation.operation);
  // The hot path: Git run in the source on the source, as the AI's tools run it all the time.
  if (!explicit && places.insideSource(cwd)) return { env: {}, place: { kind: "source", path: cwd, root: places.sourceRoot } };
  const cwdPlace = await places.placeOf(cwd);
  if (cwdPlace.kind === "other") return { failure: outsideFailure(cwdPlace, places.tempRoot, { cwd: true }) };
  if (!explicit && cwdPlace.kind !== "temp") return { env: {}, place: cwdPlace };
  const locations = await gitCommandLocations({ cwd, env, fromSession: places.fromSession, invocation, values });
  const classify = async (list) => Promise.all(list.map((location) => places.placeOf(location)));
  const writes = await classify(locations.writes);
  const reads = await classify(locations.reads);
  const all = [...writes, ...reads];
  const outside = all.find((place) => place.kind === "other");
  if (outside) return { failure: outsideFailure(outside, places.tempRoot) };
  const sessionPlaces = uniquePlaces(all.filter(isSessionPlace));
  if (sessionPlaces.length > 1) return { failure: severalPlacesFailure(sessionPlaces) };
  // The source's and each copy's own rules, remotes included.
  if (sessionPlaces.length === 1 && all.every(isSessionPlace)) return { env: locations.env, place: sessionPlaces[0] };
  const changedFromOutside = writes.find(isSessionPlace);
  if (changedFromOutside) return { failure: mixedFailure(changedFromOutside, places.tempRoot) };

  // Plain local Git in the temporary folder. What Git itself finds there (a
  // `.git` file or core.worktree can lead elsewhere) and the remotes on this
  // computer it reaches must stay in the session too.
  const globalArgs = values.slice(0, invocation.operationIndex);
  const lookupEnv = plainEnv(env, locations.env, { ceiling: await places.discoveryCeilings() });
  // Git, run where the session's units run, names what it finds as the session sees it.
  // The caches key a -C the way the probe reads it, through fromSession (codexGitProbeCache.js).
  const cacheRequest = { cwd, fromSession: places.fromSession, globalArgs, lookupEnv };
  const foundPaths = (await probeRepository({ cacheRequest, globalArgs, invocation, lookupEnv, probeCache, runPlainGit, writes }))
    .map(places.fromSession);
  const found = await classify(foundPaths);
  const remotes = await remoteLocations({
    found: foundPaths,
    listRemotes: async () => {
      const list = async () => {
        const result = await runPlainGit([...globalArgs, "remote", "-v"], lookupEnv);
        return result?.ok === true ? parseRemotes(commandText(result)) : null;
      };
      // Reused only while everything Git reads for it is unchanged (codexGitRemotesCache.js).
      return remotesCache ? remotesCache(cacheRequest, list) : list();
    },
    // The URL rewrites Git applies to a repository the command names, from the same config it reads (its -c included,
    // and the shell's HOME's global config, which runPlainGit's Git reads; config the shell's variables give is refused
    // above); none is Git's exit 1.
    listRewrites: async () => {
      const result = await runPlainGit([...globalArgs, ...REWRITE_LIST_ARGS], lookupEnv);
      if (result?.ok === true) return parseRewrites(commandText(result));
      return result?.exitCode === 1 && !commandText(result) ? [] : null;
    },
    locations,
    operation: invocation.operation,
    shellConfig
  });
  if (remotes.failure) return { failure: remotes.failure };
  const reached = await classify(remotes.reached);
  const changed = [...found.filter(() => writes.length > 0), ...(invocation.operation === "push" ? reached : [])];
  const refused = [...found, ...reached].find((place) => place.kind === "other");
  if (refused) return { failure: outsideFailure(refused, places.tempRoot) };
  const changedSession = changed.find(isSessionPlace);
  if (changedSession) {
    // Git found a work tree here whose Git folder is the source's or a copy's (found: git folder, common folder, top level).
    const workTree = found.length === 3 && found[2].kind === "temp" && found.slice(0, 2).includes(changedSession) ? found[2] : null;
    // A linked worktree the repository made here is its own: the command runs by that repository's rules.
    if (workTree && reached.length === 0 && await ownLinkedWorktree(found, all, places.fromSession)) {
      return { env: locations.env, place: { ...changedSession, path: cwd } };
    }
    return {
      failure: workTree
        ? borrowedRepositoryFailure(changedSession, workTree, places.tempRoot)
        : mixedFailure(changedSession, places.tempRoot)
    };
  }
  const readPlaces = uniquePlaces([...sessionPlaces, ...found, ...reached].filter(isSessionPlace));
  if (readPlaces.length > 1) return { failure: severalPlacesFailure(readPlaces) };
  return {
    env: plainEnv(env, locations.env, { ceiling: lookupEnv.GIT_CEILING_DIRECTORIES, readsSession: readPlaces.length > 0 }),
    place: { kind: "temp", path: cwd, root: places.tempRoot },
    readRoots: readPlaces.map((place) => place.root)
  };
}

function uniquePlaces(list) {
  return [...new Map(list.map((place) => [place.root, place])).values()];
}

function isSessionPlace(place) {
  return place.kind === "source" || place.kind === "copy";
}

function commandText(result = {}) {
  return Buffer.from(result.stdout || "", result.outputEncoding === "base64" ? "base64" : "utf8").toString("utf8");
}

/**
 * The environment of a plain local Git command: the repository the command
 * named, the identity its own Env gave, discovery that stops at the session's
 * folder, and, while it reads the source or a copy, no index refresh there.
 */
function plainEnv(forwarded, locationEnv, { ceiling = "", readsSession = false } = {}) {
  return {
    ...Object.fromEntries(GIT_PLAIN_IDENTITY_ENV_NAMES.filter((name) => forwarded[name]).map((name) => [name, forwarded[name]])),
    ...locationEnv,
    ...(ceiling && ceiling !== "." ? { GIT_CEILING_DIRECTORIES: ceiling } : {}),
    ...(readsSession ? { GIT_OPTIONAL_LOCKS: "0" } : {})
  };
}

/**
 * The repository Git itself finds for a temporary-folder command (its git
 * folder, common folder and work tree), or none: init and clone make theirs,
 * and a folder that is no repository has none to follow.
 */
async function probeRepository({ cacheRequest, globalArgs, invocation, lookupEnv, probeCache, runPlainGit, writes }) {
  if (invocation.operation === "clone" || !invocation.operation) return [];
  const target = invocation.operation === "init" ? writes[0]?.path : "";
  if (target && !await lstat(target).then(() => true, () => false)) return [];
  const probe = async () => {
    const result = await runPlainGit([...globalArgs, ...(target ? ["-C", target] : []), ...PROBE_TOPLEVEL_ARGS], lookupEnv);
    const lines = commandText(result || {}).split("\n").filter(Boolean);
    const bare = lines[2] === "true";
    if (result?.ok !== true && !(bare && lines.length >= 3)) return { ok: false, found: [] };
    return { ok: result?.ok === true, found: [lines[0], lines[1], bare ? "" : lines[3]].filter((line) => line && path.isAbsolute(line)) };
  };
  // Reused only while what Git's discovery reads is unchanged (codexGitProbeCache.js); an init's target never.
  if (!probeCache || target) return (await probe()).found;
  return probeCache(cacheRequest, probe);
}

export {
  CODEX_GIT_COMMAND_FORWARDED_ENV_NAMES,
  CODEX_GIT_COMMAND_SHELL_HOME_ENV_NAMES,
  createSessionGitPlaces,
  forwardedGitEnv,
  physicalPath,
  placeGitCommand,
  placeGithubCommand,
  shellGitConfigHome,
  shellGitConfigNames,
  SUBCOMMAND_VALUE_OPTIONS,
  subcommandArguments
};
