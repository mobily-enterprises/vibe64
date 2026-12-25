import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { doNothing } from "../shared/doNothing.js";
import { logOperationalEvent } from "./logging.js";
import { errorFirstLines } from "./projectDeletion.js";

// A request answers with its work's own result when that comes within this long, and otherwise that the work is
// held while it goes on. A proxy in front of a hosted editor ends a request after about a minute: on 24 Nov 2026 a
// Main chat send waited inside its request for a workspace preparation and showed "Request failed with status 504.",
// although the work went on and succeeded.
const HELD_ANSWER_MS = 2_000;
// How long held work's outcome stays readable after it ends, for the page following it.
const HELD_OUTCOME_MS = 15 * 60_000;
// Work that took this long, from its request's arrival to its end, is logged as a warning.
const SLOW_WORK_MS = 1_000;

function noFields() {
  return {};
}

/**
 * How long each stage took: from its start to the next stage's, the last to `finished`. `answered` marks when the
 * held answer went out, inside a stage, so it is no stage of its own.
 * @param {Record<string, number>} stages each stage's start, in ms from the work's arrival
 */
function stageDurations(stages) {
  const starts = Object.entries(stages)
    .filter(([name]) => name !== "answered")
    .sort(([, left], [, right]) => left - right);
  return Object.fromEntries(starts
    .filter(([name]) => name !== "finished")
    .map(([name, start], index) => [name, starts[index + 1][1] - start]));
}

/**
 * Work a request starts and answers before it ends. Each key runs one work at a time: a run for a key whose work
 * is still going (a Retry, a second tab, a reload) joins it and never starts a second, and a run for a key whose work
 * has ended starts it again under a new operation id. A run whose work ends within `answerMs` answers with its
 * result, or rejects with its error, as the request always did; a later one answers that the work is held, with its
 * operation id and what it waits for (`stage`), and `inspect` reports it and, for `outcomeMs` after it ends, its
 * outcome. Each work's timing is logged when it ends (`<component>.timing`, at warn when held or slow): each stage's
 * start from its arrival (`stages`) and how long it took (`stageMs`); and each held answer (`<component>.held`).
 *
 * With `handOverMs`, a work that ended after every run of it had answered as held keeps its outcome for the key's
 * next run, which answers with it, or rejects with its error, once, within `handOverMs` of its end, instead of starting
 * the work again: a page that repeats its request after a pause (the page's assistant preparation, which repeats every
 * few seconds) gets a work that ended between its repeats. Without it, every run after the work ended starts it again.
 *
 * `held(operation)` is awaited once, before a work's first held answer goes out, and `settled(operation)` when it
 * ends, before its outcome is read; a hook's failure is logged, never the work's. Both receive the live operation:
 * `{ operationId, key, receivedAt, settled, waitingFor, stages, heldAnswer, elapsedMs, result, error }`, which is
 * also what `inspect` returns. `fields(operation)` adds fields to each log line, as does each run's own `fields`.
 * @param {object} options
 * @param {string} options.component
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [options.logger]
 * @param {number} [options.answerMs]
 * @param {number} [options.outcomeMs]
 * @param {number} [options.slowMs]
 * @param {number} [options.handOverMs] how long an outcome no run answered with waits for the key's next run; 0: none
 * @param {{ timing?: string, held?: string }} [options.events] the log event names, by default `<component>.timing`
 *   and `<component>.held`
 * @param {(operation: object) => object} [options.fields]
 * @param {(operation: object) => unknown} [options.held]
 * @param {(operation: object) => unknown} [options.settled]
 */
function createHeldWork({
  component,
  logger = silentLogger,
  answerMs = HELD_ANSWER_MS,
  outcomeMs = HELD_OUTCOME_MS,
  slowMs = SLOW_WORK_MS,
  handOverMs = 0,
  events = {},
  fields = noFields,
  held = doNothing,
  settled = doNothing
}) {
  const timingEvent = events.timing || `${component}.timing`;
  const heldEvent = events.held || `${component}.held`;
  const entries = new Map();
  const closing = new AbortController();

  /** Logging and hooks are the work's diagnostics and bookkeeping, never its outcome. */
  function log(level, event, entry, extra, message) {
    try {
      logOperationalEvent(logger, level, {
        ...extra,
        ...entry.fields,
        ...fields(entry.operation),
        component,
        event
      }, message);
    } catch {
      // Diagnostic only.
    }
  }

  async function hook(name, run, entry) {
    try {
      await run(entry.operation);
    } catch (error) {
      log("warn", `${component}.${name}_hook_failed`, entry, { key: entry.key, error }, "A held work hook failed.");
    }
  }

  function start(key, work, runFields) {
    const entry = {
      key,
      fields: runFields,
      operationId: crypto.randomUUID(),
      receivedAt: Date.now(),
      stage: "received",
      stages: { received: 0 },
      settled: false,
      outcome: null,
      heldAnswer: false,
      // Whether a run has answered with the outcome; one that none has is handed to the next run (`handOverMs`).
      answered: false
    };
    entry.operation = Object.freeze({
      operationId: entry.operationId,
      key,
      receivedAt: entry.receivedAt,
      get settled() {
        return entry.settled;
      },
      get waitingFor() {
        return entry.stage;
      },
      get stages() {
        return { ...entry.stages };
      },
      get heldAnswer() {
        return entry.heldAnswer;
      },
      get elapsedMs() {
        return Date.now() - entry.receivedAt;
      },
      get result() {
        return entry.outcome?.result;
      },
      get error() {
        return entry.outcome?.error;
      }
    });
    const stage = (name) => {
      entry.stage = name;
      entry.stages[name] = Date.now() - entry.receivedAt;
    };
    entry.done = Promise.resolve()
      .then(() => work({ stage, signal: closing.signal }))
      .then(result => ({ result }), error => ({ error }))
      .then(async (outcome) => {
        entry.settled = true;
        entry.outcome = outcome;
        entry.stages.finished = Date.now() - entry.receivedAt;
        await hook("settled", settled, entry);
        const elapsedMs = Date.now() - entry.receivedAt;
        log(elapsedMs >= slowMs || entry.heldAnswer ? "warn" : "info", timingEvent, entry, {
          receivedAt: new Date(entry.receivedAt).toISOString(),
          elapsedMs,
          held: entry.heldAnswer,
          stages: entry.stages,
          stageMs: stageDurations(entry.stages),
          outcome: outcome.error ? "failed" : "finished",
          // Why it failed, in the message's first lines: never the error's whole output or result.
          ...(outcome.error
            ? { error: { code: outcome.error?.code || null, message: errorFirstLines(outcome.error) } }
            : {})
        }, "Held work timing, from its arrival.");
        const forget = setTimeout(() => {
          if (entries.get(key) === entry) entries.delete(key);
        }, outcomeMs);
        forget.unref();
        return outcome;
      });
    entries.set(key, entry);
    return entry;
  }

  /** Whether an ended work's outcome goes to the next run: no run answered with it, and it ended within `handOverMs`. */
  function handsOver(entry) {
    return !entry.answered && Date.now() - entry.receivedAt - entry.stages.finished < handOverMs;
  }

  /**
   * Runs the key's work, or joins it while it runs; with `handOverMs`, answers with an ended work's outcome no run had.
   * @template T
   * @param {string} key
   * @param {(controls: { stage: (name: string) => void, signal: AbortSignal }) => T | Promise<T>} work
   * @param {object} [runFields] fields the work's log lines carry, such as the session it is for
   * @returns {Promise<{ settled: true, result: Awaited<T> } | { settled: false, operationId: string, waitingFor: string }>}
   */
  async function run(key, work, runFields = {}) {
    const existing = entries.get(key);
    const entry = existing && (!existing.settled || handsOver(existing)) ? existing : start(key, work, runFields);
    const answered = new AbortController();
    const outcome = await Promise.race([
      entry.done,
      delay(answerMs, null, { ref: false, signal: answered.signal }).catch(() => null)
    ]).finally(() => answered.abort());
    if (outcome) {
      entry.answered = true;
      if (outcome.error) throw outcome.error;
      return { settled: true, result: outcome.result };
    }
    if (!entry.heldAnswer) {
      entry.heldAnswer = true;
      await hook("held", held, entry);
      entry.stages.answered = Date.now() - entry.receivedAt;
      log("warn", heldEvent, entry, {
        waitingFor: entry.stage,
        elapsedMs: entry.stages.answered
      }, "Answered as held; the work goes on.");
    }
    return { settled: false, operationId: entry.operationId, waitingFor: entry.stage };
  }

  /**
   * The key's work, running or ended within `outcomeMs`, or null.
   * @param {string} key
   */
  function inspect(key) {
    return entries.get(key)?.operation || null;
  }

  /** At shutdown: aborts each running work's signal and resolves once every work has ended. */
  async function close() {
    closing.abort();
    await Promise.allSettled([...entries.values()].map(entry => entry.done));
  }

  return Object.freeze({
    close,
    inspect,
    run
  });
}

export { createHeldWork, HELD_ANSWER_MS, HELD_OUTCOME_MS };
