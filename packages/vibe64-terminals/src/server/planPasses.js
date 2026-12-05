// The passes Genesis offers a session, and the requests Vibe64 sends for them: the plan's Review and Deslop over the
// plan's changes, and the ticked passes the person runs together from Passes. A pass never joins a plan: each run is
// an ordinary request of its own.
import { PLAN_REVIEW_PASSES } from "@local/vibe64-runtime/shared/assistantFinishing";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { afterPlanBase } from "./afterPlanBase.js";
import { failure } from "./assistantRoutingRequests.js";

// The runs Genesis offers for every pass, by their run id.
const RUN_SCOPES = Object.freeze({ whole: "whole app", "since-last": "since last completed", deep: "deep" });

/**
 * Genesis's passes for a session: over its source and its connected copies, the repositories its app is built from,
 * which a deep run is sized over and a run over the whole app covers. Every listing of a session's passes is this one.
 * A session's source is its clone's own root, so Genesis reads it without asking Git where the worktree is.
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @param {object} session
 */
function listSessionPasses(listPasses, session) {
  return listPasses({ projectRoot: sessionSourcePath(session), connectedRoots: sessionConnectedRoots(session), rootMode: "directory" });
}

/**
 * Genesis's requests for the plan's Review and Deslop: each pass's run over the changes since the session's after-plan
 * base (`sinceBase`, its `{base}` replaced), or over the whole app when the session's history names no base. A pass the
 * Genesis serving the project can't run has no request, and its reason instead.
 * @param {object} session
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @returns {Promise<{ base: string, review: string, deslop: string, problems: string[] }>}
 */
async function planReviewRequests(session, listPasses) {
  const [base, listing] = await Promise.all([afterPlanBase(session), listSessionPasses(listPasses, session)]);
  const requests = { base, review: "", deslop: "", problems: [] };
  for (const id of PLAN_REVIEW_PASSES) {
    const pass = listing.passes.find((entry) => entry.id === id);
    const template = base ? pass?.sinceBase?.request : "";
    const request = template ? template.replace("{base}", base) : pass?.runs?.find((run) => run.id === "whole")?.request || "";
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
  if (!Object.hasOwn(RUN_SCOPES, input.passRun)) throw notSent("Choose Whole app, Since last completed or Deep.", "vibe64_assistant_routing_pass_run_invalid");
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
  return ["Run these passes one after another, each to the end before the next, in this order:", ...requests].join("\n\n");
}

export {
  listSessionPasses,
  passesRunRequest,
  planReviewRequests
};
