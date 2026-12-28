// A plan item's own check, which only Vibe64 runs: `vibe64-helper plan check --item N` runs exactly the test files the
// item's Tests line names, once, on the session's tree, through the runner the Stack declares for them (the Verification
// command, or its `## Test files` entry: namedFilesPlan, the runner's own listing first), on the host's check runner.
// Only that run's record makes the item "Built, tests pass"; an agent's word never does. A runner Vibe64 doesn't know,
// or a host with no check runner, leaves the item Built with the reason and the fix. A check that passed on the same
// tree is never run again: its record comes back. A pass stays the item's proof after later changes (staleItems). The
// run passes when it exits 0.
//
// The host runs the checks (its `vibe64-helper check` machinery, on a test machine or where the session is); Vibe64
// supplies the host's check with what it must refuse: the whole Verification while a plan is in Implementation
// (wholeCheckRefusal), and a named-files check that already passed on the same tree (namedCheckRecord).
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  inspectGenesisVerification, inspectVibe64BrowserSuites, inspectVibe64TestFiles, namedFilesPlan, runnerOf
} from "@local/vibe64-genesis/server";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { MANUAL_PROOF_FORM, workPlanItems, workPlanStep } from "../shared/assistantWorkPlan.js";
import { planRunState } from "../shared/planState.js";
import { currentItemChecks, readItemChecks, readPlanState, readWorkPlan, writeItemCheck } from "./assistantWorkPlan.js";
import { commitNamed, planStartCommit, sourceGit } from "./afterPlanBase.js";
import { createCheckRecords, treeIdentityOf } from "./checkRecords.js";
import { ownedFiles, suiteRoots } from "./testLocation.js";

/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// A composed host registers how it runs checks through this token: { runNamedFiles, runWhole }, each answering
// { command, counts, exit, runId }, or { refusal: { reason, fix } } when it runs nothing, and `runsBrowserChecks()`
// answering whether it runs a Browser suite's files now (browserSuiteRefusal), with `runSuiteFiles` when it runs them
// through the suite's own command (suiteRuns). Without one Vibe64 runs no check, and an item stays Built.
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
  // readable-check: allow method-probe - input validation: an optional runSuiteFiles is a method, not a value
  if (runner.runSuiteFiles !== undefined && typeof runner.runSuiteFiles !== "function") {
    throw new TypeError("A host's check runner's runSuiteFiles is a method answering as runNamedFiles does.");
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
    const { runner, roots } = suiteRoots(suite);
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
 * run each. It runs a suite's file only through a Verification check that runs that suite, or the suite's own check
 * (suiteRuns) (`runs`, given only when the host's runner runs browser checks, `runsBrowserChecks()`): a file no such
 * check runs, or any where the host runs none, is refused, since the Verification's other runners would fail it, and
 * the host's check runner has no browser or test target.
 * @param {ReturnType<typeof browserSuiteFiles>} suites the suites with the item's files they run (browserSuiteFiles)
 * @param {string[]} files
 * @param {{ plan: (files: string[]) => object }[]} [runs] the checks that may run them (plannedRuns, suiteRuns)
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
        fix: `run \`vibe64-helper playwright test ${owned.join(" ")}\` on a test target and see it pass${alsoOthers}`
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
      fix: `run \`${command}\` on the session's tree and see it pass${alsoOthers}`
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
 * Each Browser suite's own check of the item's files it runs, where the host's runner runs them (`runSuiteFiles`, F91,
 * 27 Dec 2026: a project whose Stack declares its specs only as a Browser suite, no Verification part running
 * Playwright, had every fix of a spec refused, though its host ran browser checks): the suite's command with the files
 * after it, as its runner takes them from its Workdir (namedFilesPlan), its listing first. Its plan refuses any file
 * the suite doesn't run, saying which it does, so runNamed asks it with those alone. None for a Verification part that
 * runs Playwright (browserPartFiles), which is a Verification check already.
 * @param {ReturnType<typeof browserSuiteFiles>} suites the suites with the item's files they run (browserSuiteFiles)
 * @param {CheckRunner | null} runner
 */
function suiteRuns(suites, runner) {
  // readable-check: allow method-probe - optional operation: a host's runner may run a Browser suite's named files
  if (typeof runner?.runSuiteFiles !== "function") return [];
  return suites.filter(({ suite }) => !suite.part).map(({ suite, owned }) => {
    const workdir = path.posix.normalize(suite.workdir || ".");
    const plan = (named) => {
      const others = named.filter((file) => !owned.includes(file));
      if (others.length) return { refusal: { reason: `${others.join(", ")}: not a test of the browser suite ${suite.id}`, fix: "" } };
      const files = named.map((file) => path.posix.relative(workdir, file));
      return namedFilesPlan({ argv: suite.argv, files, scripts: suite.scripts || {}, tests: true });
    };
    return { label: `suite ${suite.id}`, suite: suite.id, workdir, argv: suite.argv, plan };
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
    return { label: part.label, command, listWith: entry?.listWith || null, explicit: Boolean(owns), owns: owns || (() => false) };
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
  for (const { label, command, listWith, explicit } of parts) {
    const named = (given) => namedFilesPlan({ argv: command, files: given, scripts, listWith, tests: true });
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
  const { label, command, exit, runId, failedFiles, files, ranWith, runner, cwd, output, vouched, suite } = run;
  const kept = Object.entries({ output, vouched, suite }).filter(([, value]) => value !== undefined);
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
 * with (runVerdict.js): its files, its runner's name, its label, its folder and its output. `fields` are added to each
 * request (a fix proof's `red`).
 */
async function runNamed(runner, session, runs, files, cwd, { fields = {} } = {}) {
  const ask = async (run, named) => {
    const planned = run.plan(named);
    // Files the check's runner doesn't take are refused here, as a host's listing would, saying which it does take.
    if (planned.refusal) return { refusal: { ...planned.refusal, listed: named.filter((file) => !run.plan([file]).refusal) } };
    const request = { session, runArgv: planned.runArgv, listArgv: planned.listArgv, cwd, ...fields };
    if (run.suite) {
      // A Browser suite's own check (suiteRuns): its files as its command takes them, from its Workdir.
      const own = named.map((file) => path.posix.relative(run.workdir, file));
      return runner.runSuiteFiles({ ...request, suite: run.suite, workdir: run.workdir, files: own });
    }
    return runner.runNamedFiles({ ...request, label: run.label, argv: run.argv, files: named });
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
    // Its runner's name as it ran; a suite's folder is its Workdir, where its runner prints its paths from.
    const where = run.suite ? { cwd: path.join(cwd, run.workdir), suite: run.suite } : { cwd };
    const part = { ...answer, label: run.label, files: named, runner: planned.runner, ...where };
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
  const ofSuites = browserSuiteFiles(declared, files);
  const suites = [...ofSuites, ...browserPartFiles(declared, files)];
  // Where the host runs browser checks, a suite's file runs through a Verification check that runs the suite (first: a
  // project's own browser part), else through the suite's own check (suiteRuns).
  const ownRuns = suites.length && await runsBrowserChecksNow(runner, browserChecksMs) ? suiteRuns(ofSuites, runner) : null;
  const browser = browserSuiteRefusal(suites, files, ownRuns ? [...planned, ...ownRuns] : []);
  if (browser) return { refusal: browser };
  const runs = [...suiteRoutedRuns(suites, planned), ...(ownRuns || [])];
  return runs.length ? { runs } : { refusal };
}

/**
 * What makes item `number`'s check the same check (planCheckRuns.js joins only such a check): the session's tree, and
 * the active plan's item's title and test files. "" when the plan has no such item.
 * @param {object} context the plan's context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {number} number
 */
async function itemCheckIdentity(context, session, number) {
  const plan = await readWorkPlan(context).catch(() => null);
  const entry = plan?.status === "active" ? workPlanItems(plan.text).items[Number(number) - 1] : null;
  return entry ? JSON.stringify([await treeIdentity(session), entry.title, entry.tests?.files || []]) : "";
}

/**
 * Checks item `number` of the active plan: runs its named test files once on the session's tree and records the run.
 * Checks of different items of one session run at once (planCheckRuns.js keys them by session and item).
 * @param {object} context the plan's context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session the session, with its metadata
 * @param {number} number the item, numbered from 1
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, now?: () => Date,
 *   browserChecksMs?: number }} [options] `browserChecksMs`: how long to wait for the runner's runsBrowserChecks()
 */
async function checkPlanItem(context, session, number, {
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
      message: `Item ${number} changes no behaviour (Tests: refactor): it names no tests of its own and needs no run; the plan's whole ` +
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
  let run;
  try {
    run = await runNamed(runner, session, runs, files, sourceRoot);
  } catch (error) {
    return save({ passed: false, tree, reason: `Its run on the session's tree could not be made: ${error?.message || error}`, fix: "run the item's check again" });
  }
  if (run?.refusal) return save({ passed: false, tree, ...run.refusal });
  const { label, command, exit, runId } = run;
  const ran = { label, command, counts: run.counts ?? null, exit, runId, ranWith: run.ranWith, tree };
  if (run.exit !== 0) return save({ passed: false, ...ran, reason: `Its tests fail: ${run.command} exited ${run.exit}.`, fix: "" });
  return save({ passed: true, ...ran });
}

/**
 * The plan's full-ticked items that name test files and that nothing proves: `failed`, its last check failed;
 * `unchecked`, no record of the item as it is now worded (its title or Tests line changed since). A recorded pass stays
 * the item's proof after later changes, and a Checked line by hand is the item's proof whatever its records say (the
 * owner's decision, 24 Dec 2026: no separate plan check per item is demanded again before handoff). Items proven
 * another way never count: `Tests: refactor`.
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
      `${named.join("; ")}: run vibe64-helper plan check --item N for each, or, where no automated check can cover it, ` +
        "write its Checked line by hand saying how it was proven, then report again.",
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
  BROWSER_CHECKS_ANSWER_MS, NO_CHECK_RUNNER, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, checkPlanItem,
  connectedCopiesOf, itemCheckIdentity, namedCheckRecord, namedChecksPassed, namedFileRuns, playwrightTestDir, plannedRuns, readStackChecks,
  recordNamedCheck, refuseStaleChecks, runNamed, runsBrowserChecksNow, staleItems, treeIdentity, vitestInclude, wholeCheckRefusal
};
