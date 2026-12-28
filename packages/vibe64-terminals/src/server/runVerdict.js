// What a run of named test files says: each part's exit, as its runner answered it. A part whose every file the records
// vouch for (answered from a stored pass, or not rerun because only what failed ran) is not this run's to judge.

/** The parts of a run's answer as it was asked (runNamed's), each with its files, runner and output. */
const partsOf = (answer) => (Array.isArray(answer?.parts) && answer.parts.length > 0 ? answer.parts : [answer]);

/**
 * The verdict of a run's answer for the side it was asked as: green holds when every part it ran exited 0, red when one
 * exited otherwise. A run every file of which the records vouch for holds as green and proves no red.
 * @param {object} answer a run's answer (runNamed's): one part's, or several in `parts`
 * @param {"red" | "green"} want
 * @returns {{ ok: boolean, proven: boolean, refusal?: { code: string, reason: string } }}
 */
function judgeRun(answer, want) {
  const ran = partsOf(answer).filter((part) => {
    const vouched = new Set(Array.isArray(part?.vouched) ? part.vouched : []);
    return (Array.isArray(part?.files) ? part.files : []).some((file) => !vouched.has(file));
  });
  if (ran.length === 0) {
    return want === "green" ? { ok: true, proven: true }
      : { ok: false, proven: false, refusal: { code: "no_named_test_ran", reason: "the run before the change ran none of its files" } };
  }
  const failed = ran.find((part) => part.exit !== 0);
  const ok = want === "green" ? !failed : Boolean(failed);
  if (ok) return { ok, proven: true };
  const against = failed || ran[0];
  return { ok, proven: true, refusal: { code: `not_${want}`, reason: `${against.command} exited ${against.exit}` } };
}

export { judgeRun, partsOf };
