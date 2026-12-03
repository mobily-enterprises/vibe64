// The words of a stopped turn, as JSKIT's assistant says them for every engine (its conversationStop): who or what
// stopped it, and when. A stop keeps who and when as fields ({ by, name?, at }); the server writes them with UTC times
// as an entry's text, and the chat writes them again from the fields with the viewer's own clock, so both read the
// same. A person is named by their display name only, never an email or an id: one without a name is "someone".

const TURN_STOP_KINDS = Object.freeze(["person", "application", "timeLimit", "shutdown"]);

/**
 * The stop's fields when they are a stop's, else null.
 * @param {unknown} stopped
 * @returns {{ by: string, name?: string, at: string } | null}
 */
function turnStopFields(stopped) {
  if (!stopped || typeof stopped !== "object" || !TURN_STOP_KINDS.includes(stopped.by)) return null;
  const at = typeof stopped.at === "string" && !Number.isNaN(Date.parse(stopped.at)) ? stopped.at : "";
  const name = stopped.by === "person" && typeof stopped.name === "string" ? stopped.name.replace(/\s+/gu, " ").trim() : "";
  return { by: stopped.by, ...(name ? { name } : {}), at };
}

/**
 * The stop's sentence, such as "Stopped by Ana at 14:03.", with its moment in the clock's words.
 * @param {{ by: string, name?: string, at?: string }} stopped
 * @param {(at: string) => string} [clock] a time's words, such as "14:03 UTC" or the viewer's "14:03"; none leaves it out
 * @returns {string}
 */
function turnStopSentence(stopped, clock) {
  const fields = turnStopFields(stopped);
  if (!fields) return "";
  const at = fields.at && clock ? clock(fields.at) : "";
  switch (fields.by) {
    case "person": return `Stopped by ${fields.name || "someone"}${at ? ` at ${at}` : ""}.`;
    case "application": return `Stopped by the application${at ? ` at ${at}` : ""}.`;
    case "shutdown": return `Stopped when the application shut down${at ? `, at ${at}` : ""}.`;
    default: return `The conversation request exceeded its time limit${at ? ` (at ${at})` : ""}.`;
  }
}

/**
 * A stopped turn's note in its chat (a Codex turn's outcome notice): the stop's sentence, and what remains.
 * @param {{ by: string, name?: string, at?: string }} stopped
 * @param {(at: string) => string} [clock]
 */
function turnStopNoticeText(stopped, clock) {
  return `${turnStopSentence(stopped, clock)} Saved file changes remain; send a message to continue.`;
}

export { TURN_STOP_KINDS, turnStopFields, turnStopNoticeText, turnStopSentence };
