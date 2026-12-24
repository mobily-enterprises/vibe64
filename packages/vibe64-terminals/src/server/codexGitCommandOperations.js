// What an agent's Git command does, the GitHub token and commit author it needs, and how its result is logged.

import { GITHUB_ACCOUNT_MODE_USER, USER_CREDENTIAL_SCOPE } from "@local/vibe64-execution/server/credentialHomes";
import { normalizeText } from "@local/vibe64-execution/server/normalize";
import { logOperationalEvent, sanitizeLogText } from "@local/vibe64-core/server/logging";
import { commandFailure } from "./commandFailure.js";
import { parseGitInvocation } from "./gitInvocation.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {typeof import("@local/vibe64-execution/server").runVibe64Command} RunVibe64Command */

const CODEX_GIT_COMMAND_TIMEOUT_MS = 30_000;
// How much longer than the command's budget a git client waits for its answer once connected, before it reports the
// answer lost: the editor's own cleanup and reply fit in it, and a stuck editor never holds the agent's shell for good.
const CODEX_GIT_COMMAND_CLIENT_MARGIN_MS = 5_000;
// Git's commands that work on their repository alone, which a connected copy runs (gitCommandIsLocal). One that can
// reach another repository (fetch, pull, push, ls-remote, remote, submodule, clone, credential, maintenance's prefetch,
// request-pull, send-email) is not here, nor is an alias, whose command Git reads from config; an archive is, but not
// with --remote (REMOTE_OPTIONS).
const CODEX_LOCAL_GIT_OPERATIONS = new Set([
  "add",
  "am",
  "annotate",
  "apply",
  "archive",
  "bisect",
  "blame",
  "branch",
  "bundle",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-mailmap",
  "check-ref-format",
  "checkout",
  "cherry",
  "cherry-pick",
  "clean",
  "column",
  "commit",
  "commit-graph",
  "commit-tree",
  "config",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "fast-export",
  "fast-import",
  "fmt-merge-msg",
  "for-each-ref",
  "format-patch",
  "fsck",
  "gc",
  "get-tar-commit-id",
  "grep",
  "hash-object",
  "help",
  "index-pack",
  "init",
  "interpret-trailers",
  "log",
  "ls-files",
  "ls-tree",
  "mailinfo",
  "mailsplit",
  "merge",
  "merge-base",
  "merge-file",
  "merge-index",
  "merge-tree",
  "mktag",
  "mktree",
  "multi-pack-index",
  "mv",
  "name-rev",
  "notes",
  "pack-objects",
  "pack-refs",
  "patch-id",
  "prune",
  "prune-packed",
  "range-diff",
  "read-tree",
  "rebase",
  "reflog",
  "repack",
  "replace",
  "rerere",
  "reset",
  "restore",
  "rev-list",
  "rev-parse",
  "revert",
  "rm",
  "shortlog",
  "show",
  "show-branch",
  "show-index",
  "show-ref",
  "sparse-checkout",
  "stage",
  "stash",
  "status",
  "stripspace",
  "switch",
  "symbolic-ref",
  "tag",
  "unpack-objects",
  "update-index",
  "update-ref",
  "update-server-info",
  "var",
  "verify-commit",
  "verify-pack",
  "verify-tag",
  "version",
  "whatchanged",
  "worktree",
  "write-tree"
]);
// Subcommands that only read their repository: one that reads the session's
// source or a connected copy along with its temporary folder runs as the
// temporary folder's plain Git (codexGitCommandPlaces.js); any other changes it.
const GIT_READ_ONLY_OPERATIONS = new Set([
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "cherry",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "name-rev",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-branch",
  "show-ref",
  "status",
  "whatchanged"
]);


function commandOutput(result = {}) {
  const captured = result.stderr || result.stdout;
  return normalizeText(captured
    ? Buffer.from(captured, result.outputEncoding === "base64" ? "base64" : "utf8").toString("utf8")
    : result.error || result.output);
}

/** What the wrapper receives for a command that ran. */
function commandResultPayload(result = {}, { commandSubmitted = false } = {}) {
  let error = "";
  if (result.timedOut && commandSubmitted) {
    error = "Managed Git command timed out.";
  } else if (!result.ok) {
    error = commandOutput(result);
  }
  return {
    code: result.ok ? "" : result.code || "vibe64_codex_git_command_failed",
    error,
    executionId: result.execution?.id,
    exitCode: Number(result.exitCode ?? (result.ok ? 0 : 1)),
    ok: result.ok === true,
    outputEncoding: result.outputEncoding || "utf8",
    signal: result.signal || "",
    stderr: result.stderr || "",
    stdout: result.stdout || "",
    timedOut: result.timedOut === true
  };
}

function commandOutputTail(value = "", limit = 1000) {
  return sanitizeLogText(normalizeText(value)).slice(-limit);
}

// Git and gh report a rejected GitHub credential with these messages. The
// session repository operation relays its Git output in its JSON stdout.
const GITHUB_AUTHENTICATION_REJECTED = /Authentication failed|Invalid username or (?:password|token)|returned error: 401|HTTP 401|Bad credentials/iu;

function githubAuthenticationRejected(result = {}) {
  if (result.ok === true) return false;
  const decode = (value) => value
    ? Buffer.from(value, result.outputEncoding === "base64" ? "base64" : "utf8").toString("utf8")
    : "";
  return GITHUB_AUTHENTICATION_REJECTED.test(
    [decode(result.stderr), decode(result.stdout), result.error, result.output].filter(Boolean).join("\n")
  );
}

// Each GitHub session-work operation needs the actor's token, and each read is
// a managed job run as that person. One actor's token is reused for a short
// time and dropped when GitHub rejects it. It lives in this process's memory
// only, never on disk or in logs.
const ACTOR_CREDENTIAL_TTL_MS = 5 * 60_000;

/**
 * @param {object} dependencies
 * @param {() => number} [dependencies.now]
 * @param {number} [dependencies.ttlMs]
 */
function createActorCredentialCache({ now = Date.now, ttlMs = ACTOR_CREDENTIAL_TTL_MS } = {}) {
  const entries = new Map();

  /**
   * load() returns { cacheable, value }; only a settled answer is kept.
   */
  async function read(actorKey, load) {
    const at = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key);
    }
    const cached = entries.get(actorKey);
    if (cached) return cached.value;
    const { cacheable, value } = await load();
    if (cacheable) entries.set(actorKey, { expiresAt: now() + ttlMs, value });
    return value;
  }

  function drop(actorKey) {
    entries.delete(actorKey);
  }

  return Object.freeze({
    read,
    drop
  });
}

function actorCredentialKey(session = {}, actor = {}, toolHome = {}) {
  return JSON.stringify([gatewayGitIdentityUserKey(session, actor, toolHome), normalizeText(toolHome.toolHomeSource)]);
}

function commandArgv(command = "", args = []) {
  return [
    normalizeText(command),
    ...(Array.isArray(args) ? args.map((arg) => String(arg)) : [])
  ].filter(Boolean);
}

function commandSummary(command = "", args = []) {
  return commandArgv(command, args)
    .map((part) => sanitizeLogText(part))
    .join(" ");
}

function gitCommandPurpose(command = "", args = [], fallback = "") {
  const explicit = normalizeText(fallback);
  if (explicit) {
    return explicit;
  }
  const normalizedCommand = normalizeText(command);
  const primaryArg = normalizeText(Array.isArray(args) ? args[0] : "");
  if (normalizedCommand && primaryArg) {
    return `codex-git-command.${normalizedCommand}.${primaryArg}`;
  }
  return normalizedCommand ? `codex-git-command.${normalizedCommand}` : "codex-git-command";
}

function gatewayGitIdentityUserKey(session = {}, actor = {}, toolHome = {}) {
  return actor.githubRequired === false
    ? normalizeText(session.metadata?.session_git_command_actor_user_key)
    : normalizeText(toolHome.ownerUserKey || actor.actorUserKey);
}

// A listed command's options that make it reach another repository: archive --remote asks a remote's
// git-upload-archive, and nothing after a lone `--`, which starts its paths, is an option. Git reads archive's --remote
// before its other options with abbreviations turned off, so only the exact `--remote` reaches another repository and an
// abbreviation (`--rem=origin`) dies locally ("Unexpected option --remote"); those are refused too, so the person gets
// the connected copy's reason rather than Git's fatal, and a Git that ever took the abbreviation stays covered.
const REMOTE_OPTIONS = Object.freeze({ archive: /^--r(?:e(?:m(?:o(?:te?)?)?)?)?(?:=|$)/u });

function gitOperation(args = []) {
  return parseGitInvocation(args).operation;
}

/**
 * Whether a Git command only works on its repository, as a connected copy allows: git with no command
 * (`git --version`) reaches none.
 */
function gitCommandIsLocal(args = []) {
  const { operation, operationIndex } = parseGitInvocation(args);
  if (!operation) return true;
  if (!CODEX_LOCAL_GIT_OPERATIONS.has(operation)) return false;
  const remote = REMOTE_OPTIONS[operation];
  if (!remote) return true;
  const options = args.slice(operationIndex + 1).map(String);
  const end = options.indexOf("--");
  return !(end === -1 ? options : options.slice(0, end)).some((option) => remote.test(option));
}

async function readGithubToken({
  actor = {},
  gatewayCommandRunner,
  session = {},
  toolHome = {}
} = {}) {
  const userKey = gatewayGitIdentityUserKey(session, actor, toolHome);
  const credentialRoot = normalizeText(toolHome.toolHomeSource);
  const result = await gatewayCommandRunner({
    actor: "owner-user",
    allowedRoots: [credentialRoot],
    args: ["auth", "token"],
    command: "gh",
    cwd: credentialRoot,
    envPolicy: "auth",
    execution: { label: "Reading your GitHub sign-in", operationId: "github-token-read" },
    gitTransport: "none",
    mode: "capture",
    project: {
      ownerUserKey: toolHome.ownerUserKey
    },
    purpose: "github-api",
    runtimes: ["gh"],
    session: {
      metadata: session.metadata || {},
      sessionId: actor.sessionId
    },
    timeout: CODEX_GIT_COMMAND_TIMEOUT_MS,
    userKey
  });
  if (result?.timedOut === true) {
    return commandFailure(
      "GitHub credential lookup timed out.",
      result.code || "vibe64_codex_git_command_timed_out",
      { exitCode: 1, signal: result.signal || "", timedOut: true, executionId: result.execution?.id }
    );
  }
  const token = result?.ok === true ? normalizeText(result.stdout) : "";
  if (!token) {
    const error = normalizeText(result?.stderr || result?.error);
    return commandFailure(
      error || "GitHub authentication is not ready for this Vibe64 account.",
      "vibe64_codex_git_command_github_auth_unavailable",
      { statusCode: 403, errorCode: result?.code, executionId: result?.execution?.id }
    );
  }
  return {
    ok: true,
    token
  };
}

/**
 * Session-work writes run as the workspace service. Where each person has their
 * own OS account (the user credential scope), the commit author's Git name and
 * email are read as that person, in their tool home, every time a write that
 * creates commits starts, so a name saved in Account applies to the next Save.
 * Elsewhere Vibe64 runs as the person and the command env reads their Git
 * config itself. Git exits 1 when no name or email is set: the commit then
 * carries a stand-in named after the person. A read that fails (a timeout on a
 * busy host, any other error) uses that person's last answered read since the
 * server started, so load neither fails the Save nor records a stand-in for
 * someone whose name Git has; with no answered read yet, the write is refused.
 * A person whose own account this machine cannot find (removed since they spoke) has no Git config to read: the
 * commit carries the stand-in named after them (`personUserKey`), never after the workspace service.
 * @param {object} request
 * @param {object} [request.actor]
 * @param {Map<string, object>} request.answeredAuthors
 * @param {RunVibe64Command} request.gatewayCommandRunner
 * @param {RuntimeLogger} request.logger
 * @param {string} [request.personUserKey] the person who asks, named by the stand-in when their account is gone
 * @param {object} [request.session]
 * @param {object} [request.toolHome]
 */
async function commitAuthorOptions({
  actor = {},
  answeredAuthors,
  gatewayCommandRunner,
  logger,
  personUserKey = "",
  session = {},
  toolHome = {}
}) {
  const credentialRoot = normalizeText(toolHome.toolHomeSource);
  if (toolHome.ok === false && toolHome.accountMode === GITHUB_ACCOUNT_MODE_USER && normalizeText(personUserKey)) {
    return { ok: true, options: Object.freeze({ userKey: normalizeText(personUserKey) }) };
  }
  if (toolHome.ok === false || toolHome.credentialScope !== USER_CREDENTIAL_SCOPE || !credentialRoot) {
    return { ok: true, options: {} };
  }
  const userKey = normalizeText(toolHome.ownerUserKey);
  const authorKey = JSON.stringify([userKey, credentialRoot]);
  const result = await gatewayCommandRunner({
    actor: "owner-user",
    allowedRoots: [credentialRoot],
    args: ["config", "--get-regexp", "^user\\.(name|email)$"],
    command: "git",
    cwd: credentialRoot,
    envPolicy: "auth",
    execution: { label: "Reading your Git identity", operationId: "git-identity-read" },
    gitTransport: "none",
    mode: "capture",
    project: {
      ownerUserKey: toolHome.ownerUserKey
    },
    purpose: "account",
    runtimes: ["git"],
    session: {
      metadata: session.metadata || {},
      sessionId: actor.sessionId
    },
    timeout: CODEX_GIT_COMMAND_TIMEOUT_MS,
    userKey
  });
  // Git's own exit 1 is "not set". A gateway that could not run the read (no helper to run it as the person, a refused
  // folder) answers exit 1 too, with its code: that is a failed read, never "not set".
  const unset = result?.ok !== true && Number(result?.exitCode) === 1 && result?.timedOut !== true &&
    !normalizeText(result?.code);
  if (result?.ok !== true && !unset) {
    const answered = answeredAuthors.get(authorKey);
    logOperationalEvent(logger, "warn", {
      code: normalizeText(result?.code) || "vibe64_session_git_author_read_failed",
      component: "vibe64.session_git_author",
      event: "vibe64.session_git_author.read_failed",
      executionId: normalizeText(result?.execution?.id),
      timedOut: result?.timedOut === true,
      usedLastAnswer: Boolean(answered),
      userKey
    }, "The commit author's Git identity could not be read.");
    return answered
      ? { ok: true, options: answered }
      : commandFailure(
        "Vibe64 could not read your Git name and email just now, so nothing was changed. Try again.",
        "vibe64_session_git_author_unavailable",
        { executionId: normalizeText(result?.execution?.id) || null }
      );
  }
  const values = {};
  for (const line of String(unset ? "" : result.stdout || "").split("\n")) {
    const match = /^user\.(name|email) (.+)$/iu.exec(line.trim());
    if (match) values[match[1].toLowerCase()] = normalizeText(match[2]);
  }
  const options = Object.freeze({
    ...(values.name && values.email ? { personGitIdentity: Object.freeze({ email: values.email, name: values.name }) } : {}),
    userKey
  });
  answeredAuthors.set(authorKey, options);
  return { ok: true, options };
}

/**
 * @param {RuntimeLogger} logger
 * @param {object} result
 * @param {object} fields
 */
function logGitCommandResult(logger, result = {}, fields = {}) {
  const ok = result.ok !== false && Number(result.exitCode || 0) === 0;
  const args = Array.isArray(fields.args) ? fields.args : [];
  const stdoutTail = ok ? "" : commandOutputTail(commandOutput({ stdout: result.stdout, outputEncoding: result.outputEncoding }));
  const stderrTail = ok ? "" : commandOutputTail(commandOutput({ stderr: result.stderr, outputEncoding: result.outputEncoding }));
  const outputTail = ok ? "" : commandOutputTail(commandOutput(result));
  logOperationalEvent(logger, ok ? "info" : "warn", {
    code: result.code || "",
    command: normalizeText(fields.command),
    commandKind: normalizeText(fields.command),
    commandSummary: commandSummary(fields.command, args),
    component: "vibe64.codex_git_command",
    cwd: normalizeText(fields.cwd),
    durationMs: Number(fields.durationMs || 0),
    ...(fields.phaseElapsedMs ? { phaseElapsedMs: fields.phaseElapsedMs } : {}),
    errorCode: normalizeText(result.errorCode || result.code),
    executionId: normalizeText(result.executionId),
    event: "vibe64.codex_git_command.finished",
    exitCode: Number(result.exitCode ?? (ok ? 0 : 1)),
    outputTail,
    purpose: gitCommandPurpose(fields.command, args, fields.purpose),
    ok,
    // A local command: the editor placed it, and real Git runs it in the session, whose exit code the editor never sees.
    ...(fields.runsInSession ? { runsInSession: true } : {}),
    sessionId: normalizeText(fields.sessionId),
    signal: normalizeText(result.signal),
    source: normalizeText(fields.actorSource),
    sourceRoot: normalizeText(fields.workdir || fields.cwd),
    stage: normalizeText(fields.stage),
    stderrTail,
    stdoutTail,
    timedOut: result.timedOut === true,
    userKey: normalizeText(fields.actorUserKey)
  }, "Vibe64 Codex git command finished.");
}

export {
  actorCredentialKey,
  CODEX_GIT_COMMAND_CLIENT_MARGIN_MS,
  CODEX_GIT_COMMAND_TIMEOUT_MS,
  commandOutput,
  commandResultPayload,
  commitAuthorOptions,
  createActorCredentialCache,
  gatewayGitIdentityUserKey,
  githubAuthenticationRejected,
  gitCommandIsLocal,
  gitOperation,
  GIT_READ_ONLY_OPERATIONS,
  logGitCommandResult,
  readGithubToken
};
