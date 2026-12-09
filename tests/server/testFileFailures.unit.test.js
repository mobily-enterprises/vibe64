// A failed check, asked again, runs only what failed (the owner, 9 Dec 2026: "it should only ever redo the test that
// failed"), for every runner of the runner table: each reads its own end-of-run report and takes back what failed in
// its own form (testFileFailures.js). A report that doesn't name every failure, a run ended by a signal or a runner the
// table doesn't know gives nothing to narrow to, so the check runs whole. Each report below is in its runner's own
// documented format.
import assert from "node:assert/strict";
import test from "node:test";

import { failedOnly, failedOnlyRun } from "../../packages/vibe64-genesis/src/server/testFileFailures.js";

const read = (argv, output, extra = {}) => failedOnly({ argv, output, exit: 1, ...extra });
const narrowed = (argv, failing, extra = {}) => failedOnlyRun({ argv, failing, ...extra })?.runArgv ?? null;

test("node --test and jskit test rerun their failing files, a file jskit test stopped included", () => {
  const report = [
    "✔ a passes (1.2ms)", "✖ b fails (2.1ms)", "ℹ tests 2", "ℹ pass 1", "ℹ fail 1", "ℹ cancelled 0", "",
    "✖ failing tests:", "", "test at tests/b.test.js:3:1", "✖ b fails (2.1ms)", "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:"
  ].join("\n");
  const node = read(["node", "--test"], report);
  assert.deepEqual(node, { runner: "node --test", files: ["tests/b.test.js"] });
  assert.deepEqual(narrowed(["node", "--test"], node), ["node", "--test", "tests/b.test.js"]);
  // jskit test prints node's report per file, and names a file it stops.
  const scripts = { test: "jskit test" };
  const stopped = `${report}\n\njskit test: stopped tests/slow.test.js after 30.0 s, its tests still running.\nℹ cancelled 1\n`;
  const jskit = read(["npm", "test"], stopped, { scripts });
  assert.deepEqual(jskit, { runner: "jskit test", files: ["tests/b.test.js", "tests/slow.test.js"] });
  assert.deepEqual(narrowed(["npm", "test"], jskit, { scripts }), ["npm", "test", "--", "tests/b.test.js", "tests/slow.test.js"]);
  // Tests cancelled with no file named, or a run ended by a signal: nothing to narrow to.
  assert.equal(read(["node", "--test"], report.replace("ℹ cancelled 0", "ℹ cancelled 2")), null);
  assert.equal(failedOnly({ argv: ["node", "--test"], output: report, exit: 137 }), null);
  // A command with files of its own would run them anyway.
  assert.equal(narrowed(["node", "--test", "tests/a.test.js"], node), null);
});

const PLAYWRIGHT = [
  "Running 3 tests using 1 worker", "",
  "  ✓  1 [chromium] › e2e/a.spec.ts:3:5 › a passes (1.0s)",
  "  ✘  2 [chromium] › e2e/[id].spec.ts:9:1 › opens (the owner's) record (2.0s)",
  "  ✘  3 [chromium] › e2e/[id].spec.ts:20:3 › signs off (2.0s)", "",
  "  1) [chromium] › e2e/[id].spec.ts:9:1 › opens (the owner's) record ──────", "", "    Error: expect(received).toBe(expected)", "",
  "  2 failed",
  "    [chromium] › e2e/[id].spec.ts:9:1 › opens (the owner's) record ──────",
  "    [chromium] › e2e/[id].spec.ts:20:3 › signs off ──────",
  "  1 passed (5.1s)"
].join("\n");

test("Playwright reruns its failing tests by file:line:col, the file escaped and anchored, or a changed file whole", () => {
  const failing = read(["npx", "playwright", "test"], PLAYWRIGHT);
  assert.deepEqual(failing, { runner: "playwright test", tests: ["e2e/[id].spec.ts:9:1", "e2e/[id].spec.ts:20:3"], files: ["e2e/[id].spec.ts"] });
  assert.deepEqual(narrowed(["npx", "playwright", "test"], failing, { filter: ["-g", "records"] }),
    ["npx", "playwright", "test", "-g", "records", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$:9:1", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$:20:3"]);
  // The location matches that file's path alone, as Playwright tries it on each test file's absolute path.
  const pattern = new RegExp("(?:^|/)e2e/\\[id\\]\\.spec\\.ts$", "i");
  assert.equal(pattern.test("/work/tests/e2e/[id].spec.ts"), true);
  assert.equal(pattern.test("/work/tests/other-e2e/[id].spec.ts") || pattern.test("/work/tests/e2e/xid].spec.ts"), false);
  // A file changed since the failed run runs whole: its tests' lines may have moved.
  assert.deepEqual(narrowed(["npx", "playwright", "test"], failing, { changed: ["e2e/[id].spec.ts"] }),
    ["npx", "playwright", "test", "(?:^|/)e2e/\\[id\\]\\.spec\\.ts$"]);
  // A run cut short, an error outside any test, or no summary at all (a web server that never started) runs whole.
  assert.equal(read(["npx", "playwright", "test"], PLAYWRIGHT.replace("  1 passed", "  1 did not run\n  1 passed")), null);
  assert.equal(read(["npx", "playwright", "test"], `${PLAYWRIGHT}\n  1 error was not a part of any test, see above for details`), null);
  assert.equal(read(["npx", "playwright", "test"], "Error: Process from config.webServer was not able to start. Exit code: 1\n"), null);
});

test("pytest reruns its failing node ids", () => {
  const report = [
    "============================= test session starts ==============================", "collected 4 items", "",
    "tests/test_math.py .F                                                    [ 50%]",
    "tests/test_io.py .E                                                      [100%]", "",
    "=========================== short test summary info ============================",
    "FAILED tests/test_math.py::test_divide[2-0] - ZeroDivisionError: division by zero",
    "ERROR tests/test_io.py::TestFiles::test_open - FileNotFoundError: data.txt",
    "=================== 1 failed, 2 passed, 1 error in 0.08s ==================="
  ].join("\n");
  const failing = read(["python3", "-m", "pytest"], report);
  assert.deepEqual(failing.tests, ["tests/test_math.py::test_divide[2-0]", "tests/test_io.py::TestFiles::test_open"]);
  assert.deepEqual(narrowed(["python3", "-m", "pytest"], failing),
    ["python3", "-m", "pytest", "tests/test_math.py::test_divide[2-0]", "tests/test_io.py::TestFiles::test_open"]);
  // Stopped after a number of failures, or a file that failed to collect: whole.
  assert.equal(read(["pytest"], `${report}\n!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!`), null);
  assert.equal(read(["pytest"], report.replace("ERROR tests/test_io.py::TestFiles::test_open", "ERROR tests/test_io.py")), null);
});

test("PHPUnit reruns its failing tests through --filter with their test files, and Pest its failing files", () => {
  const report = [
    "PHPUnit 11.4.0 by Sebastian Bergmann and contributors.", "", ".F.E                                                                4 / 4 (100%)", "",
    "There was 1 error:", "", "1) Tests\\Unit\\MailerTest::testSends", "RuntimeException: SMTP unreachable", "",
    "/app/src/Mailer.php:40", "/app/tests/Unit/MailerTest.php:18", "", "--", "",
    "There was 1 failure:", "", "1) Tests\\Unit\\MathTest::testAdd with data set #1 (2, 2, 5)", "Failed asserting that 4 matches expected 5.", "",
    "/app/tests/Unit/MathTest.php:22", "", "FAILURES!", "Tests: 4, Assertions: 4, Errors: 1, Failures: 1."
  ].join("\n");
  const failing = read(["vendor/bin/phpunit"], report, { cwd: "/app" });
  assert.deepEqual(failing, { runner: "phpunit", tests: ["Tests\\Unit\\MailerTest::testSends", "Tests\\Unit\\MathTest::testAdd"],
    files: ["tests/Unit/MailerTest.php", "tests/Unit/MathTest.php"] });
  assert.deepEqual(narrowed(["vendor/bin/phpunit"], failing), ["vendor/bin/phpunit", "--filter",
    "/(?:Tests\\\\Unit\\\\MailerTest\\:\\:testSends|Tests\\\\Unit\\\\MathTest\\:\\:testAdd)\\b/", "tests/Unit/MailerTest.php", "tests/Unit/MathTest.php"]);
  assert.equal(read(["vendor/bin/phpunit"], report.replace("Failures: 1.", "Failures: 2."), { cwd: "/app" }), null, "a count it doesn't name");
  const pest = [
    "   FAIL  Tests\\Feature\\CartTest", "  ✓ adds an item", "  ⨯ removes an item                                                     0.02s", "",
    "  ────────────────────────────────────────────────────────────────────────────",
    "   FAILED  Tests\\Feature\\CartTest > removes an item", "  Failed asserting that 1 is identical to 0.", "",
    "  at tests/Feature/CartTest.php:14", "     10▕     $cart->remove('apple');", "",
    "  Tests:    1 failed, 2 passed (3 assertions)", "  Duration: 0.11s"
  ].join("\n");
  const pestFailing = read(["vendor/bin/pest"], pest);
  assert.deepEqual(pestFailing, { runner: "phpunit", files: ["tests/Feature/CartTest.php"] });
  assert.deepEqual(narrowed(["vendor/bin/pest"], pestFailing), ["vendor/bin/pest", "tests/Feature/CartTest.php"]);
});

test("rspec reruns its failing examples by file:line, or a changed file whole", () => {
  const report = [
    "..F.", "", "Failures:", "", "  1) Cart removes an item", "     Failure/Error: expect(cart.items).to be_empty",
    "     # ./spec/cart_spec.rb:14:in `block (2 levels) in <top (required)>'", "",
    "Finished in 0.01234 seconds (files took 0.1 seconds to load)", "4 examples, 1 failure", "",
    "Failed examples:", "", "rspec ./spec/cart_spec.rb:12 # Cart removes an item"
  ].join("\n");
  const failing = read(["bundle", "exec", "rspec"], report);
  assert.deepEqual(failing, { runner: "rspec", tests: ["spec/cart_spec.rb:12"], files: ["spec/cart_spec.rb"] });
  assert.deepEqual(narrowed(["bundle", "exec", "rspec"], failing), ["bundle", "exec", "rspec", "spec/cart_spec.rb:12"]);
  assert.deepEqual(narrowed(["bundle", "exec", "rspec"], failing, { changed: ["spec/cart_spec.rb"] }), ["bundle", "exec", "rspec", "spec/cart_spec.rb"]);
  assert.equal(read(["rspec"], report.replace("4 examples, 1 failure", "4 examples, 1 failure, 1 error occurred outside of examples")), null);
});

test("jest reruns its failing files", () => {
  const report = [
    "PASS src/sum.test.js", "FAIL src/cart.test.js (1.234 s)", "  ● Cart › removes an item", "",
    "    expect(received).toHaveLength(expected)", "", "Test Suites: 1 failed, 1 passed, 2 total", "Tests:       1 failed, 3 passed, 4 total"
  ].join("\n");
  const failing = read(["npx", "jest"], report);
  assert.deepEqual(failing, { runner: "jest", files: ["src/cart.test.js"] });
  assert.deepEqual(narrowed(["npx", "jest"], failing), ["npx", "jest", "src/cart.test.js"]);
  assert.equal(read(["npx", "jest"], report.replace("Test Suites: 1 failed", "Test Suites: 2 failed")), null);
});

test("vitest reruns its failing tests through -t with their files, or a file that failed as a whole", () => {
  const report = [
    " ❯ tests/cart.test.ts (3 tests | 1 failed) 6ms", "   × Cart > removes an item 3ms", "",
    "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯", "", " FAIL  tests/cart.test.ts > Cart > removes an item (1)",
    "AssertionError: expected [ 'apple' ] to have a length of +0 but got 1", " ❯ tests/cart.test.ts:14:24", "",
    " Test Files  1 failed | 2 passed (3)", "      Tests  1 failed | 8 passed (9)", "   Duration  412ms"
  ].join("\n");
  const failing = read(["npx", "vitest", "run"], report);
  assert.deepEqual(failing, { runner: "vitest", tests: ["removes an item (1)"], files: ["tests/cart.test.ts"] });
  assert.deepEqual(narrowed(["npx", "vitest", "run"], failing), ["npx", "vitest", "run", "tests/cart.test.ts", "-t", "removes an item \\(1\\)"]);
  const suite = report.replace(" FAIL  tests/cart.test.ts > Cart > removes an item (1)", " FAIL  tests/cart.test.ts [ tests/cart.test.ts ]");
  assert.deepEqual(read(["npx", "vitest", "run"], suite), { runner: "vitest", files: ["tests/cart.test.ts"] });
  assert.equal(read(["npx", "vitest", "run"], `${report}\n     Errors  1 error`), null, "an error outside any test");
});

test("go test reruns its failing top-level tests through -run, in their packages", () => {
  const report = [
    "--- FAIL: TestDivide (0.00s)", "    calc_test.go:12: got 0, want error", "--- FAIL: TestTable (0.00s)",
    "    --- FAIL: TestTable/negative (0.00s)", "        calc_test.go:30: got 1, want -1", "FAIL",
    "FAIL\texample.com/shop/calc\t0.004s", "ok  \texample.com/shop/cart\t0.003s", "FAIL"
  ].join("\n");
  const failing = read(["go", "test", "./..."], report);
  assert.deepEqual(failing, { runner: "go test", tests: ["example.com/shop/calc TestDivide", "example.com/shop/calc TestTable"], files: [] });
  assert.deepEqual(narrowed(["go", "test", "./..."], failing), ["go", "test", "-run=^(?:TestDivide|TestTable)$", "example.com/shop/calc"]);
  // A package that didn't build, or a panic, which stops the package's other tests: whole.
  assert.equal(read(["go", "test", "./..."], `${report}\nFAIL\texample.com/shop/api [build failed]`), null);
  assert.equal(read(["go", "test", "./..."], report.replace("FAIL\texample.com", "panic: runtime error: index out of range\nFAIL\texample.com")), null);
});

test("cargo test reruns its failing tests by exact name, once it ran every target", () => {
  const report = [
    "     Running unittests src/lib.rs (target/debug/deps/shop-1a2b3c)", "", "running 3 tests",
    "test cart::tests::adds ... ok", "test cart::tests::removes ... FAILED", "test calc::tests::divides ... FAILED", "",
    "failures:", "", "---- cart::tests::removes stdout ----", "", "thread 'cart::tests::removes' panicked at src/cart.rs:40:9:",
    "assertion `left == right` failed", "  left: 1", " right: 0", "",
    "failures:", "    calc::tests::divides", "    cart::tests::removes", "",
    "test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s", "",
    "error: 1 target failed:", "    `--lib`"
  ].join("\n");
  const argv = ["cargo", "test", "--no-fail-fast"];
  const failing = read(argv, report, { asked: argv });
  assert.deepEqual(failing, { runner: "cargo test", tests: ["calc::tests::divides", "cart::tests::removes"], files: [] });
  assert.deepEqual(narrowed(argv, failing), [...argv, "--", "--exact", "calc::tests::divides", "cart::tests::removes"]);
  // Without --no-fail-fast, cargo stopped at the first failing target: later targets never ran.
  const stopped = report.replace("error: 1 target failed:\n    `--lib`", "error: test failed, to rerun pass `--lib`");
  assert.equal(read(["cargo", "test"], stopped, { asked: ["cargo", "test"] }), null);
});

test("a runner the table doesn't know, or a report of another runner, gives nothing to narrow to", () => {
  assert.equal(read(["make", "test"], PLAYWRIGHT), null);
  const failing = read(["npx", "playwright", "test"], PLAYWRIGHT);
  assert.equal(narrowed(["npx", "jest"], failing), null);
});

// Review, 10 Dec 2026: a failed whole `npm run verify` (jskit verify: lint, Genesis's check, the test suites, stopping at
// the first that fails and giving its arguments to the last) was rerun as `npm run verify -- <file>`, which sent the file
// to one part and ran the others whole.
test("a whole check of a command of several parts never runs only what failed; its Test files entry's runner does", () => {
  const scripts = { verify: "jskit verify", "test:server": "jskit test" };
  const failing = { runner: "jskit test", files: ["tests/server/a.test.js"] };
  assert.equal(narrowed(["npm", "run", "verify"], failing, { scripts, whole: true }), null);
  assert.deepEqual(narrowed(["npm", "run", "test:server"], failing, { scripts, whole: true }), ["npm", "run", "test:server", "--", "tests/server/a.test.js"]);
  // Named files of it are its own command with fewer of them, as the check asked it.
  assert.deepEqual(narrowed(["npm", "run", "verify"], failing, { scripts }), ["npm", "run", "verify", "--", "tests/server/a.test.js"]);
});

// Review, 10 Dec 2026: a failure placed in a file that is no test file named a file to run that runs nothing of it.
test("a failure its runner places outside a test class's own file, or a test class's setup, gives nothing to narrow to", () => {
  const pest = [
    "   FAILED  Tests\\Feature\\UserTest > it saves", "  Failed asserting that null is not null.", "",
    "  at app/Models/User.php:31", "", "  Tests:    1 failed, 4 passed (5 assertions)"
  ].join("\n");
  assert.equal(read(["vendor/bin/pest"], pest), null, "Pest's `at` in the code under test");
  const inherited = [
    "There was 1 failure:", "", "1) Tests\\Unit\\MathTest::testAdd", "Failed asserting that 4 matches expected 5.", "",
    "/app/tests/Unit/BaseTest.php:22", "", "FAILURES!", "Tests: 4, Assertions: 4, Failures: 1."
  ].join("\n");
  assert.equal(read(["vendor/bin/phpunit"], inherited, { cwd: "/app" }), null, "a frame in an abstract base class's file");
  const setUp = [
    "There was 1 error:", "", "1) Tests\\Unit\\MailerTest", "RuntimeException: SMTP unreachable", "", "/app/tests/Unit/MailerTest.php:9", "",
    "ERRORS!", "Tests: 3, Assertions: 0, Errors: 1."
  ].join("\n");
  assert.equal(read(["vendor/bin/phpunit"], setUp, { cwd: "/app" }), null, "a class's setUpBeforeClass");
  // A risky test is no failure: its section counts nothing.
  const risky = [
    "There was 1 risky test:", "", "1) Tests\\Unit\\CartTest::testEmpty", "This test did not perform any assertions", "",
    "/app/tests/Unit/CartTest.php:8", "", "--", "", "There was 1 failure:", "", "1) Tests\\Unit\\MathTest::testAdd",
    "Failed asserting that 4 matches expected 5.", "", "/app/tests/Unit/MathTest.php:22", "", "FAILURES!",
    "Tests: 4, Assertions: 3, Failures: 1, Risky: 1."
  ].join("\n");
  assert.deepEqual(read(["vendor/bin/phpunit"], risky, { cwd: "/app" }),
    { runner: "phpunit", tests: ["Tests\\Unit\\MathTest::testAdd"], files: ["tests/Unit/MathTest.php"] });
});

// Review, 10 Dec 2026: a run asked to stop at its first failures never ran its other tests, so what it names failing is
// no account of the check.
test("a run its command asks to stop at its first failures, or whose summary counts fewer run than it has, runs whole", () => {
  const jest = "FAIL src/cart.test.js\nTest Suites: 1 failed, 1 passed, 2 total\nTests:       1 failed, 3 passed, 4 total\n";
  assert.ok(read(["npx", "jest"], jest), "the same report, run to its end");
  assert.equal(read(["npx", "jest", "--bail"], jest), null);
  assert.equal(read(["npm", "test"], jest, { scripts: { test: "jest -b" } }), null, "in its script too");
  assert.equal(read(["npx", "jest"], jest.replace("1 passed, 2 total", "1 of 5 total")), null);
  const rspec = "rspec ./spec/cart_spec.rb:12 # Cart removes an item\n4 examples, 1 failure\n";
  assert.equal(read(["bundle", "exec", "rspec", "--fail-fast"], rspec), null);
  const vitest = " FAIL  tests/cart.test.ts > Cart > removes\n Test Files  1 failed | 2 passed (3)\n      Tests  1 failed | 8 passed (9)\n";
  assert.equal(read(["npx", "vitest", "run", "--bail=1"], vitest), null);
  const go = "--- FAIL: TestDivide (0.00s)\nFAIL\texample.com/shop/calc\t0.004s\n";
  assert.equal(read(["go", "test", "-failfast", "./..."], go), null);
  const phpunit = "There was 1 failure:\n\n1) Tests\\Unit\\MathTest::testAdd\n\n/app/tests/Unit/MathTest.php:22\n\nTests: 4, Assertions: 4, Failures: 1.\n";
  assert.equal(read(["vendor/bin/phpunit", "--stop-on-failure"], phpunit, { cwd: "/app" }), null);
  assert.equal(read(["vendor/bin/pest", "--bail"], phpunit, { cwd: "/app" }), null);
  assert.equal(read(["npx", "playwright", "test", "-x"], PLAYWRIGHT), null);
});

// Review, 10 Dec 2026: a record that kept only its failing files (too many tests to keep) made these runners throw.
test("what failed named by files only reruns those files where the runner takes files, and nothing for go test and cargo test", () => {
  assert.deepEqual(narrowed(["npx", "playwright", "test"], { runner: "playwright test", files: ["e2e/a.spec.ts"] }),
    ["npx", "playwright", "test", "(?:^|/)e2e/a\\.spec\\.ts$"]);
  assert.deepEqual(narrowed(["pytest"], { runner: "pytest", files: ["tests/test_a.py"] }), ["pytest", "tests/test_a.py"]);
  assert.deepEqual(narrowed(["rspec"], { runner: "rspec", files: ["spec/a_spec.rb"] }), ["rspec", "spec/a_spec.rb"]);
  assert.equal(narrowed(["go", "test", "./..."], { runner: "go test", files: [] }), null);
  assert.equal(narrowed(["cargo", "test"], { runner: "cargo test", files: [] }), null);
});

// Review, 10 Dec 2026: a run that reached its host's failure cap (V64_TEST_MAX_FAILURES, which a runner may read from its
// own configuration) may have stopped there.
test("a run whose failures reach the failure cap its host set runs whole", () => {
  const report = "test at tests/b.test.js:3:1\nℹ fail 12\n\ntest at tests/c.test.js:3:1\nℹ fail 8\n";
  assert.deepEqual(read(["node", "--test"], report), { runner: "node --test", files: ["tests/b.test.js", "tests/c.test.js"] });
  assert.equal(read(["node", "--test"], report, { failureCap: 20 }), null, "20 failures counted, at the cap");
  assert.ok(read(["node", "--test"], report, { failureCap: 21 }));
});
