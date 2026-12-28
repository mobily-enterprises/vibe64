// A plan's Checking (shared/planState.js), its one final check: once its Review and Deslop has completed the plan,
// the project's whole Verification runs once, every part of it, and reports every failing part (E80, 8 Dec 2026: it
// stopped at the first, so each fix found only the next failure and the whole check ran again). The host's check
// runner runs it after the turn's lock (runWhole); a host without one gives it to one AI turn, which runs it and
// reports pass or fail: the same state. A pass is Done (the plan is archived and the work saved, as
// assistantRoutingPlanFinish.js does); a failure, or a check that couldn't run, leaves the plan waiting for the person
// with one message: the failing parts, their first error lines and where their full logs are. A failure gets one
// automatic fix (the owner, 9 Dec 2026: "AI fixes it, re-checks once, AND if it STILL fails, Stop, but always explained
// clearly why something isn't quite right and what the user should do -- written in the ai message, not in a ...
// banner"): Vibe64 delivers it itself (fixOnce), recorded on the plan (`automaticFix: "used"`, 15 Dec 2026), through
// its Review and Deslop to the check again; the second failure leaves the plan waiting for the person, still on, and
// their next message is one more fix and check (assistantRoutingAdmission.js). A host's run that left the plan waiting
// gets one report turn (reportFailure) whose reply explains it. A chat whose "Run full test suite after plan" is off
// skips Checking: the plan is Done without its suite. Replaced 7 Dec 2026: per-item reruns and attribution after a
// failed run, and the automatic hand-back, which the owner found too complicated. A pass's final check (26 Dec 2026:
// passes come out of plans) runs on the same path with its own record (passCheckState.js) in place of the plan's state,
// through a small owner of that record (planOwner, passOwner): the Stack's whole Verification on the host's runner
// whatever the chat's switch says, or inside a Master pass's queue that verifies at its end, the quick check for each
// item but the last, as its checkpoint. A pass writes Genesis's `verified` with the check's evidence and has the pass
// finished (planFinish.finishPass); its one automatic fix is the pass request's implementation turn, with no plan.
import { moveRequest, requestInFlight, requestIsOpen } from "@local/vibe64-runtime/shared/assistantRequestState";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import {
  assistantGoalIsActive, assistantRoutingOutcomeNotice, assistantRoutingStatusIsPending
} from "@local/vibe64-runtime/shared/assistantRouting";
import { ASSISTANT_PLAN_CHECK_MESSAGE, CHECK_ENVIRONMENT_FIRST } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { CHECK_FAILED_AFTER_FIX, planWaiting } from "../shared/planState.js";
import { manageWorkPlan, readWorkPlan } from "./assistantWorkPlan.js";
import { fixRequest } from "./assistantRoutingAdmission.js";
import { recordFullTestSuitePass } from "./fullTestSuiteRecord.js";
import { treeIdentity } from "./planItemChecks.js";
import { readPassCheck } from "./passCheckState.js";
import { NO_PASS_CHECK_WAKE } from "./passCheckWake.js";
import { isPassRequest, passRunOf } from "./passRequests.js";
import { BY_FOCUSED_TESTS } from "./genesisPassRun.js";
import {
  PASS_AUTOMATIC_FIX_NOTICE, createCheckOwners, focusedRef, passCheckNeeds, passFixRequest, passFixTurn, sourceHeadTree
} from "./passFinalCheck.js";
import { CONVERSATION_BUSY, endWithPlan, noticeKey, read, runsFullTestSuite, stepWaitsForIdle } from "./assistantRoutingRequests.js";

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

// The chat's line as the automatic fix starts.
const AUTOMATIC_FIX_NOTICE = "The plan's final check failed: Vibe64 has the AI fix it once, then runs the check again.";

/**
 * Whether the plan's record is in its final check and not waiting for the person, paused or not: a check that ends
 * while the person paused the plan still records its result (15 Dec 2026).
 * @param {{ phase?: string, waiting?: object } | null} record the plan's record
 */
const checkingNow = (record) => record?.phase === "checking" && !record.waiting;

/** Labels as words read them: "a", "a and b", "a, b and c". */
const joined = (labels) => (labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);

/**
 * Why a final check left the plan waiting, from the runner's answer: every failing part (or the run, from a host that names
 * no parts), each with its command and exit, the files its output named and the run to follow for its full log, their
 * first error lines (each part's under its label when several failed), and any parts a host never ran; or, for a
 * refusal, why it couldn't run. Null when it passed. A host that stopped the run once its parts' failures reached its
 * limit (`stoppedAfterFailures`, the owner's 20, 8 Dec 2026) says so first, and the bar's short line says it too. The
 * fields are the plan's `waiting`'s (planWaiting), its kind's own words where it names no `why`.
 * @param {{ refusal?: { reason: string, part?: string, runId?: string }, command?: string, exit?: number, runId?: string,
 *   parts?: object[], notRun?: string[], stoppedAfterFailures?: number }} answer
 * @param {"plan" | "pass"} [work] whose check it was, which its words name
 * @returns {{ kind: string, message: string, why?: string, part?: string, firstLines?: string[], checkId?: string } | null}
 */
function checkStop(answer, work = "plan") {
  // A check stopped from outside while the plan was Checking (the AI's `check stop` at the person's word; the person's
  // own Stop leaves the plan waiting first): nothing failed, and the person's next message runs it again (11 Dec 2026,
  // public's "general", told the check "couldn't run" and asked the AI why).
  if (answer?.refusal?.reason === "stopped") {
    return { kind: "check-stopped", message: `The ${work}'s final check was stopped before it finished: your next message runs it again.` };
  }
  if (answer?.refusal) {
    const { reason, part = "", runId = "" } = answer.refusal;
    return { kind: "check-not-run", part, checkId: runId, message: `The ${work}'s final check couldn't run${part ? ` (${part})` : ""}: ${String(reason ?? "").replace(/\.+$/u, "")}.` };
  }
  if (answer?.exit === 0) return null;
  const failing = (Array.isArray(answer?.parts) ? answer.parts : []).filter((entry) => entry.exit !== 0);
  const notRun = Array.isArray(answer?.notRun) && answer.notRun.length ? ` Not run: ${answer.notRun.join(", ")}.` : "";
  const limit = Number.isSafeInteger(answer?.stoppedAfterFailures) && answer.stoppedAfterFailures > 0 ? answer.stoppedAfterFailures : 0;
  const lead = limit ? `Stopped after ${limit} failing tests: something systemic is likely. ` : "";
  const why = limit ? { why: `the final check stopped after ${limit} failures` } : {};
  if (failing.length === 0) {
    const message = `${lead}The ${work}'s final check failed: ${answer?.command || "its Verification"} exited ${answer?.exit ?? "without an exit status"}.${notRun}`;
    return { kind: "check-failed", message, ...why, firstLines: [], checkId: String(answer?.runId || "").split(" ").at(-1) || "" };
  }
  const each = failing.map((part) => `${part.label} (${part.command}) exited ${part.exit}`
    + (part.failedFiles?.length ? `, its output naming ${part.failedFiles.join(", ")}` : "")
    + (part.runId ? `; its log: vibe64-helper check follow ${part.runId}` : ""));
  const lines = (part) => (Array.isArray(part.firstLines) ? part.firstLines : []);
  const part = joined(failing.map((entry) => entry.label));
  return {
    kind: "check-failed",
    message: `${lead}The ${work}'s final check failed in ${failing.length === 1 ? "one part" : `${failing.length} parts`}: ${each.join(". ")}.${notRun}`,
    ...why,
    part,
    firstLines: failing.length === 1 ? lines(failing[0]) : failing.flatMap((part) => [`${part.label}:`, ...lines(part)]),
    checkId: failing[0].runId || ""
  };
}

/**
 * What the report turn asks once a final check left the plan waiting for the person: it only explains, in its own
 * reply, in plain words (the owner, 9 Dec 2026: "always explained clearly why something isn't quite right and what the
 * user should do -- written in the ai message"). For a failure, what failed (the parts and the test files they named),
 * why (the environment or the code, CHECK_ENVIRONMENT_FIRST), what was tried (the automatic fix, `fixed`) and what the
 * person should do; for a check that couldn't run, which check, why and what to do. Never the commands, check ids or
 * log lines, unless asked.
 * @param {{ kind: string, message: string, firstLines?: string[], log?: string }} waiting why the plan waits (its `waiting`)
 * @param {boolean} fixed the plan's automatic fix ran before this failure (`automaticFix: "used"`)
 * @param {{ work?: "plan" | "pass" }} [options] `work`: whose check it was, which its words name
 * @returns {{ displayMessage: string, message: string }}
 */
function reportWords(waiting, fixed, { work = "plan" } = {}) {
  const lines = waiting.firstLines?.length ? `\n\nIts first error lines:\n${waiting.firstLines.join("\n")}` : "";
  const log = waiting.log ? `\n\nThe full log: ${waiting.log}` : "";
  const quiet = "Do not quote commands, check ids or log lines unless they ask.";
  if (waiting.kind === "check-not-run") {
    return {
      displayMessage: "Why couldn't the final check run?",
      message: `The ${work}'s final check couldn't run, so the ${work} waits for the person: nothing in the code failed, and ` +
        "nothing was fixed. This turn only explains: change no files, run no fix and no check. Find out why it couldn't run: " +
        "the test machine and its log, the services and the environment it needs. Then tell the person, in plain words, in " +
        "your reply: which check couldn't run and why, and what they should do: tell me when it's sorted: your next message " +
        `carries the ${work} on and runs the check again; or what only they can do. ` +
        `${quiet}\n\nWhy it couldn't run: ${waiting.message}${log}`
    };
  }
  const tried = fixed ? "Vibe64 already had the AI fix it once and ran the check again, which failed again"
    : "nothing yet: the person's next message has the AI fix it and runs the check again";
  return {
    displayMessage: "What failed in the final check?",
    message: `The ${work}'s final check failed${fixed ? " again after one automatic fix" : ""}, so the ${work} waits for the person. ` +
      `This turn only explains: change no files, run no fix. ${CHECK_ENVIRONMENT_FIRST} Then tell the person, in plain words, ` +
      "in your reply: what failed (each failing part, and the test files it named), why you think it failed (the environment " +
      `or the code, and the evidence), what was tried (${tried}), and what they should do next: once an environmental cause ` +
      `is fixed, tell me when it's sorted: your next message carries the ${work} on and runs the check again; a decision only ` +
      `they can make; or a fix outside the code. ${quiet}` +
      `\n\nThe failure: ${waiting.message}${lines}${log}`
  };
}

/**
 * The project's full test suite passed as the plan's final check: its last pass for the reminder
 * (fullTestSuiteRecord.js). A record that can't be written is logged and never stops a passing plan.
 */
async function recordSuitePass(logger, context) {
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

/** Whether a delivery was refused because another turn of the chat's engine runs now (CONVERSATION_BUSY). */
async function turnRunsBeside(agent, context, error) {
  if (!CONVERSATION_BUSY.includes(error?.code)) return false;
  return (await agent.sessionState(context.session.sessionId, context).catch(() => null))?.turn?.active === true;
}

/**
 * The chat's line as a final check starts on the host's runner: a plan's, or a pass's (`pass`), its whole Verification
 * or the quick check (`quick`: the chat's switch is off, or a Master pass's checkpoint).
 */
function hostCheckNotice(quick, pass) {
  if (pass) {
    return quick ? "The pass is reviewed: Vibe64 runs the project's quick check as its checkpoint; the whole Verification runs " +
      "after the Master pass's last pass." : "The pass is reviewed: Vibe64 runs its final check, the project's whole Verification, once.";
  }
  return quick ? "The plan is built and reviewed: the full test suite is off for this chat, so Vibe64 runs the project's quick " +
    "check before saving." : "The plan is built and reviewed: Vibe64 runs its final check, the project's whole Verification, once.";
}

/**
 * Whether a request of the person's other than `state` is unresolved: a message whose answer runs (as its engine says
 * now), is being sent, or asked them something (ownTurnWhen's "after-answer").
 * @param {import("./types.js").SessionAgentManager} agent the chat's AI, whose engine says whether its turn runs
 * @param {object} context under the session's lock
 * @param {object | null} state the check's request, or null
 */
async function personsRequestUnderWay(agent, context, state) {
  const sessionId = context.session.sessionId;
  const current = await read(context.runtime.store, sessionId);
  const runs = async () => requestIsOpen(current) &&
    (await agent.sessionState(sessionId, context).catch(() => null))?.turn?.active === true;
  return Boolean(current) && current.messageId !== state?.messageId && (requestInFlight(current) ||
    current.awaitingAnswer === true || assistantRoutingStatusIsPending(current) || await runs());
}

/**
 * A pass's own steps of its final check (26 Dec 2026: passes come out of plans), which createAssistantRoutingPlanChecks
 * runs on the plan's path: its focused finish (no check starts, 28 Dec 2026), the needs it checks first, its one
 * automatic fix and its pass. Its waits, notices, the fix's delivery and the full test suite's record are that path's
 * own (`waitWithRequest`, `deliverFix`; the full test suite's record, recordSuitePass).
 * @param {object} dependencies
 */
function createPassChecks({
  records, planFinish, checkRunner, genesisPass, passOwner, waitWithRequest, deliverFix, logger, agent
}) {
  /**
   * A pass request's reviewed end (the owner, 28 Dec 2026: "consider the pass finished once the focused tests pass"):
   * no final check starts. Vibe64 reports `verified` as host:focused-tests-only, its ref naming the session's checks
   * since the run started (focusedRef), and the pass finishes and saves as after a passing final check (passChecked).
   * The whole Verification runs only when the person asks for it. A pass an earlier editor left in its final check
   * finishes the same way here (reconcile), its check stopped (finishFocused). A pass Genesis hasn't recorded reviewed
   * at HEAD, or a status Genesis can't give, leaves the pass waiting for the person, saying why.
   * @param {object} context under the session's lock
   * @param {object} state the pass request (passRunOf)
   * @returns {Promise<{ skipped: true, finished: object } | null>} what runPlanCheck saves after the lock, or null
   */
  async function beginPassCheck(context, state) {
    // Nothing is left to deliver for this request: a request left sending would read as interrupted (reconcile).
    state.delivery = "accepted";
    const finished = await finishFocused(context, state, passRunOf(state), { owned: true });
    return finished && { skipped: true, finished };
  }

  /**
   * Finishes a pass on its focused tests (beginPassCheck): the final check an earlier editor left running for it is
   * stopped first, by its check id through the host runner's stop (`stopCheck`), then `verified` is written as
   * host:focused-tests-only and the pass finishes (passChecked). This record lasts only until the Genesis 1.12.1 pin,
   * which finishes a pass after its review, with no `verified`.
   * @param {{ owned: boolean }} options whether `state` is the pass's own request
   * @returns {Promise<object | null>} saveFinished's input, or null
   */
  async function finishFocused(context, state, passRun, { owned }) {
    const left = await passOwner.read(context).catch(() => null);
    const checkId = checkingNow(left) && !records.checkRunning(context) ? left.part?.checkId : "";
    // readable-check: allow method-probe - optional operation: a host's runner may stop a check by its id (types.js)
    if (checkId && typeof checkRunner?.stopCheck === "function") {
      await Promise.resolve(checkRunner.stopCheck({ session: context.session, checkId })).catch(() => {});
    }
    const pending = await passCheckPending(context, state, passRun, { owned });
    if (!pending) return null;
    await records.writeNotice(context, state, {
      messageId: `assistant-pass-focused:${noticeKey(state)}`,
      text: "The pass is reviewed: Vibe64 finishes it on its focused tests, with no full run. The whole Verification runs " +
        "only when you ask for it."
    });
    const ref = await focusedRef(context, pending.runStartedAt);
    return passChecked(context, state, null, { saves: owned, suitePassed: false, pass: { ...pending.pass, ref, by: BY_FOCUSED_TESTS } });
  }

  /**
   * The pass's check record is Checking its run, and what its check needs is read (passCheckNeeds). Anything missing
   * leaves the pass waiting for the person (with its request ended when `owned`, the check's own request): null.
   * @param {object} state the chat's request
   * @param {object} passRun the run the check is for
   * @param {{ owned: boolean }} options
   * @returns {Promise<{ startedAt: string, quick: boolean,
   *   pass: { passRun: object, checkpoint: boolean, head: string, tree: string } } | null>}
   */
  async function passCheckPending(context, state, passRun, { owned }) {
    await passOwner.recordPhase(context, "checking", { passRun });
    const needs = await passCheckNeeds({ checkRunner, genesisPass }, context, passRun);
    if (needs.refusal) {
      const waiting = planWaiting({ kind: "check-not-run", message: needs.refusal });
      if (owned) await waitWithRequest(context, state, waiting, passOwner);
      else await passOwner.waitForPerson(context, waiting);
      return null;
    }
    const { checkpoint, quick, head, tree, runStartedAt } = needs;
    return { startedAt: new Date().toISOString(), quick, runStartedAt, pass: { passRun, checkpoint, head, tree } };
  }

  /**
   * A pass's failed final check's one automatic fix, Vibe64's own turn, on the chat's request as it is (`state`): the
   * pass's check record is Building with its fix used (`automaticFix: "used"`), and the request becomes the pass's
   * implementation turn again (passFixTurn: no plan, nothing reopened), told what failed (passFixRequest). Its end goes
   * through the pass's own end again (its fixes proved, its Review and Deslop, the check), and a refused delivery is
   * settled as fixOnce's is (deliverFix).
   * @param {object} state the request the fix goes on
   * @param {ReturnType<typeof planWaiting>} failed the check's failure (planWaiting, kind check-failed)
   * @param {object} noticeOf the request whose chat line says the fix starts
   * @param {object} passRun the run the check was for
   */
  async function passFixOnce(context, state, failed, noticeOf, passRun) {
    await passOwner.recordPhase(context, "building", { passRun, automaticFix: "used" });
    await records.writeNotice(context, noticeOf, { messageId: `assistant-plan-check-fixing:${noticeKey(noticeOf)}`, text: PASS_AUTOMATIC_FIX_NOTICE });
    passFixTurn(state, passRun);
    await records.prepareFollowup(context, state, "implementation");
    state.followup = { ...state.followup, ...passFixRequest(failed) };
    await deliverFix(context, state, failed, noticeOf, passOwner);
  }

  /**
   * A pass's final check passed: Genesis records `verified` with its evidence (the HEAD it ran on, that commit's tree,
   * exit 0, the run as its ref, and `checkpoint` for a Master pass item but its last), the chat says so, and the pass
   * finishes (planFinish.finishPass: Genesis's finish, its record commit, the request's end), whose answer saveFinished
   * takes after the lock. A `verified` Genesis refuses leaves the pass waiting for the person with Genesis's message; a
   * finish that answers nothing and left the check record Checking leaves it waiting too, never Checking with nothing
   * running. A finished pass's check record goes. A check whose request a message replaced (`saves` false) while that
   * message's request is under way records `verified` and owes the finish and its save to the end of that request's
   * turn (the record's `owed: "finish"`, owedAtTurnEnd), as a failed check owes its fix or report turn: Genesis's record
   * commit and the save never run beside the person's live turn.
   * @param {object} state the check's request (the pass request, or as it was when a message replaced it, `saves` false)
   * @param {object | null} run the runner's answer
   * @param {{ saves: boolean, suitePassed: boolean,
   *   pass: { passRun: object, checkpoint: boolean, head: string, tree: string } }} options
   * @returns {Promise<object | null>} saveFinished's input, or null
   */
  async function passChecked(context, state, run, { saves, suitePassed, pass }) {
    const waits = async (waiting) => {
      if (saves) await waitWithRequest(context, state, waiting, passOwner);
      else await passOwner.waitForPerson(context, waiting);
      return null;
    };
    // Genesis's hash of the tree the check ran on; Git's tree id only where Genesis's status named none.
    const now = pass.tree ? null : await sourceHeadTree(context.session);
    try {
      await genesisPass.step(context, {
        step: "verified",
        head: pass.head || now?.head,
        tree: pass.tree || now?.tree || "",
        exit: 0,
        ref: pass.ref || run?.runId || "",
        ...(pass.by ? { by: pass.by } : {}),
        ...(pass.checkpoint ? { checkpoint: true } : {})
      });
    } catch (error) {
      return waits(planWaiting({
        kind: "ended",
        why: "Genesis didn't record the pass's final check",
        message: `The pass's final check passed, but Genesis didn't record it: ${error.message}`
      }));
    }
    if (run) state.planVerification = { status: "passed", run: runFacts(run) };
    else delete state.planVerification;
    delete state.wholeChecks;
    if (run) {
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check-passed:${noticeKey(state)}`,
        text: `The pass's ${pass.checkpoint ? "checkpoint" : "final check"} passed: ${run.command} (run ${run.runId}).`
      });
    }
    if (suitePassed && !pass.checkpoint) await recordSuitePass(logger, context);
    if (!saves && await personsRequestUnderWay(agent, context, null)) {
      const current = (await passOwner.read(context).catch(() => null)) || { on: true, phase: "checking", passRun: pass.passRun };
      const { at: _at, part: _part, ...record } = current;
      await passOwner.record(context, { ...record, owed: "finish" });
      await records.writeNotice(context, state, {
        messageId: `assistant-pass-finish-owed:${noticeKey(state)}`,
        text: "The pass's final check passed beside your message: Vibe64 finishes the pass and saves it once that message's turn ends."
      });
      return null;
    }
    return finishVerified(context, state, pass.passRun, saves, waits);
  }

  /**
   * A pass whose check passed (`verified` recorded) finishes (planFinish.finishPass) on `state`, or on a copy naming the
   * run where `state` is another request's; its check record goes. A finish that answers nothing and left the record
   * Checking leaves it waiting (`waits`), never Checking with nothing running.
   */
  async function finishVerified(context, state, passRun, saves, waits) {
    const own = passRunOf(state)?.runId === passRun.runId;
    const finished = await planFinish.finishPass(context, own ? state : { ...state, passRun }, { saves });
    if (finished) {
      await passOwner.record(context, null);
      return finished;
    }
    if (checkingNow(await passOwner.read(context).catch(() => null))) {
      await waits(planWaiting({ kind: "ended", why: "the pass couldn't finish", message: "The pass's final check passed, but the pass couldn't finish." }));
    }
    return null;
  }

  /**
   * The finish a passed check owed to the end of a person's request's turn (passChecked), now that it ended: Genesis's
   * finish (which refuses a run its later changes moved past `verified`, saying why) and the pass's save after the lock.
   * @param {object | null} current the chat's request now, the person's
   * @param {object} record the pass's check record, owing the finish
   * @returns {Promise<object | null>} saveFinished's input, or null
   */
  function finishOwed(context, current, record) {
    const state = current || { messageId: `pass-check:${record.passRun.runId}` };
    const waits = async (waiting) => {
      await passOwner.waitForPerson(context, waiting);
      return null;
    };
    return finishVerified(context, state, record.passRun, false, waits);
  }

  /**
   * A pass's check an earlier editor left Checking (checkAgain): the pass finishes on its focused tests (finishFocused),
   * its check stopped; the chat's request owns it only when it is the request of the same run.
   * @param {object} record the pass's check record
   */
  async function checkAgain(context, state, record) {
    const owned = passRunOf(state)?.runId === record.passRun.runId;
    const finished = await finishFocused(context, state, record.passRun, { owned });
    return finished && { skipped: true, finished };
  }

  /**
   * A pass's final check that went stale (the code changed while it ran), taken up by Vibe64 itself once the session's
   * tree is quiet (passCheckWake.js): while the pass's check record still waits with check-stale for the same run, what
   * the pass needs is read (passCheckNeeds), the chat says why (`notice`) and the pass finishes on its focused tests
   * (finishFocused), its save after the lock. A need missing answers its refusal and changes nothing; a record no longer
   * waiting so answers null.
   * @param {object | null} current the chat's request
   * @param {string} runId the run whose check went stale
   * @param {{ notice: string, key: string }} said the chat's line, and the staleness that names it
   * @returns {Promise<{ pending: object } | { refusal: string } | null>}
   */
  async function recheckStalePass(context, current, runId, { notice, key }) {
    const record = await passOwner.read(context).catch(() => null);
    if (record?.waiting?.kind !== "check-stale" || record.passRun?.runId !== runId) return null;
    const needs = await passCheckNeeds({ checkRunner, genesisPass }, context, record.passRun);
    if (needs.refusal) return { refusal: needs.refusal };
    const state = current || { messageId: `pass-check:${runId}` };
    await records.writeNotice(context, state, { messageId: `assistant-pass-check-stale:${key}`, text: notice });
    const owned = passRunOf(state)?.runId === runId;
    return { pending: { skipped: true, finished: await finishFocused(context, state, record.passRun, { owned }) } };
  }

  return Object.freeze({
    beginPassCheck,
    checkAgain,
    recheckStalePass,
    finishOwed,
    passFixOnce,
    passChecked
  });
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
 * @param {import("./types.js").SessionAgentManager} dependencies.agent the chat's AI, whose engine says whether a turn
 *   of the person's request still runs (ownTurnWhen)
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run, which a final check on the
 *   host's runner names, so the next run tells an orderly restart from a crash (outcomes' reconcile)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger where a full test suite pass that
 *   couldn't be recorded is told
 * @param {(context: object, state: object, plan: object) => Promise<void>} dependencies.reviewFirst the plan's Review
 *   and Deslop, for a plan an earlier editor sent to its check before that review completed it
 * @param {{ allowAuto: boolean }} dependencies.routingState whether this chat takes Vibe64's own turns (the failed
 *   check's automatic fix and its report turn), as the plan's Review and Deslop does
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js's adapter), whose `status` says where a
 *   pass got and whose `step` records its Verification, or NO_PASS_RUNS
 * @param {{ staleAtCheckEnd: Function, followStale: Function }} [dependencies.passCheckWake] what follows a pass's final
 *   check that went stale: Vibe64 runs it again once the tree is quiet, or carries the pass on (passCheckWake.js)
 */
function createAssistantRoutingPlanChecks({
  records, delivery, planFinish, exclusiveAtTurnEnd, checkRunner, settleRefusedStep, agent, serverRun, reviewFirst, logger, routingState,
  passRun: genesisPass, passCheckWake = NO_PASS_CHECK_WAKE
}) {
  // A refused step that waits for the engine to be idle again: the end of the turn beside it sends it.
  const waitsForIdle = (context, state, error) => stepWaitsForIdle({ agent, records }, context, state, error);

  // Whose record a final check keeps: the plan's state, or a pass's check record (passFinalCheck.js).
  const { planOwner, passOwner, ownerNow, waitCheckForPerson } = createCheckOwners(records);
  // A pass's own steps of its check, on this path's waits, notices and records (createPassChecks).
  const passChecks = createPassChecks({
    records, planFinish, checkRunner, genesisPass, passOwner, waitWithRequest, deliverFix, logger, agent
  });
  /** The owner of a request's check: a pass request's is the pass's. */
  const ownerOf = (state) => (isPassRequest(state) ? passOwner : planOwner);
  /**
   * Leaves the plan waiting for the person (records.waitForPerson), still on, and ends the request that worked it:
   * nothing is left to continue, and the person's next message carries the plan on (15 Dec 2026: no Stopped state).
   * @param {object} context under the session's lock
   * @param {object} state the request that worked the plan
   * @param {ReturnType<typeof planWaiting>} waiting why the plan waits (planWaiting)
   * @param {typeof planOwner} [owner] whose record waits: the request's (a pass request's is its pass's)
   */
  async function waitWithRequest(context, state, waiting, owner = ownerOf(state)) {
    await owner.waitForPerson(context, waiting);
    endWithPlan(state);
    delete state.planVerification;
    await records.save(context, state);
  }

  /**
   * A plan's next turn the delivery refused: one whose message may have left waits for Check delivery
   * (settleRefusedStep), as it may be running; one refused because another turn runs (the person's own, say) waits for
   * the engine to be idle again, when that turn's end sends it (stepWaitsForIdle); any other that never left leaves the
   * plan waiting for the person, saying why.
   */
  async function refusedStep(context, state, error) {
    if (state.attemptedMessageId) return settleRefusedStep(context, state, error);
    if (await waitsForIdle(context, state, error)) return;
    await waitWithRequest(context, state, planWaiting({
      kind: "ended",
      why: "the plan's next turn couldn't start",
      message: `The plan's next turn couldn't start: ${error.message}`
    }));
  }

  /**
   * Whether the final check is the host's quick check (such as jskit check, seconds): the chat's "Run full test suite
   * after plan" is off and the host's runner has one.
   */
  function quickInstead(context) {
    // readable-check: allow method-probe - optional operation: a host's runner may offer a quick check (hostChecks.js)
    return !runsFullTestSuite(context.session.metadata) && typeof checkRunner?.runQuickCheck === "function";
  }

  /**
   * The host's runner runs the final check after the lock (runPlanCheck), and the chat says so. Its end is `state`'s
   * while that request still owns the check (its planVerification runs), and otherwise the plan's (E81).
   * @param {object} state the request the check starts under, as it is now
   * @param {string} startedAt when the check starts, which names its notice
   * @param {boolean} quick the host's quick check, not the whole Verification
   * @param {{ passRun: object, checkpoint: boolean, head: string } | null} [pass] a pass's check: its run, whether it
   *   is a checkpoint and the HEAD it checks
   */
  async function hostCheck(context, state, startedAt, quick, pass = null) {
    const text = hostCheckNotice(quick, pass);
    await records.writeNotice(context, state, { messageId: `assistant-plan-check:${noticeKey(state)}:${startedAt}`, text });
    // Its signal aborts when the plan starts waiting for the person while it runs.
    // The request as it is now: the check's end uses it if a message replaced the request meanwhile (E81).
    return {
      messageId: state.messageId,
      request: { ...state },
      session: context.session,
      running: records.startCheck(context),
      ...(quick ? { quick: true } : {}),
      ...(pass ? { pass } : {})
    };
  }

  /**
   * The plan's reviewed end: Checking begins. With the host's runner the check runs after the lock (runPlanCheck,
   * given what this answers); without one, one AI turn runs it now (null), as a plan not reviewed yet goes to its
   * Review and Deslop instead (null). A chat whose "Run full test suite after plan" is off never enters Checking: the
   * plan is Done now, without its suite (`skipped`, with what saveFinished does after the lock, null when the plan is
   * gone or its archive failed). The switch decides for every plan, one inside a Master pass included.
   * @returns {Promise<{ messageId: string, session: object, running: { signal: AbortSignal, end: () => boolean } }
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
    const quick = quickInstead(context);
    if (!fullSuite && !quick) {
      // Nothing is left to deliver for this request: a request left sending would read as interrupted (reconcile).
      state.delivery = "accepted";
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check-skipped:${noticeKey(state)}`,
        text: "The full test suite is off for this chat: the plan is Done without it."
      });
      return { skipped: true, finished: await checkEnded(context, state, null) };
    }
    await records.recordPhase(context, "checking");
    state.planVerification = { status: "running", startedAt: new Date().toISOString() };
    moveRequest(state, "nextStep");
    if (checkRunner) {
      // The host runs it, not an AI turn: nothing is left to deliver for this request, and this run runs it.
      state.delivery = "accepted";
      state.serverRunId = serverRun.id;
      await records.save(context, state);
      return hostCheck(context, state, state.planVerification.startedAt, quick);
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
      if (state.attemptedMessageId) {
        await settleRefusedStep(context, state, error);
      } else if (!await waitsForIdle(context, state, error)) {
        await waitWithRequest(context, state, planWaiting({
          kind: "check-not-run", message: `The plan's final check couldn't start: ${error.message}`
        }));
      }
    }
    return null;
  }

  /**
   * A plan an earlier editor left Checking after a message replaced its check's request (E81), once that editor
   * stopped in order (outcomes' reconcile): the host's runner runs the final check again from the start, as it ran
   * before the restart, beside the request the message made, which it never changes. The plan is Checking again, now
   * this editor's, and the check's end is the plan's, as a replaced check's is (runPlanCheck).
   * @param {object} state the chat's request, the message's
   * @returns {Promise<object>} what runPlanCheck runs after the lock
   */
  async function checkAgain(context, state) {
    // Its owner is the record that is Checking (ownerNow: a pass's first, a paused plan may sit beside it), never
    // `state`, which may be a later message's request (E81).
    if (await ownerNow(context) === passOwner) {
      const passCheck = await readPassCheck(context).catch(() => null);
      if (passCheck) return passChecks.checkAgain(context, state, passCheck);
    }
    await records.recordPhase(context, "checking");
    return hostCheck(context, state, new Date().toISOString(), quickInstead(context));
  }

  /**
   * After the lock: the host's runner runs the whole Verification, every part, then, under the
   * lock, the plan is Done or waits for the person. A plan that started waiting meanwhile (the person's Stop, which also
   * aborts the runner's signal) is left as it is. A check the chat's switch skipped runs nothing: its
   * finished plan is saved as automatic save says.
   * @param {string} sessionId
   * @param {{ messageId: string, session: object, running: { signal: AbortSignal, end: () => boolean } }
   *   | { skipped: true, finished: object | null } | null} pending what beginPlanCheck answered
   */
  async function runPlanCheck(sessionId, pending) {
    if (!pending || typeof pending !== "object") return;
    if (pending.skipped) return planFinish.saveFinished(sessionId, pending.finished);
    const owner = pending.pass ? passOwner : planOwner;
    const work = owner.kind;
    let answer;
    let current = true;
    let quick = Boolean(pending.quick);
    // The session's tree: a part that passed on the same tree doesn't run again, so the check run again goes on at the
    // part where the check stopped (E79, 8 Dec 2026).
    const tree = await treeIdentity(pending.session).catch(() => "");
    try {
      const onPart = (part) => void reportPart(sessionId, part, owner).catch(() => {});
      const request = { session: pending.session, signal: pending.running.signal, tree, onPart };
      answer = quick ? await checkRunner.runQuickCheck(request) : await checkRunner.runWhole(request);
      // A pass's checkpoint on a project with no quick check is its whole Verification: Genesis needs a check's pass.
      if (pending.pass && answer?.none) {
        quick = false;
        answer = await checkRunner.runWhole(request);
      }
    } catch (error) {
      answer = { refusal: { reason: error.message } };
    } finally {
      // Whether this run was still the session's final check as it ended: Stop forgets it, and a check run again after that runs
      // a check of its own. A message replaces the request, never the check.
      current = pending.running.end() !== false;
    }
    let finished = null;
    let followsStale = false;
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      // The check's end is the plan's while the plan is still Checking (only Stop stops it), paused or not: Pause lets a
      // running check finish and record its result (15 Dec 2026). A message may have replaced the check's request
      // meanwhile (E81): then the plan ends with the check's own request as it was, and the message's request goes on
      // untouched.
      if (!checkingNow(await owner.read(context))) return;
      // A newer final check runs now (run again after a Stop whose run took a while to end): this run's late answer is not
      // its, and neither stops nor changes it, whatever request a message made meanwhile.
      if (!current) return;
      const state = await read(context.runtime.store, sessionId);
      const own = state?.messageId === pending.messageId && state.planVerification?.status === "running" && !state.stopped;
      const request = own ? state : pending.request;
      try {
        // A pass on a tree a message's answer has changed since counts for the tree it ran on only: the person's
        // next message runs it on the new tree.
        // A pass's check counts only for the commit it ran on, whoever's request: Genesis's verified names it.
        const moved = async () => (tree && await treeIdentity(pending.session).catch(() => "") !== tree) ||
          (Boolean(pending.pass) && (await sourceHeadTree(pending.session)).head !== pending.pass.head);
        const changed = (!own || Boolean(pending.pass)) && !checkStop(answer) && await moved();
        if (changed) {
          // A plan's is never run again by itself: the person's next message runs it on the new code. A pass's never
          // waits silently (F52): Vibe64 runs it again once the tree is quiet, or carries the pass on (passCheckWake.js).
          followsStale = Boolean(pending.pass) && await passCheckWake.staleAtCheckEnd(context, {
            messageId: state?.messageId || "", runId: pending.pass.passRun?.runId || "", rerun: Boolean(pending.staleRerun)
          });
          const message = !followsStale ? `The code changed while the ${work}'s final check ran: your next message runs it on the new code.`
            : pending.staleRerun ? `The code changed again while Vibe64 ran the ${work}'s final check again: Vibe64 carries the ${work} on.`
              : `The code changed while the ${work}'s final check ran: Vibe64 runs it again on the new code once nothing is changing it.`;
          const waiting = planWaiting({ kind: "check-stale", message });
          if (own) await waitWithRequest(context, state, waiting, owner);
          else await owner.waitForPerson(context, waiting);
        } else {
          // A project with no quick check (`none`) is Done as the switch says; a quick check's pass is no full-suite pass.
          const run = answer?.none ? null : answer;
          if (answer?.none) {
            await records.writeNotice(context, request, {
              messageId: `assistant-plan-check-skipped:${noticeKey(request)}`,
              text: "The full test suite is off for this chat: the plan is Done without it."
            });
          }
          const suitePassed = Boolean(run) && !quick;
          finished = await checkEnded(context, request, checkStop(run || { exit: 0 }, work), run, {
            saves: own, suitePassed, ...(pending.pass ? { pass: pending.pass } : {})
          });
        }
      } catch (error) {
        // Whatever fails as the check ends (its notice, the plan's archive) leaves the plan waiting for the person, saying
        // why: never Checking with nothing running.
        const waiting = planWaiting({
          kind: "check-not-run", message: `The ${work}'s final check ended, but Vibe64 couldn't finish it: ${error.message}`
        });
        if (own) await waitWithRequest(context, state, waiting, owner);
        else await owner.waitForPerson(context, waiting);
      }
    });
    if (followsStale) passCheckWake.followStale(sessionId);
    await afterCheck(sessionId, finished);
  }

  /**
   * Starts the final check beginPlanCheck or checkAgain began (runPlanCheck), after the lock, and never waits for it to
   * end: a whole Verification runs for as long as it takes (about 40 minutes for a large project), and nothing that
   * starts it waits that long. The person's message or Resume answers at once (7 Dec 2026: what carried the plan on
   * then held the chat for the whole check), and restart recovery goes on to the next session's resume (10 Dec 2026:
   * every session after it would have waited). Routing's close waits for it, so it writes nothing once routing has closed.
   * @param {string} sessionId
   * @param {Parameters<typeof runPlanCheck>[1]} pending what beginPlanCheck or checkAgain answered
   */
  function startPlanCheck(sessionId, pending) {
    if (!pending) return;
    const run = runPlanCheck(sessionId, pending).catch((error) => logOperationalEvent(logger, "warn", {
      component: "vibe64.assistant_routing",
      event: "vibe64.assistant_routing.plan_check_failed",
      sessionId,
      code: error?.code,
      error: error?.message
    }, "The plan's final check could not end."));
    routingState.settling.add(run);
    void run.then(() => routingState.settling.delete(run));
  }

  /**
   * What follows a final check's end after the lock: the finished plan's save (planFinish.saveFinished); nothing for a
   * check that left the plan waiting or started its automatic fix, which checkEnded delivered under the lock.
   * @param {string} sessionId
   * @param {object | null} ended what checkEnded answered
   */
  function afterCheck(sessionId, ended) {
    return planFinish.saveFinished(sessionId, ended);
  }

  /**
   * The part the host starts now, for the plan bar ("the full test suite, part N of M (name)"), while the plan is
   * Checking, whatever request a message made meanwhile (8 Dec 2026: a project's bar stayed at the part a message came
   * during, part 2 of 9, while the check ran on; E81 keeps a check running past a message). The host announces a part
   * as its check is made, naming it (`checkId`), and the record's time is the part's start: `plan read` gives the AI the
   * check to follow (vibe64-helper check follow <id>) and since when. No person-facing text shows the id.
   */
  async function reportPart(sessionId, { label, index, count, checkId }, owner = planOwner) {
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      if (!checkingNow(await owner.read(context))) return;
      if (Number.isSafeInteger(index) && Number.isSafeInteger(count) && typeof label === "string") {
        const named = typeof checkId === "string" && checkId ? { checkId } : {};
        await owner.recordPhase(context, "checking", { part: { index, count, label, ...named } });
      }
    });
  }

  /**
   * When Vibe64 may start a turn of its own once a final check left the plan waiting (its automatic fix or its report
   * turn): "now"; "after-answer" while a request of the person's is unresolved (a message the check ran beside, E81,
   * whose answer runs, as its engine says now, is being sent, or asked them something): Vibe64 starts nothing beside it,
   * and the end of its turn starts it (owedAtTurnEnd); or "never", in a chat that takes no automatic turns or with a goal
   * running.
   * @param {object} context under the session's lock
   * @param {object | null} state the check's request, or null at a turn's end
   * @returns {Promise<"now" | "after-answer" | "never">}
   */
  async function ownTurnWhen(context, state) {
    const sessionId = context.session.sessionId;
    if (!routingState?.allowAuto || assistantGoalIsActive((await records.currentGoal(sessionId, context)).goal)) return "never";
    return await personsRequestUnderWay(agent, context, state) ? "after-answer" : "now";
  }


  /**
   * A failed final check's one automatic fix, Vibe64's own turn (as its Review and Deslop is, startPlanReview), on the
   * chat's request as it is (`state`): the plan is recorded Building with its fix used (`automaticFix: "used"`, 15 Dec
   * 2026: the plan keeps it, not the request), a plan its Review and Deslop completed opens again, and the plan's
   * implementation is told what failed (admission's fixRequest), on Junior in Auto as Implement plan sends it, or the
   * chat's own role. Its report of the plan finished goes through its Review and Deslop to the check again. A fix refused
   * because another turn runs is owed to that turn's end (owedAtTurnEnd); one whose message may have left waits for
   * Check delivery; any other that can't start leaves the plan waiting with the failure, the chat saying why.
   * @param {object} context under the session's lock
   * @param {object} state the request the fix goes on
   * @param {ReturnType<typeof planWaiting>} failed the check's failure (planWaiting, kind check-failed)
   * @param {object} noticeOf the request whose chat line says the fix starts
   */
  async function fixOnce(context, state, failed, noticeOf) {
    let plan = await readWorkPlan(context);
    if (plan?.status === "completed") {
      await manageWorkPlan(context, { operation: "reopen", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "senior");
      plan = await readWorkPlan(context);
    }
    if (!plan) return waitWithRequest(context, state, failed);
    await records.recordPhase(context, "building", { automaticFix: "used" });
    await records.writeNotice(context, noticeOf, { messageId: `assistant-plan-check-fixing:${noticeKey(noticeOf)}`, text: AUTOMATIC_FIX_NOTICE });
    endWithPlan(state);
    for (const field of ["planVerification", "wholeChecks", "checkAfterAnswer"]) delete state[field];
    Object.assign(state, {
      planInvolved: true,
      planReview: false,
      workflow: true,
      review: state.mode === "auto",
      reviewsPlan: true,
      reason: "implementation",
      workPlan: plan,
      resolvedMode: state.mode === "auto" ? "junior" : state.mode
    });
    await records.prepareFollowup(context, state, "implementation");
    const { message, displayMessage } = fixRequest(failed, state.mode, plan, runsFullTestSuite(context.session.metadata));
    state.followup = { ...state.followup, message, displayMessage };
    await deliverFix(context, state, failed, noticeOf, planOwner);
  }

  /**
   * Sends a failed final check's automatic fix, prepared on `state`. A fix refused because another turn runs is owed to
   * that turn's end (owedAtTurnEnd); one whose message may have left waits for Check delivery; any other that can't
   * start leaves the plan (or the pass, `owner`) waiting with the failure, the chat saying why.
   */
  async function deliverFix(context, state, failed, noticeOf, owner) {
    await records.save(context, moveRequest(state, "nextStep"));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.plan_check",
        event: "vibe64.plan_check.automatic_fix_refused",
        sessionId: context.session.sessionId,
        code: error?.code,
        error: error?.message
      }, "The failed final check's automatic fix could not start.");
      if (state.attemptedMessageId) return settleRefusedStep(context, state, error);
      // Refused because another turn runs (the engine started the plan's turn again by itself, or a steer of the
      // person's started its own): the fix is owed, and that turn's end sends it (owedAtTurnEnd), as one a check that
      // failed beside the person's turn owes. Never a pending step: that is prepared afresh and would lose what failed.
      if (await turnRunsBeside(agent, context, error)) return waitWithRequest(context, state, planWaiting({ ...failed, owed: "fix" }), owner);
      await records.writeNotice(context, noticeOf, {
        messageId: `assistant-plan-check-fix-refused:${noticeKey(noticeOf)}`,
        text: `The automatic fix couldn't start: ${String(error?.message || "its delivery was refused").replace(/\.$/u, "")}. ` +
          `The ${owner.kind} waits for you: your next message has the AI fix it and runs the check again.`
      });
      await waitWithRequest(context, state, failed, owner);
    }
  }

  /**
   * What follows a check that left the plan waiting, now, on the chat's request as it is (`current`): the automatic fix
   * (fixOnce) or the report turn (reportFailure).
   * @param {"fix" | "report"} explains
   * @param {{ fixed: boolean, failed: ReturnType<typeof planWaiting>, noticeOf: object, owner?: typeof planOwner,
   *   passRun?: object | null }} how `owner`: whose check it was; `passRun`: a pass's run
   */
  async function explainFailure(context, current, explains, { fixed, failed, noticeOf, owner = planOwner, passRun = null }) {
    if (!current) return;
    if (explains === "fix" && owner === passOwner) return passChecks.passFixOnce(context, current, failed, noticeOf, passRun);
    if (explains === "fix") return fixOnce(context, current, failed, noticeOf);
    return reportFailure(context, current, fixed, owner);
  }

  /**
   * A turn ended: a final check that left the plan waiting while a turn of the person's ran (ownTurnWhen
   * "after-answer") owes its automatic fix or its report turn (the waiting's `owed`), and Vibe64 starts it now, through
   * the same path, once no turn runs. The person's Stop of that turn, or a chat that takes no automatic turns now, drops
   * it. A pass's check that passed beside the person's request owes its finish (`owed: "finish"`, passChecked), run
   * once no request of theirs is under way and answered for its save after the lock (afterCheck). A pass's record that
   * owes anything comes first (a paused plan may sit beside it). Cheap: one read of each record.
   * @param {object} context under the session's lock
   */
  async function owedAtTurnEnd(context) {
    const pass = await passOwner.read(context).catch(() => null);
    if (pass?.owed === "finish" && checkingNow(pass)) {
      if (await personsRequestUnderWay(agent, context, null)) return null;
      return passChecks.finishOwed(context, await read(context.runtime.store, context.session.sessionId), pass);
    }
    const owner = pass?.waiting?.owed ? passOwner : await ownerNow(context);
    const planState = owner === passOwner ? pass : await owner.read(context).catch(() => null);
    const owed = planState?.waiting?.owed || "";
    // A paused plan starts nothing (15 Dec 2026): what it owes stays recorded.
    if (!owed || planState.on === false) return null;
    const when = await ownTurnWhen(context, null);
    if (when === "after-answer") return null;
    const current = await read(context.runtime.store, context.session.sessionId);
    const { owed: _owed, ...waiting } = planState.waiting;
    const { at: _at, ...record } = planState;
    await owner.record(context, { ...record, waiting });
    if (when === "never" || !current || current.stopped) return null;
    await explainFailure(context, current, owed, {
      fixed: planState.automaticFix === "used", failed: waiting, noticeOf: current, owner, passRun: planState.passRun || null
    });
    return null;
  }

  /**
   * The final check ended: passed, the plan is Done (finishPlan; its passes are recorded only for a host's own run,
   * `run`) and the full test suite's pass is recorded (a host's run, or the AI's turn's report, `suitePassed`; a plan
   * finished without its suite records none); otherwise the plan waits for the person, still on, saying why. A failure
   * while the plan's one automatic fix is unused (its record's `automaticFix`) gets that fix now (fixOnce), unless the
   * person paused the plan, Vibe64 may take no turn now or the chat is Custom, where Vibe64 starts no building turn; one after
   * it waits with its short headline (CHECK_FAILED_AFTER_FIX). A host's run that leaves the plan waiting gets the report
   * turn, whose reply explains it, a message's request the check ran beside (E81) included; the AI's own check turn is
   * its own report. While the person's own turn runs, the fix or report is owed, and that turn's end starts it
   * (owedAtTurnEnd). A pass's check (`pass`, or a pass request's) keeps its record as the pass's (passOwner), its fix is
   * the pass's (passFixOnce), and its pass is Genesis's verified and the pass's finish (passChecked).
   * @param {ReturnType<typeof checkStop>} failure why the check leaves the plan waiting (planWaiting's fields), or null:
   *   it passed
   * @param {{ saves?: boolean, suitePassed?: boolean, pass?: { passRun: object, checkpoint: boolean, head: string } | null }}
   *   [options] `pass`: a pass's check, as hostCheck began it
   * @returns {Promise<object | null>} what afterCheck does after the lock: saveFinished's input, or null
   */
  async function checkEnded(context, state, failure, run = null, { saves = true, suitePassed = Boolean(run), pass = null } = {}) {
    const passCheck = pass || (isPassRequest(state) ? { passRun: passRunOf(state), checkpoint: false, head: "" } : null);
    const owner = passCheck ? passOwner : planOwner;
    if (failure) {
      const planState = await owner.read(context).catch(() => null);
      const fixed = planState?.automaticFix === "used";
      // A check whose request a message replaced (`saves` false) is the plan's alone: every request of the chat's is
      // the person's, even one its own end is told as (a check run again after a restart, checkAgain).
      const when = await ownTurnWhen(context, saves ? state : null);
      // A failure the automatic fix hasn't met gets it (not in a Custom chat, where Vibe64 starts no building turn); a
      // host's run that leaves the plan waiting gets the report turn; the AI's own check turn is its own report. A
      // stopped check has nothing to explain: its message says so, and the person's next message runs it again. A check
      // that ends while the person paused the plan records its result and starts nothing after it (15 Dec 2026).
      const explains = planState?.on === false ? "" : failure.kind === "check-failed" && !fixed && !["custom", "fix"].includes(state.mode) ? "fix"
        : run && failure.kind !== "check-stopped" ? "report" : "";
      // The host's own short line (stopped after its failure limit) stays; otherwise one after the fix says so.
      const afterFix = failure.kind === "check-failed" && fixed ? { why: CHECK_FAILED_AFTER_FIX } : {};
      const failed = planWaiting({ ...afterFix, ...failure });
      // The fix now goes on the chat's request as it is: the check's own, or the answered message's that replaced it.
      const current = saves ? state : await read(context.runtime.store, context.session.sessionId);
      if (explains === "fix" && when === "now" && current) {
        if (passCheck) await passChecks.passFixOnce(context, current, failed, state, passCheck.passRun);
        else await fixOnce(context, current, failed, state);
        return null;
      }
      const owed = when === "after-answer" && explains ? { owed: explains } : {};
      const waiting = planWaiting({ ...afterFix, ...failure, ...owed });
      if (saves) await waitWithRequest(context, state, waiting, owner);
      else await owner.waitForPerson(context, waiting);
      if (when === "now" && explains) {
        await explainFailure(context, current, explains, { fixed, failed, noticeOf: state, owner, passRun: passCheck?.passRun || null });
      }
      return null;
    }
    if (passCheck) return passChecks.passChecked(context, state, run, { saves, suitePassed, pass: passCheck });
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
    if (suitePassed) await recordSuitePass(logger, context);
    const finished = await planFinish.finishPlan(context, state, plan, { saves });
    // A plan its archive left completed (the request says why) is done all the same: nothing checks it again. A Master
    // pass's next pass is Genesis's queue's, started after a pass's finish and save (26 Dec 2026), never a plan's.
    if (!finished) await records.recordPlanState(context, null);
    return finished;
  }

  /**
   * The plan waits for the person after a host's final check (it failed after its automatic fix, or it couldn't run):
   * one Senior turn, Vibe64's own as the plan's Review and Deslop is (and gated as its automatic fix is, ownTurnWhen),
   * explains it in its reply (reportWords), the environment first. It fixes nothing and changes nothing the plan's
   * record says: the person's next message carries the plan on. It is no step of the plan, so its end completes the
   * request. A refused delivery is logged and leaves the plan waiting as it is; one
   * refused because another turn runs owes the report turn to that turn's end (owedAtTurnEnd).
   * @param {object} state the chat's request, which the report turn follows
   * @param {boolean} fixed the plan's automatic fix ran before this failure
   * @param {typeof planOwner} [owner] whose check it was: a pass's report names the pass
   */
  async function reportFailure(context, state, fixed, owner = planOwner) {
    const waiting = (await owner.read(context))?.waiting;
    if (!waiting) return;
    // What the request still kept of its own step (an answered message's outcome, say) ends with it.
    endWithPlan(state);
    Object.assign(state, { planInvolved: false, planReview: false, workflow: false, review: false, reason: "conversation", resolvedMode: "senior" });
    delete state.wholeChecks;
    await records.prepareFollowup(context, state, null);
    // A pass's report turn keeps the request's run, so the person's next message carries the pass on, and is marked
    // (`reportsCheck`), so its end is a report's, never one of the pass's steps.
    const words = reportWords(waiting, fixed, { work: owner.kind });
    state.followup = { ...state.followup, ...words, ...(owner === passOwner ? { reportsCheck: true } : {}) };
    await records.save(context, moveRequest(state, "nextStep"));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      logOperationalEvent(logger, "warn", {
        component: "vibe64.plan_check",
        event: "vibe64.plan_check.report_refused",
        sessionId: context.session.sessionId,
        code: error?.code,
        error: error?.message
      }, "The failed final check's report turn could not start.");
      // One whose message may have left waits for Check delivery; one that never left ends: the plan waits as it is,
      // owing the report turn to the end of a turn that ran beside it (owedAtTurnEnd), as the automatic fix does.
      if (state.attemptedMessageId) return settleRefusedStep(context, state, error);
      if (await turnRunsBeside(agent, context, error)) {
        const { at: _at, ...record } = (await owner.read(context).catch(() => null)) || {};
        if (record.waiting && !record.waiting.owed) {
          await owner.record(context, { ...record, waiting: { ...record.waiting, owed: "report" } });
        }
      }
      endWithPlan(state);
      await records.save(context, state);
    }
  }

  /**
   * The AI turn that ran the final check, without a host runner, ended: complete is its pass; any other report, or
   * none, leaves the plan waiting for the person with what it said.
   * @param {{ decision: string, explanation: string } | null} outcome its report, when it made one for this turn
   */
  function checkTurnEnded(context, state, outcome) {
    if (outcome?.decision === "complete") return checkEnded(context, state, null, null, { suitePassed: true });
    const failure = outcome ? { kind: "check-failed", message: outcome.explanation }
      : { kind: "check-not-run", message: "The AI's turn that ran the plan's final check ended without reporting how it went." };
    return checkEnded(context, state, failure);
  }

  return Object.freeze({
    beginPlanCheck,
    beginPassCheck: passChecks.beginPassCheck,
    checkAgain,
    recheckStalePass: passChecks.recheckStalePass,
    runPlanCheck,
    startPlanCheck,
    afterCheck,
    owedAtTurnEnd,
    checkTurnEnded,
    refusedStep,
    waitWithRequest,
    waitCheckForPerson
  });
}

export { AUTOMATIC_FIX_NOTICE, checkStop, checkingNow, createAssistantRoutingPlanChecks, reportWords };
