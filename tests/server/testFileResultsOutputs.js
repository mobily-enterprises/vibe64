// Runners' real reports, captured from real runs on a probe project (public's runners: node v26.15.1, @jskit-ai/jskit-catalog
// 0.2.245, vitest 5.0.1, @playwright/test 1.61.1; 26 Dec 2026, f44r), stdout then stderr as a check's output has both, with
// what readTestResults reads of each (testFileResults.unit.test.js). Its project folder was /tmp/v64/ba84184e/probe-f44r-9U6lX2.

const CWD = "/tmp/v64/ba84184e/probe-f44r-9U6lX2";
const passed = (file, name) => ({ file, name, outcome: "passed" });
const failed = (file, name) => ({ file, name, outcome: "failed" });
const skipped = (file, name) => ({ file, name, outcome: "skipped" });

const MULTI_SPEC_OUTPUT = "✔ a passes (1.33111ms)\n✖ a fails (1.156938ms)\n﹣ a skipped (0.152319ms) # SKIP\n▶ grp\n  ✔ inner ok (0.170654ms)\n✔ grp (0.602531ms)\n✔ b passes (1.234431ms)\n✔ tests/empty.test.js (76.855782ms)\nℹ tests 6\nℹ suites 1\nℹ pass 4\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\nℹ duration_ms 119.203129\n\n✖ failing tests:\n\ntest at tests/a.test.js:4:1\n✖ a fails (1.156938ms)\n  AssertionError [ERR_ASSERTION]: 1 == 2\n      at TestContext.<anonymous> (file:///tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js:4:32)\n      at Test.runInAsyncScope (node:internal/test_runner/test:896:14)\n      at Test.run (node:internal/test_runner/test:1446:25)\n      at Test.processPendingSubtests (node:internal/test_runner/test:1018:18)\n      at Test.postRun (node:internal/test_runner/test:1588:19)\n      at Test.run (node:internal/test_runner/test:1511:12)\n      at async startSubtestAfterBootstrap (node:internal/test_runner/harness:363:3) {\n    generatedMessage: true,\n    code: 'ERR_ASSERTION',\n    actual: 1,\n    expected: 2,\n    operator: '==',\n    diff: 'simple'\n  }\n\n\n";
const VITEST_UNDER_NODE_OUTPUT = "file:///vibe64/trees/vibe64-online/2026-12-08_15-19-11.wt-000000000001/source/public/node_modules/vitest/dist/chunks/run.C5UmxDPh.js:2727\n\t\tvalidateTags(runner.config, suiteTags);\n\t\t                    ^\n\nTypeError: Cannot read properties of undefined (reading 'config')\n    at initSuite (file:///vibe64/trees/vibe64-online/2026-12-08_15-19-11.wt-000000000001/source/public/node_modules/vitest/dist/chunks/run.C5UmxDPh.js:2727:23)\n    at createSuiteCollector (file:///vibe64/trees/vibe64-online/2026-12-08_15-19-11.wt-000000000001/source/public/node_modules/vitest/dist/chunks/run.C5UmxDPh.js:2607:2)\n    at Object.suiteFn (file:///vibe64/trees/vibe64-online/2026-12-08_15-19-11.wt-000000000001/source/public/node_modules/vitest/dist/chunks/run.C5UmxDPh.js:2811:10)\n    at chain (file:///vibe64/trees/vibe64-online/2026-12-08_15-19-11.wt-000000000001/source/public/node_modules/vitest/dist/chunks/run.C5UmxDPh.js:1859:14)\n    at file:///tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/c.vitest.js:2:1\n    at #evaluateSync (node:internal/modules/esm/module_job:702:24)\n    at ModuleJobSync.run (node:internal/modules/esm/module_job:687:25)\n    at node:internal/modules/esm/loader:704:42\n\nNode.js v26.15.1\n✖ tests/c.vitest.js (138.94032ms)\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 150.591394\n\n✖ failing tests:\n\ntest at tests/c.vitest.js:1:1\n✖ tests/c.vitest.js (138.94032ms)\n  'test failed'\n\n\n";
const JUNIT_OUTPUT = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<testsuites>\n\t<testcase name=\"a passes\" time=\"0.001354\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\"/>\n\t<testcase name=\"a fails\" time=\"0.001293\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\">\n\t\t<failure type=\"testCodeFailure\" message=\"1 == 2\">\n[Error [ERR_TEST_FAILURE]: 1 == 2] {\n  code: 'ERR_TEST_FAILURE',\n  failureType: 'testCodeFailure',\n  cause: AssertionError [ERR_ASSERTION]: 1 == 2\n      at TestContext.&lt;anonymous> (file:///tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js:4:32)\n      at Test.runInAsyncScope (node:internal/test_runner/test:896:14)\n      at Test.run (node:internal/test_runner/test:1446:25)\n      at Test.processPendingSubtests (node:internal/test_runner/test:1018:18)\n      at Test.postRun (node:internal/test_runner/test:1588:19)\n      at Test.run (node:internal/test_runner/test:1511:12)\n      at async startSubtestAfterBootstrap (node:internal/test_runner/harness:363:3) {\n    generatedMessage: true,\n    code: 'ERR_ASSERTION',\n    actual: 1,\n    expected: 2,\n    operator: '==',\n    diff: 'simple'\n  }\n}\n\t\t</failure>\n\t</testcase>\n\t<testcase name=\"a skipped\" time=\"0.000138\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\">\n\t\t<skipped type=\"skipped\" message=\"true\"/>\n\t</testcase>\n\t<testsuite name=\"grp\" time=\"0.000585\" disabled=\"0\" errors=\"0\" tests=\"1\" failures=\"0\" skipped=\"0\" timestamp=\"2026-12-26T18:19:48.293Z\" hostname=\"vibe64-mercmobily\">\n\t\t<testcase name=\"inner ok\" time=\"0.000168\" classname=\"grp\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\"/>\n\t</testsuite>\n\t<testcase name=\"b passes\" time=\"0.001218\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/b.test.js\"/>\n\t<!-- tests 5 -->\n\t<!-- suites 1 -->\n\t<!-- pass 3 -->\n\t<!-- fail 1 -->\n\t<!-- cancelled 0 -->\n\t<!-- skipped 1 -->\n\t<!-- todo 0 -->\n\t<!-- duration_ms 122.849208 -->\n</testsuites>\n\n\n";
const JSKIT_SPEC_OUTPUT = "✔ a passes (1.840334ms)\n✖ a fails (1.476473ms)\n﹣ a skipped (0.149819ms) # SKIP\n▶ grp\n  ✔ inner ok (0.513408ms)\n✔ grp (0.852223ms)\n✔ b passes (1.848779ms)\nℹ tests 5\nℹ suites 1\nℹ pass 3\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\nℹ duration_ms 132.210034\n\n✖ failing tests:\n\ntest at tests/a.test.js:4:1\n✖ a fails (1.476473ms)\n  AssertionError [ERR_ASSERTION]: 1 == 2\n      at TestContext.<anonymous> (file:///tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js:4:32)\n      at Test.runInAsyncScope (node:internal/test_runner/test:896:14)\n      at Test.run (node:internal/test_runner/test:1446:25)\n      at async Test.processPendingSubtests (node:internal/test_runner/test:1018:7) {\n    generatedMessage: true,\n    code: 'ERR_ASSERTION',\n    actual: 1,\n    expected: 2,\n    operator: '==',\n    diff: 'simple'\n  }\n\njskit test: 2 test file(s) at a time (V64_TEST_CONCURRENCY).\njskit test: 2 test file(s) in 0.2 s (bound 45.0 min); the slowest, time / bound:\n  0.0 s / 10.0 min  tests/a.test.js\n  0.0 s / 10.0 min  tests/b.test.js\njskit test: the slowest tests:\n  0.0 s  tests/b.test.js: b passes\n  0.0 s  tests/a.test.js: a passes\n  0.0 s  tests/a.test.js: a fails\n  0.0 s  tests/a.test.js: grp\n  0.0 s  tests/a.test.js: a skipped\njskit test: the longest a file's process lived after its last test and after hooks, time / bound: 0.0 s / 10.0 s  tests/a.test.js\njskit test: the longest a file's process took to exit (its exit listeners and Node's own exit work, to a quarter second), time / bound: 0.0 s / 10.0 s  tests/b.test.js\n\n";
const JSKIT_JUNIT_OUTPUT = "✔ a passes (1.255821ms)\n✖ a fails (0.974333ms)\n﹣ a skipped (0.101504ms) # SKIP\n▶ grp\n  ✔ inner ok (0.321551ms)\n✔ grp (0.53827ms)\nℹ tests 4\nℹ suites 1\nℹ pass 2\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\nℹ duration_ms 103.673858\n\n✖ failing tests:\n\ntest at tests/a.test.js:4:1\n✖ a fails (0.974333ms)\n  AssertionError [ERR_ASSERTION]: 1 == 2\n      at TestContext.<anonymous> (file:///tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js:4:32)\n      at Test.runInAsyncScope (node:internal/test_runner/test:896:14)\n      at Test.run (node:internal/test_runner/test:1446:25)\n      at async Test.processPendingSubtests (node:internal/test_runner/test:1018:7) {\n    generatedMessage: true,\n    code: 'ERR_ASSERTION',\n    actual: 1,\n    expected: 2,\n    operator: '==',\n    diff: 'simple'\n  }\n\njskit test: 2 test file(s) at a time (V64_TEST_CONCURRENCY).\n(node:3341965) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 end listeners added to [TestsStream]. MaxListeners is 10. Use emitter.setMaxListeners() to increase limit\n(Use `node --trace-warnings ...` to show where the warning was created)\n<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<testsuites>\n\t<testcase name=\"a passes\" time=\"0.001256\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\"/>\n\t<testcase name=\"a fails\" time=\"0.000974\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\">\n\t\t<failure type=\"testCodeFailure\" message=\"1 == 2\">\n[Error [ERR_TEST_FAILURE]: 1 == 2] {\n  code: 'ERR_TEST_FAILURE',\n  failureType: 'testCodeFailure',\n  cause: AssertionError [ERR_ASSERTION]: 1 == 2\n      at TestContext.&lt;anonymous> (file:///tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js:4:32)\n      at Test.runInAsyncScope (node:internal/test_runner/test:896:14)\n      at Test.run (node:internal/test_runner/test:1446:25)\n      at async Test.processPendingSubtests (node:internal/test_runner/test:1018:7) {\n    generatedMessage: true,\n    code: 'ERR_ASSERTION',\n    actual: 1,\n    expected: 2,\n    operator: '==',\n    diff: 'simple'\n  }\n}\n\t\t</failure>\n\t</testcase>\n\t<testcase name=\"a skipped\" time=\"0.000102\" classname=\"test\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\">\n\t\t<skipped type=\"skipped\" message=\"true\"/>\n\t</testcase>\n\t<testsuite name=\"grp\" time=\"0.000538\" disabled=\"0\" errors=\"0\" tests=\"1\" failures=\"0\" skipped=\"0\" timestamp=\"2026-12-26T18:19:49.038Z\" hostname=\"vibe64-mercmobily\">\n\t\t<testcase name=\"inner ok\" time=\"0.000322\" classname=\"grp\" file=\"/tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/a.test.js\"/>\n\t</testsuite>\n\t<!-- tests 4 -->\n\t<!-- suites 1 -->\n\t<!-- pass 2 -->\n\t<!-- fail 1 -->\n\t<!-- cancelled 0 -->\n\t<!-- skipped 1 -->\n\t<!-- todo 0 -->\n\t<!-- duration_ms 103.673858 -->\n</testsuites>\njskit test: 1 test file(s) in 0.2 s (bound 45.0 min); the slowest, time / bound:\n  0.0 s / 10.0 min  tests/a.test.js\njskit test: the slowest tests:\n  0.0 s  tests/a.test.js: a passes\n  0.0 s  tests/a.test.js: a fails\n  0.0 s  tests/a.test.js: grp\n  0.0 s  tests/a.test.js: a skipped\njskit test: the longest a file's process lived after its last test and after hooks, time / bound: 0.0 s / 10.0 s  tests/a.test.js\njskit test: the longest a file's process took to exit (its exit listeners and Node's own exit work, to a quarter second), time / bound: 0.0 s / 10.0 s  tests/a.test.js\n\n";
const VITEST_VERBOSE_OUTPUT = "\n RUN  v5.0.1 /tmp/v64/ba84184e/probe-f44r-9U6lX2\n\n ✓ tests/d.vitest.js > d ok 2ms\n ✓ tests/c.vitest.js > c suite > c ok 2ms\n × tests/c.vitest.js > c suite > c bad 7ms\n   → expected 1 to be 2 // Object.is equality\n ↓ tests/c.vitest.js > c suite > c skip\n\n Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 2 passed | 1 skipped (4)\n   Start at  18:19:50\n   Duration  194ms (import 34%, transform 31%, tests 19%, worker 15%, environment 1%)\n\n\n\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n\n FAIL  tests/c.vitest.js > c suite > c bad\nAssertionError: expected 1 to be 2 // Object.is equality\n\n- Expected\n+ Received\n\n- 2\n+ 1\n\n ❯ tests/c.vitest.js:2:101\n      1| import { describe, it, expect } from \"vitest\";\n      2| describe(\"c suite\", () => { it(\"c ok\", () => { expect(1).toBe(1); }); …\n       |                                                                                                     ^\n      3|\n\n⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯\n\n\n";
const VITEST_DEFAULT_OUTPUT = "\n RUN  v5.0.1 /tmp/v64/ba84184e/probe-f44r-9U6lX2\n\n ✓ tests/d.vitest.js (1 test) 4ms\n ❯ tests/c.vitest.js (3 tests | 1 failed | 1 skipped) 11ms\n   ❯ c suite (3)\n     ✓ c ok 2ms\n     × c bad 7ms\n     ↓ c skip\n\n Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 2 passed | 1 skipped (4)\n   Start at  18:19:49\n   Duration  210ms (transform 44%, import 25%, tests 17%, worker 12%, environment 1%)\n\n\n\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n\n FAIL  tests/c.vitest.js > c suite > c bad\nAssertionError: expected 1 to be 2 // Object.is equality\n\n- Expected\n+ Received\n\n- 2\n+ 1\n\n ❯ tests/c.vitest.js:2:101\n      1| import { describe, it, expect } from \"vitest\";\n      2| describe(\"c suite\", () => { it(\"c ok\", () => { expect(1).toBe(1); }); …\n       |                                                                                                     ^\n      3|\n\n⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯\n\n\n";
const VITEST_NONE_OUTPUT = "\n RUN  v5.0.1 /tmp/v64/ba84184e/probe-f44r-9U6lX2\n\n\nNo test files found, exiting with code 1\n\nfilter: tests/nothing.vitest.js\ninclude: tests/**/*.vitest.js\nexclude:  **/node_modules/**, **/.git/**\n\n\n";
const PW_LIST_OUTPUT = "\nRunning 5 tests using 1 worker\n\n  ✓  1 tests/e.spec.mjs:2:1 › e ok (8ms)\n  ✘  2 tests/e.spec.mjs:3:1 › e bad (6ms)\n  -  3 tests/e.spec.mjs:4:6 › e skip\n  ✓  4 tests/e.spec.mjs:5:29 › eg › e inner (4ms)\n  ✓  5 tests/f.spec.mjs:2:1 › f ok (2ms)\n\n\n  1) tests/e.spec.mjs:3:1 › e bad ──────────────────────────────────────────────────────────────────\n\n    Error: expect(received).toBe(expected) // Object.is equality\n\n    Expected: 2\n    Received: 1\n\n      1 | import { test, expect } from \"@playwright/test\";\n      2 | test(\"e ok\", () => { expect(1).toBe(1); });\n    > 3 | test(\"e bad\", () => { expect(1).toBe(2); });\n        |                                 ^\n      4 | test.skip(\"e skip\", () => {});\n      5 | test.describe(\"eg\", () => { test(\"e inner\", () => {}); });\n      6 |\n        at /tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/e.spec.mjs:3:33\n\n    Error Context: test-results/e-e-bad/error-context.md\n\n  1 failed\n    tests/e.spec.mjs:3:1 › e bad ───────────────────────────────────────────────────────────────────\n  1 skipped\n  3 passed (1.4s)\n\n(node:3343815) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.\n(Use `node --trace-warnings ...` to show where the warning was created)\n(node:3343862) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.\n(Use `node --trace-warnings ...` to show where the warning was created)\n\n";
const PW_DOT_OUTPUT = "\nRunning 5 tests using 1 worker\n·F°··\n\n  1) tests/e.spec.mjs:3:1 › e bad ──────────────────────────────────────────────────────────────────\n\n    Error: expect(received).toBe(expected) // Object.is equality\n\n    Expected: 2\n    Received: 1\n\n      1 | import { test, expect } from \"@playwright/test\";\n      2 | test(\"e ok\", () => { expect(1).toBe(1); });\n    > 3 | test(\"e bad\", () => { expect(1).toBe(2); });\n        |                                 ^\n      4 | test.skip(\"e skip\", () => {});\n      5 | test.describe(\"eg\", () => { test(\"e inner\", () => {}); });\n      6 |\n        at /tmp/v64/ba84184e/probe-f44r-9U6lX2/tests/e.spec.mjs:3:33\n\n    Error Context: test-results/e-e-bad/error-context.md\n\n  1 failed\n    tests/e.spec.mjs:3:1 › e bad ───────────────────────────────────────────────────────────────────\n  1 skipped\n  3 passed (1.6s)\n\n(node:3343091) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.\n(Use `node --trace-warnings ...` to show where the warning was created)\n(node:3343482) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.\n(Use `node --trace-warnings ...` to show where the warning was created)\n\n";
const A = "tests/a.test.js";
const B = "tests/b.test.js";
const C = "tests/c.vitest.js";
const D = "tests/d.vitest.js";
const E = "tests/e.spec.mjs";
const F = "tests/f.spec.mjs";
const unreadable = (reason) => ({ known: false, reason, tests: [] });

export const RUNNER_OUTPUTS = [
  {
    label: "node --test's spec report of three files",
    runner: "node --test",
    output: MULTI_SPEC_OUTPUT,
    files: [A, B, "tests/empty.test.js"],
    expected: unreadable("node's spec report doesn't say which file a test that passed is in, and more than one file ran")
  },
  {
    label: "node --test's spec report of a Vitest file, which fails to load under node",
    runner: "node --test",
    output: VITEST_UNDER_NODE_OUTPUT,
    files: [C],
    expected: { known: true, tests: [failed(C, C)] }
  },
  {
    label: "node --test's JUnit report of two files",
    runner: "node --test",
    output: JUNIT_OUTPUT,
    files: [A, B],
    expected: { known: true, tests: [passed(A, "a passes"), failed(A, "a fails"), skipped(A, "a skipped"), passed(A, "inner ok"), passed(B, "b passes")] }
  },
  {
    label: "jskit test's spec report of two files, without the JUnit report",
    runner: "jskit test",
    output: JSKIT_SPEC_OUTPUT,
    files: [A, B],
    expected: unreadable("node's spec report doesn't say which file a test that passed is in, and more than one file ran")
  },
  {
    label: "jskit test's spec report of one file, every test that file's",
    runner: "jskit test",
    output: JSKIT_SPEC_OUTPUT.replace(/^✔ b passes.*\n/mu, "").replace("ℹ tests 5", "ℹ tests 4"),
    files: [A],
    expected: { known: true, tests: [passed(A, "a passes"), failed(A, "a fails"), skipped(A, "a skipped"), passed(A, "inner ok")] }
  },
  {
    label: "jskit test's spec and JUnit reports of one file",
    runner: "jskit test",
    output: JSKIT_JUNIT_OUTPUT,
    files: [A],
    expected: { known: true, tests: [passed(A, "a passes"), failed(A, "a fails"), skipped(A, "a skipped"), passed(A, "inner ok")] }
  },
  {
    label: "vitest's verbose report of two files",
    runner: "vitest",
    output: VITEST_VERBOSE_OUTPUT,
    files: [C, D],
    expected: { known: true, tests: [passed(D, "d ok"), passed(C, "c suite > c ok"), failed(C, "c suite > c bad"), skipped(C, "c suite > c skip")] }
  },
  {
    label: "vitest's default report, which names no file of a test that passed",
    runner: "vitest",
    output: VITEST_DEFAULT_OUTPUT,
    files: [C, D],
    expected: unreadable("vitest counts 4 tests but its report names 0")
  },
  {
    label: "vitest given a file its config doesn't include",
    runner: "vitest",
    output: VITEST_NONE_OUTPUT,
    files: ["tests/nothing.vitest.js"],
    expected: { known: true, tests: [] }
  },
  {
    label: "Playwright's list report of two files",
    runner: "playwright test",
    output: PW_LIST_OUTPUT,
    files: [E, F],
    expected: { known: true, tests: [passed(E, "e ok"), failed(E, "e bad"), skipped(E, "e skip"), passed(E, "eg › e inner"), passed(F, "f ok")] }
  },
  {
    label: "Playwright's dot report, which names no test that passed",
    runner: "playwright test",
    output: PW_DOT_OUTPUT,
    files: [E, F],
    expected: unreadable("Playwright counts 5 tests but its report names 0")
  }
].map((capture) => ({ cwd: CWD, ...capture }));
