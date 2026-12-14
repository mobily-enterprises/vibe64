import { randomUUID } from "node:crypto";
import { manageWorkPlan, readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { workPlanStep, workPlanWork } from "../shared/assistantWorkPlan.js";
import { planActionJoinsTurn, workPlanState } from "../shared/planState.js";
import { listSessionPasses, passesRunRequest } from "./planPasses.js";
import {
  VIBE64_ASSISTANT_SELECTION_METADATA,
  sameVibe64AssistantSelection,
  serializeVibe64AssistantSelection,
  vibe64AssistantSelectionFromMetadata
} from "@local/vibe64-runtime/shared";
import {
  assistantRoutingRequestCanBeReplaced,
  assistantRoutingRequestIsUnresolved,
  assistantRoutingFromMetadata,
  assistantGoalIsActive
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantExplicitTask, assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { PLAN_ITEMS_TOGETHER } from "@local/vibe64-runtime/shared/assistantFinishing";
import { ASSISTANT_FULL_TEST_SUITE_MESSAGE, CHECK_ENVIRONMENT_FIRST } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { wholeCheckRefusal } from "./planItemChecks.js";
import {
  ASSISTANT_ROUTING_REQUEST_SCHEMA,
  STATE_KEY,
  endWithPlan,
  failure,
  fromAnotherSession,
  joinSteering,
  worksPlan,
  read,
  readCancelled,
  receiptTurnId,
  runsFullTestSuite
} from "./assistantRoutingRequests.js";
import { continuable, createAssistantRoutingContinue } from "./assistantRoutingContinue.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";

/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").AssistantRoutingState} AssistantRoutingState */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */
/** @typedef {import("./types.js").AssistantRoutingDecisions} AssistantRoutingDecisions */
/** @typedef {import("./types.js").AssistantRoutingDelivery} AssistantRoutingDelivery */
/** @typedef {ReturnType<typeof import("./assistantRoutingCancellation.js").createAssistantRoutingCancellation>} AssistantRoutingCancellation */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * The pass a message starts, as a refusal names it: its Genesis title, and its purpose as the
 * suffix of the refusal's codes. A task Genesis does not list as a pass, or as its Master pass,
 * for the session's source is refused before it is sent, and so is a run sent by name (genesisTask,
 * as Run in Passes sends it) of a pass the Genesis serving the project cannot run, with Genesis's
 * reason.
 * @param {{ genesisTask?: string }} input
 * @param {string} task
 * @param {object} context
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} listPasses
 * @returns {Promise<{ name: string, code: string } | null>}
 */
async function explicitPass(input, task, context, listPasses) {
  if (!task) return null;
  const { passes, master } = await listSessionPasses(listPasses, context.session);
  const pass = [...passes, master].find((entry) => entry?.id === task);
  if (!pass) {
    throw Object.assign(
      failure("That pass is not available in this project. Open Passes to choose one.", "vibe64_assistant_routing_pass_unknown"),
      { delivery: "not-sent" }
    );
  }
  if (input.genesisTask && pass.unavailable) {
    throw Object.assign(failure(pass.unavailable, "vibe64_assistant_routing_pass_unavailable"), { delivery: "not-sent" });
  }
  return { name: pass.title, code: assistantTaskPurpose(task) };
}

/** A refusal before the message reached the AI: the chat shows it as not sent, with Edit and Cancel. */
const notSent = (message, code) => Object.assign(failure(message, code), { delivery: "not-sent" });
// How a refusal names the plan's running full test suite, in the one wording for background work.
const PLAN_SUITE_RUNNING = "The plan is waiting on background commands (its full test suite)";

/**
 * What Run the full test suite asks (the reminder's Run, `fullTestSuite`): the project's whole Verification once, in a
 * Senior request of its own, as ticked passes run. Refused while the plan's own suite runs, and wherever a plan's rules
 * refuse a whole run (planItemChecks.js wholeCheckRefusal), with that rule's reason.
 * @param {object} context the session's context
 */
async function fullTestSuiteRequest(context) {
  if ((await readPlanState(context).catch(() => null))?.state === "checking") {
    throw notSent(`${PLAN_SUITE_RUNNING}: run the full test suite once it stops.`, "vibe64_assistant_routing_plan_running");
  }
  // The plan's rules refuse a whole run while it is built; the refusal goes to the person who pressed Run, so it says
  // when they can run it rather than the AI's own instruction (wholeCheckRefusal's words).
  if (await wholeCheckRefusal(context)) {
    const words = "This chat's plan is still being built: run the full test suite once its items are built, or after it ends.";
    throw notSent(words, "vibe64_assistant_routing_full_test_suite_refused");
  }
  return ASSISTANT_FULL_TEST_SUITE_MESSAGE;
}

// How long a message sent while a stopped turn is still ending waits for it to end, and how often it looks.
const STOPPED_TURN_WAIT_MS = 10_000;
const STOPPED_TURN_POLL_MS = 100;

/** Whether the person stopped the saved request after its turn was accepted. */
const isStoppedRequest = request => request?.stopped === true && request.delivery === "accepted" && Boolean(request.turnId);

// The plan's actions above the message box (`passAction`): Retry (`continue`) and Fix it (`fix`).
const PLAN_ACTIONS = Object.freeze(["continue", "fix"]);
// The plan's stop the person's message makes at a plan Checking with no check of this server's running (the AI's own
// check turn, between its turns): that request ends, so nothing would decide the check. A plan Building never stops for
// a message (items 31 and 32): only Stop stops it.
const MESSAGE_STOP = Object.freeze({ reason: "message", message: "You sent a message while the plan was running: Retry goes on with it." });

/**
 * What the person's Retry or Fix it starts (shared/planState.js). Retry (Resume after a message) continues the step the
 * plan was in: a plan its Review and Deslop completed goes to its final check, however it stopped; else its Review and
 * Deslop once every item is proven, else its implementation, which proves the items built but not yet proven (a plan an
 * earlier editor sent to its Review and Deslop with items only built comes back to it). Fix it is Building, the AI told what
 * stopped the plan; a plan its Review and Deslop completed opens again for the fix. Refused only where nothing can go
 * on: no plan, one done, one not approved yet (Implement plan starts it), Fix it at a plan that didn't stop, a
 * Custom chat's implementation (its one model only reads a plan), or an implementation outside Auto in a chat whose
 * requests don't review their plan (a lesson): there Auto's own Implement plan is what works a plan.
 * @param {object} context the routing context
 * @param {"continue" | "fix"} action
 * @param {string} mode the chat's mode
 * @param {object | null} request the saved request (an earlier editor's says how far its plan got)
 * @param {boolean} reviewsPlan the chat's requests review their plan (Main chat outside a lesson and Fix it with AI)
 * @returns {Promise<{ kind: "implement", step: object, fix?: object } | { kind: "review" | "check" }>}
 */
async function planActionStep(context, action, mode, request, reviewsPlan) {
  const refuse = (message, code) => Object.assign(failure(message, code), { delivery: "not-sent" });
  let plan = await readWorkPlan(context);
  const step = plan ? workPlanStep(plan) : null;
  const planState = step ? await readPlanState(context) : null;
  const current = workPlanState(step && (planState ? { ...step, planState } : step));
  if (!current || current.state === "done") throw refuse("There is no plan to go on with.", "vibe64_assistant_routing_plan_missing");
  if (current.state === "ready" && step.step === "implementation" && step.built === 0) {
    throw refuse("This plan hasn't started: Implement plan starts it.", "vibe64_assistant_routing_plan_not_approved");
  }
  if (action === "fix" && current.state !== "stopped") throw refuse("Fix it goes on with a plan that stopped.", "vibe64_assistant_routing_plan_not_stopped");
  // Resume (Retry) continues the step the plan was in: a completed plan's next step is its final check (E75, 8 Dec
  // 2026: a message paused Katie's plan in its Review and Deslop, which then completed it; Resume reopened it as
  // "Continue implementing", and each report started another Review and Deslop), every item proven is its Review and
  // Deslop, and otherwise it builds and proves (the owner, 9 Dec 2026: only proven things go to Review and Deslop).
  if (action === "continue" && plan.status === "completed") return { kind: "check" };
  if (action === "continue" && step.step === "review") return { kind: "review" };
  if (["custom", "fix"].includes(mode)) {
    throw refuse("A Custom chat's model only reads a plan: choose Auto, Senior or Junior to go on with it.", "vibe64_assistant_routing_plan_requires_role");
  }
  if (!reviewsPlan && mode !== "auto") throw refuse("This chat's plan goes on in Auto: choose Auto to go on with it.", "vibe64_assistant_routing_plan_requires_auto");
  // Fix it sends a completed plan back to building.
  if (plan.status === "completed") {
    await manageWorkPlan(context, { operation: "reopen", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "senior");
    plan = await readWorkPlan(context);
  }
  return { kind: "implement", step: workPlanStep(plan), ...(action === "fix" ? { fix: current.stopped } : {}) };
}

/**
 * What a fix of a failed final check must know of how the check runs again (the owner, 10 Dec 2026: "The sharding only
 * makes sense if then only the failing tests are fixed"): the parts that failed; that, with nothing changed or only the
 * failing test files, only what failed reruns, and any other change reruns every part (checkRecords.js consultWhole);
 * that a failure the machine caused gets no change, and the check runs again (a wait would leave it to Retry); and that
 * the Verification's split into parts is the person's (10 Dec 2026: an AI "fixed" a test machine's overload by undoing a
 * project's seven-part split, and the check ran the whole suite as one part). The rerun rule only for a host's run of
 * named parts, whose records Vibe64 keeps. "" for any other stop.
 * @param {{ reason: string, part?: string }} stopped the plan's Stopped record
 */
function finalCheckRules({ reason, part }) {
  if (reason !== "check-failed") return "";
  const rerun = part ? `The final check's parts that failed: ${part}. Run again with nothing changed, or with only the ` +
    "failing test files changed, it reruns only what failed, and every other part keeps its pass; any other change (the " +
    "app's code, a shared test helper, configuration, dependencies) reruns every part. " : "";
  return `\n\n${rerun}A failure the machine caused (load, a time limit, a broken download, a part cut off) gets no change ` +
    "to the code: change nothing, say why in your reply and report the plan finished: the check runs again. Never change how " +
    "the Stack's Verification is split into parts, or what a part runs, to make the check pass: that is the person's decision.";
}

/**
 * What Fix it asks: the plan's implementation, told what stopped it (its message, first error lines and log), to look at
 * the environment first (CHECK_ENVIRONMENT_FIRST) and, after a failed final check, how it runs again (finalCheckRules),
 * fix it and report the plan finished, at its revision in Auto as
 * Implement plan sends it; or, where it can't, to say why in its reply. Its final check runs again only while the chat's
 * "Run full test suite after plan" is on. The person's Fix it and a failed check's automatic one ask the same, except
 * that the automatic one never waits (its check runs again once it is through; assistantRoutingOutcomes.js FIX_RECHECKS).
 * @param {{ message: string, firstLines?: string[], log?: string }} stopped the plan's Stopped record
 * @param {string} mode the chat's mode
 * @param {{ revision: string }} plan the current plan
 * @param {boolean} fullTestSuite the chat's "Run full test suite after plan" switch
 * @param {boolean} [automatic] a failed final check's automatic fix
 */
function fixRequest(stopped, mode, plan, fullTestSuite, automatic = false) {
  const lines = stopped.firstLines?.length ? `\n\nIts first error lines:\n${stopped.firstLines.join("\n")}` : "";
  const log = stopped.log ? `\n\nThe full log: ${stopped.log}` : "";
  return {
    message: `The plan stopped: ${stopped.message}${lines}${log}\n\n${CHECK_ENVIRONMENT_FIRST}${finalCheckRules(stopped)}\n\n` +
      "Fix what failed, keep the plan's marks as they are, then report the plan " +
      `finished: its Review and Deslop${fullTestSuite ? ", then its final check, run" : " runs"} again. Preserve completed work and do not reduce scope. ` +
      "If you can't fix it, your reply tells the person in plain words what failed (the part and the test files it named), why " +
      "you think so and what you tried. Anything you need from the person (an answer, an OK, a choice, a fix outside the code) " +
      (automatic ? "must be a numbered question in your reply. This is the plan's one automatic fix: never report wait; the " +
        "check runs again once you report the plan finished."
        : "must be a numbered question in your reply; report wait only for something outside the person, with waitsFor."),
    displayMessage: "Fix what stopped the plan.",
    ...(mode === "auto" ? { planRevision: plan.revision } : {})
  };
}

/**
 * What a request keeps of the message it was admitted with: its words, attachments, presentation and plan revision,
 * and where it came from (another session, a lesson, an orchestrator), never any other field the input carries.
 * @param {object} input the message as sent
 */
function requestInput(input) {
  return {
    ...Object.fromEntries(Object.entries(input).filter(([name]) => [
      "message", "displayMessage", "attachmentIds", "displayAttachments", "genesisTask",
      "originId", "presentation", "promptLabel", "outputSchema", "planRevision"
    ].includes(name))),
    ...(input.turnMetadata?.projectMessage || input.turnMetadata?.source || input.turnMetadata?.sender ? {
      turnMetadata: Object.fromEntries(
        ["projectMessage", "source", "sender", "orchestrator"].filter(name => input.turnMetadata[name])
          .map(name => [name, input.turnMetadata[name]])
      )
    } : {})
  };
}

/**
 * What the request the person's Retry sends at a plan's unfinished implementation asks: the plan's own
 * implementation, at its revision in Auto as Implement plan sends it, while the chat shows the person's Retry.
 * @param {import("./types.js").WorkPlanStep} step the plan's implementation: its progress and the items it is on
 * @param {string} mode the chat's mode
 * @param {{ revision: string }} plan the current plan
 */
function implementationContinued(step, mode, plan, carried = null) {
  // Retry reaches building only after a stop that is no failure (a message, Stop, an ended turn, the AI's question): a
  // failed check reruns on Retry and Fix it says what failed. The AI read a resume as a failure's fix (E75). A message
  // that carries on a plan that waited (planWaitStop) leads with its own words, as the chat shows it.
  const resumed = carried ? `[Vibe64: this chat's plan was waiting for ${carried.waited.summary}; the message below carries it ` +
    `on, as its next turn.]\n\n${carried.input.message}\n\n` : "The person resumed the plan where it stopped; nothing failed. ";
  return {
    message: resumed +
      `Continue implementing the plan${step?.step === "implementation" ? ` (${workPlanWork(step)})` : ""}: read Plan and ` +
      `Progress again and work its remaining items. ${PLAN_ITEMS_TOGETHER} Preserve completed work and do not reduce scope.`,
    displayMessage: carried ? carried.input.displayMessage || carried.input.message : "Continue implementing the plan.",
    ...(mode === "auto" ? { planRevision: plan.revision } : {})
  };
}

/**
 * Whether the running native turn is the one the person stopped: the saved request was stopped after its turn was
 * accepted, and the turn running is that turn (or reports no id of its own).
 */
function isStoppedTurn(request, native) {
  return Boolean(native?.turn?.active) && isStoppedRequest(request) && (!native.turn.id || native.turn.id === request.turnId);
}

/**
 * The person's message between the plan's turns (item 32): it joins the plan's request as accepted steering, which
 * the plan's next turn carries (prepareFollowup), and the chat shows it at once; it stays `unanswered` until a turn
 * receives it (delivery), or answerJoined answers it. Where that step's delivery is unconfirmed (continuable), the message
 * checks it (continueRequest), so the step goes on once; a refusal there leaves the message joined, for answerJoined.
 * Called under the session's lock.
 * @param {{ records: AssistantRoutingRecords, continueRequest: Function }} routing
 * @returns {Promise<object>} the message's receipt
 */
async function joinPlan({ records, continueRequest }, sessionId, context, state, input) {
  state.steering.push({ messageId: input.messageId, text: input.displayMessage || input.message, unanswered: true });
  await records.save(context, state);
  await records.writeMessage(context, state, input);
  const receipt = { ok: true, delivered: true, messageId: input.messageId };
  if (!continuable(state)) return receipt;
  // The message answers what the waiting turn asked (Senior's, changing the plan, say): it no longer waits for one.
  delete state.awaitingAnswer;
  return continueRequest(sessionId, context, state).then(() => receipt, () => receipt);
}

// The person's Retry or Fix it at a stopped plan whose running turn can't carry it (planActionJoinsTurn): it waits for that
// turn to end, as the held buttons say.
const PLAN_ACTION_AFTER_TURN = "This answer can't carry the plan on: choose Retry or Fix it once it ends.";
// What the running turn that the person's Retry or Fix it joined hears before that request's words: it no longer answers
// a stopped plan's message (assistantRoutingDelivery.js, PLAN_STOPPED_NOTE), it works the plan.
const PLAN_JOINED_NOTE = "[Vibe64: the person chose to go on with this chat's plan, and your running turn carries it from now " +
  "on: what you were told about the stopped plan no longer applies. Report this turn's outcome with the plan's revisions.]";

/**
 * The person's Retry or Fix it at a stopped plan while the chat's AI works (shared/planState.js, planActionJoinsTurn):
 * the words that request would send go into the running turn as their steer does, and the dispatch makes the plan
 * Building again once the turn has them (`resumesPlan`): that turn's request is the plan's, its next report moving the
 * plan on, as after Retry's own request. Nothing second starts, no turn and no final check of its own. Refused, unsent,
 * where it can't join: the plan builds or checks already (no second turn or check beside it), isn't stopped, its next
 * step is its final check, or the running turn can't carry it; null where the action is no plan action (a goal holds the
 * chat, or a temporary chat), which goes on as any message does. An automatic Fix it never joins a turn: it waits, owed,
 * for the person's turn to end (assistantRoutingPlanChecks.js). Called under the session's lock.
 * @param {{ records: AssistantRoutingRecords, allowAuto: boolean }} routing
 * @param {object} context
 * @param {object} input the person's Retry or Fix it (`passAction`)
 * @param {object | null} state the saved request, whose turn runs
 * @param {{ turn: { id?: string } }} native the running turn
 * @returns {Promise<{ steer: object, steeringRequestId: string, steeredTurnId: string, resumesPlan: true } | null>}
 */
async function planActionInTurn({ records, allowAuto }, context, input, state, native) {
  if (!allowAuto || assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) return null;
  const planNow = (await readPlanState(context).catch(() => null))?.state;
  if (["building", "checking"].includes(planNow)) {
    const busy = planNow === "checking" ? PLAN_SUITE_RUNNING : "The plan is building";
    throw notSent(`${busy}: Retry goes on once it stops.`, "vibe64_assistant_routing_plan_running");
  }
  const plan = planNow === "stopped" ? await readWorkPlan(context) : null;
  if (!planActionJoinsTurn(state, workPlanStep(plan), input.passAction) || native.turn.id && native.turn.id !== state.turnId) {
    throw notSent(PLAN_ACTION_AFTER_TURN, "vibe64_assistant_routing_plan_action_after_turn");
  }
  // Its refusals (a Custom chat's, say) are the action's own; Fix it at a completed plan reopens it, as without a turn.
  const action = await planActionStep(context, input.passAction, state.mode, state, state.reviewsPlan === true);
  const current = await readWorkPlan(context);
  const words = action.fix ? fixRequest(action.fix, state.mode, current, runsFullTestSuite(context.session.metadata))
    : implementationContinued(workPlanStep(current), state.mode, current);
  const steer = { ...input, message: `${PLAN_JOINED_NOTE}\n\n${words.message}`, displayMessage: words.displayMessage, submissionKind: "steer" };
  delete steer.passAction;
  return { steer, steeringRequestId: state.messageId, steeredTurnId: native.turn.id, resumesPlan: true };
}

/**
 * Whether the request still runs the turn the person's Retry or Fix it was steered into (planActionInTurn), so it carries
 * the plan: it wasn't stopped or ended meanwhile, and a steer its engine started as a turn of its own is its turn
 * (joinSteering). Otherwise the plan stays stopped, as it truly is.
 * @param {object} request the saved request, after joinSteering
 * @param {object} result the engine's receipt for the steer
 */
const carriesSteeredTurn = (request, result) => !request.stopped && request.status === "working" && request.delivery === "accepted" &&
  (result?.deliveryMode !== "new_turn" || request.turnId === receiptTurnId(result));

/**
 * The request's `unanswered` steering (joinPlan, or an answer that carried the plan on), taken once no turn of the plan
 * will receive it: its request ended, its host check runs, or the plan stopped. A plan's turn still takes it while one
 * runs, or while a step whose delivery is unconfirmed may still be that turn as the plan builds; a request the person
 * stopped keeps it (Stop stops).
 * Called under the session's lock.
 * @returns {Promise<{ input: object, user: object | null } | null>} the request of the person's own that answers it
 */
async function takeUnanswered(records, context) {
  const sessionId = context.session.sessionId;
  const state = await read(context.runtime.store, sessionId);
  const waiting = (state?.steering || []).filter((entry) => entry.unanswered);
  if (!waiting.length || state.stopped) return null;
  const building = (await readPlanState(context).catch(() => null))?.state === "building";
  // A plan's step whose message may have left (Check delivery) may still be the turn that takes it.
  if (!records.checkRunning(context) && (state.status === "working" || state.delivery === "uncertain" && building)) return null;
  for (const entry of waiting) delete entry.unanswered;
  await records.save(context, state);
  const input = {
    messageId: randomUUID(),
    message: waiting.map(({ text }) => text).join("\n\n"),
    displayMessage: `Answer my ${waiting.length === 1 ? "message" : "messages"} above.`,
    submissionKind: "send"
  };
  return { input, user: state.submittedBy || null };
}

/**
 * The person's messages that joined the plan and that no turn of it will receive (takeUnanswered) go to the AI as one
 * request of the person's own, as a message to a stopped or checking plan does. Never throws: a refusal (the person's
 * own newer message being prepared, say) is logged, and the message stays in the chat for them to send again.
 * @param {{ exclusive: Function, records: AssistantRoutingRecords, send: Function, logger: RuntimeLogger,
 *   isClosing: () => boolean }} routing
 * @param {string} sessionId
 * @param {object} options the routing options of the caller
 */
async function answerJoined({ exclusive, records, send, logger, isClosing }, sessionId, options) {
  try {
    if (isClosing()) return;
    const taken = await exclusive(sessionId, options, (context) => takeUnanswered(records, context));
    if (taken) await send(sessionId, taken.input, { ...options, ...(taken.user ? { vibe64User: taken.user } : {}) });
  } catch (error) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.joined_answer_failed",
      sessionId,
      code: error?.code,
      error: error?.message
    }, "Messages that joined the plan could not be answered as a request of their own.");
  }
}

/**
 * Whether a steer joins the saved request (joinSteering): a workflow's, as always, and the person's own into any request
 * that works the chat's plan (worksPlan), Senior's change to a building plan included (12 Dec 2026: its steer joined
 * nothing, so the turn the engine started for it was nobody's, and the plan's next step, refused beside it, stopped the
 * plan). Another session's message joins only a workflow's, as before.
 * @param {object} context the session's context
 * @param {object | null} request the saved request, whose turn runs
 * @param {object} input the steer
 */
const joinsRequest = async (context, request, input) => request?.workflow === true ||
  !fromAnotherSession(input) && await worksPlan(context, request);

/**
 * Stop ends the turn: the next message is a new request, which Router routes afresh. Sent while the stopped turn is
 * still ending, it waits for that turn to end rather than join it, and is refused, unsent, if it outlasts the wait.
 * @param {SessionAgentManager} agent
 */
async function afterStoppedTurn(agent, sessionId, context, state, native) {
  const deadline = Date.now() + STOPPED_TURN_WAIT_MS;
  let current = native;
  while (isStoppedTurn(state, current)) {
    if (Date.now() >= deadline) {
      throw Object.assign(failure(
        "The turn you stopped is still ending. Send your message again once it has stopped.",
        "vibe64_assistant_routing_stopped_turn_ending"
      ), { delivery: "not-sent" });
    }
    await new Promise(resolve => setTimeout(resolve, STOPPED_TURN_POLL_MS));
    current = await agent.sessionState(sessionId, context);
  }
  return current;
}

/**
 * A session with no AI chosen (one restored from an archive made before its choice became a trusted record, or copied
 * without its private records) chooses it with its first message, as a new session does: the sessions owner's
 * resolveSessionStart, for the session's own chat mode and the workspace's routing, as the person sending. The choice is
 * recorded (the store keeps it in its trusted place) before the message goes on; a routing that can't give one refuses
 * the message with its own reason. Returns the context, carrying the recorded choice.
 * @param {(input: object, options: object) => Promise<{ assistantSelection: object } | null>} resolveSessionStart
 * @param {string} sessionId
 * @param {object} context
 */
async function withSessionSelection(resolveSessionStart, sessionId, context) {
  if (vibe64AssistantSelectionFromMetadata(context.session.metadata, { required: false })) return context;
  const start = await resolveSessionStart({}, { session: context.session, vibe64User: context.vibe64User || null });
  if (!start) return context;
  const value = serializeVibe64AssistantSelection(start.assistantSelection);
  await context.runtime.store.writeMetadataValue(sessionId, VIBE64_ASSISTANT_SELECTION_METADATA, value);
  const metadata = { ...context.session.metadata, [VIBE64_ASSISTANT_SELECTION_METADATA]: value };
  return { ...context, session: { ...context.session, metadata } };
}

/**
 * Sending: a message's admission into a new or resumed request, its routing and delivery, and the
 * shutdown that closes the requests still being prepared.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {AssistantRoutingState} dependencies.routingState
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {AssistantRoutingDecisions} dependencies.decisions
 * @param {AssistantRoutingDelivery} dependencies.delivery
 * @param {AssistantRoutingCancellation} dependencies.cancellation
 * @param {SessionAgentManager} dependencies.agent
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<object>} dependencies.exclusive
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open
 * @param {(sessionId: string, input: object, context: object) => Promise<object>} dependencies.dispatch
 * @param {(sessionId: string, context: object) => Promise<object>} dependencies.interrupt
 * @param {import("./types.js").WritesWhileAssistantWorks} dependencies.writesWhileAssistantWorks
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses
 * @param {(timing: object) => void} dependencies.onTiming
 * @param {Parameters<typeof withSessionSelection>[0]} dependencies.resolveSessionStart the sessions owner's choice of a
 *   new session's AI, which the first message of a session with none records
 * @param {{ begin: Function, start: Function }} dependencies.planChecker the plan's final check (outcomes'
 *   beginPlanCheck and startPlanCheck), which the person's Retry runs again at a plan stopped in it
 * @param {import("./types.js").ServerRun} dependencies.serverRun This editor process's run, which a steer's own turn
 *   names once its request takes it (joinSteering)
 */
function createAssistantRoutingAdmission({
  routingState,
  records,
  decisions,
  delivery,
  cancellation,
  agent,
  exclusive,
  open,
  dispatch,
  interrupt,
  writesWhileAssistantWorks,
  listPasses,
  onTiming,
  resolveSessionStart,
  logger,
  planChecker,
  serverRun
}) {
  let closing = false;
  const { continueRequest } = createAssistantRoutingContinue({ records, decisions, delivery });

  /**
   * A steer joins the running turn, so while a Save or Update holds the agent-write lock it goes straight to that turn
   * instead of waiting for the lock, with the locked path's own checks: none while routing closes, and a message being
   * cancelled is not sent, or its turn is stopped once sent. Its entry in a workflow's steering list joins the
   * request's latest record unless the request was stopped or replaced. Null leaves every other case (no running
   * turn, a cancelled or repeated message) to the ordinary admission.
   */
  async function steerWithoutLock(sessionId, input, options) {
    if (closing) throw notSent("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
    const context = await open(sessionId, options);
    const store = context.runtime.store;
    if ((await readCancelled(store, sessionId)).some(entry => entry.messageId === input.messageId) ||
        await store.conversationMessageIdExists(sessionId, input.messageId)) return null;
    const native = await agent.sessionState(sessionId, context);
    if (!native?.turn?.active) return null;
    if (records.isCancelling(sessionId, context, input.messageId)) {
      throw notSent("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
    }
    const steered = await read(store, sessionId);
    // A turn the person stopped takes no steering; the ordinary admission routes the message once it ends.
    if (isStoppedTurn(steered, native)) return null;
    const result = await dispatch(sessionId, input, context);
    if (result?.delivered === true && records.isCancelling(sessionId, context, input.messageId)) {
      await interrupt(sessionId, context).catch((error) => logInterruptFailure(sessionId, error));
    }
    let persisted = null;
    if (result?.delivered === true && await joinsRequest(context, steered, input)) {
      await store.mutateSession(sessionId, async () => {
        const latest = await read(store, sessionId);
        if (!latest || latest.stopped || latest.messageId !== steered.messageId ||
            latest.steering.some(({ messageId }) => messageId === input.messageId)) return;
        joinSteering(latest, input, native.turn.id, result, serverRun.id);
        await store.writeMetadataValue(sessionId, STATE_KEY, JSON.stringify(latest));
        persisted = latest;
      });
    }
    if (persisted) await records.announce(context, persisted);
    return result;
  }

  function logInterruptFailure(sessionId, error) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.interrupt_failed",
      sessionId: sessionId,
      code: error?.code,
      error: error?.message
    }, "Stopping a cancelled message's turn failed; the cancel stays recorded.");
  }

  async function send(sessionId, input, options) {
    const owned = Boolean(input?.messageId) && !routingState.timings.has(input.messageId);
    if (owned) routingState.timings.set(input.messageId, { started: performance.now(), stages: {} });
    try {
      return await route(sessionId, input, options);
    } finally {
      const timing = owned && routingState.timings.get(input.messageId);
      if (timing) {
        routingState.timings.delete(input.messageId);
        onTiming({
          sessionId,
          messageId: input.messageId,
          stages: timing.stages,
          elapsedMs: Math.round(performance.now() - timing.started)
        });
      }
    }
  }


  async function route(sessionId, input, options) {
    if (options.purpose && options.purpose !== "junior") throw new TypeError("Generated main-chat work must declare Junior.");
    // Each pass, Deslop and the UI pass among them, runs in its own Senior turn.
    const explicitTask = options.purpose ? "" : assistantExplicitTask(input);
    let explicit = null;
    let context;
    let state;
    let direct;
    // The person's Retry at a plan stopped in its final check: the check runs again (planChecks.beginPlanCheck).
    let checks = false;
    const task = { cancelled: false, finished: Promise.withResolvers() };
    let key;
    // A new message refused here, including while the lock is busy, has not
    // reached the AI. Saying so lets the chat show it as not sent, with Edit and
    // Cancel, instead of an unconfirmed receipt that no delivery check can settle.
    // A retry of an existing request keeps that request's own delivery state, and the person's No to the whole-project
    // checks is no message at all.
    let refusedBeforeAdmission = !input.reviewAction;
    // The person's Retry or Fix it is the plan's action, decided under the lock (planActionInTurn), never a bare steer.
    if (input.submissionKind === "steer" && !explicitTask && !input.passAction) {
      const steered = await writesWhileAssistantWorks.withoutLock(sessionId, () => steerWithoutLock(sessionId, input, options));
      if (steered) return steered;
    }
    await exclusive(sessionId, options, async (current) => {
      records.mark(input.messageId, "lock-acquired");
      if (closing) throw failure("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
      context = current;
      key = records.keyFor(sessionId, context);
      // Finish earlier cancels' cleanup first; it never blocks this admission.
      await cancellation.settle(sessionId, context).catch((error) => logOperationalEvent(logger, "warn", {
        component: "vibe64.assistant_routing",
        event: "vibe64.assistant_routing.settle_failed",
        sessionId: sessionId,
        code: error?.code,
        error: error?.message
      }, "Earlier cancels' cleanup failed; this message is still admitted."));
      if ((await readCancelled(context.runtime.store, sessionId)).some(entry => entry.messageId === input.messageId)) {
        throw Object.assign(
          failure("This message was cancelled. Send it again as a new message.", "vibe64_assistant_message_cancelled"),
          { delivery: "not-sent" }
        );
      }
      context = await withSessionSelection(resolveSessionStart, sessionId, context);
      const preferences = assistantRoutingFromMetadata(context.session.metadata) ||
        (options.purpose || explicitTask ? { mode: options.purpose || "senior" } : null);
      if (!routingState.allowAuto && preferences?.mode === "auto") {
        throw failure("Auto is available in Main chat only. Choose Senior or Junior.", "vibe64_assistant_routing_auto_main_chat_only");
      }
      // The plan's actions above the message box: Retry (`continue`) and Fix it (`fix`).
      if (input.passAction !== undefined && !PLAN_ACTIONS.includes(input.passAction)) {
        throw Object.assign(failure("Choose Retry or Fix it above the message box.", "vibe64_assistant_routing_pass_action_invalid"), { delivery: "not-sent" });
      }
      // Passes ticked together in Passes run as one Senior request of their own, never joining a plan.
      const passesRun = input.passes !== undefined ? passesRunRequest(input, await listSessionPasses(listPasses, context.session)) : "";
      // Run the full test suite: a Senior request of its own too.
      const suiteRun = input.fullTestSuite === true && !passesRun ? await fullTestSuiteRequest(context) : "";
      explicit = passesRun ? { name: "The passes", code: "pass" } : suiteRun ? { name: "The full test suite", code: "full_test_suite" }
        : await explicitPass(input, explicitTask, context, listPasses);
      if (input.reviewAction === "retry") {
        if (routingState.running.has(key)) throw failure("Wait for request preparation to finish, or stop it.", "vibe64_assistant_routing_preparation_running");
        state = await read(context.runtime.store, sessionId);
        if (!routingState.allowAuto && state?.mode === "auto") {
          throw failure("Auto is available in Main chat only. Choose Senior or Junior and send a fresh request.", "vibe64_assistant_routing_auto_retry_unavailable");
        }
        if (state?.messageId !== input.messageId || !continuable(state)) {
          throw failure("There is no pending workflow to resume.", "vibe64_assistant_routing_nothing_to_resume");
        }
        direct = await continueRequest(sessionId, context, state);
        return;
      }
      if (!preferences) {
        direct = true;
        return;
      }
      const store = context.runtime.store;
      state = await read(store, sessionId);
      if (state?.messageId === input.messageId) refusedBeforeAdmission = false;
      const duplicate = await store.conversationMessageIdExists(sessionId, input.messageId);
      records.mark(input.messageId, "duplicate-checked");
      if (duplicate) {
        if (state?.messageId === input.messageId && ["uncertain", "sending"].includes(state.delivery)) {
          state.status = "working";
          state.delivery = "accepted";
          delete state.error;
          await records.save(context, state);
        }
        direct = { ok: true, delivered: true, duplicate: true, messageId: input.messageId };
        return;
      }
      if (state?.messageId === input.messageId &&
          (state.delivery === "uncertain" || state.delivery === "sending" && state.attemptedMessageId === input.messageId)) {
        if (state.input.message !== input.message) {
          throw failure("A retry must keep the original message. Cancel it to send an edited request.", "vibe64_assistant_routing_retry_message_changed");
        }
        try {
          direct = await delivery.deliver(sessionId, context, state);
        } catch (error) {
          state.error = error.message;
          await records.save(context, state);
          throw error;
        }
        return;
      }
      let native = await agent.sessionState(sessionId, context);
      records.mark(input.messageId, "native-state");
      // Stop ends the turn: the next message is a new request, also when the composer sent it as a steer of the
      // stopped turn, which it never joins.
      const afterStop = isStoppedRequest(state) && (!native?.turn?.active || isStoppedTurn(state, native));
      if (isStoppedTurn(state, native)) native = await afterStoppedTurn(agent, sessionId, context, state, native);
      // Steering keeps the running model and its instructions. It never goes
      // through the classifier, including while a review turn is running.
      if (native?.turn?.active) {
        if (explicit) {
          throw failure(
            `${explicit.name} uses the Senior model in its own turn. Finish or stop the current turn, then send ${explicit.name} again.`,
            `vibe64_assistant_routing_${explicit.code}_turn_active`
          );
        }
        // The person's Retry or Fix it at a stopped plan joins the running turn as their steer does, the plan Building
        // again with it, where that turn can carry the plan; otherwise it waits for the turn to end (planActionInTurn).
        const joining = input.passAction && !options.automaticFix
          ? await planActionInTurn({ records, allowAuto: routingState.allowAuto }, context, input, state, native) : null;
        if (joining) {
          Object.assign(task, joining);
          direct = true;
          return;
        }
        if (input.submissionKind === "send") throw failure("The assistant started another turn. Review it before sending.", "vibe64_assistant_routing_turn_started");
        // A steered message joins the running turn on that turn's mode and model,
        // even after the saved Chat mode (or Custom model) changed.
        // Steered into the plan's running turn, a message joins it and the plan goes on (item 31, 8 Dec 2026, the owner:
        // "A plan continues when a person speaks"): the turn's report goes stale, and its next one moves the plan on.
        if (await joinsRequest(context, state, input)) {
          Object.assign(task, { steeringRequestId: state.messageId, steeredTurnId: native.turn.id });
        }
        direct = true;
        return;
      }
      if (input.submissionKind === "steer" && !afterStop) {
        const completed = ["complete", "completed"].includes(native?.turn?.runState || native?.turn?.state || native?.turn?.status);
        throw Object.assign(failure(
          "That turn has finished. Send this as a new request.",
          completed ? "conversation_steer_turn_finished" : "conversation_not_steerable"
        ), { delivery: "not-sent" });
      }
      if (routingState.running.has(key)) {
        throw failure("This conversation is preparing a request. Cancel it or wait before sending another.", "vibe64_assistant_routing_request_preparing");
      }
      // Retry and Fix it go on with a plan that is not running. Sent while it builds or checks (a page from before, say)
      // they start nothing: never a second final check beside the running one (7 Dec 2026: a Continue during a
      // two-hour check started another), and the running one goes on.
      const running = input.passAction && state?.messageId !== input.messageId ? (await readPlanState(context).catch(() => null))?.state : "";
      if (["building", "checking"].includes(running)) {
        const busy = running === "checking" ? PLAN_SUITE_RUNNING : "The plan is building";
        throw notSent(`${busy}: Retry goes on once it stops.`, "vibe64_assistant_routing_plan_running");
      }
      // A message never stops a plan that builds (item 32, the owner: "A plan continues when a person speaks"): between
      // its turns (or while Senior changes it) it joins the plan's next turn (joinPlan). While the host runs the final
      // check, it goes to the AI and the check runs on, its end the plan's (E81: "unless the user presses STOP, tests must
      // continue"); the request that worked the plan ends. Only Stop stops a plan. Another session's message never joins
      // or stops it, and between the plan's turns starts no turn of its own, which would leave the plan nothing to go on.
      if (state?.messageId !== input.messageId && await worksPlan(context, state)) {
        const checkRuns = records.checkRunning(context);
        const anotherSession = fromAnotherSession(input);
        const planNow = (await readPlanState(context).catch(() => null))?.state;
        if (!checkRuns && anotherSession && ["building", "checking"].includes(planNow)) {
          throw notSent("This chat's plan is between two of its turns, so another session's message can't start a turn now. " +
            "Send it again once the plan's next turn runs or the plan stops.", "vibe64_assistant_routing_project_message_plan_between_turns");
        }
        // Only a request whose next turn will run (working, or its delivery unconfirmed) takes it: a refused step has none.
        if (!anotherSession && planNow === "building" && (state.status === "working" || continuable(state))) {
          // A follow-up turn carries no attachments: such a message waits for the plan's running turn (a steer) or its end.
          if (input.attachmentIds?.length) {
            throw notSent("A message with attachments can't join the plan between its turns: send it while the plan's turn " +
              "runs, or once the plan stops or ends.", "vibe64_assistant_routing_attachments_plan_between_turns");
          }
          if (explicit) {
            const words = `${explicit.name} runs in a turn of its own: send it once the plan stops or ends.`;
            throw notSent(words, `vibe64_assistant_routing_${explicit.code}_plan_building`);
          }
          direct = await joinPlan({ records, continueRequest }, sessionId, context, state, input);
          return;
        }
        if (checkRuns || !anotherSession && await records.stopPlan(context, MESSAGE_STOP)) {
          endWithPlan(state);
          await records.save(context, state);
        }
      }
      if (state?.messageId !== input.messageId && assistantRoutingRequestCanBeReplaced(state)) {
        state.stopped = true;
        state.review = false;
        state.status = "complete";
        delete state.error;
        await records.save(context, state);
      }
      if (state?.messageId !== input.messageId &&
          assistantRoutingRequestIsUnresolved(state, vibe64AssistantSelectionFromMetadata(context.session.metadata))) {
        throw failure("Resolve or cancel the pending request before sending another.", "vibe64_assistant_routing_request_unresolved");
      }
      if (state?.helper && state.messageId !== input.messageId) {
        throw failure("Retry cleanup of the previous routing helper before sending another request.", "vibe64_assistant_routing_helper_cleanup_required");
      }
      // A direct chat waits only once its agent has reported, while its next step is prepared.
      if (state?.messageId !== input.messageId && state?.status === "working" && state.delivery === "accepted" && state.workflow === true &&
          (state.mode === "auto" || state.outcome)) {
        const next = state.mode === "auto" ? "Senior review" : "next step";
        throw failure(`The coding turn is preparing its ${next}. Wait for it to finish before sending another request.`, "vibe64_assistant_routing_review_preparing");
      }
      if (state?.messageId === input.messageId) {
        if (!routingState.allowAuto && state.mode === "auto") {
          throw failure("Auto is available in Main chat only. Cancel this request and send a new one to Senior or Junior.", "vibe64_assistant_routing_auto_resend_unavailable");
        }
        if (state.input.message !== input.message) {
          throw failure("A retry must keep the original message. Cancel it to send an edited request.", "vibe64_assistant_routing_retry_message_changed");
        }
        if (state.stopped) throw failure("This request was cancelled. Send your draft as a new request.", "vibe64_assistant_routing_request_stopped");
        await decisions.admitMigratedRequest(context, state);
        if (!state.attemptedMessageId) {
          state.status = "working";
          state.delivery = state.resolvedMode ? "sending" : "routing";
          delete state.error;
          await records.save(context, state);
        }
      } else {
        const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
        const { goal, pinned: savedGoal } = await records.currentGoal(sessionId, context);
        records.mark(input.messageId, "goal-read");
        if (explicit && assistantGoalIsActive(goal)) {
          throw failure(
            `${explicit.name} can't start during the current goal. Choose Continue above the message box to finish it, or Cancel goal to end it, then send ${explicit.name} again.`,
            `vibe64_assistant_goal_${explicit.code}_blocked`
          );
        }
        if (!options.purpose && preferences.mode === "auto" && assistantGoalIsActive(goal) && !savedGoal) {
          throw failure("Choose Senior or Junior before working on a goal.", "vibe64_assistant_goal_auto_unsupported");
        }
        const saved = await records.readRoutingSettings();
        const pinnedGoal = assistantGoalIsActive(goal) && savedGoal;
        if (options.purpose && assistantGoalIsActive(goal) && pinnedGoal?.mode !== options.purpose) {
          throw failure("Finish or cancel the current goal before starting this Junior task.", "vibe64_assistant_goal_junior_task_blocked");
        }
        const mode = pinnedGoal?.mode || options.purpose || preferences.mode;
        const hasPlanRevision = Boolean(input.planRevision);
        // Main chat's own requests may report their plan finished, which starts its Review and Deslop; an explicit
        // task, generated work, a goal, temporary chats and lessons never do. Deslop must never rewrite a learner's
        // code, and a lesson teaches Save.
        const ownFinishes = routingState.allowAuto && !context.runtime?.learningScope && mode !== "fix" && !explicitTask &&
          !passesRun && !suiteRun && !options.purpose && !assistantGoalIsActive(goal);
        // The person's Retry or Fix it: the plan's step it starts (planActionStep), by one rule in every Main chat request,
        // a lesson's and Fix it with AI's too, whose stopped plan had no other way on (7 Dec 2026). Where a request can't
        // work a plan (a goal, a task, generated work) the words go as an ordinary message. Every other message while the
        // plan is stopped, an answer to the AI's question too, is a request of its own: Retry carries the plan on (the
        // owner, 11 Dec 2026, retiring item 33's answer that carried it on by itself). But a plan whose AI waits for
        // something outside the chat (planWaitStop) goes on with the next message the session receives, the person's,
        // Colleague's or another session's, as Retry does, with that message's words (the owner, 14 Dec 2026: "It's insane
        // that it asks me to retry"); one that can't carry it (a Custom chat's) is a request of its own.
        const planNow = input.passAction ? null : await readPlanState(context).catch(() => null);
        const waited = planNow?.state === "stopped" && planNow.stopped?.reason === "wait" ? planNow.stopped : null;
        const action = input.passAction || (waited ? "continue" : "");
        const planStep = routingState.allowAuto && action && !explicitTask && !passesRun && !suiteRun && !options.purpose &&
          !assistantGoalIsActive(goal) ? await planActionStep(context, action, mode, state, ownFinishes)
            .catch((error) => waited ? null : Promise.reject(error)) : null;
        // Another session's message is a request of its own, which never reports a plan finished, unless it carries on
        // the plan that waited.
        const finishes = ownFinishes && (!fromAnotherSession(input) || Boolean(planStep));
        // The plan as this request found it. Auto works from its plan; a direct
        // chat only notes it, and an unreadable one is none there.
        const plan = mode === "auto" ? await readWorkPlan(context)
          : finishes || planStep ? await readWorkPlan(context).catch(() => null) : null;
        if (hasPlanRevision && mode !== "auto") throw failure("Choose Auto to implement its plan. Direct roles work from your message.", "vibe64_assistant_routing_plan_requires_auto");
        if (hasPlanRevision && (!plan || plan.status !== "active" || plan.revision !== input.planRevision)) {
          throw failure("The active plan changed. Read the current plan before sending your request.", "vibe64_assistant_routing_plan_changed");
        }
        // The plan's Review and Deslop (Retry at a built plan), on Senior; its final check, on Senior where an AI turn runs it.
        const reviewing = planStep?.kind === "review";
        checks = planStep?.kind === "check";
        const implementing = planStep?.kind === "implement";
        let resolvedMode = mode;
        if (explicitTask || passesRun || suiteRun || reviewing || checks) resolvedMode = ["custom", "fix"].includes(mode) ? mode : "senior";
        else if (mode === "auto") resolvedMode = "";
        const review = mode === "auto" && finishes;
        // A Senior, Junior or Custom chat's request is its agent's work from the
        // start; Auto's becomes a workflow when Router classifies it.
        const directWork = finishes && mode !== "auto";
        state = {
          messageId: input.messageId,
          input: requestInput(input),
          mode,
          resolvedMode,
          ...(explicitTask ? { task: explicitTask } : {}),
          // The plan's Review and Deslop, in a Junior chat too.
          ...(reviewing ? { planReview: true } : {}),
          reason: explicitTask || passesRun || suiteRun || reviewing ? "review" : checks ? "implementation" : "",
          reviewsPlan: finishes,
          workPlan: mode === "auto" || planStep ? plan : null,
          schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA,
          observedSelection: selection,
          configuration: pinnedGoal?.configuration || { revision: saved.revision, owner: saved.owner, nonOwner: saved.nonOwner },
          override: pinnedGoal ? pinnedGoal.override || (!pinnedGoal.configuration ? {
            role: mode,
            selection: pinnedGoal.selection
          } : undefined)
            : !options.purpose && preferences.override ? { role: mode, selection: preferences.override } : undefined,
          settingsRevision: pinnedGoal?.settingsRevision ?? saved.revision,
          status: "working",
          delivery: resolvedMode ? "sending" : "routing",
          createdAt: new Date().toISOString(),
          review,
          workflow: directWork || reviewing || checks,
          stage: reviewing ? "review" : directWork || checks ? "implementation" : null,
          stalledTurns: 0,
          steering: [],
          planInvolved: hasPlanRevision || Boolean(planStep),
          // A failed final check's one automatic fix, sent as the person's Fix it (assistantRoutingPlanChecks.js): its
          // request says so through its Review and Deslop to the check, so the check's next failure stops the plan.
          ...(planStep?.fix && options.automaticFix === true ? { automaticFix: true } : {}),
          submittedBy: context.vibe64User ? Object.fromEntries(["username", "id", "role", "email", "preferredName"]
            .filter((name) => context.vibe64User[name] !== undefined)
            .map((name) => [name, context.vibe64User[name]])) : null
        };
        if (implementing) {
          const words = planStep.fix ? fixRequest(planStep.fix, mode, plan, runsFullTestSuite(context.session.metadata), state.automaticFix)
            : implementationContinued(planStep.step, mode, plan, waited ? { waited, input } : null);
          Object.assign(state.input, words);
        }
        // The message that carries on a plan waiting in its Review and Deslop joins that request, whose turn leads with it.
        if (waited && reviewing) state.steering.push({ messageId: input.messageId, text: input.displayMessage || input.message });
        // Ticked passes run as Genesis's requests for each, while the chat shows the person's own words.
        if (passesRun) Object.assign(state.input, { message: passesRun, displayMessage: input.displayMessage || input.message });
        // Run the full test suite asks its own words, and the request keeps what it is.
        if (suiteRun) {
          Object.assign(state.input, { message: suiteRun, displayMessage: input.displayMessage || input.message, fullTestSuite: true });
        }
        state.decision = await decisions.resolve(context, state);
        // The tool at admission; main chat's is the owner's Senior and Junior tool.
        state.workflowEngineId = pinnedGoal?.workflowEngineId || state.decision.engineId;
        records.mark(input.messageId, "resolved");
        if (assistantGoalIsActive(goal) &&
            !pinnedGoal &&
            !sameVibe64AssistantSelection(decisions.destinations(state.decision)[mode]?.effectiveSelection, selection)) {
          throw failure("Finish or cancel the current goal before changing its AI.", "vibe64_assistant_goal_ai_change_blocked");
        }
        // A goal pins its model, not a login that may have been replaced. This
        // new request captures current access; validateDecision still fences delivery.
        if (pinnedGoal?.selection &&
            !sameVibe64AssistantSelection(decisions.destinations(state.decision)[mode]?.effectiveSelection, pinnedGoal.selection)) {
          throw failure("The goal's pinned AI is no longer available. Choose its destination before resuming.", "vibe64_assistant_goal_pinned_ai_unavailable");
        }
        state.assignments = Object.fromEntries(
          Object.entries(decisions.destinations(state.decision)).map(([role, destination]) => [role, destination.effectiveSelection])
        );
        await records.save(context, state);
        records.mark(input.messageId, "route-saved");
        // Implement plan, Retry and Fix it start the plan Building (the final check marks itself Checking).
        if ((hasPlanRevision || planStep) && !checks) await records.recordPlanState(context, { state: "building" });
      }
      if (closing) throw failure("The assistant is shutting down. Reconnect before sending.", "vibe64_assistant_routing_unavailable");
      task.close = async () => {
        // The server's stop is not the person's Stop. A message already in its delivery may have reached the AI, so
        // its request stays as the delivery leaves it, and the next server's recovery resumes its turn, or says why
        // not, as after a crash. A message still being routed is stopped, unsent.
        if (task.delivering) return task.finished.promise;
        await cancellation.cancel(sessionId, options, { waitForCleanup: true });
        const persisted = await read(context.runtime.store, sessionId);
        if (persisted?.messageId === state.messageId && persisted.helper) {
          throw failure("The routing helper could not be closed. Retry after reconnecting the assistant.", "vibe64_assistant_routing_helper_close_failed");
        }
      };
      task.messageId = state.messageId;
      routingState.running.set(key, task);
    }).catch((error) => {
      if (refusedBeforeAdmission && error && typeof error === "object" && !error.delivery) error.delivery = "not-sent";
      throw error;
    });
    if (direct === true) {
      return exclusive(sessionId, options, async (current) => {
        records.mark(input.messageId, "dispatch-called");
        if (records.isCancelling(sessionId, current, input.messageId)) {
          throw Object.assign(
            failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled"),
            { delivery: "not-sent" }
          );
        }
        // A Retry or Fix it that joins the running turn sends that action's words (planActionInTurn).
        const sent = task.steer || input;
        const result = await dispatch(sessionId, sent, current);
        records.mark(input.messageId, "dispatched");
        // A Cancel that arrived during dispatch stops the turn this message started.
        if (result?.delivered === true && records.isCancelling(sessionId, current, input.messageId)) {
          await interrupt(sessionId, current).catch((error) => logInterruptFailure(sessionId, error));
        }
        if (result?.delivered === true && task.steeringRequestId) {
          const persisted = await read(current.runtime.store, sessionId);
          if (persisted?.messageId === task.steeringRequestId &&
            !persisted.steering.some(({ messageId }) => messageId === input.messageId)) {
            joinSteering(persisted, sent, task.steeredTurnId, result, serverRun.id);
            // The Retry or Fix it reached the turn its request still runs: that request is the plan's, as Retry's own
            // would be, and the plan Building again, so the turn's end goes on with the plan or stops it, never leaving it
            // Building with nothing running. A turn that ended meanwhile leaves the plan stopped.
            const plan = task.resumesPlan && carriesSteeredTurn(persisted, result) &&
              (await readPlanState(current).catch(() => null))?.state === "stopped" ? await readWorkPlan(current).catch(() => null) : null;
            const carries = plan?.status === "active";
            if (carries) Object.assign(persisted, { planInvolved: true, workPlan: plan, stalledTurns: 0 });
            await records.save(current, persisted);
            if (carries) await records.recordPlanState(current, { state: "building" });
          }
        }
        return result;
      });
    }
    if (direct) return direct;
    // The plan's final check the host's runner runs once this request is admitted, when the person's Retry starts it.
    let checking = null;
    try {
      if (!state.resolvedMode) {
        // The explicit Implement plan action already supplies its intent and
        // exact plan revision. Do not ask Router to reinterpret that approval.
        const decision = state.input.planRevision ? { mode: "junior", reason: "implementation" }
          : await decisions.classify(sessionId, context, state, task, options);
        // An addressed role is an instruction, not a classifier suggestion; only Senior makes a plan, so
        // planning is Senior's whatever role the Router or the message names.
        const requestedRole = /^\s*(senior|junior)(?:\s+developer)?\s*[:,]\s*\S/iu.exec(state.input.message)?.[1]?.toLowerCase();
        state.resolvedMode = decision.reason === "planning" ? "senior" : requestedRole || decision.mode;
        state.reason = decision.reason;
        // Another session's message is answered as a request of its own whatever Router reads in it: never a stage of
        // the plan (8 Dec 2026: routed as implementation, it started a plan the owner had not approved).
        const ownRequest = decision.reason === "conversation" || fromAnotherSession(state.input) && !state.planInvolved;
        state.stage = ownRequest ? null : decision.reason;
        state.workflow = !ownRequest && ["implementation", "review"].includes(decision.reason);
        state.review = state.workflow;
        if (ownRequest) state.workPlan = null;
      }
      if (task.cancelled) throw failure("Routing cancelled.", "vibe64_assistant_routing_task_cancelled");
      return await exclusive(sessionId, options, async (current) => {
        records.mark(state.messageId, "delivery-lock-acquired");
        const persisted = await read(current.runtime.store, sessionId);
        if (task.cancelled || persisted?.stopped) throw failure("Routing cancelled.", "vibe64_assistant_routing_task_cancelled");
        task.delivering = true;
        if (!checks) return delivery.deliver(sessionId, current, state);
        // The plan's final check: the host's runner runs it after the lock, or an AI turn now, the request's follow-up,
        // delivered with the selection this request was admitted with.
        state.deliverySelection ??= state.observedSelection;
        checking = await planChecker.begin(current, state);
        return { ok: true, delivered: !checking, messageId: state.messageId, verification: checking?.skipped ? "skipped" : checking ? "running" : "ai" };
      });
    } catch (error) {
      // A fully persisted cancellation needs no further mutation. Another
      // conversation starting must not turn it into a write-admission error.
      const persisted = await read(context.runtime.store, sessionId);
      if (persisted?.messageId === state.messageId && persisted.stopped &&
          !persisted.helper && !persisted.attemptedMessageId) {
        throw failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
      }
      const cancelled = await exclusive(sessionId, options, async (current) => {
        const latest = await read(current.runtime.store, sessionId);
        if (latest?.messageId !== state.messageId) return;
        if (latest.stopped) {
          if (latest.helper) {
            latest.error = error.message;
            await records.save(current, latest);
          }
          return !latest.helper && !latest.attemptedMessageId;
        }
        state.delivery = state.attemptedMessageId ? "uncertain" : "failed";
        state.status = "complete";
        state.error = error.message;
        await records.save(current, state);
      });
      if (cancelled) throw failure("Routing cancelled. Your message was not sent.", "vibe64_assistant_routing_cancelled");
      throw error;
    } finally {
      routingState.running.delete(key);
      task.finished.resolve();
      // The final check a Retry started runs on after its answer, as a turn's end runs it, never inside this request's
      // preparation: that held the chat for the whole check, refusing every message, and the Retry's own answer waited
      // as long (7 Dec 2026). Routing's close waits for it (planChecker.start).
      if (checking) {
        planChecker.start(sessionId, checking);
      }
    }
  }

  // The person's messages that joined the plan and that no turn of it will receive, answered (answerJoined).
  const answerJoinedMessages = (sessionId, options) =>
    answerJoined({ exclusive, records, send, logger, isClosing: () => closing }, sessionId, options);

  async function close() {
    closing = true;
    const tasks = [...routingState.running.values()];
    for (const task of tasks) task.cancelled = true;
    const results = await Promise.allSettled(tasks.map((task) => task.close()));
    await Promise.allSettled(routingState.settling);
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Assistant routing shutdown did not complete successfully.");
  }

  function isClosing() {
    return closing;
  }

  return Object.freeze({
    send,
    close,
    isClosing,
    answerJoined: answerJoinedMessages
  });
}

export {
  createAssistantRoutingAdmission
};
