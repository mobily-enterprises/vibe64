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

export { NO_SESSION_CHECKS, VIBE64_SESSION_CHECKS_KEY };
