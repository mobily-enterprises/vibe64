import { AppError } from "@jskit-ai/kernel/server/runtime";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { archiveDiskLines } from "@local/vibe64-sessions/server/sessionArchiveDisk";

/** @typedef {import("../types.js").AiTaskKind} AiTaskKind */
/** @typedef {import("../types.js").AiTaskCheckResult} AiTaskCheckResult */
/** @typedef {import("@local/vibe64-sessions/server/types").SessionsService} SessionsService */

const ARCHIVE_HANDOFF = [
  "Resolve only what stops this session's archive. Preserve the session's work: never remove or replace its source, " +
    "its connected copies or its saved files, and do not archive the session yourself. When the error names a " +
    "file or folder that cannot be read, written or removed, find out why and repair that, such as giving its owner " +
    "write permission back (chmod u+rwx). Something only the person can do, such as finishing or cancelling a renewal, " +
    "waiting for workspace preparation or a planned restart, or reconnecting an AI account a closing chat needs, " +
    "goes in your report, saying exactly what to choose.",
  "Return kind=complete with a factual report as soon as nothing you can change stops the archive. Vibe64 then " +
    "checks what would still refuse it and returns that to this same conversation; the person then chooses Retry " +
    "archive. Return kind=question only when you need the person's answer. Return kind=cannot only when this " +
    "cannot be resolved, and say why."
].join("\n");
// A session the archive keeps closed has no AI of its own: the task runs in another open session of the project and
// works on Vibe64's own state for the closed one, which only its record-keeping is left to finish.
const CLOSED_HANDOFF = [
  "The session whose archive stopped is closed: its recovery is saved, and its files may already be removed. You work " +
    "from another session of the same project. Only the archive's record-keeping is left: writing the closed session's " +
    "record and moving its folder from active to archived. Within Vibe64's own state you may repair what stops that: " +
    "permissions on Vibe64's own folders for the closed session (chmod u+rwx on what this account owns), a stray or " +
    "half-written file of its record, and disk space, which you may free only from Vibe64's own throwaway folders " +
    "(the throwaway files the archive recorded as left, and temporary folders v64s-* of sessions that are no longer " +
    "open). Never change another session's folders, any project source, the recovery record or anything you can't " +
    "name as Vibe64's own throwaway files, and do not archive the session yourself.",
  "Return kind=complete with a factual report as soon as nothing you can change stops the record-keeping. Vibe64 then " +
    "checks it on disk and returns anything still in the way to this same conversation; the person then chooses " +
    "Retry archive. When the cause is out of your reach (another account's files, a disk you can't free, a broken " +
    "filesystem), return kind=cannot and say exactly what it is and who can resolve it: the person can then send it " +
    "with Report a problem."
].join("\n");
const ARCHIVE_READY_MESSAGE = "Nothing stops the archive now. Choose Retry archive to finish it.";
const PHASES = Object.freeze({
  resources: "releasing the session's resources",
  source: "removing the session's files, after saving its recovery",
  stopping: "stopping the session's work"
});

/** The session's state the AI needs beside the error, one fact a line. */
function stateLines(state) {
  return [
    `Session status: ${state.status || "unknown"}${state.closing ? ", closing" : ""}`,
    `Session source (${state.sourcePath || "none recorded"}): ${state.sourcePresent ? "present" : "gone"}`,
    state.temporaryFolder ? `Session temporary folder: ${state.temporaryFolder}` : "",
    `Workspace preparation running: ${state.workspaceSetupRunning ? "yes" : "no"}`,
    `Unfinished renewal: ${state.unfinishedRenewal ? "yes" : "no"}`,
    `Chats still closing: ${state.closingChats}`
  ].filter(Boolean);
}

function archiveRetryMessage(diagnostic) {
  return [
    "Vibe64 checked the archive after your work, and something still stops it. Your changes remain. Resolve only that.",
    `Still stopping the archive:\n${diagnostic}`,
    ARCHIVE_HANDOFF
  ].join("\n\n");
}

/**
 * The archive's saved failure or refusal is the problem, with the session's state. `input.sessionId` names the
 * session whose archive stopped when it is not the one the task runs in: a session the archive keeps closed has no
 * AI of its own, so its task runs from another open session (the page picks it), and only for a closed one.
 * @param {SessionsService} sessions
 * @param {{ sessionId: string }} context
 * @param {{ sessionId?: string }} input
 */
async function readArchiveProblem(sessions, { sessionId }, input) {
  const targetSessionId = normalizeText(input?.sessionId) || sessionId;
  const elsewhere = targetSessionId !== sessionId;
  const problem = await sessions.sessionArchiveProblem(targetSessionId);
  if (!problem) {
    throw new AppError(409, "This session's archive has not stopped, so there is nothing to fix.", { code: "vibe64_ai_task_no_problem" });
  }
  const { disk, operation, state } = problem;
  if (state.closing !== elsewhere) {
    throw new AppError(
      409,
      elsewhere
        ? "That session is open: fix its archive with Fix it with AI in that session."
        : "The archive keeps this session closed, so its fix runs from another open session of the project. Choose Fix it with AI again; if no other session is open, start one with New session first.",
      { code: "vibe64_ai_task_archive_session_closed" }
    );
  }
  const error = normalizeText(operation.error) || "The archive stopped without saying why.";
  const phase = PHASES[operation.phase] || normalizeText(operation.phase);
  const facts = [
    elsewhere ? `Session whose archive stopped: ${targetSessionId} (closed). You work from session ${sessionId}.` : "",
    `Error: ${error}`,
    operation.code ? `Error code: ${operation.code}` : "",
    `Archive stopped while ${phase}.`,
    ...stateLines(state),
    ...disk ? archiveDiskLines(disk) : []
  ].filter(Boolean).join("\n");
  return {
    key: JSON.stringify(["session-archive", targetSessionId, operation.code || "", error, operation.phase]),
    summary: error.split("\n")[0],
    details: facts,
    facts: { closed: elsewhere, error, facts, targetSessionId }
  };
}

function archiveHandoff(problem) {
  return problem.facts.closed ? CLOSED_HANDOFF : ARCHIVE_HANDOFF;
}

function archiveBrief(problem) {
  return ["Archiving a session stopped.", problem.facts.facts, archiveHandoff(problem)].join("\n\n");
}

/**
 * Fix a stopped archive: the AI resolves what stops it, then Vibe64 checks what would still refuse it. The person's
 * Retry archive finishes it: archiving from inside the task would close the task's own chat.
 * @param {{ sessions: SessionsService }} dependencies
 * @returns {AiTaskKind}
 */
function createSessionArchiveKind({ sessions }) {
  /**
   * @param {{ sessionId: string }} context
   * @param {{ sessionId?: string }} input
   */
  function readProblem(context, input) {
    return readArchiveProblem(sessions, context, input);
  }

  return Object.freeze({
    id: "session-archive",
    title: "Fix the session's archive",
    noun: "fix",
    tray: "Fixing the archive…",
    routing: "fix",
    busy: "This session's archive is being fixed. Finish that first.",
    opening: "Fix what stops this session's archive.",
    problem: readProblem,
    brief: archiveBrief,
    context: archiveHandoff,
    steps: ["The AI resolves what stops the archive", "Vibe64 checks the archive can go on"],
    check: {
      by: "vibe64",
      label: "Checking the archive…",
      output: "",
      unstoppable: "Checking can't be interrupted. The task ends as soon as it finishes.",
      async run({ sessionId }, task) {
        const obstacle = await sessions.sessionArchiveObstacle(normalizeText(task?.problem?.facts?.targetSessionId) || sessionId);
        if (!obstacle) return { passed: true, message: ARCHIVE_READY_MESSAGE };
        return { passed: false, message: `The archive is still refused: ${obstacle}`, retryKey: obstacle, diagnostic: obstacle };
      },
      retry: {
        limit: 3,
        display: "Continue with what still stops the archive.",
        message: archiveRetryMessage
      }
    },
    done: ARCHIVE_READY_MESSAGE
  });
}

export { createSessionArchiveKind };
