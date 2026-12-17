// Git's own upkeep in the repositories Vibe64 creates and owns. Git starts `git maintenance run --auto` after a commit,
// fetch or push, detached by default, and Vibe64 ends whatever a command leaves running when the command ends. A run
// ended that way leaves `objects/pack/multi-pack-index.lock` behind, and every later run then writes a whole-repository
// pack and fails on that lock before it deletes the old packs: each commit added a full pack (a workspace's repository
// reached 216 packs, 43 GB). So no Git starts maintenance in these repositories (`maintenance.auto=false` in each one's
// own config, set where it is made and again by each upkeep), and Vibe64 runs it itself, in the foreground, as a job
// that waits for it, once the locks a dead run left are gone.
import { lstat, readdir, readFile, readlink, realpath, rm } from "node:fs/promises";
import path from "node:path";

const GIT_AUTO_MAINTENANCE_KEY = "maintenance.auto";
// `git clone`'s option that writes the setting into the new repository's own config.
const GIT_CLONE_MAINTENANCE_OFF_ARGS = Object.freeze(["--config", `${GIT_AUTO_MAINTENANCE_KEY}=false`]);
// Run in a repository (or with `--git-dir` before it): writes the setting into its own config. Idempotent.
const GIT_MAINTENANCE_OFF_CONFIG_ARGS = Object.freeze(["config", GIT_AUTO_MAINTENANCE_KEY, "false"]);
// Vibe64's own run: what Git's automatic maintenance would do now, in the foreground, so the job waits for it.
const GIT_UPKEEP_ARGS = Object.freeze(["-c", "maintenance.autoDetach=false", "maintenance", "run", "--auto", "--quiet"]);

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

async function lockFiles(gitDir) {
  const packRoot = path.join(gitDir, "objects", "pack");
  // Kept: a repository with no pack folder yet has no pack locks.
  const packLocks = (await readdir(packRoot).catch(() => []))
    .filter(name => name.endsWith(".lock"))
    .map(name => path.join(packRoot, name));
  const gcPid = path.join(gitDir, "gc.pid");
  // Kept: no gc.pid is the usual case.
  const gcPidPresent = await lstat(gcPid).then(() => true, () => false);
  return [...packLocks, ...(gcPidPresent ? [gcPid] : [])];
}

/**
 * Removes the pack locks (`objects/pack/*.lock`) and `gc.pid` a dead Git run left in a repository, only while no
 * process may hold them (lockHolder): a lock a live process may hold is never removed. Answers
 * `{ removed, left, holder }`: what it removed, what is still there, and the process that kept them.
 * @param {{ gitDir: string, worktree?: string, procRoot?: string }} repository
 */
async function clearStaleGitLocks({ gitDir, worktree = "", procRoot = "/proc" }) {
  const locks = await lockFiles(gitDir);
  if (!locks.length) return { holder: null, left: [], removed: [] };
  const resolve = root => root ? realpath(root).catch(() => path.resolve(root)) : "";
  const holder = await lockHolder({ gitDir: await resolve(gitDir), worktree: await resolve(worktree) }, { procRoot });
  if (holder) return { holder, left: locks, removed: [] };
  await Promise.all(locks.map(lock => rm(lock, { force: true })));
  return { holder: null, left: [], removed: locks };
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
 * While a lock stays, maintenance does not run, since it would write a whole pack it could not then replace.
 * @param {object} input
 * @param {string} input.repositoryPath the work tree, or a bare repository
 * @param {(args: string[], options: { cwd: string }) => Promise<{ ok?: boolean }>} input.runGit
 * @param {string} [input.procRoot]
 */
async function upkeepGitRepository({ procRoot = "/proc", repositoryPath, runGit }) {
  const cwd = repositoryPath;
  const described = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir", "--is-bare-repository"], { cwd });
  if (described?.ok !== true) throw upkeepError(described, "read the repository");
  const [gitDir, bare] = String(described.stdout || described.output || "").trim().split(/\r?\n/u);
  const configured = await runGit([...GIT_MAINTENANCE_OFF_CONFIG_ARGS], { cwd });
  if (configured?.ok !== true) throw upkeepError(configured, "turn automatic maintenance off");
  const locks = await clearStaleGitLocks({ gitDir, procRoot, worktree: bare === "true" ? "" : repositoryPath });
  if (locks.left.length) return { gitDir, locks, maintenance: "held" };
  const maintained = await runGit([...GIT_UPKEEP_ARGS], { cwd });
  if (maintained?.ok !== true) throw upkeepError(maintained, "run maintenance");
  return { gitDir, locks, maintenance: "ran" };
}

export {
  GIT_CLONE_MAINTENANCE_OFF_ARGS,
  GIT_MAINTENANCE_OFF_CONFIG_ARGS,
  GIT_UPKEEP_ARGS,
  clearStaleGitLocks,
  gitMaintenanceOffScriptLine,
  upkeepGitRepository
};
