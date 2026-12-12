import { BACKGROUND_WORK_SHORT } from "@local/vibe64-terminals/shared/assistantWorkPlan";

/**
 * The one working label for any work a session waits on in the background: a turn whose reply is written while
 * commands it started still run (the turn is still open: it can continue when they finish, and Stop ends it), or the
 * plan's full test suite, which runs with no turn. Its words are BACKGROUND_WORK_SHORT's, the short form tight places
 * show.
 * @param {number} [count] how many background tasks run, when the engine reports it
 * @param {string} [detail] what runs, when known: "the full test suite, part 2 of 9"
 */
function backgroundWorkLabel(count = 0, detail = "") {
  if (detail) return `Still working · ${BACKGROUND_WORK_SHORT.toLowerCase()} (${detail})…`;
  return count > 0
    ? `Still working · waiting on ${count} background ${count === 1 ? "task" : "tasks"}…`
    : `Still working · ${BACKGROUND_WORK_SHORT.toLowerCase()}…`;
}

/**
 * The Main chat's working line while its AI turn waits on background tasks (public #64), in the noun its background
 * tasks icon and panel use: "waiting on 2 background tasks", or "waiting on background tasks" before it can count them.
 * @param {number} count how many background tasks run (backgroundTaskCount), 0 when not known
 */
function backgroundTasksLabel(count) {
  return count > 0 ? backgroundWorkLabel(count) : "Still working · waiting on background tasks…";
}

export { BACKGROUND_WORK_SHORT, backgroundTasksLabel, backgroundWorkLabel };
