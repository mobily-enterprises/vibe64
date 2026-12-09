import {
  commandErrorResult,
  commandResult
} from "../result.js";
import { startCaptureProcess } from "./captureProcess.js";
import { COMMAND_SPAWNER_FAILED } from "./commandSpawner.js";
import {
  drainProcessGroup,
  processGroupMembers
} from "./detached.js";

// Retain failed drains so the execution owner can retry the same stop. The server's stop ends every capture as it
// ends every other command (commandSpawner's endCommands).
// readable-check: allow no-process-state - per-process: the stop of each capture command this process started, its own child processes
const capturedExecutions = new Map();

/** Ends one process group, as a stop does; a command that never started has none, which counts as ended. */
async function drainGroup(groupId, options) {
  const id = await groupId;
  return id === undefined || drainProcessGroup(id, options).catch(() => false);
}

function captureResultCode(result) {
  if (result.timedOut === true) return "vibe64_command_capture_timed_out";
  if (result.code === COMMAND_SPAWNER_FAILED) return result.code;
  return result.code ? "vibe64_command_capture_failed" : "";
}

async function stopCaptureExecution(executionId) {
  const stop = capturedExecutions.get(executionId);
  if (!stop) return { ok: false, code: "vibe64_execution_not_found" };
  const scopeEmpty = await stop();
  if (scopeEmpty) capturedExecutions.delete(executionId);
  return {
    ok: scopeEmpty,
    executionId,
    scopeEmpty,
    ...(scopeEmpty ? {} : {
      code: "vibe64_execution_drain_failed",
      error: "The command's process group could not be stopped."
    })
  };
}

async function runCaptureCommand(command = "", args = [], options = {}) {
  const {
    cwd = "",
    env = {},
    execution = null,
    input = undefined,
    maxBuffer = undefined,
    onOutput = null,
    outputEncoding = "utf8",
    signal = null,
    timeout = 15_000
  } = options;
  let outcome;
  let stop;
  let cancellation;
  let processGroupId = null;
  const cancellationFinished = Promise.withResolvers();
  const abort = () => {
    cancellation ||= stop();
    cancellation.then(cancellationFinished.resolve);
  };
  if (signal?.aborted) {
    return commandErrorResult("Command cancelled.", "vibe64_command_cancelled", { execution });
  }
  try {
    const subprocess = startCaptureProcess(command, args, {
      cwd,
      env,
      input,
      maxBuffer,
      onOutput,
      outputEncoding,
      timeout
    });
    // Its stop is registered at once, before the spawner answers: a stop asked for meanwhile waits for the pid.
    const groupId = subprocess.spawned;
    let stopping;
    stop = () => {
      if (!stopping) {
        let drain;
        if (process.platform !== "win32") {
          drain = drainGroup(groupId);
        } else {
          subprocess.kill("SIGKILL");
          drain = subprocess.completion.then(() => true);
        }
        stopping = drain.then((scopeEmpty) => {
          if (!scopeEmpty) stopping = null;
          return scopeEmpty;
        });
      }
      return stopping;
    };
    if (execution?.id) capturedExecutions.set(execution.id, stop);
    processGroupId = Number(await subprocess.spawned);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const result = await Promise.race([
      subprocess.completion,
      cancellationFinished.promise.then((scopeEmpty) => scopeEmpty ? subprocess.completion : { exitCode: 1 })
    ]);
    const exitCode = typeof result.exitCode === "number" ? result.exitCode : 1;
    outcome = commandResult({
      code: captureResultCode(result),
      error: exitCode === 0 ? "" : result.shortMessage,
      exitCode,
      output: result.all || (exitCode === 0 ? "" : result.shortMessage),
      outputEncoding,
      signal: result.signal,
      stderr: result.stderr,
      stdout: result.stdout,
      timedOut: result.timedOut === true,
      execution
    });
  } catch (error) {
    // spawnCommand could not carry out the call, so nothing started.
    outcome = commandErrorResult(error.message, "vibe64_command_capture_failed", {
      execution,
      outputEncoding
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  const scopeEmpty = await (cancellation || stop?.() || true);
  if (!scopeEmpty) {
    // The scope stays the owner's to clean up, but the command's own outcome
    // is kept: a timeout is still a timeout, and the error names what is left.
    const remainingProcesses = await processGroupMembers(processGroupId);
    const ended = outcome?.timedOut ? "The command timed out"
      : signal?.aborted ? "The command was cancelled" : "The command finished";
    const remaining = remainingProcesses.length
      ? `: ${remainingProcesses.map(member => `${member.command} (pid ${member.pid})`).join(", ")} still running`
      : "";
    return {
      ...commandErrorResult(
        `${ended}, and its execution scope did not become empty${remaining}.`,
        "vibe64_execution_drain_failed",
        {
          execution,
          output: outcome?.output,
          outputEncoding,
          signal: outcome?.signal,
          stderr: outcome?.stderr,
          stdout: outcome?.stdout,
          timedOut: outcome?.timedOut
        }
      ),
      remainingProcesses
    };
  }
  if (execution?.id) capturedExecutions.delete(execution.id);
  const finishedExecution = execution ? { ...execution, state: "finished" } : execution;
  if (signal?.aborted) {
    return commandErrorResult("Command cancelled.", "vibe64_command_cancelled", {
      ...outcome,
      execution: finishedExecution,
      outputEncoding
    });
  }
  return finishedExecution ? { ...outcome, execution: finishedExecution } : outcome;
}

export {
  runCaptureCommand,
  stopCaptureExecution
};
