// What an adapter quotes from a toolchain command's output when it refuses or reports. A command's result is read for
// that only here, so every refusal and reason names a command stopped by its time limit or a signal, which what it
// printed by then would never say (tests/server/vibe64ConnectedCommandFailures.unit.test.js).
import { commandFailureMessage, commandFailureStatus } from "@local/vibe64-core/server/commandFailureDetail";

/** The output's last non-empty line, trimmed. */
function lastLine(text) {
  return String(text || "").trim().split("\n").at(-1).trim();
}

/** The first `error:` line and, when it differs, the last line: a toolchain's own summary of a failure. */
function errorSummary(text) {
  const first = String(text || "").split("\n").find(line => /^error:/u.test(line.trim()));
  const last = lastLine(text);
  return first && first.trim() !== last ? `${first.trim()} (${last})` : last;
}

/**
 * What a failed command said: its stderr, or its runner's error when it printed nothing there (a command that could
 * not start). `streams` names other output to read first or instead, in order.
 * @param {object | null | undefined} result runCommand's result
 * @param {Array<"stderr" | "stdout">} [streams]
 */
function commandSaid(result, streams = ["stderr"]) {
  return String(streams.map(stream => result?.[stream]).find(Boolean) || result?.error || "");
}

/**
 * A `reason` for commandFailure: the last `count` lines of what the command said (commandSaid), joined by `separator`.
 * @param {number} count
 * @param {{ separator?: string, streams?: Array<"stderr" | "stdout"> }} [options]
 */
function lastLinesSaid(count, { separator = "\n", streams = ["stderr"] } = {}) {
  return result => commandSaid(result, streams).trim().split("\n").slice(-count).join(separator);
}

/** Every non-empty line a command printed, `streams` in order, then its runner's error: where a toolchain's reason is. */
function commandLines(result, streams = ["stderr", "stdout"]) {
  return [...streams.map(stream => result?.[stream]), result?.error].map(value => String(value || "")).join("\n").split("\n")
    .map(line => line.trim())
    .filter(Boolean);
}

/**
 * A failed command's refusal, through commandFailureMessage: the adapter's words, how the command ended (timed out,
 * ended by a signal, its exit status) and what it said, as `reason` picks it (commandSaid by default). A command that
 * succeeded but answered what the adapter cannot use has no ending to name.
 * @param {string} message
 * @param {object | null | undefined} result runCommand's result
 * @param {(result: object) => string} [reason]
 */
function commandFailure(message, result, reason = commandSaid) {
  const record = result ?? {};
  return commandFailureMessage(message, {
    ...record,
    ...(record.ok === true ? { exitCode: undefined } : {}),
    outputEncoding: "utf8",
    stdout: "",
    stderr: reason(record)
  });
}

/**
 * A failed command's reason for a sentence of the adapter's own (a proof's reason, a Save line): what it said, as
 * `reason` picks it, after "timed out" or "ended by <signal>" when it was stopped.
 * @param {object | null | undefined} result runCommand's result
 * @param {(result: object) => string} [reason]
 */
function commandFailureReason(result, reason = commandSaid) {
  const record = result ?? {};
  const said = String(reason(record) || "").trim();
  const stopped = record.timedOut === true || String(record.signal || "").trim() ? commandFailureStatus(record) : "";
  return stopped ? `${stopped}${said ? `: ${said}` : ""}` : said;
}

export { commandFailure, commandFailureReason, commandLines, commandSaid, errorSummary, lastLinesSaid };
