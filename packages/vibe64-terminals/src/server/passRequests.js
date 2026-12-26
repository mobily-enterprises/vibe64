// A pass request: a routed request whose task is a Genesis pass (one pass, ticked passes, or a Master pass) runs with no
// plan (the owner, 26 Dec 2026: passes come out of plans). Genesis owns the pass procedure and its one copy of the run's
// state, in the editor's private folder (genesisPassRun.js); the request keeps only which run it drives (`passRun`),
// and Vibe64 reads where the run got from Genesis's `status`, never from the run's files.
import { vibe64Error } from "@local/vibe64-core/server/core";
// The host variables alone, without Genesis: the stopped-service state upgrade CLI reaches this module and runs without
// genesis-compiler.
import { GENESIS_PASS_HOST_ENV } from "@local/vibe64-genesis/server/passHost";

// The AI's way to a pass's state, which Genesis's prompts and refusals name (GENESIS_PASS_HOST_ENV).
const PASS_COMMAND = GENESIS_PASS_HOST_ENV.GENESIS_PASS_COMMAND;
// Who Vibe64's own ticks, fix results and Verification are recorded as.
const PASS_BY = "host:vibe64";
const PASS_STEPS = 6;

/**
 * The run a request drives, or null for a request that runs no pass: `{ pass, title, runId, startCommit, queueId,
 * master }`, from Genesis's answer to the run's start (passRunFrom). `master`: the run is an item of a queue that
 * verifies at its end (a Master pass), whose next item starts after this one's finish and save.
 * @param {object | null | undefined} state the routing request
 */
const passRunOf = (state) => (state?.passRun && typeof state.passRun.pass === "string" && state.passRun.pass ? state.passRun : null);

/** Whether a routing request runs a Genesis pass (passRunOf). @param {object | null | undefined} state */
const isPassRequest = (state) => Boolean(passRunOf(state));

/**
 * The request's `passRun` from Genesis's answer to `start` or `queue next` (`{ run, ... }`), or null when it started
 * nothing (`{ next: null }`).
 * @param {{ run?: { pass: string, title?: string, runId: string, startCommit: string, queueId?: string | null } }} answer
 * @param {{ master?: boolean }} [options]
 */
function passRunFrom(answer, { master = false } = {}) {
  const run = answer?.run;
  if (!run?.pass) return null;
  return {
    pass: run.pass,
    title: run.title || run.pass,
    runId: run.runId || "",
    startCommit: run.startCommit || "",
    queueId: run.queueId || null,
    master: Boolean(master)
  };
}

// The six steps' markers, in their order (pass-contract.md section 3).
const PASS_MARKERS = Object.freeze(["started", "read", "fixed", "reviewed", "verified", "finished"]);

/**
 * The markers that hold now, as a set of names, from the step Genesis's status names (`step.n`: the first that doesn't
 * hold; none once every one does). Genesis derives them on read (a marker holds only once every one before it does,
 * `reviewed` and `verified` only while their commit is HEAD, `fixed` only while no finding is open), so its `steps`,
 * the markers ever written, never say which hold.
 * @param {{ run?: object | null, step?: { n: number } | null } | null} status
 * @returns {Set<string>}
 */
function passMarkers(status) {
  if (!status?.run) return new Set();
  const n = Number.isSafeInteger(status.step?.n) ? status.step.n : PASS_MARKERS.length + 1;
  return new Set(PASS_MARKERS.slice(0, n - 1));
}

/**
 * The line a pass's turn resumes with: "Continue Security pass: step 3 of 6 (vibe64-helper pass status)".
 * @param {{ run?: { title?: string, pass?: string }, step?: { n: number } } | null} status
 * @param {{ title?: string, pass?: string } | null} [passRun] the request's run, when the status names none
 */
function passContinueLine(status, passRun = null) {
  const title = status?.run?.title || passRun?.title || status?.run?.pass || passRun?.pass || "the pass";
  const step = Number.isSafeInteger(status?.step?.n) ? `: step ${status.step.n} of ${PASS_STEPS}` : "";
  return `Continue ${title}${step} (${PASS_COMMAND} status).`;
}

const refuseNoPassRuns = async () => {
  throw vibe64Error("This editor runs no Genesis passes.", "vibe64_pass_runs_unavailable", { status: 409 });
};
/**
 * A routing that runs no Genesis passes (a temporary chat's, a test's): every call of the adapter's (genesisPassRun.js)
 * is refused, saying so, so no pass request starts there.
 */
const NO_PASS_RUNS = Object.freeze(Object.fromEntries([
  "stateDir", "start", "status", "tick", "add", "leaveOut", "fixAdd", "fixCheck", "fixDismiss", "step", "finish", "abandon",
  "queueAdd", "queueNext", "queue"
].map((name) => [name, refuseNoPassRuns])));

export { NO_PASS_RUNS, PASS_BY, PASS_COMMAND, PASS_STEPS, isPassRequest, passContinueLine, passMarkers, passRunFrom, passRunOf };
