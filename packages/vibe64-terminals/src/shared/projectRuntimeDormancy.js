// When an open project with no activity is closed, and the reason its close carries: the server's dormancy sweep
// closes by them, and Preview names an idle close by them.

const PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS = 30 * 60 * 1000;
const PROJECT_RUNTIME_IDLE_TIMEOUT_REASON = "idle-timeout";

export { PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS, PROJECT_RUNTIME_IDLE_TIMEOUT_REASON };
