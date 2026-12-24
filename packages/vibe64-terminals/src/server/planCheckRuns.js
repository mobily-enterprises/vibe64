// `vibe64-helper plan check --item N` answers before an agent command's limit (7 Dec 2026: an item's check waited for a
// test machine and a free slot past the 30 minutes an agent command has; the command was stopped with no check id to
// come back to, and the agent started the same checks again beside the first, which clashed on the test databases).
// The item's check (checkPlanItem) is Vibe64's own task, never its caller's: it goes on and records its result when the
// call answers or is stopped. A call for an item whose check is still going waits for that one, never starting another,
// and a check that ended with no call waiting gives its result to the item's next call. Checks of different items run
// at once, each its own entry (keyed by the session and the item), its runs going to the host's check runner, which
// places each (a free test-machine slot) (24 Dec 2026, the owner: "never one at a time per session").
import { setTimeout as delay } from "node:timers/promises";
import { workPlanItems } from "../shared/assistantWorkPlan.js";
import { readWorkPlan } from "./assistantWorkPlan.js";
import { AGENT_SESSION_COMMAND_TIMEOUT_MS } from "./agentSessionCommandRun.js";

// The exit of a host's `vibe64-helper check` whose call ends before its check, which goes on: a plan check whose item's
// check goes on exits the same.
const PLAN_CHECK_GOES_ON_EXIT_CODE = 76;
// Five minutes under an agent command's limit, so the answer reaches the agent before its command is stopped.
const PLAN_CHECK_ANSWER_MS = AGENT_SESSION_COMMAND_TIMEOUT_MS - 5 * 60_000;
const PLAN_CHECK_ANSWER_MINUTES = PLAN_CHECK_ANSWER_MS / 60_000;
const AGENT_COMMAND_LIMIT_MINUTES = AGENT_SESSION_COMMAND_TIMEOUT_MS / 60_000;

/** Resolves once a call has waited as long as it may; never once `signal` aborts (its check answered first). */
const answerTime = (signal) => delay(PLAN_CHECK_ANSWER_MS, undefined, { signal }).catch(() => new Promise(() => {}));

/** The answer of a call whose item's check goes on: the host's ids of the runs it is waiting for, and what to do. */
function goesOnAnswer(item, checks) {
  const running = checks.length ? ` (running check ${checks.join(", ")})` : "";
  return {
    item,
    running: true,
    checks,
    message: `Item ${item}'s check goes on${running}. Run vibe64-helper plan check --item ${item} again: it waits for that ` +
      "check and gives its result, and starts no second one."
  };
}

/** Whether a kept result is still item `item`'s check: the active plan's item has the title and files it checked. */
async function stillTheItems(context, item, result) {
  const plan = await readWorkPlan(context).catch(() => null);
  const entry = plan?.status === "active" ? workPlanItems(plan.text).items[item - 1] : null;
  return Boolean(entry) && entry.title === result.check.title &&
    JSON.stringify(entry.tests?.files || []) === JSON.stringify(result.check.files || []);
}

/**
 * Each session's item checks while they run, by `key` (the session and the item).
 * @param {{ answerBy?: (signal: AbortSignal) => Promise<unknown> }} [options] when a call answers that its check goes
 *   on; tests give their own
 */
function createPlanCheckRuns({ answerBy = answerTime } = {}) {
  const runs = new Map();

  /** Starts an item's check; its runner tells the host's id of each run it starts (`onStarted`) while it runs. */
  function begin(key, runner, start) {
    const run = { checks: [], waiting: 0, kept: null };
    const tracked = runner && {
      ...runner,
      async runNamedFiles(request) {
        let id = "";
        const onStarted = (runId) => {
          id = String(runId);
          run.checks.push(id);
        };
        try {
          return await runner.runNamedFiles({ ...request, onStarted });
        } finally {
          if (id) run.checks.splice(run.checks.indexOf(id), 1);
        }
      }
    };
    run.done = Promise.resolve().then(() => start(tracked));
    // Its result goes to the calls waiting for it; with none waiting, to the item's next call.
    run.done.then((result) => {
      if (run.waiting === 0 && result?.check) run.kept = result;
      else runs.delete(key);
    }, () => runs.delete(key));
    runs.set(key, run);
    return run;
  }

  /**
   * Item `item`'s check: the one running, else one `start(runner)` begins. Answers its result, or, once `answerBy`
   * resolves first, that it goes on.
   * @param {{ key: string, context: object, item: number, runner: object | null, start: (runner: object | null) => Promise<object> }} request
   */
  async function check({ key, context, item, runner, start }) {
    let run = runs.get(key);
    if (run?.kept) {
      runs.delete(key);
      if (await stillTheItems(context, item, run.kept)) return run.kept;
      run = null;
    }
    run ||= begin(key, runner, start);
    run.waiting += 1;
    const answered = new AbortController();
    try {
      return await Promise.race([run.done, answerBy(answered.signal).then(() => goesOnAnswer(item, [...run.checks]))]);
    } finally {
      run.waiting -= 1;
      answered.abort();
    }
  }

  return Object.freeze({ check });
}

export { AGENT_COMMAND_LIMIT_MINUTES, PLAN_CHECK_ANSWER_MINUTES, PLAN_CHECK_ANSWER_MS, PLAN_CHECK_GOES_ON_EXIT_CODE, createPlanCheckRuns };
