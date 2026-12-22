import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */

/**
 * The system turn a session's chat already has for `messageId`, or none: found by its id; a notice in a hidden turn is
 * looked for again among the visible ones, newest first, since only a historical rewind leaves one.
 * @param {object} transaction the chat's conversation write
 * @param {string} messageId
 */
async function systemTurnWithId(transaction, messageId) {
  const turnId = await transaction.findMessageTurnId(messageId);
  if (turnId) {
    const candidate = await transaction.readTurn(turnId);
    return candidate?.system?.messageId === messageId ? candidate : undefined;
  }
  if (!await transaction.hasMessage(messageId)) return undefined;
  for (const id of (await transaction.listTurnIds()).reverse()) {
    const candidate = await transaction.readTurn(id);
    if (candidate?.system?.messageId === messageId) return candidate;
  }
  return undefined;
}

/**
 * Writes one line of Vibe64's, a system turn, in a session's chat, which may be another session's than the one at work
 * (a project message's receipt in its sender's chat, a plan queued in another session): in that session's project, as
 * `vibe64User`, once per `messageId`. `compose` gets the turn the chat has for it already, if any, and returns the line
 * (`text`, its `turnMetadata`) or null to leave the chat as it is; it may throw, writing nothing. A line written again
 * replaces the earlier one in its own turn and keeps its time. Open chats get the turn (`reason`); a publish that fails
 * goes to `onPublishFailure`, since the line is written.
 * @param {{ project: ProjectService, publish: PublishSessionChanged }} dependencies
 * @param {{ projectSlug: string, sessionId: string, messageId: string, reason: string, vibe64User: object | null,
 *   onPublishFailure?: (error: Error) => void }} target
 * @param {(previous: object | undefined) => Promise<{ text: string, turnMetadata?: object } | null> | { text: string,
 *   turnMetadata?: object } | null} compose
 * @returns {Promise<object | null>} the turn written, or null
 */
async function writeSessionSystemTurn({ project, publish }, target, compose) {
  const { projectSlug, sessionId, messageId, reason, vibe64User, onPublishFailure = doNothing } = target;
  return project.runInProjectContext(projectSlug, async () => {
    const store = await project.createSessionStore({ sessionId });
    const turn = await store.conversationStorage.write(sessionId, async (transaction) => {
      const previous = await systemTurnWithId(transaction, messageId);
      const line = await compose(previous);
      if (!line) return null;
      const id = previous?.turnId || await transaction.nextTurnId();
      await transaction.appendMessage(id, {
        role: "system",
        messageId,
        at: previous?.system?.at || new Date().toISOString(),
        text: line.text,
        ...(line.turnMetadata ? { turnMetadata: line.turnMetadata } : {})
      });
      return transaction.readTurn(id);
    });
    if (turn) {
      await publish(sessionId, { reason, payload: { conversationLogPatch: { type: "upsert-turn", turn } } }).catch(onPublishFailure);
    }
    return turn;
  }, { vibe64User });
}

export { writeSessionSystemTurn };
