function sessionArchiveOperation(session) {
  try {
    return JSON.parse(session?.metadata?.session_archive_operation || "null");
  } catch {
    return { status: "failed", error: "Session archive state could not be read." };
  }
}

// What a listed session's server metadata says about its archival. `archiving`
// is true while the server reports a running archive or an archived close that
// has not failed. A failed archive is also one the server refused before it
// began: `archiveError` is its saved reason. `archiveHalted`: it stopped after
// saving the session's recovery, so the session stays closed until Retry
// archive finishes it; `archiveSourceRemoved`: it had removed the files too.
function sessionArchiveState(session) {
  const operation = sessionArchiveOperation(session);
  const failed = operation?.status === "failed";
  const closing = session?.metadata?.session_closing_reason === "archived";
  return {
    archiveError: failed ? operation.error || "Archiving stopped without saying why." : "",
    archiveHalted: failed && closing,
    archiveSourceRemoved: failed && closing && (operation.sourceRemoved ?? operation.phase === "source") === true,
    archiving: !failed && (
      operation?.status === "running" ||
      session?.metadata?.session_closing_reason === "archived"
    ),
    operation
  };
}

/**
 * Report a problem's What went wrong for a stopped archive: the session, the saved reason, its code, the step and
 * the throwaway files it left.
 * @param {{ sessionId?: string, metadata?: object } | null} session
 */
function sessionArchiveReportNote(session) {
  const state = sessionArchiveState(session);
  const operation = state.operation || {};
  const leftover = session?.metadata?.session_temp_leftover;
  return [
    `Archiving session ${session?.sessionId || ""} stopped.`,
    `Error: ${state.archiveError}`,
    operation.code ? `Error code: ${operation.code}` : "",
    operation.phase ? `Step: ${operation.phase}` : "",
    state.archiveHalted ? `The session stays closed${state.archiveSourceRemoved ? "; its files were already removed" : ""}.` : "",
    leftover ? `Throwaway files left: ${leftover}` : ""
  ].filter(Boolean).join("\n");
}

export { sessionArchiveReportNote, sessionArchiveState };
