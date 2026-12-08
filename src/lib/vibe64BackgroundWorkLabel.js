import { BACKGROUND_WORK_SHORT } from "@local/vibe64-terminals/shared/assistantWorkPlan";

/**
 * The one working label for any work a session waits on in the background: a turn whose reply is written while
 * commands it started still run (the turn is still open: it can continue when they finish, and Stop ends it), or the
 * plan's full test suite, which runs with no turn. Its words are BACKGROUND_WORK_SHORT's, the short form tight places
 * show.
 * @param {number} [count] how many background commands run, when the engine reports it
 * @param {string} [detail] what runs, when known: "the full test suite, part 2 of 9"
 */
function backgroundWorkLabel(count = 0, detail = "") {
  if (detail) return `Still working · ${BACKGROUND_WORK_SHORT.toLowerCase()} (${detail})…`;
  return count > 0
    ? `Still working · waiting on ${count} background ${count === 1 ? "command" : "commands"}…`
    : `Still working · ${BACKGROUND_WORK_SHORT.toLowerCase()}…`;
}

export { BACKGROUND_WORK_SHORT, backgroundWorkLabel };
