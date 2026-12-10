import { defineComponent } from "vue";

// An embedding application may show a session's running checks in its chat. It
// provides a component that receives `projectSlug`, `sessionId` and `iconTarget`,
// the selector of where the chat shows the host's icon (beside the plan line's
// actions, else in the message box's icon row, after the chat mode button), and shows that
// session's running checks; public Vibe64 provides none. Public renders it once,
// above the plan line.
const VIBE64_SESSION_CHECKS_KEY = Symbol("vibe64-session-checks");

/** What an application without session checks supplies: a component that renders nothing. */
const NO_SESSION_CHECKS = defineComponent({
  name: "Vibe64NoSessionChecks",
  render: () => null
});

/**
 * The id of the plan line's place for the host's icon: a stopped plan's row and a running plan's actions are two
 * places, each its own id, so the icon target changes when the line changes from one to the other and the host's
 * Teleport, keyed by its target, moves into the new place. With one id for both, a Retry made the new place under the
 * old id and the icon stayed in the removed one, gone until a reload (10 Dec 2026, the owner: "THIS HAS HAPPENED BEFORE,
 * and a reload fixes it").
 * @param {string} baseId the chat's own id for the plan line's place
 * @param {{ stopped?: boolean } | null} step the next step the plan line shows
 */
function planChecksPlace(baseId, step) {
  return step?.stopped ? `${baseId}-stopped` : baseId;
}

export { NO_SESSION_CHECKS, VIBE64_SESSION_CHECKS_KEY, planChecksPlace };
