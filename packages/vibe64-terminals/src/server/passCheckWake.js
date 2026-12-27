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
// (every Main chat turn's end looks again, owedAtTurnEnd). A check whose editor ended before it did is never dropped
// (F68, 27 Dec 2026: after a hot patch's restart a UX pass found its 128 queued fix checks gone, and a Data pass lost
// its proof batch, the AI's waiting calls having died with the interrupted turn): after an orderly restart (a planned
// stop or an update, restartResumes) the next editor runs it again, from the start, and records its result as its own
// end, so Genesis gets its runs and a wait for it carries the pass on (settleLeftChecks). After a crash, or where the
// editor can't tell how the one before ended, it ends as interrupted, saying why, so the wait never outlives it and
// the carry-on says to run that check again: a check that crashed the editor never reruns itself in a loop.
//
// A pass's final check never waits silently on code that changed under it either (F52, 26 Dec 2026): a pass's check
// went check-stale ("the code changed while the final check ran: your next message runs it on the new code") and the
// pass sat idle 25 minutes, nothing in its chat. The staleness is recorded in the same record (`stale`: the request the
// chat had then, the run, when, and whether the stale check was itself Vibe64's re-run), and once the session's tree is
// quiet (no request of the chat under way, the same requestUnderWay the carry-on above waits on, and the session's tree
// the same, treeIdentity, across STALE_QUIET_MS), Vibe64 runs the final check again by itself on the new code, saying
// so in the chat (assistantRoutingPlanChecks.js recheckStalePass). Where it can't (Genesis or the tree refuses the
// check, or the tree is never quiet for STALE_BOUND_MS, or the check that went stale was already that re-run) it
// carries the pass on once, as above, its note saying why. The staleness is taken under the session's lock before
// anything starts, so a second editor serving the session, or a restart, never runs it twice; a request the person (or
// anything else) made after it drops it, carrying nothing on: their message carries the pass on.
import { randomUUID } from "node:crypto";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { read } from "./assistantRoutingRequests.js";
import { treeIdentity } from "./planItemChecks.js";
import { carriedPassRun, checksEndedPassInput, staleCheckPassInput } from "./passRequestAdmission.js";
import { isPassRequest, passRunOf } from "./passRequests.js";
import { restartResumes } from "./turnInterruptions.js";

const PASS_FIX_CHECKS_KEY = "pass_fix_checks";
const SCHEMA_VERSION = 1;
// How many checks the record keeps: the running ones and the latest ended, so it stays small.
const KEPT_CHECKS = 50;
// How long the session's tree must stay the same, with no request of the chat under way, before a stale final check
// runs again: a helper still writing changes it within this.
const STALE_QUIET_MS = 30 * 1000;
// How long a stale final check waits for a quiet tree (counted while no request is under way) before Vibe64 carries the
// pass on instead.
const STALE_BOUND_MS = 15 * 60 * 1000;
const STALE_TIMING = Object.freeze({ quietMs: STALE_QUIET_MS, boundMs: STALE_BOUND_MS });
const STALE_RERUN_NOTICE = "The code changed while the final check ran; Vibe64 runs it again on the new code.";
// Why a fix check its editor left ended without its result.
const INTERRUPTED = "the editor running it stopped";
const CRASHED = "the editor running it stopped unexpectedly, so Vibe64 doesn't run it again by itself";

/** The record as the store keeps it, or an empty one. */
async function readFixChecks(store, sessionId) {
  try {
    const record = JSON.parse(await store.readMetadataValue(sessionId, PASS_FIX_CHECKS_KEY) || "null");
    if (record?.schemaVersion === SCHEMA_VERSION && Array.isArray(record.checks)) {
      return { checks: record.checks, wake: record.wake || null, stale: record.stale || null };
    }
  } catch {
    // An unreadable record is an empty one: nothing waits on it.
  }
  return { checks: [], wake: null, stale: null };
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

/** A time span as the chat says it: whole minutes from one minute, else seconds. */
function span(ms) {
  if (ms >= 60_000) {
    const minutes = Math.round(ms / 60_000);
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = Math.round(ms / 10) / 100;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/**
 * Whether a check's answer never reached the AI: still running, ended after its command stopped waiting for it, or run
 * again after a restart (`resumedAt`), whose command died with the editor before.
 */
const unanswered = (check) => !check.endedAt || Boolean(check.resumedAt) || (Boolean(check.answerBy) && check.endedAt > check.answerBy);

/**
 * One finding's result, as the carry-on's note says it.
 * @param {{ n: number, commit?: string, result?: object }} check
 */
function resultLine({ n, commit, result = {} }) {
  const at = commit ? ` at ${String(commit).slice(0, 12)}` : "";
  if (result.interrupted) {
    return `Finding ${n}${at}: its check didn't finish (${result.reason || INTERRUPTED}): run vibe64-helper pass fix check ${n} again.`;
  }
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
 * @param {(context: object, current: object | null, runId: string, notice: { notice: string, key: string }) =>
 *   Promise<{ pending?: object, refusal?: string } | null>} dependencies.recheckStale the final check run again on a pass
 *   whose check went stale (assistantRoutingPlanChecks.js recheckStalePass), under the lock
 * @param {(sessionId: string, pending: object) => void} dependencies.startCheck starts the check it began, after the lock
 * @param {() => boolean} dependencies.isClosing whether routing is closing: a stale check is then left to the next editor
 * @param {(context: object, check: { n: number, commit: string }) => Promise<object>} dependencies.resumeFixCheck a
 *   fix check run again from the start (passLedgerCommands.js checkFix), answering its result or throwing its refusal,
 *   for one an editor that stopped in order left unended
 * @param {{ warn: Function }} dependencies.logger
 * @param {{ quietMs?: number, boundMs?: number }} [dependencies.staleTiming] STALE_QUIET_MS and STALE_BOUND_MS, unless
 *   a test gives its own
 */
function createPassCheckWake({
  records, delivery, routingState, passRun, exclusiveAtTurnEnd, requestUnderWay, ownRequest, refusedStep, serverRun, logger,
  recheckStale, startCheck, isClosing, staleTiming = STALE_TIMING, resumeFixCheck
}) {
  const staleQuietMs = staleTiming.quietMs ?? STALE_QUIET_MS;
  const staleBoundMs = staleTiming.boundMs ?? STALE_BOUND_MS;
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
      await changeFixChecks(store, sessionId, (current) => {
        const kept = current.checks.filter((check) => !check.endedAt || check.runId === runId);
        const entry = {
          id,
          runId,
          n,
          commit: String(commit || ""),
          serverRunId: serverRun.id,
          startedAt,
          ...(answerByMs ? { answerBy: startedAt + answerByMs } : {})
        };
        return { ...current, checks: [...kept, entry].slice(-KEPT_CHECKS) };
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
      record = await changeFixChecks(store, sessionId, (current) => {
        if (!current.checks.some((check) => check.id === id)) return null;
        const endedAt = Date.now();
        const checks = current.checks.map((check) => (check.id === id ? { ...check, endedAt, result: endedResult(outcome) } : check));
        return { ...current, checks };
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
    await changeFixChecks(context.runtime.store, context.session.sessionId, (current) => {
      const owed = current.checks.filter((check) => check.runId === runId && unanswered(check) &&
        (!check.endedAt || check.startedAt >= since));
      if (!owed.length) return current.wake ? { ...current, wake: null } : null;
      return { ...current, wake: { messageId: state.messageId, runId, checks: owed.map((check) => check.id), at: Date.now() } };
    });
  }

  /**
   * Under the turn-end lock: each check whose editor ended before it did (no editor runs it now) is taken by this one,
   * never dropped. After an orderly restart it runs again here (rerun), named this editor's and `resumedAt` (its
   * command's caller is gone, so its answer never reaches the AI: a turn that waits on it is carried on); after a
   * crash, or an end this editor can't read, it ends as interrupted, saying why. Taken in one change of the record, so
   * neither a second look nor another editor runs it twice. Answers the record's checks after.
   * @param {object} context
   * @param {object[]} checks the record's
   */
  async function settleLeftChecks(context, checks) {
    const left = [];
    for (const check of checks) {
      if (check.endedAt || check.serverRunId === serverRun.id || await serverRun.isRunning(check.serverRunId || "")) continue;
      left.push({ check, why: await whyNotRunAgain(check) });
    }
    if (!left.length) return checks;
    const at = Date.now();
    const taken = [];
    const record = await changeFixChecks(context.runtime.store, context.session.sessionId, (current) => ({
      ...current,
      checks: current.checks.map((check) => {
        const found = left.find((entry) => entry.check.id === check.id);
        if (!found || check.endedAt || check.serverRunId !== found.check.serverRunId) return check;
        if (found.why) return { ...check, endedAt: at, result: { interrupted: true, reason: found.why } };
        taken.push(check);
        return { ...check, serverRunId: serverRun.id, resumedAt: at };
      })
    }));
    for (const check of taken) rerun(context, check);
    return record.checks;
  }

  /** Why a check an earlier editor left is not run again here, or "": only one that editor's orderly stop cut. */
  async function whyNotRunAgain(check) {
    const ended = await serverRun.endOf(check.serverRunId || "");
    if (!ended) return INTERRUPTED;
    return restartResumes(ended.cause) ? "" : CRASHED;
  }

  /**
   * A left check run again from the start, after the lock, as routing's own settling: its result or refusal is its end
   * (ended), which carries on a pass that waited for it. Never fails its caller.
   */
  function rerun(context, check) {
    const sessionId = context.session.sessionId;
    const store = context.runtime.store;
    logger.warn({ sessionId, n: check.n, commit: check.commit }, "A pass's fix check the editor before left unended runs again.");
    const running = (async () => {
      let outcome;
      try {
        outcome = { result: await resumeFixCheck(context, { n: check.n, commit: check.commit }) };
      } catch (error) {
        outcome = { error };
      }
      await ended(sessionId, store, check.id, outcome);
    })().catch((error) => {
      logger.warn({ sessionId, error: error?.message }, "A pass's fix check run again after a restart could not be recorded.");
    });
    routingState.settling.add(running);
    void running.then(() => routingState.settling.delete(running));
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
    const checks = await settleLeftChecks(context, recorded);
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
      ? { ...now, checks: now.checks.filter((check) => !wake.checks.includes(check.id)), wake: null } : null));
    if (!taken) return { carried: false };
    const words = checksEndedPassInput(carried, waited.map(resultLine));
    const carriedOn = await carryOn(context, current, carried, words, {
      key: `assistant-pass-checks:${wake.messageId}`,
      refused: (message) => `${carried.run.title}'s fix checks finished, but Vibe64 couldn't carry it on: ${message} Send a message to carry it on.`,
      carried: `The fix checks ${carried.run.title} waited for have finished: Vibe64 carries it on.`
    });
    return { carried: carriedOn };
  }

  /**
   * Under the turn-end lock: one request of Vibe64's own that carries the open run on (carriedPassRun's `carried`) as
   * the person who sent `current`, saying `words`, the chat's notices under `notices.key`. A request ownRequest refuses
   * says so in the chat (`notices.refused`); a refused delivery is refusedStep's.
   * @param {object} context
   * @param {object} current the chat's request, whose sender the carry-on acts as
   * @param {{ run: object, status: object }} carried
   * @param {{ message: string, displayMessage: string }} words
   * @param {{ key: string, refused: (message: string) => string, carried: string }} notices
   * @returns {Promise<boolean>} whether the carry-on was sent
   */
  async function carryOn(context, current, carried, words, notices) {
    const sessionId = context.session.sessionId;
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    const notice = (key, text) => records.writeNotice(context, current, { messageId: `${notices.key}:${key}`, text });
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
        submittedBy: current?.submittedBy || null
      });
    } catch (error) {
      await notice("refused", notices.refused(error.message));
      return false;
    }
    await records.prepareFollowup(context, state, "implementation");
    Object.assign(state.followup, { displayMessage: words.displayMessage, message: words.message });
    Object.assign(moveRequest(state, "nextStep"), { delivery: "pending" });
    await records.save(context, state);
    await notice("carried", notices.carried);
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await refusedStep(context, state, error);
    }
    return true;
  }

  /**
   * A pass's final check ended on a tree that changed while it ran (assistantRoutingPlanChecks.js runPlanCheck), under
   * the turn-end lock: the staleness is recorded, naming the chat's request now, the run, when its bound ends and
   * whether the stale check was itself Vibe64's re-run (`rerun`). Not in a chat that takes no automatic turns.
   * @param {object} context
   * @param {{ messageId: string, runId: string, rerun?: boolean }} stale
   * @returns {Promise<boolean>} whether it is recorded, so Vibe64 follows it (followStale)
   */
  async function staleAtCheckEnd(context, { messageId, runId, rerun = false }) {
    if (!routingState.allowAuto || !runId) return false;
    const at = Date.now();
    const recorded = await changeFixChecks(context.runtime.store, context.session.sessionId, (current) => ({
      ...current,
      stale: { id: randomUUID(), messageId: String(messageId || ""), runId, at, deadline: at + staleBoundMs, ...(rerun ? { rerun: true } : {}) }
    }));
    return Boolean(recorded);
  }

  // The sessions this editor follows a stale final check of now, each with the tree it saw at its last look, by
  // projectSessionKey: two projects' sessions may share an id.
  const following = new Map();

  /**
   * Follows a recorded stale final check (staleAtCheckEnd) until it is run again, the pass carried on, or the staleness
   * dropped: a look now, then one every STALE_QUIET_MS (staleLook), each under the turn-end lock. Never twice at once in
   * this editor; another editor following the same session takes it only once (staleLook's take). A turn's end, and a
   * restart's reconcile, start it again (owedAtTurnEnd), so it never depends on a timer outliving its editor.
   * @param {string} sessionId
   */
  function followStale(sessionId) {
    const key = projectSessionKey(sessionId);
    if (!routingState.allowAuto || following.has(key)) return;
    following.set(key, { tree: null });
    lookAfter(sessionId, key, 0);
  }

  function lookAfter(sessionId, key, ms) {
    const timer = setTimeout(() => {
      const look = staleTick(sessionId, key);
      routingState.settling.add(look);
      void look.then(() => routingState.settling.delete(look));
    }, ms);
    timer.unref();
  }

  async function staleTick(sessionId, key) {
    const seen = following.get(key);
    if (!seen || isClosing()) {
      following.delete(key);
      return;
    }
    let next = null;
    try {
      next = await exclusiveAtTurnEnd(sessionId, {}, (context) => staleLook(context, seen));
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass's stale final check could not be looked at.");
      next = { again: true };
    }
    if (next?.again) {
      lookAfter(sessionId, key, staleQuietMs);
      return;
    }
    following.delete(key);
    if (next?.pending) startCheck(sessionId, next.pending);
  }

  /**
   * One look at a recorded stale final check, under the turn-end lock. A request after the one it names drops it. While
   * a request of the chat is under way it looks again later (and at that turn's end). A tree the same as at the last
   * look, with nothing under way since, is quiet: Vibe64 takes the staleness and runs the check again
   * (recheckStalePass), its notice saying so, answering the check to start after the lock. A check that can't start, a
   * tree never quiet within its bound, or a stale check that was already the re-run, carries the pass on once instead
   * (carryOnStale).
   * @param {object} context
   * @param {{ tree: string | null }} seen the tree at this editor's last look
   * @returns {Promise<{ again: true } | { pending: object } | null>}
   */
  async function staleLook(context, seen) {
    const store = context.runtime.store;
    const sessionId = context.session.sessionId;
    const { stale } = await readFixChecks(store, sessionId);
    if (!stale) return null;
    const withoutStale = (now) => (now.stale?.id === stale.id ? { ...now, stale: null } : null);
    const take = async () => Boolean(await changeFixChecks(store, sessionId, withoutStale));
    const current = await read(store, sessionId);
    if ((current?.messageId || "") !== stale.messageId) {
      await take();
      return null;
    }
    if ((await requestUnderWay(context, current)).busy) {
      seen.tree = null;
      return { again: true };
    }
    if (stale.rerun) {
      if (await take()) await carryOnStale(context, current, stale, "the code changed again while Vibe64's own re-run of the check ran");
      return null;
    }
    const tree = await treeIdentity(context.session).catch(() => null);
    const previous = seen.tree;
    const quiet = Boolean(tree) && tree === previous;
    seen.tree = tree;
    // Past its bound, a tree is unquiet only once this editor saw it change (a first look after a restart compares nothing).
    if (!quiet && (Date.now() < stale.deadline || !previous)) return { again: true };
    // Taken before anything starts, so neither another editor nor a later look runs it again.
    if (!await take()) return null;
    if (!quiet) {
      await carryOnStale(context, current, stale, `the code kept changing for ${span(staleBoundMs)}, so the check never had a quiet tree to run on`);
      return null;
    }
    const begun = await recheckStale(context, current, stale.runId, { notice: STALE_RERUN_NOTICE, key: stale.id });
    if (begun?.pending) return { pending: begun.pending };
    if (begun?.refusal) await carryOnStale(context, current, stale, begun.refusal);
    return null;
  }

  /**
   * A stale final check that couldn't run again carries the pass on once (carryOn), its note saying why, while its run is
   * still the open one; otherwise nothing.
   */
  async function carryOnStale(context, current, stale, reason) {
    let carried;
    try {
      carried = await carriedPassRun(passRun, context, current, {});
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The open pass run's state could not be read to carry the pass on after its stale check.");
      return;
    }
    if (carried?.run.runId !== stale.runId) return;
    const why = String(reason || "").trim().replace(/\.+$/u, "");
    await carryOn(context, current, carried, staleCheckPassInput(carried, why), {
      key: `assistant-pass-stale-check:${stale.id}`,
      refused: (message) => `The code changed while ${carried.run.title}'s final check ran, and Vibe64 couldn't run it again (${why}) or carry it on: ${message} Send a message to carry it on.`,
      carried: `The code changed while the final check ran, and Vibe64 couldn't run it again: ${why}. Vibe64 carries ${carried.run.title} on.`
    });
  }

  /**
   * At the end of each Main chat turn, and when the chat is reconciled (after a restart), under the turn-end lock: the
   * checks an earlier editor left are taken (settleLeftChecks), a recorded wait is carried on once its checks have ended
   * (wakeIfDone), and a recorded stale final check is followed (followStale). Cheap: one read of a record that is mostly
   * absent. Never fails its caller.
   * @param {object} context
   */
  async function owedAtTurnEnd(context) {
    if (!routingState.allowAuto) return;
    try {
      await settleLeftChecks(context, (await readFixChecks(context.runtime.store, context.session.sessionId)).checks);
      await wakeIfDone(context);
      if ((await readFixChecks(context.runtime.store, context.session.sessionId)).stale) followStale(context.session.sessionId);
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The pass that waited for its fix checks could not be carried on.");
    }
  }

  /**
   * Whether the session's record holds a pass's wait for its fix checks, a stale final check to follow, or a fix check
   * not ended that another editor ran, which may have left it.
   */
  const waiting = async (store, sessionId) => {
    const { wake, stale, checks } = await readFixChecks(store, sessionId);
    return Boolean(wake || stale || checks.some((check) => !check.endedAt && check.serverRunId !== serverRun.id));
  };

  return Object.freeze({
    started,
    ended,
    waitAtTurnEnd,
    owedAtTurnEnd,
    staleAtCheckEnd,
    followStale,
    waiting
  });
}

/**
 * Whether the session's record holds a pass's wait for its fix checks, a stale final check, or a fix check not ended,
 * which the restart's recovery reconciles (serviceTurnRecovery.js), so a check its editor left runs again or ends and
 * the pass is carried on, and a stale check is followed.
 * @param {{ metadata?: Record<string, string> }} session
 */
function passWaitsForFixChecks(session) {
  try {
    const record = JSON.parse(session?.metadata?.[PASS_FIX_CHECKS_KEY] || "null");
    return Boolean(record?.wake || record?.stale || (Array.isArray(record?.checks) && record.checks.some((check) => !check?.endedAt)));
  } catch {
    return false;
  }
}

// A routing that runs no pass's fix checks (a test's own outcomes or checks) records no wait, follows no stale check and
// carries nothing on.
const NO_PASS_CHECK_WAKE = Object.freeze({
  waitAtTurnEnd: async () => {},
  owedAtTurnEnd: async () => {},
  staleAtCheckEnd: async () => false,
  followStale: () => {},
  waiting: async () => false
});

export {
  NO_PASS_CHECK_WAKE, PASS_FIX_CHECKS_KEY, STALE_RERUN_NOTICE, STALE_TIMING, createPassCheckWake, passWaitsForFixChecks, readFixChecks
};
