// What a test runner prints for the named files a fake host's check runner "ran", in that runner's own per-test report
// (the reports Genesis's readTestResults reads, testFileResults.js): each file one test, passing or failing, and none
// for a run of no files. Fakes answer with it so a run's verdict comes from its tests, as a real runner's does, never
// from its exit alone (runVerdict.js).

const testName = (file) => `${file} refuses a blank name`;

/**
 * node's JUnit report (node --test and jskit test, `--test-reporter=junit` on stderr). A file in `unloaded` failed to
 * load (a vitest file under node, vitest 5's import throwing): node reports it as one failing test named by its path.
 */
function nodeReport(files, passed, unloaded = []) {
  const failedLoads = unloaded.map((file) => `\t<testcase name="${file}" time="0.001" classname="test" file="${file}">\n`
    + "\t\t<failure type=\"testCodeFailure\" message=\"Cannot read properties of undefined\">load failed</failure>\n\t</testcase>");
  const cases = [...failedLoads, ...files.map((file) => `\t<testcase name="${testName(file)}" time="0.001" classname="test" file="${file}">`
    + `${passed(file) ? "" : "\n\t\t<failure type=\"testCodeFailure\" message=\"blank name accepted\">blank name accepted</failure>\n\t"}</testcase>`)];
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${cases.map((line) => `${line}\n`).join("")}<!-- tests ${cases.length} -->\n</testsuites>\n`;
}

/** vitest's verbose report. */
function vitestReport(files, passed) {
  if (files.length === 0) return "No test files found, exiting with code 1\n";
  const failed = files.filter((file) => !passed(file)).length;
  const counts = [failed ? `${failed} failed` : "", files.length - failed ? `${files.length - failed} passed` : ""].filter(Boolean).join(" | ");
  return `${files.map((file) => ` ${passed(file) ? "✓" : "×"} ${file} > ${testName(file)} 1ms`).join("\n")}\n\n Test Files  ${counts} (${files.length})\n      Tests  ${counts} (${files.length})\n`;
}

/** Playwright's list report. */
function playwrightReport(files, passed) {
  if (files.length === 0) return "Error: No tests found\n";
  const failed = files.filter((file) => !passed(file)).length;
  const lines = files.map((file, index) => `  ${passed(file) ? "✓" : "✘"}  ${index + 1} [chromium] › ${file}:3:5 › ${testName(file)} (5ms)`);
  const counts = [failed ? `  ${failed} failed` : "", files.length - failed ? `  ${files.length - failed} passed (1.0s)` : ""].filter(Boolean);
  return `${lines.join("\n")}\n\n${counts.join("\n")}\n`;
}

const REPORTS = Object.freeze({ node: nodeReport, vitest: vitestReport, playwright: playwrightReport });

/**
 * @param {{ files: string[], passes: boolean | ((file: string) => boolean), runner?: "node" | "vitest" | "playwright",
 *   unloaded?: string[] }} run unloaded: node only, files that failed to load
 * @returns {string}
 */
function testRunOutput({ files, passes, runner = "node", unloaded = [] }) {
  const passed = (file) => (typeof passes === "function" ? passes(file) : passes);
  return REPORTS[runner](files, passed, unloaded);
}

/** The report a fake's run of `argv` prints: Playwright's for a browser suite's command, vitest's, else node's. */
const reportOf = (argv) => {
  const words = argv.join(" ");
  return /playwright|test:e2e/u.test(words) ? "playwright" : /vitest/u.test(words) ? "vitest" : "node";
};

export { reportOf, testRunOutput };
