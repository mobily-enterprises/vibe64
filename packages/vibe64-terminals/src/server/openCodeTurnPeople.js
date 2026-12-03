import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

// The person behind each recent OpenCode turn, which the editor writes when it sends the turn's message, in the
// session's trusted records (Core's trustedSessionRecords.js), so a turn restored after a restart acts as that person.
// The turn's run record names a person too, but JSKIT's monitor writes it in the session's own folder, where the
// session's AI can write as the editor's own account, so a restored turn never takes its person from there.
const OPENCODE_TURN_PEOPLE_METADATA = "opencode_turn_people";
const KEPT_TURNS = 50;

function parseTurns(raw) {
  try {
    const value = JSON.parse(raw || "null");
    return value?.schemaVersion === 1 && Array.isArray(value.turns) ? value.turns : [];
  } catch {
    return [];
  }
}

/** The fields of a person a turn keeps. @param {object | null} person */
function turnPerson(person) {
  if (!person || typeof person !== "object") return null;
  return Object.fromEntries(["id", "username", "role"].filter((key) => person[key] !== undefined).map((key) => [key, person[key]]));
}

/**
 * The person the editor recorded for the OpenCode turn turnId: { found, submittedBy }.
 * @param {object} metadata the session's metadata
 * @param {string} turnId
 */
function openCodeTurnPerson(metadata = {}, turnId = "") {
  const entry = parseTurns(metadata[OPENCODE_TURN_PEOPLE_METADATA]).find((turn) => turn?.turnId === normalizeText(turnId));
  return entry ? { found: true, submittedBy: turnPerson(entry.submittedBy) } : { found: false, submittedBy: null };
}

/**
 * Records the person who sent the OpenCode turn turnId, as the editor sends its message.
 * @param {{ mutateSession: Function, readMetadataValue: Function, writeMetadataValue: Function }} store
 * @param {string} sessionId
 * @param {string} turnId
 * @param {object | null} person
 */
async function recordOpenCodeTurnPerson(store, sessionId, turnId, person) {
  const id = normalizeText(turnId);
  if (!id) return;
  await store.mutateSession(sessionId, async () => {
    const turns = parseTurns(await store.readMetadataValue(sessionId, OPENCODE_TURN_PEOPLE_METADATA))
      .filter((turn) => turn?.turnId !== id);
    turns.push({ turnId: id, submittedBy: turnPerson(person) });
    const record = JSON.stringify({ schemaVersion: 1, turns: turns.slice(-KEPT_TURNS) });
    await store.writeMetadataValue(sessionId, OPENCODE_TURN_PEOPLE_METADATA, record);
  });
}

export { OPENCODE_TURN_PEOPLE_METADATA, openCodeTurnPerson, recordOpenCodeTurnPerson };
