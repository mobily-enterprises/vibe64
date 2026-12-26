// The passes Genesis offers a session, and the requests Vibe64 sends for the plan's Review and Deslop over the plan's
// changes. A pass never joins a plan: each run is a request of its own, with a Genesis run (assistantRoutingAdmission.js).
import { PLAN_REVIEW_PASSES } from "@local/vibe64-runtime/shared/assistantFinishing";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { afterPlanBase } from "./afterPlanBase.js";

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
 * Genesis serving the project can't run has no request, and its reason instead. A pass's run reviews its own changes:
 * `since`, the commit its run started from, is their base (passes out of plans, 26 Dec 2026).
 * @param {object} session
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @param {{ since?: string }} [options]
 * @returns {Promise<{ base: string, review: string, deslop: string, problems: string[] }>}
 */
async function planReviewRequests(session, listPasses, { since = "" } = {}) {
  const [base, listing] = await Promise.all([since || afterPlanBase(session), listSessionPasses(listPasses, session)]);
  const requests = { base, review: "", deslop: "", problems: [] };
  if (!base) {
    requests.problems.push(NO_PLAN_BASE);
    return requests;
  }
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

export {
  listSessionPasses,
  planReviewRequests
};
