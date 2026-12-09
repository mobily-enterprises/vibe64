// Vibe64's own plan checks meet the project's check records (checkRecords.js) as a host's agent checks do through the
// check policy: an item's run, the plan's final check and its quick check each answer a pass of exactly what they check
// and run nothing, and each run is recorded. An item's run on the session's tree whose last run failed runs only the
// files that failed, through the host's runner as ever (runNamedFiles takes files); a run before an item's change
// (in check-copies/) and the plan's final check never run only what failed. The host's runner is wrapped once, where
// Vibe64 receives it, so a plan's code asks it as before. A record that can't be read or written never stops a check:
// the check runs, as it would with no records.
import path from "node:path";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { namedFilesPlan } from "@local/vibe64-genesis/server";
import { readStackChecks } from "./planItemChecks.js";

// What answers a run from its pass, as the host's runner answers a run.
const passAnswer = (pass) => ({ command: pass.command, counts: pass.counts ?? null, exit: 0, runId: pass.runId, failedFiles: [] });
const quiet = (promise) => Promise.resolve(promise).catch(() => null);
const samePath = (a, b) => path.posix.normalize(String(a)).replace(/^\.\//u, "") === path.posix.normalize(String(b)).replace(/^\.\//u, "");
// The command a host's answer names, `vibe64-helper check -- <argv>`, as the argv it ran.
const argvOf = (command) => {
  const words = String(command || "").split(" ");
  const at = words.indexOf("--");
  return at >= 0 ? words.slice(at + 1) : [];
};

/**
 * The host's check runner, its plan runs answered from passes and recorded.
 * @param {import("./types.js").CheckRunner | null} runner
 * @param {{ records: ReturnType<typeof import("./checkRecords.js").createCheckRecords>,
 *   stack?: (sourceRoot: string) => Promise<{ verification: { label: string, argv: string[] }[], testFiles?: object[] }> }} dependencies
 */
function createRecordedCheckRunner(runner, { records, stack = readStackChecks }) {
  if (!runner) return runner;
  // The quick check's command, as the host last answered it, by the session's source: a pass of it answers it then.
  const quickChecks = new Map();

  async function runNamedFiles(request) {
    const { session, label, files, cwd } = request;
    const source = sessionSourcePath(session);
    const declared = await quiet(stack(source));
    const entry = declared?.verification?.find((candidate) => candidate.label === label);
    if (!entry) return runner.runNamedFiles(request);
    const testFiles = (declared.testFiles || []).find((candidate) => candidate.label === label);
    const command = testFiles?.argv || entry.argv;
    const check = { session, argv: [...entry.argv, "--", ...files], cwd, treeRoot: cwd };
    // An item's run on the session's tree may run only what failed; its run before the change never does.
    const narrowable = path.resolve(cwd) === path.resolve(source);
    const before = await quiet(records.consult({ ...check, narrowable, command, files }));
    if (before?.answer) return passAnswer(before.answer);
    const failed = before?.narrow ? files.filter((file) => before.narrow.files.some((name) => samePath(name, file))) : [];
    const narrowed = failed.length > 0 && failed.length < files.length ? before.narrow : null;
    // The failed files alone, planned as the plan plans a run of files (planItemChecks.js's plannedRuns).
    const replanned = narrowed && namedFilesPlan({
      argv: command,
      files: failed,
      scripts: declared.scripts || {},
      listWith: testFiles?.listWith || null
    });
    const asked = replanned && !replanned.refusal
      ? { ...request, files: failed, runArgv: replanned.runArgv, listArgv: replanned.listArgv }
      : request;
    const answer = await runner.runNamedFiles(asked);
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
    const entries = (await quiet(stack(source)))?.verification || [];
    const answered = {};
    const keys = {};
    for (const { label, argv } of entries) {
      const before = await quiet(records.consult({ session: request.session, argv, cwd: source, treeRoot: source }));
      keys[label] = before?.key;
      if (before?.answer) answered[label] = passAnswer(before.answer);
    }
    const answer = await runner.runWhole({ ...request, answered });
    for (const part of answer?.parts || []) {
      const entry = entries.find((candidate) => candidate.label === part.label);
      if (!entry || answered[part.label] || !Number.isInteger(part.exit)) continue;
      await quiet(records.record({ session: request.session, argv: entry.argv, cwd: source, treeRoot: source, key: keys[part.label] }, {
        command: part.command, counts: part.counts, exit: part.exit, runId: part.runId, output: part.output, runnerCommand: entry.argv
      }));
    }
    return answer;
  }

  async function runQuickCheck(request) {
    const source = sessionSourcePath(request.session);
    const known = quickChecks.get(source);
    const check = known ? { session: request.session, argv: known.argv, cwd: source, treeRoot: source } : null;
    const before = check ? await quiet(records.consult(check)) : null;
    if (before?.answer) {
      const answer = passAnswer(before.answer);
      return { ...answer, parts: [{ label: known.label, ...answer }] };
    }
    const answer = await runner.runQuickCheck(request);
    const part = answer?.parts?.length === 1 ? answer.parts[0] : null;
    const argv = argvOf(part?.command);
    if (part && argv.length > 0 && Number.isInteger(part.exit)) {
      quickChecks.set(source, { argv, label: part.label });
      const ran = { session: request.session, argv, cwd: source, treeRoot: source, key: known && samePath(known.argv.join(" "), argv.join(" ")) ? before?.key : undefined };
      await quiet(records.record(ran, { command: part.command, counts: part.counts, exit: part.exit, runId: part.runId }));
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
