// The schemas Genesis writes a pass's state in (the Genesis-Vibe64 pass contract, as amended 26 Dec 2026: not
// genesis.pass-run.v1, which the Master pass's run-log status already names). Vibe64 reads them from Genesis's answers;
// these are the one place Vibe64 names them, for what writes that state without Genesis: 20261226-pass-runs, which turns
// each open pass ledger of an earlier release into Genesis's open run.

/** A pass run's run.json. */
const PASS_RUN_SCHEMA = "genesis.pass.v1";
/** The pass queue's queue.json. */
const PASS_QUEUE_SCHEMA = "genesis.pass-queue.v1";

export { PASS_QUEUE_SCHEMA, PASS_RUN_SCHEMA };
