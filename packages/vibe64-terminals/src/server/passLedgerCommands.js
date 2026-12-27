// `vibe64-helper pass`: the session's AI's one door to a Genesis pass's state, which Genesis owns and Vibe64 keeps in
// the editor's private state (genesisPassRun.js, `--state-dir`), so the AI reaches it only through these subcommands
// and never writes the state it is judged by. The AI's subcommands are the contract's own: status, tick, add, leave-out
// and fix add, check and dismiss. What only Vibe64 does stays Vibe64's: a tick submits only the files
// Vibe64's read tracker saw an agent of the session receive whole since the run started (passLedgerReads.js), never
// a file the AI names alone; every change the AI asks for goes as `host:vibe64`, so a file it leaves out waits for the
// person's own decision in the chat's Passes; and a fix check's red and green are Vibe64's own runs on the host's check
// runner (passProof.js provePass, each run judged by the tests it ran), whose results Genesis judges. Starting a run and
// its later steps (start, step, review, verify, finish) are Vibe64's to drive: asked for them, the command refuses,
// saying so. Genesis's refusals (PASS_*) reach the AI as they are. The command line is parsed on the server, so every
// refusal of it names what the command takes.
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { isBeneathRefusal, readFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { commitNamed, sourceGit } from "./afterPlanBase.js";
import { AGENT_SESSION_COMMAND_TIMEOUT_MS } from "./agentSessionCommandRun.js";
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { planError } from "./assistantWorkPlanFiles.js";
import { usageError } from "./commandUsageError.js";
import { BY_VIBE64, DEFAULT_FIX_KIND, FIX_KINDS, createGenesisPassRun } from "./genesisPassRun.js";
import { ledgerLineRanges, passLedgerReads } from "./passLedgerReads.js";
import { COVERAGE_ON_HEAD, FIX_HARNESS, FIX_ON_CURRENT_TREE, proveCoverage, proveHarness, provePass } from "./passProof.js";
import { NO_CHECK_RUNNER, SOURCE_UNREAD, commitHolds, loadFailedOf } from "./planItemChecks.js";
import { plural } from "./readCoverage/agentCoverageCommand.js";

// Files a coverage query asks about at once: a project's Data pass ticked its 5,726 files by hand 300 a call (23 Dec 2026).
const TICK_BATCH = 300;
const SHOWN = 50;
// Every change through this command is recorded as Vibe64's (BY_VIBE64, `host:vibe64`), on the AI's behalf. Nothing the
// AI sends records one as the person's (24 Dec 2026, security pass: `pass leave-out --person` wrote "(the person)" for
// any file the AI chose), so a file it leaves out waits for the person; only the person's own Passes actions go
// `--by person`.
const AI_OPERATIONS = Object.freeze(["status", "tick", "add", "leave-out", "fix"]);
const FIX_OPERATIONS = Object.freeze(["add", "check", "dismiss"]);
// Genesis's subcommands that are Vibe64's to drive, never the AI's, each with why.
const VIBE64_RUNS_IT = "Vibe64 runs it itself when the pass reaches it, never the AI";
const VIBE64_OPERATIONS = Object.freeze({
  start: "pass start is Vibe64's: it starts a pass's run itself when the person (or a Master pass) runs the pass, never the AI.",
  step: `pass step is Vibe64's: ${VIBE64_RUNS_IT}. Prove every finding (fix check, or fix dismiss) and Vibe64 writes Fixed.`,
  review: `pass review is Vibe64's: ${VIBE64_RUNS_IT}, with its own Review and Deslop turn after Fixed.`,
  verify: `pass verify is Vibe64's: ${VIBE64_RUNS_IT}, with the Stack's Verification on a test machine.`,
  finish: `pass finish is Vibe64's: ${VIBE64_RUNS_IT}, once every step is proven, and then it saves.`,
  abandon: "pass abandon is the person's: only the person can, with Abandon in the chat's Passes. Tell them why the pass should stop.",
  queue: `pass queue is Vibe64's: ${VIBE64_RUNS_IT} for a Master pass.`
});
// What each subcommand reads besides its words: options with one value, and options with a list of files.
const OPTIONS = Object.freeze({
  status: { values: [], lists: [] },
  tick: { values: [], lists: [] },
  add: { values: [], lists: [] },
  "leave-out": { values: ["--reason"], lists: [] },
  "fix add": { values: ["--kind", "--break"], lists: ["--test", "--file"] },
  "fix check": { values: ["--commit"], lists: [] },
  "fix dismiss": { values: ["--reason"], lists: [] }
});
// Options the AI may know from Genesis's own command, each refused with why it is not the AI's.
const REFUSED_OPTIONS = Object.freeze({
  "--by": ["Vibe64 records who made each change itself: --by is never the AI's.", "vibe64_pass_command_by_refused"],
  "--person": ["Only the person decides as the person, in the chat's Passes: --person is never the AI's.", "vibe64_pass_command_by_refused"],
  "--state-dir": ["Vibe64 keeps the pass's state where only it reaches: --state-dir is never the AI's.", "vibe64_pass_command_state_refused"],
  "--command": ["Vibe64 runs a fix's tests with the Stack's own runner on a test machine: --command is never the AI's.", "vibe64_pass_command_results_refused"]
});
const RUN_RESULT_OPTIONS = Object.freeze(["--red-exit", "--red-ref", "--green-exit", "--green-ref"]);
const PASS_FIELDS = Object.freeze({ operation: "pass", fields: ["args"], required: ["args"] });

const PASS_USAGE = [
  "Usage (the AI's commands):",
  "  vibe64-helper pass status [<pass>]",
  "  vibe64-helper pass tick [<file>...]",
  "  vibe64-helper pass add <file>...",
  "  vibe64-helper pass leave-out <file>... --reason \"<why>\"",
  "  vibe64-helper pass fix add \"<summary>\" --test <file>... [--file <file>...] [--kind behaviour|harness | --kind coverage --break <patch>]",
  "  vibe64-helper pass fix check <n> --commit <sha>",
  "  vibe64-helper pass fix dismiss <n> --reason \"<why>\"",
  "A pass's state is Genesis's, kept by Vibe64 where only this command reaches it; Vibe64 starts each pass's run itself.",
  "status prints the run's step, its counts, up to 50 unread files and its findings. tick ticks the named files (none named: the unread ones",
  "status lists) that Vibe64 saw an agent of this session receive whole since the run started: your word never ticks",
  "a file, so read it first. add puts files of the source on the ledger, unread; leave-out takes unread ones off with",
  "the reason, and each waits for the person, who decides it in the chat's Passes: tell them. fix add records a",
  "finding with the tests that prove its fix; fix check runs those tests on a test machine on the session's HEAD (its",
  "commits only: refused while a tracked file is changed), passing there and failing there with the fix commit's",
  "changes to every other file reverted; when those don't revert cleanly on HEAD, failing on the fix's parent with",
  "HEAD's tests, and says so. It gives Genesis both runs; fix dismiss drops a finding, saying why.",
  "A fix's --kind is behaviour (the default: the code was wrong and its test shows it), coverage (the code was right but",
  "no test covered it: --break names a patch, git diff output from the source's root, that breaks the code the new tests",
  "protect and touches none of them) or harness (the tests themselves were wrong or slow: same tests, nothing more skipped).",
  "A fix to test code that a guard test (one that reads the test sources) catches is a behaviour fix naming the guard as",
  "its --test: when the fix changes none of its tests, every file it changed, test files too, is reverted for the red run.",
  "fix check proves a coverage fix on HEAD: its tests fail with the recorded break laid on and pass without it; a break",
  "that touches one of its tests, or no longer applies to HEAD, is refused before any run: record a new break. It proves a harness",
  "fix when its tests pass on the fix's parent and on HEAD, the same tests, no more skipped.",
  "Vibe64 starts the run and runs its later steps itself (start, step, review, verify, finish): you never run them.",
  "Paths are from the source's root."
].join("\n");

/** A path from the source's root as the ledger lists it; one outside the source is refused. */
function ledgerPath(file) {
  const name = path.posix.normalize(String(file || ""));
  if (!name || name === "." || path.posix.isAbsolute(name) || name === ".." || name.startsWith("../")) {
    throw usageError(`${file} is not a path inside the source: give paths from the source's root.`, "vibe64_pass_command_path_invalid");
  }
  return name;
}

/**
 * Paths from the source's root as a ledger lists them, each once; one outside the source is refused.
 * @param {string[]} files
 */
const ledgerPaths = (files) => [...new Set((files || []).map(ledgerPath))];

const noRun = () => planError("No pass is running in this session: Vibe64 starts one when the person runs a pass.", "vibe64_pass_run_none");

/**
 * The open run's unread ledger lines as status lists them, each with the ranges a since-run reads when status gives
 * them (`{ path, info }` or `{ path, ranges }`); a bare path is read whole.
 * @param {{ ledger?: { unread?: Array<string | { path: string, info?: string, ranges?: string }> } }} status
 */
function unreadLines(status) {
  return (status.ledger?.unread || []).map((entry) => (typeof entry === "string"
    ? { path: entry, ranges: null }
    : { path: String(entry.path), ranges: ledgerLineRanges(String(entry.ranges ?? entry.info ?? "")) }));
}

// A tick with no files named sends the files it found read whole to Genesis this many at a time, and drops from a batch
// the files Genesis refuses as off the ledger or left out (its refusal names them).
const SWEEP_TICK_BATCH = 2000;
const SWEEP_REFUSALS = Object.freeze(["PASS_NOT_IN_LEDGER", "PASS_LEFT_OUT"]);
// The sessions' sources whose open run's ticked files the editor keeps for later sweeps, the most recently ticked.
const TICKED_RUNS = 64;

/**
 * Ticks the open run's files its session's agents received whole since it started: the named ones, or with none every
 * file read coverage saw read since the run started, then the unread lines status lists, read again after each round
 * that ticked some, until a round ticks none. Read coverage is asked once per batch of 300 (passLedgerReads.js), and
 * only the files it found read whole go to Genesis, as Vibe64's (`host:vibe64`): nothing the AI names is ticked on its
 * word. A named file is asked about whole.
 * A sweep leaves out the files already seen ticked on the run (`tickedOn`): a tick is never undone (Genesis's passes.md),
 * so only the reads not yet ticked cost a question.
 * @param {{ passRun: object, context: object, coverage: () => Promise<{ readsOf: Function, filesRead: Function }>,
 *   tickedOn?: (run: object) => Set<string> }} door
 * @param {string[]} files
 */
async function tickReadFiles({ passRun, context, coverage, tickedOn = () => new Set() }, files) {
  const status = await passRun.status(context);
  if (!status?.run) throw noRun();
  const { run } = status;
  const seenTicked = tickedOn(run);
  let reads = null;
  const unread = status.ledger?.unreadCount ?? null;
  const result = { pass: run.pass, asked: 0, ticked: [], already: [], notRead: [], unreceived: [], unread, unmeasured: new Set() };
  /** Coverage's answer for `lines`, a batch at a time: the paths read whole, with those not read in result.notRead. */
  const readWhole = async (lines, { noted = true } = {}) => {
    const whole = [];
    for (let index = 0; index < lines.length; index += TICK_BATCH) {
      const batch = lines.slice(index, index + TICK_BATCH);
      reads ||= await coverage();
      const found = await passLedgerReads(reads, { start: run.startedAt, files: batch });
      for (const engine of found.unmeasured) result.unmeasured.add(engine);
      whole.push(...batch.filter((line) => found.files.get(line.path)).map((line) => line.path));
      if (!noted) continue;
      for (const line of batch.filter((entry) => !found.files.get(entry.path))) {
        result.notRead.push(line.path);
        result.unreceived.push({ path: line.path, ...found.unreceived?.get(line.path) });
      }
    }
    return whole;
  };
  const ticked = (answer) => {
    for (const file of [...answer.ticked || [], ...answer.already || []]) seenTicked.add(file);
    result.ticked.push(...answer.ticked || []);
    if (Number.isInteger(answer.unread)) result.unread = answer.unread;
    return (answer.ticked || []).length;
  };
  /** One round: coverage's answer for `lines`, then one Genesis tick of each batch read whole; answers how many it ticked. */
  const round = async (lines) => {
    let count = 0;
    for (let index = 0; index < lines.length; index += TICK_BATCH) {
      const batch = lines.slice(index, index + TICK_BATCH);
      result.asked += batch.length;
      const whole = await readWhole(batch);
      if (!whole.length) continue;
      const answer = await passRun.tick(context, { files: whole, by: BY_VIBE64 });
      result.already.push(...answer.already || []);
      count += ticked(answer);
    }
    return count;
  };
  /**
   * Every file read coverage saw read since the run started, judged whole, goes to Genesis in big batches: its status
   * lists only 50 unread lines and hashes the whole source each time, so paging through it alone took a status per 50
   * files (a project's 5,726-file pass: about 115, past the command's 120 s; 26 Dec 2026). A file off the ledger, left
   * out or waiting is refused by name and dropped; one ticked before is Genesis's `already`, which a sweep never reports,
   * and only the files it ticks count as asked. A since-run's line read only in its ranges is left to status's pages. A
   * file seen ticked before is never asked about again (26 Dec 2026, data pass: each tick of a 5,726-file pass asked
   * coverage and Genesis again about every file read since the run started).
   */
  const sweep = async () => {
    reads ||= await coverage();
    const read = (await reads.filesRead({ since: { time: run.startedAt } })).filter((file) => !seenTicked.has(file));
    const whole = await readWhole(read.map((file) => ({ path: file, ranges: null })), { noted: false });
    let count = 0;
    for (let index = 0; index < whole.length; index += SWEEP_TICK_BATCH) {
      let batch = whole.slice(index, index + SWEEP_TICK_BATCH);
      while (batch.length) {
        const answer = await passRun.tick(context, { files: batch, by: BY_VIBE64 }).catch((error) => {
          const refused = new Set(SWEEP_REFUSALS.includes(error?.code) ? error.details?.paths || [] : []);
          if (!batch.some((file) => refused.has(file))) throw error;
          batch = batch.filter((file) => !refused.has(file));
          return null;
        });
        if (!answer) continue;
        result.asked += (answer.ticked || []).length;
        count += ticked(answer);
        break;
      }
    }
    return count;
  };
  if (files.length) {
    await round(ledgerPaths(files).map((file) => ({ path: file, ranges: null })));
  } else {
    // Status lists the first unread lines: each round that ticks some lets the next status list more, unless the page
    // listed every unread line.
    const asked = new Set();
    let page = await sweep() ? await passRun.status(context, { pass: run.pass }) : status;
    for (;;) {
      const listed = unreadLines(page);
      const fresh = listed.filter((line) => !asked.has(line.path));
      for (const line of fresh) asked.add(line.path);
      if (!fresh.length || await round(fresh) === 0 || !(listed.length < (page.ledger?.unreadCount ?? Infinity))) break;
      page = await passRun.status(context, { pass: run.pass });
    }
  }
  const unlisted = files.length || !Number.isInteger(result.unread) ? 0 : Math.max(0, result.unread - result.notRead.length);
  return { ...result, unmeasured: [...result.unmeasured], unlisted };
}

/**
 * Whether a path from the source's root names a file of the source an agent can read: a regular file with something in
 * it, reached through no link (whose target may be outside the source).
 * @param {string} realRoot the source's root, its links resolved
 * @param {string} file
 */
async function readableSourceFile(realRoot, file) {
  const full = path.join(realRoot, file);
  if (await realpath(full).catch(() => "") !== full) return false;
  const info = await lstat(full).catch(() => null);
  return Boolean(info?.isFile() && info.size > 0);
}

/**
 * Puts files of the source on the open run's ledger, unread, as Vibe64's: only regular files with something to read
 * reached through no link; the others are named back and never sent.
 * @param {{ passRun: object, context: object }} door
 * @param {string[]} files
 */
async function addSourceFiles({ passRun, context }, files) {
  const realRoot = await realpath(context.sourceRoot);
  const readable = [];
  const missing = [];
  for (const file of ledgerPaths(files)) (await readableSourceFile(realRoot, file) ? readable : missing).push(file);
  const answer = readable.length ? await passRun.add(context, { files: readable, by: BY_VIBE64 }) : { added: [], already: [] };
  return { ...answer, missing };
}

// A coverage fix's break is a patch of the source: no bigger than this.
const BREAK_MAX_BYTES = 5 * 1024 * 1024;

/**
 * A coverage fix's break, read from the session's source as the session's own file (filesBeneath): a path from the
 * source's root whose links stay in the source; one leading out of it is refused (vibe64_path_outside_root), and one
 * missing, not a file or too big is refused naming it.
 * @param {string} sourceRoot
 * @param {string} file a path from the source's root (ledgerPath)
 */
async function readBreakPatch(sourceRoot, file) {
  try {
    return await readFileBeneath(sourceRoot, file, { area: "the session's source", maxBytes: BREAK_MAX_BYTES });
  } catch (error) {
    if (isBeneathRefusal(error)) throw error;
    const why = { ENOENT: "there is no such file", EISDIR: "it is not a file", EFBIG: `it is bigger than ${BREAK_MAX_BYTES / 1024 / 1024} MB` }[error?.code];
    if (!why && !["ENOTDIR", "EACCES"].includes(error?.code)) throw error;
    throw planError(`Vibe64 can't read the break ${file}: ${why || error.message}. Write the patch (git diff output) to a file of ` +
      "the source and name it from the source's root.", "vibe64_pass_fix_break_unreadable", { path: file });
  }
}

// Vibe64's own copies of coverage fixes' breaks, beside the pass state in the editor's private folder, each named by its
// digest as Genesis records it on the finding (`break.sha256`), so a fix check lays exactly the recorded break on HEAD
// without reading Genesis's run files (F69, 27 Dec 2026).
const BREAKS_FOLDER = "pass-breaks";
const BREAK_DIGEST = /^sha256:([0-9a-f]{64})$/u;
const digestOf = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const breakCopy = (context, hex) => path.join(passLedgerDirectory(context), BREAKS_FOLDER, `${hex}.patch`);

/**
 * Finding `n`'s recorded break as Vibe64 kept it: `{ text, sha256 }`, refused unless Vibe64 holds a copy whose digest
 * is the one Genesis recorded (a finding added before Vibe64 kept them has none).
 */
async function keptBreak(context, { n, break: recorded }) {
  const digest = String(recorded?.sha256 || "");
  const hex = BREAK_DIGEST.exec(digest)?.[1];
  const text = hex ? await readFile(breakCopy(context, hex), "utf8").catch(() => null) : null;
  if (text === null || digestOf(text) !== digest) {
    throw planError(`Vibe64 holds no copy of finding ${n}'s recorded break, so it can't lay it on HEAD: record a new break ` +
      "(add the finding again with its --break, and dismiss this one).", "vibe64_pass_fix_break_unkept", { n, sha256: digest });
  }
  return { text, sha256: digest };
}

/**
 * Records a finding as Genesis's `fix add` takes it, its kind given only when named. A coverage fix's break is read from
 * the source by Vibe64 (readBreakPatch) and handed to Genesis as Vibe64's own copy, in a folder only the editor reaches,
 * removed once Genesis has kept it: Genesis, running in the editor's process, never opens a path the session can swap
 * for a link meanwhile. Once Genesis has kept it, Vibe64 keeps it too (keptBreak), for the fix check.
 * @param {{ passRun: object, context: object }} door
 * @param {{ summary: string, tests: string[], files: string[], kind: string, break: string }} query
 */
async function addFinding({ passRun, context }, query) {
  const input = { summary: query.summary, tests: query.tests, files: query.files, ...(query.kind ? { kind: query.kind } : {}) };
  if (!query.break) return passRun.fixAdd(context, input);
  const patch = await readBreakPatch(context.sourceRoot, query.break);
  const folder = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-break-"));
  try {
    const breakPatch = path.join(folder, "break.patch");
    await writeFile(breakPatch, patch, { mode: 0o600, flag: "wx" });
    const answer = await passRun.fixAdd(context, { ...input, breakPatch });
    const kept = breakCopy(context, digestOf(patch.toString("utf8")).slice("sha256:".length));
    await mkdir(path.dirname(kept), { recursive: true });
    await writeFile(kept, patch, { mode: 0o600 });
    return answer;
  } finally {
    await removeTree(folder);
  }
}

const short = (sha) => String(sha || "").slice(0, 12);

/**
 * The files the session's source has changed that Git tracks, staged or not (`git status`, untracked files left out);
 * null when Git can't say.
 * @param {string} sourceRoot
 */
async function changedTrackedFiles(sourceRoot) {
  const status = await sourceGit(sourceRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
  if (!status.ok) return null;
  const entries = status.stdout.split("\0");
  const files = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index].length < 4) continue;
    files.push(entries[index].slice(3));
    // A rename's or copy's entry is followed by the path it came from.
    if (/^(?:[RC].|.[RC])/u.test(entries[index])) index += 1;
  }
  return files;
}

/** A fix check's read of the source (planItemChecks.js's sourceUnread) that failed, refused as the fix check unrun. */
async function readOrRefuse(read) {
  try {
    return await read();
  } catch (error) {
    if (error?.code !== SOURCE_UNREAD) throw error;
    throw planError(`${error.message}; run the fix check again.`, "vibe64_pass_fix_check_unrun");
  }
}

/**
 * Whether `ancestor` is in `commit`'s history, as `git merge-base --is-ancestor` answers: no is its exit 1 with nothing
 * said; a read that failed (refused, timed out, an unreadable commit) says why or never reached Git, and refuses the fix
 * check, never answering no (F18, 26 Dec 2026).
 */
async function inHistory(sourceRoot, ancestor, commit) {
  const asked = await sourceGit(sourceRoot, ["merge-base", "--is-ancestor", ancestor, commit]);
  if (asked.ok) return true;
  // Its answer "no" prints nothing (the capture's own `output` then holds the exit summary, so it is no sign of a failure).
  if (!asked.code && !asked.stdout.trim() && !asked.stderr.trim()) return false;
  throw planError(`Vibe64 couldn't read whether ${short(ancestor)} is in ${commit === "HEAD" ? "HEAD" : short(commit)}'s history: ` +
    `${String(asked.output || asked.code).trim().split("\n")[0]}; run the fix check again.`, "vibe64_pass_fix_check_unrun");
}

const COVERAGE = "coverage";
// A run's reference names the runner and Verification part it ran with (`ran unit: node --test`).
const ranWith = (run) => (run.ranWith ? `ran ${run.ranWith}` : "");

// A coverage or harness proof's refusals that are its verdict, each its own code (`vibe64_pass_fix_<code>`): the break
// touches a test or no longer applies (proveCoverage), the tests aren't green, changed, skip more, or the parent lacks
// one (proveHarness). Any other refusal is the check unrun.
const PROOF_VERDICTS = Object.freeze(["break_stale", "break_touches_tests", "not_green", "tests_changed", "more_skipped", "tests_missing"]);

/** A proof's refusal (passProof.js): its verdict when it is one (PROOF_VERDICTS), else the fix check unrun. */
function unrunError(n, { reason, fix, code, ...named }) {
  if (PROOF_VERDICTS.includes(code)) return planError(`Finding ${n}: ${reason}; ${fix}.`, `vibe64_pass_fix_${code}`, { n, reason, ...named });
  const params = { n, reason, fix, ...(code ? { refusal: code } : {}) };
  return planError(`Finding ${n}'s tests ran nothing: ${reason}${fix ? ` (${fix})` : ""}.`, "vibe64_pass_fix_check_unrun", params);
}

/** A proof whose green run failed (`{ green, verdicts, mode, head }`), refused naming where it ran (`at`). */
function notGreenError(n, { green, verdicts, mode, head }, at) {
  // A run that exited 0 whose tests say they failed fails as one that exited otherwise.
  const said = verdicts.green.refusal?.reason;
  const outcome = said && green.exit === 0 ? `failed: ${said}` : Number.isInteger(green.exit) ? `exited ${green.exit}` : "gave no result";
  return planError(`Finding ${n}'s tests fail ${at}: ${green.command} ${outcome} (check ${green.runId}). Make them pass, commit, ` +
    "and check again.", "vibe64_pass_fix_not_green", { n, exit: green.exit ?? null, ref: String(green.runId ?? ""), mode, head });
}

/**
 * A coverage fix's check (the contract's addendum 1, F69, 27 Dec 2026), once checkFix has checked the commit and the
 * tests: finding's tests on HEAD with its recorded break laid on (keptBreak) and without it (passProof.js
 * proveCoverage), both given to Genesis with their per-test results and the break's digest, which Genesis judges (red
 * that didn't fail is its PASS_FIX_NOT_RED). A break that touches one of the finding's tests, or no longer applies to HEAD,
 * is refused before any run, saying why.
 */
async function checkCoverage({ passRun, context, session, checks }, { finding, tests, sha, head }) {
  const { n } = finding;
  const broken = await keptBreak(context, finding);
  const ran = await proveCoverage(session, tests, { head, broken }, checks);
  if (ran.refusal) throw unrunError(n, ran.refusal);
  const { green, red, mode } = ran;
  const at = `on HEAD ${short(head)}`;
  if (!red) throw notGreenError(n, ran, at);
  if (!Number.isInteger(red.exit)) {
    throw planError(`Finding ${n}'s run with its break (${at}) gave no result: ${red.command} answered no exit.`, "vibe64_pass_fix_check_unrun", { n });
  }
  const redRef = [red.runId, ranWith(red), `${mode} ${at} with finding ${n}'s break`].filter(Boolean).join(" ");
  const greenRef = [green.runId ?? "", ranWith(green), `${mode} ${at}`].filter(Boolean).join(" ");
  const evidence = {
    n,
    commit: sha,
    red: { exit: red.exit, ref: redRef },
    green: { exit: green.exit, ref: greenRef },
    results: ran.results
  };
  const answer = await passRun.fixCheck(context, evidence);
  return { ...answer, ...evidence, mode, head, base: head };
}

/**
 * A harness fix's check (the contract's addendum 1, F69, 27 Dec 2026), once checkFix has checked the commit and the
 * tests: the finding's tests on the fix's parent as it stands and on HEAD (passProof.js proveHarness), both green, the
 * same tests, no more skipped, given to Genesis with their per-test results, test names and times, which Genesis judges
 * again. Before is sent as the red side's exit and reference, after as the green's.
 */
async function checkHarness({ passRun, context, session, checks }, { finding, tests, sha, parent, head }) {
  const { n } = finding;
  const ran = await proveHarness(session, tests, { commit: sha, parent, head }, checks);
  if (ran.refusal) throw unrunError(n, ran.refusal);
  const { before, after, results, mode, addedSinceParent } = ran;
  const refOf = (run, where) => [run.runId ?? "", ranWith(run), `${mode} ${where}`].filter(Boolean).join(" ");
  const evidence = {
    n,
    commit: sha,
    red: { exit: before.exit, ref: refOf(before, `on ${short(parent)}`) },
    green: { exit: after.exit, ref: refOf(after, `on HEAD ${short(head)}`) },
    results
  };
  const answer = await passRun.fixCheck(context, evidence);
  return { ...answer, ...evidence, mode, head, base: parent, parent, addedSinceParent };
}

/**
 * A fix check, as Genesis's own checks a fix: finding `n`'s tests (from status) run on the session's current tree, so
 * the run's later fixes it depends on count on both sides (F55, 27 Dec 2026): green on a worktree of HEAD, red on one of
 * HEAD with the fix commit's changes to every file but its tests and the Stack reverted, or, when those don't revert
 * cleanly there, red on the fix's parent with HEAD's versions of the fix's tests laid on (passProof.js provePass, on the
 * host's check runner). Both runs go to Genesis as Vibe64's evidence (fixCheck), which judges them, each ref naming
 * the mode and the commits it ran on. Nothing uncommitted is the fix's: the check is refused while a tracked file is
 * changed, and the commit must hold every one of the finding's tests, as HEAD must, have a parent, and be one of the
 * run's own commits, after its start commit (from status) and in HEAD's history, so no commit from before the run, or
 * the tree's uncommitted files, stand for a fix (26 Dec 2026). A run's verdict is read from the tests it ran,
 * never its exit (F44): one that ran none of the finding's tests, or whose results can't be read, refuses the check
 * unrun; a run that ran nothing, or tests that fail on the green side, are refused here, with no evidence sent.
 * @param {{ passRun: object, context: object, session: object, checks: object }} door
 * @param {{ n: number, commit: string }} input
 */
async function checkFix({ passRun, context, session, checks }, { n, commit }) {
  const status = await passRun.status(context);
  if (!status?.run) throw noRun();
  const finding = (status.findings || []).find((entry) => entry.n === n);
  if (!finding) throw planError(`The ${status.run.pass} pass has no finding ${n}: pass status lists them.`, "vibe64_pass_finding_missing", { n });
  // A finding recorded before kinds had none: it is a behaviour fix. Vibe64 proves each of Genesis's kinds (the
  // contract's addendum 1); one it doesn't know runs nothing.
  const kind = String(finding.kind || DEFAULT_FIX_KIND);
  if (![DEFAULT_FIX_KIND, COVERAGE, FIX_HARNESS].includes(kind)) {
    throw planError(`Finding ${n} is a ${kind} fix: Vibe64 can't prove ${kind} fixes yet. Prove it once it can, or ` +
      "dismiss it with its reason (vibe64-helper pass fix dismiss).", "vibe64_pass_fix_kind_unsupported", { n, kind });
  }
  const tests = ledgerPaths(finding.tests || []);
  if (!tests.length) throw planError(`Finding ${n} names no tests to check.`, "vibe64_pass_finding_tests_missing", { n });
  const { sourceRoot } = context;
  const sha = await commitNamed(sourceRoot, commit);
  if (!sha) throw usageError(`${commit} names no commit of the session's source.`, "vibe64_pass_command_commit_unknown");
  const changed = await changedTrackedFiles(sourceRoot);
  if (changed === null || changed.length) {
    const named = changed === null ? "Git can't say which files changed" : `changed: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ", …" : ""}`;
    throw planError(`The session's source has uncommitted changes (${named}): a fix check runs only commits. Commit the fix ` +
      "with its tests, or put the changes aside, and check again.", "vibe64_pass_fix_tree_dirty", { files: changed || [] });
  }
  const head = await commitNamed(sourceRoot, "HEAD");
  if (!head) throw planError("Vibe64 couldn't read the session's HEAD; run the fix check again.", "vibe64_pass_fix_check_unrun");
  if (!(await inHistory(sourceRoot, sha, head))) {
    throw planError(`${short(sha)} is not in the session's history: name the commit that holds the fix.`, "vibe64_pass_fix_commit_outside", { commit: sha });
  }
  const start = await commitNamed(sourceRoot, String(status.run.startCommit || "")) || "";
  if (!start || sha === start || !(await inHistory(sourceRoot, start, sha))) {
    const since = start ? `after ${short(start)}, where it started` : "and this run recorded no start commit to count them from";
    throw planError(`${short(sha)} is not one of the ${status.run.pass} pass's commits (${since}): name the commit of this run ` +
      "that holds the fix.", "vibe64_pass_fix_commit_outside_run", { commit: sha, startCommit: start });
  }
  const parent = await commitNamed(sourceRoot, `${sha}^1`);
  if (!parent) throw planError(`${short(sha)} has no parent to run the tests before the fix on.`, "vibe64_pass_fix_commit_root", { commit: sha });
  const missing = [];
  for (const file of tests) if (!(await readOrRefuse(() => commitHolds(sourceRoot, sha, file)))) missing.push(file);
  if (missing.length) {
    throw planError(`${short(sha)} doesn't hold ${missing.join(", ")}, of finding ${n}'s tests: commit them with the fix, then ` +
      "check that commit.", "vibe64_pass_fix_tests_missing", { n, commit: sha, missing });
  }
  // Green runs on HEAD, with the tests as HEAD holds them: a later commit that removed one leaves nothing to run.
  const gone = [];
  for (const file of tests) if (!(await readOrRefuse(() => commitHolds(sourceRoot, head, file)))) gone.push(file);
  if (gone.length) {
    throw planError(`The session's HEAD (${short(head)}) doesn't hold ${gone.join(", ")}, of finding ${n}'s tests: a later ` +
      "commit removed them. Commit them again, then check again.", "vibe64_pass_fix_tests_missing", { n, commit: sha, head, missing: gone });
  }
  const door = { passRun, context, session, checks };
  if (kind === COVERAGE) return checkCoverage(door, { finding, tests, sha, head });
  if (kind === FIX_HARNESS) return checkHarness(door, { finding, tests, sha, parent, head });
  const ran = await provePass(session, tests, { commit: sha, parent, head }, checks);
  if (ran.refusal) throw unrunError(n, ran.refusal);
  const { green, red, mode, fallback } = ran;
  const onTree = mode === FIX_ON_CURRENT_TREE;
  // Where each side ran, in the words its reference and messages use.
  const greenAt = `on HEAD ${short(head)}`;
  const redAt = onTree ? `on HEAD ${short(head)} with ${short(sha)} reverted` : `on ${short(parent)} with HEAD ${short(head)}'s tests`;
  const why = onTree ? "" : ` (${mode}: ${short(sha)} doesn't revert cleanly on HEAD ${short(head)}: ${fallback})`;
  if (!red) throw notGreenError(n, ran, `${greenAt}${why}`);
  // A test file the fix adds, or whose part the parent's Stack doesn't declare, fails there without a run (fallback only).
  const unrun = [...red.newOnBase || [], ...red.newPartOnBase || []];
  if (!Number.isInteger(red.exit) && !unrun.length) {
    const message = `Finding ${n}'s run before the fix (${redAt}) gave no result: ${red.command} answered no exit.`;
    throw planError(message, "vibe64_pass_fix_check_unrun", { n });
  }
  // A run that failed whose tests all passed (its exit from something else than them) is no failing test (F44).
  const redVerdict = ran.verdicts.red;
  if (!unrun.length && redVerdict && !redVerdict.ok && red.exit !== 0) {
    throw planError(`Finding ${n}'s tests pass before the fix (${redAt}): ${red.command} exited ${red.exit}, but ` +
      `${redVerdict.refusal?.reason || "none of its tests failed"} (check ${red.runId}). Make them fail without the fix, commit, and ` +
      "check again.", "vibe64_pass_fix_not_red", { n, exit: red.exit, ref: String(red.runId ?? "") });
  }
  const redExit = Number.isInteger(red.exit) && red.exit !== 0 ? red.exit : unrun.length ? 1 : red.exit;
  // Each reference names its runs, then the runner and Verification part each ran with (`ran unit: node --test`), then
  // the mode and the commits it ran on (`current-tree on HEAD <head> with <fix> reverted`).
  // A file red's listing couldn't load failed there as its test (planItemChecks.js listingFailedRun, F67): its ref says so.
  const failedToLoad = loadFailedOf(red);
  const unloaded = failedToLoad.length ? `load-failed:${failedToLoad.map(({ file }) => file).join(",")}` : "";
  const newOnBase = unrun.length ? `new-on-${short(parent)}:${unrun.join(",")}` : "";
  const redRef = [red.runId, ranWith(red), newOnBase, unloaded, `${mode} ${redAt}${why}`]
    .filter(Boolean).join(" ");
  const greenRef = [green.runId ?? "", ranWith(green), `${mode} ${greenAt}${why}`].filter(Boolean).join(" ");
  const evidence = { n, commit: sha, red: { exit: redExit, ref: String(redRef) }, green: { exit: green.exit, ref: String(greenRef) } };
  // Genesis answers with the finding as it now is, proven with its proof.
  const answer = await passRun.fixCheck(context, evidence);
  // A part judged by its exit because its entry declares no `results like` says so on the result (runVerdict.js).
  const notes = [...new Set([...ran.verdicts.green.notes || [], ...ran.verdicts.red?.notes || []])];
  const where = { mode, head, base: onTree ? head : parent, ...(onTree ? {} : { parent, fallback }) };
  const loaded = failedToLoad.length ? { loadFailed: failedToLoad } : {};
  return { ...answer, ...evidence, ...where, ...(notes.length ? { notes } : {}), ...loaded };
}

/**
 * The command line as `{ operation, fix, words, files, tests, reason, commit }` and what its subcommand reads, refusing
 * what is Vibe64's or the person's.
 * @param {string[]} args
 */
function readPassCommandInput(args) {
  const [operation = "", ...afterOperation] = args;
  if (VIBE64_OPERATIONS[operation]) throw usageError(VIBE64_OPERATIONS[operation], "vibe64_pass_command_vibe64_runs_it");
  if (!AI_OPERATIONS.includes(operation)) {
    throw usageError(`${operation || "Nothing"} is not a pass operation: use ${AI_OPERATIONS.join(", ")}.`, "vibe64_pass_command_operation_invalid");
  }
  const [fix, rest] = operation === "fix" ? [afterOperation[0] || "", afterOperation.slice(1)] : ["", afterOperation];
  if (operation === "fix" && !FIX_OPERATIONS.includes(fix)) {
    throw usageError(`${fix || "Nothing"} is not a fix operation: use fix add, fix check or fix dismiss.`, "vibe64_pass_command_fix_operation_invalid");
  }
  const name = fix ? `fix ${fix}` : operation;
  const takes = OPTIONS[name];
  const input = { operation, fix, words: [], files: [], tests: [], reason: "", commit: "", kind: "", break: "" };
  const listOf = { "--test": input.tests, "--file": input.files };
  let list = null;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--") {
      (list || input.words).push(...rest.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      (list || input.words).push(arg);
      continue;
    }
    const option = arg.split("=")[0];
    if (REFUSED_OPTIONS[option]) throw usageError(...REFUSED_OPTIONS[option]);
    if (RUN_RESULT_OPTIONS.includes(option)) {
      throw usageError("Vibe64 runs a fix's red and green itself on a test machine: run results are never the AI's.", "vibe64_pass_command_results_refused");
    }
    if (takes.lists.includes(option)) {
      list = listOf[option];
      if (arg !== option) list.push(arg.slice(option.length + 1));
      continue;
    }
    if (!takes.values.includes(option)) throw usageError(`pass ${name} does not read ${option}.`, "vibe64_pass_command_option_unknown");
    const value = arg === option ? rest[++index] : arg.slice(option.length + 1);
    if (value === undefined || value === "") throw usageError(`${option} takes a value.`, "vibe64_pass_command_option_value_missing");
    input[option.slice(2)] = value;
    list = null;
  }
  return checkedInput(name, input);
}

/** Refuses a command line missing what its subcommand needs, or holding what it doesn't read. */
function checkedInput(name, input) {
  const { words } = input;
  const refuse = (message, code) => {
    throw usageError(message, code);
  };
  if (name === "status") {
    if (words.length > 1) refuse("pass status takes one pass at most, and no files.", "vibe64_pass_command_files_unread");
    // A pass goes to Genesis before its `--`, so one that starts with a dash would be Genesis's option
    // (`status -- --project-root=/`, security pass, 26 Dec 2026).
    if (words[0]?.startsWith("-")) refuse(`pass status takes a pass, such as security-pass, never ${words[0]}.`, "vibe64_pass_command_pass_invalid");
    return { ...input, pass: words[0] || "" };
  }
  if (["tick", "add", "leave-out"].includes(name)) {
    if (name !== "tick" && !words.length) {
      refuse(`Name the files to ${name === "add" ? "add" : "leave out"}: paths from the source's root.`, "vibe64_pass_command_files_required");
    }
    if (name === "leave-out" && !input.reason.trim()) refuse("Say why with --reason: the person reads it in the chat's Passes.", "vibe64_pass_command_reason_required");
    return { ...input, files: ledgerPaths(words) };
  }
  if (name === "fix add") {
    if (words.length !== 1 || !words[0].trim()) refuse("Give the finding's summary, quoted, before --test: pass fix add \"<summary>\" --test <file>.", "vibe64_pass_command_summary_required");
    if (!input.tests.length) refuse("Name the tests that prove the fix with --test <file>...", "vibe64_pass_command_tests_required");
    if (input.kind && !FIX_KINDS.includes(input.kind)) {
      refuse(`${input.kind} is not a kind of fix: use --kind behaviour, harness, or coverage with --break <patch>.`, "vibe64_pass_command_kind_invalid");
    }
    if (input.kind === "coverage" && !input.break) {
      refuse("A coverage fix names its break: --break <patch>, a patch (git diff output) that breaks the code its tests protect.", "vibe64_pass_command_break_required");
    }
    if (input.break && input.kind !== "coverage") {
      refuse(`--break goes only with --kind coverage, never with a ${input.kind || DEFAULT_FIX_KIND} fix.`, "vibe64_pass_command_break_unread");
    }
    const breakPatch = input.break ? ledgerPath(input.break) : "";
    return { ...input, summary: words[0].trim(), tests: ledgerPaths(input.tests), files: ledgerPaths(input.files), break: breakPatch };
  }
  const n = Number(words[0]);
  if (words.length !== 1 || !Number.isSafeInteger(n) || n < 1) refuse(`Name the finding by its number: pass ${name} <n>.`, "vibe64_pass_command_finding_required");
  if (name === "fix check" && !input.commit.trim()) refuse("Name the fix's commit with --commit <sha>.", "vibe64_pass_command_commit_required");
  if (name === "fix dismiss" && !input.reason.trim()) refuse("Say why with --reason: the person reads it.", "vibe64_pass_command_reason_required");
  return { ...input, n };
}

const shown = (paths, count = paths.length) => paths.slice(0, SHOWN).join(", ") + (count > Math.min(paths.length, SHOWN) ? `, and ${count - Math.min(paths.length, SHOWN)} more` : "");

// What the AI tells the person of files it left out: only they settle them.
const WAITING_NOTE = "These wait for the person: the pass can't finish until they Leave out or Add each in the chat's Passes. Tell them.";

const scopeWords = (scope) => (scope?.kind === "since" ? `what changed since ${short(scope.since)}` : "every file");

/** Status's answer, a line each: the run's step, its counts, its unread and waiting files, and its findings. */
function statusText(answer) {
  if (!answer?.run) {
    const queued = (answer?.queue?.items || []).filter((item) => item.state === "queued").map((item) => item.pass);
    return `No pass is running in this session.${queued.length ? ` Queued: ${queued.join(", ")}.` : ""}`;
  }
  const { run, step, ledger = {}, findings = [] } = answer;
  const waiting = ledger.waiting || [];
  const lines = [
    `The ${run.title || run.pass} pass over ${scopeWords(run.scope)}${step ? `, Step ${step.n} of ${step.of}: ${step.name}` : ""}.`,
    `Ledger: ${plural(ledger.total ?? 0, "file")}, ticked ${ledger.ticked ?? 0}, unread ${ledger.unreadCount ?? 0}, left out ${(ledger.leftOut || []).length}` +
      `${waiting.length ? `, left out by the AI and waiting for the person ${waiting.length}` : ""}.`
  ];
  const unread = unreadLines(answer).map((line) => line.path);
  if (unread.length) lines.push(`Unread: ${shown(unread, ledger.unreadCount ?? unread.length)}`);
  if (waiting.length) {
    lines.push(`Waiting for the person: ${shown(waiting.map((entry) => (entry.reason ? `${entry.path} (${entry.reason})` : entry.path)))}`);
    lines.push(WAITING_NOTE);
  }
  for (const finding of findings) {
    const tests = finding.tests?.length ? `; tests: ${finding.tests.join(", ")}` : "";
    const kind = finding.kind && finding.kind !== DEFAULT_FIX_KIND ? `, ${finding.kind}` : "";
    lines.push(`Finding ${finding.n} (${finding.state}${kind}): ${finding.summary}${tests}${finding.reason ? `; ${finding.reason}` : ""}`);
  }
  return lines.join("\n");
}

// A tick that left files some read reached unread names, for the first of them, the lines no read received (F20, 26
// Dec 2026: a file read in 63 ranges stayed "Not read whole yet" with no word of the 12 lines its reads had lost).
const UNRECEIVED_SHOWN = 10;
const UNRECEIVED_RUNS_SHOWN = 12;
const UNRECEIVED_NOTE = "A read counts only when the lines it shows are the file's own, all at one version of the file: read those lines " +
  "again (with cat -n or sed -n 'A,Bp' when the Read tool's lines were not the file's exact lines), then tick again.";

/** One file's lines no read received, as the tick says them: `path: lines 4000, 7000-7010 of 15,593`. */
function unreceivedText({ path: file, total, missing }) {
  const runs = missing.slice(0, UNRECEIVED_RUNS_SHOWN).map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`));
  const more = missing.length > UNRECEIVED_RUNS_SHOWN ? ` and ${missing.length - UNRECEIVED_RUNS_SHOWN} more runs` : "";
  return `${file}: ${missing.length === 1 && missing[0][0] === missing[0][1] ? "line" : "lines"} ${runs.join(", ")}${more} of ${total.toLocaleString("en")}`;
}

/** What `fix add` says, by the finding's kind: how its fix is committed and checked. */
function fixAddedText(result, kind) {
  const check = `vibe64-helper pass fix check ${result.n} --commit <sha>`;
  if (kind === COVERAGE) {
    return `Finding ${result.n} added, a coverage fix. Commit its tests in a commit of their own, then run ${check}: its tests run on ` +
      "HEAD with the break laid on and without it.";
  }
  if (kind === FIX_HARNESS) {
    return `Finding ${result.n} added, a harness fix. Fix it in a commit of its own, then run ${check}: its tests run on the fix's ` +
      "parent and on HEAD, and must pass on both, the same tests, no more skipped.";
  }
  return `Finding ${result.n} added. Fix it in a commit of its own, then run ${check}.`;
}

/** What `fix check` says: Genesis's answer, and where each run ran with its reference. */
function fixCheckedText(result) {
  const state = `Finding ${result.n} at ${short(result.commit)}: ${result.state || "checked"}.`;
  const { red, green } = result;
  if (result.mode === COVERAGE_ON_HEAD) {
    return `${state} On the session's HEAD (${short(result.head)}) with its break its tests exited ${red.exit} (${red.ref}); ` +
      `without it, ${green.exit} (${green.ref}).`;
  }
  if (result.mode === FIX_HARNESS) {
    const added = result.addedSinceParent?.length ? ` Tests only HEAD ran: ${result.addedSinceParent.join("; ")}.` : "";
    return `${state} On the fix's parent (${short(result.parent)}) its tests exited ${red.exit} (${red.ref}); on the session's HEAD ` +
      `(${short(result.head)}), ${green.exit} (${green.ref}).${added}`;
  }
  if (result.mode === FIX_ON_CURRENT_TREE) {
    return `${state} On the session's HEAD (${short(result.head)}) with the fix reverted its tests exited ${red.exit} ` +
      `(${red.ref}); on HEAD, ${green.exit} (${green.ref}).`;
  }
  return `${state} The fix doesn't revert cleanly on the session's HEAD (${short(result.head)}): ${result.fallback}. So HEAD's ` +
    `tests ran before the fix (on ${short(result.base)}), exiting ${red.exit} (${red.ref}); on HEAD, ${green.exit} (${green.ref}).`;
}

/** What an operation's answer says, a line each. */
function passCommandText(name, result) {
  if (name === "status") return statusText(result);
  const lines = [];
  const list = (label, paths, count) => {
    if (paths?.length) lines.push(`${label}: ${shown(paths, count)}`);
  };
  if (name === "tick") {
    lines.push(`The ${result.pass} pass: ticked ${result.ticked.length} of the ${plural(result.asked, "file")} asked about` +
      `${result.ticked.length ? `: ${shown(result.ticked)}` : "."}`);
    list("Not read whole yet", result.notRead);
    const partly = (result.unreceived || []).filter((file) => file.total && file.missing?.length);
    if (partly.length) {
      lines.push(`Lines Vibe64 saw no read of: ${partly.slice(0, UNRECEIVED_SHOWN).map(unreceivedText).join("; ")}` +
        `${partly.length > UNRECEIVED_SHOWN ? `; and ${partly.length - UNRECEIVED_SHOWN} more files` : ""}.`);
      lines.push(UNRECEIVED_NOTE);
    }
    list("Already ticked", result.already);
    if (Number.isInteger(result.unread)) lines.push(`Unread now: ${result.unread}.`);
    if (result.unlisted) lines.push(`${plural(result.unlisted, "more unread file")} status doesn't list yet: read them, then tick again.`);
    if (result.unmeasured.length) lines.push(`Vibe64 cannot measure what ${result.unmeasured.join(" and ")} reads: its reads tick nothing.`);
  }
  if (name === "add") {
    list("Added", result.added);
    list("Already on the ledger", result.already);
    list("Not a file of the source with lines to read", result.missing);
    if (!lines.length) lines.push("Nothing to add.");
  }
  if (name === "leave-out") {
    list("Left out", result.leftOut);
    list("Left out, waiting for the person", result.waiting);
    if (result.waiting?.length) lines.push(WAITING_NOTE);
    if (!lines.length) lines.push("Nothing left out.");
  }
  if (name === "fix add") lines.push(fixAddedText(result, String(result.kind || DEFAULT_FIX_KIND)));
  if (name === "fix check") {
    lines.push(fixCheckedText(result));
    for (const { file, lines: error } of result.loadFailed || []) {
      lines.push(`Before the fix, ${file} failed to load, so its listing failed:`, ...error.map((line) => `  ${line}`));
    }
    for (const note of result.notes || []) lines.push(`Note: ${note}.`);
  }
  if (name === "fix dismiss") lines.push(`Finding ${result.n ?? ""} dismissed: ${result.reason || ""}`.trim());
  return lines.join("\n");
}

const PASS_COMMAND_TIMEOUT_MS = 120000;
// A fix check waits for two runs on a test machine: it answers five minutes before an agent command's limit.
const FIX_CHECK_TIMEOUT_MS = AGENT_SESSION_COMMAND_TIMEOUT_MS - 5 * 60_000;

// Without a record of fix checks (a test's command), nothing is recorded and nothing waits on one.
const NO_FIX_CHECK_RECORDS = Object.freeze({ started: async () => "", ended: async () => {} });

/** A wait as the person reads it: "2 minutes", "0.2 seconds". */
const waitWords = (ms) => (ms >= 60000 && ms % 60000 === 0 ? `${ms / 60000} minute${ms === 60000 ? "" : "s"}` : `${ms / 1000} seconds`);

/**
 * What the command says when the session does not answer in time: the work may still be going on, since a tick is done
 * in batches that are kept as each finishes, and a fix check gives Genesis its runs' result whenever they end.
 * @param {number} timeoutMs
 * @param {{ fixCheck?: boolean }} [options]
 */
function passCommandTimeoutText(timeoutMs, { fixCheck = false } = {}) {
  return fixCheck
    ? `The fix check didn't answer in ${waitWords(timeoutMs)}; its runs may still be going on, and Vibe64 still gives Genesis their result. Run vibe64-helper pass status to see whether the finding is proven before you check it again.`
    : `The pass command didn't answer in ${waitWords(timeoutMs)}; it may still be running. Run vibe64-helper pass status to see what was ticked, then tick again (name fewer files for a smaller batch).`;
}

/**
 * The session's `vibe64-pass` command (`vibe64-helper pass`), over the session control socket and identity as the
 * coverage command uses them. A refusal of its input prints the usage and exits 2; any other refusal, Vibe64's own (a
 * 4xx answer or a vibe64_pass_* code) or Genesis's (PASS_*), prints its message and exits 2; any other failure exits 1.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 * @param {{ timeoutMs?: number, fixCheckTimeoutMs?: number }} [options] how long it waits for the answer
 */
function passCommandSource(controlEnvironmentName, controlFilePath, {
  timeoutMs = PASS_COMMAND_TIMEOUT_MS, fixCheckTimeoutMs = FIX_CHECK_TIMEOUT_MS
} = {}) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = ${JSON.stringify(PASS_USAGE)};
if (!args.length || ["--help", "-h", "help"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}
const fixCheck = args[0] === "fix" && args[1] === "check";
const waitMs = fixCheck ? ${fixCheckTimeoutMs} : ${timeoutMs};
const lateText = fixCheck ? ${JSON.stringify(passCommandTimeoutText(fixCheckTimeoutMs, { fixCheck: true }))} : ${JSON.stringify(passCommandTimeoutText(timeoutMs))};
try {
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ args, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/pass", timeout: waitMs,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve({ ...JSON.parse(data), httpStatus: response.statusCode }); } catch (error) { reject(error); } });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error(lateText)));
    request.end(body);
  });
  if (result.ok !== true) {
    const code = String(result.code || "");
    const usageError = code.startsWith("vibe64_pass_command_");
    console.error(usageError ? \`\${result.error}\\n\\n\${usage}\` : (result.error || "The pass command failed."));
    // A refusal, Vibe64's own (a 4xx answer, or a vibe64_pass_ code) as Genesis's (PASS_), exits 2; a failure exits 1.
    const refused = (result.httpStatus >= 400 && result.httpStatus < 500) || /^(?:vibe64_pass_|PASS_)/u.test(code);
    process.exit(refused ? 2 : 1);
  }
  console.log(result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/**
 * The session command `vibe64-helper pass` reaches: each call goes to Genesis through `passRun` with the session's
 * context (the editor-private state folder is the adapter's: genesisPassRun.js).
 * @param {object} dependencies
 * @param {(sessionId: string, operation: (bound: object) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(bound: object, sessionId: string) => Promise<{ readsOf: Function }>} dependencies.coverageFor the session's
 *   read coverage, asked only by tick
 * @param {(change: { sessionId: string, sourceRoot: string }) => unknown} dependencies.ledgerChanged told once per
 *   command that changed the pass's state, never waited on: the session's pass pages follow it live
 *   (passRunPage.js's refreshSoon)
 * @param {import("./types.js").GenesisPassRun} [dependencies.passRun] the door to Genesis's pass state; tests give
 *   their own
 * @param {import("./types.js").CheckRunner | null} [dependencies.checkRunner] how the host runs checks, for fix check
 * @param {(sourceRoot: string) => Promise<object>} [dependencies.checkStack] the Stack's checks; tests give their own
 * @param {number} [dependencies.browserChecksMs] how long a fix check waits for the runner's runsBrowserChecks()
 * @param {{ started: Function, ended: Function }} [dependencies.fixChecks] each fix check's start and end, recorded so a
 *   pass whose turn waited for it is carried on once it ends (passCheckWake.js); none records nothing
 */
function createAgentPassCommand({
  runInSessionProject, coverageFor, ledgerChanged, passRun = createGenesisPassRun(), checkRunner = NO_CHECK_RUNNER,
  checkStack, browserChecksMs, fixChecks = NO_FIX_CHECK_RECORDS
}) {
  // The files seen ticked on each source's open run, its newest TICKED_RUNS sources' only: what a later sweep leaves out.
  const tickedRuns = new Map();
  const tickedOn = (sourceRoot) => (run) => {
    const key = JSON.stringify([run.runId || "", run.pass || "", run.startedAt || ""]);
    let entry = tickedRuns.get(sourceRoot);
    tickedRuns.delete(sourceRoot);
    if (entry?.key !== key) entry = { key, files: new Set() };
    tickedRuns.set(sourceRoot, entry);
    if (tickedRuns.size > TICKED_RUNS) tickedRuns.delete(tickedRuns.keys().next().value);
    return entry.files;
  };
  /** @param {string} sessionId @param {{ args?: string[] }} input */
  return function managePass(sessionId, input = {}) {
    return runInSessionProject(sessionId, async (bound) => {
      refuseUnreadFields(input, PASS_FIELDS);
      const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg ?? "")) : [];
      const query = readPassCommandInput(args);
      const name = query.fix ? `fix ${query.fix}` : query.operation;
      const context = { runtime: { store: bound.store }, session: { sessionId }, sourceRoot: bound.sourceRoot };
      const door = { passRun, context };
      let result;
      let changed = true;
      if (name === "status") {
        result = await passRun.status(context, query.pass ? { pass: query.pass } : {});
        changed = false;
      } else if (name === "tick") {
        result = await tickReadFiles({
          ...door, coverage: () => coverageFor(bound, sessionId), tickedOn: tickedOn(bound.sourceRoot)
        }, query.files);
        changed = result.ticked.length > 0;
      } else if (name === "add") {
        result = await addSourceFiles(door, query.files);
        changed = (result.added || []).length > 0;
      } else if (name === "leave-out") {
        result = await passRun.leaveOut(context, { files: query.files, reason: query.reason.trim(), by: BY_VIBE64 });
      } else if (name === "fix add") {
        // Genesis's answer names the finding's kind; one that doesn't is the kind asked for.
        result = { kind: query.kind || DEFAULT_FIX_KIND, ...await addFinding(door, query) };
      } else if (name === "fix check") {
        const session = { ...bound.descriptor, ...await bound.store.readSession(sessionId), id: sessionId, sessionId };
        const given = { ...(checkStack ? { stack: checkStack } : {}), ...(browserChecksMs ? { browserChecksMs } : {}) };
        const checks = { runner: checkRunner, ...given };
        const input = { n: query.n, commit: query.commit.trim() };
        // Recorded as it starts and ends, whoever waits for it: its command stops waiting at FIX_CHECK_TIMEOUT_MS.
        const id = await fixChecks.started(sessionId, bound.store, { ...input, answerByMs: FIX_CHECK_TIMEOUT_MS });
        try {
          result = await checkFix({ ...door, session, checks }, input);
        } catch (error) {
          await fixChecks.ended(sessionId, bound.store, id, { error });
          throw error;
        }
        await fixChecks.ended(sessionId, bound.store, id, { result });
      } else {
        result = await passRun.fixDismiss(context, { n: query.n, reason: query.reason.trim() });
      }
      if (changed) void ledgerChanged({ sessionId, sourceRoot: bound.sourceRoot });
      return { ok: true, pass: result, text: passCommandText(name, result) };
    });
  };
}

export {
  PASS_USAGE, WAITING_NOTE, checkFix, createAgentPassCommand, ledgerPaths, passCommandSource, passCommandText, readPassCommandInput
};
