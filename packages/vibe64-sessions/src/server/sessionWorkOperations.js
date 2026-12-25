import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

/**
 * The Save and Update operations this process is running: at most one of each
 * per session, by operation id. One editor serves every project, and a session
 * id is unique only within its project, so each session is kept under its
 * project's key (Core's projectSessionKey, of the current project).
 */
function createSessionWorkOperations() {
  const running = Object.freeze({ save: new Map(), update: new Map() });

  /**
   * @param {"save" | "update"} kind
   * @param {string} sessionId
   * @returns {string | undefined}
   */
  function runningOperationId(kind, sessionId) {
    return running[kind].get(projectSessionKey(sessionId));
  }

  /**
   * @param {"save" | "update"} kind
   * @param {string} sessionId
   * @param {string} operationId
   */
  function start(kind, sessionId, operationId) {
    running[kind].set(projectSessionKey(sessionId), operationId);
  }

  /**
   * Ends the operation unless a later one of its kind already replaced it.
   * @param {"save" | "update"} kind
   * @param {string} sessionId
   * @param {string} operationId
   */
  function finish(kind, sessionId, operationId) {
    const key = projectSessionKey(sessionId);
    if (running[kind].get(key) === operationId) {
      running[kind].delete(key);
    }
  }

  /** @param {string} sessionId */
  function isRunning(sessionId) {
    const key = projectSessionKey(sessionId);
    return running.save.has(key) || running.update.has(key);
  }

  return Object.freeze({
    operationId: runningOperationId,
    start,
    finish,
    isRunning
  });
}

export { createSessionWorkOperations };
