// When an open project with no activity is closed, and the reason its close carries: the server's dormancy sweep
// closes by them, and Preview names an idle close by them. What Preview says of a Preview that close put to sleep.

const PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS = 30 * 60 * 1000;
const PROJECT_RUNTIME_IDLE_TIMEOUT_REASON = "idle-timeout";
const PREVIEW_ASLEEP_MESSAGE = "Preview is asleep. It opens again when someone looks at it.";

export { PREVIEW_ASLEEP_MESSAGE, PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS, PROJECT_RUNTIME_IDLE_TIMEOUT_REASON };
