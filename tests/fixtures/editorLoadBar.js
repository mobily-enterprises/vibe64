// How editorLoad.unit.test.js measures and judges a request that takes the plan's lock (28 Dec 2026). A "complete" is
// 1 to 3 ms of its own work; its tail is the wait for the plan's lock behind other writers, which follows the machine's
// disk (the same code's 10-session p95 ranged from 17 to 878 ms across runs). So the wait and the work are measured
// apart, through the plan's own stages (planCommandStages.js, the observer withWorkPlan already times its lock with), and
// judged apart: the work by the owner's bar, the wait by the owner's time rule, a warning past the bar and a failure
// past three times it.
import { createPlanStages } from "../../packages/vibe64-terminals/src/server/planCommandStages.js";

/** The lock wait's warning, then its failure, as multiples of the bar. */
const LOCK_WAIT_WARN = 1;
const LOCK_WAIT_FAIL = 3;

/**
 * Runs `run(stages)`, a plan operation given the stages withWorkPlan times: its wait for the plan's lock (from the call
 * until the lock is held) and its own work (from the lock held until the call returns). A failed call is timed too.
 * @param {(stages: ReturnType<typeof createPlanStages>) => Promise<unknown>} run
 * @param {() => number} [now] the clock, in milliseconds
 * @returns {Promise<{ lockWaitMs: number, workMs: number, failed: boolean }>}
 */
async function timeLocked(run, now = () => performance.now()) {
  const stages = createPlanStages(now);
  const began = now();
  let failed = false;
  try {
    await run(stages);
  } catch {
    failed = true;
  }
  const totalMs = now() - began;
  const lockWaitMs = stages.spent().lock ?? 0;
  return { lockWaitMs, workMs: totalMs - lockWaitMs, failed };
}

/**
 * A locked request's p95s against the owner's bar: its own work fails past the bar; its lock wait warns past the bar
 * and fails past three times it. A p95 of no samples fails.
 * @param {string} name
 * @param {{ workP95: number | null, lockWaitP95: number | null }} p95s
 * @param {number} barMs
 * @returns {{ failures: string[], warnings: string[] }}
 */
function judgeLocked(name, { workP95, lockWaitP95 }, barMs) {
  const failures = [];
  const warnings = [];
  const work = workP95 ?? Infinity;
  const wait = lockWaitP95 ?? Infinity;
  if (work > barMs) failures.push(`${name} own work p95 ${workP95} ms, bar ${barMs}`);
  if (wait > barMs * LOCK_WAIT_FAIL) {
    failures.push(`${name} lock wait p95 ${lockWaitP95} ms, over ${LOCK_WAIT_FAIL}x the bar ${barMs}`);
  } else if (wait > barMs * LOCK_WAIT_WARN) {
    warnings.push(`${name} lock wait p95 ${lockWaitP95} ms, over the bar ${barMs} (fails past ${barMs * LOCK_WAIT_FAIL}): ` +
      "other writers held the plan's lock, which follows the machine's disk");
  }
  return { failures, warnings };
}

export { judgeLocked, timeLocked };
