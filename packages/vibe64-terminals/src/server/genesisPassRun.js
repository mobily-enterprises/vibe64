// Vibe64's one way to a pass's state: Genesis owns the pass procedure, its run, ledger, ticks, findings, steps and queue
// (the Genesis ↔ Vibe64 pass contract, 26 Dec 2026, which took passes out of plans), and Vibe64 only hosts it. Each call
// is one `genesis pass …` command line, run in the editor's own process (runGenesisInEditor), in the session's source
// with `--state-dir` set to the session's editor-private pass folder (beside its trusted records, which its AI,
// commands and Preview can't reach, so the AI never writes the state it is judged by) and `--json`, answered with
// Genesis's JSON as it is. Genesis refuses with exit 2 and its `PASS_…` answer, which becomes a 409 carrying that
// code; any other exit is a failure (GenesisPassFailure) carrying what Genesis said. There is no second copy of the
// state here: what the Passes page, `vibe64-helper pass` and the pass driver show is Genesis's `status`. The host's
// variables (GENESIS_PASS_HOST_ENV) make Genesis's prompts and refusals name `vibe64-helper pass`, the AI's command,
// and leave the host's own steps to it.
import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { GENESIS_PASS_HOST_ENV, runGenesisPass } from "@local/vibe64-genesis/server";
import { runGenesisPassFinish } from "@local/vibe64-genesis/server/passFinish";
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { withSessionSpeaker } from "./sessionCommitIdentityRecord.js";

// The words Genesis's pass commands start with: `genesis pass` today, which may later move under `genesis passes`.
const GENESIS_PASS_WORDS = Object.freeze(["pass"]);
// The session's pass state, in its ledgers' folder (passLedgerDirectory): `<pass>/run/`, `<pass>/done/<runId>/`, `queue.json`.
const PASS_STATE_FOLDER = "passes";
// Who Vibe64's own submissions are recorded as, and the person's own decisions on the Passes page.
const BY_VIBE64 = "host:vibe64";
const BY = Object.freeze([BY_VIBE64, "person"]);
// Who reports a pass's `verified` when it finished on its focused tests, with no whole Verification (passFinalCheck.js).
const BY_FOCUSED_TESTS = "host:focused-tests-only";
const VERIFIED_BY = Object.freeze([BY_VIBE64, BY_FOCUSED_TESTS]);
const STEPS = Object.freeze(["fixed", "reviewed", "verified"]);
const QUEUE_SCOPES = Object.freeze(["whole", "since-last"]);
const VERIFY = Object.freeze(["each", "end"]);
// A finding's kinds of fix (the pass contract's addendum 1, Genesis 1.11.2): a coverage fix names its break, a patch.
const FIX_KINDS = Object.freeze(["behaviour", "coverage", "harness"]);
const DEFAULT_FIX_KIND = "behaviour";
const REFUSED_EXIT = 2;
// A pass's id as Genesis names its passes (security-pass, deslop): a pass goes to Genesis as an operand before `--`, so
// one that could start with a dash (`--project-root=/`) would be read as an option (security pass, 26 Dec 2026).
const PASS_ID = /^[a-z][a-z0-9-]{0,40}$/u;

function inputError(message) {
  return new AppError(400, message, { code: "vibe64_genesis_pass_input_invalid" });
}

/**
 * The refusal Genesis answered with exit 2: its `code` and `message`, a 409, and its whole answer as `details`, such as
 * `missing` of PASS_STEPS_MISSING. A refusal that carries what a command Genesis ran said (its `stderr`, as a record
 * commit's PASS_RECORD_COMMIT_FAILED does) says it too, so the person reads Git's own words, never only its exit status.
 * @param {{ code?: string, message?: string, command?: string, stderr?: string }} answer
 */
function genesisPassRefusal(answer) {
  const message = String(answer.message || "Genesis refused the pass command.");
  const said = typeof answer.stderr === "string" ? answer.stderr.trim() : "";
  const shown = said ? `${message} ${answer.command ? `${answer.command} said` : "It said"}: ${said}` : message;
  return new AppError(409, shown, { code: String(answer.code), details: answer });
}

/** A pass command that failed rather than refused: how it ended, and what Genesis said on stderr. */
class GenesisPassFailure extends Error {
  /** @param {string[]} words @param {{ exitCode?: number | null, stderr?: string }} result @param {string} reason */
  constructor(words, { exitCode = null, stderr = "" }, reason) {
    const said = String(stderr).trim();
    super(`genesis ${words.join(" ")} failed (${reason}${said ? `): ${said}` : ")"}`);
    this.name = "GenesisPassFailure";
    this.code = "vibe64_genesis_pass_failed";
    this.exitCode = exitCode;
    this.stderr = String(stderr);
  }
}

function parsedObject(text) {
  try {
    const value = JSON.parse(String(text));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function listOf(values, what) {
  const list = Array.isArray(values) ? values.map(String) : [];
  if (!list.length || list.some((value) => !value)) throw inputError(`A pass command needs the ${what} it is about.`);
  return list;
}
const filesOf = (files) => listOf(files, "files");

/** A pass id, refused unless it is one Genesis could name, so no operand before `--` is ever read as an option. */
function passOf(pass) {
  const id = String(pass ?? "");
  if (!PASS_ID.test(id)) throw inputError(`${JSON.stringify(id)} is not a pass: a pass is named as Genesis names it, such as security-pass.`);
  return id;
}

/** A finding's number, the other operand that goes before `--`: a positive whole number. */
function findingOf(n) {
  const number = Number(n);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw inputError(`A finding is named by its number, not ${JSON.stringify(n)}.`);
  }
  return String(number);
}

function byOf(by) {
  if (!BY.includes(by)) throw inputError(`A pass change is recorded as ${BY.join(" or ")}, not ${JSON.stringify(by)}.`);
  return ["--by", by];
}

function scopeFlags(scope) {
  if (scope?.kind === "whole") return ["--whole"];
  if (scope?.kind === "since-last") return ["--since-last"];
  if (scope?.kind === "since" && scope.since) return ["--since", String(scope.since)];
  throw inputError("A pass's scope is whole, since or since-last.");
}

// A text the AI or the person wrote goes as `--name=value`, so one that starts with a dash is the value: Genesis's option
// parser refuses `--reason -x` as ambiguous.
const textOption = (name, value) => `--${name}=${String(value ?? "")}`;
const requestFlags = (request) => request ? [textOption("request", request)] : [];

/**
 * A fix's kind and break as Genesis's `fix add` takes them: none for a fix of no kind named (Genesis reads it as
 * behaviour), `--kind=<kind>`, and for a coverage fix `--break=<patch>`, an absolute path Vibe64 gives, never one
 * read against wherever the editor runs.
 */
function fixKindFlags(kind, breakPatch) {
  if (kind === undefined || kind === "") {
    if (breakPatch) throw inputError("A break goes only with a coverage fix.");
    return [];
  }
  if (!FIX_KINDS.includes(kind)) throw inputError(`A fix is ${FIX_KINDS.join(", ").replace(/, (?=[^,]*$)/u, " or ")}, not ${JSON.stringify(kind)}.`);
  if ((kind === "coverage") !== Boolean(breakPatch)) throw inputError("A coverage fix, and only a coverage fix, names its break.");
  if (breakPatch && !path.isAbsolute(String(breakPatch))) throw inputError("A coverage fix's break goes to Genesis as an absolute path.");
  return [textOption("kind", kind), ...(breakPatch ? [textOption("break", breakPatch)] : [])];
}

function stepFlags({ step, through, head, tree, exit, ref, checkpoint, by = BY_VIBE64 }) {
  if (!STEPS.includes(step)) throw inputError(`Vibe64 writes the steps ${STEPS.join(", ").replace(/, (?=[^,]*$)/u, " or ")}.`);
  if (step === "reviewed") {
    if (!through) throw inputError("A review is written through a commit: the session's HEAD.");
    return [step, "--through", String(through)];
  }
  if (step !== "verified") return [step];
  // A checkpoint is a mark of its own, which Genesis takes with none of a verification's evidence.
  if (checkpoint) return [step, "--checkpoint"];
  if (!VERIFIED_BY.includes(by)) throw inputError(`A verification is reported as ${VERIFIED_BY.join(" or ")}, not ${JSON.stringify(by)}.`);
  return [step, "--head", String(head), "--tree", String(tree), "--exit", String(exit), "--ref", String(ref), "--by", by];
}

/**
 * Runs a pass command line in the editor's own process through Genesis's library (vibe64-genesis runGenesisPass), so it
 * reaches the session's editor-private pass state, which only the editor's account can open: on a managed host the
 * `genesis` command run through the execution helper, as the daemon, was refused there with EACCES (26 Dec 2026).
 * Genesis's Git commands still go through the command spawner, as every Genesis operation's do. A finish (`commits`)
 * leaves the record as it found it when it fails (vibe64-genesis runGenesisPassFinish).
 * @param {{ sourceRoot: string, args: string[], commits?: boolean }} run
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
function runGenesisInEditor({ sourceRoot, args, commits = false }) {
  if (commits) return runGenesisPassFinish({ projectRoot: sourceRoot, args });
  return runGenesisPass({ projectRoot: sourceRoot, args });
}

/**
 * The session's pass state through Genesis's pass commands. Each method takes the session's plan context with its
 * source and loaded session record (`{ runtime: { store }, session: { sessionId, metadata }, sourceRoot }`) and
 * resolves to Genesis's JSON answer, or rejects with a refusal (genesisPassRefusal) or a failure. Each runs as the
 * session's work, so a commit it makes (a finish's record, and a Master pass's at a queue's end) names the speaker
 * that record holds (sessionCommitIdentityRecord.js).
 * @param {{ runGenesis?: (run: { sourceRoot: string, args: string[], env: Record<string, string>, stateDir: string,
 *   commits: boolean }) => Promise<{ exitCode: number, stdout: string, stderr: string }> }} [dependencies] runGenesis: how
 *   Genesis runs (its library in the editor's process unless a test stands in for it)
 */
function createGenesisPassRun({ runGenesis = runGenesisInEditor } = {}) {
  /** The session's editor-private pass state folder, never in its source. @param {object} context */
  const stateDir = (context) => path.join(passLedgerDirectory(context), PASS_STATE_FOLDER);

  // Files (or a finding's summary) go last, after `--`, so a path that starts with a dash is never read as an option.
  async function run(context, words, files = [], { commits = false } = {}) {
    const sourceRoot = String(context?.sourceRoot || "");
    if (!path.isAbsolute(sourceRoot)) throw inputError("A pass command runs in the session's source, an absolute path.");
    const dir = stateDir(context);
    const args = [...GENESIS_PASS_WORDS, ...words, "--state-dir", dir, "--json", ...(files.length ? ["--", ...files] : [])];
    const result = await withSessionSpeaker(context.session, () =>
      runGenesis({ sourceRoot, args, env: { ...GENESIS_PASS_HOST_ENV }, stateDir: dir, commits }));
    const answer = parsedObject(result?.stdout);
    const shown = [...GENESIS_PASS_WORDS, ...words.slice(0, words[0] === "fix" || words[0] === "queue" ? 2 : 1)];
    if (result?.exitCode === REFUSED_EXIT && answer?.code) throw genesisPassRefusal(answer);
    if (result?.exitCode !== 0) throw new GenesisPassFailure(shown, result || {}, `exit ${result?.exitCode ?? "unknown"}`);
    if (!answer) throw new GenesisPassFailure(shown, result, "its answer was no JSON object");
    return answer;
  }

  const commands = {
    start: (context, { pass, scope, request } = {}) =>
      run(context, ["start", passOf(pass), ...scopeFlags(scope), ...requestFlags(request)]),
    status: (context, { pass } = {}) => run(context, ["status", ...(pass ? [passOf(pass)] : [])]),
    tick: (context, { files, by } = {}) => run(context, ["tick", ...byOf(by)], filesOf(files)),
    add: (context, { files, by } = {}) => run(context, ["add", ...byOf(by)], filesOf(files)),
    leaveOut: (context, { files, reason, by } = {}) =>
      run(context, ["leave-out", textOption("reason", reason), ...byOf(by)], filesOf(files)),
    // The summary is the command's one operand, after `--` as files are, so one that starts with a dash is the summary.
    fixAdd: (context, { summary, tests, files = [], kind, breakPatch } = {}) => run(context, [
      "fix", "add", ...filesOf(tests).map((file) => textOption("test", file)),
      ...(files.length ? filesOf(files).map((file) => textOption("file", file)) : []),
      ...fixKindFlags(kind, breakPatch)
    ], [String(summary || "")]),
    // `results`: the runs' per-test results (the contract's addendum 1), which a coverage or harness fix needs.
    fixCheck: (context, { n, commit, red, green, results } = {}) => run(context, [
      "fix", "check", findingOf(n), "--commit", String(commit), "--red-exit", String(red?.exit), "--red-ref", String(red?.ref),
      "--green-exit", String(green?.exit), "--green-ref", String(green?.ref), "--by", BY_VIBE64,
      ...(results ? [textOption("results", JSON.stringify(results))] : [])
    ]),
    fixDismiss: (context, { n, reason } = {}) => run(context, ["fix", "dismiss", findingOf(n), textOption("reason", reason)]),
    step: (context, input = {}) => run(context, ["step", ...stepFlags(input)]),
    finish: (context, { next = true } = {}) => run(context, ["finish", ...(next ? [] : ["--no-next"])], [], { commits: true }),
    abandon: (context, { pass, reason } = {}) => run(context, ["abandon", passOf(pass), textOption("reason", reason)]),
    queueAdd: (context, { passes, scope, verify = "each", request } = {}) => {
      if (!QUEUE_SCOPES.includes(scope)) throw inputError("A queue runs its passes over the whole source or since-last.");
      if (!VERIFY.includes(verify)) throw inputError("A queue verifies after each pass or at its end.");
      return run(context, ["queue", "add", ...listOf(passes, "passes").map(passOf), `--${scope}`, "--verify", verify, ...requestFlags(request)]);
    },
    queueNext: (context) => run(context, ["queue", "next"]),
    queue: (context) => run(context, ["queue"])
  };
  // Every command answers by its promise, an input it refuses included.
  const asynchronous = Object.fromEntries(Object.entries(commands).map(([name, command]) =>
    [name, async (context, input) => command(context, input)]));
  return Object.freeze({
    stateDir,
    ...asynchronous
  });
}

export {
  BY_FOCUSED_TESTS,
  BY_VIBE64,
  DEFAULT_FIX_KIND,
  FIX_KINDS,
  GENESIS_PASS_WORDS,
  GenesisPassFailure,
  PASS_STATE_FOLDER,
  createGenesisPassRun,
  genesisPassRefusal,
  runGenesisInEditor
};
