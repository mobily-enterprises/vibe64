// A plan's Checking (shared/planState.js), its one final check: once its Review and Deslop has completed the plan,
// the project's whole Verification runs once, every part of it, and reports every failing part (E80, 8 Dec 2026: it
// stopped at the first, so each Fix it found only the next failure and the whole check ran again). The host's check
// runner runs it after the turn's lock (runWhole); a host without one gives it to one AI turn, which runs it and
// reports pass or fail: the same state. A pass is Done (the plan is archived and the work saved, as
// assistantRoutingPlanFinish.js does); a failure, or a check that couldn't run, stops the plan with one message: the
// failing parts, their first error lines and where their full logs are. Nothing reruns a part or hands the failure to the AI
// to fix by itself: the person's Fix it or Retry does (assistantRoutingAdmission.js). A host's run that failed gets one
// report turn (reportFailure, 8 Dec 2026) that tells the person what failed and fixes nothing; the retry stays the
// person's. A chat whose "Run full test suite after plan" is off skips Checking: the plan is Done without its suite.
// Replaced 7 Dec 2026: per-item reruns and attribution after a failed run, and the automatic hand-back, which the owner
// found too complicated.
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { assistantGoalIsActive, assistantRoutingOutcomeNotice } from "@local/vibe64-runtime/shared/assistantRouting";
import { ASSISTANT_PLAN_CHECK_MESSAGE, CHECK_ENVIRONMENT_FIRST } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { recordFullTestSuitePass } from "./fullTestSuiteRecord.js";
import { treeIdentity } from "./planItemChecks.js";
import { endWithPlan, noticeKey, read, runsFullTestSuite } from "./assistantRoutingRequests.js";

/** A part of a run, as the plan keeps it. */
const partFacts = ({ label, command, exit, runId }) => ({ label: label || "", command: command || "", exit: exit ?? null, runId: runId || "" });

/** What a run says of itself, as the request keeps it once it passed. @param {object} run the runner's answer */
const runFacts = (run) => ({
  command: run.command || "",
  counts: run.counts ?? null,
  exit: run.exit ?? null,
  runId: run.runId || "",
  ...(Array.isArray(run.parts) ? { parts: run.parts.map(partFacts) } : {})
});

/** Labels as words read them: "a", "a and b", "a, b and c". */
const joined = (labels) => (labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);

/**
 * Why a final check stopped the plan, from the runner's answer: every failing part (or the run, from a host that names
 * no parts), each with its command and exit, the files its output named and the run to follow for its full log, their
 * first error lines (each part's under its label when several failed), and any parts a host never ran; or, for a
 * refusal, why it couldn't run. Null when it passed. A host that stopped the run once its parts' failures reached its
 * limit (`stoppedAfterFailures`, the owner's 20, 8 Dec 2026) says so first, and the card's headline says it too.
 * @param {{ refusal?: { reason: string, part?: string, runId?: string }, command?: string, exit?: number, runId?: string,
 *   parts?: object[], notRun?: string[], stoppedAfterFailures?: number }} answer
 * @returns {{ reason: string, message: string, summary?: string, part?: string, firstLines?: string[], checkId?: string } | null}
 */
function checkStop(answer) {
  if (answer?.refusal) {
    const { reason, part = "", runId = "" } = answer.refusal;
    return { reason: "check-not-run", part, checkId: runId, message: `The plan's final check couldn't run${part ? ` (${part})` : ""}: ${reason}.` };
  }
  if (answer?.exit === 0) return null;
  const failing = (Array.isArray(answer?.parts) ? answer.parts : []).filter((entry) => entry.exit !== 0);
  const notRun = Array.isArray(answer?.notRun) && answer.notRun.length ? ` Not run: ${answer.notRun.join(", ")}.` : "";
  const limit = Number.isSafeInteger(answer?.stoppedAfterFailures) && answer.stoppedAfterFailures > 0 ? answer.stoppedAfterFailures : 0;
  const lead = limit ? `Stopped after ${limit} failing tests: something systemic is likely. ` : "";
  const summary = (part) => (limit ? { summary: `stopped after ${limit} failures${part ? ` in ${part}` : ""}` } : {});
  if (failing.length === 0) {
    const message = `${lead}The plan's final check failed: ${answer?.command || "its Verification"} exited ${answer?.exit ?? "without an exit status"}.${notRun}`;
    return { reason: "check-failed", message, ...summary(""), firstLines: [], checkId: String(answer?.runId || "").split(" ").at(-1) || "" };
  }
  const each = failing.map((part) => `${part.label} (${part.command}) exited ${part.exit}`
    + (part.failedFiles?.length ? `, its output naming ${part.failedFiles.join(", ")}` : "")
    + (part.runId ? `; its log: vibe64-helper check follow ${part.runId}` : ""));
  const lines = (part) => (Array.isArray(part.firstLines) ? part.firstLines : []);
  const part = joined(failing.map((entry) => entry.label));
  return {
    reason: "check-failed",
    message: `${lead}The plan's final check failed in ${failing.length === 1 ? "one part" : `${failing.length} parts`}: ${each.join(". ")}.${notRun}`,
    ...summary(part),
    part,
    firstLines: failing.length === 1 ? lines(failing[0]) : failing.flatMap((part) => [`${part.label}:`, ...lines(part)]),
    checkId: failing[0].runId || ""
  };
}

/**
 * @param {object} dependencies
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {import("./types.js").AssistantRoutingPlanFinish} dependencies.planFinish
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<unknown>}
 *   dependencies.exclusiveAtTurnEnd the lock for what follows a turn
 * @param {import("./types.js").CheckRunner | null} dependencies.checkRunner the host's, or null: an AI turn runs it
 * @param {(context: object, state: object, error: Error) => Promise<void>} dependencies.settleRefusedStep a refused
 *   step whose message may have left: it waits for Check delivery
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run, which a final check on the
 *   host's runner names, so the next run tells an orderly restart from a crash (outcomes' reconcile)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger where a full test suite pass that
 *   couldn't be recorded is told
 * @param {(context: object, state: object, plan: object) => Promise<void>} dependencies.reviewFirst the plan's Review
 *   and Deslop, for a plan an earlier editor sent to its check before that review completed it
 * @param {{ allowAuto: boolean }} dependencies.routingState whether this chat takes Vibe64's own turns (the failed
 *   suite's report turn), as the plan's Review and Deslop does
 */
function createAssistantRoutingPlanChecks({
  records, delivery, planFinish, exclusiveAtTurnEnd, checkRunner, settleRefusedStep, serverRun, reviewFirst, logger, routingState
}) {
  /**
   * Stops the plan (records.stopPlan) and ends the request that worked it: nothing is left to continue or wait for,
   * so only the person's Fix it or Retry goes on.
   */
  async function stopWithRequest(context, state, stop) {
    await records.stopPlan(context, stop);
    endWithPlan(state);
    delete state.planVerification;
    await records.save(context, state);
  }

  /**
   * A plan's next turn the delivery refused: one whose message may have left waits for Check delivery
   * (settleRefusedStep), as it may be running; one that never left stops the plan with why.
   */
  async function refusedStep(context, state, error) {
    if (state.attemptedMessageId) return settleRefusedStep(context, state, error);
    await stopWithRequest(context, state, { reason: "ended", message: `The plan's next turn couldn't start: ${error.message}` });
  }

  /**
   * The plan's reviewed end: Checking begins. With the host's runner the check runs after the lock (runPlanCheck,
   * given what this answers); without one, one AI turn runs it now (null), as a plan not reviewed yet goes to its
   * Review and Deslop instead (null). A chat whose "Run full test suite after plan" is off never enters Checking: the
   * plan is Done now, without its suite (`skipped`, with what saveFinished does after the lock, null when the plan is
   * gone or its archive failed).
   * @returns {Promise<{ messageId: string, session: object, running: { signal: AbortSignal, end: () => void } }
   *   | { skipped: true, finished: object | null } | null>}
   */
  async function beginPlanCheck(context, state) {
    // Only a plan its Review and Deslop completed is checked: an earlier editor checked a plan before that review, and
    // the check after an update must never archive code no review saw (7 Dec 2026). Its review comes first.
    const plan = await readWorkPlan(context);
    if (plan?.status === "active") {
      await reviewFirst(context, state, plan);
      return null;
    }
    // The switch is read here, once: the plan's outcome follows it, whatever the AI's texts said (they may lag a change).
    // Off, a host whose runner has a quick check (such as jskit check, seconds) runs that instead, before Save: a plan is
    // never saved that no check looked at (8 Dec 2026: a fixed sleep jskit check refuses reached main that way).
    const fullSuite = runsFullTestSuite(context.session.metadata);
    // readable-check: allow method-probe - optional operation: a host's runner may offer a quick check (hostChecks.js)
    const quick = !fullSuite && typeof checkRunner?.runQuickCheck === "function";
    if (!fullSuite && !quick) {
      // Nothing is left to deliver for this request: a request left sending would read as interrupted (reconcile).
      state.delivery = "accepted";
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check-skipped:${noticeKey(state)}`,
        text: "The full test suite is off for this chat: the plan is Done without it."
      });
      return { skipped: true, finished: await checkEnded(context, state, null) };
    }
    await records.recordPlanState(context, { state: "checking" });
    state.planVerification = { status: "running", startedAt: new Date().toISOString() };
    state.status = "working";
    if (checkRunner) {
      // The host runs it, not an AI turn: nothing is left to deliver for this request, and this run runs it.
      state.delivery = "accepted";
      state.serverRunId = serverRun.id;
      await records.save(context, state);
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check:${noticeKey(state)}:${state.planVerification.startedAt}`,
        text: quick ? "The plan is built and reviewed: the full test suite is off for this chat, so Vibe64 runs the project's quick " +
          "check before saving." : "The plan is built and reviewed: Vibe64 runs its final check, the project's whole Verification, once."
      });
      // Its signal aborts when the plan stops while it runs.
      // The request as it is now: the check's end uses it if a message replaced the request meanwhile (E81).
      return {
        messageId: state.messageId,
        request: { ...state },
        session: context.session,
        running: records.startCheck(context),
        ...(quick ? { quick: true } : {})
      };
    }
    Object.assign(state, {
      wholeChecks: { status: "run" },
      planReview: false,
      planInvolved: true,
      resolvedMode: ["custom", "fix"].includes(state.mode) ? state.mode : "senior"
    });
    await records.prepareFollowup(context, state, "implementation");
    state.followup = { ...state.followup, displayMessage: "Run the plan's final check.", message: `${ASSISTANT_PLAN_CHECK_MESSAGE}\n\n${state.followup.message}` };
    await records.save(context, state);
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      if (state.attemptedMessageId) await settleRefusedStep(context, state, error);
      else await stopWithRequest(context, state, { reason: "check-not-run", message: `The plan's final check couldn't start: ${error.message}` });
    }
    return null;
  }

  /**
   * After the lock: the host's runner runs the whole Verification, every part, then, under the
   * lock, the plan is Done or Stopped. A plan stopped meanwhile (the person's message or Stop, which also abort the
   * runner's signal) or a request replaced is left as it is. A check the chat's switch skipped runs nothing: its
   * finished plan is saved as automatic save says.
   * @param {string} sessionId
   * @param {{ messageId: string, session: object, running: { signal: AbortSignal, end: () => void } }
   *   | { skipped: true, finished: object | null } | null} pending what beginPlanCheck answered
   */
  async function runPlanCheck(sessionId, pending) {
    if (!pending || typeof pending !== "object") return;
    if (pending.skipped) return planFinish.saveFinished(sessionId, pending.finished);
    let answer;
    // The session's tree: a part that passed on the same tree doesn't run again, so Retry or Resume goes on at the
    // part where the check stopped (E79, 8 Dec 2026).
    const tree = await treeIdentity(pending.session).catch(() => "");
    try {
      const onPart = (part) => void reportPart(sessionId, part).catch(() => {});
      const request = { session: pending.session, signal: pending.running.signal, tree, onPart };
      answer = pending.quick ? await checkRunner.runQuickCheck(request) : await checkRunner.runWhole(request);
    } catch (error) {
      answer = { refusal: { reason: error.message } };
    } finally {
      pending.running.end();
    }
    let finished = null;
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      // The check's end is the plan's while the plan is still Checking (only Stop stops it). A message may have replaced
      // the check's request meanwhile (E81): then the plan ends with the check's own request as it was, and the
      // message's request goes on untouched.
      if ((await readPlanState(context))?.state !== "checking") return;
      const state = await read(context.runtime.store, sessionId);
      const own = state?.messageId === pending.messageId && state.planVerification?.status === "running" && !state.stopped;
      const request = own ? state : pending.request;
      try {
        // A pass on a tree a message's answer has changed since counts for the tree it ran on only: Resume runs what
        // the new tree needs.
        const changed = !own && !checkStop(answer) && tree && await treeIdentity(pending.session).catch(() => "") !== tree;
        if (changed) {
          const message = "The code changed while the plan's final check ran: Resume runs it on the new code.";
          await records.stopPlan(context, { reason: "message", stoppedIn: "checking", message });
        } else {
          // A project with no quick check (`none`) is Done as the switch says; a quick check's pass is no full-suite pass.
          const run = answer?.none ? null : answer;
          if (answer?.none) {
            await records.writeNotice(context, request, {
              messageId: `assistant-plan-check-skipped:${noticeKey(request)}`,
              text: "The full test suite is off for this chat: the plan is Done without it."
            });
          }
          const suitePassed = Boolean(run) && !pending.quick;
          finished = await checkEnded(context, request, checkStop(run || { exit: 0 }), run, { saves: own, suitePassed });
        }
      } catch (error) {
        // Whatever fails as the check ends (its notice, the plan's archive) stops the plan with why: never Checking
        // with nothing running.
        const message = `The plan's final check ended, but Vibe64 couldn't finish it: ${error.message}`;
        if (own) await stopWithRequest(context, state, { reason: "check-not-run", stoppedIn: "checking", message });
        else await records.stopPlan(context, { reason: "check-not-run", stoppedIn: "checking", message });
      }
    });
    await planFinish.saveFinished(sessionId, finished);
  }

  /**
   * The part the host starts now, for the plan bar ("the full test suite, part N of M (name)"), while the plan is
   * Checking, whatever request a message made meanwhile (8 Dec 2026: Katie's bar stayed at the part her message came
   * during, part 2 of 9, while the check ran on; E81 keeps a check running past a message). The host announces a part
   * as its check is made, naming it (`checkId`), and the record's time is the part's start: `plan read` gives the AI the
   * check to follow (vibe64-helper check follow <id>) and since when. No person-facing text shows the id.
   */
  async function reportPart(sessionId, { label, index, count, checkId }) {
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      if ((await readPlanState(context))?.state !== "checking") return;
      if (Number.isSafeInteger(index) && Number.isSafeInteger(count) && typeof label === "string") {
        const named = typeof checkId === "string" && checkId ? { checkId } : {};
        await records.recordPlanState(context, { state: "checking", part: { index, count, label, ...named } });
      }
    });
  }

  /**
   * The project's full test suite passed as the plan's final check: its last pass for the reminder
   * (fullTestSuiteRecord.js). A record that can't be written is logged and never stops a passing plan.
   */
  async function recordSuitePass(context) {
    try {
      await recordFullTestSuitePass(context.runtime.stateRoot, new Date());
    } catch (error) {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.plan_check",
        event: "vibe64.plan_check.suite_pass_unrecorded",
        code: error?.code,
        error: error?.message
      }, "The full test suite's pass could not be recorded.");
    }
  }

  /**
   * The final check ended: passed, the plan is Done (finishPlan; its passes are recorded only for a host's own run,
   * `run`) and the full test suite's pass is recorded (a host's run, or the AI's turn's report, `suitePassed`; a plan
   * finished without its suite records none); otherwise it stops with why.
   * @returns {Promise<object | null>} what saveFinished does after the lock
   */
  async function checkEnded(context, state, stop, run = null, { saves = true, suitePassed = Boolean(run) } = {}) {
    if (stop) {
      if (saves) await stopWithRequest(context, state, { ...stop, stoppedIn: "checking" });
      else await records.stopPlan(context, { ...stop, stoppedIn: "checking" });
      // Only a host's run that failed gets the report turn: the AI's own check turn has reported already, a check that
      // couldn't run has nothing to report, and a request a message replaced (E81) is the person talking to the AI.
      if (saves && run && stop.reason === "check-failed") await reportFailure(context, state);
      return null;
    }
    const plan = await readWorkPlan(context);
    if (!plan || !saves && plan.status === "active") {
      endWithPlan(state);
      if (saves) await records.save(context, state);
      return null;
    }
    // An earlier editor's AI turn checked a plan its Review and Deslop hadn't completed: that review comes first.
    if (plan.status === "active") {
      await reviewFirst(context, state, plan);
      return null;
    }
    if (run) state.planVerification = { status: "passed", run: runFacts(run) };
    else delete state.planVerification;
    delete state.wholeChecks;
    if (run) {
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check-passed:${noticeKey(state)}`,
        text: `The plan's final check passed: ${run.command} (run ${run.runId}).`
      });
    }
    if (suitePassed) await recordSuitePass(context);
    const finished = await planFinish.finishPlan(context, state, plan, { saves });
    // A plan its archive left completed (the request says why) is done all the same: nothing checks it again.
    if (!finished) await records.recordPlanState(context, null);
    return finished;
  }

  /**
   * The full test suite failed on the host's runner and the plan is Stopped: one short Senior turn, Vibe64's own as the
   * plan's Review and Deslop is (and gated as it is: a chat that takes automatic turns, no goal running), tells the
   * person which parts failed and whether the evidence points to the environment or the code (CHECK_ENVIRONMENT_FIRST),
   * and asks whether they want the details. It fixes nothing and changes nothing the plan's record says: Fix it and
   * Retry stay the person's. It is no step of the plan, so its end completes the request. A refused delivery is logged
   * and leaves the plan Stopped as it is.
   */
  async function reportFailure(context, state) {
    const stopped = (await readPlanState(context))?.stopped;
    if (!stopped || !routingState?.allowAuto ||
      assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) return;
    Object.assign(state, { planInvolved: false, planReview: false, workflow: false, review: false, reason: "conversation", resolvedMode: "senior" });
    delete state.wholeChecks;
    await records.prepareFollowup(context, state, null);
    const lines = stopped.firstLines?.length ? `\n\nIts first error lines:\n${stopped.firstLines.join("\n")}` : "";
    const log = stopped.log ? `\n\nThe full log: ${stopped.log}` : "";
    state.followup = {
      ...state.followup,
      displayMessage: "What failed in the full test suite?",
      message: "The plan's full test suite failed. This turn only reports: change no files, run no fix. " +
        `${CHECK_ENVIRONMENT_FIRST} Then tell the person, in one or two sentences, which parts failed and whether the evidence ` +
        "points to the environment or the code, and ask whether they want the details. Do not quote commands, check ids, " +
        `file lists or error lines unless they ask.\n\nThe failure: ${stopped.message}${lines}${log}`
    };
    state.status = "working";
    await records.save(context, state);
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.plan_check",
        event: "vibe64.plan_check.report_refused",
        sessionId: context.session.sessionId,
        code: error?.code,
        error: error?.message
      }, "The failed full test suite's report turn could not start.");
      // One whose message may have left waits for Check delivery; one that never left ends: the plan stays Stopped.
      if (state.attemptedMessageId) return settleRefusedStep(context, state, error);
      endWithPlan(state);
      await records.save(context, state);
    }
  }

  /**
   * The AI turn that ran the final check, without a host runner, ended: complete is its pass; any other report, or
   * none, stops the plan with what it said.
   * @param {{ decision: string, explanation: string } | null} outcome its report, when it made one for this turn
   */
  function checkTurnEnded(context, state, outcome) {
    if (outcome?.decision === "complete") return checkEnded(context, state, null, null, { suitePassed: true });
    const stop = outcome ? { reason: "check-failed", message: outcome.explanation }
      : { reason: "check-not-run", message: "The AI's turn that ran the plan's final check ended without reporting how it went." };
    return checkEnded(context, state, stop);
  }

  return Object.freeze({
    beginPlanCheck,
    runPlanCheck,
    checkTurnEnded,
    refusedStep,
    stopWithRequest
  });
}

export { checkStop, createAssistantRoutingPlanChecks, runFacts };
