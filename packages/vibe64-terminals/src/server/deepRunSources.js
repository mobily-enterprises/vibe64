// What a session's deep run is checked against (deepRunCoverage's DeepRunSources): its source and connected copies,
// the session's read coverage, which says what its agents received, and what the person asked for in the running
// request, what a Review run leaves out, and the session's own changes its plan's Review and Deslop reviewed.
import path from "node:path";
import { listGenesisPasses, listGenesisProjectChanges, listGenesisProjectTests } from "@local/vibe64-genesis/server";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionReadCoverage, sessionTranscripts } from "./readCoverage/sessionReadCoverage.js";
import { listSessionPasses } from "./planPasses.js";
import { planReviewedCommits } from "./afterPlanBase.js";

/**
 * Whether `request` is one of the Review pass's deep runs, as Genesis words them: a run it offers (the whole app, or
 * since its last completed run), or its deep run over the changes since a base commit, `scope`'s.
 * @param {{ runs?: { request: string }[], sinceBase?: { deep?: string } } | undefined} review Genesis's Review pass
 * @param {string} request the plan's `Deep run:` request
 * @param {{ kind: string, commit?: string }} scope
 */
function isReviewRun(review, request, scope) {
  if (!review) return false;
  const asked = sameRun(request);
  if ((review.runs || []).some((run) => sameRun(run.request) === asked)) return true;
  const sinceBase = review.sinceBase?.deep;
  return scope.kind === "since" && typeof sinceBase === "string" && sameRun(sinceBase.replace("{base}", scope.commit)) === asked;
}

/**
 * A run's request as one run reads it, whichever Genesis worded it: before 1.10.63 a deep run said "deeply" ("Review the
 * whole app deeply.", "Review deeply: the changes since base commit …"), since then it doesn't ("Review the whole app.",
 * "Review: the changes since commit …"), and a plan started with the earlier words still runs (Genesis, 21 Dec 2026).
 * @param {string} request
 */
const sameRun = (request) => String(request).toLowerCase().replace(/ deeply(?=[.:])/gu, "").replace(/ since base commit /gu, " since commit ");

/** Whether the plan's request is a run of the session's Review pass, as Genesis lists the session's passes. */
async function sessionReviewRun(listPasses, session, request, scope) {
  const { passes } = await listSessionPasses(listPasses, session);
  return isReviewRun(passes.find((pass) => pass.id === "review"), request, scope);
}

/**
 * What a deep run's inventory leaves out: for the Review pass, the files each repository declares as tests (Genesis
 * 1.10.54 judges tests in the Test pass and leaves them out of Review's deep inventory), each connected copy's under its
 * own `../connected/<name>/` prefix; nothing for any other pass's run, and nothing a repository does not declare.
 * @param {{ session: { metadata?: Record<string, string> }, request: string, scope: { kind: string, commit?: string },
 *   listPasses?: typeof listGenesisPasses, listTests?: typeof listGenesisProjectTests }} run
 * @returns {Promise<string[]>}
 */
async function deepRunLeavesOut({ session, request, scope, listPasses = listGenesisPasses, listTests = listGenesisProjectTests }) {
  // The session's passes as every listing of them reads them (planPasses.js), its connected copies included.
  if (!await sessionReviewRun(listPasses, session, request, scope)) return [];
  const sourceRoot = sessionSourcePath(session);
  const connectedRoots = sessionConnectedRoots(session);
  const leftOut = [];
  for (const root of [sourceRoot, ...connectedRoots]) {
    const prefix = root === sourceRoot ? "" : path.relative(sourceRoot, root).split(path.sep).join("/");
    const { files } = await listTests({ projectRoot: root, rootMode: "directory" });
    for (const file of files) leftOut.push(prefix ? path.posix.join(prefix, file) : file);
  }
  return leftOut;
}

/**
 * What a deep run since a commit reads: Genesis's list of the changed ranges in the session's source since its commit,
 * the review's without the project's declared test files, as Genesis lists the review's.
 * @param {{ session: { metadata?: Record<string, string> }, request: string, scope: { kind: string, commit?: string },
 *   listPasses?: typeof listGenesisPasses, listChanges?: typeof listGenesisProjectChanges }} run
 */
async function deepRunChanges({ session, request, scope, listPasses = listGenesisPasses, listChanges = listGenesisProjectChanges }) {
  const review = await sessionReviewRun(listPasses, session, request, scope);
  return listChanges({ projectRoot: sessionSourcePath(session), since: scope.commit, pass: review ? "review" : null });
}

/**
 * @param {{ metadata?: Record<string, string> }} session the session, with its metadata
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} homes where Claude Code and Codex keep conversations
 * @param {string} sessionRoot the session's own state folder
 * @param {object | null} [request] the running routing request, whose message names the run the person asked for
 * @returns {import("./deepRunCoverage.js").DeepRunSources}
 */
function deepRunSources(session, homes, sessionRoot, request = null) {
  const sourceRoot = sessionSourcePath(session);
  const connectedRoots = sessionConnectedRoots(session);
  return {
    sourceRoot,
    connectedRoots,
    leavesOut: (request, scope) => deepRunLeavesOut({ session, request, scope }),
    changes: (request, scope) => deepRunChanges({ session, request, scope }),
    requestText: [request?.input?.displayMessage, request?.input?.message, ...(request?.steering || []).map((entry) => entry?.text)]
      .filter((text) => typeof text === "string").join("\n"),
    transcripts: () => sessionTranscripts(session, homes),
    reviewed: planReviewedCommits(session),
    coverage: sessionReadCoverage({ session, sessionRoot, homes })
  };
}

export { deepRunChanges, deepRunLeavesOut, deepRunSources };
