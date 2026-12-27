// What a run of named test files proves, read from the tests it ran, never from its exit (F44, 26 Dec 2026: a run's
// verdict was "the first exit that isn't 0", so a runner that ran none of the named tests read as a red run that
// passed, or a green one that passed: dirty hook files (F17), guessed Git reads (F18), stored passes (F18b), specs sent
// to the Node runner, a vitest client file answered "red run exited 0" (F42), each fixed as its own case). Each part of
// the run is read with its runner's own knowledge (Genesis's readTestResults, from the end of its output the host's
// answer carries) and judged by Genesis's fixVerdict: red holds when a named test ran and failed, green when every named
// file ran a test and all passed. A part that ran none of its files, or whose results can't be read, proves nothing
// either way. A runner Genesis reads no report of yet is still judged by its exit, and its verdict says so (`byExit`).
// A plan item's check and a pass's fix check (passProof.js) judge their runs here, and only here.
import { fixResults, fixVerdict, readTestResults, resultsReader } from "@local/vibe64-genesis/server";

// Genesis's refusals, each saying a run proves nothing at all, whichever side it was: it ran none of its files, its
// results can't be read, or it was a linter's. A verdict with no refusal is against the side asked (red that passed).
const NOTHING_PROVEN = Object.freeze(["no_named_test_ran", "results_unreadable", "not_a_test_runner"]);
// A runner of the project's own (a `## Test files` entry listed with its options): its results are read as the table
// runner its entry's `results like` names (namedFilesPlan's `results`). Without that declaration it is judged by its
// exit, as a runner with no reader is, and its verdict says so by name (`notes`): a Stack written before `results like`
// existed keeps its checks until it declares one (F44 rollout, 27 Dec 2026).
const OWN_RUNNER = "the project's own runner";

/** The parts of a run's answer as it was asked (runNamed's), each with its files, runner and output. */
const partsOf = (answer) => (Array.isArray(answer?.parts) && answer.parts.length > 0 ? answer.parts : [answer]);

/**
 * One part's verdict: its files the records vouch for (`vouched`: answered from a stored pass, or not rerun because only
 * what failed ran) are not this run's to prove; the others are read from its output.
 */
function partVerdict(part, want) {
  const vouched = new Set(Array.isArray(part?.vouched) ? part.vouched : []);
  const files = (Array.isArray(part?.files) ? part.files : []).filter((file) => !vouched.has(file));
  if (files.length === 0) return null;
  const runner = String(part.runner || "");
  // A red run whose listing failed because a named file can't load (runNamed's `loadFailed`, F67): each such file's
  // load is its failed test, as vitest reports a file that fails to load.
  if (Array.isArray(part.loadFailed) && part.loadFailed.length > 0) {
    const tests = part.loadFailed.map(({ file }) => ({ file, name: "(the file failed to load)", outcome: "failed" }));
    const verdict = fixVerdict({ want, files, results: { known: true, tests }, runner });
    return verdict.ok || verdict.refusal ? verdict : { ok: false, refusal: { code: `not_${want}`, reason: verdict.reason } };
  }
  // A table runner Genesis reads no per-test report of yet (pytest, go test, …) is judged by its exit, as every runner
  // was before: `byExit` says so on the verdict. Each reader Genesis adds (testFileResults.js's RESULTS_READERS) moves
  // its runner to its tests; a linter is never judged by its exit.
  if (!resultsReader(runner)) {
    const ok = Number.isInteger(part.exit) && (want === "red" ? part.exit !== 0 : part.exit === 0);
    const against = { code: `not_${want}`, reason: `${part.command} exited ${part.exit}` };
    const note = runner === OWN_RUNNER ? { note: `${part.label || "its part"} declares no results like: judged by its exit code` } : {};
    return ok ? { ok, byExit: true, ...note } : { ok, byExit: true, ...note, refusal: against };
  }
  const results = readTestResults({ runner, output: part.output, files, cwd: part.cwd || "", reportText: part.report });
  const verdict = fixVerdict({ want, files, results, runner });
  // A verdict against the side asked says why at its top; kept as a refusal of its own kind, which proves the run.
  if (verdict.ok || verdict.refusal) return verdict;
  return { ok: false, refusal: { code: `not_${want}`, reason: verdict.reason || `its tests aren't ${want}` } };
}

/**
 * The verdict of a run's answer for the side it was asked as: `{ ok, refusal?: { code, reason }, proven }`, `proven`
 * false when the run proves nothing (NOTHING_PROVEN). Red holds when one part's tests ran and failed, every part having
 * run some of its own; green when every part's did and all passed. A run every file of which the records vouch for (a
 * green run answered from a stored pass) holds as green; red is never vouched for (checkRunnerRecords.js).
 * @param {object} answer a run's answer (runNamed's): one part's, or several in `parts`
 * @param {"red" | "green"} want
 * @returns {{ ok: boolean, proven: boolean, refusal?: { code: string, reason: string }, byExit?: true, notes?: string[] }}
 *   `byExit`: a part's runner has no per-test reader yet, so its exit judged it (partVerdict); `notes`: each part of the
 *   project's own runner judged so because its entry declares no `results like`
 */
function judgeRun(answer, want) {
  const verdicts = partsOf(answer).map((part) => partVerdict(part, want)).filter(Boolean);
  const judged = judgeParts(verdicts, want);
  if (!verdicts.some((verdict) => verdict.byExit)) return judged;
  const notes = [...new Set(verdicts.map((verdict) => verdict.note).filter(Boolean))];
  return { ...judged, byExit: true, ...(notes.length ? { notes } : {}) };
}

/** The parts' verdicts as the run's (judgeRun). */
function judgeParts(verdicts, want) {
  const unproven = verdicts.find((verdict) => !verdict.ok && NOTHING_PROVEN.includes(verdict.refusal?.code));
  if (unproven) return { ok: false, proven: false, refusal: unproven.refusal };
  if (verdicts.length === 0) {
    return want === "green" ? { ok: true, proven: true }
      : { ok: false, proven: false, refusal: { code: "no_named_test_ran", reason: "the run before the change ran none of its files" } };
  }
  const against = verdicts.find((verdict) => !verdict.ok);
  if (want === "green") return against ? { ok: false, proven: true, refusal: against.refusal } : { ok: true, proven: true };
  return verdicts.some((verdict) => verdict.ok) ? { ok: true, proven: true } : { ok: false, proven: true, refusal: against.refusal };
}

/**
 * A run's per-test results as Genesis's `--results` takes them (the pass contract's addendum 1), summed over its parts,
 * each read as judgeRun reads it: `{ runner, passed, failed, skipped, failing, tests }`, `runner` each part's, joined.
 * Null when a part's tests can't be read one by one (a runner with no reader, a report that can't be parsed): a proof
 * that needs them gives no counts guessed from an exit.
 * @param {object} answer a run's answer (runNamed's)
 */
function runResults(answer) {
  const sum = { runners: [], passed: 0, failed: 0, skipped: 0, failing: [], tests: [] };
  for (const part of partsOf(answer)) {
    const files = Array.isArray(part?.files) ? part.files : [];
    const runner = String(part?.runner || "");
    if (!files.length) continue;
    if (!resultsReader(runner)) return null;
    const read = fixResults({ files, results: readTestResults({ runner, output: part.output, files, cwd: part.cwd || "", reportText: part.report }) });
    if (!read) return null;
    if (!sum.runners.includes(runner)) sum.runners.push(runner);
    for (const count of ["passed", "failed", "skipped"]) sum[count] += read[count];
    sum.failing.push(...read.failing);
    sum.tests.push(...read.tests);
  }
  if (!sum.runners.length) return null;
  const { runners, ...counts } = sum;
  return { runner: runners.join(", "), ...counts, tests: [...new Set(counts.tests)].sort() };
}

export { judgeRun, partsOf, runResults };
