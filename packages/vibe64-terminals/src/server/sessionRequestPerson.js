import { requestIsOpen } from "@local/vibe64-runtime/shared/assistantRequestState";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

/**
 * The session's routed request, as the editor alone keeps it (Core's trustedSessionRecords.js), or null.
 * @param {Pick<Vibe64SessionStore, "readMetadataValue">} store
 * @param {string} sessionId
 */
async function readSessionRequest(store, sessionId) {
  return JSON.parse(await store.readMetadataValue(sessionId, "assistant_routing_request") || "null");
}

/**
 * Whom a session's AI command acts for: the person who submitted the request the AI works on now, while it is open.
 * Never whoever's request prepared the session's commands, nor the submitter of a request that ended (a member's
 * message to a session the owner prepared, or an owner's finished request, would otherwise lend the AI the owner's
 * permissions). No request open, no person: a host's own checks then refuse what needs one. The one rule for every
 * agent command (vibe64-helper env, session, pages).
 * @param {object | null} request the session's routed request
 * @returns {object | null}
 */
const openRequestPerson = (request) => (requestIsOpen(request) ? request.submittedBy || null : null);

/**
 * openRequestPerson of the session's routed request, read for each command.
 * @param {Pick<Vibe64SessionStore, "readMetadataValue">} store
 * @param {string} sessionId
 */
async function sessionRequestPerson(store, sessionId) {
  return openRequestPerson(await readSessionRequest(store, sessionId));
}

/**
 * The username of the person who made the session, by its trusted record created_by (Core's trustedSessionRecords.js),
 * as the session view reads it (sessionViewResolver.js): "" when the session has none, or when its store keeps no
 * trusted records of its own (a runtime root with no private state, whose records sit in the session's own folder,
 * which the session's AI writes). A created_by the session writes in its own folder is never read.
 * @param {Pick<Vibe64SessionStore, "paths" | "readMetadataValue">} store
 * @param {string} sessionId
 */
async function readSessionMaker(store, sessionId) {
  if (!store.paths(sessionId).trustedRecordsRoot) return "";
  return toText(await store.readMetadataValue(sessionId, "created_by"));
}

export { openRequestPerson, readSessionMaker, readSessionRequest, sessionRequestPerson };
