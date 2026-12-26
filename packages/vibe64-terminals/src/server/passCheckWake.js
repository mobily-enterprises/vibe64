// A pass's turn never waits on a check Vibe64 runs without a wake-up (F47, 26 Dec 2026): a Security pass's turn ended
// with the outcome wait, "Waiting for: a free test-machine slot for the fix checks of findings 30 and 31". Vibe64 ran
// those checks (`vibe64-helper pass fix check`, passLedgerCommands.js checkFix, on the host's check runner), they
// finished and Genesis recorded both findings proven, and nothing carried the pass on: it sat idle 1 h 50 min until the
// person sent a message.
//
// Each fix check is recorded in the session's store as it starts and as it ends (`pass_fix_checks`, a trusted record:
// it decides that Vibe64 starts a turn as the person, so no AI may write it), with the editor process's run that runs
// it, so any editor serving the session reads it and a restart never loses it. A pass request's turn that ends with
// the outcome wait while a check of its run is still running, or one ended after its command stopped waiting for it
// (its answer never reached the AI), records the wait (`wake`): which request waited, for which run and checks. Once
// every one of them has ended, passed or failed, Vibe64 carries the pass on once, as the person's message carries an
// open pass on (passRequestAdmission.js carriedPassRun, the same run from Genesis's status), as a request of Vibe64's
// own acting as the person whose request waited (assistantRoutingPlanQueue.js ownRequest, as masterPassNextPass.js
// starts a queue's next pass), its Vibe64 note naming each finding's result and its checks. Nothing is carried on
// when anything else came first: a request after the one that waited (the person's message carried it on), or a run
// no longer open (finished, abandoned). While a turn runs or a request is under way the carry-on waits for its end
// (every Main chat turn's end looks again, owedAtTurnEnd). A check whose editor ended before it did (a restart, a
// crash) ends as interrupted, so the wait never outlives it: the carry-on says to run that check again.
import { randomUUID } from "node:crypto";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { read } from "./assistantRoutingRequests.js";
import { carriedPassRun, checksEndedPassInput } from "./passRequestAdmission.js";
import { isPassRequest, passRunOf } from "./passRequests.js";

const PASS_FIX_CHECKS_KEY = "pass_fix_checks";
const SCHEMA_VERSION = 1;
// How many checks the record keeps: the running ones and the latest ended, so it stays small.
const KEPT_CHECKS = 50;

/** The record as the store keeps it, or an empty one. */
async function readFixChecks(store, sessionId) {
  try {
    const record = JSON.parse(await store.readMetadataValue(sessionId, PASS_FIX_CHECKS_KEY) || "null");
    if (record?.schemaVersion === SCHEMA_VERSION && Array.isArray(record.checks)) {
      return { checks: record.checks, wake: record.wake || null };
    }
  } catch {
    // An unreadable record is an empty one: nothing waits on it.
  }
  return { checks: [], wake: null };
}

/** Changes the record under the session's lock; `change` answers what to keep, or null to leave it as it is. */
async function changeFixChecks(store, sessionId, change) {
  let kept = null;
  await store.mutateSession(sessionId, async () => {
    const next = await change(await readFixChecks(store, sessionId));
    if (!next) return;
    kept = next;
    await store.writeMetadataValue(sessionId, PASS_FIX_CHECKS_KEY, JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...next }));
  }, { changed: () => false });
  return kept;
}

/** Whether a check's answer never reached the AI: still running, or ended after its command stopped waiting for it. */
const unanswered = (check) => !check.endedAt || (Boolean(check.answerBy) && check.endedAt > check.answerBy);

/**
 * One finding's result, as the carry-on's note says it.
 * @param {{ n: number, commit?: string, result?: object }} check
 */
function resultLine({ n, commit, result = {} }) {
  const at = commit ? ` at ${String(commit).slice(0, 12)}` : "";
  if (result.interrupted) return `Finding ${n}${at}: its check didn't finish (the editor running it stopped): run vibe64-helper pass fix check ${n} again.`;
  if (result.error) return `Finding ${n}${at}: not proven: ${String(result.error).trim()}${result.ref ? ` (check ${result.ref})` : ""}`;
  return `Finding ${n}${at}: ${result.state || "checked"}; before the fix its tests exited ${result.red?.exit} (check ${result.red?.ref}), ` +
    `at it ${result.green?.exit} (check ${result.green?.ref}).`;
}

/**
 * What a fix check's end records: Genesis's answer with Vibe64's runs (checkFix's result), or its refusal or failure.
 * @param {{ result?: object, error?: { message?: string, code?: string, details?: object, ref?: string } }} ended
 */
function endedResult({ result, error }) {
  if (!error) {
    const { state, red, green } = result || {};
    return { state: state || "checked", red: { exit: red?.exit ?? null, ref: String(red?.ref ?? "") }, green: { exit: green?.exit ?? null, ref: String(green?.ref ?? "") } };
  }
  const ref = error.details?.ref || error.ref || "";
  return { error: String(error.message || "it failed").trim(), code: String(error.code || ""), ...(ref ? { ref: String(ref) } : {}) };
}

/**
 * @param {object} dependencies
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {{ allowAuto: boolean }} dependencies.routingState only Main chat runs passes' fix checks
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js's adapter), whose status says which run is open
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<any>}
 *   dependencies.exclusiveAtTurnEnd Main chat's lock for what follows a turn
 * @param {(context: object, current: object | null) => Promise<{ busy: boolean }>} dependencies.requestUnderWay the plan
 *   queue's: whether a request of the chat is being prepared, under way or unsettled
 * @param {(context: object, mode: string, fields: object) => Promise<object>} dependencies.ownRequest the plan queue's
 *   request of Vibe64's own
 * @param {(context: object, state: object, error: Error) => Promise<void>} dependencies.refusedStep an automatic step its
 *   delivery refused (assistantRoutingPlanChecks.js)
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run, which each check it runs names
 * @param {{ warn: Function }} dependencies.logger
 */
function createPassCheckWake({
  records, delivery, routingState, passRun, exclusiveAtTurnEnd, requestUnderWay, ownRequest, refusedStep, serverRun, logger
}) {
  /**
   * A fix check starts (passLedgerCommands.js): recorded with the run the session's request drives, this editor's run,
   * and when its command stops waiting for it (`answerByMs` from now). Ended checks of other runs go. Never fails the
   * check: a record that can't be written is logged, and the check runs unrecorded ("").
   * @param {string} sessionId
   * @param {object} store the session's store
   * @param {{ n: number, commit: string, answerByMs?: number }} check
   * @returns {Promise<string>} the check's id, which its end names
   */
  async function started(sessionId, store, { n, commit, answerByMs = 0 }) {
    const id = randomUUID();
    try {
      const runId = passRunOf(await read(store, sessionId))?.runId || "";
      const startedAt = Date.now();
      await changeFixChecks(store, sessionId, ({ checks, wake }) => {
        const kept = checks.filter((check) => !check.endedAt || check.runId === runId);
        const entry = {
          id,
          runId,
          n,
          commit: String(commit || ""),
          serverRunId: serverRun.id,
          startedAt,
          ...(answerByMs ? { answerBy: startedAt + answerByMs } : {})
        };
        return { checks: [...kept, entry].slice(-KEPT_CHECKS), wake };
      });
      return id;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "A pass's fix check could not be recorded as it started.");
      return "";
    }
  }

  /**
   * A fix check ended (passLedgerCommands.js), with its result or its refusal: recorded, then, never waited on, a pass
   * that waited for it is carried on once every check it waited for has ended (wakeIfDone). Never fails the check: a
   * record that can't be written is logged.
   * @param {string} sessionId
   * @param {object} store the session's store
   * @param {string} id the check's id (started)
   * @param {{ result?: object, error?: Error }} outcome
   * @returns {Promise<{ wake: Promise<unknown> | null }>} once recorded; `wake`, the carry-on it may start, for a
   *   caller that follows it (the command never does)
   */
  async function ended(sessionId, store, id, outcome) {
    if (!id) return { wake: null };
    let record;
    try {
      record = await changeFixChecks(store, sessionId, ({ checks, wake }) => {
        if (!checks.some((check) => check.id === id)) return null;
        const endedAt = Date.now();
        return { checks: checks.map((check) => (check.id === id ? { ...check, endedAt, result: endedResult(outcome) } : check)), wake };
      });
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "A pass's fix check could not be recorded as it ended.");
      return { wake: null };
    }
    if (!record?.wake || !routingState.allowAuto) return { wake: null };
    const wake = exclusiveAtTurnEnd(sessionId, {}, (context) => wakeIfDone(context)).catch((error) => {
      logger.warn({ sessionId, error: error?.message }, "The pass that waited for its fix checks could not be carried on.");
    });
    return { wake };
  }

  /**
   * A pass request's turn ended with the outcome wait (assistantRoutingOutcomes.js), under the turn-end lock: when a
   * check of its run is unanswered (still running, or ended after its command stopped waiting for it, since this request
   * began), the wait is recorded, naming them; a wait recorded before goes. The same lock then looks whether they have
   * all ended (owedAtTurnEnd).
   * @param {object} context
   * @param {object} state the request that waited
   */
  async function waitAtTurnEnd(context, state) {
    if (!routingState.allowAuto || !isPassRequest(state)) return;
    const { runId } = passRunOf(state);
    const since = Date.parse(state.createdAt || "") || 0;
    await changeFixChecks(context.runtime.store, context.session.sessionId, ({ checks, wake }) => {
      const owed = checks.filter((check) => check.runId === runId && unanswered(check) && (!check.endedAt || check.startedAt >= since));
      if (!owed.length) return wake ? { checks, wake: null } : null;
      return { checks, wake: { messageId: state.messageId, runId, checks: owed.map((check) => check.id), at: Date.now() } };
    });
  }

  /** A running check whose editor ended before it did ends as interrupted, so no wait outlives it. */
  async function endOrphans(store, sessionId, checks) {
    const orphans = [];
    for (const check of checks) {
      if (!check.endedAt && check.serverRunId !== serverRun.id && !await serverRun.isRunning(check.serverRunId || "")) orphans.push(check.id);
    }
    if (!orphans.length) return checks;
    const record = await changeFixChecks(store, sessionId, (current) => ({
      ...current,
      checks: current.checks.map((check) => (orphans.includes(check.id) && !check.endedAt
        ? { ...check, endedAt: Date.now(), result: { interrupted: true } } : check))
    }));
    return record.checks;
  }

  /**
   * Under the turn-end lock: the recorded wait is carried on once each check it names has ended, as one request of
   * Vibe64's own that carries the open run on (carriedPassRun) as the person who sent the request that waited, its
   * note giving each finding's result. The wait goes, carrying nothing on, when a later request came first or its run
   * is no longer open; it stays while a check runs or a request of the chat is under way. Never fails its caller.
   * @param {object} context
   * @returns {Promise<{ carried: boolean }>}
   */
  async function wakeIfDone(context) {
    const store = context.runtime.store;
    const sessionId = context.session.sessionId;
    const { wake, checks: recorded } = await readFixChecks(store, sessionId);
    if (!wake) return { carried: false };
    const withoutWake = (current) => (current.wake?.messageId === wake.messageId ? { ...current, wake: null } : null);
    const dropWake = () => changeFixChecks(store, sessionId, withoutWake);
    const current = await read(store, sessionId);
    if (current?.messageId !== wake.messageId) {
      await dropWake();
      return { carried: false };
    }
    const checks = await endOrphans(store, sessionId, recorded);
    const waited = checks.filter((check) => wake.checks.includes(check.id));
    if (waited.some((check) => !check.endedAt)) return { carried: false };
    if ((await requestUnderWay(context, current)).busy) return { carried: false };
    let carried;
    try {
      carried = await carriedPassRun(passRun, context, current, {});
    } catch (error) {
      // Genesis's status unreadable: the wait stays, for the next turn's end or check's end.
      logger.warn({ sessionId, error: error?.message }, "The open pass run's state could not be read to carry the pass on after its fix checks.");
      return { carried: false };
    }
    if (carried?.run.runId !== wake.runId) {
      await dropWake();
      return { carried: false };
    }
    // Taken before anything is sent, so a second end never carries it on again; the checks it reported go with it.
    const taken = await changeFixChecks(store, sessionId, (now) => (now.wake?.messageId === wake.messageId
      ? { checks: now.checks.filter((check) => !wake.checks.includes(check.id)), wake: null } : null));
    if (!taken) return { carried: false };
    const words = checksEndedPassInput(carried, waited.map(resultLine));
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    const notice = (key, text) => records.writeNotice(context, current, { messageId: `assistant-pass-checks:${wake.messageId}:${key}`, text });
    let state;
    try {
      state = await ownRequest(context, mode, {
        input: words,
        task: carried.run.pass,
        passRun: carried.run,
        reason: "review",
        stage: "implementation",
        planInvolved: false,
        reviewsPlan: false,
        review: false,
        submittedBy: current.submittedBy || null
      });
    } catch (error) {
      await notice("refused", `${carried.run.title}'s fix checks finished, but Vibe64 couldn't carry it on: ${error.message} Send a message to carry it on.`);
      return { carried: false };
    }
    await records.prepareFollowup(context, state, "implementation");
    Object.assign(state.followup, { displayMessage: words.displayMessage, message: words.message });
    Object.assign(moveRequest(state, "nextStep"), { delivery: "pending" });
    await records.save(context, state);
    await notice("carried", `The fix checks ${carried.run.title} waited for have finished: Vibe64 carries it on.`);
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await refusedStep(context, state, error);
    }
    return { carried: true };
  }

  /**
   * At the end of each Main chat turn, and when the chat is reconciled (after a restart), under the turn-end lock: a
   * recorded wait is carried on once its checks have ended (wakeIfDone). Cheap: one read of a record that is mostly
   * absent. Never fails its caller.
   * @param {object} context
   */
  async function owedAtTurnEnd(context) {
    if (!routingState.allowAuto) return;
    try {
      await wakeIfDone(context);
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The pass that waited for its fix checks could not be carried on.");
    }
  }

  /** Whether the session's record holds a pass's wait for its fix checks. */
  const waiting = async (store, sessionId) => Boolean((await readFixChecks(store, sessionId)).wake);

  return Object.freeze({
    started,
    ended,
    waitAtTurnEnd,
    owedAtTurnEnd,
    waiting
  });
}

/**
 * Whether the session's record holds a pass's wait for its fix checks, which the restart's recovery reconciles
 * (serviceTurnRecovery.js), so a check its editor left running ends and the pass is carried on.
 * @param {{ metadata?: Record<string, string> }} session
 */
function passWaitsForFixChecks(session) {
  try {
    return Boolean(JSON.parse(session?.metadata?.[PASS_FIX_CHECKS_KEY] || "null")?.wake);
  } catch {
    return false;
  }
}

export { PASS_FIX_CHECKS_KEY, createPassCheckWake, passWaitsForFixChecks, readFixChecks };
