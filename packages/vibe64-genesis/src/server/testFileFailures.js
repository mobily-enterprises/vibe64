import path from "node:path";
import { fileURLToPath } from "node:url";

import { namedFilesPlan, runnerOf } from "./testFileRunners.js";

/**
 * What a failed check's runner says failed, read from its own end-of-run report, and how that runner takes those
 * alone: the runner knowledge behind a failed check that, asked again, runs only what failed (the owner, 9 Dec 2026:
 * "it should only ever redo the test that failed. The full pass will then catch any cross-breakage."). Every runner of
 * the runner table (testFileRunners.js) reads its own report: the failing tests where it names each one in a form it
 * takes back (Playwright's file:line:col, pytest's node ids, rspec's file:line, PHPUnit's Class::method with --filter,
 * vitest's test names with -t, go test's and cargo test's test names), else the failing files (node --test, jskit test,
 * jest, Pest). A report that doesn't account for every failure (no summary: a crash, a global setup or web server that
 * failed; a run cut short or stopped after a number of failures, or a command that asks its runner to stop at its first
 * failures; an error outside any test; a summary that counts more failures than it names, or fewer tests run than it
 * has), a failure it places in a file that is no test file, a runner ended by a signal, a runner the table doesn't know,
 * or a command with operands of its own (which would run whatever it is given besides them) reads as nothing: the check
 * runs whole again. So does a whole check of a command of several parts (`jskit verify`): its files are one part's.
 */

const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
// PCRE (PHPUnit's --filter): every character but a word's escaped, the delimiter included.
const escapePcre = (text) => String(text).replace(/[^A-Za-z0-9_]/gu, "\\$&");
const unique = (values) => [...new Set(values)];
// Terminal colours, which runners put around their reports.
// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/gu;
/** A runner's output as lines, without its colours. */
const linesOf = (output) => String(output ?? "").replace(COLOURS, "").split(/\r?\n/u);

/** A path a runner printed, as the check's own: relative to its folder, POSIX, without `./`, `file://` or `:line:col`. */
function ownFile(printed, cwd) {
  const text = String(printed).trim();
  const plain = (text.startsWith("file://") ? fileURLToPath(text) : text).replaceAll("\\", "/");
  const folder = String(cwd || "").replaceAll("\\", "/");
  const relative = path.posix.isAbsolute(plain) && folder ? path.posix.relative(folder, plain) : plain;
  return path.posix.normalize(relative).replace(/^\.\//u, "");
}
// A path inside the check's folder: never absolute, never above it.
const inside = (file) => file !== "" && !path.posix.isAbsolute(file) && !file.split("/").includes("..");

// node's spec reporter (node --test, and jskit test, which prints it per file): each failing test's `test at
// <file>:<line>:<col>` in its failing tests, its `ℹ fail N` and `ℹ cancelled N`; jskit test names a file it stops.
const NODE_TEST_AT = /^\s*test at (\S.*?):\d+:\d+\s*$/u;
const JSKIT_STOPPED = /^jskit test: stopped (\S+) /u;
const NODE_COUNT = /^ℹ (fail|cancelled) (\d+)\s*$/u;

function nodeFailures(lines, { cwd }) {
  const files = [];
  let failed = 0;
  let cancelled = 0;
  let stopped = 0;
  for (const line of lines) {
    const at = NODE_TEST_AT.exec(line)?.[1];
    if (at) files.push(ownFile(at, cwd));
    const halted = JSKIT_STOPPED.exec(line)?.[1];
    if (halted) {
      files.push(ownFile(halted, cwd));
      stopped += 1;
    }
    const count = NODE_COUNT.exec(line);
    if (count?.[1] === "fail") failed += Number(count[2]);
    else if (count) cancelled += Number(count[2]);
  }
  // Tests cancelled with no file stopped by name: a run cut short, whose cancelled files aren't named.
  if (files.length === 0 || (failed === 0 && stopped === 0) || (cancelled > 0 && stopped === 0) || !files.every(inside)) return null;
  return { files: unique(files).sort() };
}

// Playwright's summary: `  2 failed`, then each failing test `    [chromium] › e2e/a.spec.ts:3:5 › title`, by its location
// from the run's root; counts after it that say tests were cut (interrupted, never run) or failed outside any test.
const PLAYWRIGHT_FAILED = /^\s+(\d+) failed\s*$/u;
const PLAYWRIGHT_LOCATION = /^\s+(?:\[[^\]]+\] › )?(\S+?):(\d+:\d+) › /u;
const PLAYWRIGHT_CUT = /^\s+(?:\d+ (?:interrupted|did not run)\b|\d+ errors? (?:was|were) not a part of any test\b)/u;

function playwrightFailures(lines) {
  let count = 0;
  let found = [];
  let inFailed = false;
  let cut = false;
  for (const line of lines) {
    const failed = PLAYWRIGHT_FAILED.exec(line);
    if (failed) {
      [count, found, inFailed, cut] = [Number(failed[1]), [], true, false];
      continue;
    }
    const location = inFailed ? PLAYWRIGHT_LOCATION.exec(line) : null;
    if (location) {
      found.push({ file: location[1], place: location[2] });
      continue;
    }
    inFailed = false;
    if (PLAYWRIGHT_CUT.test(line)) cut = true;
  }
  if (count === 0 || cut || found.length !== count || !found.every(({ file }) => inside(file))) return null;
  return { tests: unique(found.map(({ file, place }) => `${file}:${place}`)), files: unique(found.map(({ file }) => file)).sort() };
}

// pytest's short test summary (shown by default since pytest 6: `-r fE`): `FAILED tests/test_a.py::test_one - …`,
// `ERROR tests/test_a.py::test_two - …`; its closing counts, `=== 2 failed, 3 passed, 1 error in 0.12s ===`. A collection
// error names a file alone and stops the run (`Interrupted`), as does a run stopped after a number of failures.
const PYTEST_ENTRY = /^(?:FAILED|ERROR) (\S+?::[^\s[]+(?:\[[^\]]*\])?)(?: - |\s*$)/u;
const PYTEST_FILE_ERROR = /^ERROR \S+\.py(?: - |\s*$)/u;
const PYTEST_SUMMARY = /^=*\s*(\d+ \w+(?:, \d+ \w+)*) in [\d.]+s\b/u;
const PYTEST_CUT = /Interrupted:|stopping after \d+ failures?/u;

function pytestFailures(lines) {
  const ids = [];
  let counted = null;
  for (const line of lines) {
    if (PYTEST_CUT.test(line) || PYTEST_FILE_ERROR.test(line)) return null;
    const id = PYTEST_ENTRY.exec(line)?.[1];
    if (id) ids.push(id);
    const summary = PYTEST_SUMMARY.exec(line)?.[1];
    if (summary) {
      counted = 0;
      for (const [, number, kind] of summary.matchAll(/(\d+) (\w+)/gu)) if (/^(?:failed|errors?)$/u.test(kind)) counted += Number(number);
    }
  }
  if (!counted || ids.length !== counted || !ids.every((id) => inside(id.split("::")[0]))) return null;
  return { tests: unique(ids), files: unique(ids.map((id) => id.split("::")[0])).sort() };
}

// PHPUnit's report: `There was 1 failure:` / `There were 2 errors:` (other sections, risky or skipped tests, count no
// failure), each `1) Tests\Unit\ExampleTest::testA` (with ` with data set …`) and its trace, one of whose
// `<file>.php:<line>` lines is the test class's own file (`ExampleTest.php`: a frame in an abstract base class's file, or
// the code under test, is no place to run it from); `Tests: 3, Assertions: 4, Errors: 1, Failures: 1.` An error of a
// class rather than a test (`1) Tests\Unit\ExampleTest`, its setUpBeforeClass) names no test to run again. Pest's own
// report: `FAILED  Tests\Unit\ExampleTest > it works`, then `at tests/Unit/ExampleTest.php:9`; `Tests:    1 failed, 2 passed
// (3 assertions)`. Pest's names are descriptions, so Pest narrows by file, and an `at` line in a file that is no test
// file (`…Test.php`: the code under test) names no file to run.
const PHPUNIT_SECTION = /^There (?:was|were) \d+ ([a-z][a-z ]*?):\s*$/u;
const PHPUNIT_ENTRY = /^\d+\) ([\w\\]+)(?:::(\w+))?(?: with data set .*)?\s*$/u;
const PHPUNIT_TRACE = /^(\S+\.php):\d+\s*$/u;
const PHPUNIT_COUNTS = /^Tests: \d+, Assertions: \d+(?:, [\w ]+: \d+)*\.?\s*$/u;
const PEST_ENTRY = /^\s*FAILED\s+\S.* > \S/u;
const PEST_AT = /^\s*at (\S+\.php):\d+\s*$/u;
const PEST_COUNTS = /^\s*Tests:\s+(\d+) failed\b/u;

function phpunitFailures(lines, { cwd }) {
  const entries = [];
  let counted = null;
  let failing = false;
  let classLevel = false;
  for (const line of lines) {
    const section = PHPUNIT_SECTION.exec(line)?.[1];
    if (section) failing = /^(?:errors?|failures?)$/u.test(section);
    const entry = failing ? PHPUNIT_ENTRY.exec(line) : null;
    if (entry && !entry[2]) classLevel = true;
    if (entry?.[2]) entries.push({ name: `${entry[1]}::${entry[2]}`, own: `${entry[1].split("\\").at(-1)}.php`, file: "" });
    const trace = PHPUNIT_TRACE.exec(line)?.[1];
    const last = entries.at(-1);
    if (trace && last && !last.file && path.posix.basename(trace.replaceAll("\\", "/")) === last.own) last.file = ownFile(trace, cwd);
    if (PHPUNIT_COUNTS.test(line)) {
      counted = 0;
      for (const [, number] of line.matchAll(/(?:Failures|Errors): (\d+)/gu)) counted += Number(number);
    }
  }
  if (classLevel) return null;
  if (!counted || entries.length !== counted) return pestFailures(lines, { cwd });
  if (!entries.every(({ file }) => inside(file))) return null;
  return { tests: unique(entries.map(({ name }) => name)), files: unique(entries.map(({ file }) => file)).sort() };
}

function pestFailures(lines, { cwd }) {
  const files = [];
  let failing = 0;
  let awaiting = false;
  let counted = null;
  for (const line of lines) {
    if (PEST_ENTRY.test(line)) {
      failing += 1;
      awaiting = true;
      continue;
    }
    const at = awaiting ? PEST_AT.exec(line)?.[1] : null;
    if (at) {
      files.push(ownFile(at, cwd));
      awaiting = false;
    }
    const count = PEST_COUNTS.exec(line)?.[1];
    if (count) counted = Number(count);
  }
  const testFile = (file) => inside(file) && !file.startsWith("vendor/") && file.endsWith("Test.php");
  if (!counted || failing !== counted || files.length !== failing || !files.every(testFile)) return null;
  return { files: unique(files).sort() };
}

// rspec's report: `Failed examples:`, then `rspec ./spec/models/user_spec.rb:12 # User validates name` (an id,
// `./spec/a_spec.rb[1:2]`, for a shared example), and `3 examples, 1 failure`; an error outside any example
// (`, 1 error occurred outside of examples`) leaves examples unrun.
const RSPEC_ENTRY = /^rspec ('?)(\S+?)\1 # /u;
const RSPEC_SUMMARY = /^\d+ examples?, (\d+) failures?(.*)$/u;

function rspecFailures(lines) {
  const locations = [];
  let counted = null;
  for (const line of lines) {
    const location = RSPEC_ENTRY.exec(line)?.[2];
    if (location) locations.push(location.replace(/^\.\//u, ""));
    const summary = RSPEC_SUMMARY.exec(line);
    if (summary) counted = /outside of examples/u.test(summary[2]) ? -1 : Number(summary[1]);
  }
  const fileOf = (location) => location.replace(/(?::\d+|\[[\d:]+\])$/u, "");
  if (!counted || counted < 0 || locations.length !== counted || !locations.every((location) => inside(fileOf(location)))) return null;
  return { tests: unique(locations), files: unique(locations.map(fileOf)).sort() };
}

// jest's report: `FAIL src/sum.test.js` for each failing file, and `Test Suites: 1 failed, 1 passed, 2 total`; a run cut
// short counts fewer than it has (`Test Suites: 1 failed, 1 of 5 total`).
const JEST_FAIL = /^\s*FAIL\s+(\S+)(?:\s+\([^)]*\))?\s*$/u;
const JEST_SUITES = /^Test Suites:\s+(\d+) failed\b/u;
const JEST_CUT = /^(?:Test Suites|Tests):.*\b\d+ of \d+ total\b/u;

function jestFailures(lines, { cwd }) {
  const files = [];
  let counted = null;
  for (const line of lines) {
    if (JEST_CUT.test(line)) return null;
    const file = JEST_FAIL.exec(line)?.[1];
    if (file) files.push(ownFile(file, cwd));
    const count = JEST_SUITES.exec(line)?.[1];
    if (count) counted = Number(count);
  }
  const found = unique(files).sort();
  return counted && found.length === counted && found.every(inside) ? { files: found } : null;
}

// vitest's report: under `Failed Tests N`, each ` FAIL  tests/a.test.ts > suite > test name` (a project's `|name|`
// before the path), under `Failed Suites N` a file that failed as a whole, ` FAIL  tests/b.test.ts [ tests/b.test.ts ]`;
// ` Test Files  2 failed | 1 passed (3)` and `      Tests  2 failed | 5 passed (7)`; `Errors  1 error` for an error
// outside any test.
const VITEST_TEST = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+) > (.+?)\s*$/u;
const VITEST_SUITE = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+) \[ \S+ \]\s*$/u;
const VITEST_COUNT = /^\s*(Test Files|Tests|Errors)\s+(\d+) (?:failed|errors?)\b/u;

function vitestFailures(lines, { cwd }) {
  const tests = [];
  const suites = [];
  const counts = {};
  for (const line of lines) {
    const suite = VITEST_SUITE.exec(line);
    if (suite) suites.push(ownFile(suite[1], cwd));
    const test = suite ? null : VITEST_TEST.exec(line);
    if (test) tests.push({ file: ownFile(test[1], cwd), name: test[2].split(" > ").at(-1) });
    const count = VITEST_COUNT.exec(line);
    if (count) counts[count[1]] = Number(count[2]);
  }
  if (counts.Errors || (tests.length === 0 && suites.length === 0)) return null;
  const files = unique([...tests.map(({ file }) => file), ...suites]).sort();
  if (!files.every(inside) || (counts["Test Files"] ?? -1) !== files.length) return null;
  // A file that failed as a whole has no test to name: every file runs whole then.
  if (suites.length > 0) return { files };
  if ((counts.Tests ?? -1) !== tests.length) return null;
  return { tests: unique(tests.map(({ name }) => name)), files };
}

// go test's report (not -v): each failing top-level test `--- FAIL: TestAdd (0.00s)` (a subtest's indented under it),
// then its package's `FAIL\texample.com/calc\t0.003s`; a panic (a timeout's included) stops its package's other tests,
// and a package that failed with no test named or didn't build (`[build failed]`, `[setup failed]`) names nothing.
const GO_TEST = /^--- FAIL: (\S+) \(/u;
const GO_PACKAGE_FAILED = /^FAIL\t(\S+)\t/u;
const GO_PACKAGE_BROKEN = /^FAIL\t\S+ \[(?:build|setup) failed\]/u;
const GO_PACKAGE_OK = /^ok\s+\S+/u;
const GO_PANIC = /^panic: /u;

function goFailures(lines) {
  const tests = [];
  let pending = [];
  for (const line of lines) {
    if (GO_PACKAGE_BROKEN.test(line) || GO_PANIC.test(line)) return null;
    const name = GO_TEST.exec(line)?.[1];
    if (name) pending.push(name);
    const failed = GO_PACKAGE_FAILED.exec(line)?.[1];
    if (failed) {
      if (pending.length === 0) return null;
      tests.push(...pending.map((test) => `${failed} ${test}`));
      pending = [];
    } else if (GO_PACKAGE_OK.test(line) && pending.length > 0) {
      return null;
    }
  }
  return tests.length > 0 && pending.length === 0 ? { tests: unique(tests), files: [] } : null;
}

// cargo test's report, per test binary: `failures:` with each `---- tests::it_fails stdout ----`, then `failures:` with
// each failing test's name indented, and `test result: FAILED. 1 passed; 1 failed; …`. Without --no-fail-fast cargo stops
// at the first binary that fails (`error: test failed, to rerun pass …`), so later binaries never ran.
const CARGO_FAILURES = /^failures:\s*$/u;
const CARGO_NAME = /^ {4}(\S.*?)\s*$/u;
const CARGO_RESULT = /^test result: FAILED\. \d+ passed; (\d+) failed;/u;
const CARGO_STOPPED = /^error: test failed, to rerun pass /u;

function cargoFailures(lines, { asked }) {
  const names = [];
  let counted = 0;
  let listing = false;
  let stopped = false;
  for (const line of lines) {
    if (CARGO_FAILURES.test(line)) {
      listing = true;
      continue;
    }
    const name = listing ? CARGO_NAME.exec(line)?.[1] : null;
    if (name && !name.startsWith("----")) {
      names.push(name);
      continue;
    }
    if (line.trim() !== "") listing = false;
    const result = CARGO_RESULT.exec(line)?.[1];
    if (result) counted += Number(result);
    if (CARGO_STOPPED.test(line)) stopped = true;
  }
  if (stopped && !asked.includes("--no-fail-fast")) return null;
  return counted > 0 && names.length === counted ? { tests: unique(names), files: [] } : null;
}

// The options that ask each runner to stop at its first failures, the run's other tests never run: such a run is cut
// short by design, so what it names failing is no account of the check.
const STOPS_EARLY = Object.freeze({
  "playwright test": /^(?:-x|--max-failures(?:=.*)?)$/u,
  pytest: /^(?:-x|--exitfirst|--maxfail(?:=.*)?|--sw|--stepwise)$/u,
  phpunit: /^(?:--stop-on-\S+|--bail)$/u,
  rspec: /^--fail-fast(?:=.*)?$/u,
  jest: /^(?:-b|--bail(?:=.*)?)$/u,
  vitest: /^--bail(?:=.*)?$/u,
  "go test": /^--?failfast$/u
});

// Each runner's reading of its own report.
const READERS = Object.freeze({
  "jskit test": nodeFailures,
  "node --test": nodeFailures,
  "playwright test": playwrightFailures,
  pytest: pytestFailures,
  phpunit: phpunitFailures,
  rspec: rspecFailures,
  jest: jestFailures,
  vitest: vitestFailures,
  "go test": goFailures,
  "cargo test": cargoFailures
});

// A Playwright location as its command line takes it: the file part is a pattern Playwright tries on each test file's
// absolute path, so escaped and anchored to match that file's path only; then the line and column, matched exactly.
const playwrightFile = (file) => `(?:^|/)${escapeRegExp(file)}$`;

/**
 * How each runner takes what failed, after its command: the words that run those tests (or files) alone. Location
 * runners (Playwright, rspec) run a whole file whose content changed since the failed run (`changed`), as its tests'
 * lines may have moved. What failed may name files only (a record keeps no more than so many tests): a runner that
 * takes files then runs those files; go test and cargo test, which name no files, then give nothing to run alone.
 */
const NARROWERS = Object.freeze({
  "jskit test": ({ files }) => files,
  "node --test": ({ files }) => files,
  jest: ({ files }) => files,
  "playwright test": ({ tests, files }, { changed }) => (tests ? [
    ...files.filter((file) => changed.includes(file)).map(playwrightFile),
    ...tests.filter((test) => !changed.includes(test.replace(/:\d+:\d+$/u, "")))
      .map((test) => `${playwrightFile(test.replace(/:\d+:\d+$/u, ""))}${test.match(/:\d+:\d+$/u)[0]}`)
  ] : files.map(playwrightFile)),
  pytest: ({ tests, files }) => tests || files,
  phpunit: ({ tests, files }) => (tests ? ["--filter", `/(?:${tests.map(escapePcre).join("|")})\\b/`, ...files] : files),
  rspec: ({ tests, files }, { changed }) => (tests ? [
    ...files.filter((file) => changed.includes(file)),
    ...tests.filter((test) => !changed.includes(test.replace(/(?::\d+|\[[\d:]+\])$/u, "")))
  ] : files),
  vitest: ({ tests, files }) => (tests ? [...files, "-t", tests.map(escapeRegExp).join("|")] : files),
  "go test": ({ tests }) => {
    if (!tests) return [];
    const names = unique(tests.map((test) => test.split(" ")[1]));
    return [`-run=^(?:${names.map(escapeRegExp).join("|")})$`, ...unique(tests.map((test) => test.split(" ")[0]))];
  },
  "cargo test": ({ tests }, { tokens }) => {
    if (!tests) return [];
    return tokens.includes("--") ? [...tests, "--exact"] : ["--", "--exact", ...tests];
  }
});

// The number of failures a runner's report counts, where it counts more than it names (node's `ℹ fail N` per file,
// jest's `Tests: N failed`), else the failures it names: what a host's failure cap is compared with.
const FAILED_COUNT = /^(?:ℹ fail|Tests:)\s+(\d+)(?: failed\b|\s*$)/u;
function failureCount(lines, failing) {
  const counted = lines.reduce((sum, line) => sum + Number(FAILED_COUNT.exec(line)?.[1] || 0), 0);
  return Math.max(counted, (failing.tests || failing.files).length);
}

// What runs every package of a Go module: the operand a whole run gives, which a narrowed run replaces by its packages.
const GO_EVERY_PACKAGE = /^\.?\.\.\.$|^\.\/\.\.\.$/u;

/**
 * What a failed check's runner says failed, from the end of its output.
 * @param {{ argv: string[], scripts?: Record<string, string>, output: string, cwd?: string, exit: number,
 *   asked?: string[], failureCap?: number, failedCount?: number }} input argv: the command its runner runs before any
 *   files (the Stack's Test files entry, or the check's own command); asked: the check as it was asked; failureCap: the
 *   failure limit its host ran it with, if any; failedCount: the failed tests its host counted in the run's whole output,
 *   if it did (`output` may be only its end)
 * @returns {{ runner: string, tests?: string[], files: string[] } | null} tests: each failing test in the runner's own
 *   words for it; files: the failing tests' files, as the check names them; null: nothing to narrow to
 */
function failedOnly({ argv, scripts = {}, output, cwd = "", exit, asked = [], failureCap = 0, failedCount = null }) {
  // Ended by a signal (killed, out of memory, stopped): whatever it printed is no account of its run.
  if (!Number.isInteger(exit) || exit === 0 || exit >= 128) return null;
  const runner = runnerOf({ argv, scripts });
  const read = runner && READERS[runner.name];
  const words = (Array.isArray(asked) ? asked : []).map(String);
  // The check as asked, its script resolved: a stop option in the script counts as in the command.
  const askedTokens = runnerOf({ argv: words, scripts })?.tokens || words;
  const stopsEarly = STOPS_EARLY[runner?.name];
  if (!read || (stopsEarly && [...runner.tokens, ...askedTokens].some((word) => stopsEarly.test(word)))) return null;
  const lines = linesOf(output);
  const failing = read(lines, { cwd, asked: words });
  if (!failing) return null;
  // A run that reached the failure cap its host set (`V64_TEST_MAX_FAILURES`, which a runner may read from its own
  // configuration) may have stopped there, its other tests never run.
  const counted = Number.isSafeInteger(failedCount) && failedCount >= 0 ? failedCount : null;
  const capped = Number.isSafeInteger(failureCap) && failureCap > 0;
  if (capped && Math.max(failureCount(lines, failing), counted ?? 0) >= failureCap) return null;
  // The end of an output cut short names fewer failures than the run counted: the failing tests it names (or, from a
  // runner that names only files, its summaries there) must account for every one.
  if (counted !== null && (failing.tests ? failing.tests.length : failureCount(lines, failing)) < counted) return null;
  return { runner: runner.name, ...failing };
}

/**
 * The command that runs only what failed: the runner's command, the check's test-name filter (`filter`), then what
 * failed in the form that runner takes it; null when it can't (a command with operands of its own, one Vibe64 can't
 * read as one runner, or, for a whole check, a command of several parts).
 * @param {{ argv: string[], scripts?: Record<string, string>, failing: { runner: string, tests?: string[], files: string[] },
 *   changed?: string[], filter?: string[], whole?: boolean }} input changed: the failing files whose content changed since
 *   the failed run; whole: the check named no files of its own
 * @returns {{ runArgv: string[] } | null}
 */
function failedOnlyRun({ argv, scripts = {}, failing, changed = [], filter = [], whole = false }) {
  const command = (Array.isArray(argv) ? argv : []).map(String);
  const runner = runnerOf({ argv: command, scripts });
  const narrow = runner && NARROWERS[runner.name];
  if (!narrow || runner.name !== failing?.runner || (whole && runner.multiPart)) return null;
  // A direct go test of every package gives its packages up for the failing ones.
  const own = runner.name === "go test" && command.length === runner.tokens.length
    ? command.filter((word, index) => index <= runner.at + 1 || !GO_EVERY_PACKAGE.test(word)) : command;
  const bare = namedFilesPlan({ argv: own, files: [], scripts });
  if (bare.refusal || runnerOf({ argv: own, scripts })?.operands.length) return null;
  const words = narrow(failing, { changed, tokens: runner.tokens });
  return words.length > 0 ? { runArgv: [...bare.runArgv, ...filter.map(String), ...words] } : null;
}

export { failedOnly, failedOnlyRun };
