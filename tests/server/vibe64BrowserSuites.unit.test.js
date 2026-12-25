import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  BROWSER_SUITES_ENTRY_FORMS,
  parseVibe64BrowserSuitesLines,
  vibe64BrowserSuitesInspection
} from "../../packages/vibe64-genesis/src/server/browserSuites.js";
import { inspectVibe64BrowserSuites, initializeGenesisProject } from "../../packages/vibe64-genesis/src/server/index.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

// The Outputs targets a suite may name: a web test-data target, the person's web target and a terminal test target.
const TARGETS = [
  { id: "test-app", mode: "interactive", dataMode: "test", presentation: { kind: "web" } },
  { id: "app", mode: "interactive", dataMode: "development", presentation: { kind: "web" } },
  { id: "console", mode: "interactive", dataMode: "test", presentation: { kind: "terminal" } }
];

const execFileAsync = promisify(execFile);
const parse = (lines) => parseVibe64BrowserSuitesLines(lines, { targets: TARGETS });
const refuses = (lines, pattern) => assert.throws(() => parse(lines), (error) => (
  error.code === "VIBE64_BROWSER_SUITES_INVALID" && pattern.test(error.message) &&
  error.message.endsWith(" Exact grammar: vibe64-helper spec browser-suites.")
), pattern.source);

test("a Browser suites section declares each suite's own command in any language, on a test target or serving itself", () => {
  assert.deepEqual(parse([
    "### Suite `e2e`: End-to-end tests",
    "- Runtimes: `python`",
    "- Run: `pytest` `tests/e2e`",
    "- Target: `test-app`",
    "",
    "### Suite `dusk`: Laravel Dusk",
    "- Runtimes: `php`",
    "- Workdir: `backend`",
    "- Run: `php` `artisan` `dusk`",
    "- Serves itself.",
    "- Driver: `chromedriver`"
  ]), [{
    id: "e2e", label: "End-to-end tests", workdir: ".", runtimeRequirements: ["python"],
    argv: ["pytest", "tests/e2e"], target: "test-app", servesItself: false, driver: ""
  }, {
    id: "dusk", label: "Laravel Dusk", workdir: "backend", runtimeRequirements: ["php"],
    argv: ["php", "artisan", "dusk"], target: "", servesItself: true, driver: "chromedriver"
  }]);
  assert.deepEqual(parse(["- Nothing."]), []);
});

test("a malformed Browser suites entry is refused with what is allowed there", () => {
  refuses(["- Run: `pytest`"], /must begin with a Suite heading/u);
  refuses(["### Suite `E2E`: x", "- Run: `pytest`", "- Target: `test-app`"], /lowercase letters, digits, and single hyphens/u);
  refuses(["### Suite `e2e`: x", "- Target: `test-app`"], /Browser suite e2e needs one Run entry/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`"], /needs exactly one of Target or `- Serves itself\.`/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `test-app`", "- Serves itself."],
    /needs exactly one of Target or `- Serves itself\.`/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Run: `pytest`", "- Target: `test-app`"], /Duplicate Run entry/u);
  refuses(["### Suite `e2e`: x", "- Run: `/usr/bin/pytest`", "- Target: `test-app`"], /must begin with a safe executable/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest` `--base-url` `{host}`", "- Target: `test-app`"],
    /takes no placeholders.*VIBE64_TEST_BASE_URL/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `test-app`", "- Driver: `geckodriver`"],
    /Driver must be `chromedriver`/u);
  const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `test-app`", "- Workers: `4`"],
    new RegExp(escaped(`Unknown Browser suite entry: - Workers: \`4\`. Use one of: ${BROWSER_SUITES_ENTRY_FORMS.join("; ")}.`), "u"));
  // A heading that is not the form is refused with the form, after the first suite as well as before it.
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `test-app`", "### Suite dusk: Laravel Dusk"],
    /Unknown Browser suite heading: ### Suite dusk: Laravel Dusk\. Use ### Suite `id`: Label\./u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `test-app`", "### Suite `dusk`: Laravel Dusk", "# Notes"],
    /Unknown Browser suite heading: # Notes\. Use ### Suite `id`: Label\./u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `test-app`", "### Suite `e2e`: y", "- Run: `pytest`",
    "- Serves itself."], /duplicate suite id/u);
  refuses([], /needs at least one Suite or exactly `- Nothing\.`/u);
});

test("a suite's Target must be a declared web test target with its own data, never the person's development target", () => {
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `app`"],
    /Target app is not a declared web output target with `- Data: test`/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `console`"],
    /Target console is not a declared web output target with `- Data: test`/u);
  refuses(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `missing`"],
    /Target missing is not a declared web output target with `- Data: test`/u);
  // Without the Outputs targets (a grammar-only read), only the grammar is checked.
  assert.equal(parseVibe64BrowserSuitesLines(["### Suite `e2e`: x", "- Run: `pytest`", "- Target: `app`"])[0].target, "app");
});

test("the inspection reads the suites against the Stack's Outputs, and an absent section declares none", async () => {
  const outputsSection = {
    status: "ready",
    lines: [
      "### Target `test-app`: Test", "- Mode: `interactive`", "- Data: `test`",
      "- Run `Serve`: `node` `server.mjs` `{host}` `{port}`", "#### Presentation", "- Kind: `web`",
      "- Ready when: `GET` `/health` returns `200`"
    ]
  };
  const ready = vibe64BrowserSuitesInspection({
    section: { status: "ready", lines: ["### Suite `e2e`: E2E", "- Run: `pytest`", "- Target: `test-app`"] },
    outputsSection
  });
  assert.equal(ready.contract, "vibe64.browser-suites.v1");
  assert.equal(ready.status, "ready");
  assert.equal(ready.suites[0].target, "test-app");
  assert.equal(vibe64BrowserSuitesInspection({ section: { status: "unconfigured", lines: [] }, outputsSection }).status,
    "unconfigured");
  assert.throws(() => vibe64BrowserSuitesInspection({
    section: { status: "ready", lines: ["### Suite `e2e`: E2E", "- Run: `pytest`", "- Target: `app`"] },
    outputsSection
  }), /Target app is not a declared web output target/u);

  // An Outputs section Genesis could not read (blocked, here ambiguous) is its own problem: the suites are read for
  // their grammar alone, never refused for a Target the unread section may well declare. Only a Stack with no Outputs
  // at all declares no target.
  const suite = { status: "ready", lines: ["### Suite `e2e`: E2E", "- Run: `pytest`", "- Target: `test-app`"] };
  const blockedOutputs = { status: "blocked", lines: [],
    diagnostics: [{ code: "STACK_SECTION_AMBIGUOUS", message: "Stack section Outputs has unresolved proposals." }] };
  const blocked = vibe64BrowserSuitesInspection({ section: suite, outputsSection: blockedOutputs });
  assert.equal(blocked.status, "ready");
  assert.equal(blocked.suites[0].target, "test-app");
  assert.throws(() => vibe64BrowserSuitesInspection({ section: suite, outputsSection: { status: "unconfigured", lines: [] } }),
    /Target test-app is not a declared web output target/u);

  await withTemporaryRoot(async (projectRoot) => {
    await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: projectRoot });
    await initializeGenesisProject({ projectRoot });
    const stackPath = path.join(projectRoot, "genesis", "stack.md");
    await writeFile(stackPath, ["# Stack", "", "## Components", "", "## Outputs", "", ...outputsSection.lines, "",
      "## Browser suites", "", "### Suite `e2e`: E2E", "", "- Runtimes: `python`", "- Run: `pytest` `tests/e2e`",
      "- Target: `test-app`", ""].join("\n"), "utf8");
    const inspection = await inspectVibe64BrowserSuites({ projectRoot });
    assert.equal(inspection.status, "ready", JSON.stringify(inspection));
    assert.deepEqual(inspection.suites.map(({ id, argv }) => [id, argv]), [["e2e", ["pytest", "tests/e2e"]]]);
  });
});
