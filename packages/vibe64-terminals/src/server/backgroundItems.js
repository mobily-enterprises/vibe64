/**
 * The background items a Main turn shows on its working line: each command or agent its engine runs beside the turn,
 * as the engine lists it (JSKIT's `tasks`, oldest first). The label is the engine's own description (Claude's one-line
 * reason, Codex's command), never more than 200 characters, and the list never more than 50 items.
 */
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

const LABEL_LIMIT = 200;
const LISTED_LIMIT = 50;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * @param {unknown} tasks the engine's open background tasks: `{ id, kind, description, startedAt, status }`
 * @returns {Array<{ id: string, kind: string, label: string, startedAt: string, status: "running" | "stopping" }>}
 */
function backgroundItemsFrom(tasks) {
  const items = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (items.length === LISTED_LIMIT) break;
    const id = text(task?.id);
    if (!id) continue;
    items.push({
      id,
      kind: text(task.kind),
      label: Array.from(text(task.description)).slice(0, LABEL_LIMIT).join(""),
      startedAt: text(task.startedAt),
      status: task.status === "stopping" ? "stopping" : "running"
    });
  }
  return items;
}

/**
 * What a republish follows: the items' ids and statuses, in order.
 * @param {ReturnType<typeof backgroundItemsFrom>} items
 */
function backgroundItemsKey(items) {
  return JSON.stringify(items.map(({ id, status }) => [id, status]));
}

/**
 * A session read's Main turn with the background items its working line last showed live, while that same turn is
 * active. Only live updates carry the list, and a page that reads the session again (after a stop of one item, say)
 * shows that read in place of the last published turn, so the read must carry the list too.
 * @param {Record<string, any> | null | undefined} turn the turn as the session's read has it
 * @param {({ turnId?: string } & Record<string, unknown>) | null | undefined} shown the turn the list was shown for, and
 *   the turn's fields that show it
 */
function withShownBackgroundItems(turn, shown) {
  if (!turn?.active || !shown?.turnId || shown.turnId !== turn.id) return turn;
  const { turnId: _turnId, ...fields } = shown;
  return { ...turn, ...fields };
}

const CODEX_BACKGROUND_ITEMS_REASON = "codex-background-items";
// How many sessions' lists wait for a turn snapshot at once: a session that closes after its Main turn ended with nothing
// listed gets no next snapshot, so its lists would otherwise stay for the server's lifetime.
const WAITING_SESSIONS_LIMIT = 64;

/**
 * Codex's Main turn snapshot with its background items, while it has any. JSKIT publishes Codex's turn snapshot and, apart from it, a
 * `background_tasks` diagnostic whenever its list of background commands changes. This keeps the last list for each
 * session and adds it to every turn snapshot published after it; a diagnostic that changes the list's ids or statuses
 * republishes the session's last turn snapshot with the new list, under a new session revision, as the page applies a
 * turn snapshot only with a newer one. Before a turn snapshot is held for the session (this server's first, or the
 * next after a Main turn ended with nothing listed), Main's thread is not known: each thread's list waits, and the
 * snapshot takes only its own thread's, as another thread's commands (a helper's) are not Main's. Lists wait for the
 * newest WAITING_SESSIONS_LIMIT sessions only. One editor serves every project, and a session's id is unique only within
 * its project: each session is kept under its project's key (sessionKey), as its conversation's namespace is, so
 * another project's session of the same id never gets its turn snapshot or its commands.
 * @param {{ createStore: (sessionId: string) => Promise<{ mutateSession: Function }> | { mutateSession: Function } }} dependencies
 */
function createCodexBackgroundItems({ createStore }) {
  /** @type {Map<string, { agentSession?: object, items: ReturnType<typeof backgroundItemsFrom>, key: string }>} */
  const sessions = new Map();
  /** @type {Map<string, Map<string, { items: ReturnType<typeof backgroundItemsFrom>, key: string }>>} */
  const waiting = new Map();
  const sessionKey = (sessionId) => projectSessionKey(sessionId);

  function withItems(agentSession, items) {
    return { ...agentSession, turn: { ...agentSession.turn, backgroundItems: items } };
  }

  /**
   * The list that waited for the session's turn snapshot of Main thread `threadId`: that thread's, or one that named no
   * thread; with no thread known, the last listed. The others are another thread's and are dropped.
   * @param {string} sessionId
   * @param {string} threadId
   */
  function waitingList(sessionId, threadId) {
    const lists = waiting.get(sessionKey(sessionId));
    if (!lists) return null;
    waiting.delete(sessionKey(sessionId));
    if (!threadId) return [...lists.values()].at(-1) || null;
    return lists.get(threadId) || lists.get("") || null;
  }

  /**
   * The application's copy of a Codex conversation event, or null when it changes nothing a page shows.
   * @param {string} sessionId
   * @param {Record<string, any>} event
   */
  async function applicationEvent(sessionId, event) {
    const shown = sessions.get(sessionKey(sessionId));
    if (event?.type === "diagnostic" && event.stage === "background_tasks") {
      const agentSession = shown?.agentSession;
      const threadId = text(event.threadId);
      // Another thread's commands (a helper's) are not Main's.
      if (agentSession?.thread?.id && threadId && threadId !== agentSession.thread.id) return null;
      const items = backgroundItemsFrom(event.tasks);
      const key = backgroundItemsKey(items);
      if (!agentSession) {
        const lists = waiting.get(sessionKey(sessionId)) || new Map();
        lists.delete(threadId);
        lists.set(threadId, { items, key });
        waiting.delete(sessionKey(sessionId));
        waiting.set(sessionKey(sessionId), lists);
        if (waiting.size > WAITING_SESSIONS_LIMIT) waiting.delete(waiting.keys().next().value);
        return null;
      }
      if (shown.key === key) return null;
      sessions.set(sessionKey(sessionId), { agentSession, items, key });
      let revision;
      try {
        const store = await createStore(sessionId);
        ({ revision } = await store.mutateSession(sessionId, async () => ({ sessionId })));
      } catch {
        // A session that can no longer change (archived, say) has no working line to update.
        return null;
      }
      return {
        reason: CODEX_BACKGROUND_ITEMS_REASON,
        session: { sessionId, revision },
        payload: { agentSession: withItems(agentSession, items) }
      };
    }
    const agentSession = event?.payload?.agentSession;
    if (!agentSession?.turn) return event;
    const listed = shown || waitingList(sessionId, text(agentSession.thread?.id));
    const items = listed?.items || [];
    if (!agentSession.turn.active && !items.length) sessions.delete(sessionKey(sessionId));
    else sessions.set(sessionKey(sessionId), { agentSession, items, key: listed?.key ?? backgroundItemsKey(items) });
    // With nothing listed the snapshot goes as Codex's publisher made it, the same event the conversation gets; a list
    // that emptied was already published empty by its diagnostic.
    if (!items.length) return event;
    return { ...event, payload: { ...event.payload, agentSession: withItems(agentSession, items) } };
  }

  /**
   * A session read's Main turn with the background commands last listed for it (withShownBackgroundItems).
   * @param {string} sessionId
   * @param {Record<string, any> | null | undefined} turn
   */
  function readTurn(sessionId, turn) {
    const shown = sessions.get(sessionKey(sessionId));
    // With nothing listed the read goes as it is, as the turn snapshot does.
    if (!shown?.items.length) return turn;
    return withShownBackgroundItems(turn, { turnId: shown.agentSession?.turn?.id, backgroundItems: shown.items });
  }

  return Object.freeze({
    applicationEvent,
    readTurn
  });
}

export {
  backgroundItemsFrom,
  backgroundItemsKey,
  createCodexBackgroundItems,
  withShownBackgroundItems
};
