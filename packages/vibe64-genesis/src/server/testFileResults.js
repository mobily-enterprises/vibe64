import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Which tests a check of named files ran, read per test from its runner's own report, and whether that run proves a fix:
 * a fix check's verdict is what ran, never the run's exit code alone (F44, 26 Dec 2026: a fix check whose run linted its
 * test file, or gave it to a runner that ran none of its tests, answered "red run exited 0" or passed green with no test
 * run). Each runner of the runner table (testFileRunners.js) has one entry here, saying how its run of named files gives
 * per-test results: a report its command line carries, which names each test with its file and outcome
 * (testFileRunners.js puts its options in the plan's `results` `args` and `resultsArgv`: node's JUnit report on stderr
 * beside its spec report for `node --test` and `jskit test`, vitest's verbose report, Playwright's list report). Every
 * command the runner table plans can carry them: it is the runner's own, or a package script that hands them on. A runner with no entry,
 * or a report its reader can't account for, is "can't tell which tests ran": the files are refused by name, never
 * guessed at. A linter runs no test, so it never proves a fix, whatever it answers.
 */

// Terminal colours, which runners put around their reports.
// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/gu;
/** A runner's output as lines, without its colours (testFileFailures.js reads failures so too). */
const linesOf = (output) => String(output ?? "").replace(COLOURS, "").split(/\r?\n/u);
const posix = (file) => String(file).replaceAll("\\", "/");

// A Windows path's drive (`C:/`), absolute as a POSIX root is.
const DRIVE = /^[a-z]:\//iu;
const absolute = (file) => path.posix.isAbsolute(file) || DRIVE.test(file);

/** A `file://` URL as its path; one that names no path of this system's is kept as written. */
function plainPath(text) {
  if (!text.startsWith("file://")) return text;
  try {
    return fileURLToPath(text);
  } catch {
    return text.slice("file://".length);
  }
}

/**
 * A path a runner printed, as the check's own: relative to `cwd` when it is inside it, POSIX, without `./`, `file://`
 * or `:line:col`. A path outside `cwd`, or absolute with no `cwd`, stays absolute: the run's tree was elsewhere.
 */
function ownFile(printed, cwd) {
  const text = String(printed).trim().replace(/(?::\d+){1,2}$/u, "");
  const plain = posix(plainPath(text));
  const folder = posix(cwd || "");
  if (path.posix.isAbsolute(plain) && path.posix.isAbsolute(folder)) {
    const relative = path.posix.relative(folder, plain);
    if (relative && relative !== ".." && !relative.startsWith("../")) return relative;
  }
  return path.posix.normalize(plain).replace(/^\.\//u, "");
}

/** A printed path two named files could both be: refused by readTestResults as a report it can't account for. */
class AmbiguousFile extends Error {}

/**
 * The named file a printed path is (F70, 27 Dec 2026). A fix check runs on a test machine, in a tree whose folder isn't
 * the editor's `cwd`, and often from a part's own folder (`public/`): jskit test's JUnit report names each file by its
 * absolute path there, vitest and Playwright relative to their own folder, while the named files are relative to the
 * project's tree. So a printed path is the named file it is exactly, else the one it ends with (an absolute path in the
 * run's tree) or that ends with it (a path from the part's folder), on whole folders. When two named files could be it,
 * it is refused (AmbiguousFile), never given to the first; when none, it is its own path, a file none of them is.
 */
function namedFile(printed, files, cwd) {
  const own = ownFile(printed, cwd);
  const named = [...new Set(files.map((file) => ownFile(file, cwd)))];
  if (named.includes(own)) return own;
  const tail = (longer, shorter) => longer.endsWith(`/${shorter}`);
  const matches = named.filter((file) => (absolute(own) ? tail(own, file) : tail(file, own)));
  if (matches.length > 1) throw new AmbiguousFile(`its report's ${own} could be any of ${matches.join(", ")}`);
  return matches[0] ?? own;
}

/**
 * The named file a test named by a path is, as node names a file that held no node:test test: one a path (a `/` in it)
 * is matched as namedFile matches; any other only exactly, so a test called `a.test.js` is no file's.
 */
function wrapperFile(name, named, cwd) {
  if (!name.includes("/")) return named.find((file) => ownFile(name, cwd) === file);
  try {
    const file = namedFile(name, named, cwd);
    return named.includes(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

const unreadable = (reason) => ({ known: false, reason, tests: [] });

/**
 * Whether a node:test report names every test it counts, or why not (F79, 27 Dec 2026: a fix check of a file with
 * subtests was refused, "counts 4 tests but names 3"). node counts as `tests` every test, a test holding subtests too,
 * and as `suites` every describe; its reports name each test holding none (an empty describe so too) and show each test
 * or describe holding some as a group of them: a spec report's `▶ name`, a JUnit `<testsuite>`. So what a report names
 * and groups together is what it counts; a report missing a test, or one cut short, isn't. A test holding subtests that
 * failed itself, while every subtest passed, is counted as failed in no test either report names (JUnit shows no
 * failure of a group's own): a report that counts a failure and names no test that failed can't say which test it was.
 */
function nodeCountsProblem(report, { counts, named, groups, failing }) {
  const total = counts.tests + (counts.suites ?? 0);
  if (named + groups !== total) {
    return `${report} counts ${counts.tests} tests and ${counts.suites ?? 0} suites but names ${named} tests and ${groups} groups of them`;
  }
  const failed = (counts.fail ?? 0) + (counts.cancelled ?? 0);
  if (failing === 0 && failed > 0) {
    return `${report} counts ${failed} failed tests but names none that failed: a test holding subtests failed itself`;
  }
  return null;
}

// node's spec report (node --test, and jskit test, which runs node:test's run() with it): each test as it ends,
// `✔ name (1.2ms)`, `✖ name (1ms)`, `﹣ name (0.1ms) # SKIP`, a todo's ` # TODO` (`⚠ name (1ms) # TODO` when it failed,
// which node counts as a todo, not a failure), indented under its group's `▶ group` (a describe, or a test holding
// subtests), whose own end repeats its name at the group's indent; then `✖ failing tests:` repeating the failures (a
// failed todo's too: a run of several files that lists one is refused) with their `test at <file>:<line>:<col>`, and
// the counts, `ℹ tests 5`. A file that ran no node:test test is reported as one test named by its path: run as it is,
// it held no test (a Vitest file under node --test passes so), so it is no test of the file's own when it passes, and
// its file's failure when it fails (an import that throws).
const NODE_RESULT = /^( *)([✔✖﹣⚠]) (.+?)(?: \([\d.]+m?s\))?( # (?:SKIP|TODO)\b.*)?$/u;
const NODE_SUITE = /^( *)▶ (.+)$/u;
const NODE_FAILING = /^✖ failing tests:\s*$/u;
const NODE_COUNT = /^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$/u;
const NODE_TEST_AT = /^\s*test at (\S.*?):\d+:\d+\s*$/u;

function nodeSpecResults({ output, files, cwd }) {
  const lines = linesOf(output);
  const counts = {};
  const tests = [];
  const open = [];
  const failingAt = [];
  let failing = false;
  let groups = 0;
  for (const line of lines) {
    const count = NODE_COUNT.exec(line);
    if (count) {
      counts[count[1]] = (counts[count[1]] ?? 0) + Number(count[2]);
      continue;
    }
    if (NODE_FAILING.test(line)) {
      failing = true;
      continue;
    }
    if (failing) {
      const at = NODE_TEST_AT.exec(line)?.[1];
      if (at) failingAt.push(ownFile(at, cwd));
      continue;
    }
    const suite = NODE_SUITE.exec(line);
    if (suite) {
      open.push({ indent: suite[1].length, name: suite[2].trim() });
      groups += 1;
      continue;
    }
    const result = NODE_RESULT.exec(line);
    if (!result) continue;
    const [, indent, mark, name, directive] = result;
    const top = open.at(-1);
    if (top && top.indent === indent.length && top.name === name.trim()) {
      open.pop();
      continue;
    }
    const outcome = directive ? "skipped" : mark === "✖" || mark === "⚠" ? "failed" : mark === "﹣" ? "skipped" : "passed";
    tests.push({ name: name.trim(), outcome, top: indent.length === 0 && open.length === 0 });
  }
  if (counts.tests === undefined) return unreadable("its output holds no node:test report (no `ℹ tests` count)");
  const failingTests = tests.filter((test) => test.outcome === "failed").length;
  const problem = nodeCountsProblem("its node:test report", { counts, named: tests.length, groups, failing: failingTests });
  if (problem) return unreadable(problem);
  const named = files.map((file) => ownFile(file, cwd));
  // A file reported as a test of its own (its path as the name): it held no node:test test.
  const wrapperOf = (test) => (test.top ? wrapperFile(test.name, named, cwd) : undefined);
  const read = [];
  for (const test of tests) {
    const wrapper = wrapperOf(test);
    if (wrapper && test.outcome !== "failed") continue;
    read.push({ name: test.name, outcome: test.outcome, file: wrapper });
  }
  // The report names no file for a test that passed: with one file run, every test is that file's; with more, a
  // failure's file is its `test at` line, and a pass's is unknown.
  if (named.length === 1) return { known: true, tests: read.map((test) => ({ file: named[0], name: test.name, outcome: test.outcome })) };
  if (read.some((test) => !test.file && test.outcome !== "failed")) {
    return unreadable("node's spec report doesn't say which file a test that passed is in, and more than one file ran");
  }
  const failed = read.filter((test) => !test.file);
  if (failed.length !== failingAt.length) return unreadable("node's spec report doesn't place every failing test in a file");
  return {
    known: true,
    tests: read.map((test) => ({
      file: test.file || namedFile(failingAt[failed.indexOf(test)], named, cwd),
      name: test.name,
      outcome: test.outcome
    }))
  };
}

// node's JUnit report (node --test and jskit test given `--test-reporter=junit --test-reporter-destination=stderr` beside
// their spec report on stdout, their plan's `results` args): each test `<testcase name="…" classname="…"
// file="/abs/tests/a.test.js">`, holding `<failure …>` when it failed and `<skipped …>` when skipped or todo (a todo that
// failed holds both, and is a todo, as node counts it); a describe's or a test's subtests are a `<testsuite>` of theirs,
// nested as they are; each report ends with its counts, `<!-- tests N -->`, `<!-- suites N -->`, `<!-- fail N -->`.
// jskit test writes one report per run of its (its alone and network files run apart). A file reported as a test of
// its own (its path as the name) held no node:test test: no test when it passes, its file's failure when it fails, as
// in the spec report.
const JUNIT_REPORT = /<testsuites>([\s\S]*?)<\/testsuites>/gu;
const JUNIT_CASE = /<testcase((?:\s+[\w:-]+="[^"]*")*)\s*(\/>|>([\s\S]*?)<\/testcase>)/gu;
const JUNIT_ATTRIBUTE = /([\w:-]+)="([^"]*)"/gu;
const JUNIT_GROUP = /<testsuite\s/gu;
// The report's own counts, after its tests: a test's own notes are comments too, inside it, so the last of each is
// the report's.
const JUNIT_COUNT = /<!-- (tests|suites|fail|cancelled) (\d+) -->/gu;
const XML_ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const unescapeXml = (text) => text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);/giu, (whole, name) => {
  if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? whole;
  return String.fromCodePoint(name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1)));
});

function nodeJunitResults({ output, files, cwd }) {
  const reports = [...String(output).matchAll(JUNIT_REPORT)];
  if (reports.length === 0) return null;
  const named = files.map((file) => ownFile(file, cwd));
  const tests = [];
  for (const [, body] of reports) {
    const counts = Object.fromEntries([...body.matchAll(JUNIT_COUNT)].map(([, key, value]) => [key, Number(value)]));
    if (counts.tests === undefined) return unreadable("a node:test JUnit report holds no `tests` count");
    let cases = 0;
    let failing = 0;
    for (const [, attributes, , inner = ""] of body.matchAll(JUNIT_CASE)) {
      cases += 1;
      const attrs = Object.fromEntries([...attributes.matchAll(JUNIT_ATTRIBUTE)].map(([, key, value]) => [key, unescapeXml(value)]));
      const outcome = /<skipped\b/u.test(inner) ? "skipped" : /<failure\b/u.test(inner) ? "failed" : "passed";
      if (outcome === "failed") failing += 1;
      const name = attrs.name ?? "";
      const wrapper = wrapperFile(name, named, cwd);
      if (wrapper && outcome !== "failed") continue;
      const printed = attrs.file || wrapper;
      if (!printed) return unreadable(`node's JUnit report names no file for the test "${name}"`);
      tests.push({ file: namedFile(printed, named, cwd), name, outcome });
    }
    const groups = body.match(JUNIT_GROUP)?.length ?? 0;
    const problem = nodeCountsProblem("a node:test JUnit report", { counts, named: cases, groups, failing });
    if (problem) return unreadable(problem);
  }
  return { known: true, tests };
}

/** node's JUnit report where the run printed one, else its spec report. */
const nodeResults = (input) => nodeJunitResults(input) || nodeSpecResults(input);

// vitest's verbose report (`--reporter=verbose`, its plan's `results` args): each test with its file, ` ✓ tests/a.vitest.js
// > suite > name 1ms`, ` × …` failed, ` ↓ …` skipped or todo, a project's ` |name| ` before the file; then `Test Files`
// and `Tests  1 failed | 2 passed | 1 skipped (4)`, whose total is the tests it named. A file that failed to load is
// ` FAIL  tests/a.vitest.js [ tests/a.vitest.js ]` and counts as its file's failure, unless it held no test at all (`No
// test suite found in file <path>`, an empty file), which is no test that ran.
const VITEST_RESULT = /^\s*([✓×↓✗√]) (?:\|[^|]+\| )?(\S+?) > (.+?)(?: (?:\d+(?:\.\d+)?m?s))?(?: \[skipped\])?\s*$/u;
const VITEST_LOAD_FAIL = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+) \[ \S+ \]\s*$/u;
const VITEST_TESTS = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/u;
const VITEST_NO_FILES = /^No test files found\b/mu;
const VITEST_NO_SUITE = /No test suite found in file (\S+)/gu;

function vitestResults({ output, files, cwd }) {
  const lines = linesOf(output);
  const tests = [];
  let total = null;
  const empty = new Set([...String(output).replace(COLOURS, "").matchAll(VITEST_NO_SUITE)].map((match) => namedFile(match[1], files, cwd)));
  for (const line of lines) {
    const loadFailed = VITEST_LOAD_FAIL.exec(line);
    if (loadFailed && empty.has(namedFile(loadFailed[1], files, cwd))) continue;
    if (loadFailed) {
      tests.push({ file: namedFile(loadFailed[1], files, cwd), name: "(the file failed to load)", outcome: "failed", load: true });
      continue;
    }
    const result = VITEST_RESULT.exec(line);
    if (result) {
      const [, mark, file, name] = result;
      const outcome = mark === "↓" ? "skipped" : mark === "×" || mark === "✗" ? "failed" : "passed";
      tests.push({ file: namedFile(file, files, cwd), name, outcome });
      continue;
    }
    const counted = VITEST_TESTS.exec(line);
    if (counted) total = Number(counted[2]);
  }
  const named = tests.filter((test) => !test.load);
  if (total === null) {
    // No file it was given, or only files holding no test: it ran none.
    if ((VITEST_NO_FILES.test(String(output)) || empty.size > 0) && tests.length === 0) return { known: true, tests: [] };
    if (tests.length > 0 && named.length === 0) return { known: true, tests: tests.map(({ load, ...test }) => test) };
    return unreadable("its output holds no vitest report (no `Tests` count)");
  }
  if (named.length !== total) return unreadable(`vitest counts ${total} tests but its report names ${named.length}`);
  return { known: true, tests: tests.map(({ load, ...test }) => test) };
}

// Playwright's list report (`--reporter=list`, its plan's `results` args), each test as it ends: `  ✓  1 [project] ›
// e2e/a.spec.ts:3:5 › suite › title (5ms)`, `  ✘  2 …` failed, `  -  3 …` skipped, its file from the config's testDir;
// then `  2 passed (1.2s)`, `  1 failed`, `  1 skipped`, `  1 flaky`, which sum to the tests it named. A retried test is
// named once per attempt: its last attempt is its outcome. A test's time is no part of its name, in any unit Playwright
// prints it (5ms, 1.2s, 1.6m, 1.1h; F91, 27 Dec 2026: a browser suite's minute-long tests were named with their time).
const PLAYWRIGHT_RESULT = /^\s+([✓✘-]|ok|x)\s+\d+ (?:\[[^\]]+\] › )?(\S+?):\d+:\d+ › (.+?)(?: \((?:\d+(?:\.\d+)?(?:ms|s|m|h|d)|retry #\d+)\))*\s*$/u;
const PLAYWRIGHT_COUNT = /^\s+(\d+) (passed|failed|skipped|flaky|interrupted|did not run)\b/u;
const PLAYWRIGHT_NO_TESTS = /^Error: No tests found\b/mu;

function playwrightResults({ output, files, cwd }) {
  const byTest = new Map();
  const counts = {};
  for (const line of linesOf(output)) {
    const count = PLAYWRIGHT_COUNT.exec(line);
    if (count) {
      counts[count[2]] = Number(count[1]);
      continue;
    }
    const result = PLAYWRIGHT_RESULT.exec(line);
    if (!result) continue;
    const [, mark, file, name] = result;
    const outcome = mark === "-" ? "skipped" : mark === "✘" || mark === "x" ? "failed" : "passed";
    const own = namedFile(file, files, cwd);
    byTest.set(`${own}\0${name}`, { file: own, name, outcome });
  }
  const tests = [...byTest.values()];
  if (Object.keys(counts).length === 0) {
    if (PLAYWRIGHT_NO_TESTS.test(String(output)) && tests.length === 0) return { known: true, tests: [] };
    return unreadable("its output holds no Playwright list report (no `passed`/`failed` counts)");
  }
  if (counts.interrupted || counts["did not run"]) return unreadable("Playwright's run was cut short: some tests did not run");
  const total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0) + (counts.flaky ?? 0);
  if (tests.length !== total) return unreadable(`Playwright counts ${total} tests but its report names ${tests.length}`);
  return { known: true, tests };
}

// node's spec report on stdout, as a run without reporters has it, and its JUnit report, which names each test's file, on
// stderr: node --test and jskit test pair each reporter with its destination by position.
const NODE_REPORTERS = Object.freeze(["--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit",
  "--test-reporter-destination=stderr"]);

const LINTER = "a linter runs no test, so its run can't prove a fix";

/**
 * Each runner's results reader, by the runner table's name. `args`: the options its command line carries for the
 * report read (testFileRunners.js adds them to the plan); `proof: false`: its run never proves a fix (a linter).
 */
const RESULTS_READERS = Object.freeze({
  "node --test": Object.freeze({ proof: true, args: NODE_REPORTERS, report: "node's JUnit report on stderr, beside its spec report", read: nodeResults }),
  "jskit test": Object.freeze({ proof: true, args: NODE_REPORTERS, report: "node's JUnit report on stderr, beside its spec report", read: nodeResults }),
  vitest: Object.freeze({ proof: true, args: Object.freeze(["--reporter=verbose"]), report: "vitest's verbose report", read: vitestResults }),
  "playwright test": Object.freeze({ proof: true, args: Object.freeze(["--reporter=list"]), report: "Playwright's list report", read: playwrightResults }),
  eslint: Object.freeze({ proof: false, args: Object.freeze([]), report: LINTER, read: null })
});

// Several runners one part runs, each with its own files, as a `results like` entry names them (`jskit test + vitest`).
const SEVERAL = " + ";

/** Each reader's results of one output as one: known when any reader knew its report, its tests all theirs together. */
function mergedResults(all) {
  const known = all.filter((results) => results.known);
  if (known.length === 0) return unreadable(all.map((results) => results.reason).filter(Boolean).join("; "));
  return { known: true, tests: known.flatMap((results) => results.tests) };
}

/**
 * The results reader of a runner name: the table's own, or, for several test runners joined by ` + ` (a part of the
 * project's own that runs each file with its own runner, as public Vibe64's runs server files with `jskit test` and
 * client files with vitest), one that hands on each runner's report options and reads each report with its own reader,
 * each ignoring the others' lines. Null for a name no reader reads.
 * @param {string} runner
 */
function resultsReader(runner) {
  const name = String(runner || "");
  if (RESULTS_READERS[name]) return RESULTS_READERS[name];
  const names = name.split(SEVERAL);
  if (names.length < 2 || new Set(names).size !== names.length || names.some((one) => RESULTS_READERS[one]?.proof !== true)) return null;
  const readers = names.map((one) => RESULTS_READERS[one]);
  return Object.freeze({
    proof: true,
    args: Object.freeze(readers.flatMap((reader) => reader.args)),
    report: readers.map((reader) => reader.report).join("; "),
    read: (input) => mergedResults(readers.map((reader) => reader.read(input)))
  });
}

/**
 * Why several runners can't be one `results like`, or null: each must be a test runner Vibe64 reads, named once, and
 * no two may print their report with the same options (node --test's and jskit test's are one report: name one).
 * @param {string[]} names
 */
function severalRunnersProblem(names) {
  const readable = Object.keys(RESULTS_READERS).filter((name) => RESULTS_READERS[name].proof).join(", ");
  const which = names.length === 1 ? "a test runner" : "test runners";
  if (names.some((name) => RESULTS_READERS[name]?.proof !== true)) return `Results like names ${which} whose report Vibe64 reads: ${readable}.`;
  if (new Set(names).size !== names.length) return "Results like names each runner once.";
  const options = names.map((name) => JSON.stringify(RESULTS_READERS[name].args));
  if (new Set(options).size !== options.length) return "Results like names runners whose reports differ: node --test and jskit test print one report, so name one.";
  return null;
}

/**
 * The tests a run of named files ran, from its runner's report.
 * @param {{ runner: string, output: string, files: string[], cwd?: string, reportText?: string }} input runner: the plan's
 *   runner name; output: the run's output; files: the named files; reportText: a report file's text, read instead of the
 *   output where the plan's results say so
 * @returns {{ known: boolean, reason?: string, tests: { file: string, name: string, outcome: "passed" | "failed" | "skipped" }[] }}
 */
function readTestResults({ runner, output = "", files = [], cwd = "", reportText } = {}) {
  const entry = resultsReader(runner);
  if (!entry) return unreadable(`Vibe64 can't tell which tests ${runner || "its runner"} ran: it reads no report of that runner's`);
  if (!entry.proof) return unreadable(`${runner}: ${LINTER}`);
  const named = (Array.isArray(files) ? files : []).map(String);
  try {
    return entry.read({ output: typeof reportText === "string" ? reportText : String(output ?? ""), files: named, cwd: String(cwd || "") });
  } catch (error) {
    if (error instanceof AmbiguousFile) return unreadable(error.message);
    throw error;
  }
}

// A listing that failed because a named file can't load (F67, 27 Dec 2026: a pass's red side ran "nothing" when its spec
// imported a helper's export the red tree lacks, Playwright's `--list` exiting 1, though that is the very failure the fix
// cures). A runner that loads its files to list them (Playwright, vitest, a project's own listing) prints each error a
// file's load threw, as Node and the runner write it: `SyntaxError: The requested module './a.js' does not provide an
// export named 'b'`, `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/…/a.js' imported from /…/b.spec.ts`, or an error
// whose first location (`   at b.spec.ts:2`, `    at /…/a.js:1:7`) or headline names the file. An error ties to a named
// file when it names that file, a relative module the file imports, or a name the file imports from such a module. The
// listing is the named files' own failure only when it exited with a code other than 0 and every error it printed (but
// Playwright's `No tests found`, which follows) ties to one: a runner that isn't there, a config that throws, another
// file's error, a package the tree's dependencies lack, or a listing with no error at all stays a listing that failed.
const ERROR_HEAD = /^(?:[A-Z]\w*)?Error(?: \[[A-Z_]+\])?: (.*)$/u;
const NO_TESTS_FOUND = /^Error: No tests found\b/u;
const MISSING_EXPORT = /^The requested module '([^']+)' does not provide an export named '([^']+)'/u;
const MODULE_NOT_FOUND = /^Cannot find module '([^']+)' imported from (\S+)/u;
// A package the tree can't find is its installed dependencies', never a named file's own load error.
const PACKAGE_NOT_FOUND = /^Cannot find package '/u;
const AT_FILE = /^\s*at (?:.*\()?(?:file:\/\/)?(\S+?\.[cm]?[jt]sx?)(?::\d+){1,2}\)?\s*$/u;
const PATH_IN_HEAD = /(?:file:\/\/)?(\S+?\.[cm]?[jt]sx?)(?=[:\s]|$)/gu;
const IMPORT_CLAUSE = /\b(?:import|export)\s+([^;'"]*?)\s*\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/gu;
// The lines of an error a failed listing shows: enough for its message, its location and its code frame.
const ERROR_LINES = 20;

/** What `source` imports from each relative module: its path from the check's folder, and the names it takes. */
function relativeImports(file, source) {
  const imports = [];
  for (const [, clause = "", from, bare] of String(source).matchAll(IMPORT_CLAUSE)) {
    const specifier = from || bare;
    if (!specifier.startsWith(".")) continue;
    const braces = /\{([^}]*)\}/u.exec(clause)?.[1] || "";
    const names = braces.split(",").map((name) => name.trim().replace(/^type\s+/u, "").split(/\s+as\s+/u)[0]).filter(Boolean);
    if (/^[\w$]+\s*(?:,|$)/u.test(clause.trim())) names.push("default");
    imports.push({ specifier, module: path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)), names });
  }
  return imports;
}

/** Whether a printed path is `file`: the same path from the check's folder, or a tail of it (a runner's own root). */
function samePath(printed, file, cwd) {
  const own = ownFile(printed, cwd);
  return own !== "" && (own === file || file.endsWith(`/${own}`));
}

/** The named file an error ties to, or null (listingLoadFailures). */
function tiedFile(block, named, cwd) {
  const [head, ...rest] = block;
  const message = ERROR_HEAD.exec(head)?.[1] || "";
  if (PACKAGE_NOT_FOUND.test(message)) return null;
  const missing = MISSING_EXPORT.exec(message);
  if (missing) {
    const [, specifier, name] = missing;
    return named.find(({ imports }) => imports.some((taken) => taken.specifier === specifier && taken.names.includes(name)))?.file || null;
  }
  const notFound = MODULE_NOT_FOUND.exec(message);
  const location = rest.map((line) => AT_FILE.exec(line)?.[1]).find(Boolean);
  const inHead = [...message.matchAll(PATH_IN_HEAD)].map((match) => match[1]);
  const printed = notFound ? [notFound[2]] : [...inHead, ...(location ? [location] : [])];
  const ties = ({ file, imports }) => printed.some((where) => samePath(where, file, cwd)
    || imports.some(({ module }) => samePath(where, module, cwd)));
  return printed.length > 0 ? named.find(ties)?.file || null : null;
}

/**
 * The named files a failed listing could not load, each with its error's lines, or null when the listing's failure is
 * not theirs alone (above: every error it printed ties to a named file, and one does at least).
 * @param {{ output: string, exit: number, files: string[], sources?: Record<string, string>, cwd?: string }} listing
 *   output: the listing's output; exit: its exit code; files: the named files, from the check's folder; sources: each
 *   named file's text as the listing's tree holds it, for what it imports
 * @returns {{ file: string, lines: string[] }[] | null}
 */
function listingLoadFailures({ output = "", exit, files = [], sources = {}, cwd = "" } = {}) {
  if (!Number.isInteger(exit) || exit === 0) return null;
  const named = (Array.isArray(files) ? files : []).map((file) => {
    const own = ownFile(file, "");
    return { file: own, imports: relativeImports(own, sources[file] ?? sources[own] ?? "") };
  });
  const blocks = [];
  for (const line of linesOf(output)) {
    if (ERROR_HEAD.test(line)) blocks.push([line]);
    else if (blocks.length > 0 && line.trim() !== "") blocks.at(-1).push(line);
  }
  const errors = blocks.filter(([head]) => !NO_TESTS_FOUND.test(head));
  if (errors.length === 0) return null;
  const failed = new Map();
  for (const block of errors) {
    const file = tiedFile(block, named, cwd);
    if (!file) return null;
    if (!failed.has(file)) failed.set(file, block.slice(0, ERROR_LINES));
  }
  return [...failed].map(([file, lines]) => ({ file, lines }));
}

const listed = (files) => files.join(", ");

/**
 * Whether a run of named files proves its side of a fix: red, at least one test of the named files ran and failed;
 * green, each named file ran at least one test and every one of theirs that ran passed. A run that ran none of the
 * named files' tests proves neither (`no_named_test_ran`); a report that can't be read, nor does a linter's
 * (`results_unreadable`, `not_a_test_runner`). ok false without a refusal is a verdict: red that didn't fail, green
 * that didn't pass (`reason` says which tests).
 * @param {{ want: "red" | "green", files: string[], results: ReturnType<typeof readTestResults>, runner: string }} input
 * @returns {{ ok: boolean, reason?: string, refusal?: { code: string, reason: string } }}
 */
function fixVerdict({ want, files = [], results, runner }) {
  const named = [...new Set((Array.isArray(files) ? files : []).map((file) => ownFile(file, "")))];
  if (RESULTS_READERS[runner]?.proof === false) {
    return { ok: false, refusal: { code: "not_a_test_runner", reason: `${runner} ran ${listed(named)}: ${LINTER}` } };
  }
  if (!results?.known) {
    const why = results?.reason ? `: ${results.reason}` : "";
    return { ok: false, refusal: { code: "results_unreadable", reason: `can't tell which tests of ${listed(named)} ran${why}` } };
  }
  const ran = results.tests.filter((test) => named.includes(ownFile(test.file, "")) && test.outcome !== "skipped");
  if (ran.length === 0) {
    return { ok: false, refusal: { code: "no_named_test_ran", reason: `runner ${runner} ran none of ${listed(named)}` } };
  }
  const failed = ran.filter((test) => test.outcome === "failed");
  if (want === "red") {
    return failed.length > 0 ? { ok: true } : { ok: false, reason: `every test of ${listed(named)} that ran passed (${ran.length})` };
  }
  const idle = named.filter((file) => !ran.some((test) => ownFile(test.file, "") === file));
  if (idle.length > 0) return { ok: false, refusal: { code: "no_named_test_ran", reason: `runner ${runner} ran none of ${listed(idle)}` } };
  if (failed.length > 0) {
    return { ok: false, reason: `${failed.length} of ${ran.length} tests failed: ${failed.slice(0, 5).map((test) => `${test.file} > ${test.name}`).join("; ")}` };
  }
  return { ok: true };
}

/**
 * A run's per-test results as a host proves a fix with them (Genesis's `pass fix check --results`, the pass contract's
 * addendum 1), read as fixVerdict reads them: of the named files' tests, those that passed, failed and were skipped,
 * the failing ones' names (`<file> > <name>`), and every name that ran. Null when the results can't be read: Genesis
 * takes no counts guessed from an exit.
 * @param {{ files: string[], results: ReturnType<typeof readTestResults> }} input
 * @returns {{ passed: number, failed: number, skipped: number, failing: string[], tests: string[] } | null}
 */
function fixResults({ files = [], results }) {
  if (!results?.known) return null;
  const named = new Set((Array.isArray(files) ? files : []).map((file) => ownFile(file, "")));
  const own = results.tests.filter((test) => named.has(ownFile(test.file, "")));
  const label = (test) => `${ownFile(test.file, "")} > ${test.name}`;
  const of = (outcome) => own.filter((test) => test.outcome === outcome);
  return {
    passed: of("passed").length,
    failed: of("failed").length,
    skipped: of("skipped").length,
    failing: of("failed").map(label),
    tests: [...new Set(own.map(label))].sort()
  };
}

export {
  RESULTS_READERS, SEVERAL, fixResults, fixVerdict, linesOf, listingLoadFailures, readTestResults, resultsReader, severalRunnersProblem
};
