import {
  captureProjectRequestContext,
  currentProjectRequestContext,
  projectSessionKey,
  runWithProjectRequestContext
} from "@local/vibe64-core/server/projectRequestContext";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  PLAN_STATE_CHANGED, dropsPlanState, manageWorkPlan, planDirectory, readPlanState, readWorkPlan, recordPrintedFirstPage
} from "./assistantWorkPlan.js";
import { workPlanStep } from "../shared/assistantWorkPlan.js";
import { openPassCounts } from "./passLedgerDone.js";
import { coverageCommandSource, createAgentCoverageCommand } from "./readCoverage/agentCoverageCommand.js";
import { createAgentPassCommand, passCommandSource } from "./passLedgerCommands.js";
import { recordSessionHookEvent, sessionReadCoverage } from "./readCoverage/sessionReadCoverage.js";
import { createAgentReplyCommand, replyCommandSource } from "./agentReplyCommand.js";
import { planCommandSource, printedPageEnd } from "./agentPlanCommand.js";
import { createAgentRaiseProblemCommand, raiseProblemCommandSource } from "./problemReport/agentRaiseProblemCommand.js";
import { createAgentSecretCommand, secretCommandSource } from "./secretQuestions/agentSecretCommand.js";
import { loadProjectExecutionEnv } from "./projectExecutionEnv.js";
import { readAgentSessionStatus } from "./agentSessionStatus.js";
import { runAgentSessionSave } from "./agentSessionSave.js";
import { recordedSessionSaveMessage } from "./sessionSaveCommitMessage.js";
import { agentSessionUpdateAnswer } from "./agentSessionUpdate.js";
import {
  WORKSPACE_SETUP_METADATA_NAME,
  workspaceSetupState,
  workspaceSetupStateFromMetadata
} from "@local/vibe64-runtime/server/workspaceSetupState";
import { assertSessionTempRootFits } from "@local/vibe64-runtime/server/sessionTempFolder";

import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { eventLoopDelaySince, logOperationalEvent } from "@local/vibe64-core/server/logging";
import { vibe64ErrorResponse, vibe64StatusCode } from "@local/vibe64-core/server/serverResponses";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { NO_PASS_RUN_PAGES } from "./passRunPage.js";
import {
  agentControlFilePath,
  endVibe64Execution,
  forgetVibe64SessionExecutions,
  runVibe64Command,
  stopVibe64Execution,
  stopVibe64OwnedExecutions,
  VIBE64_INTERACTIVE_RUNTIME_PACKS,
  writeAgentControlFile
} from "@local/vibe64-execution/server";
import { genesisParserEnvironment, withGenesisCommandShim } from "@local/vibe64-genesis/server";
import { createAgentCommandProjectBinding } from "./agentCommandProjectBinding.js";
import { createSessionCommandRuns } from "./sessionCommandRuns.js";
import {
  HELPER_GROUP_ROUTE,
  NO_HELPER_COMMAND_GROUPS,
  createHelperGroupRunner,
  streamHelperGroup,
  writeHelperGroupClient
} from "./helperCommandGroups.js";
import { createSessionCommandServers, shortCommandHash } from "./unixJsonCommand.js";
import { writeExecutableFileIfChanged } from "./writeExecutableFileIfChanged.js";
import {
  AGENT_SESSION_COMMAND_CONTRACT_VERSION,
  AGENT_SESSION_COMMAND_TIMEOUT_MS,
  commandRunnerSource,
  commandRunsHostPath,
  commandSocketHostPath,
  commandWrapperSource,
  createCommandRun,
  decodedCommand,
  readBoundedFile,
  runnerHostPath,
  sanitizedCommandEnvironment,
  SESSION_RENAME_CONTROL_ENV,
  sessionCommandCwd,
  sessionCommandTimeoutFailure,
  sessionRenameCommandSource,
  VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_SESSION_COMMAND_GENERATION_ENV,
  VIBE64_AGENT_SESSION_COMMAND_SESSION_ID_ENV,
  VIBE64_AGENT_SESSION_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_SESSION_COMMAND_TOKEN_ENV,
  VIBE64_WRAPPER_ENV,
  SESSION_COMMAND_FIELDS,
  waitForSessionCommand,
  wrapperHostPath
} from "./agentSessionCommandRun.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { assistantPlanRole, readOnlyPlanRefusal } from "./assistantRoutingRequests.js";
import { runningMasterPass } from "./masterPassRecord.js";
import { assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { requestIsOpen } from "@local/vibe64-runtime/shared/assistantRequestState";
import { openRequestPerson, readSessionRequest } from "./sessionRequestPerson.js";
import { sessionSourceState } from "./planSourceChanges.js";
import { createPlanStages } from "./planCommandStages.js";
import { commandLineFailure } from "./commandFailure.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { NO_CHECK_RUNNER, checkPlanItem, refuseStaleChecks } from "./planItemChecks.js";
import { createPlanCheckRuns } from "./planCheckRuns.js";
import { createAgentCommandRepeats, createTurnCommandRepeats } from "./agentCommandRepeats.js";
import { commandDatabaseServerWatch } from "./agentCommandDatabaseServers.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */
/** @typedef {import("./types.js").AgentSessionCommandService} AgentSessionCommandService */

const AGENT_SESSION_COMMAND_REQUEST_MAX_BYTES = 4 * 1024 * 1024;
// What plan outcome reads: the workflow identity a plan read returns, under the same names, and the outcome itself.
const OUTCOME_FIELDS = Object.freeze({
  operation: "plan outcome",
  fields: ["messageId", "turnId", "stage", "status", "decision", "explanation", "progress", "waitsFor", "expectedRevision", "expectedProgressRevision"],
  required: ["messageId", "turnId", "stage", "decision", "explanation", "progress"]
});

/** The plan's Review and Deslop completes it only while each ticked item is proven (refuseStaleChecks). */
async function refuseStaleCompletion(context) {
  const plan = await readWorkPlan(context);
  if (plan) await refuseStaleChecks(context, plan);
}

// Every route but run is authorized by the control token rather than the
// shell-execution token, and hands its command the agent's own fields.
const controlRoute = (name) => ({
  handle: ({ commandService, fields, sessionId }) => commandService[name](sessionId, fields),
  status: vibe64StatusCode,
  token: "controlToken"
});
const commandServers = createSessionCommandServers({
  routePrefix: "/agent-session-command",
  routes: {
    "/agent-session-command/list-project": controlRoute("listProject"),
    "/agent-session-command/message-project": controlRoute("messageProject"),
    "/agent-session-command/project-preview": controlRoute("projectPreview"),
    "/agent-session-command/rename": controlRoute("renameSession"),
    "/agent-session-command/setup-retry": controlRoute("retrySetup"),
    "/agent-session-command/status": controlRoute("sessionStatus"),
    "/agent-session-command/update": controlRoute("updateSession"),
    "/agent-session-command/save": controlRoute("saveSession"),
    "/agent-session-command/save-message": controlRoute("saveMessage"),
    "/agent-session-command/plan": controlRoute("managePlan"),
    "/agent-session-command/raise-problem": controlRoute("raiseProblem"),
    "/agent-session-command/secret": controlRoute("manageSecrets"),
    "/agent-session-command/coverage": controlRoute("readSessionCoverage"),
    "/agent-session-command/pass": controlRoute("managePass"),
    "/agent-session-command/read-hook": controlRoute("recordAgentRead"),
    "/agent-session-command/reply": controlRoute("replyToSteer"),
    [HELPER_GROUP_ROUTE]: { handle: streamHelperGroup, token: "controlToken" },
    "/agent-session-command/run": {
      handle({ commandService, input, projectSlug, request, response }) {
        const abortController = new AbortController();
        request.once("aborted", () => abortController.abort());
        response.once("close", () => {
          if (!response.writableEnded) abortController.abort();
        });
        return commandService.run({ ...input, signal: abortController.signal }, { projectSlug });
      },
      status: vibe64StatusCode
    }
  },
  extraTokens: ["controlToken"],
  label: "session",
  maxBytes: AGENT_SESSION_COMMAND_REQUEST_MAX_BYTES,
  invalidJsonError: { code: "vibe64_agent_session_command_invalid_json", message: "Vibe64 session command input must be valid JSON." },
  tooLargeError: { code: "vibe64_agent_session_command_input_too_large", message: "Vibe64 session command input is too large." },
  notFound: commandLineFailure("Unknown Vibe64 session command route.", "vibe64_agent_session_command_route_not_found"),
  rejection: {
    statusCode: 403,
    payload: commandLineFailure(
      "Vibe64 session command identity is invalid. Reconnect the affected assistant before retrying. If only a child agent is affected, ask its parent to replace that child and preserve its work.",
      "vibe64_agent_session_command_identity_invalid"
    )
  },
  requestFailure: {
    fallbackCode: "vibe64_agent_session_command_request_failed",
    fallbackMessage: "Vibe64 session command request failed."
  },
  errorBody: (payload) => commandLineFailure(payload.error, payload.code),
  directoryMode: 0o700
});

/** How many of the active plan's items are built (- [~] or - [x]): all of them once it is past Implementation. */
function builtItems(plan) {
  const step = plan?.status === "active" ? workPlanStep(plan) : null;
  return !step ? 0 : step.step === "implementation" ? step.built : step.items;
}

/**
 * A write that marks more of an active plan's items built than it has, on a plan nothing started (no record: Plan ready),
 * refused before anything is saved. A plan the person paused keeps its ticks, and stays paused.
 * @param {object} context
 * @param {{ text?: string }} input the write
 */
async function refuseUnstartedBuild(context, input) {
  const plan = await readWorkPlan(context).catch(() => null);
  if (plan?.status !== "active" || typeof input.text !== "string" || await readPlanState(context).catch(() => null)) return;
  if (builtItems({ ...plan, text: input.text }) <= builtItems(plan)) return;
  throw vibe64Error(
    "This plan is not being built, so a tick that marks an item built was not saved: nothing changed. Build a plan only " +
      "when the person asked for it (Implement plan, or their words in chat), then run vibe64-helper plan start before " +
      "any work on it and tick again. Asked only to change the plan, change it and tick nothing built.",
    "vibe64_work_plan_not_started"
  );
}

/**
 * An ended agent command's execution is closed now, not at the host's next sweep (16 Dec 2026: a Review pass's
 * reviewers ran 12-20 agent commands a minute, and each stayed open until the minute's sweep). A failure to close
 * leaves it to that sweep.
 */
async function closeEndedCommand({ endExecution, logger }, executionId, exitCode) {
  await endExecution(executionId, { exitCode }).catch((error) => {
    logger.warn({ error, executionId }, "Closing an ended agent command's execution failed; the host's sweep closes it.");
  });
}

/** An agent command's answer from its exit status and output. */
function agentCommandResult(execution, exitCode, output) {
  const ok = exitCode === 0;
  return { execution, exitCode, ok, output, stderr: ok ? "" : output, stdout: ok ? output : "" };
}

/**
 * A pass's plan change updates the session's pass-run pages, when it has any, at most every 30 s; a Master pass
 * request's first one publishes its page, and the chat shows the link. Never fails, and never waited on: the session's
 * source is read here too (`sourceRoot`), so a record that can't be read fails nothing.
 * @param {() => Promise<string>} sourceRoot the session's source
 */
async function followPassPlan({ passRunPages, notePassRunPage, logger }, sessionId, sourceRoot, request) {
  try {
    const page = await passRunPages.passPlanChanged({ sessionId, sourceRoot: await sourceRoot(), request });
    if (page) await notePassRunPage(sessionId, page);
  } catch (error) {
    logger.warn({ sessionId, error: error?.message }, "The Master pass page's link could not join the chat.");
  }
}

/** An agent command's end in the operational log. */
function logCommandFinished(logger, sessionId, result, startedAtMs) {
  logOperationalEvent(logger, result?.ok === false ? "warn" : "info", {
    code: toText(result?.code),
    component: "vibe64.agent_session_command",
    durationMs: Date.now() - startedAtMs,
    event: "vibe64.agent_session_command.finished",
    executionId: toText(result?.execution?.id),
    exitCode: Number(result?.exitCode ?? (result?.ok === false ? 1 : 0)),
    ok: result?.ok !== false,
    sessionId
  }, "Vibe64 agent session command finished.");
}

// A plan command slower than this logs at warn, with its stages' times (loggedPlanCommand).
const SLOW_PLAN_COMMAND_MS = 2000;

/**
 * `vibe64-helper plan`'s end in the operational log: its operation, how long it took and how it ended (ok, or the
 * refusal's code), one line per command, never the plan's text (23 Dec 2026: a Master pass's plan reads timed out for
 * minutes, and the editor's log showed nothing of where they waited). A command over 2 s logs at warn, with each
 * stage's time (planCommandStages.js) and `other`, what no stage names (23 Dec 2026, after hot patch 8d78ebf: plan
 * reads still took 9 to 15 s, and their info lines never reached the journal). Each line also says how long the
 * editor's event loop was delayed while the command ran (`eventLoopDelayMs`, eventLoopDelay.js, while the server
 * measures it), so a command that waited reads apart from one queued behind other work on the main thread (25 Dec 2026).
 * @param {(sessionId: string, input: object, stages: ReturnType<typeof createPlanStages>) => Promise<object>} run
 * @param {() => number} now
 */
async function loggedPlanCommand(logger, sessionId, input, run, now) {
  const startedAtMs = now();
  const loopFrom = performance.now();
  const stages = createPlanStages(now);
  let code = "";
  try {
    return await run(sessionId, input, stages);
  } catch (error) {
    code = toText(error?.code) || "vibe64_agent_plan_command_failed";
    throw error;
  } finally {
    const durationMs = now() - startedAtMs;
    const slow = durationMs > SLOW_PLAN_COMMAND_MS;
    const spent = slow ? stages.spent() : null;
    const eventLoopDelayMs = eventLoopDelaySince(loopFrom);
    logOperationalEvent(logger, slow ? "warn" : "info", {
      code,
      component: "vibe64.agent_session_command",
      durationMs,
      event: "vibe64.agent_session_command.plan",
      ...(eventLoopDelayMs ? { eventLoopDelayMs } : {}),
      ok: !code,
      operation: toText(input?.operation),
      sessionId,
      ...(spent ? { stages: { ...spent, other: durationMs - Object.values(spent).reduce((sum, ms) => sum + ms, 0) } } : {})
    }, slow ? "Vibe64 agent plan command finished slowly." : "Vibe64 agent plan command finished.");
  }
}

/**
 * Waits for the session's running workspace preparation, if one runs: its outcome is its own to report. The workspace's
 * preparation and the AI's own commands never run at once in the session's tree (22 Dec 2026: `npm ci` failed "not in
 * sync" while the AI's `npm run jskit:update` rewrote the lockfile under it): a command waits for it to end, then runs
 * on what it left. The command's cancel (its turn's Stop, the session's close) ends the wait, the command refused unrun.
 * @param {Promise<unknown> | null} running
 * @param {AbortSignal} signal
 */
async function untilPreparationEnds(running, signal) {
  if (!running) return;
  const cancelled = Promise.withResolvers();
  const refusal = "The command was cancelled while the workspace was being prepared.";
  const cancel = () => cancelled.reject(vibe64Error(refusal, "vibe64_agent_session_command_cancelled"));
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([running.then(() => null, () => null), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Without routing's plan queue (a host's command service made without one), plan queue is refused. */
async function queueNoPlan() {
  throw vibe64Error("This session keeps no plan queue: nothing changed.", "vibe64_assistant_plan_queue_unavailable");
}

/**
 * Whom a session command acts for (Save, Update, services, plan queue, cross-project commands and the rest), and the
 * turn it runs in: the person whose open request the session's AI works on, and that request's turn
 * (sessionRequestPerson.js). Never whoever's request prepared the session's commands, nor an ended request's
 * submitter; no request open, no person, so a host's own checks refuse what needs one.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 */
async function requestTurn(store, sessionId) {
  const request = await readSessionRequest(store, sessionId);
  return {
    actor: openRequestPerson(request),
    turnId: requestIsOpen(request) ? toText(request.turnId) : ""
  };
}
const requestActor = async (store, sessionId) => (await requestTurn(store, sessionId)).actor;

/**
 * The plan operations of the running turn's own request, each its routing's: plan start (the person asked in chat to
 * build the plan: the running turn starts it, as Implement plan would) and plan queue (the turn puts a plan in this
 * session's queue, or with session in another session's of the project; Vibe64 answers with where it stands and the
 * line it wrote in the chat).
 * @param {{ startPlan: Function, queuePlan: Function, queuePlanInSession: Function }} routing
 * @param {string} sessionId
 * @param {{ projectSlug: string }} binding the session's command binding
 * @param {object | null} request the session's routing request
 * @param {{ operation: "start" | "queue", text?: string, session?: string }} input the command's input
 */
async function runningTurnPlan({ startPlan, queuePlan, queuePlanInSession }, sessionId, binding, request, { operation, ...fields }) {
  const turn = { messageId: request?.messageId, turnId: request?.turnId };
  // The person whose open request the turn works on, never an ended request's (sessionRequestPerson.js).
  const options = { vibe64User: openRequestPerson(request) };
  if (operation === "queue") {
    refuseUnreadFields(fields, { operation: "plan queue", fields: ["text", "session"], required: ["text"] });
    if (fields.session === undefined) return queuePlan(sessionId, { ...turn, text: fields.text }, options);
    return queuePlanInSession({
      projectSlug: binding.projectSlug,
      address: toText(fields.session),
      text: fields.text,
      sourceSession: sessionId,
      actor: options.vibe64User,
      turn
    });
  }
  refuseUnreadFields(fields, { operation: "plan start", fields: [] });
  const started = await startPlan(sessionId, turn, options);
  return { ...started, message: started.started ? "The plan is Building: start every ready item." : "The plan is running already." };
}

/**
 * Starts a Genesis pass's plan as its plan new makes it, so the plan is Building and its first built tick is saved
 * (refuseUnstartedBuild). A start the routing refuses leaves the plan ready, is logged, and is returned for the plan
 * new's answer, so the AI hears it at once rather than at its first tick (23 Dec 2026: it was swallowed). Null once
 * started. A running Master pass's pass plan names the Master pass's request on its record (`masterPass`), so that
 * request's end saves it and no other plan unchecked (automaticSaveWait.js).
 */
async function startPassPlan({ logger, startPlan }, sessionId, request) {
  try {
    const turn = { messageId: request?.messageId, turnId: request?.turnId };
    await startPlan(sessionId, { ...turn, masterPass: runningMasterPass(request) }, { vibe64User: request?.submittedBy || null });
    return null;
  } catch (error) {
    logger.warn({ sessionId, code: error?.code || "", error: error?.message }, "A pass's plan did not start automatically.");
    return {
      code: String(error?.code || ""),
      message: `Vibe64 could not start this pass's plan: ${error?.message || error} Its built ticks are refused until it starts.`
    };
  }
}

/**
 * plan check: Vibe64's run of an item's named tests, whose record alone makes the item Built, tests pass. The check goes
 * on without its caller, which waits for it only until its answer time (planCheckRuns.js).
 * @param {{ planChecks: ReturnType<typeof createPlanCheckRuns>, checkRunner: object, planCheckStack?: Function,
 *   planCheckBrowserChecksMs?: number, publishSessionChanged: PublishSessionChanged }} checks
 * @param {object} context the plan's context
 * @param {object} session the session, as checkPlanItem reads it
 * @param {string} sessionRoot
 * @param {number} item
 */
async function planItemCheck(checks, context, session, sessionRoot, item) {
  const { planChecks, checkRunner, planCheckStack, planCheckBrowserChecksMs, publishSessionChanged } = checks;
  const checked = await planChecks.check({
    key: `${sessionRoot}\0${item}`,
    context,
    item,
    runner: checkRunner,
    async start(runner) {
      // Tests' own Stack and wait; undefined ones take checkPlanItem's.
      const given = { stack: planCheckStack, browserChecksMs: planCheckBrowserChecksMs };
      const ended = await checkPlanItem(context, session, item, { runner, ...given });
      await publishSessionChanged(session.sessionId, { reason: "work-plan-changed", payload: { planNotice: "" } });
      return ended;
    }
  });
  return { ok: true, ...checked };
}

/**
 * Whether a plan command changes a pass's plan, whose session's pass-run pages then follow it: a plan new or write while
 * the session has an open pass ledger (passLedgerDone.js), or inside a running Master pass, whose first pass plan
 * publishes its page before any ledger starts. 24 Dec 2026: a pass's plan has no `Deep run:` line to key on any more.
 * @param {object} context the plan's context
 * @param {object} input the plan command's
 * @param {object | null} request the session's routing request
 */
async function passPlanChange(context, input, request) {
  if (!["new", "write"].includes(input.operation)) return false;
  return Boolean(runningMasterPass(request)) || Boolean(await openPassCounts(planDirectory(context)).catch(() => null));
}

/**
 * @param {object} dependencies
 * @param {(request: object) => Promise<object>} dependencies.listProjectSessions
 * @param {(request: object) => Promise<object>} dependencies.sendProjectMessage
 * @param {(request: object) => Promise<object>} dependencies.readProjectPreview
 * @param {(sessionId: string, input: object, options: object) => Promise<object>} dependencies.reportWorkflowOutcome
 * @param {(sessionId: string, input: object, options: object) => Promise<object>} dependencies.startPlan Starts the plan
 *   for the running turn the person asked in chat to build it: Building, as Implement plan makes it
 * @param {(sessionId: string, input: object, options: object) => Promise<object>} [dependencies.queuePlan] Puts the
 *   running turn's plan in the session's queue (routing's plan queue), answering where it stands and Vibe64's line
 * @param {(request: object) => Promise<object>} [dependencies.queuePlanInSession] Puts the running turn's plan in
 *   another session's queue of the project (projectPlanQueue.js), answering as queuePlan does
 * @param {(sessionId: string) => Promise<object>} dependencies.retryWorkspaceSetup
 * @param {(sessionId: string, input: object) => Promise<object>} dependencies.updateSessionWork the session's own Update
 * @param {(sessionId: string, input: object) => Promise<object>} dependencies.saveSessionWork the session's own Save, to
 * the destination it has now
 * @param {(sessionId: string, input: { message: unknown, vibe64User: object | null }) => Promise<string>}
 *   dependencies.recordSaveMessage records the commit message for the session's next Save with the work it describes
 * @param {(sessionId: string, time: string) => boolean} dependencies.previewStartedBefore whether the session's
 * Preview runs in a process started before `time`
 * @param {() => import("./types.js").ProblemReportsRaise | null} dependencies.readProblemReports Report a problem's raise,
 *   or null while Vibe64 starts or stops
 * @param {() => import("./types.js").SecretQuestionsService | null} dependencies.readSecretQuestions secret questions, or null while Vibe64 starts or stops
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {typeof runVibe64Command} [dependencies.runCommand]
 * @param {typeof stopVibe64Execution} [dependencies.stopExecution]
 * @param {typeof endVibe64Execution} [dependencies.endExecution] closes an agent command the host ran once it ended
 * @param {typeof stopVibe64OwnedExecutions} [dependencies.stopOwnedExecutions]
 * @param {() => readonly import("./types.js").HelperCommandGroup[]} [dependencies.readHelperCommandGroups] the
 *   vibe64-helper groups the session command serves, as they are at each call: services, those other packages
 *   registered, and a host's own
 * @param {import("./types.js").CheckRunner | null} [dependencies.checkRunner] how the host runs checks, for plan check
 * @param {(sourceRoot: string) => Promise<object>} [dependencies.planCheckStack] the Stack's checks; tests give their own
 * @param {(signal: AbortSignal) => Promise<unknown>} [dependencies.planCheckAnswerBy] when plan check answers that its
 *   item's check goes on (planCheckRuns.js); tests give their own
 * @param {number} [dependencies.planCheckBrowserChecksMs] how long an item's check waits for the runner's
 *   runsBrowserChecks() (planItemChecks.js); tests give a shorter one
 * @param {import("./agentCommandRepeats.js").NoteAgent} dependencies.noteAgent Vibe64's note to the running Main turn
 * @param {ReturnType<typeof createAgentCommandRepeats>} [dependencies.commandRepeats] each Main turn's repeated commands
 * @param {(sessionId: string) => Promise<unknown> | null} dependencies.waitForWorkspaceSetup the session's running
 *   workspace preparation, which an agent command waits for before it starts
 * @param {() => number} [dependencies.now] the clock a command's duration for its repeats is read from
 * @param {object} [dependencies.databaseServerScan] tests' own /proc, cgroup root and interval for the database server watch
 * @param {number} [dependencies.commandTimeoutMs] an agent command's limit; tests give a shorter one
 * @param {ReturnType<typeof import("./passRunPage.js").createPassRunPages>} [dependencies.passRunPages] the session's
 *   pass-run pages, which a pass's plan change keeps current
 * @param {(sessionId: string, page: object) => Promise<unknown>} dependencies.notePassRunPage shows a Master pass's
 *   new page's link in the chat (routing's noteMasterPassPage)
 */
function createAgentSessionCommandService({
  listProjectSessions,
  sendProjectMessage,
  readProjectPreview,
  reportWorkflowOutcome,
  startPlan,
  queuePlan = queueNoPlan,
  queuePlanInSession = queueNoPlan,
  retryWorkspaceSetup,
  updateSessionWork,
  saveSessionWork,
  recordSaveMessage,
  previewStartedBefore,
  readProblemReports,
  readSecretQuestions,
  logger,
  project,
  publishSessionChanged,
  runCommand = runVibe64Command,
  stopExecution = stopVibe64Execution,
  endExecution = endVibe64Execution,
  stopOwnedExecutions = stopVibe64OwnedExecutions,
  readHelperCommandGroups = () => NO_HELPER_COMMAND_GROUPS,
  checkRunner = NO_CHECK_RUNNER,
  planCheckStack,
  planCheckAnswerBy,
  planCheckBrowserChecksMs,
  noteAgent,
  commandRepeats = createAgentCommandRepeats(),
  now = Date.now,
  databaseServerScan = {},
  commandTimeoutMs = AGENT_SESSION_COMMAND_TIMEOUT_MS,
  transcriptHomes = { claudeConfigRoot: () => "", codexHome: "" },
  passRunPages = NO_PASS_RUN_PAGES,
  notePassRunPage,
  waitForWorkspaceSetup
}) {
  const projectBinding = createAgentCommandProjectBinding(project, {
    sessionRequired: ["Vibe64 session command binding is incomplete.", "vibe64_agent_session_command_binding_required"],
    projectRequired: ["Vibe64 session commands require a project.", "vibe64_agent_session_command_project_required"],
    unbound: ["This shell command is not bound to an active Vibe64 session.", "vibe64_agent_session_command_session_unbound"],
    changed: ["The shell command session no longer matches its bound project.", "vibe64_agent_session_command_project_binding_changed"]
  });
  // Each session's command executions, by project and session (projectSessionKey): a session's id is unique only within
  // its project, so closing one project's session never stops another's of the same id.
  const sessionExecutions = new Map();
  const sessionRuns = createSessionCommandRuns();
  const planChecks = createPlanCheckRuns(planCheckAnswerBy ? { answerBy: planCheckAnswerBy } : {});

  async function bindSession(sessionId = "", options = {}) {
    const { wrapperHostDir = "" } = options;
    const normalizedSessionId = toText(sessionId);
    const normalizedWrapperHostDir = toText(wrapperHostDir);
    if (!normalizedSessionId || !normalizedWrapperHostDir) {
      throw vibe64Error(
        "Vibe64 session command binding is incomplete.",
        "vibe64_agent_session_command_binding_required"
      );
    }
    const requestContext = currentProjectRequestContext();
    // Practice sessions are ordinary project sessions; no host binds a
    // learning-scoped session command any more, so one is refused.
    if (requestContext?.learningScope) {
      throw vibe64Error(
        "Session commands are unavailable in a Learning-scoped context.",
        "vibe64_agent_session_command_learning_unavailable"
      );
    }
    const binding = await projectBinding.bind(normalizedSessionId);
    // No person is kept here: each command reads whom it acts for from the session's open request (requestTurn).
    Object.assign(binding, {
      projectContext: captureProjectRequestContext(),
      wrapperHostDir: path.resolve(normalizedWrapperHostDir)
    });
    return { ...binding, ok: true, sessionId: normalizedSessionId };
  }

  /**
   * Runs operation in the session's bound project: the one named (`projectSlug`, the project its command server was
   * prepared in), else the request's, else the only one that bound a session of that id.
   * @param {string} sessionId
   * @param {Function} operation
   * @param {{ projectSlug?: string }} [session]
   */
  async function runInSessionProject(sessionId, operation, { projectSlug = "" } = {}) {
    const normalizedSessionId = toText(sessionId);
    const runBound = () => projectBinding.run(normalizedSessionId, async (binding, projectRecord) => {
      const store = await project.createSessionStore({
        sessionId: normalizedSessionId
      });
      const descriptor = await store.readSessionSourceDescriptor(normalizedSessionId);
      const sourceRoot = sessionSourcePath({
        ...descriptor,
        id: normalizedSessionId,
        sessionId: normalizedSessionId
      });
      if (!sourceRoot) {
        throw vibe64Error(
          "The active Vibe64 session source is unavailable.",
          "vibe64_agent_session_command_source_unavailable"
        );
      }
      return operation({
        binding,
        store,
        descriptor,
        project: projectRecord,
        sourceRoot: path.resolve(sourceRoot)
      });
    }, { projectSlug });
    const bound = projectBinding.get(normalizedSessionId, { projectSlug });
    return runWithProjectRequestContext(bound?.projectContext || {}, runBound);
  }

  /**
   * Runs a session command in its bound project: once the binding is checked, a field the command does not read, or
   * a missing one it needs, is refused before it acts (SESSION_COMMAND_FIELDS).
   */
  function runSessionCommand(sessionId, name, input, operation) {
    return runInSessionProject(sessionId, (bound) => {
      refuseUnreadFields(input, SESSION_COMMAND_FIELDS[name]);
      return operation(bound);
    });
  }

  const watchDatabaseServers = commandDatabaseServerWatch({ ...databaseServerScan, logger, noteAgent, requestTurn });
  const helperGroups = createHelperGroupRunner({ groups: readHelperCommandGroups, runInSessionProject, requestTurn, sessionRuns });

  async function listProject(sessionId, input) {
    return runSessionCommand(sessionId, "listProject", input, async ({ binding, store }) => {
      return listProjectSessions({
        projectSlug: toText(input.projectSlug),
        sourceProject: binding.projectSlug,
        sourceSession: sessionId,
        actor: await requestActor(store, sessionId, binding)
      });
    });
  }

  async function messageProject(sessionId, input) {
    return runSessionCommand(sessionId, "messageProject", input, async ({ binding, store }) => {
      return sendProjectMessage({
        projectSlug: toText(input.projectSlug),
        message: toText(input.message),
        ...(input.destinationSessionId !== undefined ? { destinationSessionId: toText(input.destinationSessionId) } : {}),
        messageId: toText(input.messageId) || randomUUID(),
        sourceProject: binding.projectSlug,
        sourceSession: sessionId,
        actor: await requestActor(store, sessionId, binding)
      });
    });
  }

  async function projectPreview(sessionId, input) {
    return runSessionCommand(sessionId, "projectPreview", input, async ({ binding, store }) => {
      return readProjectPreview({
        projectSlug: toText(input.projectSlug),
        ...(input.destinationSessionId !== undefined ? { destinationSessionId: toText(input.destinationSessionId) } : {}),
        sourceProject: binding.projectSlug,
        sourceSession: sessionId,
        actor: await requestActor(store, sessionId, binding)
      });
    });
  }

  async function renameSession(sessionId, input) {
    return runSessionCommand(sessionId, "renameSession", input, async ({ store }) => {
      const sessionName = await store.writeSessionLabel(sessionId, input.name);
      await publishSessionChanged(sessionId, { reason: "session-renamed", payload: { clientRefresh: { includeList: true } } });
      return { ok: true, sessionId, sessionName };
    });
  }

  async function sessionStatus(sessionId, input = {}) {
    return runSessionCommand(sessionId, "sessionStatus", input, ({ descriptor, project: projectRecord, sourceRoot, store }) => readAgentSessionStatus({
      descriptor,
      project,
      projectRecord,
      sessionId,
      sourceRoot,
      store
    }));
  }

  /**
   * Runs the session's complete declared setup again, like Retry on its card.
   * It returns once preparation starts; session status reports the result.
   */
  async function retrySetup(sessionId, input = {}) {
    return runSessionCommand(sessionId, "retrySetup", input, async () => {
      const setup = await retryWorkspaceSetup(sessionId);
      if (setup?.ok === false) return setup;
      const state = workspaceSetupState(setup?.state);
      return {
        ok: true,
        sessionId,
        workspaceSetup: { status: state.status, currentLabel: state.currentLabel, diagnostic: state.diagnostic },
        next: state.status === "running"
          ? "Workspace setup is running. Read vibe64-helper session status --json until workspaceSetup.status is no longer running."
          : ""
      };
    });
  }

  /**
   * Runs the session's own Update, the one its Update button runs, for the person whose request the AI is working
   * on, and answers with what moved and what to do next. The AI runs it from inside its own turn: Update holds the
   * session only while it changes files, keeps the AI's unsaved work, and steers no turn, since this answer already
   * says which files changed. `reviewedConflictId` applies a repaired conflict; `fromBranch` brings that branch in.
   * @param {string} sessionId
   * @param {{ fromBranch?: string, reviewedConflictId?: string }} input
   */
  async function updateSession(sessionId, input = {}) {
    return runSessionCommand(sessionId, "updateSession", input, async ({ binding, store }) => {
      const startedAt = new Date().toISOString();
      const reviewedConflictId = toText(input.reviewedConflictId);
      const result = await updateSessionWork(sessionId, {
        ...(toText(input.fromBranch) ? { fromBranch: toText(input.fromBranch) } : {}),
        ...(reviewedConflictId ? { reviewedConflictId } : {}),
        requestedByAgent: true,
        vibe64User: await requestActor(store, sessionId, binding)
      });
      const setup = workspaceSetupStateFromMetadata({
        [WORKSPACE_SETUP_METADATA_NAME]: await store.readMetadataValue(sessionId, WORKSPACE_SETUP_METADATA_NAME)
      });
      return {
        sessionId,
        ...agentSessionUpdateAnswer(result, {
          previewStartedBefore: previewStartedBefore(sessionId, startedAt),
          setupRunning: setup.status === "running"
        }, toText(input.fromBranch))
      };
    });
  }

  /**
   * `vibe64-helper session save-message`: records the commit message the session's next Save uses for the work as it
   * is now, checked as Save's Helper subject is, or answers the one recorded when no message is given.
   * @param {string} sessionId
   * @param {{ message?: string }} input
   */
  function saveMessage(sessionId, input = {}) {
    return runSessionCommand(sessionId, "saveMessage", input, async ({ binding, store }) => {
      if (input.message === undefined) {
        return { ok: true, sessionId, message: await recordedSessionSaveMessage(store, sessionId) };
      }
      const message = await recordSaveMessage(sessionId, {
        message: input.message,
        vibe64User: await requestActor(store, sessionId, binding)
      });
      return { ok: true, sessionId, message };
    });
  }

  /**
   * `vibe64-helper session save`: the session's own Save, for the main chat's AI while its Automatically save
   * changes is on (`runAgentSessionSave` decides whose command it is).
   * @param {string} sessionId
   */
  function saveSession(sessionId, input = {}) {
    return runSessionCommand(sessionId, "saveSession", input, async ({ binding, store }) => ({
      sessionId,
      ...await runAgentSessionSave({ actor: () => requestActor(store, sessionId, binding), saveSessionWork, sessionId, store })
    }));
  }

  const managePlan = (sessionId, input) => loggedPlanCommand(logger, sessionId, input, runPlanCommand, now);

  async function runPlanCommand(sessionId, input, stages) {
    const startedAtMs = now();
    return runInSessionProject(sessionId, async ({ binding, store, descriptor, sourceRoot: source }) => {
      // The session's binding, store and records, then the chat's request.
      stages.add("session", now() - startedAtMs);
      const request = JSON.parse(await stages.time("session", () => store.readMetadataValue(sessionId, "assistant_routing_request")) || "null");
      const { operation, ...fields } = input;
      if (operation === "outcome") {
        refuseUnreadFields(fields, OUTCOME_FIELDS);
        return reportWorkflowOutcome(sessionId, input, { vibe64User: request?.submittedBy || null });
      }
      if (["start", "queue"].includes(operation)) {
        return runningTurnPlan({ startPlan, queuePlan, queuePlanInSession }, sessionId, binding, request, input);
      }
      const role = assistantPlanRole(request);
      const context = { runtime: { store }, session: { sessionId } };
      // An item's check is Vibe64's run, never the agent's word: only its record makes the item Built, tests pass.
      if (operation === "check") {
        refuseUnreadFields(fields, { operation: "plan check", fields: ["item"] });
        const session = { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId };
        const checks = { planChecks, checkRunner, planCheckStack, planCheckBrowserChecksMs, publishSessionChanged };
        return planItemCheck(checks, context, session, store.paths(sessionId).sessionRoot, input.item);
      }
      // Only an explicit start builds a plan: Implement plan, Resume, or plan start, which a turn runs when the person
      // asked in chat to build it. A Senior or Junior turn's tick that marks an item built on a plan nothing started is
      // refused, naming plan start (23 Dec 2026: a Senior chat asked only to add an item ticked one built, and a
      // backstop that started the plan from that tick had it Building with no Implement plan). The backstop was for
      // whs2's turn on 11 Dec ("Plan ready: 1 of 18 built" while it built Plan B the person had approved in chat): such
      // a turn now hears to run plan start at its first tick, so its plan is Building from then, as the backstop had it.
      if (operation === "write" && ["senior", "junior"].includes(role)) await refuseUnstartedBuild(context, input);
      if (operation === "complete" && role === "review") await refuseStaleCompletion(context);
      // Inside a running Master pass the next pass's plan new replaces a completed plan whose archive had not run yet,
      // archiving it with no question: Vibe64 archives a completed plan anyway (finishPlan).
      const replacesCompleted = operation === "new" && runningMasterPass(request) &&
        (await readWorkPlan(context).catch(() => null))?.status === "completed";
      let result;
      try {
        // The AI's change records the session's source as it is now: the plan view counts the files changed since.
        result = await manageWorkPlan(context, replacesCompleted ? { ...input, archiveCurrent: true } : input, role, {
          sourceState: () => sessionSourceState(store, sessionId, descriptor), sourceRoot: source, agent: true, stages
        });
      } catch (error) {
        // A turn whose role only ticks hears which turn it is and how the person gets the change.
        throw error?.code === "vibe64_work_plan_read_only" ? readOnlyPlanRefusal(request) : error;
      }
      if (await passPlanChange(context, input, request)) {
        const sourceRoot = async () =>
          sessionSourcePath({ ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId });
        void followPassPlan({ passRunPages, notePassRunPage, logger }, sessionId, sourceRoot, request);
      }
      // A new plan's changes start at the session's HEAD now, whatever an earlier plan recorded (E71, 8 Dec 2026: a base
      // from 29 Nov stayed a new plan's after 258 saved commits came in by Update, and its Review read them all); a plan
      // reopened goes on from the base recorded for it, or HEAD where none is.
      if (input.operation === "new") await rememberAfterPlanBase(store, { ...descriptor, sessionId });
      // A Genesis pass makes its plan to build it: its plan new is the start plan start records (startPassPlan), only
      // while the pass's request is open (never one that ended, a stop included).
      const planStartRefused = input.operation === "new" && assistantTaskPurpose(request?.task) === "pass" && requestIsOpen(request)
        ? await startPassPlan({ startPlan, logger }, sessionId, request)
        : null;
      if (input.operation === "reopen") await rememberAfterPlanBase(store, { ...descriptor, sessionId }, { onlyWhenUnset: true });
      if (!["read", "history"].includes(input.operation)) {
        await stages.time("publish", () => publishSessionChanged(sessionId, { reason: "work-plan-changed", payload: { planNotice: result.notice || "" } }));
      }
      // An archive or a replacement drops the plan's state: the session list reads it again.
      if (dropsPlanState(input)) await stages.time("publish", () => publishSessionChanged(sessionId, { reason: PLAN_STATE_CHANGED }));
      const answer = {
        ok: true,
        ...result,
        ...(planStartRefused ? { planStartRefused } : {}),
        ...(input.operation === "read" ? {
          workflow: request?.workflow ? {
            messageId: request.messageId,
            turnId: request.turnId || "",
            stage: request.stage,
            status: request.status
          } : null
        } : {})
      };
      // The command prints this answer and may cut its page sooner (printedPageEnd): where a current plan's first page
      // ends as printed is all a write without readThrough can have been built from (recordPrintedFirstPage).
      if (input.operation === "read" && input.all !== true && !input.archiveId && !input.summary && !(Number(input.offset) > 0) && result.available) {
        await recordPrintedFirstPage(context, answer, printedPageEnd(answer));
      }
      return answer;
    });
  }

  const raiseProblem = createAgentRaiseProblemCommand({ readProblemReports, runInSessionProject, requestActor });
  const manageSecrets = createAgentSecretCommand({ readSecretQuestions, runInSessionProject, requestActor });
  // The session's read coverage, for its agents' commands: what they received, judged by the reads the editor saw.
  const coverageFor = async ({ store, descriptor }, sessionId) => sessionReadCoverage({
    session: { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId },
    sessionRoot: store.paths(sessionId).sessionRoot,
    homes: transcriptHomes
  });
  // vibe64-helper coverage: what the session's agents received, judged by read coverage.
  const readSessionCoverage = createAgentCoverageCommand({ runInSessionProject, coverageFor });
  // vibe64-helper pass: a pass's ledger beside the plan, ticked by the reads read coverage saw; a change to it updates the
  // session's pass pages, as a plan change does (at most every 30 s, never waited on).
  const managePass = createAgentPassCommand({
    runInSessionProject, coverageFor, ledgerChanged: (change) => passRunPages.refreshSoon(change)
  });

  // The engines' hooks: every Read and shell command an agent ran, with what it returned, recorded in the session's read
  // log as what it proves (readCoverage/readCoverageHooks.js).
  // Only the session's own files are read for it: its source and its connected copies.
  const recordAgentRead = (sessionId, input = {}) => runInSessionProject(sessionId, async ({ store, descriptor }) => ({
    ok: true,
    reads: await recordSessionHookEvent({
      session: { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId },
      sessionRoot: store.paths(sessionId).sessionRoot,
      engine: String(input.engine || ""),
      event: input.event
    })
  }));

  // vibe64-helper reply: the AI's answer to a message the person sent while it worked, shown in the chat.
  const replyToSteer = createAgentReplyCommand({ runInSessionProject, requestTurn, publishSessionChanged });

  async function execute(input = {}, context = {}) {
    input.signal?.throwIfAborted();
    const command = decodedCommand(input.commandBase64);
    if (!command) {
      return commandLineFailure(
        "Vibe64 session command input is invalid.",
        "vibe64_agent_session_command_invalid",
        { exitCode: 2 }
      );
    }
    const cwd = await sessionCommandCwd(input.cwd, context.sourceRoot);
    if (cwd.ok === false) {
      return cwd;
    }
    const runtimeConfigEnv = await loadProjectExecutionEnv({
      project,
      session: { ...context.descriptor, sessionId: toText(input.sessionId) }
    });
    const commandId = randomUUID();
    const commandRun = await createCommandRun(context.binding.wrapperHostDir, commandId, command);
    const { outputPath, resultPath } = commandRun;
    const childEnv = { ...sanitizedCommandEnvironment(input.env), ...genesisParserEnvironment(), ...commandRun.env };
    const projectSlug = context.binding.projectSlug;
    input.signal?.throwIfAborted();
    const started = await runCommand({
      actor: "app",
      allowedRoots: cwd.allowedRoots,
      args: [],
      baseEnv: childEnv,
      command: runnerHostPath(context.binding.wrapperHostDir),
      cwd: cwd.cwd,
      envPolicy: "session",
      execution: {
        kind: "job",
        label: "Agent command",
        lifecycle: "service",
        operationId: `agent-command-${shortCommandHash(commandId)}`,
        ownerId: toText(input.sessionId),
        projectSlug,
        sessionId: toText(input.sessionId)
      },
      inheritProcessEnv: false,
      mode: "detached",
      project: {
        ...context.project,
        runtimeConfigEnv,
        slug: projectSlug
      },
      purpose: "terminal",
      runtimes: VIBE64_INTERACTIVE_RUNTIME_PACKS,
      session: {
        ...context.descriptor,
        sessionId: toText(input.sessionId),
        sourcePath: context.sourceRoot
      },
      shimDirs: withGenesisCommandShim([context.binding.wrapperHostDir]),
      tempDirectory: cwd.tempDirectory,
      timeout: commandTimeoutMs
    });
    const executionId = toText(started?.execution?.id);
    if (started?.ok !== true || !executionId) {
      await removeTree(commandRun.root).catch(() => null);
      return commandLineFailure(
        toText(started?.error || started?.stderr || started?.output) || "Vibe64 could not start this session command.",
        toText(started?.code) || "vibe64_agent_session_command_start_failed"
      );
    }
    const executionsKey = projectSessionKey(toText(input.sessionId), projectSlug);
    const executions = sessionExecutions.get(executionsKey) || new Set();
    executions.add(executionId);
    sessionExecutions.set(executionsKey, executions);
    // The runner's pid as its start answered it, this host's: in the command's own process space its own is another.
    const stopWatching = watchDatabaseServers({
      context, executionId, outputPath, runnerPid: Number(started.pid), sessionId: input.sessionId
    });
    try {
      const exitCodeText = await waitForSessionCommand(resultPath, { ...input, command, timeoutMs: commandTimeoutMs });
      const exitCode = Number.parseInt(exitCodeText, 10);
      const output = await readBoundedFile(outputPath).catch((error) => (
        error?.code === "ENOENT" ? "" : Promise.reject(error)
      ));
      const normalizedExitCode = Number.isInteger(exitCode) ? exitCode : 1;
      await closeEndedCommand({ endExecution, logger }, executionId, normalizedExitCode);
      return agentCommandResult(started.execution, normalizedExitCode, output);
    } catch (error) {
      await stopExecution(executionId, {
        reason: error?.code || "agent-session-command-failed"
      }).catch(() => null);
      if (error?.code !== "vibe64_agent_session_command_timeout") throw error;
      // What the command wrote stays its answer, with why it ended.
      return {
        execution: started.execution,
        ...sessionCommandTimeoutFailure(await readBoundedFile(outputPath).catch(() => ""))
      };
    } finally {
      stopWatching();
    }
  }

  const repeats = createTurnCommandRepeats({
    commandRepeats, logger, noteAgent, now, publishSessionChanged, requestTurn, runInSessionProject
  });

  /**
   * @param {object} input the agent's command
   * @param {{ projectSlug?: string }} [session] the project the session's command server was prepared in
   */
  async function run(input = {}, { projectSlug = "" } = {}) {
    const startedAtMs = Date.now();
    const sessionId = toText(input.sessionId);
    const counted = repeats.begin(sessionId, input.commandBase64, projectSlug);
    const tracked = sessionRuns.track(sessionId, input.signal, projectSlug);
    let result;
    try {
      if (!sessionId) {
        throw vibe64Error(
          "Vibe64 session command session id is required.",
          "vibe64_agent_session_command_session_required"
        );
      }
      await untilPreparationEnds(waitForWorkspaceSetup(sessionId), tracked.signal);
      result = await runInSessionProject(
        sessionId,
        (context) => execute({ ...input, signal: tracked.signal }, context),
        { projectSlug }
      );
    } catch (error) {
      const payload = vibe64ErrorResponse(error, {
        fallbackCode: "vibe64_agent_session_command_failed",
        fallbackMessage: "Vibe64 session command failed."
      });
      result = commandLineFailure(payload.error, payload.code);
    } finally {
      tracked.end();
    }
    logCommandFinished(logger, sessionId, result, startedAtMs);
    // A command that ran counts toward its turn's repeats, once it has answered; one refused before it started does not.
    if (result?.execution?.id) counted();
    return result;
  }

  async function closeAllForSession(sessionId = "") {
    const normalizedSessionId = toText(sessionId);
    const binding = projectBinding.forget(normalizedSessionId);
    // Its project's: another project's session of the same id keeps its own (else every one of that id).
    const projectSlug = toText(binding?.projectSlug) || toText(currentProjectRequestContext()?.slug);
    // Its executions no longer act for it (sessionPeer.js).
    forgetVibe64SessionExecutions(normalizedSessionId, projectSlug);
    sessionRuns.cancelSession(normalizedSessionId, projectSlug);
    repeats.forget(normalizedSessionId, projectSlug);
    const executionsKey = projectSessionKey(normalizedSessionId, projectSlug);
    const executions = [...(sessionExecutions.get(executionsKey) || [])];
    sessionExecutions.delete(executionsKey);
    const owned = await stopOwnedExecutions({
      ownerId: normalizedSessionId, sessionId: normalizedSessionId, ...(projectSlug ? { projectSlug } : {})
    }, { reason: "session-close" })
      .catch(() => ({ supported: false }));
    const proofs = owned?.supported === true
      ? (Array.isArray(owned.processExitProofs) ? owned.processExitProofs : [owned])
      : await Promise.all(executions.map((executionId) => (
        stopExecution(executionId, {
          reason: "session-close"
        }).catch((error) => ({
          error: error?.message || String(error),
          executionId,
          ok: false
        }))
      )));
    const closed = await commandServers.closeForSession(normalizedSessionId);
    const stoppedExecutionCount = owned?.supported === true
      ? Number(owned.closed || 0)
      : proofs.filter((proof) => proof?.stopped === true).length;
    if (binding?.wrapperHostDir) {
      await removeTree(commandRunsHostPath(binding.wrapperHostDir)).catch(() => null);
    }
    return {
      closed: closed + stoppedExecutionCount,
      ok: proofs.every((proof) => proof?.ok !== false || proof?.code === "vibe64_execution_not_found"),
      processExitProofs: proofs
    };
  }

  return Object.freeze({
    logger,
    bindSession,
    closeAllForSession,
    renameSession,
    listProject,
    messageProject,
    projectPreview,
    sessionStatus,
    retrySetup,
    updateSession,
    saveMessage,
    saveSession,
    managePlan,
    raiseProblem,
    manageSecrets,
    readSessionCoverage,
    managePass,
    recordAgentRead,
    replyToSteer,
    run,
    summarizeTurnCommands: repeats.summarize,
    // Read when a session's commands are written, so a group a package registered after this service was made is listed.
    get helperGroups() {
      return helperGroups.listing();
    },
    runHelperGroup: helperGroups.run
  });
}

/**
 * @param {object} options
 * @param {AgentSessionCommandService} options.commandService
 * @param {string} [options.sessionId]
 * @param {string} [options.wrapperHostDir]
 */
async function prepareAgentSessionCommand({
  commandService,
  sessionId = "",
  wrapperHostDir = ""
}) {
  const normalizedSessionId = toText(sessionId);
  const normalizedWrapperHostDir = toText(wrapperHostDir);
  if (!normalizedSessionId || !normalizedWrapperHostDir) {
    return { env: {}, ok: false };
  }
  assertSessionTempRootFits(); // a TMPDIR too long for its sessions' sockets stops the AI here, naming the fix
  await commandService.bindSession(normalizedSessionId, {
    wrapperHostDir: normalizedWrapperHostDir
  });
  // The session control's file holds its control token, never the shell-execution token managed child commands lack.
  const controlFilePath = agentControlFilePath(normalizedWrapperHostDir, "session");
  await Promise.all([
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-plan"), planCommandSource(SESSION_RENAME_CONTROL_ENV, controlFilePath)),
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-raise-problem"), raiseProblemCommandSource(SESSION_RENAME_CONTROL_ENV, controlFilePath)),
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-secret"), secretCommandSource(SESSION_RENAME_CONTROL_ENV, controlFilePath)),
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-coverage"), coverageCommandSource(SESSION_RENAME_CONTROL_ENV, controlFilePath)),
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-pass"), passCommandSource(SESSION_RENAME_CONTROL_ENV, controlFilePath)),
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-reply"), replyCommandSource(SESSION_RENAME_CONTROL_ENV, controlFilePath)),
    writeExecutableFileIfChanged(path.join(normalizedWrapperHostDir, "vibe64-session"), sessionRenameCommandSource(controlFilePath)),
    writeExecutableFileIfChanged(wrapperHostPath(normalizedWrapperHostDir), commandWrapperSource()),
    writeExecutableFileIfChanged(runnerHostPath(normalizedWrapperHostDir), commandRunnerSource()),
    writeHelperGroupClient(normalizedWrapperHostDir, controlFilePath, commandService.helperGroups)
  ]);
  const socketPath = commandSocketHostPath(normalizedWrapperHostDir);
  const server = await commandServers.ensure({ commandService, sessionId: normalizedSessionId, socketPath });
  const control = {
    socketPath: server.socketPath,
    sessionId: normalizedSessionId,
    generationId: server.generationId,
    token: server.controlToken
  };
  await writeAgentControlFile(controlFilePath, control);
  return {
    controlGenerationId: server.generationId,
    env: {
      [SESSION_RENAME_CONTROL_ENV]: JSON.stringify(control),
      [VIBE64_AGENT_SESSION_COMMAND_CONTRACT_VERSION_ENV]: AGENT_SESSION_COMMAND_CONTRACT_VERSION,
      [VIBE64_AGENT_SESSION_COMMAND_GENERATION_ENV]: server.generationId,
      [VIBE64_AGENT_SESSION_COMMAND_SESSION_ID_ENV]: normalizedSessionId,
      [VIBE64_AGENT_SESSION_COMMAND_SOCKET_ENV]: socketPath,
      [VIBE64_AGENT_SESSION_COMMAND_TOKEN_ENV]: server.token,
      [VIBE64_WRAPPER_ENV]: wrapperHostPath(normalizedWrapperHostDir)
    },
    hostSocketPath: socketPath,
    hostWrapperPath: wrapperHostPath(normalizedWrapperHostDir),
    ok: true
  };
}

export {
  createAgentSessionCommandService,
  passPlanChange,
  prepareAgentSessionCommand
};
