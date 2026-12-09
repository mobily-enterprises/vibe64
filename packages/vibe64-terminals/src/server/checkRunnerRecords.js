// Vibe64's own plan checks meet the project's check records (checkRecords.js) as a host's agent checks do through the
// check policy: an item's run, the plan's final check and its quick check each answer a pass of exactly what they check
// and run nothing, and each run is recorded. An item's run on the session's tree whose last run failed runs only the
// files that failed, through the host's runner as ever (runNamedFiles takes files); a run before an item's change
// (in check-copies/) and the plan's final check never run only what failed. Where a run's answer carries the end of its
// output, Vibe64 reads the files that failed from it with its own runner knowledge (testFileFailures.js), never a
// guess. The host's runner is wrapped once, where Vibe64 receives it, so a plan's code asks it as before. A record that
// can't be read or written never stops a check: the check runs, as it would with no records.
import path from "node:path";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { failedOnly, namedFilesPlan } from "@local/vibe64-genesis/server";
import { keyOf, sameFile } from "./checkRecords.js";
import { readStackChecks } from "./planItemChecks.js";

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
    if (before?.answer) return passAnswer(before.answer);
    const failed = before?.narrow ? files.filter((file) => before.narrow.files.some((name) => sameFile(file, name))) : [];
    const narrowed = failed.length > 0 && failed.length < files.length ? before.narrow : null;
    // The failed files alone, planned as the plan plans a run of files (planItemChecks.js's plannedRuns).
    const replanned = narrowed && namedFilesPlan({ argv: command, files: failed, scripts, listWith: testFiles?.listWith || null });
    const asked = replanned && !replanned.refusal
      ? { ...request, files: failed, runArgv: replanned.runArgv, listArgv: replanned.listArgv }
      : request;
    const answer = withFailedFiles(await runner.runNamedFiles(asked), { runnerCommand: command, scripts, cwd, asked: check.argv });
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
    const answered = {};
    const keys = {};
    for (const { label, argv } of entries) {
      const before = await quiet(records.consult({ session: request.session, argv, cwd: source, treeRoot: source }));
      keys[label] = before?.key;
      if (before?.answer) answered[label] = passAnswer(before.answer);
    }
    const answer = await runner.runWhole({ ...request, answered });
    // Every part that ran to its exit is recorded, also when the check stopped or couldn't go on after it (its answer a
    // refusal with the parts finished so far), so Retry on the same inputs goes on where it stopped (E79).
    const parts = [];
    for (const part of answer?.parts || []) {
      const entry = entries.find((candidate) => candidate.label === part.label);
      // A part answered from its pass is that pass, recorded already; one the host didn't run whole is no run of it.
      if (!entry || answered[part.label]) {
        parts.push(part);
        continue;
      }
      const testFiles = (declared.testFiles || []).find((candidate) => candidate.label === part.label);
      const runnerCommand = testFiles?.argv || entry.argv;
      parts.push(withFailedFiles(part, { runnerCommand, scripts: declared.scripts || {}, cwd: source, asked: entry.argv }));
      if (!Number.isInteger(part.exit)) continue;
      // Its record keeps no failures to narrow a later check by: a final check's parts run with the host's failure cap,
      // which may have stopped them before their other tests ran.
      await quiet(records.record({ session: request.session, argv: entry.argv, cwd: source, treeRoot: source, key: keys[part.label] }, {
        command: part.command,
        counts: part.counts,
        exit: part.exit,
        runId: part.runId
      }));
    }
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
