// The tree a test-data output target was started on, so it never serves a build older than the session's tree. A
// declared test target serves what its Run step built when it started (JSKIT's browser-test server builds, then serves
// that build), so a browser check, or an agent's own look, through a target still running from before the tree changed
// would pass or fail on code that isn't the tree being checked. Each start of such a target records its tree
// (launchTreeOf: the commit, and the tree's identity as a check's key has it, planItemChecks.js's treeIdentity: HEAD's
// tree, each working change and untracked file by its content, the connected copies and the installed dependencies).
// Every managed start of one goes through testTargetTreePlan, the one place that compares the running target's record
// with the tree now, decides (reuse it, or start it again when they differ, or when either can't be read) and says what
// it did and why (`targetTree`, which a browser-test run prints whichever path started or reused its target). A
// development target is the person's Preview, whose dev server takes the tree's changes in place: it is reused as it is.
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { commitNamed } from "./afterPlanBase.js";
import { treeIdentity } from "./planItemChecks.js";
import { launchTerminalIsRunning } from "./launchPreviewReadiness.js";
import { findOutputTarget } from "./outputTargetLaunchContext.js";

/**
 * The session's tree now: its identity ("" when it can't be read) and its HEAD commit ("" before the first one).
 * @param {object} session
 * @returns {Promise<{ id: string, commit: string }>}
 */
async function launchTreeOf(session) {
  const [id, commit] = await Promise.all([
    treeIdentity(session).catch(() => null),
    commitNamed(sessionSourcePath(session), "HEAD").catch(() => "")
  ]);
  return { id: id || "", commit };
}

/**
 * The managed launch plan, held to the session's tree when it starts or reuses a test-data target: a plan reusing such
 * a target started on another tree than the session's now (or either unreadable) becomes a restart on the current
 * tree. Every such start answers `targetTree`, what it did (`reused`, `restarted` or `started`), why a restart, what the
 * running target served and the tree now, which the start records as the new target's tree and a browser-test run
 * prints (targetTreeNote). Only a start someone asks for or a browser-test run's own is held to the tree: never an
 * automatic one, a run's restore of the Preview, or a start while another's run owns it, which take the plan as it is.
 * @param {object} launchPlan managedPreviewLaunchPlan's answer
 * @param {{ input: object, outputTargets: object[], previewStatus?: object, session: object, testRun?: object }} start
 */
async function testTargetTreePlan(launchPlan, { input, outputTargets, previewStatus, session, testRun }) {
  const ownRun = Boolean(testRun) && input.previewTestRun === testRun && !testRun.restoring;
  const running = launchPlan.ready ? launchPlan.terminal : previewStatus?.activeTerminal;
  const outputTargetId = String((launchPlan.ready ? running?.metadata?.outputTargetId : launchPlan.outputTargetId) || "");
  if (launchPlan.error || input.automatic === true || (testRun && !ownRun) || (launchPlan.ready && !running?.id) ||
      findOutputTarget(outputTargets, outputTargetId)?.dataMode !== "test") return launchPlan;
  const now = await launchTreeOf(session);
  const servedBefore = running?.id && running.metadata?.outputTargetId === outputTargetId &&
    (launchPlan.ready || launchTerminalIsRunning(running));
  const started = running?.metadata?.launchTree;
  const served = servedBefore
    ? { commit: String(started?.commit || ""), id: String(started?.id || ""), startedAt: String(running.createdAt || "") }
    : null;
  const current = Boolean(served?.id) && served.id === now.id;
  // On the same tree, only a restart someone asks for, or a start with other parameters or app servers than the target
  // runs with, starts it again: never a browser-test run for itself.
  const reason = !current ? "tree" : input.restartPreview === true ? "asked" : "settings";
  const targetTree = !served ? { outputTargetId, action: "started", now }
    : launchPlan.ready && current ? { outputTargetId, action: "reused", now }
      : { outputTargetId, action: "restarted", reason, served, now };
  if (ownRun) testRun.targetTree = targetTree;
  if (targetTree.action === "reused" || !launchPlan.ready) return { ...launchPlan, targetTree };
  return { forceRestart: true, outputTargetId, ready: false, targetTree };
}

/** A tree as a run's line names it: its commit and its identity. */
function treeName({ commit, id }) {
  const commitName = commit ? `commit ${commit.slice(0, 12)}` : "no commit yet";
  return `${commitName}, tree ${id ? id.slice(0, 12) : "unreadable"}`;
}

/**
 * The line a browser-test run prints about its test target's tree (testTargetTreePlan): which tree it tests, and
 * whether its target was reused, started, or restarted and why.
 * @param {{ outputTargetId: string, action: string, reason?: string, served?: object, now: object }} targetTree
 */
function targetTreeNote({ outputTargetId, action, reason, served, now }) {
  const target = `Test target ${outputTargetId}`;
  if (action === "reused") return `${target} already serves the session's tree ${treeName(now)}: reused.\n`;
  if (action === "started") return `${target} started on the session's tree ${treeName(now)}.\n`;
  if (reason === "tree") {
    const old = served.id ? treeName(served) : "a tree Vibe64 did not record";
    return `${target} restarted: ${old} → ${treeName(now)}, the session's tree (it served the old one since ` +
      `${served.startedAt || "an unknown time"}).\n`;
  }
  const why = reason === "asked" ? "a restart was asked for" : "it ran with other parameters or app servers than this run asks";
  return `${target} restarted on the session's unchanged tree ${treeName(now)}: ${why}.\n`;
}

export { launchTreeOf, targetTreeNote, testTargetTreePlan };
