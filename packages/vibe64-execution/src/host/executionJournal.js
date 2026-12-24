// A read-only look at the journal for a session's log reader (a host's `vibe64-helper logs`): systemd's own records
// about some of this workspace's managed executions, with the kernel's out-of-memory and process-limit lines that name
// them, or the editor's own log events that carry one session's id. The caller (the editor) chooses which executions
// are the session's from its own records; this helper only makes sure each one is this workspace's managed execution
// unit and the editor's unit is the one the host's settings name, never a name the request carries. It never reads a
// unit's own output, which may hold anything a command printed.

import { spawnSync } from "node:child_process";
import process from "node:process";

import { helperSettings } from "./commandEnvironment.js";
import { managedExecutionUnitName } from "./executionIdentity.js";
import { resolveOwnerUser } from "./hostAccounts.js";

const JOURNAL_WINDOW_MAX_MS = 24 * 60 * 60 * 1000;
const JOURNAL_FUTURE_SLACK_MS = 60 * 1000;
const JOURNAL_LINES_MAX = 5000;
const JOURNAL_EXECUTIONS_MAX = 256;
const JOURNAL_TIMEOUT_MS = 5000;
const JOURNAL_BUFFER_BYTES = 8 * 1024 * 1024;
const MESSAGE_MAX_CHARACTERS = 2000;
// What one answer prints at most, so a busy window never floods the editor.
const ANSWER_MAX_BYTES = 512 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const UNIT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@_.:-]{0,250}\.service$/u;
// systemd's fields about a unit's run: its job, result, exit, and the resources it used.
const SYSTEMD_FIELDS = Object.freeze([
  "__REALTIME_TIMESTAMP", "UNIT", "MESSAGE", "MESSAGE_ID", "JOB_TYPE", "JOB_RESULT", "EXIT_CODE", "EXIT_STATUS",
  "CPU_USAGE_NSEC", "MEMORY_PEAK", "MEMORY_SWAP_PEAK", "TASKS_PEAK"
]);

function journalError(message) {
  return new Error(`Vibe64 exec helper ${message}`);
}

function journalWindow(payload, now) {
  const sinceMs = Number(payload.sinceMs);
  const untilMs = Number(payload.untilMs);
  if (!Number.isSafeInteger(sinceMs) || !Number.isSafeInteger(untilMs) || sinceMs < 0 || untilMs <= sinceMs) {
    throw journalError("rejected a journal window that is not a start before its end.");
  }
  if (untilMs - sinceMs > JOURNAL_WINDOW_MAX_MS) {
    throw journalError("reads at most 24 hours of the journal at once.");
  }
  if (untilMs > now + JOURNAL_FUTURE_SLACK_MS) {
    throw journalError("rejected a journal window that ends in the future.");
  }
  const maxLines = Number(payload.maxLines);
  if (!Number.isSafeInteger(maxLines) || maxLines < 1 || maxLines > JOURNAL_LINES_MAX) {
    throw journalError(`reads 1 to ${JOURNAL_LINES_MAX} journal lines.`);
  }
  return { sinceMs, untilMs, maxLines };
}

// --quiet keeps journalctl's warnings (a damaged journal file it skips) off stderr on a read that works, so stderr
// holds only an error.
function windowArgs({ sinceMs, untilMs, maxLines }) {
  return ["--no-pager", "--quiet", "--output=json", `--since=@${sinceMs / 1000}`, `--until=@${untilMs / 1000}`, `--lines=${maxLines + 1}`];
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * The journalctl calls one request makes, checked: which units of this workspace, or the editor's unit for one session.
 * @param {Record<string, unknown>} payload
 * @param {{ owner: { username: string }, settings: Record<string, string>, now: number }} context
 */
function executionJournalQueries(payload = {}, { owner, settings, now }) {
  const window = journalWindow(payload, now);
  const action = String(payload.action || "");
  if (action === "units") {
    const ids = payload.executionIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > JOURNAL_EXECUTIONS_MAX) {
      throw journalError(`reads the journal of 1 to ${JOURNAL_EXECUTIONS_MAX} managed executions.`);
    }
    if ("units" in payload || "unit" in payload) throw journalError("rejected a unit name: it reads executions by their id.");
    const units = [...new Set(ids.map((id) => managedExecutionUnitName(id, owner)))];
    // Messages systemd itself (PID 1) wrote about each unit: started, stopped, failed, its result and what it used.
    const matches = units.flatMap((unit, index) => [...(index ? ["+"] : []), "_PID=1", `UNIT=${unit}`]);
    const unitPattern = units.map(escapeRegex).join("|");
    return {
      action,
      units,
      window,
      calls: [
        { source: "systemd", args: [...windowArgs(window), `--output-fields=${SYSTEMD_FIELDS.join(",")}`, ...matches] },
        {
          source: "kernel",
          args: [
            "-k", ...windowArgs(window), "--output-fields=__REALTIME_TIMESTAMP,MESSAGE", "--case-sensitive=yes",
            `--grep=(oom-kill:|out of memory|fork rejected by pids controller).*(${unitPattern})`
          ]
        }
      ]
    };
  }
  if (action === "editor") {
    if ("unit" in payload || "units" in payload) throw journalError("rejected a unit name: the editor's unit is the host's.");
    const editorUnit = String(settings.VIBE64_EDITOR_UNIT || "").trim();
    if (!UNIT_NAME_PATTERN.test(editorUnit)) {
      throw journalError("has no editor unit in this host's settings (VIBE64_EDITOR_UNIT), so it reads no editor events.");
    }
    const sessionId = String(payload.sessionId || "");
    if (!SESSION_ID_PATTERN.test(sessionId)) throw journalError("rejected an invalid session id.");
    return {
      action,
      sessionId,
      units: [editorUnit],
      window,
      calls: [{
        source: "editor",
        args: [
          ...windowArgs(window), "--output-fields=__REALTIME_TIMESTAMP,MESSAGE", "--case-sensitive=yes",
          `--grep=${escapeRegex(sessionId)}`, "--unit", editorUnit
        ]
      }]
    };
  }
  throw journalError("rejected an unknown journal action.");
}

function shortMessage(text) {
  const message = String(text ?? "");
  return message.length > MESSAGE_MAX_CHARACTERS ? `${message.slice(0, MESSAGE_MAX_CHARACTERS)}…` : message;
}

/**
 * The entries of each call's JSON lines, oldest first: the editor's only when they are its JSON events for exactly the
 * session asked about, at most `maxLines` (the newest), and marked truncated when there were more, or when a call
 * filled journalctl's `--lines` (maxLines + 1), so older lines may be missing even when the helper dropped some it read.
 * @param {ReturnType<typeof executionJournalQueries>} query
 * @param {{ source: string, stdout: string }[]} outputs
 */
function executionJournalEntries(query, outputs) {
  const entries = [];
  let journalCut = false;
  for (const { source, stdout } of outputs) {
    const lines = String(stdout || "").split("\n").filter((line) => line.trim());
    if (lines.length > query.window.maxLines) journalCut = true;
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const at = Number(record.__REALTIME_TIMESTAMP) / 1000;
      if (!Number.isFinite(at)) continue;
      if (source === "editor") {
        let event;
        try {
          event = JSON.parse(String(record.MESSAGE || ""));
        } catch {
          continue;
        }
        if (!event || event.sessionId !== query.sessionId) continue;
        entries.push({ at: Math.floor(at), source, event });
        continue;
      }
      const fields = {};
      for (const name of SYSTEMD_FIELDS.slice(3)) if (record[name] !== undefined) fields[name] = String(record[name]);
      entries.push({
        at: Math.floor(at),
        source,
        ...(record.UNIT ? { unit: String(record.UNIT) } : {}),
        message: shortMessage(record.MESSAGE),
        ...(source === "systemd" ? { fields } : {})
      });
    }
  }
  entries.sort((a, b) => a.at - b.at);
  const totalSeen = entries.length;
  let kept = entries.slice(-query.window.maxLines);
  let truncated = journalCut || kept.length < totalSeen;
  const answer = () => ({ ok: true, action: query.action, units: query.units, entries: kept, truncated, totalSeen });
  while (kept.length && Buffer.byteLength(JSON.stringify(answer())) > ANSWER_MAX_BYTES) {
    kept = kept.slice(Math.ceil(kept.length / 10));
    truncated = true;
  }
  return answer();
}

function readJournal(args) {
  const result = spawnSync("journalctl", args, { encoding: "utf8", timeout: JOURNAL_TIMEOUT_MS, maxBuffer: JOURNAL_BUFFER_BYTES });
  // journalctl answers 1 when --grep finds nothing, and also on every error it reports: exit 1 is an empty read only
  // for a --grep call that printed no error (with --quiet, a warning never reaches stderr).
  const grepFoundNothing = result.status === 1 && args.some((arg) => arg.startsWith("--grep=")) && !String(result.stderr || "").trim();
  if (result.error || (result.status !== 0 && !grepFoundNothing)) {
    throw journalError(`could not read the journal: ${String(result.error?.message || result.stderr || "").trim().slice(0, 300)}`);
  }
  return String(result.stdout || "");
}

function handleExecutionJournalOperation(payload = {}, {
  owner = resolveOwnerUser(),
  settings = helperSettings(),
  now = Date.now(),
  read = readJournal,
  write = (text) => process.stdout.write(text)
} = {}) {
  const query = executionJournalQueries(payload, { owner, settings, now });
  const outputs = query.calls.map(({ source, args }) => ({ source, stdout: read(args) }));
  write(`${JSON.stringify(executionJournalEntries(query, outputs))}\n`);
}

export {
  executionJournalEntries,
  executionJournalQueries,
  handleExecutionJournalOperation,
  JOURNAL_WINDOW_MAX_MS
};
