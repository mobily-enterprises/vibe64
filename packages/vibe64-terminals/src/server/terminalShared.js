import { stat } from "node:fs/promises";
import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { sessionClosingReason } from "@local/vibe64-runtime/server/sessionLifecycle";

import {
  vibe64Result as sharedVibe64Result
} from "@local/vibe64-core/server/serverResponses";
import {
  sessionSourcePath
} from "@local/vibe64-core/server/sessionSourcePath";
import {
  currentProjectScopeKey
} from "@local/vibe64-core/server/projectRequestContext";
import {
  ensureSessionSourceGitAlternatesDissociated
} from "@local/vibe64-runtime/server/sessionSourceGit";
import { agentWriteBusyError, runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import {
  shellQuote
} from "@local/vibe64-execution/server";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */

const CODEX_SESSION_WORKTREE_UNAVAILABLE_CODE = "vibe64_session_worktree_unavailable";

const CODEX_TERMINAL_NAMESPACE = "vibe64-codex";
const GLOBAL_CODEX_TERMINAL_NAMESPACE = "vibe64-global-codex";
const OPENCODE_TERMINAL_NAMESPACE = "vibe64-opencode";
const OUTPUT_TARGET_TERMINAL_NAMESPACE = "vibe64-output-target";

function nonRetryableTerminalFailure(result = {}) {
  return {
    ...result,
    retryable: false
  };
}

function codexSessionWorktreeWasRemoved(session = {}) {
  return String(session.metadata?.source_removed || "").trim() === "yes";
}

function codexSessionWorktreeUnavailableFailure({
  session = {},
  workdir = ""
} = {}) {
  const removed = codexSessionWorktreeWasRemoved(session);
  const closingReason = sessionClosingReason(session);
  return nonRetryableTerminalFailure({
    code: CODEX_SESSION_WORKTREE_UNAVAILABLE_CODE,
    ok: false,
    error: removed
      ? "Session clone was removed. Recover this session before continuing with Codex."
      : closingReason
        ? `Session is ${closingReason}. Codex cannot start while the worktree is being archived.`
        : "This session's source folder is missing. Prepare the workspace or recover this session, then try again.",
    workdir: String(workdir || "").trim()
  });
}

function codexSessionWorkdirAllowed({
  session = {},
  workdir = ""
} = {}) {
  if (!workdir) {
    return false;
  }
  const sessionWorktree = sessionSourcePath(session);
  return Boolean(sessionWorktree) && path.resolve(sessionWorktree) === path.resolve(workdir);
}

/**
 * An OpenCode refusal. `options` carries `messageCode` and `messageParams` for a refusal that keeps a code callers
 * branch on.
 */
function openCodeError(code, message, details = {}, statusCode = 409, options = {}) {
  return new AppError(statusCode, message, { ...options, code, details: { ...details } });
}

const VIBE64_OPENCODE_ERROR_CODES = Object.freeze({
  assistant_opencode_stop_unverified: "vibe64_opencode_stop_unverified",
  assistant_opencode_interrupt_unconfirmed: "vibe64_opencode_interrupt_unconfirmed",
  assistant_opencode_interrupt_timeout: "vibe64_opencode_interrupt_timeout",
  assistant_opencode_conversation_busy: "vibe64_opencode_conversation_busy"
});

function throwVibe64OpenCodeError(error) {
  if (Object.hasOwn(VIBE64_OPENCODE_ERROR_CODES, error.code)) error.code = VIBE64_OPENCODE_ERROR_CODES[error.code];
  throw error;
}

function openCodeSessionId(value = "") {
  const sessionId = String(value ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(sessionId)) {
    throw new TypeError("OpenCode operations require a valid Vibe64 session id.");
  }
  return sessionId;
}

/**
 * A Claude conversation refusal with its own code. JSKIT's Claude conversation owner and turn helpers receive it as
 * `createError` and call it the same way.
 * @param {string} message
 * @param {{ code: string }} details
 */
function claudeConversationError(message, { code }) {
  return new AppError(409, message, { code });
}

function vibe64Result(operation) {
  return sharedVibe64Result(operation, {
    fallbackCode: "vibe64_terminal_request_failed",
    fallbackMessage: "Vibe64 terminal request failed."
  });
}

/**
 * The project whose runtime holds the work, read without listing projects.
 * Changes and executions name it because they can happen outside any request.
 * @param {ProjectService} project
 */
function currentProjectSlug(project) {
  return String(project.currentProjectSlug() || "").trim();
}

function terminalNamespace(base = "", ...parts) {
  return [
    String(base || "").trim(),
    currentProjectScopeKey(),
    ...parts.map((part) => String(part || "").trim())
  ].join(":");
}

function codexTerminalNamespace(sessionId) {
  return terminalNamespace(CODEX_TERMINAL_NAMESPACE, sessionId);
}

function globalCodexTerminalNamespace() {
  return terminalNamespace(GLOBAL_CODEX_TERMINAL_NAMESPACE);
}

function outputTargetTerminalNamespace(sessionId) {
  return terminalNamespace(OUTPUT_TARGET_TERMINAL_NAMESPACE, sessionId);
}

function claudeTerminalNamespace(sessionId) {
  return terminalNamespace("vibe64-claude", sessionId);
}

function opencodeTerminalNamespace(sessionId) {
  return terminalNamespace(OPENCODE_TERMINAL_NAMESPACE, sessionId);
}

function commandInvocation({
  args = [],
  command = ""
} = {}) {
  const normalizedCommand = String(command || "").trim();
  if (!normalizedCommand) {
    return "";
  }
  const normalizedArgs = Array.isArray(args) ? args : [];
  return [
    normalizedCommand,
    ...normalizedArgs.map((arg) => String(arg))
  ].map(shellQuote).join(" ");
}

async function directoryExists(filePath = "") {
  try {
    return (await stat(filePath)).isDirectory();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

/**
 * Runs a session source repair under the session's agent-write lock, so no assistant turn writes the source while
 * its Git storage changes. A held lock refuses with the retryable busy conflict.
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {string} operation the lock holder's name in busy diagnostics
 */
function sessionSourceRepairExclusive(runtime, sessionId, operation) {
  return async function runSessionSourceRepair(repair) {
    const result = await runVibe64AgentWriteExclusive(runtime, sessionId, repair, { operation });
    if (!result.acquired) {
      throw agentWriteBusyError(result.value);
    }
    return result.value;
  };
}

/**
 * Makes the session's source Git storage self-contained before a terminal runs in it; another workdir is skipped.
 * @param {object} input
 * @param {ReturnType<typeof sessionSourceRepairExclusive>} input.runExclusive the session's source repair lock
 * @param {object} input.session
 * @param {string} input.workdir
 */
async function ensureTerminalSessionSourceGitSelfContained({
  runExclusive,
  session,
  workdir
}) {
  const worktreePath = sessionSourcePath(session);
  if (!worktreePath || !workdir || path.resolve(worktreePath) !== path.resolve(workdir)) {
    return {
      ok: true,
      repaired: false,
      skipped: true
    };
  }
  return ensureSessionSourceGitAlternatesDissociated(worktreePath, { runExclusive });
}

export {
  CODEX_SESSION_WORKTREE_UNAVAILABLE_CODE,
  claudeConversationError,
  codexSessionWorktreeWasRemoved,
  codexSessionWorktreeUnavailableFailure,
  codexSessionWorkdirAllowed,
  openCodeError,
  throwVibe64OpenCodeError,
  openCodeSessionId,
  nonRetryableTerminalFailure,
  vibe64Result,
  claudeTerminalNamespace,
  codexTerminalNamespace,
  commandInvocation,
  currentProjectSlug,
  directoryExists,
  globalCodexTerminalNamespace,
  opencodeTerminalNamespace,
  outputTargetTerminalNamespace,
  ensureTerminalSessionSourceGitSelfContained,
  sessionSourceRepairExclusive,
  terminalNamespace
};
