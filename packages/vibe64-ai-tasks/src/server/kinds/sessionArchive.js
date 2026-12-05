import { AppError } from "@jskit-ai/kernel/server/runtime";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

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
 * The archive's saved failure or refusal is the problem, with the session's state. A session the archive keeps closed
 * (it saved its recovery, and may have removed its files) has nowhere for an AI to work: Retry archive goes on.
 * @param {SessionsService} sessions
 * @param {{ sessionId: string }} context
 */
async function readArchiveProblem(sessions, { sessionId }) {
  const problem = await sessions.sessionArchiveProblem(sessionId);
  if (!problem) {
    throw new AppError(409, "This session's archive has not stopped, so there is nothing to fix.", { code: "vibe64_ai_task_no_problem" });
  }
  const { operation, state } = problem;
  // Past saving the session's recovery the archive keeps the session closed, and no AI works in a closing session.
  if (state.closing) {
    throw new AppError(
      409,
      state.sourcePresent
        ? "The archive already saved this session's recovery and keeps the session closed, so an AI can't work in it. Choose Retry archive: it goes on from there."
        : "The archive already removed this session's files, so an AI has nowhere to work in it. Choose Retry archive: it finishes from the session's saved recovery.",
      { code: "vibe64_ai_task_archive_session_closed" }
    );
  }
  const error = normalizeText(operation.error) || "The archive stopped without saying why.";
  const phase = PHASES[operation.phase] || normalizeText(operation.phase);
  const facts = [
    `Error: ${error}`,
    operation.code ? `Error code: ${operation.code}` : "",
    `Archive stopped while ${phase}.`,
    ...stateLines(state)
  ].filter(Boolean).join("\n");
  return {
    key: JSON.stringify(["session-archive", operation.code || "", error, operation.phase]),
    summary: error.split("\n")[0],
    details: facts,
    facts: { error, facts }
  };
}

function archiveBrief(problem) {
  return ["Archiving this session stopped.", problem.facts.facts, ARCHIVE_HANDOFF].join("\n\n");
}

function archiveContext() {
  return ARCHIVE_HANDOFF;
}

/**
 * Fix a stopped archive: the AI resolves what stops it, then Vibe64 checks what would still refuse it. The person's
 * Retry archive finishes it: archiving from inside the task would close the task's own chat.
 * @param {{ sessions: SessionsService }} dependencies
 * @returns {AiTaskKind}
 */
function createSessionArchiveKind({ sessions }) {
  /** @param {{ sessionId: string }} context */
  function readProblem(context) {
    return readArchiveProblem(sessions, context);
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
    context: archiveContext,
    steps: ["The AI resolves what stops the archive", "Vibe64 checks the archive can go on"],
    check: {
      by: "vibe64",
      label: "Checking the archive…",
      output: "",
      unstoppable: "Checking can't be interrupted. The task ends as soon as it finishes.",
      async run({ sessionId }) {
        const obstacle = await sessions.sessionArchiveObstacle(sessionId);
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
