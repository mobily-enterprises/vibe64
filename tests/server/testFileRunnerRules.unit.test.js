// A `Files of` entry's runner must run exactly the files given after it (28 Dec 2026, the review: with the runners'
// listings gone, these rules keep that guarantee): each rule is refused where it can be seen, the Stack's line at parse
// time, an npm script's own words where package.json is read.
import assert from "node:assert/strict";
import test from "node:test";

import { parseVibe64TestFilesLines, vibe64TestFilesInspection } from "../../packages/vibe64-genesis/src/server/testFiles.js";
import { testFileRuns } from "../../packages/vibe64-genesis/src/server/testFileRunners.js";

const refusedLine = (line, message) => assert.throws(() => parseVibe64TestFilesLines([line]),
  (error) => message.test(error.message) && error.details.line === 1, line);

test("a runner that reads names as filters, never file paths, is refused at parse time", () => {
  for (const command of ["`go` `test`", "`cargo` `test` `--release`"]) {
    refusedLine(`- Files of \`unit\` matching \`**/*_test.*\`: ${command}`,
      /reads names as filters, never file paths: declare a runner script that takes file paths/u);
  }
});

test("a command that names files of its own is refused, its npm script's words where they are read", () => {
  refusedLine("- Files of `unit` matching `tests/**/*.test.js`: `node` `--test` `tests/*.test.js`",
    /command names files of its own \(`tests\/\*\.test\.js`\), so it would run more than the files given/u);
  refusedLine("- Files of `unit` matching `tests/**/*.test.js`: `node` `--test` `tests`", /names files of its own \(`tests`\)/u);
  refusedLine("- Files of `unit` matching `tests/**/*.test.js`: `node` `--test` `.`", /names files of its own \(`\.`\)/u);
  refusedLine("- Files of `unit` matching `tests/**/*.test.js`: `node` `--test` `tests/a.test.js`", /names files of its own/u);
  assert.equal(parseVibe64TestFilesLines(["- Files of `unit` matching `tests/**/*.test.js`: `node` `tooling/tests.mjs`"]).length, 1,
    "a runner script of the project's own names no file its patterns hold");
  const [entry] = parseVibe64TestFilesLines(["- Files of `unit` matching `tests/**/*.test.js`: `npm` `run` `test:unit` `--`"]);
  const { refusal } = testFileRuns([entry], ["tests/a.test.js"], { scripts: { "test:unit": "node --test tests/" } });
  assert.match(refusal.reason, /^Files of `unit`'s command names files of its own \(`tests\/`\)/u);
  assert.deepEqual(testFileRuns([entry], ["tests/a.test.js"], { scripts: { "test:unit": "node --test" } }).runs[0].files, ["tests/a.test.js"]);
});

test("an npm command without its own -- is refused, saying to end it with --", () => {
  refusedLine("- Files of `unit` matching `tests/**/*.test.js`: `npm` `run` `test:unit`", /hands its files to npm.*end the command with `--`/u);
  refusedLine("- Files of `unit` matching `tests/**/*.test.js`: `npm` `test`", /end the command with `--`/u);
});

test("Playwright and Jest get each file as its exact path, escaped, so a bracketed spec runs only itself", () => {
  const entries = parseVibe64TestFilesLines([
    "- Files of `browser` matching `tests/e2e/**/*.spec.ts`: `npx` `playwright` `test`",
    "- Files of `jest` matching `tests/**/*.test.js`: `npx` `jest`"
  ]);
  const { runs } = testFileRuns(entries, ["tests/e2e/[id].spec.ts", "./tests/a.test.js"]);
  assert.deepEqual(runs.map(({ label, runner, files, args }) => [label, runner, files, args]), [
    ["browser", "playwright test", ["tests/e2e/[id].spec.ts"], ["(?:^|/)tests/e2e/\\[id\\]\\.spec\\.ts$"]],
    ["jest", "jest", ["./tests/a.test.js"], ["(?:^|/)tests/a\\.test\\.js$"]]
  ]);
  const only = new RegExp(runs[0].args[0], "u");
  assert.equal(only.test("/work/app/tests/e2e/[id].spec.ts"), true);
  for (const other of ["/work/app/tests/e2e/i.spec.ts", "/work/app/tests/e2e/x[id].spec.ts", "/work/app/tests/e2e/[id].spec.tsx"]) {
    assert.equal(only.test(other), false, other);
  }
});

test("a name that starts with - is no file, and is refused before any routing", () => {
  const entries = parseVibe64TestFilesLines(["- Files of `unit` matching `**/*.test.js`: `node` `--test`"]);
  assert.match(testFileRuns(entries, ["tests/a.test.js", "--watch"]).refusal.reason, /^--watch starts with -, which no test file's name does$/u);
});

// 28 Dec 2026: a project's `Files of` entry of its `lint` part ran eslint, a linter as a test runner, whose pattern (`**/*.js`) took
// test files too. A linter is never a test runner: `Lint of` is how a lint is checked with files.
test("a Files of entry that runs a linter is refused, at parse time and where its npm script is read, with the Lint of fix", () => {
  refusedLine("- Files of `lint` matching `**/*.js`: `npm` `exec` `--no` `--` `eslint`",
    /^Files of `lint` runs eslint, a linter, which is never a test runner: declare it as - Lint of `lint`: `npm` `exec` `--no` `--` `eslint` \(line 1: /u);
  refusedLine("- Files of `style` matching `src/**/*.css`: `npx` `stylelint`", /runs stylelint, a linter.*- Lint of `style`: `npx` `stylelint`/u);
  // Routed to directly (the entries as a host holds them), it is refused with its fix, and nothing runs.
  assert.deepEqual(testFileRuns([{ label: "lint", patterns: ["src/**/*.js"], argv: ["node_modules/.bin/eslint.js"] }], ["src/a.js"]), {
    refusal: { reason: "Files of `lint` runs eslint, a linter, which is never a test runner", fix: "declare it as - Lint of `lint`: `node_modules/.bin/eslint.js`" }
  });
  // An npm script that runs one is the same lint, read where package.json is.
  const [entry] = parseVibe64TestFilesLines(["- Files of `lint` matching `src/**/*.js`: `npm` `run` `lint` `--`"]);
  assert.deepEqual(testFileRuns([entry], ["src/a.js"], { scripts: { lint: "eslint --max-warnings=0" } }).refusal, {
    reason: "Files of `lint` runs eslint, a linter, which is never a test runner",
    fix: "declare it as - Lint of `lint`: `<command>` `<argument>`..., a command that runs eslint"
  });
});

test("a Files of label at most once, and a Lint of command runs a linter", () => {
  assert.throws(() => parseVibe64TestFilesLines(["- Files of `unit` matching `a/*.test.js`: `node` `--test`",
    "- Files of `unit` matching `b/*.test.js`: `node` `--test`"]), (error) => /Duplicate Verification label/u.test(error.message) && error.details.line === 2);
  assert.throws(() => vibe64TestFilesInspection({ status: "ready", lines: ["- Lint of `app`: `node` `--test`"] }),
    /A Lint of command runs a linter \(eslint, /u);
  assert.equal(vibe64TestFilesInspection({ status: "ready", lines: ["- Lint of `app`: `npx` `biome` `lint`"] }).lints.length, 1);
});

// 28 Dec 2026, the owner: the switch is at once, with no old form read. A line of the form before patterns is refused
// with its exact fix, naming its line.
test("a Files of line of the form before patterns is refused with its exact fix and its line", () => {
  const fix = "`Files of` now names its files: replace `, listed with …` with ` matching `<glob>`` (one or more globs, e.g. "
    + "`tests/**/*.test.js`) before the colon";
  for (const old of ["- Files of `application`, listed with `--list`: `node` `tooling/tests.mjs`", "- Files of `unit`: `node` `--test`"]) {
    assert.throws(() => vibe64TestFilesInspection({ status: "ready", lines: ["- Shards of `browser`: sharded `--shard={k}/{n}` up to 4", old] }),
      (error) => error.message.startsWith(`${fix} (line 2: ${old})`) && error.details.line === 2, old);
  }
});
