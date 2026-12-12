/**
 * The background items a Main turn shows on its working line: each command or agent its engine runs beside the turn,
 * as the engine lists it (JSKIT's `tasks`, oldest first). The label is the engine's own description (Claude's one-line
 * reason, Codex's command), never more than 200 characters, and the list never more than 50 items.
 */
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

/**
 * Codex's Main turn snapshot with its background items, while it has any. JSKIT publishes Codex's turn snapshot and, apart from it, a
 * `background_tasks` diagnostic whenever its list of background commands changes. This keeps the last list for each
 * session and adds it to every turn snapshot published after it; a diagnostic that changes the list's ids or statuses
 * republishes the session's last turn snapshot with the new list, under a new session revision, as the page applies a
 * turn snapshot only with a newer one. Before any turn snapshot of this server, the list waits for the first.
 * @param {{ createStore: (sessionId: string) => Promise<{ mutateSession: Function }> | { mutateSession: Function } }} dependencies
 */
function createCodexBackgroundItems({ createStore }) {
  /** @type {Map<string, { agentSession?: object, items: ReturnType<typeof backgroundItemsFrom>, key: string }>} */
  const sessions = new Map();

  function withItems(agentSession, items) {
    return { ...agentSession, turn: { ...agentSession.turn, backgroundItems: items } };
  }

  /**
   * The application's copy of a Codex conversation event, or null when it changes nothing a page shows.
   * @param {string} sessionId
   * @param {Record<string, any>} event
   */
  async function applicationEvent(sessionId, event) {
    const shown = sessions.get(sessionId);
    if (event?.type === "diagnostic" && event.stage === "background_tasks") {
      const agentSession = shown?.agentSession;
      // Another thread's commands (a helper's) are not Main's.
      if (agentSession?.thread?.id && text(event.threadId) && text(event.threadId) !== agentSession.thread.id) return null;
      const items = backgroundItemsFrom(event.tasks);
      const key = backgroundItemsKey(items);
      if (shown?.key === key) return null;
      sessions.set(sessionId, { agentSession, items, key });
      if (!agentSession) return null;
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
    const items = shown?.items || [];
    if (!agentSession.turn.active && !items.length) sessions.delete(sessionId);
    else sessions.set(sessionId, { agentSession, items, key: shown?.key ?? backgroundItemsKey(items) });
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
    const shown = sessions.get(sessionId);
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
