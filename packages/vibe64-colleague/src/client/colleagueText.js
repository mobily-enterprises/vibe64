/**
 * The words Colleague's screen shows for states that its composables hold as data: what sits above the message box
 * when a turn, a product read or the connection failed, and how a previous conversation is named in the history list.
 */

// What a browser says when a request never reached the server: not a refusal, so it is not worth showing as one.
const TRANSPORT_FAILURE = /failed to fetch|networkerror|network request failed|network error|load failed|timed out|timeout|socket|offline|econn/iu;

/**
 * What the composer says about a failure, if anything. A turn's failure and a refused product read (the server's own
 * message, which a person can act on and retry) are shown as they are; "Reconnecting…" is only for a connection that
 * dropped. Nothing is shown for an error the conversation already shows itself.
 * @param {object} state
 * @param {string} state.turnError the turn's failure
 * @param {string} state.productError why the product read, a navigation acknowledgement or the focus update failed
 * @param {string} state.connectionError the product error, else the conversation runtime's
 * @param {string} state.conversationError the error the conversation itself already shows
 * @returns {{ kind: "turn" | "refused" | "reconnecting", text: string } | null}
 */
function composerNotice({ turnError = "", productError = "", connectionError = "", conversationError = "" }) {
  if (turnError && turnError !== conversationError) return { kind: "turn", text: turnError };
  if (productError && productError !== conversationError && !TRANSPORT_FAILURE.test(productError)) return { kind: "refused", text: productError };
  if (connectionError && connectionError !== conversationError) return { kind: "reconnecting", text: "Reconnecting…" };
  return null;
}

/**
 * One archived conversation's line in Previous conversations: when it ended in the person's own time zone, and how
 * many of its words stayed unconfirmed when there are any.
 * @param {{ archivedAt?: string, unconfirmedCount?: number }} item
 * @param {string | string[]} [locale] the person's locale (default: the browser's)
 */
function historyConversationLabel(item, locale) {
  const archived = new Date(item?.archivedAt || "");
  const when = Number.isNaN(archived.getTime()) ? "Earlier conversation"
    : archived.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  const count = Number(item?.unconfirmedCount) || 0;
  return count > 0 ? `${when} · ${count} unconfirmed ${count === 1 ? "message" : "messages"}` : when;
}

/** What Previous conversations says of a message whose delivery was never confirmed. */
const HISTORY_UNCONFIRMED_DELIVERY_NOTE = "One message in this conversation was never confirmed as delivered.";

export { composerNotice, historyConversationLabel, HISTORY_UNCONFIRMED_DELIVERY_NOTE };
