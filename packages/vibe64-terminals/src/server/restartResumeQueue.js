/** @typedef {import("./types.js").ServiceAssistant} ServiceAssistant */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */

import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { sessionWasWorking } from "./serviceTurnRecovery.js";

// How many resumes of work an earlier server left run at once.
const RESUMES_AT_ONCE = 2;

/**
 * The preparation of a session's assistant (`ensureAgentSession`) that restart recovery and the page's
 * `POST .../agent-session` both run. Preparing a session whose Main chat an earlier server left at work resumes its
 * turn, so after a restart such preparations take turns, two at a time, in the order they came: restart recovery
 * reaches its sessions in turn, and a browser that reconnects with many such sessions open asks for all of them at
 * once, which would otherwise start every one of their AIs in the same second beside recovery's. The session the page
 * has on screen (`onScreen`, or `putFirst` once it waits) goes before those waiting. Each still runs and answers its
 * caller (the page's answers "preparing" meanwhile, heldAgentSessionPreparation.js); one that fails ends its turn and
 * the next goes on. A session this server has sent since, or one not left at work, prepares at once.
 * @param {object} dependencies
 * @param {Pick<ServiceAssistant, "ensureAgentSession">} dependencies.assistant
 * @param {Pick<ServiceSessionAccess, "sessionContext">} dependencies.sessionAccess the session's read, without its source
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run
 * @returns {{ ensureAgentSession: ServiceAssistant["ensureAgentSession"], putFirst: (sessionId: string) => void }}
 */
function createRestartResumeQueue({ assistant, sessionAccess, serverRun }) {
  /** @type {{ sessionId: string, start: () => void }[]} */
  const waiting = [];
  let running = 0;

  function startNext() {
    while (running < RESUMES_AT_ONCE && waiting.length) {
      running += 1;
      waiting.shift().start();
    }
  }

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
    const prepare = () => assistant.ensureAgentSession(sessionId, options);
    if (!await leftAtWork(sessionId, options)) return prepare();
    return new Promise((resolve, reject) => {
      const turn = {
        sessionId,
        start: () => prepare().then(resolve, reject).finally(() => {
          running -= 1;
          startNext();
        })
      };
      if (options.onScreen === true) waiting.unshift(turn);
      else waiting.push(turn);
      startNext();
    });
  }

  /** The session the page now shows goes first among those waiting their turn. */
  function putFirst(sessionId) {
    const index = waiting.findIndex(turn => turn.sessionId === sessionId);
    if (index > 0) waiting.unshift(...waiting.splice(index, 1));
  }

  return Object.freeze({
    ensureAgentSession,
    putFirst
  });
}

export { createRestartResumeQueue };
