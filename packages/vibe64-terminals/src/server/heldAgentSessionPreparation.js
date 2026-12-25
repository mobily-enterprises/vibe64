import { createHeldWork } from "@local/vibe64-core/server/heldWork";
import { currentProjectRequestContext, currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";

// How long a preparation that ended after its "preparing" answer waits for the page's next repeat, which answers with
// it: the page repeats after waits of up to eight seconds, and up to thirty between its checks
// (useVibe64MountedSessionData.js).
const PREPARATION_HAND_OVER_MS = 60_000;

/**
 * The page's `POST .../agent-session`: `ensureAgentSession` as held work. The page prepares a session's assistant when
 * it opens it, and a cold one (its provider starting, or setup holding the session's write lock) can outlast the
 * hosted edge's minute, so the request answers within two seconds, as preparing while it goes on. A repeat joins it.
 * A preparation that ended after its "preparing" answer is handed to the next repeat of the same session and person,
 * once, within a minute (`handOverMs`): its result, or its error, which the page shows. 25 Dec 2026: preparations of
 * assistants already prepared took 2 to 3 seconds under load, each answered as preparing, and each repeat, a few
 * seconds later, started a new one, so the page showed "Loading assistant…" for 45 minutes. A repeat after that
 * prepares again, which an assistant already prepared answers at once. Turn recovery calls
 * `ensureAgentSession` itself and waits for it. The page says which session it has on screen (`onScreen`), which goes
 * first among those a restart left at work, also when its request joins a preparation still waiting its turn.
 * @param {object} dependencies
 * @param {(sessionId: string, options?: object) => Promise<object>} dependencies.ensureAgentSession
 * @param {(sessionId: string) => void} dependencies.putFirst restartResumeQueue.js
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createHeldAgentSessionPreparation({ ensureAgentSession, putFirst, logger }) {
  const held = createHeldWork({
    component: "vibe64.agent_session_prepare",
    logger,
    handOverMs: PREPARATION_HAND_OVER_MS
  });

  /**
   * @param {string} sessionId
   * @param {object} [options]
   */
  return async function prepareAgentSession(sessionId, options = {}) {
    const username = (currentProjectRequestContext()?.vibe64User || options.vibe64User)?.username || "";
    const key = [currentProjectScopeKey(), sessionId, username].join("\0");
    if (options.onScreen === true) putFirst(sessionId);
    const answer = await held.run(key, ({ stage }) => {
      stage("preparing");
      // The page never waits behind another operation's assistant lock to settle the routing (reconcile's skipWhenBusy).
      return ensureAgentSession(sessionId, { ...options, skipWhenBusy: true });
    });
    if (answer.settled) return answer.result;
    return { ok: true, preparing: true, sessionId, waitingFor: answer.waitingFor };
  };
}

export { createHeldAgentSessionPreparation };
