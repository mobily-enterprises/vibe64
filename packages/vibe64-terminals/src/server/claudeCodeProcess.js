import path from "node:path";
import { fileURLToPath } from "node:url";
import { appCredentialContext, createVibe64ConversationExecution, shellQuote } from "@local/vibe64-execution/server";
import { logOperationalEvent, sanitizeOperationText, shouldRedactLogField } from "@local/vibe64-core/server/logging";
import { isVibe64DebugLoggingEnabled } from "@local/vibe64-core/shared";
import {
  claudeCodeArguments as nativeClaudeArguments,
  claudeFlagSettings as nativeClaudeFlagSettings,
  createClaudeCodeProcess as nativeCreateClaudeCodeProcess
} from "@jskit-ai/assistant-core/server/claude-process";
import { AI_PURPOSE_AGENT_TURN } from "@local/vibe64-execution/shared/aiPurpose";
import { engineProcessTimeline } from "./sessionTurnTimeline.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {typeof import("@local/vibe64-execution/server").runVibe64Command} RunVibe64Command */
/** @typedef {typeof import("@local/vibe64-execution/server").stopVibe64RestoredService} StopVibe64RestoredService */

const CLAUDE_CODE_VERSION = "2.1.289";


/**
 * The settings Vibe64 passes to Claude Code. A chat's agent never gets ScheduleWakeup: the tool is /loop's, Monitor
 * and background commands already wake it, and a wakeup would start work outside routing that nobody asked for. The
 * person's own terminal keeps it for their /loop.
 * @param {{ toolFree?: boolean, effort?: string, providerEnv?: Record<string, string>, terminal?: boolean }} [options]
 */
function claudeFlagSettings({ toolFree = false, effort = "", providerEnv, terminal = false } = {}) {
  const hookScript = fileURLToPath(import.meta.resolve("@local/vibe64-runtime/server/agentSessionCommandHook"));
  const commandHook = {
    timeout: 30,
    command: [process.execPath, hookScript].map(shellQuote).join(" ")
  };
  const native = nativeClaudeFlagSettings({
    effort,
    providerEnv,
    ...(!toolFree ? { commandHook } : {})
  });
  // Every Read and Bash call, a helper agent's too, with what it returned: the reads it proves are recorded as they
  // happen (Terminals' readCoverage/readCoverageHooks.js), never read back from Claude Code's own transcript format.
  const sessionHook = { type: "command", timeout: 30, command: [process.execPath, hookScript, "claude"].map(shellQuote).join(" ") };
  const readHook = { matcher: "Read|Bash", hooks: [sessionHook] };
  // After a compaction, which replaces the turn's opening message with the model's summary, the running routing
  // request's outcome instructions come back as the SessionStart hook's additionalContext (compactionOutcomeInstructions).
  const compactHook = { matcher: "compact", hooks: [sessionHook] };
  // Vibe64 supplies its Git workflow; avoid the native startup status snapshot.
  // Native Bash edit diffs need private GIT_DIR snapshots, which managed Git
  // cannot honour; when they fail Claude watches the whole tree, node_modules
  // included, exhausting the workspace user's shared inotify budget.
  return {
    ...native,
    ...(!toolFree ? {
      hooks: {
        ...native.hooks,
        PostToolUse: [...(native.hooks?.PostToolUse || []), readHook],
        SessionStart: [...(native.hooks?.SessionStart || []), compactHook]
      }
    } : {}),
    includeGitInstructions: false,
    bashEditDiffEnabled: false,
    ...(!terminal ? { permissions: { deny: ["ScheduleWakeup"] } } : {})
  };
}

function claudeCodeArguments(options = {}) {
  return nativeClaudeArguments({ permissionMode: "bypassPermissions", settings: claudeFlagSettings(), ...options });
}

/**
 * @param {object} dependencies
 * @param {RunVibe64Command} dependencies.commandRunner
 * @param {StopVibe64RestoredService} dependencies.stopExecution
 * @param {object} dependencies.credentialHome
 * @param {object} dependencies.execution
 * @param {string[]} dependencies.shimDirs
 * @param {(executionId: string) => unknown} dependencies.onStarted
 * @param {RuntimeLogger} dependencies.logger
 * @param {string} dependencies.accountQuery the account query this process answers, if it runs one
 * @param {Record<string, string>} [dependencies.projectEnv] the session project's Env, which its process gets as the project's
 */
async function createClaudeCodeProcess({
  commandRunner,
  stopExecution,
  credentialHome,
  execution,
  shimDirs,
  onStarted,
  logger,
  accountQuery,
  projectEnv,
  ...options
}) {
  const host = createVibe64ConversationExecution({
    commandRunner,
    stopExecution,
    credentialHome,
    execution,
    shimDirs,
    onStarted,
    projectEnv,
    purpose: options.toolFree ? "account" : "assistant",
    operationId: "claude-code",
    label: `Claude Code assistant (${execution?.aiPurpose || AI_PURPOSE_AGENT_TURN})`
  });
  // A session's own Claude Code process is in its timeline; a tool-free helper's or account query's is not.
  const timeline = engineProcessTimeline({ engine: "claude", sessionId: options.toolFree ? "" : execution?.sessionId });
  let starting = true;
  let native;
  let secrets = [];
  let stderr = "";
  let executionId;
  let streamReadyMs;
  const startedAt = Date.now();
  function diagnostic(stage, failure) {
    try {
      const durationMs = Date.now() - startedAt;
      if (stage === "stream_ready") streamReadyMs = durationMs;
      const slow = stage === "initialized" && durationMs > 5_000;
      logOperationalEvent(logger, failure || slow ? "warn" : "info", {
        component: "vibe64.claude",
        event: "vibe64.claude.startup",
        stage,
        conversationId: options.sessionId,
        executionId,
        durationMs,
        ...(accountQuery && isVibe64DebugLoggingEnabled({ env: options.env, level: logger.level })
          ? { accountQuery } : {}),
        ...(streamReadyMs !== undefined ? {
          streamReadyMs,
          ...(stage === "initialized" ? { initializationMs: durationMs - streamReadyMs } : {})
        } : {}),
        code: failure?.code,
        error: failure ? sanitizeOperationText(failure.message, secrets) : undefined,
        scopeEmpty: failure?.stopProof?.scopeEmpty,
        nativeStartupStderr: failure ? stderr : undefined
      }, failure ? "Claude startup failed." : slow ? "Claude startup was slow." : "Claude startup progress.");
    } catch { /* Diagnostics must not prevent startup or verified cleanup. */ }
  }
  diagnostic("starting");
  try {
    const process = await nativeCreateClaudeCodeProcess({
      ...options,
      onStarted,
      permissionMode: "bypassPermissions",
      settings: claudeFlagSettings(),
      // Cold startup includes managed Git probes; ordinary controls keep their 30-second deadline.
      initializationTimeoutMs: 90_000,
      onInitializationProgress: stage => diagnostic(`initialize_${stage}`),
      execution: {
        ...host,
        async start(input) {
          secrets = Object.entries(input.env || {}).filter(([name]) => shouldRedactLogField(name))
            .map(([, value]) => String(value ?? "")).filter(value => value.length >= 4);
          native = await host.start(input).catch((error) => {
            timeline.startFailed(error);
            throw error;
          });
          executionId = native.id;
          timeline.started(native);
          diagnostic("stream_ready");
          return native;
        },
        async stop(id, ...args) {
          timeline.stopped(id, args[0]);
          if (starting && native?.id === id) {
            // The confirmed stop removes the process's temporary stderr file.
            // Reading diagnostics must never prevent that cleanup.
            try {
              const logs = native.readLogs();
              const newline = logs.stderr.indexOf("\n");
              const tail = logs.stderrTruncated
                ? (newline < 0 ? "" : logs.stderr.slice(newline + 1))
                : logs.stderr;
              stderr = sanitizeOperationText(tail, secrets).slice(-64 * 1024);
            } catch { /* Keep the startup error and the stop proof. */ }
          }
          return host.stop(id, ...args);
        }
      }
    });
    diagnostic("initialized");
    starting = false;
    secrets = [];
    native = null;
    return process;
  } catch (error) {
    executionId ||= error.executionId;
    diagnostic("failed", error);
    starting = false;
    secrets = [];
    native = null;
    if (stderr) Object.defineProperty(error, "nativeStartupStderr", { value: stderr });
    throw error;
  }
}

/**
 * Claude Code's configuration directory: CLAUDE_CONFIG_DIR, else the credential home's .claude.
 * @param {{ env: RuntimeEnv, credentialHome?: string }} options
 */
function claudeConfigRoot({ env, credentialHome }) {
  return env.CLAUDE_CONFIG_DIR || path.join((credentialHome || appCredentialContext()).home, ".claude");
}

const __testables = Object.freeze({ claudeCodeArguments });

export { CLAUDE_CODE_VERSION, claudeConfigRoot, claudeFlagSettings, createClaudeCodeProcess, __testables };
