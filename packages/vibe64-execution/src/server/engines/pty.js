import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  commandErrorResult
} from "../result.js";
import {
  DEFAULT_SYSTEM_PATH
} from "../runtime/resolveRuntimePath.js";
import { startTerminalSession } from "./terminalSessions.js";
import { closeTerminalSession } from "./terminalSessionClosing.js";
import {
  execHelperPath,
  helperOperationForRequest,
  helperPayload
} from "./helperClient.js";
import {
  realUserActorRequiresInstalledHelper
} from "../policy/permissionPolicy.js";

/** The close step of a terminal that has none. */
function noCloseStep() {}

// readable-check: allow no-process-state - per-process: the terminals (PTYs) this process started
const ptyExecutions = new Map();

function ptyHelperPayloadPath(root = "") {
  const resolvedRoot = String(root || "").trim();
  if (!resolvedRoot) {
    const error = new Error("A helper payload root is required for real-user PTY execution.");
    error.code = "vibe64_command_pty_helper_payload_root_required";
    throw error;
  }
  const payloadRoot = path.join(path.resolve(resolvedRoot), "exec-helper-payloads");
  mkdirSync(payloadRoot, {
    mode: 0o700,
    recursive: true
  });
  return path.join(payloadRoot, `${process.pid}-${Date.now()}-${randomUUID()}.json`);
}

/**
 * A terminal gets the env its caller resolved; only an env factory goes through
 * the gateway's resolver, once per terminal id, with the execution id stamp.
 * A real user's terminal hands the helper its command, env included, in a
 * payload file; `removePayload` removes it once the terminal has ended or
 * never started, since a helper that never ran (sudo -n refused, or no
 * terminal) never took it.
 */
function terminalSessionInputForRequest(request, options) {
  const {
    actor,
    cwd,
    env: resolvedEnv,
    resolveEnv
  } = options;
  const terminal = request.terminal || {};
  const env = request.envFactory ? resolveEnv : resolvedEnv;
  if (!realUserActorRequiresInstalledHelper(actor)) {
    return {
      args: request.args,
      command: request.command,
      cwd,
      env,
      removePayload: noCloseStep
    };
  }
  let payloadPath = "";
  return {
    args: (input = {}) => {
      payloadPath = ptyHelperPayloadPath(terminal.helperPayloadRoot);
      // readable-check: allow method-probe - input validation: arguments are a list or a function of the terminal input
      const payloadArgs = typeof request.args === "function"
        ? request.args(input)
        : request.args;
      const payload = helperPayload({
        actor,
        args: payloadArgs,
        command: request.command,
        cwd,
        // readable-check: allow method-probe - input validation: a terminal's env is a record or a function of the terminal input
        env: typeof env === "function" ? env(input) : env,
        input: request.input,
        operation: helperOperationForRequest(request)
      });
      writeFileSync(payloadPath, `${JSON.stringify(payload)}\n`, {
        mode: 0o600
      });
      return [
        "-n",
        execHelperPath(),
        "execute",
        payloadPath
      ];
    },
    command: "sudo",
    cwd: terminal.helperPayloadRoot,
    // The command's env travels in the payload; sudo itself needs only PATH.
    env: { PATH: process.env.PATH || DEFAULT_SYSTEM_PATH },
    removePayload: () => {
      if (payloadPath) rmSync(payloadPath, { force: true });
    }
  };
}

async function runPtyCommand(request = {}, options = {}) {
  const {
    actor,
    cwd,
    env,
    resolveEnv
  } = options;
  let sessionInput = null;
  try {
    const terminal = request.terminal || {};
    const { onClose = noCloseStep } = terminal;
    const executionId = request.execution?.id || "";
    sessionInput = terminalSessionInputForRequest(request, {
      actor,
      cwd,
      env,
      resolveEnv
    });
    const result = startTerminalSession({
      args: sessionInput.args,
      command: sessionInput.command,
      commandPreview: terminal.commandPreview,
      cwd: sessionInput.cwd,
      detachedIdleTimeoutMs: terminal.detachedIdleTimeoutMs,
      env: sessionInput.env,
      maxRunning: terminal.maxRunning,
      metadata: terminal.metadata,
      namespace: terminal.namespace,
      namespaceLimitPrefix: terminal.namespaceLimitPrefix,
      onClose: async (input) => {
        try {
          await onClose(input);
        } finally {
          sessionInput.removePayload();
          if (executionId) {
            ptyExecutions.set(executionId, {
              id: input.id,
              namespace: terminal.namespace,
              scopeEmpty: true
            });
          }
        }
      },
      onOutput: terminal.onOutput,
      onStop: terminal.onStop,
      reuseRunning: terminal.reuseRunning,
      runningLimitFilter: terminal.runningLimitFilter
    });
    if (result?.ok === true && executionId) {
      ptyExecutions.set(executionId, {
        id: result.id,
        namespace: terminal.namespace
      });
    }
    return result?.ok === true
      ? {
          ...result,
          execution: request.execution
        }
      : result;
  } catch (error) {
    // A terminal that never started has no close step to remove its payload.
    sessionInput?.removePayload();
    return commandErrorResult(
      error?.message || "Vibe64 PTY command failed.",
      error?.code || "vibe64_command_pty_failed",
      { execution: request.execution }
    );
  }
}

async function stopPtyExecution(executionId = "") {
  const normalizedExecutionId = String(executionId || "").trim();
  const execution = ptyExecutions.get(normalizedExecutionId);
  if (!execution) {
    return {
      code: "vibe64_execution_not_found",
      error: "The execution is not owned by this process.",
      executionId: normalizedExecutionId,
      ok: false,
      scopeEmpty: false,
      stopped: false
    };
  }
  if (execution.scopeEmpty === true) {
    ptyExecutions.delete(normalizedExecutionId);
    return {
      executionId: normalizedExecutionId,
      ok: true,
      scopeEmpty: true,
      stopped: false
    };
  }
  try {
    const result = await closeTerminalSession(execution.id, {
      namespace: execution.namespace
    });
    ptyExecutions.delete(normalizedExecutionId);
    return {
      executionId: normalizedExecutionId,
      ok: true,
      scopeEmpty: true,
      stopped: result.closed === true
    };
  } catch (error) {
    return {
      code: error?.code || "vibe64_execution_drain_failed",
      error: error?.message || "The terminal execution did not become empty.",
      executionId: normalizedExecutionId,
      ok: false,
      scopeEmpty: false,
      stopped: false
    };
  }
}

export {
  runPtyCommand,
  stopPtyExecution
};
