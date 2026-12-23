// Where a `vibe64-helper plan` command's time goes, for its log line when it is slow (agentSessionCommand.js
// loggedPlanCommand): each stage's milliseconds, summed over its runs. Stages never overlap: one timed inside another
// pauses it, so the wait for the plan's lock (`lock`) is apart from the work under it (`plan`), and the stages add up
// to the command's time but for what none of them names (23 Dec 2026, after hot patch 8d78ebf: plan reads of Master
// passes took 9 to 15 s, and nothing said whether they waited or worked). A command's stages run one after another.

/** Times nothing: a caller with no command to log. */
const NO_STAGES = Object.freeze({
  time: (_name, operation) => operation(),
  add: () => {},
  note: () => {}
});

/** @param {() => number} now the command's clock, in milliseconds */
function createPlanStages(now) {
  const spent = {};
  // What the command's stages found, by name, the last of each: a deep run's count's parts and why (`deepRunCounts`).
  const notes = {};
  // The stages running, innermost last, each from when its clock last started.
  const running = [];
  const add = (name, ms) => {
    spent[name] = (spent[name] || 0) + ms;
  };
  return {
    /**
     * @template T
     * @param {string} name
     * @param {() => Promise<T> | T} operation
     * @returns {Promise<T>}
     */
    async time(name, operation) {
      const at = now();
      const outer = running.at(-1);
      if (outer) add(outer.name, at - outer.from);
      const stage = { name, from: at };
      running.push(stage);
      try {
        return await operation();
      } finally {
        const end = now();
        add(name, end - stage.from);
        running.splice(running.lastIndexOf(stage), 1);
        const resumed = running.at(-1);
        if (resumed) resumed.from = end;
      }
    },
    /** Time spent before any stage was timed, under a name of its own. */
    add,
    /** @returns {Record<string, number>} */
    spent: () => ({ ...spent }),
    /** Records what a stage found, for the slow log line beside the stages (23 Dec 2026: the stages said a count took
     * 78 s, never how many parts it counted or why). */
    note: (name, value) => {
      notes[name] = value;
    },
    /** @returns {Record<string, unknown>} */
    notes: () => ({ ...notes })
  };
}

export { NO_STAGES, createPlanStages };
