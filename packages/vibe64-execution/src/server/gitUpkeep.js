// Git's own upkeep in the repositories Vibe64 creates and owns. Git starts `git maintenance run --auto` after a commit,
// fetch or push, detached by default, and Vibe64 ends whatever a command leaves running when the command ends. A run
// ended that way leaves `objects/pack/multi-pack-index.lock` behind, and every later run then writes a whole-repository
// pack and fails on that lock before it deletes the old packs: each commit added a full pack (a workspace's repository
// reached 216 packs, 43 GB). So no Git starts maintenance in these repositories (`maintenance.auto=false` in each one's
// own config, set where it is made and again by each upkeep), and Vibe64 runs it itself, in the foreground, as a job
// that waits for it, once the locks a dead run left are gone.
// Git's own gc also removed what a killed run leaves and what nothing reaches any more; maintenance's geometric repack
// does neither, so Vibe64 does it too: a killed repack's partial packs and ref snapshots, and unreachable loose objects
// past gc's two weeks of grace (`git prune`). A workspace's session source had kept 871 ref snapshots (93 MiB) and a
// 7 MiB partial pack.
// A session can write its own repository's .git, and the editor does this upkeep: so the upkeep refuses a repository
// whose Git folder is not its own (a .git file, a commondir or a link naming another folder), and lists and removes its
// files only through filesBeneath with no link followed (`objects` or `objects/pack` made a link is refused), never in
// the folder a link would lead to.
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { lstatBeneath, readdirBeneath, rmBeneath } from "./filesBeneath.js";

const GIT_AUTO_MAINTENANCE_KEY = "maintenance.auto";
// `git clone`'s option that writes the setting into the new repository's own config.
const GIT_CLONE_MAINTENANCE_OFF_ARGS = Object.freeze(["--config", `${GIT_AUTO_MAINTENANCE_KEY}=false`]);
// Run in a repository (or with `--git-dir` before it): writes the setting into its own config. Idempotent.
const GIT_MAINTENANCE_OFF_CONFIG_ARGS = Object.freeze(["config", GIT_AUTO_MAINTENANCE_KEY, "false"]);
// Vibe64's own run: what Git's automatic maintenance would do now, in the foreground, so the job waits for it.
const GIT_UPKEEP_ARGS = Object.freeze(["-c", "maintenance.autoDetach=false", "maintenance", "run", "--auto", "--quiet"]);
// Unreachable loose objects go after the grace git's own gc gives them, so an object a running command has just
// written and not yet referenced is never one of them.
const GIT_PRUNE_ARGS = Object.freeze(["prune", "--expire=2.weeks.ago"]);
const GIT_COUNT_OBJECTS_ARGS = Object.freeze(["count-objects", "-v"]);
// A running repack writes its partial files for minutes, never an hour: older ones belong to a run that was killed.
const GIT_LEFTOVER_AGE_MS = 60 * 60_000;
// Where a repack writes before it renames, and the names it writes: `objects/pack/tmp_pack_*` (and git's other
// `tmp_*` there), `objects/pack/.tmp-<pid>-pack*`, and the ref snapshot `objects/bitmap-ref-tips_*`.
const GIT_LEFTOVER_PLACES = Object.freeze([
  { folder: ["objects", "pack"], name: /^(?:tmp_|\.tmp-\d+-pack)/u },
  { folder: ["objects"], name: /^bitmap-ref-tips_/u }
]);

/**
 * The shell line that writes the setting into the bare repository a shell variable names, for the repository scripts.
 * @param {string} gitDirVariable a shell variable's name, without `$`
 */
function gitMaintenanceOffScriptLine(gitDirVariable) {
  return `git --git-dir "$${gitDirVariable}" ${GIT_MAINTENANCE_OFF_CONFIG_ARGS.join(" ")}`;
}

function inside(target, roots) {
  // A deleted file's link ends " (deleted)"; it still names where it was.
  const resolved = target.replace(/ \(deleted\)$/u, "");
  return roots.some(root => resolved === root || resolved.startsWith(`${root}${path.sep}`));
}

// Git's own programs: `git` and its helpers (git-remote-https, git-upload-pack...).
const GIT_PROGRAM = /^git(?:-|$)/u;

async function isGitProcess(processRoot) {
  // Kept: a process that ended, or another account's, has no name this process can read.
  const [comm, exe] = await Promise.all([
    readFile(path.join(processRoot, "comm"), "utf8").catch(() => ""),
    readlink(path.join(processRoot, "exe")).catch(() => "")
  ]);
  return GIT_PROGRAM.test(comm.trim()) || GIT_PROGRAM.test(path.basename(exe.replace(/ \(deleted\)$/u, "")));
}

/**
 * The first process that may hold a Git lock in a repository, as `{ pid, path }`, or null: one with a file inside the
 * Git folder open (a Git that took a lock keeps it open), or a Git process working inside the Git folder or work tree.
 * Any other process in the work tree (a shell, an AI, a Preview, a helper waiting for a Save) holds no Git lock. Only
 * the links this process can read count: another account's processes are not visible to it.
 * @param {{ gitDir: string, worktree: string }} roots absolute, resolved paths; `worktree` empty for a bare repository
 * @param {{ procRoot?: string }} [options] where the process table is (a test's stand-in)
 */
async function lockHolder({ gitDir, worktree }, { procRoot = "/proc" } = {}) {
  const repositoryRoots = [gitDir, worktree].filter(Boolean);
  // Kept: a process table that cannot be listed holds nothing this process can see.
  const pids = (await readdir(procRoot).catch(() => [])).filter(name => /^\d+$/u.test(name));
  const holders = await Promise.all(pids.map(async (pid) => {
    const processRoot = path.join(procRoot, pid);
    const fdRoot = path.join(processRoot, "fd");
    // Kept: a process that ended, or another account's, has no links to read.
    const fds = await readdir(fdRoot).catch(() => []);
    for (const fd of fds) {
      const target = await readlink(path.join(fdRoot, fd)).catch(() => "");
      if (target && inside(target, [gitDir])) return { path: target, pid: Number(pid) };
    }
    const cwd = await readlink(path.join(processRoot, "cwd")).catch(() => "");
    if (cwd && inside(cwd, repositoryRoots) && await isGitProcess(processRoot)) return { path: cwd, pid: Number(pid) };
    return null;
  }));
  return holders.find(Boolean) || null;
}

// Every file operation in a Git folder a session can write: below it, following no link at all.
const NO_LINKS = Object.freeze({ links: "none" });

/**
 * The names in a folder below the Git folder; none when it is not there. A link on the way is refused, never followed.
 * @param {string} gitDir @param {string} folder relative to it
 */
async function gitFolderNames(gitDir, folder) {
  try {
    return await readdirBeneath(gitDir, folder, NO_LINKS);
  } catch (error) {
    // Kept: a repository with no such folder yet has nothing in it.
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function lockFiles(gitDir) {
  const packRoot = path.join("objects", "pack");
  const packLocks = (await gitFolderNames(gitDir, packRoot))
    .filter(name => name.endsWith(".lock"))
    .map(name => path.join(packRoot, name));
  // Kept: no gc.pid is the usual case.
  const gcPidPresent = await lstatBeneath(gitDir, "gc.pid", NO_LINKS).then(() => true, () => false);
  return [...packLocks, ...(gcPidPresent ? ["gc.pid"] : [])];
}

/** Removes `file` (relative to the Git folder) itself, through no link. */
function removeGitFile(gitDir, file) {
  return rmBeneath(gitDir, file, { ...NO_LINKS, force: true });
}

/**
 * Removes the pack locks (`objects/pack/*.lock`) and `gc.pid` a dead Git run left in a repository, only while no
 * process may hold them (lockHolder): a lock a live process may hold is never removed. Answers
 * `{ removed, left, holder }`: what it removed, what is still there, and the process that kept them. `gitDir` is the
 * repository's own Git folder, itself not a link; nothing is listed or removed through a link below it.
 * @param {{ gitDir: string, worktree?: string, procRoot?: string }} repository
 */
async function clearStaleGitLocks({ gitDir, worktree = "", procRoot = "/proc" }) {
  const locks = await lockFiles(gitDir);
  const shown = locks.map(lock => path.join(gitDir, lock));
  if (!locks.length) return { holder: null, left: [], removed: [] };
  const resolve = root => root ? realpath(root).catch(() => path.resolve(root)) : "";
  const holder = await lockHolder({ gitDir: await resolve(gitDir), worktree: await resolve(worktree) }, { procRoot });
  if (holder) return { holder, left: shown, removed: [] };
  await Promise.all(locks.map(lock => removeGitFile(gitDir, lock)));
  return { holder: null, left: [], removed: shown };
}

/**
 * The partial files a killed repack left (GIT_LEFTOVER_PLACES), older than an hour, as `{ path, bytes }`. Only plain
 * files: a link is never followed.
 * @param {string} gitDir
 * @param {number} now
 */
async function gitLeftovers(gitDir, now) {
  const found = await Promise.all(GIT_LEFTOVER_PLACES.map(async ({ folder, name }) => {
    const root = path.join(...folder);
    const names = (await gitFolderNames(gitDir, root)).filter(entry => name.test(entry));
    const files = await Promise.all(names.map(async (entry) => {
      const file = path.join(root, entry);
      // Kept: a file another run renamed or removed meanwhile is not a leftover.
      const stat = await lstatBeneath(gitDir, file, NO_LINKS).catch(() => null);
      if (!stat?.isFile() || now - stat.mtimeMs < GIT_LEFTOVER_AGE_MS) return null;
      return { bytes: stat.size, file, path: path.join(gitDir, file) };
    }));
    return files.filter(Boolean);
  }));
  return found.flat();
}

function looseObjects(result) {
  const fields = Object.fromEntries(String(result?.stdout || result?.output || "").split(/\r?\n/u)
    .map(line => line.split(/:\s*/u)).filter(pair => pair.length === 2).map(([key, value]) => [key, Number(value) || 0]));
  return { bytes: (fields.size || 0) * 1024, count: fields.count || 0 };
}

/**
 * The repository's own Git folder: `<repositoryPath>/.git`, a real folder (not a link, not a .git file naming another
 * one), or the bare repository itself; refused when Git names any other (a commondir, a gitfile, a link), since the
 * upkeep would then write config, run maintenance and remove files in a folder the session chose.
 * @param {string} repositoryPath @param {string} described Git's absolute common dir @param {boolean} bare
 */
async function ownGitFolder(repositoryPath, described, bare) {
  const gitDir = bare ? repositoryPath : path.join(repositoryPath, ".git");
  const refused = () => Object.assign(new Error(`Git upkeep did not run in ${repositoryPath}: its Git folder is ` +
    `${described || "unnamed"}, not the repository's own ${gitDir}.`), { code: "vibe64_git_upkeep_foreign_git_folder" });
  if (!bare) {
    const entry = await lstatBeneath(repositoryPath, ".git", NO_LINKS).catch(() => null);
    if (!entry?.isDirectory()) throw refused();
  }
  const [real, named] = await Promise.all([realpath(gitDir).catch(() => ""), realpath(described).catch(() => "")]);
  if (!real || real !== named) throw refused();
  return gitDir;
}

function upkeepError(result, step) {
  const detail = String(result?.stderr || result?.output || result?.error || "").trim();
  return Object.assign(new Error(`Git upkeep could not ${step}${detail ? `: ${detail}` : "."}`), {
    code: String(result?.code || "") || "vibe64_git_upkeep_failed"
  });
}

/**
 * Git's upkeep of one repository Vibe64 owns: its own config turns automatic maintenance off, the locks a dead run
 * left go (clearStaleGitLocks), and then maintenance runs once in the foreground through `runGit`, the caller's job.
 * While a lock stays, maintenance does not run, since it would write a whole pack it could not then replace, and
 * nothing is cleaned. With no process holding the repository (lockHolder), a killed repack's leftovers older than an
 * hour go first, and after maintenance the unreachable loose objects past their grace.
 * Answers `{ gitDir, locks, maintenance, cleanup }`; `cleanup` (when maintenance ran) holds the process that kept the
 * cleaning from running (`holder`), each leftover removed (`leftovers`: `{ path, bytes }`), and what `pruned` freed
 * (`bytes`, `count` of objects). Maintenance's own tasks already expire rerere's old resolutions.
 * @param {object} input
 * @param {string} input.repositoryPath the work tree, or a bare repository
 * @param {(args: string[], options: { cwd: string }) => Promise<{ ok?: boolean }>} input.runGit
 * @param {string} [input.procRoot]
 */
async function upkeepGitRepository({ procRoot = "/proc", repositoryPath, runGit }) {
  const cwd = repositoryPath;
  const described = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir", "--is-bare-repository"], { cwd });
  if (described?.ok !== true) throw upkeepError(described, "read the repository");
  const [commonDir, bare] = String(described.stdout || described.output || "").trim().split(/\r?\n/u);
  const gitDir = await ownGitFolder(repositoryPath, commonDir, bare === "true");
  const configured = await runGit([...GIT_MAINTENANCE_OFF_CONFIG_ARGS], { cwd });
  if (configured?.ok !== true) throw upkeepError(configured, "turn automatic maintenance off");
  const worktree = bare === "true" ? "" : repositoryPath;
  const locks = await clearStaleGitLocks({ gitDir, procRoot, worktree });
  if (locks.left.length) return { gitDir, locks, maintenance: "held" };
  const holder = await lockHolder({
    gitDir: await realpath(gitDir).catch(() => path.resolve(gitDir)),
    worktree: worktree && await realpath(worktree).catch(() => path.resolve(worktree))
  }, { procRoot });
  const found = holder ? [] : await gitLeftovers(gitDir, Date.now());
  await Promise.all(found.map(leftover => removeGitFile(gitDir, leftover.file)));
  const leftovers = found.map(({ bytes, path: file }) => ({ bytes, path: file }));
  const maintained = await runGit([...GIT_UPKEEP_ARGS], { cwd });
  if (maintained?.ok !== true) throw upkeepError(maintained, "run maintenance");
  const cleanup = { holder, leftovers, pruned: { bytes: 0, count: 0 } };
  if (holder) return { cleanup, gitDir, locks, maintenance: "ran" };
  const counted = async () => {
    const result = await runGit([...GIT_COUNT_OBJECTS_ARGS], { cwd });
    if (result?.ok !== true) throw upkeepError(result, "count loose objects");
    return looseObjects(result);
  };
  const before = await counted();
  const pruned = await runGit([...GIT_PRUNE_ARGS], { cwd });
  if (pruned?.ok !== true) throw upkeepError(pruned, "prune unreachable objects");
  const after = await counted();
  cleanup.pruned = { bytes: Math.max(0, before.bytes - after.bytes), count: Math.max(0, before.count - after.count) };
  return { cleanup, gitDir, locks, maintenance: "ran" };
}

export {
  GIT_CLONE_MAINTENANCE_OFF_ARGS,
  GIT_MAINTENANCE_OFF_CONFIG_ARGS,
  GIT_UPKEEP_ARGS,
  clearStaleGitLocks,
  gitMaintenanceOffScriptLine,
  upkeepGitRepository
};
