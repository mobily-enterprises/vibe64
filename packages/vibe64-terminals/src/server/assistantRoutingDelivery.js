import path from "node:path";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { workPlanItemsKey, workPlanStartNote, workPlanStep } from "../shared/assistantWorkPlan.js";
import { turnSourceStart } from "./planSourceChanges.js";
import { workPlanInstructions } from "./assistantWorkPlanInstructions.js";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import {
  VIBE64_ASSISTANT_SELECTION_METADATA,
  serializeVibe64AssistantSelection,
  sameVibe64AssistantSelection,
  vibe64AssistantSelectionFromMetadata
} from "@local/vibe64-runtime/shared";
import {
  assistantModePrompt,
  assistantWorkflowInstructions,
  assistantGoalIsActive,
  assistantWorkflowRole,
  assistantRunsPlanReview
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantTaskPurpose, uiPassRequest } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import {
  assistantRunsWholeChecks,
  assistantWholeChecksInstructions
} from "@local/vibe64-runtime/shared/assistantWholeChecks";
import {
  failure,
  activeMessage,
  withSelection,
  usesWorkPlan,
  worksPlan,
  receiptTurnId,
  recentVisibleMessages,
  fromAnotherSession,
  runsFullTestSuite,
  savesAutomatically
} from "./assistantRoutingRequests.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { runWithoutActionRequest } from "@local/vibe64-core/server/projectRequestContext";

// What the turn of a message the person sent while the plan is stopped (shared/planState.js) hears before it.
// It lets the AI talk about anything (item 27, 8 Dec 2026): Retry and Fix it are named only for a person who asks to go on.
// Automatic save waits meanwhile (automaticSaveWait.js), so the turn never promises it.
const PLAN_STOPPED_NOTE = "This chat's plan is stopped, and your reply doesn't change that. Answer the message below as a request of " +
  "its own: don't continue the plan's items or its Review and Deslop, and report your outcome without the plan's revisions. " +
  "Don't steer your reply back to the plan: only if the person asks to go on with it, tell them to choose Retry or Fix it above the message box. " +
  "Nothing is saved automatically while the plan is stopped, and vibe64-helper session save refuses: never say this work will be saved automatically.";
// The same, where the plan stopped because the AI needed the person's answer: this message is likely it, and Retry
// carries the plan on with it (the owner, 11 Dec 2026: answering, then a button, "But it should say 'retry'").
const PLAN_ANSWER_NOTE = "This chat's plan stopped because you needed the person's answer, and the message below is likely " +
  "it. Take it in and say briefly what you will do with it, then tell them to press Retry above the message box to carry the " +
  "plan on with it. Don't continue the plan's items or its Review and Deslop in this turn, and report your outcome without " +
  "the plan's revisions. Nothing is saved automatically while the plan is stopped, and vibe64-helper session save refuses: " +
  "never say this work will be saved automatically.";
// What a turn that starts while the plan's final check runs on the host hears before its message: the check goes on, and
// a code change makes it run again (assistantRoutingPlanChecks.js); automatic save waits for it. Where an AI turn runs
// the check, admission stops the plan first, and PLAN_STOPPED_NOTE applies.
const PLAN_CHECKING_NOTE = "The plan's final check is running in the background. Your messages don't stop it; only the person's Stop does. " +
  "If this turn changes the code, the check's result won't count: the plan stops and Resume runs it on the new code. " +
  "Nothing is saved automatically, and vibe64-helper session save refuses, until the check passes.";
// What another session's message (projectMessage.js) hears before it in a chat with a plan: admission makes it a request
// of its own, never a stage of the plan.
const PROJECT_MESSAGE_NOTE = "This is another session's message: answer it as a request of its own; it does not continue this chat's plan.";

/**
 * The names of the session's own copies of its connected repositories, each at ../connected/<name>.
 * @param {{ metadata?: Record<string, string> }} session
 */
function connectedCopyNames(session) {
  return sessionConnectedRoots(session).map((root) => path.basename(root));
}

/**
 * What started a follow-up turn Vibe64 sends by itself, as its session timeline line names it in place of a request:
 * its step (the plan's Verification in an AI turn, a resume after an interruption, or the request's next stage: planning,
 * implementation, Senior's review or the plan's Review and Deslop).
 * @param {object} state the routing request being delivered
 * @param {{ checks: boolean }} step
 */
function followupTimelineTrigger(state, { checks }) {
  const name = checks ? "whole-checks" : state.followup?.resume === true ? "resume"
    : assistantRunsPlanReview(state) ? "plan-review" : state.stage || "implementation";
  return `follow-up:${name}`;
}

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * Delivery of a routed request, or of its follow-up, to the chosen AI, and the attribution its turn carries.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, input: object, context: object) => Promise<object>} dependencies.dispatch
 * @param {(sessionId: string, selection: object, context: object) => Promise<unknown>} dependencies.prepareSelection
 * @param {(sessionId: string, context: object) => Promise<object>} dependencies.interrupt
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, which each delivery names
 */
function createAssistantRoutingDelivery({
  routingState,
  records,
  decisions,
  serverRun,
  agent,
  dispatch,
  prepareSelection,
  interrupt,
  logger,
  turnShellRuns
}) {
  /**
   * Delivers the request's turn: the person's message, or its follow-up (`followup`). A follow-up Vibe64 sends by
   * itself runs without any request and names its step in its timeline line; one the person's Continue sends
   * (`context.continuedByPerson`) is theirs, under their request.
   */
  async function deliver(sessionId, context, state, followup = false, inspectionOnly = false) {
    if (!routingState.allowAuto && state.mode === "auto") {
      throw failure("Auto is available in Main chat only. Cancel this request and choose Senior or Junior.", "vibe64_assistant_routing_auto_delivery_unavailable");
    }
    const store = context.runtime.store;
    context = { ...context, vibe64User: state.submittedBy };
    const modelRole = assistantWorkflowRole(state);
    const taskPurpose = assistantTaskPurpose(state.task);
    const role = state.stage === "review" && modelRole === "senior" ? "review" : modelRole;
    // The plan's Review and Deslop: one Senior turn over the plan's changes that completes the plan.
    const planReview = assistantRunsPlanReview(state);
    // The plan's Verification, when no host runner runs it: Senior runs it once, in its own turn.
    const checks = assistantRunsWholeChecks(state);
    // A follow-up Vibe64 sends by itself is Vibe64's message in the chat, never the person's (11 Dec 2026: the owner saw
    // "Why couldn't the final check run?" in their own bubble and asked who wrote it); the person's Continue is theirs.
    const automatic = followup && context.continuedByPerson !== true;
    // So is a failed final check's automatic fix from its first turn, a request of its own (`automaticFix`; 14 Dec 2026:
    // the owner saw "Fix what stopped the plan." in their own bubble and asked who sent it).
    const vibe64Sent = (followup || state.automaticFix === true) && context.continuedByPerson !== true;
    const vibe64Sends = vibe64Sent ? { actorId: "app", actorDisplayName: "Vibe64" } : {};
    const selection = state.assignments[modelRole];
    const input = activeMessage(state);
    const messageId = input.messageId || state.messageId;
    const displayMessage = input.displayMessage || input.message;
    const selectedContext = withSelection(context, selection);
    // The connection the request's decision holds: validateDecision below may move a follow-up to the account connected now.
    const holdToDecision = () => {
      selectedContext.expectedConnectionIdentity = decisions.destinations(state.decision || {})[modelRole]?.connectionIdentity;
    };
    holdToDecision();
    const uncertain = state.delivery === "uncertain";
    if (uncertain || state.attemptedMessageId === messageId) {
      // An inspection that fails decides nothing: the receipt stays unknown.
      const receipt = await agent.inspectMessageAdmission(sessionId, { messageId, threadId: state.threadId }, selectedContext)
        .catch(error => {
          logOperationalEvent(logger, "warn", {
            component: "vibe64.assistant_routing",
            event: "vibe64.assistant_routing.admission_inspection_failed",
            sessionId,
            messageId,
            code: error?.code,
            error: error?.message
          }, "A routed request's delivery could not be checked; it stays unconfirmed.");
          return null;
        });
      // Only the AI's proof that it never received the attempt makes it
      // unsent; a retry then sends it normally.
      if (receipt?.admission === "not-admitted") {
        delete state.attemptedMessageId;
        state.delivery = followup ? "pending" : "failed";
        state.status = "complete";
        await records.save(context, state);
        if (inspectionOnly) return { status: "not-sent", messageId, error: "This request was not sent." };
      } else {
        if (inspectionOnly && receipt?.admission !== "accepted") return { ok: false, delivered: false, messageId };
        if (receipt?.admission !== "accepted") {
          throw failure(
            "Delivery is uncertain. Check delivery asks again without sending it twice; or Cancel this request so other messages can be sent.",
            "vibe64_assistant_routing_delivery_uncertain"
          );
        }
        await store.writeConversationUserMessage(sessionId, {
          messageId,
          text: displayMessage,
          attachments: followup ? [] : state.input.displayAttachments,
          turnMetadata: {
            ...(!followup ? state.input.turnMetadata : {}),
            assistantSelection: selection,
            assistantRouting: attribution(state, followup),
            ...vibe64Sends
          }
        });
        state.status = "working";
        state.delivery = "accepted";
        // The attempt's own run (saved with it) sent this turn, which may have been an earlier one.
        state.turnId = receiptTurnId(receipt);
        delete state.error;
        await records.save(context, state);
        return { ok: true, delivered: true, messageId, threadId: state.threadId };
      }
    }
    // Explicit inspection may use only the original uncertain-receipt branch.
    // It cannot continue into selection, preparation or native dispatch.
    if (inspectionOnly) return null;
    // A temporary chat has no automatic follow-ups, but continues a turn an interruption ended like Main chat does.
    if (followup && !routingState.allowAuto && state.followup?.resume !== true) {
      throw failure("Automatic follow-ups run in Main chat only. Cancel this follow-up and send a new request.", "vibe64_assistant_routing_followup_main_chat_only");
    }
    if (state.stopped) throw failure("This request was stopped. Send a new request to continue.", "vibe64_assistant_routing_delivery_stopped");
    await decisions.validateDecision(context, state, followup);
    holdToDecision();
    records.mark(state.messageId, "deliver-validated");
    const currentSelection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
    const expected = followup ? state.deliverySelection : state.observedSelection;
    const { goal, pinned } = await records.currentGoal(sessionId, context);
    const workflow = assistantGoalIsActive(goal) && pinned?.workflowEngineId;
    if ((workflow && workflow !== state.workflowEngineId) ||
        !sameVibe64AssistantSelection(currentSelection, expected) &&
          !sameVibe64AssistantSelection(currentSelection, state.deliverySelection)) {
      throw failure("The orchestrator changed while this request was being prepared. Cancel it and send a new request.", "vibe64_assistant_routing_orchestrator_changed");
    }
    if (state.helper) throw failure("The routing helper still needs cleanup before this request can be delivered.", "vibe64_assistant_routing_delivery_cleanup_required");
    const native = await agent.sessionState(sessionId, context);
    if (native?.turn?.active) throw failure("Wait for the current turn to finish before sending a new request.", "vibe64_assistant_routing_turn_active");
    // The goal read above is already inside this same exclusive section.
    if (followup && assistantGoalIsActive(goal)) {
      state.status = "complete";
      state.error = "The goal runs, so this request's next step didn't start.";
      await records.save(context, state);
      return { ok: true, skipped: true };
    }
    if (followup && (native?.pendingRequests?.length || native?.turn?.waitingForInput)) {
      throw failure("Answer the pending question or approval before continuing.", "vibe64_assistant_routing_question_pending");
    }
    if (followup) {
      const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
      const messages = await recentVisibleMessages(store, sessionId, 5);
      if ((plan?.revision || null) !== state.followup.planRevision ||
          JSON.stringify(messages) !== JSON.stringify(state.followup.messages) || usesWorkPlan(state) &&
            plan?.status !== "active" &&
            // The plan's Review and Deslop, and the AI turn that runs its final check, work a plan that review completed.
            !((state.stage === "review" || checks) && plan?.status === "completed")) {
        throw failure("The conversation or plan changed before continuation. Stop this handoff and send a new request.", "vibe64_assistant_routing_continuation_changed");
      }
    }
    if (!followup && state.mode === "auto" && state.input.planRevision) {
      const plan = await readWorkPlan(context);
      if (!plan || plan.status !== "active" || plan.revision !== state.input.planRevision) {
        throw failure("The active plan changed before execution started. Read it and send your execution request again.", "vibe64_assistant_routing_execution_plan_changed");
      }
    }
    const includePlanInstructions = !taskPurpose && (state.mode === "auto" || ["senior", "junior"].includes(state.mode));
    // Auto's planning, implementation and review turns report a workflow outcome; its conversation turns do not.
    const autoOutcome = state.mode === "auto" && (state.workflow || state.stage === "planning");
    // A typed UI pass message names its scope as the request its Genesis task
    // receives, as a commit range in the message is Deslop's. A run sent by
    // name, as Run in Passes sends Genesis's own request, goes verbatim.
    let request = state.task === "ui-pass" && !state.input.genesisTask ? uiPassRequest(input.message) : input.message;
    // The plan's Review and Deslop that the person's Retry starts, which adds no words of its own: its request, with
    // Genesis's requests last. One a message carries on, after the AI's wait (admission joins it), leads with that message.
    if (planReview && !followup) {
      request = [state.steering?.length ? input.message : "", await records.planReviewMessage(context)].filter(Boolean).join("\n\n");
    }
    // A message the person sent while the plan is stopped is a request of its own, and one while its final check runs
    // leaves the check running: its turn hears so. Another session's message hears it is a request of its own.
    if (!followup && !await worksPlan(context, state)) {
      const planNow = await readPlanState(context).catch(() => null);
      const planState = planNow?.state;
      const anotherSession = fromAnotherSession(state.input);
      const notes = [
        anotherSession && (planState || (await readWorkPlan(context).catch(() => null))?.status === "active") ? PROJECT_MESSAGE_NOTE : "",
        planState === "stopped" && !anotherSession ? (planNow.stopped?.reason === "question" ? PLAN_ANSWER_NOTE : PLAN_STOPPED_NOTE) : "",
        planState === "checking" ? PLAN_CHECKING_NOTE : ""
      ].filter(Boolean);
      request = [...notes.map((note) => `[Vibe64: ${note}]`), request].join("\n\n");
    }
    // An implementation turn starts with where the session's transcripts end, so its report is refused only for a whole
    // suite it ran itself (refuseWholeSuiteRun), also when it makes the plan it then works; and with the active plan's
    // items as they are and the session's source, so its report can tell whether it changed files without moving an
    // item (assistantRoutingOutcomes, refuseUnmovedPlan). One that implements the plan hears which of its items to start
    // now, every ready one together.
    delete state.planTurn;
    if (state.stage === "implementation" && !checks) {
      const plan = await readWorkPlan(context).catch(() => null);
      const step = plan?.status === "active" ? workPlanStep(plan) : null;
      state.planTurn = {
        transcripts: await turnShellRuns.start(context).catch(() => null),
        ...(step?.step === "implementation"
          ? { items: workPlanItemsKey(plan.text), source: await turnSourceStart(context.session).catch(() => null) }
          : {})
      };
      const startNote = state.planInvolved === true ? workPlanStartNote(step) : "";
      if (startNote) request = `[Vibe64: ${startNote}]\n\n${request}`;
    }
    let intent = taskPurpose || (state.stage === "review" ? "review" : state.mode === "auto" ? state.reason : "");
    if (checks) intent = "checks";
    // A workflow turn's outcome instructions follow its request, except where Genesis's requests must stay the
    // message's last paragraphs: the whole-project checks carry their own, and the plan's Review and Deslop gets them
    // before its request.
    // The texts that promise the plan's final check follow the chat's "Run full test suite after plan" switch.
    const fullTestSuite = runsFullTestSuite(context.session.metadata);
    const outcomeInstructions = !checks && (state.workflow || autoOutcome)
      ? assistantWorkflowInstructions(state, { autoSave: savesAutomatically(context.session.metadata), fullTestSuite }) : "";
    const planInstructions = includePlanInstructions
      ? workPlanInstructions(role, { autoOutcome, auto: state.mode === "auto", fullTestSuite }) : "";
    let message = assistantModePrompt(role, request, {
      intent,
      // Auto's Junior implementing a plan leaves browser checks to the plan's Review and Deslop.
      browserReview: state.stage === "implementation" && state.mode === "auto" && state.planInvolved === true && state.resolvedMode === "junior",
      // Auto's Senior hands rework to Junior; a direct chat's own agent does it in its workflow.
      rework: state.mode === "auto" ? "junior" : state.workflow ? "self" : "report",
      // A pass covers the connected repositories the app is built from as it does this one, and so does the plan's
      // Review and Deslop.
      connected: taskPurpose || planReview ? connectedCopyNames(context.session) : [],
      runsPass: planReview,
      planInstructions: checks
        ? assistantWholeChecksInstructions()
        : planReview ? [planInstructions, outcomeInstructions].filter(Boolean).join("\n") : planInstructions
    });
    // A turn that starts while a planned restart is near hears about it first, as the turns running when it came did.
    const restartWarning = plannedRestart().warning();
    if (restartWarning) {
      message = `[${restartWarning}]\n\n${message}`;
      plannedRestart().noteTold({ sessionId, conversationId: context.routingConversationId || "", sessionName: context.session.sessionName });
    }
    // A pass renders its own Genesis task, a review and the plan's Review and Deslop Genesis's review task. Senior's
    // check of a review an explicitly chosen Junior did renders none of its own.
    let genesisTask = taskPurpose ? state.task : "";
    if (!genesisTask && state.stage === "review" && (planReview || !(followup && state.mode === "auto"))) genesisTask = "review";
    if (outcomeInstructions && !planReview) message += "\n\n" + outcomeInstructions;
    await prepareSelection(sessionId, selection, context);
    state.deliverySelection = selection;
    // Save the delivery selection before the session selection changes. The
    // sending status adds no recovery meaning before dispatch, so one save
    // records both.
    state.status = "working";
    state.delivery = "sending";
    await records.save(context, state);
    const switched = !sameVibe64AssistantSelection(vibe64AssistantSelectionFromMetadata(context.session.metadata), selection);
    selectedContext.session.metadata = {
      ...context.session.metadata,
      [VIBE64_ASSISTANT_SELECTION_METADATA]: serializeVibe64AssistantSelection(selection)
    };
    await store.writeMetadataValue(sessionId, VIBE64_ASSISTANT_SELECTION_METADATA, serializeVibe64AssistantSelection(selection));
    // The main chat's routing saves read nothing of the session (assistantRoutingRecords.js): its switch of assistant is
    // the one change to what its viewers read.
    if (switched && !context.routingConversationId) await records.announceSelection(context);
    records.mark(state.messageId, "selection-saved");
    const { onPromptSending = doNothing } = context;
    const sent = (sendContext) => dispatch(sessionId, {
      ...(followup ? {} : state.input),
      messageId,
      message,
      displayMessage,
      // An automatic turn's task is Vibe64's choice, not the person's: without a
      // Blueprint it goes as written instead of becoming the Blueprint's task.
      ...(genesisTask ? { genesisTask, ...(!taskPurpose ? { automaticGenesisTask: true } : {}) } : {}),
      turnMetadata: {
        ...(!followup ? state.input.turnMetadata : {}),
        assistantRouting: attribution(state, followup),
        ...vibe64Sends
      },
      onPromptSending: async ({ threadId }) => {
        if (!followup) await onPromptSending({ threadId, assistantSelection: selection });
        state.threadId = threadId;
        state.attemptedMessageId = messageId;
        // The run that sends a turn is the one whose end can interrupt it.
        state.serverRunId = serverRun.id;
        // Persist the attempt before dispatch, but keep a live send in progress.
        // Only a lost response or restart makes its delivery uncertain.
        await records.save(context, state);
      },
      onPromptRejected: async () => {
        delete state.attemptedMessageId;
        state.delivery = followup ? "pending" : "failed";
        state.status = "complete";
        await records.save(context, state);
      }
    }, sendContext);
    const timelineTrigger = automatic ? followupTimelineTrigger(state, { checks }) : "";
    const result = automatic
      ? await runWithoutActionRequest(() => sent({ ...selectedContext, timelineTrigger }))
      : await sent(selectedContext);
    records.mark(state.messageId, "dispatched");
    if (result?.delivered !== true) throw failure(result?.error || "The assistant did not confirm delivery.", result?.code || "vibe64_assistant_routing_delivery_unconfirmed");
    // A Cancel that arrived during dispatch stops the turn this message started.
    if (records.isCancelling(sessionId, context, messageId)) {
      await interrupt(sessionId, context).catch((error) => logOperationalEvent(logger, "warn", {
        component: "vibe64.assistant_routing",
        event: "vibe64.assistant_routing.interrupt_failed",
        sessionId: sessionId,
        code: error?.code,
        error: error?.message
      }, "Stopping a cancelled message's turn failed; the cancel stays recorded."));
    }
    state.status = "working";
    state.delivery = "accepted";
    state.serverRunId = serverRun.id;
    state.turnId = receiptTurnId(result);
    delete state.error;
    // Its message named the request's accepted steering, so this turn received every message that joined it (item 32);
    // an attempt left uncertain was prepared before them, so it may not have.
    if (!uncertain) for (const entry of state.steering || []) delete entry.unanswered;
    await records.save(context, state);
    return { ...result, assistantRoutingRequest: state };
  }
  function attribution(state, followup) {
    const modelRole = assistantWorkflowRole(state);
    const destination = decisions.destinations(state.decision || {})[modelRole];
    let resolvedMode = state.resolvedMode;
    if (state.stage === "review" && (state.mode === "auto" || modelRole === "senior")) resolvedMode = "review";
    else if (assistantTaskPurpose(state.task) && resolvedMode === "senior") resolvedMode = assistantTaskPurpose(state.task);
    return {
      requestedMode: state.mode,
      resolvedMode,
      workflowEngineId: state.workflowEngineId,
      destination: state.assignments[modelRole],
      configuredSelection: destination?.configuredSelection,
      reason: state.reason || "",
      parentMessageId: followup ? state.messageId : "",
      settingsRevision: state.settingsRevision
    };
  }

  return Object.freeze({
    deliver
  });
}

export {
  createAssistantRoutingDelivery
};
