// The passes Genesis offers a session, and the requests Vibe64 sends for them: the plan's Review and Deslop over the
// plan's changes, and the ticked passes the person runs together from Passes. A pass never joins a plan: each run is
// an ordinary request of its own.
import { PLAN_REVIEW_PASSES } from "@local/vibe64-runtime/shared/assistantFinishing";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { afterPlanBase } from "./afterPlanBase.js";
import { failure } from "./assistantRoutingRequests.js";

// Inside a running Master pass, a pass plan's Review and Deslop is the pass run's own review of its changes, in Genesis's
// words (genesis-compiler prompts/pass-deep.txt, b6b315e), from the plan's base: no Review or Deslop pass of its own.
const masterPassReview = (base) => "The run's own changes are checked by one review: every change since the commit the " +
  `run started from, diff by diff. That commit is ${base}: start from git diff ${base}.`;
// The runs several passes take together, by Genesis's run id: the whole app, or the changes since each last completed.
const RUN_SCOPES = Object.freeze({ whole: "whole app", "since-last": "since last completed" });
// Passes' Read every file again (its whole run): a pass done before runs over what changed since its done commit,
// whatever its request says (passLedgerStart.js), so the person's choice to read every file is told to the AI, whose
// ledger start then counts from no commit (the owner's choice, 24 Dec 2026).
const EVERY_FILE = "Read every file again, as the person chose: start each pass's ledger with vibe64-helper pass start " +
  "--every-file, so it lists every file even where the pass was done before.";

/**
 * A Passes run's message as the AI receives it: with the line that has it read every file again when the person chose
 * Passes' whole run, as it is otherwise.
 * @param {string} message
 * @param {unknown} passRun the run Passes sent
 */
function passRunMessage(message, passRun) {
  return passRun === "whole" ? `${message}\n\n${EVERY_FILE}` : message;
}
// Why a plan with no recorded starting commit gets no Genesis request for its Review and Deslop.
const NO_PLAN_BASE = "This plan has no recorded starting commit, so Vibe64 sends no Genesis request for its Review and " +
  "Deslop: run neither pass over the whole app, and say in your final reply that the plan had no starting commit.";

/**
 * Genesis's passes for a session: over its source and its connected copies, the repositories its app is built from,
 * which Genesis sizes a pass's whole-app run over and that run covers. Every listing of a session's passes is this one.
 * A session's source is its clone's own root, so Genesis reads it without asking Git where the worktree is.
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @param {object} session
 */
function listSessionPasses(listPasses, session) {
  return listPasses({ projectRoot: sessionSourcePath(session), connectedRoots: sessionConnectedRoots(session), rootMode: "directory" });
}

/**
 * Genesis's requests for the plan's Review and Deslop: each pass's run over the changes since the session's after-plan
 * base (`sinceBase`, its `{base}` replaced), which Genesis never records. Never a pass's own whole-app run, which reads
 * every file and records the pass: a session whose history names no base gets no request, and says why. A pass the
 * Genesis serving the project can't run has no request, and its reason instead. Inside a running Master pass
 * (`masterPass`), the one request is Genesis's review of the run's changes, diff by diff, since that base, and no Deslop.
 * @param {object} session
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @param {{ masterPass?: boolean }} [options]
 * @returns {Promise<{ base: string, review: string, deslop: string, problems: string[] }>}
 */
async function planReviewRequests(session, listPasses, { masterPass = false } = {}) {
  const [base, listing] = await Promise.all([afterPlanBase(session), masterPass ? null : listSessionPasses(listPasses, session)]);
  const requests = { base, review: "", deslop: "", problems: [] };
  if (!base) {
    requests.problems.push(NO_PLAN_BASE);
    return requests;
  }
  if (masterPass) return { ...requests, review: masterPassReview(base) };
  for (const id of PLAN_REVIEW_PASSES) {
    const pass = listing.passes.find((entry) => entry.id === id);
    const request = pass?.sinceBase?.request?.replace("{base}", base) || "";
    if (!pass || pass.unavailable || !request) {
      requests.problems.push(`${pass?.title || id} can't run here${pass?.unavailable ? `: ${pass.unavailable}` : "."}`);
      continue;
    }
    requests[id] = request;
  }
  return requests;
}

/**
 * The request several ticked passes run as, one after another in one request: Genesis's request for each pass's chosen
 * run, in Genesis's order (its Master pass order). Refused, unsent, for a pass it doesn't list or can't run, and for a
 * run a pass doesn't offer.
 * @param {{ passes: unknown, passRun: unknown }} input the Passes list's fields
 * @param {{ passes: object[], master?: { passes?: string[] } }} listing
 * @returns {string} the message
 */
function passesRunRequest(input, listing) {
  const notSent = (message, code) => Object.assign(failure(message, code), { delivery: "not-sent" });
  if (!Array.isArray(input.passes) || !input.passes.length || input.passes.some((id) => typeof id !== "string")) {
    throw notSent("Tick the passes to run.", "vibe64_assistant_routing_passes_invalid");
  }
  if (!Object.hasOwn(RUN_SCOPES, input.passRun)) throw notSent("Choose Whole app or Since last completed.", "vibe64_assistant_routing_pass_run_invalid");
  const order = listing.master?.passes || [];
  const passes = [...new Set(input.passes)].map((id) => {
    const pass = listing.passes.find((entry) => entry.id === id);
    if (!pass) throw notSent("That pass is not available in this project. Open Passes to choose one.", "vibe64_assistant_routing_pass_unknown");
    if (pass.unavailable) throw notSent(pass.unavailable, "vibe64_assistant_routing_pass_unavailable");
    return pass;
  }).sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
  const requests = passes.map((pass) => {
    // A pass that never completed has no run since its last one: it reads the whole app.
    const run = pass.runs.find((entry) => entry.id === input.passRun) ||
      (input.passRun === "since-last" ? pass.runs.find((entry) => entry.id === "whole") : null);
    if (!run) throw notSent(`${pass.title} has no ${RUN_SCOPES[input.passRun]} run.`, "vibe64_assistant_routing_pass_run_unavailable");
    return run.request;
  });
  return passRunMessage(["Run these passes one after another, each to the end before the next, in this order:", ...requests]
    .join("\n\n"), input.passRun);
}

export {
  listSessionPasses,
  passRunMessage,
  passesRunRequest,
  planReviewRequests
};
