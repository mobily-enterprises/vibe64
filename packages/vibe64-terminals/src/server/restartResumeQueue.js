/** @typedef {import("./types.js").ServiceAssistant} ServiceAssistant */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */

import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { sessionWasWorking } from "./serviceTurnRecovery.js";

// The one queue every resume of work an earlier server left takes its turn in.
const RESTART_RESUMES = "restart-resumes";

/**
 * The preparation of a session's assistant (`ensureAgentSession`) that restart recovery and the page's
 * `POST .../agent-session` both run. Preparing a session whose Main chat an earlier server left at work resumes its
 * turn, so after a restart such preparations go one at a time, in the order they came: restart recovery reaches its
 * sessions in turn, and a browser that reconnects with many such sessions open asks for all of them at once, which
 * would otherwise start every one of their AIs in the same second beside recovery's. Each still runs and answers its
 * caller (the page's answers "preparing" meanwhile, heldAgentSessionPreparation.js); one that fails ends its turn and
 * the next goes on. A session this server has sent since, or one not left at work, prepares at once.
 * @param {object} dependencies
 * @param {Pick<ServiceAssistant, "ensureAgentSession">} dependencies.assistant
 * @param {Pick<ServiceSessionAccess, "sessionContext">} dependencies.sessionAccess the session's read, without its source
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run
 * @returns {{ ensureAgentSession: ServiceAssistant["ensureAgentSession"], putFirst: (sessionId: string) => void }}
 */
function createRestartResumeQueue({ assistant, sessionAccess, serverRun }) {
  const queue = createKeyedQueue();

  /** Whether the session's Main chat was at work under an earlier server and is not yet resumed by this one. */
  async function leftAtWork(sessionId, options) {
    let session;
    try {
      ({ session } = await sessionAccess.sessionContext(sessionId, options));
    } catch {
      // A session that cannot be read has nothing to resume here: its preparation says why.
      return false;
    }
    const request = assistantRoutingRequestForDisplay(session.metadata || {});
    return sessionWasWorking(session) && (request?.serverRunId || "") !== serverRun.id;
  }

  async function ensureAgentSession(sessionId, options = {}) {
    if (!await leftAtWork(sessionId, options)) return assistant.ensureAgentSession(sessionId, options);
    return queue.run(RESTART_RESUMES, () => assistant.ensureAgentSession(sessionId, options));
  }

  /** Puts the session's waiting preparation first: not yet, so this does nothing. */
  function putFirst() {}

  return Object.freeze({
    ensureAgentSession,
    putFirst
  });
}

export { createRestartResumeQueue };
