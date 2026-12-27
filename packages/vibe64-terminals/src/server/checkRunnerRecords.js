// Vibe64's own plan checks meet the project's check records (checkRecords.js) as a host's agent checks do through the
// check policy: an item's run, the plan's final check and its quick check each answer a pass of exactly what they check
// and run nothing (never a run before a change, which always runs), and each run is recorded. An item's run on the
// session's tree whose last run failed runs only the files that failed, through the host's runner as ever
// (runNamedFiles takes files); a run before an item's change (in check-copies/) never runs only what failed. The plan's
// final check gives the host the parts to run only what failed (`narrowed`, by label: the failing files and the line
// that says so, consultWhole) beside the parts it answers, passed or carried over (`answered`); a pass of a part's
// failing files completes the part. A failed part keeps its failures for the agent's next check of it, and the tree's
// contents for the next final check. Where a run's answer carries the end of its output, Vibe64 reads the files that
// failed from it with its own runner knowledge (testFileFailures.js), never a guess. The host's runner is wrapped once,
// where Vibe64 receives it, so a plan's code asks it as before. A record that can't be read or written never stops a
// check: the check runs, as it would with no records.
import path from "node:path";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { failedOnly, namedFilesPlan } from "@local/vibe64-genesis/server";
import { keyOf, sameFile } from "./checkRecords.js";
import { readStackChecks } from "./planItemChecks.js";

// The final check's failure limit, as the host check runner contract has it: each part's runner gets it, and no part
// starts once the parts so far reach it. A part's failures at it may be only those before its runner stopped.
const FINAL_CHECK_FAILURE_LIMIT = 20;
// What answers a run from its pass, as the host's runner answers a run.
const passAnswer = (pass) => ({ command: pass.command, counts: pass.counts ?? null, exit: 0, runId: pass.runId, failedFiles: [] });
const quiet = (promise) => Promise.resolve(promise).catch(() => null);
const sameArgv = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
  && a.every((word, index) => String(word) === String(b[index]));
// The command a host's answer names, `vibe64-helper check -- <argv>`, as the argv it ran: for a host that gives no argv.
const argvOf = (command) => {
  const words = String(command || "").split(" ");
  const at = words.indexOf("--");
  return at >= 0 ? words.slice(at + 1) : [];
};

/**
 * A run's answer with the files that failed as Vibe64 reads them from its output (`[]` when its runner's report names
 * none it can trust); an answer without output keeps the host's own.
 */
function withFailedFiles(answer, { runnerCommand, scripts, cwd, asked }) {
  if (typeof answer?.output !== "string" || !Number.isInteger(answer.exit)) return answer;
  const failing = failedOnly({ argv: runnerCommand, scripts, output: answer.output, cwd, exit: answer.exit, asked });
  return { ...answer, failedFiles: failing?.files || [] };
}

/**
 * The host's check runner, its plan runs answered from passes and recorded.
 * @param {import("./types.js").CheckRunner | null} runner
 * @param {{ records: ReturnType<typeof import("./checkRecords.js").createCheckRecords>,
 *   stack?: (sourceRoot: string) => Promise<{ verification: { label: string, argv: string[] }[], testFiles?: object[],
 *   scripts?: Record<string, string> }> }} dependencies
 */
function createRecordedCheckRunner(runner, { records, stack = readStackChecks }) {
  if (!runner) return runner;

  async function runNamedFiles(request) {
    const { session, label, files, cwd } = request;
    const source = sessionSourcePath(session);
    const declared = await quiet(stack(source));
    const entry = declared?.verification?.find((candidate) => candidate.label === label);
    if (!entry) return runner.runNamedFiles(request);
    const testFiles = (declared.testFiles || []).find((candidate) => candidate.label === label);
    const command = testFiles?.argv || entry.argv;
    const scripts = declared.scripts || {};
    const check = { session, argv: [...entry.argv, "--", ...files], cwd, treeRoot: cwd };
    // An item's run on the session's tree may run only what failed; its run before the change never does.
    const narrowable = path.resolve(cwd) === path.resolve(source);
    const before = await quiet(records.consult({ ...check, narrowable, command, files }));
    // A run before the change (`red`: an item's, or a pass's fix check's) is never answered by a stored pass: its pass is
    // the failure its check refuses, and only a run of it now says whether it still passes (F18b, 26 Dec 2026: a red run
    // on a fix's parent that once passed answered every retry of the fix check at once, and no run of it showed). Nor is
    // a fix proof's run (`proof`, passProof.js): only a run now, read test by test, proves a fix (F44). A pass that
    // answers says its files are the records' to vouch for (`vouched`), so its verdict reads no output (runVerdict.js).
    if (before?.answer && request.red !== true && request.proof !== true) return { ...passAnswer(before.answer), vouched: [...files] };
    const failed = before?.narrow ? files.filter((file) => before.narrow.files.some((name) => sameFile(file, name))) : [];
    const narrowed = failed.length > 0 && failed.length < files.length ? before.narrow : null;
    // The failed files alone, planned as the plan plans a run of files (planItemChecks.js's plannedRuns).
    const replanned = narrowed && namedFilesPlan({
      argv: command, files: failed, scripts, listWith: testFiles?.listWith || null, resultsLike: testFiles?.resultsLike || null
    });
    const resultsArgv = replanned?.resultsArgv ? { resultsArgv: replanned.resultsArgv } : {};
    const asked = replanned && !replanned.refusal
      ? { ...request, files: failed, runArgv: replanned.runArgv, listArgv: replanned.listArgv, ...resultsArgv }
      : request;
    const ran = withFailedFiles(await runner.runNamedFiles(asked), { runnerCommand: command, scripts, cwd, asked: check.argv });
    // The files only what failed left out: their pass is the records', vouched for as a stored pass's are.
    const narrowedAway = asked !== request && ran && !ran.refusal;
    const answer = narrowedAway ? { ...ran, vouched: files.filter((file) => !asked.files.includes(file)) } : ran;
    if (!answer?.refusal && Number.isInteger(answer?.exit)) {
      await quiet(records.record({ ...check, key: before?.key }, {
        command: answer.command,
        counts: answer.counts,
        exit: answer.exit,
        runId: answer.runId,
        output: answer.output,
        runnerCommand: command,
        narrowed: asked === request ? null : narrowed
      }));
    }
    return answer;
  }

  async function runWhole(request) {
    const source = sessionSourcePath(request.session);
    const declared = await quiet(stack(source));
    const entries = declared?.verification || [];
    const testFilesRunner = (label) => (declared?.testFiles || []).find((candidate) => candidate.label === label)?.argv;
    // Each part's pass, carried pass or run of only what failed (checkRecords.js consultWhole); none when the records
    // can't be read: then every part runs whole.
    const declaredParts = entries.map(({ label, argv }) => ({ label, argv, command: testFilesRunner(label) || argv }));
    const before = await quiet(records.consultWhole({ session: request.session, cwd: source, treeRoot: source }, declaredParts)) || {};
    const answered = {};
    const narrowed = {};
    for (const { label } of entries) {
      if (before[label]?.answer) {
        answered[label] = passAnswer(before[label].answer);
      } else if (before[label]?.narrow) {
        const { files, line, shards } = before[label].narrow;
        // A sharded part's failed shards (`shards`: { n, failed }), which the host reruns alone, each as it ran.
        narrowed[label] = { files, line, ...(shards ? { shards } : {}) };
      }
    }
    // Each part that ran to its exit is recorded as the host finishes it (`onPartEnd`), so a Retry right after Stop
    // answers the parts finished so far even while the stopped one is still being torn down (E79); a part the host
    // answers only at the end (in `parts`, also beside a stop's refusal) is recorded then.
    const recorded = new Map();
    const entryOf = (part) => (answered[part?.label] ? null : entries.find((candidate) => candidate.label === part?.label));
    const recordPart = (part) => {
      const entry = entryOf(part);
      // A part answered from its pass is that pass, recorded already; one the host didn't run to its exit is no run. Each
      // part runs once in a final check: given again (in `parts`), it is the run recorded already.
      if (!entry || !Number.isInteger(part.exit) || recorded.has(part.label)) return recorded.get(part?.label);
      const check = { session: request.session, argv: entry.argv, cwd: source, treeRoot: source, key: before[part.label]?.key };
      // A part given only what failed that a host ran whole all the same (it ignores `narrowed`) is a whole run.
      const ran = Array.isArray(part.argv) ? part.argv.map(String) : argvOf(part.command);
      const narrow = narrowed[part.label] && ran.length > 0 && !sameArgv(ran, entry.argv) ? before[part.label].narrow : null;
      const kept = quiet(records.record(check, {
        command: part.command,
        counts: part.counts,
        exit: part.exit,
        runId: part.runId,
        output: part.output,
        runnerCommand: testFilesRunner(part.label) || entry.argv,
        failureCap: FINAL_CHECK_FAILURE_LIMIT,
        narrowed: narrow,
        ...(Array.isArray(part.shards) ? { shards: part.shards } : {}),
        keepsTree: true
      }));
      recorded.set(part.label, kept);
      return kept;
    };
    const answer = await runner.runWhole({ ...request, answered, narrowed, onPartEnd: recordPart });
    const parts = [];
    for (const part of answer?.parts || []) {
      await recordPart(part);
      const entry = entryOf(part);
      parts.push(entry ? withFailedFiles(part, {
        runnerCommand: testFilesRunner(part.label) || entry.argv, scripts: declared?.scripts || {}, cwd: source, asked: entry.argv
      }) : part);
    }
    await Promise.all(recorded.values());
    return answer?.parts ? { ...answer, parts } : answer;
  }

  async function runQuickCheck(request) {
    const { session } = request;
    const source = sessionSourcePath(session);
    // The quick check as its last run in this checkout ran it, kept in the records: a pass of it answers it.
    const known = await quiet(records.lastQuick(source));
    const before = known ? await quiet(records.consult({ session, argv: known.argv, cwd: source, treeRoot: source })) : null;
    if (before?.answer) {
      const answer = passAnswer(before.answer);
      return { ...answer, parts: [{ label: known.label, ...answer }] };
    }
    // What it checks as it starts, for the key of a run whose command only the host knows until it answers.
    const start = await quiet(records.inputsOf({ session, argv: [], cwd: source, treeRoot: source }));
    const answer = await runner.runQuickCheck(request);
    const part = answer?.parts?.length === 1 ? answer.parts[0] : null;
    const argv = Array.isArray(part?.argv) ? part.argv.map(String) : argvOf(part?.command);
    if (part && argv.length > 0 && Number.isInteger(part.exit)) {
      const key = known && sameArgv(known.argv, argv) ? before?.key
        : start && keyOf({ argv, folder: start.folder, tree: start.tree, values: start.values });
      await quiet(records.record({ session, argv, cwd: source, treeRoot: source, key: key || null }, {
        command: part.command, counts: part.counts, exit: part.exit, runId: part.runId, quick: { label: part.label }
      }));
    }
    return answer;
  }

  return Object.freeze({
    ...runner,
    runNamedFiles,
    runWhole,
    // readable-check: allow method-probe - optional operation: a host's runner may run a quick check before Save
    ...(typeof runner.runQuickCheck === "function" ? { runQuickCheck } : {})
  });
}

export { createRecordedCheckRunner };
