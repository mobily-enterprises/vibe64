// Where a `vibe64-helper plan` command's time goes, for its log line when it is slow (agentSessionCommand.js
// loggedPlanCommand): each stage's milliseconds, summed over its runs. Stages never overlap: one timed inside another
// pauses it, so the wait for the plan's lock (`lock`) is apart from the work under it (`plan`), and the stages add up
// to the command's time but for what none of them names (23 Dec 2026, after hot patch 8d78ebf: plan reads of Master
// passes took 9 to 15 s, and nothing said whether they waited or worked). A command's stages run one after another.

/** Times nothing: a caller with no command to log. */
const NO_STAGES = Object.freeze({
  time: (_name, operation) => operation(),
  add: () => {}
});

/** @param {() => number} now the command's clock, in milliseconds */
function createPlanStages(now) {
  const spentByStage = {};
  // The stages running, innermost last, each from when its clock last started.
  const running = [];
  /** Time spent before any stage was timed, under a name of its own. @param {string} name @param {number} ms */
  function add(name, ms) {
    spentByStage[name] = (spentByStage[name] || 0) + ms;
  }
  /**
   * @template T
   * @param {string} name
   * @param {() => Promise<T> | T} operation
   * @returns {Promise<T>}
   */
  async function time(name, operation) {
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
  }
  /** @returns {Record<string, number>} */
  function spent() {
    return { ...spentByStage };
  }
  return Object.freeze({
    time,
    add,
    spent
  });
}

export { NO_STAGES, createPlanStages };
