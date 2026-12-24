import {
  normalizeText
} from "./normalize.js";

function normalizeExitCode(value = 0) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 1;
}

function commandResult({
  code = "",
  error = "",
  exitCode = 0,
  ok = null,
  output = "",
  outputEncoding = "utf8",
  pid = null,
  signal = "",
  stderr = "",
  stdout = "",
  timedOut = false,
  execution = null,
  retryable = null
} = {}) {
  const normalizedExitCode = normalizeExitCode(exitCode);
  const normalizedStdout = String(stdout || "");
  const normalizedStderr = String(stderr || "");
  const normalizedOutput = String(output || [normalizedStdout, normalizedStderr].filter(Boolean).join("\n")).trim();
  return {
    code: normalizeText(code),
    error: normalizeText(error),
    exitCode: normalizedExitCode,
    ok: ok === null ? normalizedExitCode === 0 : ok === true,
    output: normalizedOutput,
    pid: Number.isSafeInteger(Number(pid)) ? Number(pid) : null,
    signal: normalizeText(signal),
    stderr: normalizedStderr,
    stdout: normalizedStdout,
    ...(outputEncoding === "base64" ? { outputEncoding } : {}),
    timedOut: timedOut === true,
    ...(execution && typeof execution === "object" && !Array.isArray(execution)
      ? { execution }
      : {}),
    ...(typeof retryable === "boolean" ? { retryable } : {})
  };
}

function commandErrorResult(message = "", code = "vibe64_command_failed", extra = {}) {
  const error = normalizeText(message) || "Vibe64 command failed.";
  return commandResult({
    ...extra,
    code,
    error,
    exitCode: 1,
    ok: false,
    output: normalizeText(extra.output) || error,
    stderr: extra.stderr ?? (extra.outputEncoding === "base64" ? Buffer.from(error).toString("base64") : error),
    stdout: extra.stdout ?? ""
  });
}

/**
 * How a failed command ended: "timed out", "ended by SIGKILL" or "exit status 1". What a command printed before its
 * time limit or a signal stopped it never says so, so a message made from a stopped command's output names this first
 * (commandFailureMessage, in vibe64-core's commandFailureDetail, which every package after this one uses).
 * @param {{ exitCode?: number, signal?: string, timedOut?: boolean } | null | undefined} result
 */
function commandFailureStatus(result) {
  const { exitCode, signal = "", timedOut } = result ?? {};
  if (timedOut === true) return "timed out";
  if (String(signal || "").trim()) return `ended by ${String(signal).trim()}`;
  return Number.isSafeInteger(exitCode) ? `exit status ${exitCode}` : "";
}

/**
 * Whether a command's processes may still be running: its stop could not prove its execution scope empty.
 * A command stopped this way ended with that failure, not as cancelled.
 * @param {{ code?: string } | null | undefined} result
 */
function executionCleanupRequired(result) {
  return ["vibe64_execution_cleanup_required", "vibe64_execution_drain_failed"].includes(result?.code);
}

export {
  commandErrorResult,
  commandFailureStatus,
  commandResult,
  executionCleanupRequired
};
