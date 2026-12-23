// A deep run's plan change passes its gate (deepRunCoverage.js gateDeepRunChange) outside the plan's lock. The gate's
// inputs (Genesis's listings, a coverage query over every agent's reads, a snapshot and Git log of the source) take
// seconds to minutes in a Master pass; the lock is taken only to check the change and read the plan, and again to check
// that nothing the gate judged moved and publish (23 Dec 2026: a Master pass's tick gated for minutes under the lock,
// its caller gave up at 15 s, and every plan read of the session timed out behind it).
import { gateDeepRunChange, readRecord } from "./deepRunCoverage.js";
import { NO_STAGES } from "./planCommandStages.js";

// The changes a deep run's gate judges, and how many times a change whose gate inputs moved is gated again outside the
// lock before its last attempt gates under it, as every change did before.
const DEEP_RUN_GATED = Object.freeze(["new", "write", "complete"]);
const GATE_ATTEMPTS = 3;
const MOVED = Symbol("the deep run's gate inputs moved");

/**
 * The deep run's record as the gate judges it: without its kept counts, which a plan view saves meanwhile and the gate
 * works out again or replaces (a kept count is only a cache under its key).
 */
const judgedRecord = (directory) => readRecord(directory)
  .then((record) => JSON.stringify(record && { ...record, counts: undefined }), () => undefined);

const gateInput = (operation, prepared, directory, sources, stages) => ({
  operation,
  current: operation === "new" ? null : prepared.current,
  nextText: prepared.next,
  directory,
  sources,
  stages
});

/**
 * A plan change of a deep run: checked (`prepare`, under the lock), gated outside the lock, then checked again and
 * published under it while the plan, the change and the record (judgedRecord) are the ones the gate judged; otherwise
 * gated again. A refusal, the check's or the gate's, changes nothing. The Review and Deslop snapshot an accepted
 * complete keeps (`sources.keepReviewed`) is kept only once the change is published.
 * @param {{ operation: string, directory: string, sources: () => Promise<object>,
 *   lock: <T>(operation: () => Promise<T>) => Promise<T>,
 *   prepare: () => Promise<{ answer?: object, current?: object | null, next?: string }>,
 *   publish: (prepared: object, record: object | null) => Promise<object>,
 *   stages?: typeof NO_STAGES }} change stages: the plan command's, which time each gate as `gate`
 */
async function gatedPlanChange({ operation, directory, sources, lock, prepare, publish, stages = NO_STAGES }) {
  const gate = (prepared, gateSources) => stages.time("gate", () => gateDeepRunChange(gateInput(operation, prepared, directory, gateSources, stages)));
  for (let attempt = 1; attempt < GATE_ATTEMPTS; attempt += 1) {
    const judged = await lock(async () => {
      const prepared = await prepare();
      return prepared.answer ? prepared : { ...prepared, record: await judgedRecord(directory) };
    });
    if (judged.answer) return judged.answer;
    let keep = null;
    const deferred = async () => {
      const loaded = await sources();
      if (!loaded?.keepReviewed) return loaded;
      const keepReviewed = async (commit) => {
        keep = () => loaded.keepReviewed(commit);
      };
      return { ...loaded, keepReviewed };
    };
    const record = await gate(judged, deferred);
    const result = await lock(async () => {
      const prepared = await prepare();
      if (prepared.answer) return prepared.answer;
      const holds = (prepared.current?.revision ?? null) === (judged.current?.revision ?? null) && prepared.next === judged.next &&
        (operation === "new" || await judgedRecord(directory) === judged.record);
      if (!holds) return MOVED;
      if (keep) await keep();
      return publish(prepared, record);
    });
    if (result !== MOVED) return result;
  }
  return lock(async () => {
    const prepared = await prepare();
    if (prepared.answer) return prepared.answer;
    return publish(prepared, await gate(prepared, sources));
  });
}

export { DEEP_RUN_GATED, gatedPlanChange };
