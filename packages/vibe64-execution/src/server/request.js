import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  envRecord,
  normalizeAbsolutePath,
  normalizeText,
  recordValue,
  uniqueStrings
} from "./normalize.js";
import { isAiPurpose } from "../shared/aiPurpose.js";
import { VIEWED_EXECUTION_KINDS } from "../host/executionViewKinds.js";
import { editorHiddenRoots } from "./editorHiddenRoots.js";
import { rejectCallerEnvPolicy } from "./env/callerEnv.js";
import {
  RUNTIME_PACKS,
  VIBE64_INTERACTIVE_RUNTIME_PACKS
} from "./runtime/runtimePacks.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const VIBE64_COMMAND_ACTORS = Object.freeze([
  "daemon",
  "owner-user",
  "named-user",
  "app"
]);
// A host may run an application under its own registered OS account instead of
// the editor's account; only that host's privileged helper can switch to it.
const STAGING_ACCOUNT_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/u;
const VIEW_FIELDS = Object.freeze(["hide", "read", "write"]);
const VIBE64_COMMAND_PURPOSES = Object.freeze([
  "account",
  "assistant",
  "terminal",
  "codex",
  "github",
  "github-api",
  "source-editor",
  "preview",
  "output",
  "staging",
  "health",
  "workspace-cache",
  "source"
]);
const VIBE64_COMMAND_MODES = Object.freeze([
  "capture",
  "pty",
  "detached"
]);
const VIBE64_COMMAND_OUTPUT_ENCODINGS = Object.freeze([
  "utf8",
  "base64"
]);
const VIBE64_COMMAND_ENV_POLICIES = Object.freeze([
  "session",
  "project",
  "preview",
  "auth",
  "staging"
]);
// "anonymous" reaches a remote with no credential: no Vibe64 one and none of
// Git's own credential helpers.
const VIBE64_COMMAND_GIT_TRANSPORTS = Object.freeze([
  "none",
  "anonymous",
  "github-https",
  "github-token"
]);
// Who a command's Git commits name: the session's person, as every command
// gets by default, or "none" for plain local Git in a session's temporary
// folder, where the command's own GIT_AUTHOR_* and GIT_COMMITTER_* (or Git's
// own configuration) decide.
const VIBE64_COMMAND_GIT_IDENTITIES = Object.freeze([
  "session",
  "none"
]);
const VIBE64_EXECUTION_KINDS = Object.freeze([
  "assistant",
  "browser",
  "control",
  "job",
  "preview",
  "service",
  "terminal"
]);
const VIBE64_EXECUTION_LIFECYCLES = Object.freeze([
  "finite",
  "interactive",
  "service"
]);
const DEFAULT_COMMAND_MAX_BUFFER_BYTES = 1000 * 1000 * 100;
// The most workers one execution or workflow declares (a browser-test run's app servers and browsers), as hosts admit.
const MAX_EXECUTION_WORKERS = 64;
const DEFAULT_INTERACTIVE_RUNTIME_PURPOSES = new Set([
  "assistant",
  "codex",
  "staging",
  "output",
  "preview",
  "source",
  "terminal"
]);

function commandRequestError(message = "", code = "vibe64_command_request_invalid") {
  const error = new Error(message || "Invalid Vibe64 command request.");
  error.code = code;
  return error;
}

function normalizeEnum(value = "", allowed = [], fallback = "", label = "value") {
  const normalized = normalizeText(value) || fallback;
  if (!allowed.includes(normalized)) {
    throw commandRequestError(`Unsupported Vibe64 command ${label}: ${normalized || "(empty)"}.`, `vibe64_command_${label}_unsupported`);
  }
  return normalized;
}

function normalizeCommandArgs(args = [], options = {}) {
  const {
    mode = "capture"
  } = options;
  // readable-check: allow method-probe - input validation: arguments are a list or a function of the command input
  if (typeof args === "function") {
    if (mode !== "pty") {
      throw commandRequestError(
        "Function-valued command args are only supported for PTY commands.",
        "vibe64_command_args_function_requires_pty"
      );
    }
    return args;
  }
  return (Array.isArray(args) ? args : [args]).map((arg) => String(arg ?? ""));
}

function normalizeCommandEnv(envInput = {}, options = {}) {
  const {
    mode = "capture"
  } = options;
  // readable-check: allow method-probe - input validation: a command's env is a record or a function of the command input
  if (typeof envInput === "function") {
    if (mode !== "pty") {
      throw commandRequestError(
        "Function-valued command env is only supported for PTY commands.",
        "vibe64_command_env_function_requires_pty"
      );
    }
    return {
      env: {},
      envFactory: envInput
    };
  }
  const env = envRecord(envInput);
  rejectCallerEnvPolicy(env);
  return {
    env,
    envFactory: null
  };
}

function normalizeAbsolutePaths(values = []) {
  return (Array.isArray(values) ? values : [values])
    .map(normalizeAbsolutePath)
    .filter(Boolean);
}

function normalizeTerminalOptions(value = {}) {
  const terminal = recordValue(value);
  return {
    commandPreview: terminal.commandPreview,
    detachedIdleTimeoutMs: terminal.detachedIdleTimeoutMs,
    helperPayloadRoot: normalizeAbsolutePath(terminal.helperPayloadRoot),
    maxRunning: terminal.maxRunning,
    metadata: terminal.metadata,
    namespace: normalizeText(terminal.namespace),
    namespaceLimitPrefix: normalizeText(terminal.namespaceLimitPrefix),
    onClose: terminal.onClose,
    onOutput: terminal.onOutput,
    onStop: terminal.onStop,
    reuseRunning: terminal.reuseRunning,
    runningLimitFilter: terminal.runningLimitFilter
  };
}

function normalizeCredentialHome(value = {}) {
  const credentialHome = recordValue(value);
  const home = normalizeAbsolutePath(credentialHome.home || credentialHome.toolHomeSource);
  if (!home) {
    return {};
  }
  return {
    cacheRoot: normalizeAbsolutePath(credentialHome.cacheRoot),
    configRoot: normalizeAbsolutePath(credentialHome.configRoot),
    dataRoot: normalizeAbsolutePath(credentialHome.dataRoot),
    gid: Number.isSafeInteger(Number(credentialHome.gid ?? credentialHome.hostGid))
      ? Number(credentialHome.gid ?? credentialHome.hostGid)
      : null,
    home,
    scope: normalizeText(credentialHome.scope),
    stateRoot: normalizeAbsolutePath(credentialHome.stateRoot),
    uid: Number.isSafeInteger(Number(credentialHome.uid ?? credentialHome.hostUid))
      ? Number(credentialHome.uid ?? credentialHome.hostUid)
      : null,
    username: normalizeText(credentialHome.username || credentialHome.ownerUserKey || credentialHome.userKey)
  };
}

function defaultExecutionLifecycle(mode = "capture") {
  if (mode === "detached") {
    return "service";
  }
  if (mode === "pty") {
    return "interactive";
  }
  return "finite";
}

function defaultExecutionKind({
  mode = "capture",
  purpose = "terminal"
} = {}) {
  if (purpose === "preview") {
    return "preview";
  }
  if (mode === "pty") {
    return "terminal";
  }
  return "job";
}

function normalizeExecutionIdentifier(value = "") {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,254}[A-Za-z0-9])?$/u.test(normalized)) {
    throw commandRequestError(
      `Invalid Vibe64 execution identifier: ${normalized}.`,
      "vibe64_execution_identifier_invalid"
    );
  }
  return normalized;
}

function normalizeExecutionDescriptor(value = {}, options = {}) {
  const {
    mode = "capture",
    project = {},
    purpose = "terminal",
    session = {}
  } = options;
  const execution = recordValue(value);
  const kind = normalizeEnum(
    execution.kind,
    VIBE64_EXECUTION_KINDS,
    defaultExecutionKind({ mode, purpose }),
    "execution_kind"
  );
  const lifecycle = normalizeEnum(
    execution.lifecycle,
    VIBE64_EXECUTION_LIFECYCLES,
    defaultExecutionLifecycle(mode),
    "execution_lifecycle"
  );
  if (
    (mode === "detached" && lifecycle !== "service") ||
    (mode === "pty" && lifecycle !== "interactive") ||
    (mode === "capture" && lifecycle !== "finite")
  ) {
    throw commandRequestError(
      `Execution lifecycle ${lifecycle} is incompatible with command mode ${mode}.`,
      "vibe64_execution_lifecycle_incompatible"
    );
  }
  const ownerId = normalizeExecutionIdentifier(
    execution.ownerId || session.sessionId
  );
  if (lifecycle === "service" && !ownerId) {
    throw commandRequestError(
      "Service execution requires a durable owner id.",
      "vibe64_execution_owner_required"
    );
  }
  const resourceProfile = execution.resourceProfile;
  if (resourceProfile != null && (!resourceProfile || typeof resourceProfile !== "object" ||
      Object.keys(resourceProfile).some((key) => !["key", "compatibilityKey", "environment"].includes(key)) ||
      !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(resourceProfile.key || "") ||
      !/^[a-f0-9]{64}$/u.test(resourceProfile.compatibilityKey || "") ||
      !["development", "test", "staging"].includes(resourceProfile.environment))) {
    throw commandRequestError("Invalid activity resource profile identity.", "vibe64_resource_profile_invalid");
  }
  // A browser-test suite with several app servers drives a browser for each: hosts admit it as that many.
  const workers = execution.workers === undefined ? 1 : execution.workers;
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > MAX_EXECUTION_WORKERS) {
    throw commandRequestError(
      `An execution's workers is a whole number from 1 to ${MAX_EXECUTION_WORKERS}.`,
      "vibe64_execution_workers_invalid"
    );
  }
  const aiPurpose = normalizeAiPurpose(execution.aiPurpose);
  return Object.freeze({
    ...(resourceProfile ? { resourceProfile: Object.freeze({ ...resourceProfile }) } : {}),
    ...(workers > 1 ? { workers } : {}),
    ...(aiPurpose ? { aiPurpose } : {}),
    controlGenerationId: normalizeExecutionIdentifier(execution.controlGenerationId),
    ...(execution.workflowId === undefined || execution.workflowId === null || execution.workflowId === ""
      ? {} : { workflowId: normalizeWorkflowId(execution.workflowId) }),
    id: randomUUID(),
    kind,
    label: normalizeText(execution.label),
    lifecycle,
    operationId: normalizeExecutionIdentifier(execution.operationId),
    ownerId,
    parentExecutionId: normalizeExecutionIdentifier(execution.parentExecutionId),
    projectSlug: normalizeExecutionIdentifier(
      execution.projectSlug || project.slug || project.projectSlug
    ),
    sessionId: normalizeExecutionIdentifier(
      execution.sessionId || session.sessionId
    )
  });
}

// An AI run's purpose (../shared/aiPurpose.js); a run that names none is not an AI run.
function normalizeAiPurpose(value) {
  if (value === undefined || value === null || value === "") return "";
  if (!isAiPurpose(value)) {
    throw commandRequestError(`Invalid AI run purpose: ${String(value).slice(0, 80)}.`, "vibe64_execution_ai_purpose_invalid");
  }
  return value;
}

function normalizeWorkflowId(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value)) {
    throw commandRequestError("Execution requires a valid managed workflow id.", "vibe64_workflow_id_invalid");
  }
  return value.toLowerCase();
}

function defaultRuntimesForPurpose(purpose = "") {
  return DEFAULT_INTERACTIVE_RUNTIME_PURPOSES.has(purpose)
    ? VIBE64_INTERACTIVE_RUNTIME_PACKS
    : [];
}

function hasOwnProperty(record = {}, key = "") {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeRequestedRuntimes(request = {}, purpose = "") {
  const hasRuntimes = hasOwnProperty(request, "runtimes");
  const hasRuntime = hasOwnProperty(request, "runtime");
  if (!hasRuntimes && !hasRuntime) {
    return uniqueStrings(defaultRuntimesForPurpose(purpose));
  }
  const requestedRuntimes = hasRuntimes
    ? request.runtimes
    : request.runtime;
  return uniqueStrings((Array.isArray(requestedRuntimes) ? requestedRuntimes : [requestedRuntimes])
    .map(normalizeText)
    .filter(Boolean));
}

/**
 * What a command of the daemon's sees of its state on a host whose exec helper starts each command in a unit of its own
 * (the helper's executionView.js), or null for a person's or a Staging account's command, which no view covers:
 * - the view its request names;
 * - else, for a command of a viewed kind (a job, a Preview, a browser, the browser-test wrapper, a service:
 *   executionViewKinds.js), its allowedRoots as its writable folders and nothing else, so a caller that forgot its view
 *   sees what its command may run in and none of the daemon's other folders, and a caller that names neither starts
 *   nothing in them;
 * and in either case the editor's hidden roots (editorHiddenRoots: the session helpers' and agents' runtime folders, which
 * on a managed host lie outside the folders every view hides) hidden too.
 * @param {{ actor: string, allowedRoots: string[], editorEnv: RuntimeEnv, kind: string,
 *   stagingAccount: string, view: { hide: string[], read: string[], write: string[] } | null }} request
 */
function daemonCommandView({ actor, allowedRoots, editorEnv, kind, stagingAccount, view }) {
  if (stagingAccount || !["app", "daemon"].includes(actor)) return null;
  if (!view && !VIEWED_EXECUTION_KINDS.includes(kind)) return null;
  const named = view || { hide: [], read: [], write: [...new Set(allowedRoots)] };
  return { ...named, hide: [...new Set([...editorHiddenRoots(editorEnv), ...named.hide])] };
}

/**
 * A command request, checked and with its defaults.
 * @param {object} input
 * @param {{ editorEnv: RuntimeEnv }} options the editor's env, which names its hidden roots
 */
function normalizeVibe64CommandRequest(input, { editorEnv }) {
  const request = recordValue(input);
  const command = normalizeText(request.command);
  if (!command) {
    throw commandRequestError("A command is required.", "vibe64_command_required");
  }
  const mode = normalizeEnum(request.mode, VIBE64_COMMAND_MODES, "capture", "mode");
  if (request.signal != null && (!(request.signal instanceof AbortSignal) || mode !== "capture")) {
    throw commandRequestError("Cancellation signals require a finite capture command.", "vibe64_command_signal_invalid");
  }
  const baseEnv = envRecord(request.baseEnv);
  const normalizedEnv = normalizeCommandEnv(request.env, {
    mode
  });
  const purpose = normalizeEnum(request.purpose, VIBE64_COMMAND_PURPOSES, "terminal", "purpose");
  const runtimes = normalizeRequestedRuntimes(request, purpose);
  for (const runtime of runtimes) {
    if (!Object.hasOwn(RUNTIME_PACKS, runtime)) {
      throw commandRequestError(`Unsupported Vibe64 runtime: ${runtime}.`, "vibe64_command_runtime_unsupported");
    }
  }
  const project = recordValue(request.project);
  const session = recordValue(request.session);
  const stagingEnvironmentFile = request.stagingEnvironmentFile ?? "";
  if (typeof stagingEnvironmentFile !== "string" || (stagingEnvironmentFile && (!stagingEnvironmentFile.startsWith("/") ||
      /[\r\n\0]/u.test(stagingEnvironmentFile) ||
      mode !== "capture" || request.actor !== "app" || request.envPolicy !== "staging" ||
      Object.keys(normalizedEnv.env).length || normalizedEnv.envFactory || Object.keys(baseEnv).length))) {
    throw commandRequestError(
      "Staging environment files require a finite staging command without caller Env.",
      "vibe64_command_staging_environment_invalid"
    );
  }
  // A usage recording launch names the recorder's Node preload; Vibe64 or its
  // host helper turns it into NODE_OPTIONS only after checking the file.
  const usageRecordingPreload = request.usageRecordingPreload ?? "";
  if (typeof usageRecordingPreload !== "string" || (usageRecordingPreload &&
      (!usageRecordingPreload.startsWith("/") || /[\s"'\\\0]/u.test(usageRecordingPreload) ||
      !["preview", "output"].includes(purpose) || request.actor === "app"))) {
    throw commandRequestError(
      "A usage recording preload belongs only to a Preview or Output target launch.",
      "vibe64_command_usage_recording_preload_invalid"
    );
  }
  // A usage recording launch completes its recorder's variables from the environment the gateway resolves for it (the
  // PATH its target runs with): a function of that environment, called by Vibe64 for each environment it resolves.
  const usageRecordingEnvironment = request.usageRecordingEnvironment ?? null;
  // readable-check: allow method-probe - input validation: the completion is a function of the resolved environment
  if (usageRecordingEnvironment !== null && (typeof usageRecordingEnvironment !== "function" ||
      !["preview", "output"].includes(purpose) || request.actor === "app")) {
    throw commandRequestError(
      "A usage recording environment belongs only to a Preview or Output target launch.",
      "vibe64_command_usage_recording_environment_invalid"
    );
  }
  const stagingAccount = request.stagingAccount ?? "";
  if (typeof stagingAccount !== "string" || (stagingAccount &&
      (!STAGING_ACCOUNT_PATTERN.test(stagingAccount) || request.actor !== "app" || mode !== "capture"))) {
    throw commandRequestError("Staging accounts run only finite application commands.", "vibe64_command_staging_account_invalid");
  }
  // What the application's release allows its sandbox; the host helper grants
  // each allowance only where the host's owner permits it.
  const sandboxAllowances = request.sandboxAllowances ?? [];
  if (!Array.isArray(sandboxAllowances) ||
      sandboxAllowances.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9-]*$/u.test(name)) ||
      new Set(sandboxAllowances).size !== sandboxAllowances.length ||
      (sandboxAllowances.length > 0 && !stagingAccount)) {
    throw commandRequestError(
      "Sandbox allowances belong only to a staging account's own commands.",
      "vibe64_command_sandbox_allowances_invalid"
    );
  }
  // A session's own temporary folder, the command's TMPDIR; the gateway and
  // the host helper own TMPDIR, so no caller Env can name it.
  const tempDirectory = request.tempDirectory ?? "";
  if (typeof tempDirectory !== "string" || (tempDirectory && (!tempDirectory.startsWith("/") ||
      /[\r\n\0]/u.test(tempDirectory) || stagingAccount || request.envPolicy === "staging"))) {
    throw commandRequestError(
      "A temporary folder belongs only to a session's own commands and must be an absolute path.",
      "vibe64_command_temp_directory_invalid"
    );
  }
  // Where the command's runtimes are declared (a Workspace setup step's `with` runtimes in genesis/stack.md), which
  // its failure names as the fix when the host's runtime guard refused it a tool; Vibe64's own commands name none.
  const runtimeDeclaration = request.runtimeDeclaration ?? "";
  if (typeof runtimeDeclaration !== "string" || runtimeDeclaration.length > 200 || /[\r\n\0]/u.test(runtimeDeclaration)) {
    throw commandRequestError(
      "A command's runtime declaration is one line of at most 200 characters naming where its runtimes are declared.",
      "vibe64_command_runtime_declaration_invalid"
    );
  }
  // The one folder of the workspace's managed services (a database's) that an operation the editor runs for that
  // service sees: on a managed host every other unit sees none of them. Only the daemon's own commands name one, never
  // a person's or an application's.
  const serviceFolder = request.serviceFolder ?? "";
  if (typeof serviceFolder !== "string" || (serviceFolder && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(serviceFolder) ||
      (request.actor ?? "daemon") !== "daemon" || stagingAccount))) {
    throw commandRequestError(
      "A managed service's folder belongs only to the workspace daemon's own commands, named by one plain folder name.",
      "vibe64_command_service_folder_invalid"
    );
  }
  // The folders of the daemon's state the command's unit sees, on a host whose helper starts each command in a unit of
  // its own: the daemon's home, the workspace's folders and each `hide` folder are empty there but for the `write` and
  // `read` folders bound back (its session's source and temporary folder, its own helpers and attachments), checked by
  // the helper (executionView.js). Only the editor's own account's commands name one, the daemon's or a session's
  // (`app`), never a person's or a Staging account's; the helper refuses a kind it does not cover. Such a command of a
  // viewed kind that names none gets its allowedRoots, and every view the editor's hidden roots (daemonCommandView).
  const view = request.view ?? null;
  if (view !== null && (typeof view !== "object" || Array.isArray(view) ||
      Object.keys(view).some((field) => !VIEW_FIELDS.includes(field)) ||
      VIEW_FIELDS.some((field) => view[field] !== undefined && (!Array.isArray(view[field]) ||
        view[field].some((folder) => typeof folder !== "string" || !folder.startsWith("/") || /[\r\n\0]/u.test(folder)))) ||
      !["app", "daemon"].includes(request.actor ?? "daemon") || stagingAccount)) {
    throw commandRequestError(
      "A command's view belongs only to the workspace daemon's own commands: lists of absolute hide, read and write folders.",
      "vibe64_command_view_invalid"
    );
  }
  const actor = normalizeEnum(request.actor, VIBE64_COMMAND_ACTORS, "daemon", "actor");
  const allowedRoots = normalizeAbsolutePaths(request.allowedRoots);
  const execution = normalizeExecutionDescriptor(request.execution, {
    mode,
    project,
    purpose,
    session
  });
  return {
    actor,
    stagingAccount,
    serviceFolder,
    view: daemonCommandView({
      actor,
      allowedRoots,
      editorEnv,
      kind: execution.kind,
      stagingAccount,
      view: view && Object.fromEntries(VIEW_FIELDS.map((field) => [field,
        [...new Set((view[field] ?? []).map((folder) => path.resolve(folder)))]]))
    }),
    allowedRoots,
    args: normalizeCommandArgs(request.args, {
      mode
    }),
    baseEnv,
    command,
    cwd: normalizeAbsolutePath(request.cwd || process.cwd()),
    env: normalizedEnv.env,
    envFactory: normalizedEnv.envFactory,
    envPolicy: normalizeEnum(request.envPolicy, VIBE64_COMMAND_ENV_POLICIES, "session", "env_policy"),
    stagingEnvironmentFile,
    sandboxAllowances: [...sandboxAllowances],
    tempDirectory: normalizeAbsolutePath(tempDirectory),
    execution,
    credentialHome: normalizeCredentialHome(request.credentialHome),
    gitAuthToken: normalizeText(request.gitAuthToken),
    gitIdentity: normalizeEnum(request.gitIdentity, VIBE64_COMMAND_GIT_IDENTITIES, "session", "git_identity"),
    gitSafeDirectories: normalizeAbsolutePaths(request.gitSafeDirectories),
    personGitIdentity: {
      email: normalizeText(request.personGitIdentity?.email),
      name: normalizeText(request.personGitIdentity?.name)
    },
    gitTransport: normalizeEnum(request.gitTransport, VIBE64_COMMAND_GIT_TRANSPORTS, "none", "git_transport"),
    inheritProcessEnv: !stagingEnvironmentFile && request.inheritProcessEnv !== false,
    input: request.input,
    logPath: normalizeAbsolutePath(request.logPath),
    maxBuffer: Number.isSafeInteger(Number(request.maxBuffer)) && Number(request.maxBuffer) > 0
      ? Number(request.maxBuffer)
      : DEFAULT_COMMAND_MAX_BUFFER_BYTES,
    mode,
    // readable-check: allow method-probe - input validation: a request's optional output observer
    onOutput: typeof request.onOutput === "function" ? request.onOutput : null,
    outputEncoding: normalizeEnum(
      request.outputEncoding,
      VIBE64_COMMAND_OUTPUT_ENCODINGS,
      "utf8",
      "output_encoding"
    ),
    project,
    purpose,
    runtimeDeclaration: runtimeDeclaration.trim(),
    runtimes,
    session,
    signal: request.signal ?? null,
    shimDirs: normalizeAbsolutePaths(request.shimDirs),
    terminal: normalizeTerminalOptions(request.terminal),
    timeout: Number.isSafeInteger(Number(request.timeout)) && Number(request.timeout) > 0
      ? Number(request.timeout)
      : 15_000,
    usageRecordingEnvironment,
    usageRecordingPreload,
    userKey: normalizeText(request.userKey)
  };
}

const __testables = Object.freeze({ normalizeExecutionDescriptor });

export {
  DEFAULT_COMMAND_MAX_BUFFER_BYTES,
  MAX_EXECUTION_WORKERS,
  normalizeVibe64CommandRequest,
  __testables
};
