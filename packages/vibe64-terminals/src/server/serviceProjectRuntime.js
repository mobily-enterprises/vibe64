import { closeTerminalSessionsForCwdRoot } from "@local/vibe64-execution/server/terminalSessions";
import { currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";
import {
  clearProjectRuntimeOpenState,
  readProjectRuntimeOpenState,
  touchProjectRuntimeOpenState,
  writeProjectRuntimeOpenState
} from "@local/vibe64-core/server/projectRuntimeOpenState";
import {
  vibe64SessionDebugDurationMs,
  vibe64SessionDebugError,
  vibe64SessionDebugLog
} from "@local/vibe64-runtime/server/sessionDebugLog";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { VIBE64_SESSION_STATUS, vibe64SessionStatusIsOpen } from "@local/vibe64-runtime/server/sessionRecordRules";
import { planChecking } from "./assistantWorkPlan.js";
import { passChecking } from "./passCheckState.js";
import { previewSleepState } from "./outputTargetMetadata.js";
import {
  forgetSleepingPreviews,
  isUnreadableSleepingPreviewsRecord,
  readSleepingPreviews,
  replaceUnreadableSleepingPreviews
} from "./previewSleepRecord.js";
import { PROJECT_RUNTIME_IDLE_TIMEOUT_REASON, projectRuntimeDormancyState } from "./projectRuntimeDormancy.js";
import { openProjectRuntimeRecords } from "./serviceSessionAccess.js";
import { sessionRecordId } from "./serviceSessionRecords.js";
import { closeProjectScopedTerminalNamespaces } from "./serviceSessionTerminals.js";
import { sessionHasActiveAiTask } from "./temporaryConversationRules.js";

/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {ReturnType<typeof import("./serviceSessionTerminals.js").createServiceSessionTerminals>} ServiceSessionTerminals */
/** @typedef {import("./types.js").ServiceGoals} ServiceGoals */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").ProjectRuntimeChangedPublisher} ProjectRuntimeChangedPublisher */
/** @typedef {import("./types.js").ProjectServices} ProjectServices */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AgentPreviewCommandService} AgentPreviewCommandService */
/** @typedef {import("./types.js").OutputTargetTerminalController} OutputTargetTerminalController */

const PROJECT_RUNTIME_MARKER_MISSING_REASON = "project-runtime-marker-missing";
const PROJECT_RUNTIME_START_OPEN_REASON = "output-start";

/** A caught failure's message, or `fallback` when it has none. */
function failureMessage(error, fallback) {
  return error instanceof Error ? error.message : String(error || fallback);
}

/**
 * The public origin an open session's Preview sleeps at, from its record, or "".
 * @param {{ metadata?: Record<string, string>, status?: string }} session
 */
function sleepingOriginOf(session) {
  if (!vibe64SessionStatusIsOpen(String(session.status || "").trim() || VIBE64_SESSION_STATUS.ACTIVE)) return "";
  const { asleepSince, publicOrigin } = previewSleepState(session.metadata);
  return asleepSince ? publicOrigin : "";
}

/**
 * The public origin a session's Preview sleeps at, as its metadata says, or "" when it no longer does: awake, asleep
 * with no public origin, no longer open, or gone.
 * @param {{ getSessionWithoutSource: (sessionId: string) => Promise<{ metadata?: Record<string, string>, status?: string }> }} runtime
 * @param {string} sessionId
 */
async function sleepingPreviewOrigin(runtime, sessionId) {
  let session;
  try {
    session = await runtime.getSessionWithoutSource(sessionId);
  } catch (error) {
    if (error?.code === "vibe64_session_not_found") return "";
    throw error;
  }
  return sleepingOriginOf(session);
}

/**
 * The project's open sessions whose Preview sleeps at a public origin, judged from one listing of them and the records
 * it carries: what rebuilds an unreadable sleeping Previews record.
 * @param {{ listSessionSummaries: (options: { statusGroup: string }) => Promise<Array<{ sessionId?: string,
 *   metadata?: Record<string, string>, status?: string }>> }} runtime
 */
async function asleepAtPublicOrigin(runtime) {
  const sessions = await runtime.listSessionSummaries({ statusGroup: "open" });
  return sessions.filter(session => sleepingOriginOf(session)).map(sessionRecordId).filter(Boolean);
}

function projectClosingRefusal() {
  return vibe64Error(
    "The project is closing, so nothing in it can start now. Run it again once the Close has finished: that opens the project again.",
    "vibe64_project_closing",
    { status: 409 }
  );
}

// Preview's status names why the project closed (idle-timeout, user-close-project), as its close recorded; only a
// close with no recorded reason reads as the marker missing.
function closedProjectOutputTargetStatus({
  closeResult = null,
  runtime = null
} = {}) {
  const reason = String(runtime?.closeReason || "").trim() || PROJECT_RUNTIME_MARKER_MISSING_REASON;
  return {
    activeTerminal: null,
    closeResult,
    outputTargets: [],
    lastOutputTarget: null,
    ok: closeResult?.ok !== false,
    openTarget: {
      available: false,
      disabledReason: "Project is closed.",
      href: "",
      kind: "url",
      label: "Open browser"
    },
    preview: {
      canRestart: false,
      canShowLog: false,
      canStart: false,
      href: "",
      message: "Project is closed.",
      reason,
      recovery: null,
      state: "project_closed",
      targetHref: "",
      terminalId: ""
    },
    previewTarget: {
      available: false,
      disabledReason: "Project is closed.",
      href: "",
      kind: "url",
      label: "Preview",
      targetHref: ""
    },
    reason,
    runtime
  };
}

/**
 * What keeps the current project in use, the one rule idle cleanup and a host's reads share. `reasons` names each:
 * - "goal": a goal whose start (a Set, a Resume or a continuation) is on its way to its AI; a goal's AI turn is its
 *   "agent-run";
 * - "pin": a pinned session;
 * - "agent-run": a running AI turn;
 * - "recent-activity": activity (an open, typing, a session or its runs changing) within the idle time;
 * - "colleague": a Colleague turn running for the project;
 * - "temporary-chat", "ai-task", "plan-check": a temporary chat or an AI task at work, or a plan's final check, which
 *   is read only while nothing above but a pin keeps the project in use (each costs a read of the session's files).
 * A goal that waits is no reason: one at its AI account's usage limit continues by itself at `wakeAt` (the earliest),
 * and one blocked, out of credit, at its budget or past its retries waits for the person. `activeGoalIntent` says a
 * session has an active goal, running or waiting. A session whose state cannot be read is named in `unreadable`; the
 * others are still read.
 * @param {object} reads
 * @param {ServiceSessionAccess} reads.sessionAccess
 * @param {ServiceGoals} reads.goals
 * @param {(projectSlug: string) => Promise<boolean>} reads.colleagueTurnRunning
 * @param {ProjectService} reads.project
 * @param {SessionAgentManager} reads.sessionAgent
 * @param {{ idleAfterMs?: number, nowMs?: number }} [input]
 */
async function readProjectRuntimeKeepAwake({ sessionAccess, goals, colleagueTurnRunning, project, sessionAgent }, input = {}) {
  const { context, runtime } = await sessionAccess.currentProjectRuntimeOpenState();
  const where = { projectContextRoot: context.projectContextRoot, projectSlug: context.projectSlug, runtime };
  if (runtime.open !== true) {
    return {
      ...where, activeGoalIntent: false, dormancy: null, lastActivityAt: null, open: false, reasons: [], unreadable: [], wakeAt: null
    };
  }
  const sessions = await sessionAccess.listOpenProjectRuntimeSessions();
  const reasons = new Set();
  const unreadable = [];
  const sessionStateFailure = (session, error) => {
    unreadable.push({
      error: failureMessage(error, "Session state is unreadable."),
      sessionId: sessionRecordId(session)
    });
  };
  const continuations = [];
  let activeGoalIntent = false;
  for (const session of sessions) {
    try {
      const intent = goals.readGoalIntent(session);
      if (intent?.active !== true) continue;
      activeGoalIntent = true;
      if (goals.goalStarting(intent)) {
        reasons.add("goal");
        continue;
      }
      const continuesAt = goals.goalContinuesAt(sessionRecordId(session), session);
      if (continuesAt !== null) continuations.push(continuesAt);
    } catch (error) {
      sessionStateFailure(session, error);
    }
  }
  if (sessions.some((session) => session.pinnedSessionId)) reasons.add("pin");
  const dormancy = projectRuntimeDormancyState({
    idleAfterMs: input.idleAfterMs,
    nowMs: input.nowMs,
    runtime,
    sessions
  });
  if (dormancy.activeAgentSessionIds.length) reasons.add("agent-run");
  if (!dormancy.lastActivityAt || dormancy.idleMs < dormancy.idleAfterMs) reasons.add("recent-activity");
  if (await colleagueTurnRunning(context.projectSlug)) reasons.add("colleague");
  // A pin keeps only its project open, not the host's machine, so a host's read still learns what runs under one.
  const kept = () => [...reasons].some((reason) => reason !== "pin");
  if (!kept()) {
    const { store } = await project.createRuntimeWithoutSource();
    for (const session of sessions) {
      // A session whose source was never created has run no assistant.
      if (session.sourceReady === false && session.purpose !== "learning") continue;
      try {
        const temporary = await sessionAgent.hasActiveTemporaryConversation(session.sessionId, {}, { session });
        if (temporary.active) reasons.add("temporary-chat");
        else if (await sessionHasActiveAiTask(store, session.sessionId)) reasons.add("ai-task");
        // The plan's or a pass's final check runs with no AI turn, and the session reads as busy while it does.
        else if (await planChecking({ runtime: { store }, session: { sessionId: session.sessionId } }) ||
          await passChecking({ runtime: { store }, session: { sessionId: session.sessionId } })) reasons.add("plan-check");
      } catch (error) {
        sessionStateFailure(session, error);
        continue;
      }
      if (kept()) break;
    }
  }
  return {
    ...where,
    activeGoalIntent,
    dormancy,
    lastActivityAt: dormancy.lastActivityAt || null,
    open: true,
    reasons: [...reasons],
    unreadable,
    wakeAt: continuations.length ? new Date(Math.min(...continuations)).toISOString() : null
  };
}

/**
 * The projects idle cleanup reads, as one listing: the catalogue's open ones (`closedToo`: every one), and the practice
 * projects, which are outside the catalogue but run Preview and agents like any project (each one's own open state is
 * read). `listed` is the catalogue's refusal when it could not be listed; `failed` names a practice listing that
 * failed.
 * @param {ProjectService} project
 * @param {{ closedToo?: boolean }} [options]
 */
async function sweptProjects(project, { closedToo = false } = {}) {
  const listed = await project.listProjects();
  if (listed?.ok === false) return { failed: [], listed, projects: [] };
  const projects = closedToo ? listedProjectRecords(listed) : openProjectRuntimeRecords(listed);
  const failed = [];
  const listedSlugs = new Set(projects.map((projectRecord) => projectRecord.slug));
  try {
    for (const slug of await project.listPracticeProjectSlugs()) {
      if (!listedSlugs.has(slug)) projects.push({ slug });
    }
  } catch (error) {
    failed.push({
      error: failureMessage(error, "Practice projects could not be listed."),
      ok: false
    });
  }
  return { failed, listed, projects };
}

/**
 * Every project the catalogue listed, open or closed, once each.
 * @param {{ projects?: Array<{ slug?: string }>, currentProject?: { slug?: string } }} listed
 */
function listedProjectRecords(listed) {
  const bySlug = new Map();
  for (const projectRecord of [...(Array.isArray(listed.projects) ? listed.projects : []), listed.currentProject]) {
    if (projectRecord?.slug && !bySlug.has(projectRecord.slug)) bySlug.set(projectRecord.slug, projectRecord);
  }
  return [...bySlug.values()];
}

/**
 * A project's runtime: opening it, closing it with every session's terminals, what keeps it in use, closing it when
 * dormant (its running Previews fall asleep) or when its open marker is gone, the sleeping Previews a restart listens
 * for again, and the output target's status.
 * @param {object} dependencies
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceSessionTerminals} dependencies.terminals
 * @param {ServiceGoals} dependencies.goals
 * @param {(projectSlug: string) => Promise<boolean>} dependencies.colleagueTurnRunning whether a Colleague turn runs
 *   for the project
 * @param {AgentPreviewCommandService} dependencies.agentPreviewCommand
 * @param {OutputTargetTerminalController} dependencies.outputTarget
 * @param {ProjectService} dependencies.project
 * @param {ProjectServices} dependencies.projectServices
 * @param {ProjectRuntimeChangedPublisher} dependencies.publishProjectRuntimeChanged
 * @param {SessionAgentManager} dependencies.sessionAgent
 */
function createServiceProjectRuntime({
  sessionAccess,
  terminals,
  goals,
  colleagueTurnRunning,
  agentPreviewCommand,
  outputTarget,
  project,
  projectServices,
  publishProjectRuntimeChanged,
  sessionAgent
}) {
  const projectRuntimeOpens = createKeyedQueue();
  // By project runtime: how many Closes run now, and the opens of starts waiting in its open queue.
  const runningCloses = new Map();
  const startOpens = new Map();

  /**
   * A Close that begins refuses the starts still waiting for their open: a Close waits for the session's running
   * commands, and a start such as `vibe64-helper preview ensure` runs in one, so neither may wait for the other.
   */
  function beginRuntimeClose(key) {
    runningCloses.set(key, (runningCloses.get(key) || 0) + 1);
    const waiting = startOpens.get(key);
    startOpens.delete(key);
    for (const refusal of waiting || []) refusal.reject(projectClosingRefusal());
    waiting?.clear();
  }

  function endRuntimeClose(key) {
    const left = (runningCloses.get(key) || 0) - 1;
    if (left > 0) runningCloses.set(key, left);
    else runningCloses.delete(key);
  }

  /**
   * A read of a closed project closes whatever it finds still running. It
   * decides and closes in the open queue, like idle cleanup, so an open (a
   * page, or a chat message reopening the project) is never refused or undone
   * by it.
   */
  function closeProjectRuntimeIfOpenMarkerMissing(eventName = "server.terminals.projectRuntime.markerMissing") {
    return projectRuntimeOpens.run(
      sessionAccess.projectRuntimeContext().projectRuntimeRoot,
      () => closeCurrentProjectRuntimeIfOpenMarkerMissing(eventName)
    );
  }

  async function closeCurrentProjectRuntimeIfOpenMarkerMissing(eventName) {
    const { context, runtime } = await sessionAccess.currentProjectRuntimeOpenState();
    if (runtime.open === true) {
      return null;
    }
    const reason = PROJECT_RUNTIME_MARKER_MISSING_REASON;
    vibe64SessionDebugLog(eventName, {
      projectContextRoot: context.projectContextRoot,
      projectSlug: context.projectSlug,
      reason
    });
    const closeResult = await closeProjectRuntime({
      reason
    }, { announceOnlyWhatStopped: true, keepAsleep: true, keepRecordedReason: true });
    return {
      closeResult,
      context,
      reason,
      runtime: closeResult?.runtime || runtime
    };
  }

  /**
   * Idle cleanup decides and closes in the project's open queue, so an open or
   * recorded activity lands either before the decision, keeping the project
   * open, or after the Close, when an open opens the project again.
   */
  async function closeDormantCurrentProjectRuntime(input = {}) {
    return projectRuntimeOpens.run(
      sessionAccess.projectRuntimeContext().projectRuntimeRoot,
      () => closeCurrentProjectRuntimeIfDormant(input)
    );
  }

  /**
   * What keeps the current project in use (readProjectRuntimeKeepAwake).
   * @param {{ idleAfterMs?: number, nowMs?: number }} [input]
   */
  function projectRuntimeKeepAwake(input = {}) {
    return readProjectRuntimeKeepAwake({ sessionAccess, goals, colleagueTurnRunning, project, sessionAgent }, input);
  }

  /**
   * Idle cleanup closes the project only when nothing keeps it in use (projectRuntimeKeepAwake), a pin included, and
   * it has been idle long enough. An active goal intent keeps it open whether its goal runs or waits (at its usage
   * limit or for the person), and a session whose state cannot be read keeps it open rather than closing it on a guess.
   */
  async function closeCurrentProjectRuntimeIfDormant(input = {}) {
    const awake = await projectRuntimeKeepAwake(input);
    const { dormancy, projectContextRoot, projectSlug, runtime } = awake;
    const kept = (reason, fields = {}) => ({
      ...fields,
      dormant: false,
      ok: true,
      projectSlug,
      reason,
      runtime,
      skipped: true,
      projectContextRoot
    });
    if (!awake.open) return kept(PROJECT_RUNTIME_MARKER_MISSING_REASON);
    const reasons = new Set(awake.reasons);
    if (awake.activeGoalIntent) return kept("active-goal-intent");
    if (reasons.has("pin")) return kept("pinned-session");
    if (reasons.has("agent-run")) return kept("active-agent-run", { dormancy });
    if (reasons.has("recent-activity")) return kept("not-dormant", { dormancy });
    if (reasons.has("colleague")) return kept("colleague-turn-running", { dormancy });
    if (reasons.has("temporary-chat") || reasons.has("ai-task")) return kept("active-temporary-conversation", { dormancy });
    if (reasons.has("plan-check")) return kept("plan-check-running", { dormancy });
    if (awake.unreadable.length > 0) {
      return {
        dormancy,
        dormant: false,
        error: `Idle close skipped: ${awake.unreadable.length} session${awake.unreadable.length === 1 ? "" : "s"} could not be checked.`,
        failed: awake.unreadable,
        ok: false,
        projectSlug,
        reason: "session-state-unreadable",
        runtime,
        skipped: true,
        projectContextRoot
      };
    }
    vibe64SessionDebugLog("server.terminals.projectRuntime.dormantClose.start", {
      idleMs: dormancy.idleMs,
      lastActivityAt: dormancy.lastActivityAt,
      projectContextRoot,
      projectSlug
    });
    const closeResult = await closeProjectRuntime({
      reason: PROJECT_RUNTIME_IDLE_TIMEOUT_REASON
    }, { dormant: true });
    return {
      closeResult,
      dormancy,
      dormant: true,
      ok: closeResult?.ok !== false,
      projectSlug,
      reason: PROJECT_RUNTIME_IDLE_TIMEOUT_REASON,
      runtime: closeResult?.runtime || runtime,
      skipped: false,
      projectContextRoot
    };
  }

  async function closeDormantListedProjectRuntime(projectRecord = {}, input = {}) {
    return project.runInProjectContext(
      projectRecord.slug,
      () => closeDormantCurrentProjectRuntime(input)
    );
  }

  /** An open, inside the project's open queue. */
  async function openInQueue(context, reason) {
    const key = context.projectRuntimeRoot;
    projectServices.opened(context);
    const previousRuntime = await readProjectRuntimeOpenState({ projectRuntimeRoot: key });
    const runtime = await writeProjectRuntimeOpenState({
      projectRuntimeRoot: key,
      projectSlug: context.projectSlug,
      reason
    });
    const result = {
      ok: true,
      projectContextRoot: context.projectContextRoot,
      projectSlug: context.projectSlug,
      reason,
      runtime
    };
    if (!previousRuntime.open) {
      await publishProjectRuntimeChanged(result, { action: "runtime-opened" });
    }
    return result;
  }

  async function openProjectRuntime(input) {
    const context = sessionAccess.projectRuntimeContext();
    const reason = String(input?.reason || "project-open").trim() || "project-open";
    // Tabs share a runtime. Serialize opens so they observe one transition,
    // while every visit still refreshes the dormant-runtime grace period. An
    // open that arrives during idle cleanup waits for its Close, then reopens.
    return projectRuntimeOpens.run(context.projectRuntimeRoot, () => openInQueue(context, reason));
  }

  /**
   * The open of a start someone asks for (Start, an AI's start, a session command such as `vibe64-helper preview
   * ensure`, a browser-test run): a visit's open, in the same queue, so a project idle cleanup closed, which nobody
   * may have visited since, opens again before its services start. A start never waits for a Close, which waits for
   * the session's running commands: one waiting when a Close begins, or asked for during one, is refused
   * (`vibe64_project_closing`) and opens nothing.
   */
  async function openProjectRuntimeForStart() {
    const context = sessionAccess.projectRuntimeContext();
    const key = context.projectRuntimeRoot;
    if (runningCloses.has(key)) throw projectClosingRefusal();
    const refusal = Promise.withResolvers();
    const waiting = startOpens.get(key) || new Set();
    startOpens.set(key, waiting);
    waiting.add(refusal);
    // A refused start's turn in the queue opens nothing.
    const open = () => (waiting.has(refusal) ? openInQueue(context, PROJECT_RUNTIME_START_OPEN_REASON) : null);
    try {
      return await Promise.race([projectRuntimeOpens.run(key, open), refusal.promise]);
    } finally {
      waiting.delete(refusal);
      if (waiting.size === 0 && startOpens.get(key) === waiting) startOpens.delete(key);
    }
  }

  /**
   * Records activity, such as typing, in the current project's open runtime so
   * idle cleanup leaves it open. A closed project stays closed.
   */
  async function noteProjectRuntimeActivity() {
    const key = sessionAccess.projectRuntimeContext().projectRuntimeRoot;
    const runtime = await projectRuntimeOpens.run(
      key,
      () => touchProjectRuntimeOpenState({ projectRuntimeRoot: key })
    );
    return { ok: true, runtime };
  }

  function closeDormantProjectRuntime(input = {}) {
    return closeDormantCurrentProjectRuntime(input);
  }

  async function closeDormantProjectRuntimes(input = {}) {
    const { failed: listingFailed, listed, projects } = await sweptProjects(project);
    if (listed?.ok === false) {
      return {
        closedCount: 0,
        error: listed.error || "Vibe64 projects could not be listed for dormant runtime cleanup.",
        failed: [listed],
        ok: false,
        projectCount: 0,
        results: []
      };
    }
    const results = [...listingFailed];
    for (const projectRecord of projects) {
      try {
        results.push(await closeDormantListedProjectRuntime(projectRecord, input));
      } catch (error) {
        results.push({
          error: failureMessage(error, "Dormant project runtime cleanup failed."),
          ok: false,
          projectContextRoot: String(projectRecord.projectContextRoot || projectRecord.projectRoot || "").trim(),
          projectSlug: projectRecord.slug
        });
      }
    }
    const failed = results.filter((result) => result?.ok === false);
    return {
      closedCount: results.filter((result) => result?.dormant === true && result?.ok !== false).length,
      failed,
      ok: failed.length === 0,
      projectCount: projects.length,
      results
    };
  }

  /**
   * What keeps each open project in use (projectRuntimeKeepAwake), in one pass over the projects idle cleanup lists.
   * A project that cannot be read is named in `failed`, and the others are still read.
   * @param {{ idleAfterMs?: number, nowMs?: number }} [input]
   */
  async function projectRuntimeKeepAwakeAll(input = {}) {
    const { failed, listed, projects } = await sweptProjects(project);
    if (listed?.ok === false) return { failed: [listed], ok: false, projects: [] };
    const open = [];
    for (const projectRecord of projects) {
      try {
        const read = await project.runInProjectContext(projectRecord.slug, () => projectRuntimeKeepAwake(input));
        if (read.open) open.push(read);
      } catch (error) {
        failed.push({
          error: failureMessage(error, "The project's use could not be read."),
          ok: false,
          projectSlug: projectRecord.slug
        });
      }
    }
    return { failed, ok: failed.length === 0, projects: open };
  }

  /**
   * After a server restart, each Preview idle cleanup left asleep listens at its address again (the output target's
   * reopenSleepingPreview), so the first visit finds it answering. Asleep Previews are in closed projects, so every
   * listed project is read, in one pass: the listing, then each project's sleeping Previews record
   * (previewSleepRecord.js), never its sessions. Only the sessions a record names are read: one whose metadata still
   * says asleep at a public origin listens again, and one that no longer sleeps (or is no longer open, or gone) leaves
   * the record. A project whose record cannot be read, or a session that fails, is named in `failed`, and the others
   * are still read. A record whose contents are not one is never read as empty: that project's open sessions are
   * listed once, the record is kept aside and written again with those asleep at a public origin
   * (replaceUnreadableSleepingPreviews), and they listen again; the project stays named in `failed`, with `repaired`
   * (`keptAside`, the kept record's path, and `sessionIds`), so the result keeps its shape and the restart's warning
   * names the repair.
   */
  async function recoverSleepingPreviews() {
    const { failed, listed, projects } = await sweptProjects(project, { closedToo: true });
    if (listed?.ok === false) return { failed: [listed], ok: false, reopened: [] };
    const reopened = [];
    for (const projectRecord of projects) {
      try {
        await project.runInProjectContext(projectRecord.slug, async () => {
          const { projectRuntimeRoot } = sessionAccess.projectRuntimeContext();
          let runtime = null;
          let sessionIds;
          try {
            sessionIds = await readSleepingPreviews(projectRuntimeRoot);
          } catch (error) {
            if (!isUnreadableSleepingPreviewsRecord(error)) throw error;
            runtime = await project.createRuntimeWithoutSource();
            const repaired = await replaceUnreadableSleepingPreviews(projectRuntimeRoot, () => asleepAtPublicOrigin(runtime));
            failed.push({
              error: failureMessage(error, "The project's sleeping Previews record is unreadable."),
              ok: false,
              projectSlug: projectRecord.slug,
              repaired
            });
            sessionIds = repaired.sessionIds;
          }
          if (!sessionIds.length) return;
          runtime ||= await project.createRuntimeWithoutSource();
          const awake = [];
          for (const sessionId of sessionIds) {
            try {
              const publicOrigin = await sleepingPreviewOrigin(runtime, sessionId);
              if (!publicOrigin) {
                awake.push(sessionId);
                continue;
              }
              const result = await outputTarget.reopenSleepingPreview(sessionId, { previewPublicOrigin: publicOrigin });
              if (result.listening) reopened.push({ projectSlug: projectRecord.slug, sessionId });
            } catch (error) {
              failed.push({
                error: failureMessage(error, "The sleeping Preview could not listen."),
                ok: false,
                projectSlug: projectRecord.slug,
                sessionId
              });
            }
          }
          if (awake.length) await forgetSleepingPreviews(projectRuntimeRoot, awake);
        });
      } catch (error) {
        failed.push({
          error: failureMessage(error, "The project's sleeping Previews could not be read."),
          ok: false,
          projectSlug: projectRecord.slug
        });
      }
    }
    return { failed, ok: failed.length === 0, reopened };
  }

  /**
   * @param {{ reason?: string }} [input]
   * @param {{ dormant?: boolean, announceOnlyWhatStopped?: boolean, keepAsleep?: boolean, keepRecordedReason?: boolean }} [options]
   *   `dormant`: idle cleanup's close, which puts each running Preview to sleep rather than stopping it.
   *   `announceOnlyWhatStopped`: a read that found the project closed announces runtime-closed only when its Close
   *   stopped something or failed; each announcement sends every tab on the project to the project list (7 Dec 2026:
   *   a tab kept bouncing there, since every read of a project idle cleanup had closed announced it again).
   *   `keepRecordedReason`: that read also keeps the reason the project was closed for (idle-timeout, say) rather than
   *   recording its own, and `keepAsleep` leaves a Preview idle cleanup put to sleep listening.
   */
  async function closeProjectRuntime(input, options = {}) {
    const { dormant = false, announceOnlyWhatStopped = false, keepAsleep = false, keepRecordedReason = false } = options;
    const startedAtMs = Date.now();
    const context = sessionAccess.projectRuntimeContext();
    const projectScope = currentProjectScopeKey();
    const projectContextRoot = context.projectContextRoot;
    const reason = String(input?.reason || "project-close").trim() || "project-close";
    // Only idle cleanup records a close for being idle: the page reopens such a project by itself, so a Close someone
    // asks for never records that reason, whatever its input names.
    const recordedReason = !dormant && reason === PROJECT_RUNTIME_IDLE_TIMEOUT_REASON ? "project-close" : reason;
    const pinRuntime = await project.createRuntimeWithoutSource();
    return pinRuntime.store.withUnpinnedProject(async () => {
      projectServices.beginClose(context);
      beginRuntimeClose(context.projectRuntimeRoot);
      const failed = [];
      let agentProviderRuntimesStopped = 0;
      let projectCwdTerminalClosed = 0;
      let projectCwdNamespaceCount = 0;
      let projectNamespaceCount = 0;
      let projectTerminalClosed = 0;
      let sessionCount = 0;
      let sessionTerminalClosed = 0;
      vibe64SessionDebugLog("server.terminals.closeProjectRuntime.start", {
        projectScope,
        reason
      });
      try {
        let sessions = [];
        try {
          const listed = await sessionAccess.listOpenProjectRuntimeSessions();
          sessions = (Array.isArray(listed) ? listed : []).filter((session) => sessionRecordId(session));
          sessionCount = sessions.length;
        } catch (error) {
          failed.push({
            controller: "sessions",
            error: failureMessage(error, "Project sessions could not be listed."),
            operation: "list-project-sessions"
          });
          vibe64SessionDebugLog("server.terminals.closeProjectRuntime.sessions.error", {
            error: vibe64SessionDebugError(error),
            projectScope,
            reason
          });
        }
        for (const session of sessions) {
          const sessionId = sessionRecordId(session);
          try {
            // The listed session lets cleanup skip work a session without
            // source never started, as an archive's cleanup does. Idle cleanup
            // puts a running Preview to sleep, and a read that finds the
            // project closed leaves a sleeping one listening.
            const result = await terminals.closeAllSessionTerminals(sessionId, {
              dormant,
              keepAsleep,
              preserveProcessExitProof: true,
              session
            });
            sessionTerminalClosed += Number(result?.closed || 0);
          } catch (error) {
            failed.push({
              ...(Array.isArray(error?.controllers) ? { controllers: error.controllers } : {}),
              error: failureMessage(error, "Session runtime close failed."),
              sessionId
            });
          }
        }

        try {
          const agentResult = await sessionAgent.closeProject({
            preserveProcessExitProof: true,
            projectContextRoot,
            reason
          });
          agentProviderRuntimesStopped = Number(agentResult?.stopped || 0);
          for (const error of Array.isArray(agentResult?.failed) ? agentResult.failed : []) {
            failed.push({
              ...error,
              controller: "assistant-provider"
            });
          }
        } catch (error) {
          failed.push({
            controller: "assistant-provider",
            error: failureMessage(error, "Assistant runtime cleanup failed.")
          });
        }

        try {
          const namespaceResult = await closeProjectScopedTerminalNamespaces({
            projectScope
          });
          projectNamespaceCount = Number(namespaceResult.namespaceCount || 0);
          projectTerminalClosed = Number(namespaceResult.closed || 0);
        } catch (error) {
          failed.push({
            controller: "project-terminals",
            error: failureMessage(error, "Project terminal cleanup failed.")
          });
        }
        try {
          const cwdResult = await closeTerminalSessionsForCwdRoot(
            projectContextRoot
          );
          projectCwdTerminalClosed = Number(cwdResult.closed || 0);
          projectCwdNamespaceCount = Number(cwdResult.namespaceCount || 0);
        } catch (error) {
          failed.push({
            controller: "project-directory-terminals",
            error: failureMessage(error, "Project directory terminal cleanup failed.")
          });
        }
        let projectServicesClosed = false;
        try {
          await projectServices.close(context);
          projectServicesClosed = true;
        } catch (error) {
          failed.push({ controller: "project-services", error: error.message });
        }
        if (projectServicesClosed && failed.length > 0) {
          // The project remains open when another controller cannot finish.
          // Restore service admission after its own cleanup completed so a
          // failed Close cannot strand Preview in a permanent closing state.
          projectServices.opened(context);
        }
        const result = {
          agentProviderRuntimesStopped,
          failed,
          ok: failed.length === 0,
          projectCwdNamespaceCount,
          projectCwdTerminalClosed,
          projectContextRoot,
          projectNamespaceCount,
          projectSlug: context.projectSlug,
          projectScope,
          projectTerminalClosed,
          reason,
          sessionCount,
          sessionTerminalClosed
        };
        if (result.ok === true) {
          const runtime = await clearProjectRuntimeOpenState({
            keepRecordedReason,
            projectRuntimeRoot: context.projectRuntimeRoot,
            reason: recordedReason
          });
          result.runtime = runtime;
        }
        const stopped = agentProviderRuntimesStopped + projectCwdTerminalClosed + projectTerminalClosed + sessionTerminalClosed;
        if (!announceOnlyWhatStopped || stopped > 0 || failed.length > 0) {
          await publishProjectRuntimeChanged(result, {
            action: "runtime-closed",
            dormant
          });
        }
        vibe64SessionDebugLog("server.terminals.closeProjectRuntime.done", {
          ...result,
          durationMs: vibe64SessionDebugDurationMs(startedAtMs),
          failedCount: failed.length
        });
        return result;
      } catch (error) {
        vibe64SessionDebugLog("server.terminals.closeProjectRuntime.error", {
          durationMs: vibe64SessionDebugDurationMs(startedAtMs),
          error: vibe64SessionDebugError(error),
          projectScope,
          reason
        });
        throw error;
      } finally {
        endRuntimeClose(context.projectRuntimeRoot);
      }
    });
  }

  async function outputTargetStatus(sessionId, options = {}) {
    const closedRuntime = await closeProjectRuntimeIfOpenMarkerMissing(
      "server.terminals.outputTargetStatus.closedProject"
    );
    if (closedRuntime) {
      return closedProjectOutputTargetStatus(closedRuntime);
    }
    const result = {
      ...await outputTarget.launchStatus(sessionId, options),
      testApproval: agentPreviewCommand.testApprovalStatus(sessionId)
    };
    if (result.ok !== true) return result;
    if (options.outputTargetId != null || options.targetOffset != null || options.runOffset != null) {
      const targets = (result.outputTargets || []).filter(target => !options.outputTargetId || target.id === options.outputTargetId);
      const targetOffset = options.targetOffset ?? 0;
      const runs = result.outputRuns || [];
      const runOffset = options.runOffset ?? 0;
      return {
        ...result,
        requestedOutputTargetId: options.outputTargetId || "",
        outputTargets: targets.slice(targetOffset, targetOffset + 10),
        outputTargetCount: targets.length,
        targetOffset,
        outputRuns: runs.slice(runOffset, runOffset + 5),
        outputRunCount: runs.length,
        runOffset
      };
    }
    return result;
  }

  return Object.freeze({
    closeDormantProjectRuntime,
    closeDormantProjectRuntimes,
    closeProjectRuntime,
    noteProjectRuntimeActivity,
    openProjectRuntime,
    openProjectRuntimeForStart,
    outputTargetStatus,
    projectRuntimeKeepAwake,
    projectRuntimeKeepAwakeAll,
    recoverSleepingPreviews
  });
}

export {
  createServiceProjectRuntime
};
