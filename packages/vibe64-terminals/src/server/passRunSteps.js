// A pass request's way through its run's steps, as Vibe64 hosts it: Genesis owns the steps (Genesis 1.12.1: started,
// read, reviewed, finished; genesisPassRun.js) and Vibe64 drives what only it has. At every pass turn's end,
// whatever the turn reported or asked, Vibe64 reads Genesis's status and the tree, and moves the step when its facts
// hold (nextPassStep): the AI's own report never moves a pass step, and a pass's numbered question never holds the run
// (the owner, 28 Dec 2026: in one project the facts held at 23:49, but the step moved only at 00:01, once the turn's
// questions were answered). Read holding on a clean tree, the implementation's end sends the run's Review and Deslop
// of its own changes (startCommit..HEAD) as Vibe64's own Senior turn; that turn's end writes `reviewed` through HEAD,
// finishes the run (Genesis's record commit) and saves the work. No final check starts: the owner, 28 Dec 2026, a pass
// is finished once its focused tests pass, and the whole Verification runs only when the person asks for it. A run
// small or large goes the same way.
import { assistantGoalIsActive, assistantRoutingOutcomeNotice } from "@local/vibe64-runtime/shared/assistantRouting";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { commitNamed, sourceGit } from "./afterPlanBase.js";
import { assistantWordsSincePerson } from "@local/vibe64-runtime/shared/conversationQuestions";
import { decisionsTaken } from "./passLater.js";
import { PASS_COMMAND, isPassRequest, passRunOf } from "./passRequests.js";

/**
 * The tracked files the session source holds uncommitted changes to, as Genesis reads its clean tree (`git status
 * --porcelain --untracked-files=no`), each named by its path; null when Git can't say.
 * @param {object} session
 * @returns {Promise<string[] | null>}
 */
async function uncommittedTracked(session) {
  const status = await sourceGit(sessionSourcePath(session), ["status", "--porcelain", "--untracked-files=no"]);
  return status?.ok ? status.stdout.split("\n").filter((line) => line.trim()).map((line) => line.slice(3)) : null;
}

const NAMED = 10;
const listed = (paths, count = paths.length) => `${paths.slice(0, NAMED).join(", ")}${count > NAMED ? `, and ${count - NAMED} more` : ""}`;
const files = (count) => `${count} file${count === 1 ? "" : "s"}`;

/**
 * Why a pass's run can't move on, from Genesis's status and the tree: the files unread on its ledger, those the AI left
 * out that wait for the person, a read step Genesis never wrote, and the tracked files with uncommitted changes, each
 * named with what moves it.
 * @param {{ run: object, step?: { n: number }, ledger?: object }} status
 * @param {string[]} tracked uncommittedTracked's answer
 */
function heldWhy(status, tracked) {
  const ledger = status.ledger || {};
  const unread = Number(ledger.unreadCount) || 0;
  const waiting = (Array.isArray(ledger.waiting) ? ledger.waiting : []).map((entry) => entry.path);
  const parts = [];
  if (unread) {
    parts.push(`${files(unread)} unread on its ledger: ${listed(ledger.unread || [], unread)}; read each in full, then tick it ` +
      `with ${PASS_COMMAND} tick <file>...`);
  }
  if (waiting.length) {
    parts.push(`${files(waiting.length)} you left out ${waiting.length === 1 ? "waits" : "wait"} for the person: ` +
      `${listed(waiting)}; only they Leave out or Add one, in the chat's Passes, so tell them`);
  }
  if (!unread && !waiting.length && Number(status.step?.n) < 3) parts.push(`Genesis hasn't written its read step: read ${PASS_COMMAND} status`);
  if (tracked.length) {
    parts.push(`uncommitted changes to ${tracked.length === 1 ? "a tracked file" : `${tracked.length} tracked files`}: ` +
      `${listed(tracked)}; commit each change that belongs to the pass, or drop it (git restore <file>)`);
  }
  return `${status.run.title || status.run.pass} can't move on yet: ${parts.join("; ")}.`;
}

// Genesis's step numbers (status `step.n`, the first step that doesn't hold): 3 is Review, read holding before it, and
// 4 Finish, the review holding at HEAD.
const REVIEW_STEP = 3;

/**
 * What Vibe64 does next from Genesis's facts, as a pass turn ends: nothing (null) while read doesn't hold or a tracked
 * file holds uncommitted changes (Genesis records each step against a commit); at Review, the run's Review and Deslop
 * after its implementation (`review`) or, after that review's own turn, its record through HEAD (`reviewed`), which
 * the finish follows; past it, the finish (`finish`).
 * @param {{ run?: object | null, step?: { n: number } | null } | null} status Genesis's status of the request's run
 * @param {{ stage: string, clean: boolean }} turn the stage whose turn ended, and whether the tree is clean
 * @returns {"review" | "reviewed" | "finish" | null}
 */
function nextPassStep(status, { stage, clean }) {
  const n = Number(status?.step?.n);
  if (!status?.run || !clean || !(n >= REVIEW_STEP)) return null;
  if (n > REVIEW_STEP) return "finish";
  return stage === "review" ? "reviewed" : "review";
}

/**
 * @param {object} dependencies
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js), or NO_PASS_RUNS
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {{ refusedStep: Function }} dependencies.planChecks a refused automatic step
 * @param {{ finishPass: Function }} dependencies.planFinish Genesis's finish of a pass and its request's end
 * @param {{ allowAuto: boolean }} dependencies.routingState whether this chat takes Vibe64's own turns
 * @param {(context: object) => Promise<boolean>} [dependencies.zapDue] whether the conversation has reached the zap's
 *   size (passConversationZap.js): the run's Review and Deslop is then held back for the fresh conversation
 */
function createPassRunSteps({ passRun, records, delivery, planChecks, planFinish, routingState, zapDue = async () => false }) {
  /**
   * Holds the run's Review and Deslop back from a conversation at the
   * zap's size: the request ends naming the step (`zapNext`), and the turn's end zaps the conversation and sends the
   * brief, which says that step comes next (passConversationZap.js). Answers whether it held the step.
   * @param {"review"} next
   */
  async function heldForZap(context, state, next) {
    if (!await zapDue(context)) return false;
    Object.assign(moveRequest(state, "finish"), { zapNext: next });
    await records.save(context, state);
    return true;
  }

  /**
   * The run's Review and Deslop of its own changes, Vibe64's own Senior turn (as a plan's is): its message holds
   * Genesis's requests over startCommit..HEAD (assistantRoutingRecords.js planReviewMessage). A chat that takes no
   * automatic turns can't run it: the request ends saying so.
   */
  async function startReview(context, state) {
    if (!routingState.allowAuto || assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) {
      moveRequest(state, "finish");
      state.error = `${passRunOf(state).title}'s Review and Deslop runs as Vibe64's own turn, which this chat doesn't take: ` +
        "carry the pass on in Main chat.";
      await records.save(context, state);
      return null;
    }
    Object.assign(state, { planReview: true, planInvolved: false, workPlan: null, reason: "review" });
    if (!["custom", "fix"].includes(state.mode)) state.resolvedMode = "senior";
    await records.prepareFollowup(context, state, "review");
    await records.save(context, moveRequest(state, "nextStep"));
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await planChecks.refusedStep(context, state, error);
    }
    return null;
  }

  /**
   * Takes the step nextPassStep named: the Review and Deslop, or the review's record and the finish, which answers what
   * the turn's end saves (planFinish.finishPass).
   */
  async function takeStep(context, state, next) {
    if (next === "review") return { completed: await heldForZap(context, state, "review") ? null : await startReview(context, state) };
    if (next === "reviewed") {
      const head = await commitNamed(sessionSourcePath(context.session), "HEAD");
      await passRun.step(context, { step: "reviewed", through: head });
      state.planReview = false;
    }
    // The "Decisions taken" of the pass's report, the AI's last reply, which the finish lists (passLater.js).
    const tail = await context.runtime.store.readConversationTail(context.session.sessionId, { userLimit: 1 }).catch(() => []);
    const decisions = decisionsTaken(assistantWordsSincePerson(tail).at(-1));
    return { completed: await planFinish.finishPass(context, state, { decisions }) };
  }

  /**
   * The run's facts hold it (heldWhy): the AI hears exactly why in one more turn of the request's stage. The same facts
   * at that turn's end leave the pass waiting for the person, in those words: never a loop of turns.
   */
  async function goOn(context, state, why) {
    if (state.passHeld === why) {
      Object.assign(moveRequest(state, "planEnd"), { awaitingAnswer: true });
      await records.save(context, state);
      await records.writeNotice(context, state, {
        messageId: `assistant-pass-held:${state.turnId || ""}`,
        text: `${why} Your next message carries it on.`
      });
      return { completed: null };
    }
    state.passHeld = why;
    await records.prepareFollowup(context, state, state.stage);
    state.followup = { ...state.followup, message: `[Vibe64: ${why}]\n\n${state.followup.message}` };
    await records.save(context, moveRequest(state, "nextStep"));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await planChecks.refusedStep(context, state, error);
    }
    return { completed: null };
  }

  /**
   * At every pass turn's end that completed (the person's Stop moves nothing), its run moves on when Genesis's facts
   * hold (nextPassStep), whatever the turn asked: a numbered question never holds a pass. Only a turn that reported
   * `continue` (work remains) holds the step: null, and the request goes on as reported. Otherwise the AI hears what
   * holds the run (goOn). Null too when Genesis or Git can't say, or the run is no longer the request's; else
   * `{ completed }`, a finished pass for the turn's end to save. A step Genesis refuses ends the request, in its words.
   * @param {{ state?: string }} run the turn's run @param {{ decision: string } | null} reported its report
   */
  async function movedAtTurnEnd(context, state, run, reported = null) {
    if (!isPassRequest(state) || state.stopped || run?.state !== "completed" || !["implementation", "review"].includes(state.stage) ||
        reported?.decision === "continue") {
      return null;
    }
    const own = passRunOf(state);
    const [status, tracked] = await Promise.all([
      passRun.status(context, { pass: own.pass }).catch(() => null),
      uncommittedTracked(context.session).catch(() => null)
    ]);
    if (status?.run?.runId !== own.runId || !tracked) return null;
    const next = nextPassStep(status, { stage: state.stage, clean: tracked.length === 0 });
    delete state.awaitingAnswer;
    if (!next) return goOn(context, state, heldWhy(status, tracked));
    delete state.passHeld;
    try {
      return await takeStep(context, state, next);
    } catch (error) {
      moveRequest(state, "finish");
      state.error = `${own.title} couldn't go on: ${error?.message || "Genesis failed"}`;
      await records.save(context, state);
      return { completed: null };
    }
  }

  /**
   * A pass request an earlier release left in its final check (`planVerification`): passes have no check now, so it
   * goes on from its run's facts as a turn's end does, and no plan record is written. Answers what the end saves.
   */
  async function resumeLeftCheck(context, state) {
    delete state.planVerification;
    const moved = await movedAtTurnEnd(context, state, { state: "completed" });
    if (!moved) await records.save(context, state);
    return moved?.completed ?? null;
  }

  return Object.freeze({
    movedAtTurnEnd,
    resumeLeftCheck
  });
}

export { createPassRunSteps, nextPassStep };
