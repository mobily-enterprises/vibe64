import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, statfs, utimes } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { vibe64Host } from "./hostProfile.js";
import { removeTree } from "./removeTree.js";
import { commandFailureStatus } from "./result.js";

/**
 * The runner every git step goes through, which the caller passes: the daemon's
 * runVibe64Command, or, inside the one-job checkpoint's child, the capture
 * engine alone. This module never loads the daemon's runner itself, so that
 * child starts without it.
 * @typedef {typeof import("./runVibe64Command.js").runVibe64Command} CheckpointCommandRunner
 */

const GIT_CHECKPOINT_TIMEOUT_MS = 30_000;
// One bound for the whole sequence run as a single job; each git step inside
// it keeps its own 30-second limit.
const GIT_CHECKPOINT_JOB_TIMEOUT_MS = 120_000;
const GIT_CHECKPOINT_COMMAND_PATH = fileURLToPath(new URL("./gitTurnCheckpointCommand.js", import.meta.url));
// A temporary index directory untouched this long belongs to a run that was
// killed; a live tree write changes it within seconds and ends within minutes.
const STALE_TEMPORARY_TREE_MS = 15 * 60_000;
// More changed paths than this are reported as unknown: the list travels in every project page's session summary.
const CHECKPOINT_CHANGED_PATHS_LIMIT = 100;
const DEFAULT_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES = 512 * 1024 * 1024;
const DEFAULT_CHECKPOINT_DISK_RESERVE_BYTES = 1024 * 1024 * 1024;
const CHECKPOINT_OUTCOMES = new Set([
  "cancelled",
  "completed",
  "failed",
  "interrupted"
]);
// readable-check: allow no-process-state - per-process: orders the checkpoints this process's agent turns make in one worktree, one after another
const checkpointOperations = new Map();

/**
 * @param {object} checkpoint
 * @param {string} [checkpoint.outerTurnId]
 * @param {string} [checkpoint.outcome]
 * @param {object} [checkpoint.project] the project the git commands run for
 * @param {CheckpointCommandRunner} checkpoint.runCommand
 * @param {string} [checkpoint.sessionId]
 * @param {number} [checkpoint.temporaryDiskBudgetBytes]
 * @param {number} [checkpoint.temporaryDiskReserveBytes]
 * @param {string} [checkpoint.timestamp]
 * @param {string} [checkpoint.worktreePath]
 */
// readable-check: allow dependency-default - input validation: a checkpoint request, whose project defaults to none
async function createGitTurnCheckpoint({
  outerTurnId = "",
  outcome = "completed",
  // readable-check: allow dependency-default - input validation: a checkpoint request, whose project defaults to none
  project = {},
  runCommand,
  sessionId = "",
  temporaryDiskBudgetBytes,
  temporaryDiskReserveBytes,
  timestamp = "",
  worktreePath = ""
} = {}) {
  const identity = checkpointIdentity({
    outerTurnId,
    outcome,
    sessionId,
    timestamp,
    worktreePath
  });
  const refs = checkpointRefs(identity);
  return withSerializedCheckpoint(identity.worktreePath, () => createGitTurnCheckpointUnlocked({
    identity,
    project,
    refs,
    runCommand,
    temporaryDiskBudgetBytes,
    temporaryDiskReserveBytes
  }));
}

/**
 * The daemon's checkpoint: the same git sequence run as one command (one
 * managed job under managed execution) instead of one job per git step. The
 * daemon still serializes snapshots per worktree, resolves the disk settings
 * and, through the command's own env, the commit identity.
 * @param {object} checkpoint
 * @param {string} [checkpoint.outerTurnId]
 * @param {string} [checkpoint.outcome]
 * @param {object} [checkpoint.project] the project the git commands run for
 * @param {CheckpointCommandRunner} checkpoint.runCommand
 * @param {string} [checkpoint.sessionId]
 * @param {number} [checkpoint.temporaryDiskBudgetBytes]
 * @param {number} [checkpoint.temporaryDiskReserveBytes]
 * @param {string} [checkpoint.timestamp]
 * @param {string} [checkpoint.worktreePath]
 */
// readable-check: allow dependency-default - input validation: a checkpoint request, whose project defaults to none
async function createGitTurnCheckpointAsOneJob({
  outerTurnId = "",
  outcome = "completed",
  project = {},
  runCommand,
  sessionId = "",
  temporaryDiskBudgetBytes,
  temporaryDiskReserveBytes,
  timestamp = "",
  worktreePath = ""
} = {}) {
  const identity = checkpointIdentity({
    outerTurnId,
    outcome,
    sessionId,
    timestamp,
    worktreePath
  });
  const payload = {
    // The child process starts without this process's host profile.
    hostProfile: vibe64Host(),
    input: {
      ...identity,
      temporaryDiskBudgetBytes: checkpointTemporaryDiskBudgetBytes(temporaryDiskBudgetBytes),
      temporaryDiskReserveBytes: checkpointDiskReserveBytes(temporaryDiskReserveBytes)
    }
  };
  return withSerializedCheckpoint(identity.worktreePath, async () => checkpointJobValue(await runCommand({
    actor: "daemon",
    allowedRoots: [identity.worktreePath],
    args: [GIT_CHECKPOINT_COMMAND_PATH],
    command: "node",
    cwd: identity.worktreePath,
    envPolicy: "session",
    execution: { label: "Saving a recovery checkpoint" },
    gitSafeDirectories: [identity.worktreePath],
    input: JSON.stringify(payload),
    mode: "capture",
    project,
    purpose: "source",
    runtimes: ["node26", "git"],
    timeout: GIT_CHECKPOINT_JOB_TIMEOUT_MS
  })));
}

/**
 * The child reports its checkpoint or its own failure as JSON. Anything else,
 * including a job the host refused, killed or could not drain, fails the
 * checkpoint with the host's message and code, as a failed git step did.
 */
function checkpointJobValue(result = {}) {
  let response = null;
  try {
    response = JSON.parse(String(result.stdout || "").trim());
  } catch {
    // The command result below carries the failure.
  }
  if (result.ok === true && response?.ok === true) return response.value;
  if (response?.ok === false && response.error) {
    throw checkpointError(response.error.message, response.error.code || "vibe64_checkpoint_failed");
  }
  throw failedCheckpointCommand(result, ["stderr", "error", "output"]);
}

/**
 * A failed checkpoint command's error: what it said (the first of `fields` it filled), after how it ended when its
 * time limit or a signal stopped it, which what it printed by then never says.
 * @param {object} result runCommand's result
 * @param {string[]} fields
 */
function failedCheckpointCommand(result, fields) {
  const said = fields.map((field) => String(result[field] || "").trim()).find(Boolean) || "";
  const stopped = result.timedOut === true || String(result.signal || "").trim() ? commandFailureStatus(result) : "";
  return checkpointError(
    stopped ? `Git checkpoint command failed (${stopped})${said ? `: ${said}` : "."}` : said || "Git checkpoint command failed.",
    result.code || "vibe64_checkpoint_git_failed"
  );
}

/**
 * @param {object} checkpoint
 * @param {ReturnType<typeof checkpointIdentity>} [checkpoint.identity]
 * @param {object} [checkpoint.project] the project the git commands run for
 * @param {ReturnType<typeof checkpointRefs>} [checkpoint.refs]
 * @param {CheckpointCommandRunner} checkpoint.runCommand
 * @param {number} [checkpoint.temporaryDiskBudgetBytes]
 * @param {number} [checkpoint.temporaryDiskReserveBytes]
 */
async function createGitTurnCheckpointUnlocked({
  identity = {},
  project = {},
  refs = {},
  runCommand,
  temporaryDiskBudgetBytes,
  temporaryDiskReserveBytes
} = {}) {
  const existingCommit = await optionalGitOutput(runCommand, identity.worktreePath, [
    "rev-parse",
    "--verify",
    refs.turnRef
  ], { project });
  if (existingCommit) {
    return validateExistingCheckpoint({
      commit: existingCommit,
      identity,
      project,
      refs,
      runCommand
    });
  }

  const headCommit = await requiredGitOutput(runCommand, identity.worktreePath, [
    "rev-parse", "--verify", "HEAD"
  ], { project });
  const tree = await writeGitWorktreeTreeUnlocked({
    baseCommit: headCommit,
    project,
    runCommand,
    temporaryDiskBudgetBytes,
    temporaryDiskReserveBytes,
    worktreePath: identity.worktreePath
  });
  const absentObject = await zeroObjectId(runCommand, identity.worktreePath, { project });
  for (let attempt = 0; ; attempt += 1) {
    const latestCommit = await optionalGitOutput(runCommand, identity.worktreePath, [
      "rev-parse", "--verify", refs.latestRef
    ], { project });
    const parentCommit = latestCommit || headCommit;
    const commit = await requiredGitOutput(runCommand, identity.worktreePath, [
      "commit-tree", tree, "-p", parentCommit
    ], {
      env: checkpointDateEnv(identity.timestamp),
      input: checkpointMessage(identity),
      project
    });
    try {
      // Publish the turn and latest pointer together. Another process may share
      // these refs even though this process serializes worktree snapshots.
      await requiredGitOutput(runCommand, identity.worktreePath, ["update-ref", "--stdin"], {
        input: `start\ncreate ${refs.turnRef} ${commit}\nupdate ${refs.latestRef} ${commit} ${latestCommit || absentObject}\nprepare\ncommit\n`,
        project
      });
    } catch (error) {
      const publishedTurn = await optionalGitOutput(runCommand, identity.worktreePath, [
        "rev-parse", "--verify", refs.turnRef
      ], { project });
      if (publishedTurn) {
        return validateExistingCheckpoint({ commit: publishedTurn, identity, project, refs, runCommand });
      }
      const currentLatest = await optionalGitOutput(runCommand, identity.worktreePath, [
        "rev-parse", "--verify", refs.latestRef
      ], { project });
      if (attempt >= 2 || currentLatest === latestCommit) throw error;
      // Re-parent the same captured tree onto the winning checkpoint. Real Git
      // failures are not retried, and neither checkpoint's history is discarded.
      continue;
    }
    return {
      baseCommit: parentCommit,
      // A session's first checkpoint has HEAD as its parent, which misses what the turn committed: unknown.
      changedPaths: latestCommit
        ? await changedPathsBetween(runCommand, identity.worktreePath, parentCommit, commit, project)
        : null,
      commit,
      created: true,
      latestRef: refs.latestRef,
      ok: true,
      outerTurnId: identity.outerTurnId,
      outcome: identity.outcome,
      sessionId: identity.sessionId,
      tree,
      turnRef: refs.turnRef
    };
  }
}

async function writeGitWorktreeTree({
  baseCommit = "HEAD",
  paths = [],
  project = {},
  runCommand,
  temporaryDiskBudgetBytes,
  temporaryDiskReserveBytes,
  worktreePath = ""
} = {}) {
  const normalizedWorktreePath = path.resolve(singleLine(worktreePath, "worktreePath"));
  return withSerializedCheckpoint(normalizedWorktreePath, () => writeGitWorktreeTreeUnlocked({
    baseCommit,
    paths,
    project,
    runCommand,
    temporaryDiskBudgetBytes,
    temporaryDiskReserveBytes,
    worktreePath: normalizedWorktreePath
  }));
}

async function writeGitWorktreeTreeUnlocked({
  baseCommit = "HEAD",
  paths = [],
  project = {},
  runCommand,
  temporaryDiskBudgetBytes,
  temporaryDiskReserveBytes,
  worktreePath = ""
} = {}) {
  const normalizedWorktreePath = path.resolve(singleLine(worktreePath, "worktreePath"));
  const gitDirectory = await requiredGitOutput(runCommand, normalizedWorktreePath, [
    "rev-parse",
    "--absolute-git-dir"
  ], { project });
  const checkpointRoot = path.join(gitDirectory, "vibe64-checkpoints");
  await mkdir(checkpointRoot, { recursive: true });
  await removeStaleTemporaryTrees(checkpointRoot);
  const temporaryRoot = await mkdtemp(path.join(checkpointRoot, ".tree-"));
  const temporaryIndex = path.join(temporaryRoot, "index");
  try {
    const indexEnv = { GIT_INDEX_FILE: temporaryIndex };
    const seeded = await seedTemporaryIndex({
      baseCommit: baseCommit || "HEAD",
      gitDirectory,
      indexEnv,
      project,
      runCommand,
      temporaryIndex,
      worktreePath: normalizedWorktreePath
    });
    if (!seeded) {
      await rm(temporaryIndex, { force: true });
      await requiredGitOutput(runCommand, normalizedWorktreePath, [
        "read-tree",
        baseCommit || "HEAD"
      ], { env: indexEnv, project });
    }
    const selectedPaths = Array.isArray(paths)
      ? paths.map((entry) => String(entry || "")).filter(Boolean)
      : [];
    const { untrackedPaths } = await assertCheckpointDiskBudget({
      gitDirectory,
      paths: selectedPaths,
      project,
      runCommand,
      temporaryDiskBudgetBytes,
      temporaryDiskReserveBytes,
      worktreePath: normalizedWorktreePath
    });
    const addPaths = selectedPaths.length > 0 ? selectedPaths : ["."];
    const commitless = await commitlessNestedRepositories({
      project,
      runCommand,
      untrackedPaths,
      worktreePath: normalizedWorktreePath
    });
    await requiredGitOutput(runCommand, normalizedWorktreePath, commitless.length > 0
      ? [
          "add",
          "-A",
          "--",
          ...addPaths.map((entry) => `:(literal)${entry}`),
          ...commitless.map((entry) => `:(exclude,literal)${entry}`)
        ]
      : ["add", "-A", "--", ...addPaths], {
      env: commitless.length > 0 ? indexEnv : { ...indexEnv, GIT_LITERAL_PATHSPECS: "1" },
      project
    });
    return await requiredGitOutput(runCommand, normalizedWorktreePath, [
      "write-tree"
    ], { env: indexEnv, project });
  } finally {
    await removeTree(temporaryRoot);
  }
}

/**
 * Untracked nested repositories with no commit checked out (made with `git init` and never committed): Git has no
 * commit to record for one as a gitlink, and `git add` refuses the whole tree with "does not have a commit checked
 * out". The tree leaves them out, as it leaves out the content behind a gitlink; they stay untracked files of the
 * source, which `git status` and the archive's untracked snapshot still see. `untrackedPaths` is
 * `git ls-files --others --exclude-standard` of the paths added, which lists an untracked nested repository as one entry
 * ending in "/"; one whose HEAD names a commit is left to `git add` as before.
 */
async function commitlessNestedRepositories({ project, runCommand, untrackedPaths, worktreePath }) {
  const commitless = [];
  for (const entry of untrackedPaths.filter((candidate) => candidate.endsWith("/"))) {
    const repository = entry.slice(0, -1);
    const head = await gitCommand(runCommand, worktreePath, [
      "-C",
      repository,
      "rev-parse",
      "--verify",
      "--quiet",
      "HEAD^{commit}"
    ], { project });
    if (head.ok !== true) commitless.push(repository);
  }
  return commitless;
}

/**
 * Starts the temporary index from a copy of the worktree's own, so `git add -A` hashes only the files whose stat data
 * changed since Git last recorded them instead of every tracked file: `read-tree -m` keeps an entry's stat data where
 * its content matches the tree it reads, so the tree written is the same. False when the copy cannot stand in for an
 * empty index (no index yet, an unresolved merge, or an entry Git is told not to check), and the caller reads the
 * tree into an empty one. The session can write its .git folder, so the index is copied only as the file itself, never
 * through a link in its place (which could name a file of the editor's own, or another project's index, into the copy
 * the session's Git reads): a link, or anything but a regular file, cannot stand in. The checkpoint child loads no
 * package (gitTurnCheckpointCommand.js), so this one file is opened directly with O_NOFOLLOW rather than through
 * filesBeneath; its folder is the one Git named.
 */
async function seedTemporaryIndex({
  baseCommit,
  gitDirectory,
  indexEnv,
  project,
  runCommand,
  temporaryIndex,
  worktreePath
}) {
  let source;
  try {
    source = await open(path.join(gitDirectory, "index"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ELOOP") return false;
    throw error;
  }
  try {
    const stats = await source.stat();
    if (!stats.isFile()) return false;
    await pipeline(source.createReadStream({ autoClose: false }), createWriteStream(temporaryIndex));
    // Git rechecks an entry changed at or after its index file's time, so the copy keeps the original's time.
    await utimes(temporaryIndex, stats.atime, stats.mtime);
  } finally {
    await source.close();
  }
  const merged = await gitCommand(runCommand, worktreePath, ["read-tree", "-m", baseCommit], { env: indexEnv, project });
  if (merged.ok !== true) return false;
  // An assume-unchanged (lower-case tag) or skip-worktree (S) entry would hide its file's changes from `git add`.
  const entries = await requiredGitOutput(runCommand, worktreePath, ["ls-files", "-v", "-z"], {
    env: indexEnv,
    project
  });
  return !nullSeparatedPaths(entries).some((entry) => /^[a-zS] /u.test(entry));
}

/**
 * A killed run (a job timeout, an out-of-memory kill, a restart) never reaches
 * its cleanup. The next tree write removes what such runs left behind.
 */
async function removeStaleTemporaryTrees(checkpointRoot = "") {
  const now = Date.now();
  const entries = await readdir(checkpointRoot, { withFileTypes: true });
  await Promise.all(entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(".tree-"))
    .map(async (entry) => {
      const directory = path.join(checkpointRoot, entry.name);
      const status = await lstat(directory).catch(() => null);
      if (status?.isDirectory() && now - status.mtimeMs > STALE_TEMPORARY_TREE_MS) {
        await removeTree(directory);
      }
    }));
}

function withSerializedCheckpoint(worktreePath = "", operation = async () => null) {
  const key = path.resolve(worktreePath);
  const previous = checkpointOperations.get(key) || Promise.resolve();
  const result = previous.catch(() => null).then(operation);
  const tail = result.then(() => null, () => null).finally(() => {
    if (checkpointOperations.get(key) === tail) {
      checkpointOperations.delete(key);
    }
  });
  checkpointOperations.set(key, tail);
  return result;
}

async function assertCheckpointDiskBudget({
  gitDirectory = "",
  paths = [],
  project = {},
  runCommand,
  temporaryDiskBudgetBytes,
  temporaryDiskReserveBytes,
  worktreePath = ""
} = {}) {
  const pathspec = paths.length > 0 ? paths : ["."];
  // Literal, as the tree adds them: a selected path is a filename, never a Git pathspec matching other files.
  const literal = { env: { GIT_LITERAL_PATHSPECS: "1" }, project };
  const [trackedText, untrackedText, filesystem] = await Promise.all([
    requiredGitOutput(runCommand, worktreePath, [
      "diff",
      "--name-only",
      "-z",
      "HEAD",
      "--",
      ...pathspec
    ], literal),
    requiredGitOutput(runCommand, worktreePath, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...pathspec
    ], literal),
    statfs(gitDirectory)
  ]);
  const untrackedPaths = nullSeparatedPaths(untrackedText);
  const candidates = [...new Set([
    ...nullSeparatedPaths(trackedText),
    ...untrackedPaths
  ])];
  const sizedCandidates = [];
  for (const candidate of candidates) {
    const candidatePath = path.resolve(worktreePath, candidate);
    const relativePath = path.relative(worktreePath, candidatePath);
    if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      throw checkpointError(
        "Git returned a checkpoint candidate outside the session source.",
        "vibe64_checkpoint_candidate_invalid"
      );
    }
    const entry = await lstat(candidatePath).catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
    if (entry?.isFile()) {
      sizedCandidates.push({
        bytes: Number(entry.size || 0),
        path: relativePath
      });
    }
  }
  const candidateBytes = sizedCandidates.reduce((total, candidate) => total + candidate.bytes, 0);
  const estimatedTemporaryBytes = Math.min(Number.MAX_SAFE_INTEGER, candidateBytes * 2);
  const configuredBudgetBytes = checkpointTemporaryDiskBudgetBytes(temporaryDiskBudgetBytes);
  const reserveBytes = checkpointDiskReserveBytes(temporaryDiskReserveBytes);
  const availableBytes = Math.max(0, Number(filesystem.bavail) * Number(filesystem.bsize));
  const effectiveBudgetBytes = Math.min(
    configuredBudgetBytes,
    Math.max(0, availableBytes - reserveBytes)
  );
  if (estimatedTemporaryBytes <= effectiveBudgetBytes) {
    return { untrackedPaths };
  }
  const largest = sizedCandidates
    .sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path))
    .slice(0, 5)
    .map((candidate) => `${candidate.path} (${candidate.bytes} bytes)`)
    .join(", ");
  throw checkpointError(
    [
      `Vibe64 refused this checkpoint because changed, unignored files may need about ${estimatedTemporaryBytes} temporary bytes; the safe budget is ${effectiveBudgetBytes} bytes.`,
      largest ? `Largest candidates: ${largest}.` : "",
      "Keep needed files in place and add generated or local-only artifacts to .gitignore, or ask an operator to review the checkpoint disk budget."
    ].filter(Boolean).join(" "),
    "vibe64_checkpoint_disk_budget_exceeded"
  );
}

function nullSeparatedPaths(value = "") {
  return String(value || "").split("\0").filter(Boolean);
}

function checkpointTemporaryDiskBudgetBytes(explicitValue) {
  return checkpointDiskSetting(
    explicitValue,
    process.env.VIBE64_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES,
    DEFAULT_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES,
    1
  );
}

function checkpointDiskReserveBytes(explicitValue) {
  return checkpointDiskSetting(
    explicitValue,
    process.env.VIBE64_CHECKPOINT_DISK_RESERVE_BYTES,
    DEFAULT_CHECKPOINT_DISK_RESERVE_BYTES,
    0
  );
}

function checkpointDiskSetting(explicitValue, envValue, fallback, minimum) {
  const value = explicitValue === undefined || explicitValue === null || explicitValue === ""
    ? envValue
    : explicitValue;
  const number = Number(value === undefined || value === "" ? fallback : value);
  return Number.isSafeInteger(number) && number >= minimum ? number : fallback;
}

async function validateExistingCheckpoint({
  commit = "",
  identity = {},
  project = {},
  refs = {},
  runCommand
} = {}) {
  const message = await requiredGitOutput(runCommand, identity.worktreePath, [
    "show",
    "-s",
    "--format=%B",
    commit
  ], { project });
  // Failure, Stop and restart observations can report different outcomes for
  // one outer turn. The first snapshot owns its outcome; retries own no new tree.
  const recordedOutcome = [...CHECKPOINT_OUTCOMES].find((outcome) =>
    message === checkpointMessage({ ...identity, outcome }).trim());
  if (!recordedOutcome) {
    throw checkpointError(
      "Existing Vibe64 turn checkpoint does not match its durable turn identity.",
      "vibe64_checkpoint_identity_mismatch"
    );
  }
  const tree = await requiredGitOutput(runCommand, identity.worktreePath, [
    "rev-parse",
    `${commit}^{tree}`
  ], { project });
  const latestCommit = await optionalGitOutput(runCommand, identity.worktreePath, [
    "rev-parse",
    "--verify",
    refs.latestRef
  ], { project });
  if (!latestCommit) {
    const absentObject = await zeroObjectId(runCommand, identity.worktreePath, { project });
    await requiredGitOutput(runCommand, identity.worktreePath, [
      "update-ref",
      refs.latestRef,
      commit,
      absentObject
    ], { project });
  }
  return {
    baseCommit: await requiredGitOutput(runCommand, identity.worktreePath, [
      "rev-parse",
      `${commit}^`
    ], { project }),
    commit,
    created: false,
    latestRef: refs.latestRef,
    ok: true,
    outerTurnId: identity.outerTurnId,
    outcome: recordedOutcome,
    sessionId: identity.sessionId,
    tree,
    turnRef: refs.turnRef
  };
}

function checkpointIdentity({
  outerTurnId = "",
  outcome = "completed",
  sessionId = "",
  timestamp = "",
  worktreePath = ""
} = {}) {
  const normalizedOutcome = singleLine(outcome, "outcome").toLowerCase();
  if (!CHECKPOINT_OUTCOMES.has(normalizedOutcome)) {
    throw checkpointError(
      `Unsupported Vibe64 turn checkpoint outcome: ${normalizedOutcome || "(empty)"}.`,
      "vibe64_checkpoint_outcome_invalid"
    );
  }
  const normalizedTimestamp = singleLine(timestamp, "timestamp");
  if (!Number.isFinite(Date.parse(normalizedTimestamp))) {
    throw checkpointError(
      "Vibe64 turn checkpoint timestamp must be an ISO date.",
      "vibe64_checkpoint_timestamp_invalid"
    );
  }
  const normalizedWorktreePath = path.resolve(singleLine(worktreePath, "worktreePath"));
  return {
    outerTurnId: singleLine(outerTurnId, "outerTurnId"),
    outcome: normalizedOutcome,
    sessionId: singleLine(sessionId, "sessionId"),
    timestamp: new Date(normalizedTimestamp).toISOString(),
    worktreePath: normalizedWorktreePath
  };
}

function checkpointRefs(identity = {}) {
  const root = checkpointRefRoot(identity.sessionId);
  const turnDigest = checkpointDigest(identity.outerTurnId);
  return {
    latestRef: `${root}/latest`,
    turnRef: `${root}/${turnDigest}`
  };
}

function checkpointRefRoot(sessionId = "") {
  return `refs/vibe64/checkpoints/${checkpointDigest(sessionId)}`;
}

function checkpointDigest(value = "") {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
}

function checkpointMessage(identity = {}) {
  return [
    `vibe64 checkpoint: session ${identity.sessionId} turn ${identity.outerTurnId}`,
    "",
    "Vibe64-Checkpoint: true",
    `Vibe64-Session: ${identity.sessionId}`,
    `Vibe64-Outer-Turn: ${identity.outerTurnId}`,
    `Vibe64-Turn-Outcome: ${identity.outcome}`,
    ""
  ].join("\n");
}

function checkpointDateEnv(timestamp = "") {
  return {
    GIT_AUTHOR_DATE: timestamp,
    GIT_COMMITTER_DATE: timestamp
  };
}

async function zeroObjectId(runCommand, worktreePath, options = {}) {
  const { project = {} } = options;
  const format = await optionalGitOutput(runCommand, worktreePath, [
    "rev-parse",
    "--show-object-format"
  ], { project });
  return "0".repeat(format === "sha256" ? 64 : 40);
}

/**
 * The source paths one checkpoint changed from the one before it, for pages that show what source files hold; null
 * (unknown) when Git cannot say or there are more than CHECKPOINT_CHANGED_PATHS_LIMIT.
 * @returns {Promise<string[] | null>}
 */
async function changedPathsBetween(runCommand, worktreePath, fromCommit, toCommit, project) {
  const result = await gitCommand(runCommand, worktreePath, ["diff-tree", "-r", "-z", "--name-only", fromCommit, toCommit], { project });
  if (result.ok !== true) return null;
  const paths = String(result.stdout || "").split("\0").filter(Boolean);
  return paths.length <= CHECKPOINT_CHANGED_PATHS_LIMIT ? paths : null;
}

async function optionalGitOutput(runCommand, worktreePath, args, options = {}) {
  const result = await gitCommand(runCommand, worktreePath, args, options);
  return result.ok === true ? String(result.stdout || "").trim() : "";
}

async function requiredGitOutput(runCommand, worktreePath, args, options = {}) {
  const result = await gitCommand(runCommand, worktreePath, args, options);
  if (result.ok !== true) throw failedCheckpointCommand(result, ["stderr", "stdout", "output", "error"]);
  return String(result.stdout || "").trim();
}

function gitCommand(runCommand, worktreePath, args, options = {}) {
  const {
    env = {},
    input,
    project = {}
  } = options;
  return runCommand({
    actor: "daemon",
    allowedRoots: [worktreePath],
    args,
    command: "git",
    cwd: worktreePath,
    env,
    envPolicy: "session",
    gitSafeDirectories: [worktreePath],
    input,
    mode: "capture",
    project,
    purpose: "source",
    runtimes: ["git"],
    timeout: GIT_CHECKPOINT_TIMEOUT_MS
  });
}

function singleLine(value = "", label = "value") {
  const normalized = String(value || "").trim();
  const hasControlCharacter = Array.from(normalized).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 31 || codePoint === 127;
  });
  if (!normalized || normalized.length > 512 || hasControlCharacter) {
    throw checkpointError(
      `Vibe64 turn checkpoint ${label} is invalid.`,
      `vibe64_checkpoint_${label.replaceAll(/[^A-Za-z0-9]+/gu, "_").toLowerCase()}_invalid`
    );
  }
  return normalized;
}

function checkpointError(message = "", code = "vibe64_checkpoint_failed") {
  const error = new Error(message || "Vibe64 turn checkpoint failed.");
  error.code = code;
  return error;
}

export {
  checkpointRefRoot,
  checkpointRefs,
  createGitTurnCheckpoint,
  createGitTurnCheckpointAsOneJob,
  writeGitWorktreeTree
};
