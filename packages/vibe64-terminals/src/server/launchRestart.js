// Whether a running Preview must restart: the source baseline recorded at launch and what changed since.

import crypto from "node:crypto";
import path from "node:path";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { isBeneathRefusal, readFileBeneath, statBeneath } from "@local/vibe64-execution/server/filesBeneath";
import {
  launchRestartRulesMatcher,
  normalizeLaunchRestartPath,
  normalizeLaunchRestartRules
} from "@local/vibe64-core/server/launchRestartRules";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { pathInsideOrEqual } from "@local/vibe64-core/server/core";

const LAUNCH_RESTART_REASON_SOURCE_CHANGED = "server_source_changed";
const MAX_RESTART_CHANGED_FILES = 20;
// The last answer for each source, by what decides it: the launch's baseline, HEAD now, and the files dirty now with
// their content. A file not dirty holds HEAD's content, so while these stay the same the answer does too, and a
// repeated status read hashes only the files dirty now, never every tracked one again.
// readable-check: allow no-process-state - per-process: a cache of answers read from the source on disk; a miss reads it again
const restartStateAnswers = new Map();
const MAX_RESTART_STATE_ANSWERS = 64;
// Each file's content hash by its identity (device, inode, size, and change and modification times in nanoseconds),
// so a repeated status read hashes only the dirty files that changed since, never every dirty one again. A file
// modified in the last SETTLED_FILE_MS is hashed every time: a second write within one tick of the clock keeps its
// modification time, while a write to a file modified before then moves it.
// readable-check: allow no-process-state - per-process: a cache of hashes read from the source on disk; a miss reads it again
const fileSignatures = new Map();
const MAX_FILE_SIGNATURES = 4096;
const SETTLED_FILE_MS = 2_000;

function normalizeLaunchRestartBaseline(input = null) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const rules = normalizeLaunchRestartRules(source.rules);
  const dirtySignature = String(source.dirtySignature || "").trim();
  const dirtyEntries = (Array.isArray(source.dirtyEntries) ? source.dirtyEntries : [])
    .map((entry) => String(entry || "").trim())
    .filter(Boolean)
    .sort();
  if (!rules || !dirtySignature) {
    return null;
  }
  return {
    dirtyEntries,
    dirtySignature,
    head: String(source.head || "").trim(),
    rules,
    version: 1
  };
}

function serializeLaunchRestartBaseline(input = null) {
  const baseline = normalizeLaunchRestartBaseline(input);
  return baseline ? JSON.stringify(baseline) : "";
}

function parseNullSeparatedPaths(output = "") {
  return String(output || "")
    .split("\0")
    .map(normalizeLaunchRestartPath)
    .filter(Boolean);
}

// The editor's own Git on the session's source, which the session writes (purpose source): it runs no program the
// source's .git names, an fsmonitor among them, which `git diff` would otherwise start as the editor.
async function gitOutput(root = "", args = [], {
  runCommand = runVibe64Command
} = {}) {
  const result = await runCommand({
    actor: "daemon",
    allowedRoots: [root],
    args: ["-C", root, ...args],
    command: "git",
    cwd: root,
    envPolicy: "preview",
    mode: "capture",
    purpose: "source",
    runtimes: ["git"],
    timeout: 10000
  });
  if (result?.ok === false) {
    const error = new Error(result.error || result.stderr || result.output || "Git command failed.");
    error.code = result.code || "vibe64_preview_git_command_failed";
    error.result = result;
    throw error;
  }
  return String(result.stdout || "");
}

async function gitOutputOrEmpty(root = "", args = [], options = {}) {
  try {
    return await gitOutput(root, args, options);
  } catch {
    return "";
  }
}

async function gitHead(root = "", options = {}) {
  return (await gitOutputOrEmpty(root, ["rev-parse", "--verify", "HEAD"], options)).trim();
}

async function gitIsWorkTree(root = "", options = {}) {
  return (await gitOutputOrEmpty(root, ["rev-parse", "--is-inside-work-tree"], options)).trim() === "true";
}

async function changedPathsFromGit(root = "", args = [], rules = null, options = {}) {
  const output = await gitOutputOrEmpty(root, args, options);
  return parseNullSeparatedPaths(output).filter(launchRestartRulesMatcher(rules));
}

async function dirtyRestartPaths(root = "", rules = null, options = {}) {
  const pathGroups = await Promise.all([
    changedPathsFromGit(root, ["diff", "--name-only", "-z", "--"], rules, options),
    changedPathsFromGit(root, ["diff", "--name-only", "-z", "--cached", "--"], rules, options),
    changedPathsFromGit(root, ["ls-files", "-z", "--others", "--exclude-standard"], rules, options)
  ]);
  return [...new Set(pathGroups.flat())].sort();
}

async function fileContentSignature(root = "", relativePath = "", {
  readFile = readFileBeneath
} = {}) {
  const absolutePath = path.resolve(root, normalizeLaunchRestartPath(relativePath));
  if (!pathInsideOrEqual(root, absolutePath)) {
    return "outside";
  }
  // The source is the session's to change: a link is followed only while it stays in it (filesBeneath).
  const below = path.relative(path.resolve(root), absolutePath).split(path.sep).join("/");
  try {
    const stats = await statBeneath(root, below, { bigint: true });
    if (!stats.isFile()) {
      return stats.isDirectory() ? "directory" : "other";
    }
    const identity = `${stats.dev}:${stats.ino}:${stats.size}:${stats.ctimeNs}:${stats.mtimeNs}`;
    const known = fileSignatures.get(absolutePath);
    if (known?.identity === identity) return known.signature;
    const content = await readFile(root, below);
    const signature = crypto.createHash("sha256").update(content).digest("hex");
    const settledBefore = BigInt(Date.now() - SETTLED_FILE_MS) * 1_000_000n;
    fileSignatures.delete(absolutePath);
    if (stats.mtimeNs < settledBefore) {
      fileSignatures.set(absolutePath, { identity, signature });
      if (fileSignatures.size > MAX_FILE_SIGNATURES) fileSignatures.delete(fileSignatures.keys().next().value);
    }
    return signature;
  } catch (error) {
    if (isBeneathRefusal(error)) return "outside";
    return error?.code === "ENOENT" ? "missing" : "unreadable";
  }
}

function hashRestartEntries(entries = []) {
  return crypto.createHash("sha256")
    .update(entries.slice().sort().join("\n"))
    .digest("hex");
}

async function dirtyRestartSignature(root = "", rules = null, options = {}) {
  const paths = await dirtyRestartPaths(root, rules, options);
  const entries = await Promise.all(paths.map(async (relativePath) => {
    const signature = await fileContentSignature(root, relativePath, options);
    return `${relativePath}\t${signature}`;
  }));
  return {
    entries: entries.slice().sort(),
    files: paths,
    signature: hashRestartEntries(entries)
  };
}

function dirtyEntrySignatureMap(entries = []) {
  const signatures = new Map();
  for (const entry of entries) {
    const [relativePath = "", signature = ""] = String(entry || "").split("\t");
    const normalizedPath = normalizeLaunchRestartPath(relativePath);
    if (normalizedPath && signature) {
      signatures.set(normalizedPath, signature);
    }
  }
  return signatures;
}

/**
 * The server files, of `paths`, whose content differs from what the Preview launched with. A file dirty at launch
 * launched with its signature then; any other launched with the launch's HEAD, so one of `paths` (a commit changed
 * it, or it is dirty now) has changed. A file dirty now has its signature from `currentSignatures`, read once.
 */
async function restartPathsChangedSinceLaunch(root = "", paths = [], {
  currentSignatures = new Map(),
  launchSignatures = new Map()
} = {}, options = {}) {
  const changed = await Promise.all(paths.map(async (relativePath) => {
    const launchSignature = launchSignatures.get(relativePath);
    if (!launchSignature) {
      return relativePath;
    }
    const signature = currentSignatures.get(relativePath) || await fileContentSignature(root, relativePath, options);
    return signature === launchSignature ? "" : relativePath;
  }));
  return changed.filter(Boolean);
}

/**
 * The paths whose committed content may differ from what the Preview launched with: those a commit since the launch's
 * HEAD changed, or, for a launch before the first commit, every tracked one.
 */
async function committedRestartCandidates(root = "", baseline = null, currentHead = "", options = {}) {
  if (!currentHead || baseline.head === currentHead) {
    return [];
  }
  const args = baseline.head
    ? ["diff", "--name-only", "-z", `${baseline.head}..${currentHead}`, "--"]
    : ["ls-files", "-z"];
  return changedPathsFromGit(root, args, baseline.rules, options);
}

async function createLaunchRestartBaseline({
  restartOnChange = null,
  worktreePath = ""
} = {}, options = {}) {
  const rules = normalizeLaunchRestartRules(restartOnChange);
  const root = String(worktreePath || "").trim();
  if (!rules || !root) {
    return null;
  }
  if (!await gitIsWorkTree(root, options)) {
    return null;
  }
  const [head, dirtyState] = await Promise.all([
    gitHead(root, options),
    dirtyRestartSignature(root, rules, options)
  ]);
  return normalizeLaunchRestartBaseline({
    dirtyEntries: dirtyState.entries,
    dirtySignature: dirtyState.signature,
    head,
    rules,
    version: 1
  });
}

async function launchRestartState({
  baseline = null,
  worktreePath = ""
} = {}, options = {}) {
  const root = String(worktreePath || "").trim();
  const normalizedBaseline = normalizeLaunchRestartBaseline(baseline);
  const rules = normalizedBaseline?.rules || null;
  if (!normalizedBaseline || !rules || !root) {
    return {
      stale: false
    };
  }
  const [currentHead, dirtyState] = await Promise.all([
    gitHead(root, options),
    dirtyRestartSignature(root, rules, options)
  ]);
  const answerKey = JSON.stringify([normalizedBaseline, currentHead, dirtyState.signature]);
  const changedFiles = restartStateAnswers.get(root)?.key === answerKey
    ? restartStateAnswers.get(root).changedFiles
    : rememberRestartAnswer(root, answerKey, await restartChangedFiles(root, normalizedBaseline, currentHead, dirtyState, options));
  return {
    changedFiles: changedFiles.slice(0, MAX_RESTART_CHANGED_FILES),
    changedFilesTruncated: changedFiles.length > MAX_RESTART_CHANGED_FILES,
    currentHead,
    reason: rules.reason,
    stale: changedFiles.length > 0
  };
}

function rememberRestartAnswer(root = "", key = "", changedFiles = []) {
  restartStateAnswers.delete(root);
  restartStateAnswers.set(root, { changedFiles, key });
  if (restartStateAnswers.size > MAX_RESTART_STATE_ANSWERS) {
    restartStateAnswers.delete(restartStateAnswers.keys().next().value);
  }
  return changedFiles;
}

async function restartChangedFiles(root = "", normalizedBaseline = null, currentHead = "", dirtyState = {}, options = {}) {
  const launchSignatures = dirtyEntrySignatureMap(normalizedBaseline.dirtyEntries);
  const currentSignatures = dirtyEntrySignatureMap(dirtyState.entries);
  // A file dirty at launch or now, once the dirty files differ: one reverted, deleted or edited since the launch
  // changed, and one still dirty as it was at launch did not.
  const dirtyCandidates = dirtyState.signature === normalizedBaseline.dirtySignature
    ? []
    : [...launchSignatures.keys(), ...currentSignatures.keys()];
  const candidates = [...new Set([
    ...await committedRestartCandidates(root, normalizedBaseline, currentHead, options),
    ...dirtyCandidates
  ])];
  return (await restartPathsChangedSinceLaunch(root, candidates, {
    currentSignatures,
    launchSignatures
  }, options)).sort();
}

function staleLaunchRecovery({
  canRestart = false,
  reason = "server_restart_state_lost",
  terminalSessionId = ""
} = {}) {
  return {
    canRestart: Boolean(canRestart),
    canStopStale: false,
    reason,
    terminalSessionId: String(terminalSessionId || "")
  };
}

async function launchRestartRecoveryForTerminal({
  context = {},
  terminal = null
} = {}) {
  const launchRestartBaseline = normalizeLaunchRestartBaseline(terminal?.metadata?.launchRestartBaseline);
  if (!launchRestartBaseline) {
    return null;
  }
  const metadata = terminal.metadata || {};
  const worktreePath = String(metadata.runRoot || metadata.sessionSourceRoot || context.sessionSourceRoot || "").trim();
  if (!worktreePath) {
    return null;
  }
  try {
    const restartState = await launchRestartState({
      baseline: launchRestartBaseline,
      worktreePath
    });
    if (!restartState.stale) {
      return null;
    }
    return {
      canRestart: true,
      changedFiles: restartState.changedFiles,
      changedFilesTruncated: restartState.changedFilesTruncated,
      label: launchRestartBaseline.rules?.label || "server-side files",
      reason: restartState.reason || LAUNCH_RESTART_REASON_SOURCE_CHANGED
    };
  } catch (error) {
    vibe64SessionDebugLog("server.outputTargetTerminal.restartState.error", {
      error: vibe64SessionDebugError(error),
      sessionId: context.session?.sessionId || "",
      sessionSourceRoot: context.sessionSourceRoot || "",
      terminalSessionId: terminal.id || ""
    }, {
      level: "warn"
    });
    return null;
  }
}

const __testables = Object.freeze({ launchRestartState });

export {
  createLaunchRestartBaseline,
  LAUNCH_RESTART_REASON_SOURCE_CHANGED,
  launchRestartRecoveryForTerminal,
  serializeLaunchRestartBaseline,
  staleLaunchRecovery,
  __testables
};
