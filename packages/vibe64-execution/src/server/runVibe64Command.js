import {
  resolveVibe64CommandActor
} from "./actor/resolveActor.js";
import {
  resolveCommandEnv,
  resolveCommandEnvAsync
} from "./env/resolveCommandEnv.js";
import { rejectCallerEnvPolicy } from "./env/callerEnv.js";
import { sessionCommitIdentityRefusal } from "./sessionCommitIdentity.js";
import {
  GIT_AUTHOR_EMAIL_ENV,
  GIT_AUTHOR_NAME_ENV,
  GIT_COMMITTER_EMAIL_ENV,
  GIT_COMMITTER_NAME_ENV
} from "./env/gitIdentityEnv.js";
import {
  runCaptureCommand
} from "./engines/capture.js";
import {
  helperOperationForRequest,
  helperPayload,
  runHelperCommand
} from "./engines/helperClient.js";
import {
  runDetachedCommand
} from "./engines/detached.js";
import {
  runPtyCommand
} from "./engines/pty.js";
import {
  hostIsManaged
} from "./hostProfile.js";
import {
  assertCwdAllowed
} from "./policy/cwdPolicy.js";
import {
  assertActorHomeEnv,
  assertManagedSourceFilesystemActor,
  processMatchesActor,
  processRunsAsActorAccount,
  realUserActorRequiresInstalledHelper
} from "./policy/permissionPolicy.js";
import {
  normalizeVibe64CommandRequest
} from "./request.js";
import {
  commandErrorResult
} from "./result.js";
import {
  forgetVibe64Execution,
  managedDetachedCommandPid,
  noteVibe64SessionExecution,
  vibe64ManagedExecutionProvider,
  vibe64ManagedExecutionRequired
} from "./managedExecution.js";
import { envRecord } from "./normalize.js";
import { BLOCKED_TOOLS_FILE_ENV, openBlockedToolsRecord } from "./runtime/blockedTools.js";
import { usageRecordingNodeOptions } from "./usageRecordingPreload.js";
import { serverStopBegun, VIBE64_SERVER_STOPPING_CODE } from "./serverStop.js";

/**
 * Staging environments and staging accounts exist only on a managed host,
 * whose helper loads the file and switches to the account.
 */
function managedOnlyRequestError(request) {
  if (request.stagingEnvironmentFile) {
    return commandErrorResult(
      "Staging environment execution requires a managed host.",
      "vibe64_staging_environment_unavailable",
      { execution: request.execution }
    );
  }
  if (request.stagingAccount) {
    return commandErrorResult(
      "Staging account execution requires a managed host.",
      "vibe64_staging_account_unavailable",
      { execution: request.execution }
    );
  }
  return null;
}

async function runLocalVibe64Command(request, options = {}) {
  let {
    actor,
    cwd,
    env,
    requiresHelper,
    resolveEnv
  } = options;
  const managedOnly = managedOnlyRequestError(request);
  if (managedOnly) {
    return managedOnly;
  }
  if (request.usageRecordingPreload) {
    const NODE_OPTIONS = usageRecordingNodeOptions(request.usageRecordingPreload);
    const resolveWithoutPreload = resolveEnv;
    env = { ...env, NODE_OPTIONS };
    resolveEnv = (input) => ({ ...resolveWithoutPreload(input), NODE_OPTIONS });
  }
  if (request.mode === "pty") {
    return runPtyCommand(request, {
      actor,
      cwd,
      env,
      resolveEnv
    });
  }
  if (request.mode === "detached") {
    if (actor.requiresRealUser && (!processMatchesActor(actor) || requiresHelper)) {
      return commandErrorResult(
        "Detached real-user command execution is unsupported when the helper is required.",
        "vibe64_command_detached_real_user_unsupported",
        { execution: request.execution }
      );
    }
    return runDetachedCommand(request, {
      actor,
      cwd,
      env
    });
  }
  if (requiresHelper) {
    const result = await runHelperCommand(helperPayload({
      actor,
      args: request.args,
      command: request.command,
      cwd,
      env,
      input: request.input,
      operation: helperOperationForRequest(request)
    }), {
      // sudo itself starts with the server's own environment; the command's is in the payload.
      env: process.env,
      maxBuffer: request.maxBuffer,
      outputEncoding: request.outputEncoding,
      signal: request.signal,
      timeout: request.timeout
    });
    return {
      ...result,
      execution: request.execution
    };
  }
  return runCaptureCommand(request.command, request.args, {
    cwd,
    env,
    execution: request.execution,
    input: request.input,
    maxBuffer: request.maxBuffer,
    onOutput: request.onOutput,
    outputEncoding: request.outputEncoding,
    signal: request.signal,
    timeout: request.timeout
  });
}

/**
 * A usage recording launch's environment as resolved here, with what its recorder adds from it: the values its
 * prepended variables stand for while the launch sets none, found from the PATH the launch runs with. The completion
 * may name only what a caller's env may.
 */
function withUsageRecordingEnvironment(request, env) {
  if (!request.usageRecordingEnvironment) return env;
  const completion = envRecord(request.usageRecordingEnvironment({ ...env }));
  rejectCallerEnvPolicy(completion);
  return { ...env, ...completion };
}

/**
 * A commit Git refused because the session's speaker record named nobody (sessionCommitIdentity.js), in Vibe64's
 * words; any other result as it is.
 */
function sessionCommitRefusal(result, env, request) {
  if (!result || result.ok === true) return result;
  const output = [result.stderr, result.stdout, result.output, result.error].map((part) => String(part || "")).join("\n");
  const refusal = sessionCommitIdentityRefusal({ args: request.args, command: request.command, cwd: request.cwd, env, output });
  if (!refusal) return result;
  return {
    ...result,
    code: refusal.code,
    error: refusal.message,
    output: `${refusal.message}\n${String(result.output || "")}`.trim(),
    stderr: `${refusal.message}\n${String(result.stderr || "")}`
  };
}

function stoppingResult(request) {
  return commandErrorResult("Vibe64 is stopping, so this command did not start.", VIBE64_SERVER_STOPPING_CODE, {
    execution: request.execution,
    retryable: true
  });
}

function commandBaseEnv(request) {
  return request.inheritProcessEnv ? { ...process.env, ...request.baseEnv } : { ...request.baseEnv };
}

/**
 * The environment a command runs with, before its execution's own variables: what runVibe64Command gives it.
 * @param {ReturnType<typeof normalizeVibe64CommandRequest>} request
 * @param {Awaited<ReturnType<typeof resolveVibe64CommandActor>>} actor
 * @param {Record<string, string>} baseEnv
 */
async function commandEnvironment(request, actor, baseEnv, {
  provider = vibe64ManagedExecutionProvider(),
  managedRequired = vibe64ManagedExecutionRequired(baseEnv) || vibe64ManagedExecutionRequired(process.env)
} = {}) {
  // A standalone editor uses the tools on its owner's shell PATH. A managed
  // host and commands crossing Unix identities keep the host policy.
  const managedHost = Boolean(provider) || managedRequired || hostIsManaged();
  const localPath = !managedHost && processRunsAsActorAccount(actor)
    ? [baseEnv.PATH, process.env.PATH].filter(Boolean).join(":")
    : "";
  const env = withUsageRecordingEnvironment(request, await resolveCommandEnvAsync({
    actor,
    baseEnv,
    localPath,
    request: request.stagingEnvironmentFile ? { ...request, project: {}, session: {} } : request
  }));
  return { env, localPath };
}

/**
 * The environment runVibe64Command would run `input` with, resolved the same way without running anything: for a
 * caller that must know what its command reads (codexGitRemotesCache.js keys Git's config by it).
 * @param {object} input a runVibe64Command request
 */
async function resolveVibe64CommandEnvironment(input = {}) {
  const request = normalizeVibe64CommandRequest(input);
  const actor = await resolveVibe64CommandActor(request);
  return (await commandEnvironment(request, actor, commandBaseEnv(request))).env;
}

async function runVibe64Command(input = {}) {
  let request = null;
  // Where the host's runtime guard records a tool it refuses this finite command (blockedTools.js), so its failure
  // names that tool and its fix whatever the tool that ran it did with the guard's own message.
  let blockedTools = null;
  // The environment the command was given, which says whether a session's commit could name nobody.
  let resolvedEnvFor = {};
  try {
    request = normalizeVibe64CommandRequest(input);
    if (request.signal?.aborted) {
      return commandErrorResult("Command cancelled.", "vibe64_command_cancelled", { execution: request.execution });
    }
    // Once the server's stop has begun nothing new starts: a command that waits for the next server is started by it.
    if (serverStopBegun()) return stoppingResult(request);
    const actor = await resolveVibe64CommandActor(request);
    if (request.mode === "capture") blockedTools = await openBlockedToolsRecord(request);
    const refused = (result) => sessionCommitRefusal(result, resolvedEnvFor, request);
    const annotated = async (result) => refused(await (blockedTools ? blockedTools.annotate(result, request.runtimeDeclaration) : result));
    const baseEnv = commandBaseEnv(request);
    // A command's blocked-tools record is its own or none: one inherited from the process that started this editor
    // (a finite command of the host's, whose guard records there) is that command's, which this one never writes.
    const executionEnv = (value = {}) => {
      const { [BLOCKED_TOOLS_FILE_ENV]: _inherited, ...own } = value;
      return {
        ...own,
        VIBE64_EXECUTION_ID: request.execution.id,
        ...(blockedTools ? { [BLOCKED_TOOLS_FILE_ENV]: blockedTools.path } : {})
      };
    };
    const provider = vibe64ManagedExecutionProvider();
    const managedRequired = vibe64ManagedExecutionRequired(baseEnv) ||
      vibe64ManagedExecutionRequired(process.env);
    const requiresHelper = realUserActorRequiresInstalledHelper(actor);
    const { env: resolvedEnv, localPath } = await commandEnvironment(request, actor, baseEnv, { provider, managedRequired });
    resolvedEnvFor = resolvedEnv;
    const env = executionEnv(resolvedEnv);
    // A PTY env factory is called synchronously per terminal; it carries the
    // Git identity this command already resolved.
    const resolvedGitIdentityEnv = Object.fromEntries([
      GIT_AUTHOR_EMAIL_ENV,
      GIT_AUTHOR_NAME_ENV,
      GIT_COMMITTER_EMAIL_ENV,
      GIT_COMMITTER_NAME_ENV
    ].map((name) => [name, env[name]]));
    assertActorHomeEnv(actor, env);
    // The editor cannot enter an application's area: the host helper resolves
    // an application command's working directory there and confines it.
    const cwd = assertCwdAllowed(request.cwd, {
      allowedRoots: request.allowedRoots,
      resolveLinks: !request.stagingAccount
    });
    assertManagedSourceFilesystemActor(actor, request, cwd);
    // readable-check: allow method-probe - input validation: arguments are a list or a function of the command input
    const resolveArgs = (commandInput = {}) => typeof request.args === "function"
      ? request.args(commandInput)
      : request.args;
    const resolveEnv = (commandInput = {}) => executionEnv(request.envFactory
      ? withUsageRecordingEnvironment(request, resolveCommandEnv({
        actor,
        baseEnv,
        localPath,
        resolvedGitIdentityEnv,
        request: {
          ...request,
          env: request.envFactory(commandInput),
          envFactory: null
        }
      }))
      : env);

    const local = (localRequest = request, localContext = {}) => runLocalVibe64Command(
      localRequest,
      {
        actor,
        cwd,
        env,
        requiresHelper,
        resolveEnv,
        ...localContext
      }
    );
    // Resolving a command's actor and Env takes a while on a busy host: a stop that began meanwhile still holds.
    if (serverStopBegun()) return stoppingResult(request);
    if (provider) {
      // Its unit is named by its id, which its session's controls admit callers by.
      noteVibe64SessionExecution(request.execution);
      try {
        const result = await provider.runCommand(request, {
          actor,
          baseEnv,
          cwd,
          env,
          resolveArgs,
          resolveEnv,
          runLocal: local
        });
        // A detached start answers its command, as without a provider; the provider answers its unit's runner. A runner
        // that ran no command in time leaves the start ok with pid null: its execution id still stops and inspects it.
        return await annotated(request.mode === "detached" && result?.ok === true && result.pid
          ? { ...result, pid: await managedDetachedCommandPid(result.pid) }
          : result);
      } finally {
        if (request.mode === "capture") forgetVibe64Execution(request.execution.id);
      }
    }
    const managedOnly = managedOnlyRequestError(request);
    if (managedOnly) {
      return managedOnly;
    }
    if (managedRequired) {
      return commandErrorResult(
        "Managed execution safety is unavailable. Vibe64 did not start this work.",
        "vibe64_managed_execution_provider_unavailable",
        {
          execution: request.execution,
          retryable: false
        }
      );
    }
    return await annotated(await local());
  } catch (error) {
    return commandErrorResult(
      error?.message || "Vibe64 command failed.",
      error?.code || "vibe64_command_failed",
      { execution: request?.execution }
    );
  } finally {
    await blockedTools?.close();
  }
}

export {
  resolveVibe64CommandEnvironment,
  runVibe64Command
};
