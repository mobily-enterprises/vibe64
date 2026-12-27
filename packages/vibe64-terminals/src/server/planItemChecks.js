// A plan item's own check, which only Vibe64 runs: `vibe64-helper plan check --item N` runs exactly the test files the
// item's Tests line names, through the runner the Stack declares for them (the Verification command, or its `## Test
// files` entry: namedFilesPlan, the runner's own listing first), on the host's check runner. An item that adds
// behaviour runs red first: the same files on a worktree of the commit the plan's changes start from (the after-plan
// base), in the session's folder beside its source (check-copies/<name>, sessionCheckCopiesPath), never inside the
// project, and removed after (a copy its check left, ended by a restart or a crash, goes with the next check or a host's
// sweep, sweepPlanCheckCopies, never while a running check owns it), with the session's Stack so both runs
// route alike, and the session's installed dependencies, never changed, where they must fail; a file new in the plan
// fails there without a run. Green runs first, on the
// session's tree. A red run that ran nothing says why on the item. Only that record makes the item "Built, tests pass";
// an agent's word never does. A runner Vibe64
// doesn't know, or a host with no check runner, leaves the item Built with the reason and the fix. A check that passed
// on the same tree is never run again: its record comes back (the project's check records, checkRecords.js). A pass
// stays the item's proof after later changes (staleItems); checked again on a changed tree, an item whose test files are
// as they were reuses its earlier run before the change and runs only green. Each run's verdict is read from the tests it
// ran, never its exit (runVerdict.js's judgeRun): a run that ran none of the item's tests proves nothing. A pass's fix
// check (`vibe64-helper pass fix check`, passLedgerCommands.js) runs a finding's tests through the same routing and runs
// (passProof.js), and records nothing here: Genesis judges and keeps its result.
//
// The host runs the checks (its `vibe64-helper check` machinery, on a test machine or where the session is); Vibe64
// supplies the host's check with what it must refuse: the whole Verification while a plan is in Implementation
// (wholeCheckRefusal), and a named-files check that already passed on the same tree (namedCheckRecord).
import { lstat, mkdir, readFile, readdir, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import {
  inspectGenesisVerification, inspectVibe64BrowserSuites, inspectVibe64TestFiles, namedFilesPlan, runnerOf
} from "@local/vibe64-genesis/server";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { execFileCommand } from "@local/vibe64-execution/server/commandSpawner";
import { removeTreeOffThread } from "@local/vibe64-execution/server/removeTree";
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionCheckCopiesPath, sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { MANUAL_PROOF_FORM, workPlanItems, workPlanStep } from "../shared/assistantWorkPlan.js";
import { planRunState } from "../shared/planState.js";
import { currentItemChecks, readItemChecks, readPlanState, readWorkPlan, writeItemCheck } from "./assistantWorkPlan.js";
import { commitNamed, planStartCommit, planStartCopies, sourceGit } from "./afterPlanBase.js";
import { createCheckRecords, treeIdentityOf } from "./checkRecords.js";
import { judgeRun } from "./runVerdict.js";

/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// A composed host registers how it runs checks through this token: { runNamedFiles, runWhole }, each answering
// { command, counts, exit, runId }, or { refusal: { reason, fix } } when it runs nothing, and `runsBrowserChecks()`
// answering whether it runs a Browser suite's files now (browserSuiteRefusal). Without one Vibe64 runs no check, and an
// item stays Built.
const TERMINALS_CHECK_RUNNER_TOKEN = "vibe64.terminals.check-runner";
const NO_CHECK_RUNNER = null;
// How long an item's check waits for the runner's runsBrowserChecks(): one that answers later runs none.
const BROWSER_CHECKS_ANSWER_MS = 10_000;

/**
 * Checks a host's check runner when it is received.
 * @param {unknown} runner
 */
function assertCheckRunner(runner) {
  if (runner === null || runner === undefined) return;
  // readable-check: allow method-probe - input validation: a host's check runner is checked when it is received
  if (typeof runner?.runNamedFiles !== "function" || typeof runner?.runWhole !== "function") {
    throw new TypeError("A host's check runner needs runNamedFiles and runWhole.");
  }
  // readable-check: allow method-probe - input validation: an optional runsBrowserChecks is a method, not a value
  if (runner.runsBrowserChecks !== undefined && typeof runner.runsBrowserChecks !== "function") {
    throw new TypeError("A host's check runner's runsBrowserChecks is a method answering a promise of true or false.");
  }
}

/**
 * Whether the host's runner runs browser checks now, as its runsBrowserChecks() answers within `ms`: false without the
 * method, or when it throws, rejects or answers later (a machines' listing that hangs costs one bounded wait).
 * @param {CheckRunner | null} runner
 * @param {number} ms
 */
async function runsBrowserChecksNow(runner, ms) {
  // readable-check: allow method-probe - optional operation: a host's runner may run browser checks
  if (typeof runner?.runsBrowserChecks !== "function") return false;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return (await Promise.race([Promise.resolve().then(() => runner.runsBrowserChecks()), late])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const checkError = (message, code) => vibe64Error(message, code);

/** package.json's scripts in `folder`, none without one. */
const scriptsIn = (folder) => readFile(path.join(folder, "package.json"), "utf8").then((text) => JSON.parse(text).scripts || {}).catch(() => ({}));

/**
 * The Stack's checks, as a check of named files reads them: its Verification commands, its `## Test files` entries,
 * package.json's scripts and its `## Browser suites`, each with the scripts of its Workdir.
 * @param {string} sourceRoot
 */
async function readStackChecks(sourceRoot) {
  const [verification, testFiles, scripts, suites] = await Promise.all([
    inspectGenesisVerification({ projectRoot: sourceRoot }).then((inspection) => inspection.commands),
    inspectVibe64TestFiles({ projectRoot: sourceRoot }).then((inspection) => inspection.entries),
    scriptsIn(sourceRoot),
    inspectVibe64BrowserSuites({ projectRoot: sourceRoot }).then((inspection) => inspection.suites)
  ]);
  const browserSuites = await Promise.all(suites.map(async (suite) => {
    const workdir = path.join(sourceRoot, suite.workdir || ".");
    const suiteScripts = await scriptsIn(workdir);
    const runner = runnerOf({ argv: suite.argv, scripts: suiteScripts });
    const testDir = runner?.name === "playwright test" ? await playwrightTestDir(workdir, runner.tokens) : null;
    return { ...suite, scripts: suiteScripts, testDir };
  }));
  const parts = await Promise.all(verification.map((part) => withOwnFiles(sourceRoot, part, testFiles, scripts)));
  return { verification: parts, testFiles, scripts, browserSuites };
}

/**
 * A Verification part with where its runner's own config places its test files, as ownedFiles reads them: a Playwright
 * part's `testDir`, a Vitest part's `include`; the part as it is when its config writes none as plain text.
 */
async function withOwnFiles(sourceRoot, part, testFiles, scripts) {
  const runner = runnerOf({ argv: testFiles.find((entry) => entry.label === part.label)?.argv || part.argv, scripts });
  const testDir = runner?.name === "playwright test" ? await playwrightTestDir(sourceRoot, runner.tokens) : null;
  const include = runner?.name === "vitest" ? await vitestInclude(sourceRoot, runner.tokens) : null;
  return { ...part, ...(testDir ? { testDir } : {}), ...(include ? { include } : {}) };
}

// The configs Playwright looks for when its command names none, in its own order (resolveConfigFileFromDirectory).
const PLAYWRIGHT_CONFIGS = Object.freeze([
  "playwright.config.ts", "playwright.config.js", "playwright.config.mts",
  "playwright.config.mjs", "playwright.config.cts", "playwright.config.cjs"
]);

/**
 * Where a Playwright suite's specs are, from its Workdir, when its command names no folder: its config's `testDir` as
 * the config writes it (`testDir: "./tests/e2e"`), the config the command names (`--config`, `-c`) or Playwright's own
 * file. Null when that config writes none as plain text. A test script names no test folder (Genesis, 10 Dec 2026), so
 * a suite's `playwright test` has none to read: until then each spec of a project went to the Node runner, which failed it.
 * @param {string} workdir
 * @param {string[]} tokens the runner's words (runnerOf)
 */
async function playwrightTestDir(workdir, tokens = []) {
  const at = tokens.findIndex((word) => word === "--config" || word === "-c");
  const given = at >= 0 ? tokens[at + 1] : tokens.find((word) => word.startsWith("--config="))?.slice("--config=".length);
  for (const name of given ? [given] : PLAYWRIGHT_CONFIGS) {
    const text = await readFile(path.join(workdir, name), "utf8").catch(() => null);
    if (text === null) continue;
    const found = /\btestDir\s*:\s*(["'`])([^"'`$]+)\1/u.exec(text);
    return found ? path.posix.join(path.posix.dirname(name), found[2]) : null;
  }
  return null;
}

// The configs Vitest looks for when its command names none, in its own order: vitest.config before vite.config.
const VITEST_CONFIGS = Object.freeze(["vitest.config", "vite.config"]
  .flatMap((name) => [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].map((extension) => `${name}${extension}`)));
const QUOTED = /(["'`])([^"'`$]+)\1/gu;

/**
 * The test files a Vitest part runs, from its Workdir: its config's `test.include` as the config writes it (JSKIT's
 * `test: { include: ["tests/client/**\/*.vitest.js"] }`), the config the command names (`--config`, `-c`) or Vitest's
 * own file. Its patterns are from the folder it runs in. Null without a config, or when the config writes no include
 * as plain strings or moves its root.
 * @param {string} workdir
 * @param {string[]} tokens the runner's words (runnerOf)
 */
async function vitestInclude(workdir, tokens = []) {
  const at = tokens.findIndex((word) => word === "--config" || word === "-c");
  const given = at >= 0 ? tokens[at + 1] : tokens.find((word) => word.startsWith("--config="))?.slice("--config=".length);
  for (const name of given ? [given] : VITEST_CONFIGS) {
    const text = await readFile(path.join(workdir, name), "utf8").catch(() => null);
    if (text === null) continue;
    const list = /\btest\s*:\s*\{[^{}]*?\binclude\s*:\s*\[([^\]]*)\]/u.exec(text)?.[1];
    if (list === undefined || /\broot\s*:/u.test(text) || list.replace(QUOTED, "").replace(/[\s,]/gu, "")) return null;
    const patterns = [...list.matchAll(QUOTED)].map((match) => path.posix.normalize(match[2]));
    return patterns.length ? patterns : null;
  }
  return null;
}

const plainPath = (name) => path.posix.normalize(String(name)).replace(/\/+$/u, "");
const isUnder = (file, root) => root === "." || file === root || file.startsWith(`${root}/`);

/**
 * Which files a Verification part's runner owns by its own conventions, as a test (file) => boolean, or null when it
 * says none, so it takes what no part owns (26 Dec 2026, a project's Quality pass: its fix checks gave Playwright specs
 * and Vitest files to `npm test`, the first part, whose runner lists nothing of its own; Node failed each spec). A
 * Playwright part owns the files under the folders its command names, else under its config's testDir; a Vitest part,
 * those its config includes, holding a filter its command names. The part's Verification command names them when its
 * `## Test files` entry, which runs the files, doesn't.
 * @param {{ argv: string[], testDir?: string, include?: string[] }} part the Verification part (withOwnFiles)
 * @param {string[]} command what runs its files: its Test files entry, else its Verification command
 * @param {Record<string, string>} scripts
 */
function ownedFiles(part, command, scripts) {
  const runner = runnerOf({ argv: command, scripts });
  if (runner?.name !== "playwright test" && runner?.name !== "vitest") return null;
  const declared = runnerOf({ argv: part.argv, scripts });
  const operands = (runner.operands.length ? runner.operands : declared?.name === runner.name ? declared.operands : []).map(plainPath);
  if (runner.name === "playwright test") {
    const roots = operands.length ? operands : part.testDir ? [plainPath(part.testDir)] : [];
    return roots.length ? (file) => roots.some((root) => isUnder(plainPath(file), root)) : null;
  }
  if (!part.include && !operands.length) return null;
  const included = (file) => !part.include || part.include.some((pattern) => path.posix.matchesGlob(file, pattern));
  return (file) => included(plainPath(file)) && (!operands.length || operands.some((operand) => plainPath(file).includes(operand)));
}

/**
 * Each Verification part whose runner is Playwright with the files it owns (ownedFiles), as a Browser suite of its own
 * where no `## Browser suites` entry runs its command: its files run only where the host runs browser checks.
 * @param {object} stack the Stack's checks (readStackChecks)
 * @param {string[]} files
 */
function browserPartFiles(stack, files) {
  const scripts = stack.scripts || {};
  const suiteCommands = (stack.browserSuites || []).map((suite) => suite.argv.join(" "));
  return (stack.verification || []).flatMap((part) => {
    const command = (stack.testFiles || []).find((entry) => entry.label === part.label)?.argv || part.argv;
    const runner = runnerOf({ argv: command, scripts });
    const owns = runner?.name === "playwright test" && !suiteCommands.includes(part.argv.join(" ")) && ownedFiles(part, command, scripts);
    const owned = owns ? files.filter(owns) : [];
    return owned.length ? [{ suite: { id: part.label, part: part.label, workdir: ".", argv: part.argv }, runner, owned }] : [];
  });
}

/**
 * Each Browser suite of the Stack with the item's files it runs and its runner: a file under a path the suite's command
 * gives its runner, or under its config's testDir when the command names none (playwrightTestDir), from its Workdir (10
 * Dec 2026: mobilynet's `playwright test tests/e2e` specs went to the Verification's Node runner, which failed them all).
 * @param {{ browserSuites?: object[] }} stack
 * @param {string[]} files
 */
function browserSuiteFiles(stack, files) {
  return (stack.browserSuites || []).map((suite) => {
    const runner = runnerOf({ argv: suite.argv, scripts: suite.scripts });
    const named = runner?.operands?.length ? runner.operands : runner?.name === "playwright test" && suite.testDir ? [suite.testDir] : [];
    const roots = named.map((operand) => path.posix.join(suite.workdir || ".", operand));
    return { suite, runner, owned: files.filter((file) => roots.some((root) => file === root || file.startsWith(`${root}/`))) };
  }).filter(({ owned }) => owned.length > 0);
}

/**
 * Whether the Verification check `run` runs `file` of a Browser suite whose runner is `suiteRunner`: its runner for the
 * file is the suite's own (JSKIT's `npm run test:e2e`, Playwright's), never another that would take it as it is.
 */
const runsSuiteFile = (run, file, suiteRunner) => {
  const planned = run.plan([file]);
  return !planned.refusal && Boolean(suiteRunner) && planned.runner === suiteRunner;
};

/**
 * Why an item check can't run the item's files of a Browser suite, saying how to prove them instead; null when it can
 * run each. It runs a suite's file only through a Verification check that runs that suite (`runs`, given only when the
 * host's runner runs browser checks, `runsBrowserChecks()`): a file no such check runs, or any where the host runs none,
 * is refused, since the Verification's other runners would fail it, and the host's check runner has no browser or test
 * target.
 * @param {ReturnType<typeof browserSuiteFiles>} suites the suites with the item's files they run (browserSuiteFiles)
 * @param {string[]} files
 * @param {{ plan: (files: string[]) => object }[]} [runs] the Verification checks that may run them (plannedRuns)
 */
function browserSuiteRefusal(suites, files, runs = []) {
  for (const { suite, runner, owned: all } of suites) {
    const owned = all.filter((file) => !runs.some((run) => runsSuiteFile(run, file, runner?.name)));
    if (!owned.length) continue;
    const others = files.filter((file) => !owned.includes(file));
    const alsoOthers = `${others.length ? `, and ${others.join(", ")} with \`vibe64-helper check\`` : ""}; then full-tick the item with a line `
      + `under it saying how you proved it: "  ${MANUAL_PROOF_FORM}"`;
    if (suite.part) {
      return {
        browserSuite: suite.id,
        reason: `${owned.join(", ")} ${owned.length === 1 ? "is a test" : "are tests"} of the browser part \`${suite.part}\`, which `
          + "runs only where the host runs browser checks, and this host runs none now.",
        fix: `run \`vibe64-helper playwright test ${owned.join(" ")}\` on a test target and see it fail without the change${alsoOthers}`
      };
    }
    const command = suite.target && runner.name === "playwright test"
      ? `vibe64-helper playwright --target ${suite.target} test ${owned.join(" ")}`
      : `vibe64-helper playwright suite ${suite.id}`;
    return {
      browserSuite: suite.id,
      reason: `${owned.join(", ")} ${owned.length === 1 ? "is a test" : "are tests"} of the browser suite \`${suite.id}\``
        + `${suite.target ? ` (test target \`${suite.target}\`)` : ""}, which an item check can't run: it runs the Verification's `
        + "runners on the host's check runner, with no browser or test target.",
      fix: `run \`${command}\` on the session's tree and see it fail without the item's change${alsoOthers}`
    };
  }
  return null;
}

/**
 * The Verification checks with each Browser suite's file kept from a check that doesn't run that suite: it refuses
 * them, so runNamed asks it with its other files alone and the suite's check with them.
 * @param {ReturnType<typeof browserSuiteFiles>} suites the suites with the item's files they run (browserSuiteFiles)
 * @param {{ label: string, argv: string[], plan: (files: string[]) => object }[]} runs plannedRuns'
 */
function suiteRoutedRuns(suites, runs) {
  const suiteFiles = suites.flatMap(({ runner, owned }) => owned.map((file) => ({ file, runner: runner?.name })));
  return runs.map((run) => {
    const foreign = suiteFiles.filter(({ file, runner }) => !runsSuiteFile(run, file, runner)).map(({ file }) => file);
    if (!foreign.length) return run;
    const plan = (named) => {
      const kept = named.filter((file) => foreign.includes(file));
      return kept.length ? { refusal: { reason: `${kept.join(", ")}: a browser suite's tests, which ${run.label} doesn't run`, fix: "" } } : run.plan(named);
    };
    return { ...run, plan };
  });
}

/**
 * The session's connected copies; null when their records can't be read (Save and Update report those), so nothing that
 * reads them is keyed as though the session had none.
 */
function connectedCopiesOf(session) {
  try {
    return sessionConnectedCopies(session);
  } catch {
    return null;
  }
}

/**
 * The session's tree as one id, the tree's part of a check's key (checkRecords.js): its source's and each connected
 * copy's content and installed dependencies. Null when one can't be read.
 */
async function treeIdentity(session) {
  return treeIdentityOf({ root: sessionSourcePath(session), copies: connectedCopiesOf(session) });
}

/**
 * How each Verification check would run the files, or why it can't: the runner's own command and listing, and
 * `plan(files)` for the same check of fewer of them. A check whose runner takes only some of the files (go test takes
 * only _test.go files) is kept for those: runNamed asks it with them alone. They prove tests, so a part that lints
 * (namedFilesPlan's `lints`) is none of them: a lint of named files is its own check (`vibe64-helper check`). A file a
 * part's runner owns by its own conventions (ownedFiles: a Playwright config's testDir, a Vitest config's include) is that
 * part's alone; a part whose runner owns none takes only files no part owns; a file two parts own is refused by name.
 */
function plannedRuns(stack, files) {
  const runs = [];
  const refusals = [];
  const linted = [];
  const scripts = stack.scripts || {};
  const parts = (stack.verification || []).map((part) => {
    const entry = (stack.testFiles || []).find((candidate) => candidate.label === part.label);
    const command = entry?.argv || part.argv;
    const owns = ownedFiles(part, command, scripts);
    const declared = { listWith: entry?.listWith || null, resultsLike: entry?.resultsLike || null };
    return { label: part.label, command, ...declared, explicit: Boolean(owns), owns: owns || (() => false) };
  });
  // Each file's owner, resolved once before anything runs: the one part whose runner's config places it, or none.
  const owner = new Map();
  for (const file of files) {
    const owners = parts.filter(({ owns }) => owns(file)).map(({ label }) => label);
    if (owners.length > 1) {
      const reason = `${file} is a test file of both ${owners.slice(0, -1).join(", ")} and ${owners.at(-1)}, by their runners' own configs`;
      return { runs: [], conflict: true, refusal: { reason, fix: "make the runners' configs (Playwright's testDir, Vitest's include) place each test file in one part" } };
    }
    if (owners.length === 1) owner.set(file, owners[0]);
  }
  const ownerOf = (file) => owner.get(file);
  for (const { label, command, listWith, resultsLike, explicit } of parts) {
    const named = (given) => namedFilesPlan({ argv: command, files: given, scripts, listWith, resultsLike, tests: true });
    const plan = (given) => {
      const others = given.filter((file) => (explicit ? ownerOf(file) !== label : Boolean(ownerOf(file))));
      if (!others.length) return named(given);
      const whose = explicit ? `not a test file of ${label}` : `a test file of ${[...new Set(others.map(ownerOf))].join(", ")}, not of ${label}`;
      return { refusal: { reason: `${others.join(", ")}: ${whose}`, fix: "" } };
    };
    const planned = named(files);
    if (planned.lints) linted.push(label);
    else if (!plan(files).refusal || files.some((file) => !plan([file]).refusal)) runs.push({ label, argv: command, plan });
    else refusals.push(plan(files).refusal);
  }
  const lints = linted.length
    && { reason: `no part of the Verification runs ${files.join(", ")} as tests: ${linted.join(", ")} only lints`, fix: "declare the project's tests under ## Verification" };
  return { runs, refusal: refusals[0] || lints || { reason: "The Stack declares no Verification check to run them with.", fix: "declare the project's checks under ## Verification" } };
}

/** Sums the runs' numeric counts by name; null when none counted. */
function countsOf(ran) {
  const counted = ran.map((run) => run.counts).filter((counts) => counts && typeof counts === "object");
  if (counted.length === 0) return null;
  const sum = {};
  for (const counts of counted) {
    for (const [name, value] of Object.entries(counts)) if (Number.isFinite(value)) sum[name] = (sum[name] ?? 0) + value;
  }
  return sum;
}

/** A check's own end in a run of several, the failed files its output named, and what its verdict is read with. */
function partOf(run) {
  const { label, command, exit, runId, failedFiles, files, ranWith, runner, cwd, output, report, vouched } = run;
  const kept = Object.entries({ output, report, vouched }).filter(([, value]) => value !== undefined);
  return { label, command, exit, runId, failedFiles, files, ranWith, runner, cwd, ...Object.fromEntries(kept) };
}

/**
 * Runs each file with the Verification check whose runner lists it, each check once with its own files (6 Dec 2026):
 * a check is asked with the files no earlier one took; when its listing names only some of them, the host's refusal
 * says which (`listed`) and the check runs those alone. A file no check lists is refused by name; files a check refused
 * for a reason of its own (it listed them and ran nothing, or never said which it lists), by that refusal. One check's answer is
 * as the host gave it; several are one: their commands, the first exit that isn't 0 (null for a check that answered
 * none, which fails as one check's answer with none does), their counts and their run ids. `ranWith` names each
 * check's label and runner (`unit: node --test`), joined by `; `. Which check a file goes to is plannedRuns's, resolved
 * once by ownership: a file a part's runner owns is asked of that part alone, never offered on to another when its run
 * ran none of it (that run proves nothing, and its verdict says so). Each check's answer keeps what its verdict is read
 * with (runVerdict.js): its files, its runner's name, its label, its folder and its output.
 */
async function runNamed(runner, session, runs, files, cwd, red, connected = []) {
  const ask = (run, named) => {
    const planned = run.plan(named);
    // Files the check's runner doesn't take are refused here, as a host's listing would, saying which it does take.
    if (planned.refusal) return { refusal: { ...planned.refusal, listed: named.filter((file) => !run.plan([file]).refusal) } };
    const { runArgv, listArgv, resultsArgv } = planned;
    // `resultsArgv`: runArgv with the options its runner's per-test report needs (testFileRunners.js), which the host runs.
    const reported = resultsArgv ? { resultsArgv } : {};
    const asked = { session, label: run.label, argv: run.argv, files: named, runArgv, listArgv, cwd, red, ...reported };
    return runner.runNamedFiles(connected.length ? { ...asked, connected } : asked);
  };
  const ran = [];
  let left = [...files];
  // Why files were left, when a check refused them for a reason of its own: a check that listed them and then ran
  // nothing (`failed`), or a host's refusal that didn't say which files its listing names (`unlisted`).
  let failed = null;
  let unlisted = null;
  for (const run of runs) {
    if (left.length === 0) break;
    let named = left;
    let answer = await ask(run, named);
    if (answer?.refusal) {
      // The first such check is the files' own most often: later ones refuse files that were never theirs.
      if (!Array.isArray(answer.refusal.listed)) unlisted ||= answer;
      named = left.filter((file) => (answer.refusal.listed || []).includes(file));
      if (named.length === 0) continue;
      answer = await ask(run, named);
      if (answer?.refusal) {
        failed = answer;
        continue;
      }
    }
    const planned = run.plan(named);
    // Its runner's name as its results are read (`results like` for a runner of the project's own), and as it ran.
    const part = { ...answer, label: run.label, files: named, runner: planned.results?.runner || planned.runner, cwd };
    ran.push({ ...part, ranWith: `${run.label}: ${planned.runner}` });
    left = left.filter((file) => !named.includes(file));
  }
  if (left.length > 0) {
    if (failed || unlisted) return failed || unlisted;
    return {
      refusal: {
        reason: `no part of the Verification lists ${left.join(", ")}`,
        fix: "declare how each Verification part lists its files under the Stack's ## Test files (vibe64-helper spec test-files), "
          + "or name only files a part runs"
      }
    };
  }
  if (ran.length === 1) return ran[0];
  const failing = ran.find((run) => run.exit !== 0);
  return {
    label: ran.map((run) => run.label).join(", "),
    command: ran.map((run) => run.command).join("; "),
    counts: countsOf(ran),
    exit: failing ? failing.exit ?? null : 0,
    runId: ran.map((run) => run.runId).join(" "),
    ranWith: ran.map((run) => run.ranWith).join("; "),
    parts: ran.map(partOf)
  };
}

// The Stack as the session has it now, which routes the red run as it does the green (7 Dec 2026: a base older than its
// `## Test files` section refused every red run, so no item could ever count as tested).
const CURRENT_STACK = ["genesis/stack.md", "genesis/version"];

// The lockfiles that say whether an npm root's installed dependencies are the base's.
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"];

// How long one npm root's dependencies may take to mirror: one `cp` over a node_modules, seconds even for a large one.
const DEPENDENCY_MIRROR_TIMEOUT_MS = 600_000;

/**
 * Mirrors `from` at `to`: real folders, each file a hard link to the installed one, each link as it is (so a workspace
 * package's relative link names the worktree's own package). One `cp` in its own process through the command spawner,
 * since a walk in the editor (a readdir, a link and their paths for each file) took 18.2% of its main thread over a
 * proof run's dependencies (F60, the live profile, 27 Dec 2026). Where hard links are refused (the folders are on
 * different file systems, or a `cp` that has none), a copy of each file in its place, as a second `cp`. What a run adds
 * or removes there stays in the worktree; the session's installed files are never moved, removed or replaced. A single
 * link to the session's node_modules would not do: its workspace packages' relative links would name the session's own
 * packages, and a run's caches would be written into the session's.
 */
async function mirrorTree(from, to) {
  const options = { env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C" }, timeout: DEPENDENCY_MIRROR_TIMEOUT_MS };
  try {
    await execFileCommand("cp", ["-R", "-P", "-l", "--", from, to], options);
  } catch {
    await removeTreeOffThread(to);
    await execFileCommand("cp", ["-R", "-P", "--", from, to], options);
  }
}

const isFolder = (folder) => stat(folder).then((found) => found.isDirectory(), () => false);

/**
 * The session's npm roots, relative to its source ("" for the source itself): each folder whose tracked package.json
 * has an installed node_modules beside it (15 Dec 2026: a source holding an app and a library side by side, each its
 * own npm root, gave the run before the change only the top folder's packages).
 */
async function npmRoots(sourceRoot) {
  const listed = await sourceGit(sourceRoot, ["ls-files", "-z", "--", "package.json", "*/package.json"]);
  // A listing that failed is no source without npm roots: the run before the change would go without its dependencies.
  if (!listed.ok) throw sourceUnread("the session's package.json files", listed.output || listed.code);
  const folders = listed.stdout.split("\0").filter(Boolean).map((file) => path.posix.dirname(file));
  const installed = [];
  for (const root of [...new Set(folders)].sort().map((folder) => (folder === "." ? "" : folder))) {
    if (await isFolder(path.join(sourceRoot, root, "node_modules"))) installed.push(root);
  }
  return installed;
}

/**
 * Gives the base worktree the session's installed dependencies, in each npm root the base holds that has none of its
 * own (the run before the change has no install step of its own), and answers which of those roots' lockfiles differ
 * from the session's: its run then used dependencies the base didn't ask for. None when nothing was reused or the
 * lockfiles agree. A connected copy's worktree gets its copy's the same way.
 * @returns {Promise<string[]>} the lockfiles that differ, relative to `sourceRoot`
 */
async function reuseDependencies(sourceRoot, folder, base) {
  const differ = [];
  for (const root of await npmRoots(sourceRoot)) {
    const target = path.join(folder, root, "node_modules");
    if (!(await isFolder(path.join(folder, root))) || await lstat(target).then(() => true, () => false)) continue;
    await mirrorTree(path.join(sourceRoot, root, "node_modules"), target);
    for (const name of LOCKFILES) {
      const file = path.posix.join(root, name);
      const here = await readFile(path.join(sourceRoot, file), "utf8").catch(() => null);
      if (here === null) continue;
      const there = await sourceGit(sourceRoot, ["show", `${base}:${file}`]);
      if (!there.ok || there.stdout !== here) differ.push(file);
    }
  }
  return differ;
}

/** Where a connected copy's file is named beside the source's: the copy's folder in the session (connected/<name>). */
const connectedFile = (name, file) => path.posix.join("connected", name, file);

// A read of the session's source that failed: it answers nothing about what it read, so the check that asked is refused,
// naming the read (F18, 26 Dec 2026: a Git read the managed host's execution helper timed out answered "the fix commit
// doesn't hold its changed spec", which then ran on the parent as the parent's own spec, passed, and gave red exit 0).
const SOURCE_UNREAD = "vibe64_check_source_unread";
const SOURCE_UNREAD_FIX = "run the check again";

/** The refusal of a check whose read of `what` failed with `why`. */
function sourceUnread(what, why) {
  const said = String(why || "it answered nothing").trim().split("\n")[0];
  return Object.assign(new Error(`Vibe64 couldn't read ${what}: ${said}`), { code: SOURCE_UNREAD });
}

/** A check's answer to a read that failed (sourceUnread), as the refusal it is; any other error is thrown again. */
function unreadRefusal(error) {
  if (error?.code !== SOURCE_UNREAD) throw error;
  return { refusal: { reason: error.message, fix: SOURCE_UNREAD_FIX } };
}

/** Whether the session's source holds `file` as a file now; only its absence answers no, any other failed read throws. */
const isSourceFile = (sourceRoot, file) => stat(path.join(sourceRoot, file)).then((found) => found.isFile(), (error) => {
  if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
  throw sourceUnread(`${file} in the session's source`, error?.message || error);
});

/**
 * Whether commit `commit` of the source holds `file`: Git's listing of that path there, which names it when the commit
 * holds it and is empty when it doesn't. A listing that failed (a refused or timed-out command, an unreadable commit)
 * throws: it never answers "not held".
 */
async function commitHolds(sourceRoot, commit, file, git = sourceGit) {
  const listed = await git(sourceRoot, ["ls-tree", "-z", "--full-tree", commit, "--", file]);
  if (!listed.ok) throw sourceUnread(`${file} at ${String(commit).slice(0, 12)}`, listed.output || listed.code);
  return listed.stdout.split("\0").some((entry) => / blob [0-9a-f]+\t/u.test(entry) && entry.slice(entry.indexOf("\t") + 1) === file);
}

/**
 * The named files the change holds and the base commit doesn't: new in the change, so what they test didn't exist there
 * either. The change is the session's source, or commit `from` when given (a fix commit: only the files it holds, so
 * a file the session's tree holds that the commit doesn't is never counted new). A name the change doesn't hold (a
 * runner's name for another checkout's file) runs on the base.
 */
async function newOnBase(sourceRoot, base, files, from = null, git = sourceGit) {
  const absent = [];
  for (const file of files) {
    const held = from ? await commitHolds(sourceRoot, from, file, git) : await isSourceFile(sourceRoot, file);
    if (held && !(await commitHolds(sourceRoot, base, file, git))) absent.push(file);
  }
  return absent;
}

/** Whether a run before the change has files that fail there without a run: new in the change, or of a part it lacks. */
const unrunOnBase = (red) => red?.newOnBase?.length > 0 || red?.newPartOnBase?.length > 0;

// What a run that ran none of its named tests, or whose results can't be read, is told to do (runVerdict.js).
const NOTHING_PROVEN_FIX = "make the Stack's runner for these files run their tests and print a report Vibe64 reads (vibe64-helper "
  + "spec test-files), or name only files a part runs, then check again";

/**
 * The files whose Verification part the base's own Stack doesn't declare, by its label or its command (7 Dec 2026: a
 * part the plan added, whose runner the base doesn't have, so its files can't run there): the part that ran each file
 * is the green run's, and what the base declares is its Stack read before the session's is put there. Like a file new
 * in the plan, what they test didn't exist there either. None when the base's Stack can't be read or declares no
 * Verification: then every file runs, and a run that can't says why.
 * @param {{ label: string, files?: string[], parts?: { label: string, files?: string[] }[] }} green
 * @param {{ label: string, argv: string[] }[]} current the session's Verification
 * @param {{ label: string, argv: string[] }[] | null} based the base's Verification
 */
function newPartFiles(green, current, based) {
  if (!based?.length) return [];
  const onBase = (label) => {
    const argv = JSON.stringify(current.find((entry) => entry.label === label)?.argv || null);
    return based.some((entry) => entry.label === label || JSON.stringify(entry.argv) === argv);
  };
  const ranBy = Array.isArray(green.parts) ? green.parts : [green];
  return ranBy.filter((part) => !onBase(part.label)).flatMap((part) => part.files || []);
}

/**
 * Runs `run` in a worktree of `base` beside the source (the session's check-copies/<name>) that holds the item's test files
 * and the Stack as the session has them now, or as commit `from` holds them when given (a pass's fix commit: never the
 * session's tree, whose uncommitted files no commit proves), and removes it after. The files reach it through Git's own
 * objects, so it holds exactly their content, made as every worktree file is. Each connected copy in `starts` gets a
 * worktree of its start commit beside it (<name>-connected/<copy>), with the copy's installed dependencies, which `run`
 * gets as `connected` for the host to use in place of the copies.
 */
async function withPreChangeWorktree(sourceRoot, base, files, run, readStack, starts = [], from = null, git = sourceGit) {
  const copies = sessionCheckCopiesPath(sourceRoot);
  const folder = path.join(copies, `plan-check-${randomUUID().slice(0, 8)}`);
  // Owned before anything is made, so no sweep (this check's own, another's, the host's hourly one) takes it.
  const owned = ownCheckCopy(sourceRoot, folder);
  const connected = [];
  try {
    await sweepCheckCopies(sourceRoot, starts);
    await mkdir(copies, { recursive: true });
    const added = await sourceGit(sourceRoot, ["worktree", "add", "--detach", folder, base]);
    if (!added.ok) throw new Error(`Git could not make a worktree of ${base}: ${added.stdout}`.trim());
    // Only what the source (or `from`) holds: a runner's name for another checkout's file is that runner's to find. A
    // worktree of `from` itself already holds them.
    const held = [];
    for (const file of from === base ? [] : [...CURRENT_STACK, ...files]) {
      if (from ? await commitHolds(sourceRoot, from, file, git) : await isSourceFile(sourceRoot, file)) held.push(file);
    }
    // The base's own Verification, read before the session's Stack is put there.
    const based = await readStack(folder).then((checks) => checks.verification || [], () => null);
    for (const file of held) {
      const blob = await sourceGit(sourceRoot, from ? ["rev-parse", "--verify", `${from}:${file}`] : ["hash-object", "-w", "--", file]);
      if (!blob.ok) throw new Error(`Git could not read ${file}.`);
      const staged = await sourceGit(folder, ["update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},${file}`]);
      const written = staged.ok && await sourceGit(folder, ["checkout-index", "--force", "--", file]);
      if (!written?.ok) throw new Error(`Git could not put ${file} in the worktree.`);
    }
    const differ = await reuseDependencies(sourceRoot, folder, base);
    for (const start of starts) {
      const there = path.join(`${folder}-connected`, start.name);
      await mkdir(path.dirname(there), { recursive: true });
      const made = await sourceGit(start.path, ["worktree", "add", "--detach", there, start.commit]);
      if (!made.ok) throw new Error(`Git could not make a worktree of ${start.name} at ${start.commit}: ${made.stdout}`.trim());
      connected.push({ ...start, there });
      differ.push(...(await reuseDependencies(start.path, there, start.commit)).map((file) => connectedFile(start.name, file)));
    }
    const dependencies = differ.length ? `base dependencies differ from the session's (${differ.join(", ")})` : "";
    const answer = await run(folder, based, connected.map(({ name, there }) => ({ name, path: there })));
    return dependencies && answer ? { ...answer, dependencies } : answer;
  } finally {
    // What can't be removed now stays for the next sweep, which says why; the check's own answer is not lost to it.
    const left = (promise) => promise.catch(() => null);
    for (const start of connected) {
      await left(removeWorktree(start.path, start.there));
      await left(pruneWorktrees(start.path));
    }
    await left(removeWorktree(sourceRoot, `${folder}-connected`, { registered: false }));
    await left(removeWorktree(sourceRoot, folder));
    await left(pruneWorktrees(sourceRoot));
    owned.release();
  }
}

// The copies a plan check makes: `plan-check-<8 hex>` and its `-connected` folder, in the session's check-copies (since
// 8 Dec 2026), or inside the source's .worktrees before then. Only these names are Vibe64's in .worktrees: an agent's
// own worktrees live there too.
const PLAN_CHECK_COPY = /^plan-check-[0-9a-f]{8}(?:-connected)?$/u;
const LEGACY_CHECK_COPIES_FOLDER = ".worktrees";
// The copy folders each session's running item checks own, by the session's source: a sweep never takes one.
// readable-check: allow no-process-state - per-process: the copies this process's running item checks made and own
const ownedCheckCopies = new Map();

/** Records `folder` (and its `-connected` folder) as owned by a running check of the session at `sourceRoot`. */
function ownCheckCopy(sourceRoot, folder) {
  const owned = ownedCheckCopies.get(sourceRoot) || new Set();
  ownedCheckCopies.set(sourceRoot, owned.add(folder));
  return {
    release() {
      owned.delete(folder);
      if (owned.size === 0 && ownedCheckCopies.get(sourceRoot) === owned) ownedCheckCopies.delete(sourceRoot);
    }
  };
}

const isOwned = (sourceRoot, folder) => ownedCheckCopies.get(sourceRoot)?.has(folder.replace(/-connected$/u, "")) === true;

// How long `du` may take over one copy: a copy is one checkout (and its connected copies), a few seconds at most.
const DISK_USAGE_TIMEOUT_MS = 60_000;

/**
 * The bytes a tree takes on disk, each file once, never following a link: one `du -sk`, in its own process through the
 * command spawner, since a walk of every entry in the editor (an lstat and a readdir each) took 3.7% of its main thread
 * (the live profile, 26 Dec 2026). 0 when du can't say; what it read of a tree with an unreadable folder when it can.
 */
async function treeBytes(target) {
  const said = await execFileCommand("du", ["-sk", "--", target], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C" },
    timeout: DISK_USAGE_TIMEOUT_MS
  }).catch((error) => ({ stdout: String(error?.stdout || "") }));
  const kibibytes = Number(/^(\d+)\s/u.exec(said.stdout)?.[1] || 0);
  return kibibytes * 1024;
}

/** The repository a linked worktree at `folder` belongs to, from its `.git` file; "" when it names none. */
async function worktreeRepository(folder) {
  const pointer = await readFile(path.join(folder, ".git"), "utf8").catch(() => "");
  const gitdir = /^gitdir: (.+)$/mu.exec(pointer)?.[1]?.trim() || "";
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  const at = gitdir.lastIndexOf(marker);
  return at > 0 ? gitdir.slice(0, at) : "";
}

/** `git worktree prune` in `repository`, throwing what Git said when it fails. */
async function pruneWorktrees(repository) {
  const pruned = await sourceGit(repository, ["worktree", "prune"]);
  if (!pruned.ok) throw new Error(`git worktree prune failed in ${repository}: ${pruned.stdout}`.trim());
}

/**
 * Removes the worktree `folder` of `repository` (`git worktree remove --force`), then whatever is left of it, throwing
 * what each said when the folder can't be removed. A folder that is no registered worktree (`registered: false`, a
 * `-connected` folder holding other repositories' worktrees) is removed as a tree, off the editor's main thread
 * (removeTreeOffThread): a copy's dependencies are thousands of files.
 */
async function removeWorktree(repository, folder, { registered = true } = {}) {
  const removed = registered ? await sourceGit(repository, ["worktree", "remove", "--force", folder]) : { ok: true };
  try {
    await removeTreeOffThread(folder);
  } catch (error) {
    const git = removed.ok ? "" : `git worktree remove failed: ${removed.stdout}`.trim();
    throw new Error([git, `the folder could not be removed: ${error?.message || error}`].filter(Boolean).join("; "));
  }
}

/** The leftover plan-check copies of the session at `sourceRoot`, in its check-copies and its source's .worktrees. */
async function planCheckCopies(sourceRoot) {
  const copies = [];
  for (const folder of [sessionCheckCopiesPath(sourceRoot), path.join(sourceRoot, LEGACY_CHECK_COPIES_FOLDER)]) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && PLAN_CHECK_COPY.test(entry.name)) copies.push(path.join(folder, entry.name));
    }
  }
  return copies;
}

// Each session's running sweep, by its source: a second caller joins it, so each copy is measured and removed once (F57).
// readable-check: allow no-process-state - per-process: the sweeps this process is running, joined while they run
const runningSweeps = new Map();

/**
 * Removes the session's plan-check copies no running check owns (the sweep's work, sweepPlanCheckCopies), pruning
 * the worktrees Git keeps of them in the source and in each repository a connected one was made of.
 * @param {string} sourceRoot
 * @param {{ path: string }[] | null} connectedCopies the session's connected copies, when known
 */
function sweepCheckCopies(sourceRoot, connectedCopies) {
  const key = sourceRoot ? path.resolve(sourceRoot) : "";
  if (!runningSweeps.has(key)) runningSweeps.set(key, sweepOnce(sourceRoot, connectedCopies).finally(() => runningSweeps.delete(key)));
  return runningSweeps.get(key);
}

async function sweepOnce(sourceRoot, connectedCopies) {
  const result = { removed: [], kept: [], errors: [] };
  if (!sourceRoot) return result;
  const repositories = new Set([sourceRoot, ...(connectedCopies || []).map((copy) => copy.path)]);
  for (const folder of await planCheckCopies(sourceRoot)) {
    if (isOwned(sourceRoot, folder)) {
      result.kept.push({ path: folder, reason: "a running item check uses it" });
      continue;
    }
    const connected = folder.endsWith("-connected");
    if (connected) {
      for (const name of await readdir(folder).catch(() => [])) {
        const repository = await worktreeRepository(path.join(folder, name));
        if (repository) repositories.add(repository);
      }
    }
    const bytes = await treeBytes(folder);
    try {
      await removeWorktree(sourceRoot, folder, { registered: !connected });
      result.removed.push({ path: folder, bytes });
    } catch (error) {
      result.errors.push({ path: folder, error: error.message });
    }
  }
  if (result.removed.length) {
    for (const repository of repositories) {
      if (!(await isFolder(repository))) continue;
      await pruneWorktrees(repository).catch((error) => result.errors.push({ path: repository, error: error.message }));
    }
  }
  const copies = sessionCheckCopiesPath(sourceRoot);
  if ((await readdir(copies).catch(() => null))?.length === 0) {
    await rmdir(copies).catch((error) => {
      // Another check may have just made its copy there.
      if (error?.code !== "ENOTEMPTY" && error?.code !== "ENOENT") result.errors.push({ path: copies, error: error.message });
    });
  }
  return result;
}

/**
 * Removes the session's plan-check copies that outlived their check (a restart, a crash or a killed process ends one
 * before its own removal): each `check-copies/plan-check-*` and its `-connected` folder, and each older
 * `<source>/.worktrees/plan-check-<8 hex>`, but never one a running item check owns, nor any other `.worktrees` folder.
 * Each is removed as a worktree, then as a tree, then pruned from Git; what fails is reported, never ignored. An empty
 * check-copies folder goes too.
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @returns {Promise<{ removed: { path: string, bytes: number }[], kept: { path: string, reason: string }[],
 *   errors: { path: string, error: string }[] }>}
 */
function sweepPlanCheckCopies(session) {
  return sweepCheckCopies(sessionSourcePath(session), connectedCopiesOf(session));
}

/**
 * Checks item `number` of the active plan: runs its named test files red, then green, and records the run. A host's
 * runner with `endPlanCheck` hears when the check ends, once, after its runs, however it ends, and its runs say they
 * are an item's own check (`itemCheck`): it may keep a run's place (its machine, its turn) for the check's next run
 * until then, so the run before the change never queues again behind other checks (7 Dec 2026: each run of one item
 * was placed and waited apart). Both name the item (`item`): checks of different items of one session run at once
 * (planCheckRuns.js keys them by session and item), so a host keeps each item's place apart (24 Dec 2026: a host that
 * kept one place per session let one item's check end another's).
 * @param {object} context the plan's context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session the session, with its metadata
 * @param {number} number the item, numbered from 1
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, now?: () => Date,
 *   browserChecksMs?: number }} [options] `browserChecksMs`: how long to wait for the runner's runsBrowserChecks()
 */
async function checkPlanItem(context, session, number, options = {}) {
  const runner = options.runner ?? NO_CHECK_RUNNER;
  // readable-check: allow method-probe - optional operation: a host's runner may hear when an item's check ends
  if (typeof runner?.endPlanCheck !== "function") return checkItem(context, session, number, options);
  const itemRuns = { ...runner, runNamedFiles: (request) => runner.runNamedFiles({ ...request, itemCheck: true, item: number }) };
  try {
    return await checkItem(context, session, number, { ...options, runner: itemRuns });
  } finally {
    await runner.endPlanCheck({ session, item: number });
  }
}

/**
 * The Verification checks that run `files` (plannedRuns), each Browser suite's files kept to a check that runs that
 * suite, or why they can't run: a suite's file runs only where the host's runner runs browser checks now, asked once and
 * only when `files` name such a file. The one routing an item's check and a pass's fix check share.
 * @param {object} declared the Stack's checks (readStackChecks)
 * @param {string[]} files
 * @param {CheckRunner | null} runner
 * @param {number} browserChecksMs how long to wait for the runner's runsBrowserChecks()
 * @returns {Promise<{ runs: object[], refusal?: undefined } | { refusal: { reason: string, fix: string } }>}
 */
async function namedFileRuns(declared, files, runner, browserChecksMs) {
  const { runs: planned, refusal, conflict } = plannedRuns(declared, files);
  if (conflict) return { refusal };
  const suites = [...browserSuiteFiles(declared, files), ...browserPartFiles(declared, files)];
  const browserRuns = suites.length && await runsBrowserChecksNow(runner, browserChecksMs) ? planned : [];
  const browser = browserSuiteRefusal(suites, files, browserRuns);
  if (browser) return { refusal: browser };
  const runs = suiteRoutedRuns(suites, planned);
  return runs.length ? { runs } : { refusal };
}

/**
 * The run before the change: `files` on a worktree of `base` beside the source (withPreChangeWorktree), routed as the
 * green run was, with the files and Stack as the session has them, or as commit `from` holds them (a pass's fix). A
 * file `base` doesn't hold (new in the change), or whose Verification part `base`'s Stack doesn't declare, fails there
 * without a run (`newOnBase`, `newPartOnBase`). Answers what ran (`command`, `counts`, `exit`, `runId`, `verdict`: what
 * its tests say (runVerdict.js's judgeRun), null when it answered no exit; `dependencies` when the base's lockfiles
 * differ), with `base` and the connected copies' starts, or `{ refusal, dependencies? }` when its run ran nothing.
 * The one red run an item's check and a pass's fix check share.
 * @param {{ runner: CheckRunner, session: object, runs: object[], files: string[], green: object, declared: object,
 *   stack: (sourceRoot: string) => Promise<object>, base: string, starts?: { name: string, path: string, commit: string }[],
 *   from?: string | null, git?: typeof sourceGit }} input `git`: the source's Git reads (afterPlanBase.js's sourceGit)
 */
function runBeforeChange(input) {
  // A read of the source that failed (sourceUnread) refuses the red run, naming it: never a file taken as unheld or new.
  return beforeChange(input).catch(unreadRefusal);
}

async function beforeChange({ runner, session, runs, files, green, declared, stack, base, starts = [], from = null, git = sourceGit }) {
  const sourceRoot = sessionSourcePath(session);
  const absent = await newOnBase(sourceRoot, base, files, from, git);
  const existing = files.filter((file) => !absent.includes(file));
  let newPart = [];
  const runRed = async (folder, based, connected) => {
    newPart = newPartFiles(green, declared.verification || [], based).filter((file) => existing.includes(file));
    const left = existing.filter((file) => !newPart.includes(file));
    return left.length ? runNamed(runner, session, runs, left, folder, true, connected) : null;
  };
  const red = existing.length === 0 ? null : await withPreChangeWorktree(sourceRoot, base, existing, runRed, stack, starts, from, git);
  const differ = red?.dependencies ? { dependencies: red.dependencies } : {};
  if (red?.refusal) return { refusal: red.refusal, ...differ };
  // Its verdict, read from the tests it ran (runVerdict.js), for a run that answered an exit; null for none.
  const verdict = red && Number.isInteger(red.exit) ? judgeRun(red, "red") : null;
  const ranRed = red
    ? { command: red.command, counts: red.counts ?? null, exit: red.exit, runId: red.runId, ranWith: red.ranWith, verdict, ...differ } : {};
  const onStart = starts.length ? { connected: starts.map(({ name, commit }) => ({ name, commit })) } : {};
  const unrun = { ...(absent.length ? { newOnBase: absent } : {}), ...(newPart.length ? { newPartOnBase: newPart } : {}) };
  return { ...ranRed, ...unrun, base, ...onStart };
}

/** checkPlanItem's check of the item, with the runner its runs go to. */
async function checkItem(context, session, number, {
  runner = NO_CHECK_RUNNER, stack = readStackChecks, now = () => new Date(), browserChecksMs = BROWSER_CHECKS_ANSWER_MS
} = {}) {
  const plan = await readWorkPlan(context);
  if (plan?.status !== "active") throw checkError("There is no active plan to check an item of.", "vibe64_plan_check_plan_inactive");
  const entry = workPlanItems(plan.text).items[Number(number) - 1];
  if (!Number.isSafeInteger(number) || !entry) throw checkError(`The plan has no item ${number}: name an item by its number (1 for the first).`, "vibe64_plan_check_item_missing");
  const tests = entry.tests;
  if (tests?.refactor) {
    return {
      item: number,
      refactor: true,
      message: `Item ${number} changes no behaviour (Tests: refactor): it names no tests of its own and needs no red run; the plan's whole ` +
        `Verification at its end proves it. No item check covers it, so full-tick it with a line under it saying how you proved it: "  ${MANUAL_PROOF_FORM}".`
    };
  }
  if (!tests?.files.length) {
    throw checkError(`Item ${number} names no tests: Senior writes an indented Tests line under it (Tests: \`file\`, or Tests: refactor).`, "vibe64_plan_check_tests_missing");
  }
  const files = tests.files;
  const sourceRoot = sessionSourcePath(session);
  const record = { item: number, title: entry.title, files, at: now().toISOString() };
  const save = async (fields) => {
    const saved = { ...record, ...fields };
    await writeItemCheck(context, saved);
    return { item: number, check: saved };
  };
  let declared;
  try {
    declared = await stack(sourceRoot);
  } catch (error) {
    return save({ passed: false, reason: `The Stack's checks can't be read: ${error?.message || error}`, fix: "make genesis/stack.md read again (genesis check)" });
  }
  const { runs, refusal } = await namedFileRuns(declared, files, runner, browserChecksMs);
  if (refusal) return save({ passed: false, ...refusal });
  if (!runner) {
    return save({ passed: false, reason: "This host runs no checks for Vibe64, so no recorded run can prove the item.", fix: "a host that runs checks (vibe64-helper check) records them" });
  }
  const tree = await treeIdentity(session);
  const earlier = (await readItemChecks(context)).find((check) => check.item === number && check.title === entry.title &&
    JSON.stringify(check.files) === JSON.stringify(files) && check.passed === true);
  if (earlier && Boolean(tree) && earlier.tree === tree) return { item: number, check: earlier, already: true };
  const digests = await redInputDigests(sourceRoot, files, connectedCopiesOf(session) || []);
  let green;
  try {
    green = await runNamed(runner, session, runs, files, sourceRoot, false);
  } catch (error) {
    return save({ passed: false, tree, reason: `Its run on the session's tree could not be made: ${error?.message || error}`, fix: "run the item's check again" });
  }
  if (green?.refusal) return save({ passed: false, tree, ...green.refusal });
  const { label, command, exit, runId } = green;
  const ran = { label, command, counts: green.counts ?? null, exit, runId, ranWith: green.ranWith, tree, fileDigests: digests };
  if (green.exit !== 0) return save({ passed: false, ...ran, reason: `Its tests fail: ${green.command} exited ${green.exit}.`, fix: "" });
  // What the green run's tests say, never its exit alone: one that ran none of them proves nothing (F44).
  const greenVerdict = judgeRun(green, "green");
  if (!greenVerdict.ok) {
    return save(greenVerdict.proven
      ? { passed: false, ...ran, reason: `Its tests fail: ${greenVerdict.refusal.reason}.`, fix: "" }
      : { passed: false, ...ran, reason: `Its run on the session's tree proves nothing: ${greenVerdict.refusal.reason}.`, fix: NOTHING_PROVEN_FIX });
  }
  const base = await planStartCommit(session) || await commitNamed(sourceRoot, "HEAD");
  const short = base.slice(0, 12);
  // Each connected repository as it was where the plan began, as the source is (ticket #88, 14 Dec 2026).
  const starts = await planStartCopies(session, base);
  // The earlier pass's run before the change still holds while its base, the connected copies' starts, the test files
  // and what routes and installs them are as they were then, and only when its verdict was read from its tests
  // (`judged`, F44): a pass recorded from an exit alone runs red again.
  if (earlier?.red?.judged === true && earlier.red.base === base && sameStarts(earlier.red.connected, starts)
    && sameDigests(files, earlier.fileDigests, digests)) {
    return save({ passed: true, ...ran, red: earlier.red, redReusedFrom: earlier.redReusedFrom || earlier.at });
  }
  let before;
  try {
    before = await runBeforeChange({ runner, session, runs, files, green, declared, stack, base, starts });
  } catch (error) {
    const reason = `Its run before the change (on ${short}) could not be made: ${error?.message || error}`;
    return save({ passed: false, ...ran, reason, fix: "run the item's check again" });
  }
  if (before.refusal) {
    const { reason, fix } = before.refusal;
    const also = before.dependencies ? ` (${before.dependencies})` : "";
    return save({ passed: false, ...ran, red: before, reason: `Its run before the change (on ${short}) ran nothing: ${reason}${also}`, fix });
  }
  const unrun = unrunOnBase(before);
  // A run that answered no exit (one check's, or one of several) gave no result, as on the green side: it never says
  // the tests pass before the change.
  if (before.command !== undefined && !Number.isInteger(before.exit) && !unrun) {
    return save({
      passed: false,
      ...ran,
      red: before,
      reason: `Its run before the change (on ${short}) gave no result: ${before.command} answered no exit.`,
      fix: "run the item's check again"
    });
  }
  // What the run's tests say, never its exit: a run that ran none of them, or can't be read, proves nothing (F44).
  const redVerdict = before.verdict || null;
  if (redVerdict && !redVerdict.proven) {
    return save({
      passed: false,
      ...ran,
      red: before,
      reason: `Its run before the change (on ${short}) proves nothing: ${redVerdict.refusal.reason}.`,
      fix: NOTHING_PROVEN_FIX
    });
  }
  if (!unrun && !redVerdict?.ok) {
    return save({
      passed: false,
      ...ran,
      red: before,
      reason: `Its tests pass before the change too (on ${short}), so they prove nothing about it.`,
      fix: "make the item's tests fail without its change"
    });
  }
  // A part judged by its exit because its entry declares no `results like` says so on the record (runVerdict.js).
  const notes = [...new Set([...greenVerdict.notes || [], ...redVerdict?.notes || []])];
  return save({ passed: true, ...ran, red: { ...before, judged: true }, ...(notes.length ? { notes } : {}) });
}

/**
 * The content digest (sha256) on the session's tree of what its run before the change takes from it: the item's test
 * files, the Stack that routes them, and each npm root's package.json, lockfiles and installed dependencies' record,
 * the source's and each connected copy's (connected/<name>/...); null for a file that isn't there.
 * @param {string} sourceRoot
 * @param {string[]} files the item's test files
 * @param {{ name: string, path: string }[]} copies the session's connected copies
 */
async function redInputDigests(sourceRoot, files, copies = []) {
  const installed = async (root) => (await npmRoots(root))
    .flatMap((npmRoot) => ["package.json", ...LOCKFILES, "node_modules/.package-lock.json"].map((name) => path.posix.join(npmRoot, name)));
  const read = (root, file) => readFile(path.join(root, file)).then(sha256Hex, () => null);
  const digests = {};
  for (const file of [...files, ...CURRENT_STACK, ...await installed(sourceRoot)]) digests[file] = await read(sourceRoot, file);
  for (const copy of copies) {
    for (const file of await installed(copy.path)) digests[connectedFile(copy.name, file)] = await read(copy.path, file);
  }
  return digests;
}

/** Whether the item's test files are known and every input is as it was. */
const sameDigests = (files, then, now) => files.every((file) => Boolean(then?.[file])) && JSON.stringify(then) === JSON.stringify(now);
/** Whether the connected copies start where they did for an earlier run before the change (its red's `connected`). */
const sameStarts = (then, now) => JSON.stringify(then || []) === JSON.stringify(now.map(({ name, commit }) => ({ name, commit })));

/**
 * The plan's full-ticked items that name test files and that nothing proves: `failed`, its last check failed;
 * `unchecked`, no record of the item as it is now worded (its title or Tests line changed since). A recorded pass stays
 * the item's proof after later changes, and a Checked line by hand is the item's proof whatever its records say (the
 * owner's decision, 24 Dec 2026: the fixer's own recorded red-then-green run proves the item, and no separate plan check
 * per item is demanded again before handoff). Items proven another way never count: `Tests: refactor`.
 * @param {object} context the plan's context
 * @param {{ text: string }} plan
 * @returns {Promise<{ failed: number[], unchecked: number[] }>}
 */
async function staleItems(context, plan) {
  const records = new Map(currentItemChecks(plan.text, await readItemChecks(context)).map((record) => [record.item, record]));
  const found = { failed: [], unchecked: [] };
  for (const entry of workPlanItems(plan.text).items) {
    if (!entry.checked || entry.tests?.refactor || !entry.tests?.files.length || entry.byHand) continue;
    const record = records.get(entry.item);
    if (!record) found.unchecked.push(entry.item);
    else if (record.passed !== true) found.failed.push(entry.item);
  }
  return found;
}

// How refuseStaleChecks names each kind of item that nothing proves, one item or several.
const NOT_PROVEN_NOW = Object.freeze({
  failed: ["failed its last check", "failed their last check"],
  unchecked: ["has no recorded check of its title and Tests line as they are now", "have no recorded check of their titles and Tests lines as they are now"]
});

/**
 * Refuses a report that the plan is finished, or its completion, while a ticked item has neither a passed check nor a
 * Checked line by hand (staleItems), naming those items and why.
 * @param {object} context the plan's context
 * @param {{ text: string }} plan
 */
async function refuseStaleChecks(context, plan) {
  const found = await staleItems(context, plan);
  const named = Object.entries(NOT_PROVEN_NOW).filter(([kind]) => found[kind].length > 0).map(([kind, [one, several]], index) => {
    const items = found[kind];
    return `${index === 0 ? "Item" : "item"}${items.length === 1 ? "" : "s"} ${items.join(", ")} ${items.length === 1 ? one : several}`;
  });
  if (named.length) {
    const { failed, unchecked } = found;
    throw vibe64Error(
      `${named.join("; ")}: run vibe64-helper plan check --item N for each, or write its Checked line by hand naming the ` +
        "fixer's red-then-green run (its check ids and counts), then report again.",
      "vibe64_work_plan_checks_stale",
      { status: 409, params: { items: [...failed, ...unchecked].sort((a, b) => a - b), failed, unchecked } }
    );
  }
}

/**
 * Whether the checkout at `treeRoot` is the plan's starting tree: the commit its changes start from (planStartCommit),
 * with nothing changed or added.
 */
async function startingTree(session, treeRoot) {
  const start = await planStartCommit(session);
  if (!start || await commitNamed(treeRoot, "HEAD") !== start) return false;
  const status = await sourceGit(treeRoot, ["status", "--porcelain"]);
  return status.ok && status.stdout.trim() === "";
}

/**
 * Why the host's check refuses the whole Verification now: a plan's turns never run it, in Implementation (until every
 * item is proven) or once every item is proven while the plan is Building (its Review and Deslop, or a fix after its
 * final check failed), except on the plan's starting tree (12 Dec 2026): a checkout of the commit its changes start
 * from with nothing changed, the code before the plan, which any plan may measure once, its record answering any run
 * after (a test pass's measurement before its work; its final check is the one after). Null when it may run.
 * @param {object} context the plan's context
 * @param {{ session?: { sessionId: string, metadata?: Record<string, string> }, treeRoot?: string }} [check] the session
 *   and the checkout the check runs from
 */
async function wholeCheckRefusal(context, { session, treeRoot } = {}) {
  const plan = await readWorkPlan(context).catch(() => null);
  if (plan?.status !== "active") return null;
  if (workPlanStep(plan)?.step !== "implementation" && planRunState(await readPlanState(context).catch(() => null)) !== "working") return null;
  if (session && treeRoot && await startingTree(session, treeRoot)) return null;
  const start = session ? await planStartCommit(session) : "";
  return "A plan's turns never run the whole Verification: run an item's own tests with vibe64-helper plan check --item N."
    + (start ? ` Only the code before the plan's changes runs whole: from a worktree of ${start}, its starting commit, with nothing changed.` : "");
}

/**
 * The project's check records as a plan's own calls reach them: over the project's state root in the context, with no
 * Development Env (its named checks keyed as they always were: their command, files and tree).
 */
function recordsOf(context) {
  return createCheckRecords({
    stateRoot: async () => context.runtime.stateRoot,
    environment: async () => ({}),
    copiesOf: connectedCopiesOf
  });
}
// A named check as its runner was asked it, its files in one order.
const namedArgv = ({ argv, files }) => (files.length > 0 ? [...argv, "--", ...[...files].sort()] : argv);

/**
 * The passed record of a named-files check on the session's tree as it is now, which the host's check returns rather
 * than running it again; null when none passed on this tree.
 * @param {object} context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {{ argv: string[], files: string[] }} check
 */
async function namedCheckRecord(context, session, check) {
  const records = recordsOf(context);
  const source = sessionSourcePath(session);
  return records.passOf((await records.inputsOf({ session, argv: namedArgv(check), cwd: source, treeRoot: source })).key);
}

/**
 * Whether each of `checks` (a check of the named files, or of none for a whole entry) has a passing record on `tree`.
 * @param {object} context
 * @param {string} tree the session's tree (treeIdentity)
 * @param {{ argv: string[], files: string[] }[]} checks
 */
async function namedChecksPassed(context, tree, checks) {
  return recordsOf(context).entriesPassed(tree, {}, checks.map(namedArgv));
}

/**
 * Records a named-files check the host ran, on the session's tree as it is now: a host that gives only the named check
 * reports it without the key it was asked under, so its record is of the tree as it is when reported, as it always was.
 * @param {object} context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {{ argv: string[], files: string[], command: string, counts?: object, exit: number, runId: string }} check
 */
async function recordNamedCheck(context, session, check) {
  const source = sessionSourcePath(session);
  const records = recordsOf(context);
  const named = { session, argv: namedArgv(check), cwd: source, treeRoot: source };
  const run = { command: check.command, counts: check.counts ?? null, exit: check.exit, runId: check.runId };
  return records.record({ ...named, key: (await records.inputsOf(named)).key }, run);
}

export {
  BROWSER_CHECKS_ANSWER_MS, CURRENT_STACK, NOTHING_PROVEN_FIX, NO_CHECK_RUNNER, SOURCE_UNREAD, TERMINALS_CHECK_RUNNER_TOKEN,
  assertCheckRunner, checkPlanItem, commitHolds, connectedCopiesOf, namedCheckRecord, namedChecksPassed, namedFileRuns,
  playwrightTestDir, plannedRuns, readStackChecks, recordNamedCheck, refuseStaleChecks, runBeforeChange, runNamed,
  runsBrowserChecksNow, sourceUnread, staleItems, sweepPlanCheckCopies, treeIdentity, unreadRefusal, vitestInclude,
  wholeCheckRefusal, withPreChangeWorktree
};
