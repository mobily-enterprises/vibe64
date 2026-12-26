import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { PLAN_STATE_CHANGED, readPlanState, readWorkPlan, writePlanState } from "./assistantWorkPlan.js";
import {
  assistantModeLabel,
  assistantRoutingGoalFromMetadata,
  assistantRunsPlanReview,
  assistantWorkflowMessageIds
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantPassReviewMessage, assistantPlanReviewMessage } from "@local/vibe64-runtime/shared/assistantFinishing";
import {
  QUEUED_START_STAGE,
  STATE_KEY,
  failure,
  usesWorkPlan,
  followupConversation,
  runsFullTestSuite,
  steeringLine
} from "./assistantRoutingRequests.js";
import { QUEUED_START_INSTRUCTIONS } from "./assistantWorkPlanInstructions.js";
import { ACCOUNT_REFUSALS } from "./turnInterruptions.js";
import { planReviewRequests } from "./planPasses.js";
import { planReviewSent, rememberPlanReviewSent } from "./afterPlanBase.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { planRunState } from "../shared/planState.js";
import { conversationActorMetadata } from "./conversationActor.js";
import { passRunOf } from "./passRequests.js";
import { readPassCheck, writePassCheck } from "./passCheckState.js";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */

/**
 * A routing request's records: its key, its saved state and change notices, the chat notices it
 * writes, the current goal, the routing helper's cleanup, its send timing marks and its next follow-up.
 * @param {object} dependencies
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {SessionAgentManager} dependencies.agent
 * @param {PublishSessionChanged} dependencies.publish
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses The passes Genesis
 *   offers for the session's source, read when the plan's Review and Deslop is prepared, for Genesis's two requests.
 */
function createAssistantRoutingRecords({
  routingState,
  agent,
  publish,
  listPasses
}) {
  function mark(messageId, stage) {
    const timing = routingState.timings.get(messageId);
    if (timing) timing.stages[stage] = Math.round(performance.now() - timing.started);
  }

  const keyFor = (sessionId, context) => `${context.runtime.stateRoot}\0${sessionId}\0${context.routingConversationId || ""}`;

  const cancelKey = (sessionId, context, messageId) => `${keyFor(sessionId, context)}\0${messageId}`;
  const isCancelling = (sessionId, context, messageId) => routingState.cancelling.has(cancelKey(sessionId, context, messageId));
  async function save(context, state) {
    const sessionId = context.session.sessionId;
    if (assistantWorkflowMessageIds(state).some(id => isCancelling(sessionId, context, id) ||
        routingState.stopping.has(cancelKey(sessionId, context, id)))) {
      state.stopped = true;
      moveRequest(state, "stop");
    }
    const written = await context.runtime.store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(state));
    await saved(context, state, written?.revision);
  }
  /**
   * What follows every write of the request: the chat hears of it. A write made under the session's own lock (Cancel's,
   * Stop's without the agent-write lock) calls it once that lock is let go. Since 26 Dec 2026 no end of a request records
   * a Master pass: Genesis's last finish of its queue does.
   * @param {number} [revision] The session revision that holds the saved request.
   */
  async function saved(context, state, revision) {
    await announce(context, state, revision);
  }
  /**
   * A save changes only the request, which its change carries. In the main chat, with the session revision that
   * holds it, the chat shows the request from the change (useVibe64MountedSessionData), and nothing else its viewers
   * read (the session, its renewal, AI access) changed; the delivery's switch of the session's assistant announces
   * itself (announceSelection). A temporary chat's request is its conversation's, and a change no revision orders
   * reads the session again.
   * @param {number} [revision] The session revision that holds the saved request.
   */
  function announce(context, state, revision) {
    const sessionId = context.session.sessionId;
    const ordered = !context.routingConversationId && Number.isSafeInteger(revision);
    return publish(sessionId, {
      reason: "assistant-routing-changed",
      ...(ordered ? { session: { sessionId, revision } } : {}),
      payload: {
        assistantRoutingRequest: state,
        clientRefresh: ordered ? { includeAccess: false, includeList: false } : { includeList: false },
        ...(context.routingConversationId ? { conversationId: context.routingConversationId } : {})
      }
    });
  }
  /** The delivery's switch of the main chat's assistant: its viewers read the session and its AI access again. */
  function announceSelection(context) {
    return publish(context.session.sessionId, { reason: "assistant-routing-changed", payload: { clientRefresh: { includeList: false } } });
  }
  // The final checks running now, by the session's routing key: a plan that starts waiting for the person while its
  // check runs aborts it.
  const runningChecks = new Map();
  /**
   * The plan's record (shared/planState.js, schemaVersion 2) is now `planState` (`{ on, phase, part?, waiting?,
   * automaticFix?, masterPass? }`, or null: not running); the plan view reads it again (work-plan-changed). A change of
   * the record, not a running check's part, also refreshes the session list (plan-state-changed), which shows whether
   * the plan is Checking. `masterPass`, on a Master pass's pass plan only, is the messageId of its Master pass request
   * (startPlan records it), which that request's end reads (automaticSaveWait.js).
   */
  async function recordPlanState(context, planState, { partOnly = Boolean(planState?.part) } = {}) {
    await writePlanState(context, planState ? { ...planState, at: new Date().toISOString() } : null);
    await publish(context.session.sessionId, { reason: "work-plan-changed" });
    if (!partOnly) await publish(context.session.sessionId, { reason: PLAN_STATE_CHANGED });
  }
  /**
   * Vibe64 moves the plan to `phase` (its Review and Deslop again, its final check, a check's part, its automatic fix):
   * the person's flag stays as it is, so nothing Vibe64 does turns a paused plan back on (15 Dec 2026; a plan with no
   * record yet is on), and its one automatic fix and the Master pass it is a pass plan of stay recorded. Why it waited
   * goes: the plan goes on.
   * @param {object} context
   * @param {"building" | "checking"} phase
   * @param {{ part?: object, automaticFix?: "used" }} [fields] the running check's part, or the automatic fix it starts
   */
  async function recordPhase(context, phase, fields = {}) {
    const current = await readPlanState(context).catch(() => null);
    await recordPlanState(context, {
      on: current ? current.on : true,
      phase,
      ...(current?.automaticFix ? { automaticFix: current.automaticFix } : {}),
      ...(current?.masterPass ? { masterPass: current.masterPass } : {}),
      ...fields
    });
  }
  /** Rewrites the plan's current record with `change` applied: a change of the record itself, never only its part. */
  async function changePlanRecord(context, current, change) {
    const { at: _at, ...record } = current;
    await recordPlanState(context, change(record), { partOnly: false });
  }
  /**
   * The plan waits for the person (`waiting`, from planWaiting), in the phase it was in. A final check still running
   * stops (its runner's signal aborts) and its answer changes nothing. A plan not running stays as it is, and a plan
   * already waiting keeps its first reason.
   * @param {object} context under the session's lock, or a Stop without it
   * @param {{ kind: string, why: string, message?: string }} waiting the plan's `waiting` (planWaiting)
   * @returns {Promise<boolean>} whether this recorded it
   */
  async function waitForPerson(context, waiting) {
    const current = await readPlanState(context).catch(() => null);
    // With no plan running, a pass's final check running now waits the same way (26 Dec 2026: a pass runs with no plan,
    // assistantRoutingPlanChecks.js). The person's Stop of a check asks the check's owner (passFinalCheck.js's
    // ownerNow), which is the pass's while it is Checking, even beside a paused plan.
    if (!current) return (await readPassCheck(context).catch(() => null))?.phase === "checking" && waitPassForPerson(context, waiting);
    if (current.waiting) return false;
    stopCheck(context);
    // The running check's part goes with it: `waiting` keeps the part it waits on.
    await changePlanRecord(context, current, ({ part: _part, ...record }) => ({ ...record, waiting }));
    return true;
  }
  /** The session's final check running now, if any, stops (its runner's signal aborts) and is forgotten. */
  function stopCheck(context) {
    const key = keyFor(context.session.sessionId, context);
    runningChecks.get(key)?.abort();
    runningChecks.delete(key);
  }
  /**
   * The pass's check record (passCheckState.js) is now `record`, timed, or none (null).
   * @param {object} context
   * @param {object | null} record
   */
  async function recordPassCheck(context, record) {
    await writePassCheck(context, record ? { ...record, at: new Date().toISOString() } : null);
  }
  /**
   * The pass's final check waits for the person (`waiting`, from planWaiting), as a plan's does (waitForPerson): its
   * check still running stops, and a record already waiting keeps its first reason; no record, nothing waits.
   * @returns {Promise<boolean>} whether this recorded it
   */
  async function waitPassForPerson(context, waiting) {
    const current = await readPassCheck(context).catch(() => null);
    if (!current || current.waiting) return false;
    stopCheck(context);
    // A finish its passed check owed (owed: "finish") goes too: a check that waits for the person finishes nothing.
    const { at: _at, part: _part, owed: _owed, ...record } = current;
    await recordPassCheck(context, { ...record, waiting });
    return true;
  }
  /**
   * The plan's wait for something outside the chat (`outside`, the AI's own words) becomes `waiting`: the AI's later
   * report in the chat is its latest word on that wait. Any other wait is the person's, and stays as it is.
   * @param {object} context under the session's lock
   * @param {{ kind: string, why: string, message?: string }} waiting the plan's `waiting` now (planWaiting)
   * @returns {Promise<boolean>} whether the plan waited outside the chat, now replaced
   */
  async function replaceOutsideWait(context, waiting) {
    const current = await readPlanState(context).catch(() => null);
    if (current?.waiting?.kind !== "outside") return false;
    await changePlanRecord(context, current, (record) => ({ ...record, waiting }));
    return true;
  }
  /**
   * Sets the person's flag on the plan's record: on (Resume) or off (Pause). Nothing else changes; a plan not running
   * stays as it is.
   * @returns {Promise<boolean>} whether a record was there to change
   */
  async function setPlanOn(context, on) {
    const current = await readPlanState(context).catch(() => null);
    if (!current) return false;
    await changePlanRecord(context, current, (record) => ({ ...record, on: Boolean(on) }));
    return true;
  }
  /** Whether this server runs the session's final check now. */
  const checkRunning = (context) => runningChecks.has(keyFor(context.session.sessionId, context));
  /**
   * A final check now running for the session: its signal aborts when the plan starts waiting for the person; `end` forgets it, answering
   * whether it was still the session's check (false once Stop forgot it or a newer check took its place).
   */
  function startCheck(context) {
    const key = keyFor(context.session.sessionId, context);
    const controller = new AbortController();
    runningChecks.set(key, controller);
    return { signal: controller.signal, end: () => runningChecks.get(key) === controller && runningChecks.delete(key) };
  }
  async function writeNotice(context, state, notice) {
    if (!notice) return;
    const sessionId = context.session.sessionId;
    const conversationId = context.routingConversationId;
    const scope = conversationId ? { sessionId, conversationId } : sessionId;
    const turn = await context.runtime.store.writeConversationSystemMessage(scope, notice);
    if (turn) {
      await publish(sessionId, {
        reason: "assistant-routing-changed",
        payload: {
          assistantRoutingRequest: state,
          clientRefresh: { includeList: false },
          conversationLogPatch: {
            type: "upsert-turn",
            turn
          },
          ...(conversationId ? { conversationId } : {})
        }
      });
    }
  }
  /**
   * The person's message as the chat shows it, where no delivery of its own writes it: one that joins the plan's next
   * turn as accepted steering (assistantRoutingAdmission.js).
   * @param {object} context
   * @param {object} state the saved routing request it joins
   * @param {{ messageId: string, message: string, displayMessage?: string, displayAttachments?: object[] }} input
   */
  async function writeMessage(context, state, input) {
    const sessionId = context.session.sessionId;
    const turn = await context.runtime.store.writeConversationUserMessage(sessionId, {
      messageId: input.messageId,
      text: input.displayMessage || input.message,
      attachments: input.displayAttachments,
      turnMetadata: await conversationActorMetadata({ vibe64User: context.vibe64User })
    });
    if (turn) {
      await publish(sessionId, {
        reason: "assistant-routing-changed",
        payload: { assistantRoutingRequest: state, clientRefresh: { includeList: false }, conversationLogPatch: { type: "upsert-turn", turn } }
      });
    }
  }
  /**
   * The session's goal, and routing's pin of it. While the AI account can't be used (signed out, say) Claude's goal
   * can't be read: the pin, which the goal keeps in step with its status, stands for it, so what follows a turn's end
   * (above all, one the sign-out ended) is still decided.
   */
  async function currentGoal(sessionId, context) {
    const native = await agent.readGoal(sessionId, context).catch((error) => {
      if (ACCOUNT_REFUSALS.includes(error?.code)) return null;
      throw error;
    });
    const pinned = assistantRoutingGoalFromMetadata(context.session.metadata);
    return { pinned, goal: native?.status === "available" ? native.goal : native?.goal || pinned };
  }
  async function cleanupHelper(context, state) {
    const helper = state.helper;
    if (!helper) return;
    const result = await agent.deleteEphemeralConversation(helper.scope, {
      conversationId: helper.conversationId,
      ...(helper.executionProfile ? { executionProfile: helper.executionProfile } : {}),
      cleanupExecutionId: helper.executionId || ""
    }, { assistantSelection: helper.selection, vibe64User: state.submittedBy });
    if (result?.ok !== true) throw failure("The routing helper could not be closed. Retry after reconnecting the assistant.", "vibe64_assistant_routing_helper_close_failed");
    // The id comes from the saved request: only a routing helper's own (router_<uuid>, assistantRoutingDecisions.js)
    // names a folder of assistant-helpers, where "..", a path or nothing would name one outside it.
    const id = String(helper.scope?.id || "");
    const root = path.join(context.runtime.stateRoot, "assistant-helpers", id);
    if (!/^router_[a-f0-9-]+$/u.test(id) ||
        helper.scope.runtimeRoot !== path.join(root, "runtime") || helper.scope.workdir !== path.join(root, "workdir")) {
      throw failure("The routing helper directory does not match its request.", "vibe64_assistant_routing_helper_directory_mismatch");
    }
    await removeTree(root);
  }
  /**
   * Closes the routing helper and saves the request without it.
   */
  async function releaseHelper(context, state) {
    await cleanupHelper(context, state);
    state.helper = null;
    delete state.error;
    await save(context, state);
  }
  /**
   * The saved routing settings: their revision and the owner's and non-owners' assignments.
   */
  function readRoutingSettings() {
    return createAssistantRoutingStore({ systemRoot: routingState.systemRoot }).read();
  }

  /**
   * The request's next automatic turn: the plan's Review and Deslop sends Genesis's requests for Review and Deslop over
   * the plan's changes as the message's last paragraphs (planReviewMessage); the Senior turn that starts the next
   * queued plan compares it with the code first (QUEUED_START_INSTRUCTIONS), with no earlier outcome to tell until it
   * reports one; every other stage continues the request's own work. A plan that is not Building (ready, or paused) is
   * not the request's to build, whatever its turn reported: its next turn goes on with the request as the person asked it
   * (23 Dec 2026: a Senior chat asked only to add an item reported continue, was told "Continue implementation.", ticked
   * an item built, and the plan was Building with no Implement plan). The plan's Review and Deslop resumed or retried
   * (its stage goes on, and it is recorded as sent) hears only to continue, after any resume note and the person's
   * accepted steering: the whole brief again would start the review over.
   */
  async function prepareFollowup(context, state, stage, { resumeNote = "" } = {}) {
    const reviewGoesOn = stage === "review" && state.stage === "review";
    state.stage = stage;
    const plan = usesWorkPlan(state) ? await readWorkPlan(context) : null;
    const planReview = assistantRunsPlanReview(state);
    const reviewContinues = planReview && reviewGoesOn && await planReviewSent(context.runtime.store, context.session);
    const queued = stage === QUEUED_START_STAGE;
    const notBuilding = stage !== "review" && !queued && (plan || await readWorkPlan(context).catch(() => null))?.status === "active" &&
      !["working", "waiting", "checking"].includes(planRunState(await readPlanState(context).catch(() => null)));
    let displayMessage = notBuilding ? "Continue the request." : "Continue implementation.";
    const passRun = passRunOf(state);
    if (stage === "review") {
      displayMessage = planReview ? `Senior reviews and deslops ${passRun ? `${passRun.title}'s` : "the plan's"} changes.`
        : `Continue ${assistantModeLabel(state.resolvedMode)} review.`;
    }
    let lead = notBuilding
      ? "Continue the person's request from its current state, as they asked it; preserve completed work and do not reduce scope. " +
        "The plan is not being built: build none of its items unless they asked for that, and then run vibe64-helper plan start before any work on it."
      : "Continue the authorised work from its current state; preserve completed work and do not reduce scope.";
    if (queued) {
      displayMessage = "Senior compares the queued plan with the code.";
      lead = QUEUED_START_INSTRUCTIONS;
    }
    const previous = `Previous outcome: ${state.outcome?.explanation || "The previous turn was interrupted or ended without a valid outcome."}`;
    const told = [`Original request: ${state.input.message}`, steeringLine(state.steering), ...(queued && !state.outcome ? [] : [previous])];
    // The plan's Review and Deslop ends with Genesis's two requests, where Genesis recognises each run.
    let message = planReview ? "" : [lead, ...told].join("\n\n");
    if (reviewContinues) {
      // The person's messages that joined between its turns (joinPlan) still reach it.
      const goOn = `Continue ${passRun ? `${passRun.title}'s` : "the plan's"} Review and Deslop from where it stopped.`;
      message = state.steering?.length ? `${steeringLine(state.steering)}\n\n${goOn}` : goOn;
    } else if (planReview) {
      message = [...told, await planReviewMessage(context, state)].join("\n\n");
    }
    state.followup = {
      messageId: randomUUID(),
      planRevision: plan?.revision || null,
      ...await followupConversation(context.runtime.store, context.session.sessionId),
      // A turn resumed after an interruption leads with Vibe64's note of what interrupted it.
      displayMessage: resumeNote ? "Continue after the interruption." : displayMessage,
      message: resumeNote ? `${resumeNote}\n\n${message}` : message,
      ...(resumeNote ? { resume: true } : {})
    };
    state.delivery = "pending";
    delete state.attemptedMessageId;
  }

  /**
   * The plan's Review and Deslop message: its instructions, then Genesis's requests for Review and Deslop over the
   * plan's changes as its last paragraphs. A pass Genesis can't run here is named, and the turn does that part itself;
   * a plan with no recorded starting commit gets neither request, never a whole-app run, and the turn says so.
   * It promises the plan's final check only while the chat's "Run full test suite after plan" switch is on. The review
   * is recorded as sent (rememberPlanReviewSent). A pass request's is its run's own (passReviewMessage).
   * @param {object} context
   * @param {object} state the routing request
   */
  async function planReviewMessage(context, state) {
    await rememberPlanReviewSent(context.runtime.store, context.session);
    const passRun = passRunOf(state);
    if (passRun) return passReviewMessage(context, passRun);
    let requests;
    try {
      requests = await planReviewRequests(context.session, listPasses);
    } catch (error) {
      requests = { review: "", deslop: "", problems: [`Genesis's passes could not be read: ${error.message}`] };
    }
    const problems = requests.problems.length
      ? `[Vibe64: ${requests.problems.join(" ")} Review and deslop the plan's changes yourself as this message says.]\n\n` : "";
    const fullTestSuite = runsFullTestSuite(context.session.metadata);
    return problems + assistantPlanReviewMessage({ ...requests, fullTestSuite });
  }

  /**
   * A pass run's Review and Deslop message (passes out of plans, 26 Dec 2026): Genesis's requests for Review and Deslop
   * over the run's own changes, from the commit it started at (`startCommit`), as its last paragraphs. A pass Genesis
   * can't run here is named, and the turn does that part itself.
   * @param {object} context
   * @param {{ title: string, startCommit: string }} passRun the request's run (passRequests.js)
   */
  async function passReviewMessage(context, passRun) {
    let requests;
    try {
      requests = await planReviewRequests(context.session, listPasses, { since: passRun.startCommit });
    } catch (error) {
      requests = { review: "", deslop: "", problems: [`Genesis's passes could not be read: ${error.message}`] };
    }
    const problems = requests.problems.length
      ? `[Vibe64: ${requests.problems.join(" ")} Review and deslop the run's changes since ${passRun.startCommit} yourself as this message says.]\n\n` : "";
    return problems + assistantPassReviewMessage({ ...requests, title: passRun.title });
  }

  return Object.freeze({
    mark,
    keyFor,
    cancelKey,
    isCancelling,
    save,
    saved,
    announce,
    announceSelection,
    writeNotice,
    writeMessage,
    recordPlanState,
    recordPhase,
    waitForPerson,
    recordPassCheck,
    waitPassForPerson,
    replaceOutsideWait,
    // readable-check: allow setter-seam - not a slot: setPlanOn writes the person's on/off flag to the plan's record; it fills no slot.
    setPlanOn,
    startCheck,
    checkRunning,
    currentGoal,
    cleanupHelper,
    releaseHelper,
    readRoutingSettings,
    prepareFollowup,
    planReviewMessage
  });
}

export {
  createAssistantRoutingRecords
};
