import assert from "node:assert/strict";
import test from "node:test";

import * as testFiles from "../../packages/vibe64-genesis/src/server/testFiles.js";
import * as testFileRunners from "../../packages/vibe64-genesis/src/server/testFileRunners.js";

const { parseVibe64TestFilesLines, vibe64TestFilesInspection } = testFiles;
const { runnerOf, runsWholeSuite, testFileRuns } = testFileRunners;

// 28 Dec 2026, the owner: "The Stack's `## Test files` maps each file pattern to its runner. Nothing guesses."
test("Files of maps a Verification part's file patterns to the runner that takes such files", () => {
  assert.deepEqual(parseVibe64TestFilesLines([
    "- Files of `browser` matching `tests/e2e/**/*.spec.ts`: `npx` `playwright` `test`",
    "",
    "- Files of `unit` matching `tests/**/*.test.js` `lib/**/*.test.js`: `node` `--test` `--test-concurrency=2`"
  ]), [
    { label: "browser", patterns: ["tests/e2e/**/*.spec.ts"], argv: ["npx", "playwright", "test"] },
    { label: "unit", patterns: ["tests/**/*.test.js", "lib/**/*.test.js"], argv: ["node", "--test", "--test-concurrency=2"] }
  ]);
  assert.deepEqual(parseVibe64TestFilesLines(["- Nothing."]), []);
  for (const [lines, message] of [
    [["- Files of `unit` matching `*.js`: node --test"], /separate non-empty backticked value|backticked/u],
    [["- Files of `unit` matching: `node` `--test`"], /Use: - Files of `verification-label` matching `glob`\.\.\.: `command` `argument`\.\.\./u],
    [["- Files of `unit`: `node` `--test`"], /^`Files of` now names its files: replace `, listed with …` with ` matching `<glob>``/u],
    [["- Files of `unit`, listed with `--list`: `node` `run.mjs`"], /^`Files of` now names its files: /u],
    [["- Files of `unit` matching `/abs/*.js`: `node`"], /glob from the project's root/u],
    [["- Files of `unit` matching `../x/*.js`: `node`"], /glob from the project's root/u],
    [["- Files of `unit` matching `*.js`: `../bin/run`"], /safe executable/u]
  ]) {
    assert.throws(() => parseVibe64TestFilesLines(lines), (error) => message.test(error.message)
      && error.message.endsWith(" Exact grammar: vibe64-helper spec test-files."), lines.join(" | "));
  }
  assert.deepEqual(vibe64TestFilesInspection({ status: "missing" }).entries, []);
  assert.equal(vibe64TestFilesInspection({ status: "ready", lines: ["- Files of `unit` matching `*.py`: `pytest`"] }).status, "ready");
});

// Tickets #183, #148 and #103: lint, or another part's runner, ran instead of the given test file. Each file now goes to
// the first entry whose pattern matches it, and nowhere else.
test("testFileRuns gives each file to the first entry whose pattern matches it, the files apart from the command", () => {
  const entries = parseVibe64TestFilesLines([
    "- Files of `browser` matching `tests/e2e/**/*.spec.ts`: `npx` `playwright` `test`",
    "- Files of `unit` matching `tests/**/*.test.js`: `node` `--test`",
    "- Files of `client` matching `tests/client/*.vitest.js`: `npm` `run` `test:client` `--`"
  ]);
  assert.deepEqual(testFileRuns(entries, ["tests/e2e/nested/a.spec.ts", "./tests/server/b.test.js", "tests/client/c.vitest.js",
    "tests/e2e/z.spec.ts"]), { runs: [
    { label: "browser", argv: ["npx", "playwright", "test"], runner: "playwright test", files: ["tests/e2e/nested/a.spec.ts", "tests/e2e/z.spec.ts"],
      args: ["(?:^|/)tests/e2e/nested/a\\.spec\\.ts$", "(?:^|/)tests/e2e/z\\.spec\\.ts$"] },
    { label: "unit", argv: ["node", "--test"], runner: "node --test", files: ["./tests/server/b.test.js"], args: ["./tests/server/b.test.js"] },
    { label: "client", argv: ["npm", "run", "test:client", "--"], runner: "", files: ["tests/client/c.vitest.js"], args: ["tests/client/c.vitest.js"] }
  ] });
  // The first entry in the section's order owns a file two patterns match.
  const both = parseVibe64TestFilesLines([
    "- Files of `slow` matching `tests/slow/*.test.js`: `node` `--test` `--test-concurrency=1`",
    "- Files of `unit` matching `tests/**/*.test.js`: `node` `--test`"
  ]);
  assert.deepEqual(testFileRuns(both, ["tests/slow/a.test.js"]).runs.map(({ label }) => label), ["slow"]);
  // Names with brackets or spaces are plain arguments.
  assert.deepEqual(testFileRuns(entries, ["tests/[id] page.test.js"]).runs[0].files, ["tests/[id] page.test.js"]);
});

// 28 Dec 2026: a check names its Verification part by its command, yet its files went to the first entry of any part
// whose pattern matched them, so where two parts' globs overlapped (daniela's `node tests` and `lint`; mobilynet's
// server-1, server-2 and server-3) the check ran another part's runner. Given the part's label, only its entries take
// the files; with none (a plan item's files, routed by the files alone), the first entry in the section's order does.
test("testFileRuns given a part's label routes its files only among that part's entries, naming its patterns when none matches", () => {
  const entries = parseVibe64TestFilesLines([
    "- Files of `server-1` matching `tests/**/*.test.js`: `node` `--test` `--test-shard=1/2`",
    "- Files of `server-2` matching `tests/server/*.test.js` `lib/*.test.js`: `node` `--test` `--test-shard=2/2`"
  ]);
  // Both parts' patterns match it: the part the check names runs it, whichever is first.
  assert.deepEqual(testFileRuns(entries, ["tests/server/a.test.js"], { label: "server-2" }).runs.map(({ label, argv, files }) => [label, argv, files]),
    [["server-2", ["node", "--test", "--test-shard=2/2"], ["tests/server/a.test.js"]]]);
  assert.deepEqual(testFileRuns(entries, ["tests/server/a.test.js"], { label: "server-1" }).runs.map(({ label }) => label), ["server-1"]);
  // With no part named, the first entry in the section's order owns it, as a plan item's files are routed.
  assert.deepEqual(testFileRuns(entries, ["tests/server/a.test.js"]).runs.map(({ label }) => label), ["server-1"]);
  // A file only another part's pattern matches is refused, naming the checked part's patterns, and nothing runs.
  const { refusal, runs } = testFileRuns(entries, ["tests/server/a.test.js", "tests/client/b.test.js"], { label: "server-2" });
  assert.equal(runs, undefined);
  assert.deepEqual(refusal, {
    reason: "tests/client/b.test.js matches no file pattern of `server-2`: the Stack's ## Test files patterns of `server-2` are "
      + "`tests/server/*.test.js` (server-2), `lib/*.test.js` (server-2)",
    fix: "name server-2's test files, check another part's files with that part's Verification command, or declare their runner "
      + "under the Stack's ## Test files (- Files of `server-2` matching `<glob>`: `<command>`; vibe64-helper spec test-files)"
  });
  // A part that declares no Files of entry takes no files.
  assert.equal(testFileRuns(entries, ["tests/server/a.test.js"], { label: "browser" }).refusal.reason,
    "tests/server/a.test.js matches no file pattern of `browser`: the Stack's ## Test files declares no Files of `browser`");
});

// Ticket PR-JVV45EG5 (json-rest-api): four Verification parts run the same test files on four backends, so their four
// Files of lines declare identical globs. The Stack reads them (only a label twice is refused); a check of each part's
// command runs that part's runner, and an item's files, naming no part, go to the first.
test("four parts with identical globs: each part's check runs its own runner, an item's files the first entry's", () => {
  const backends = [["node tests", "tooling/run-node.mjs"], ["AnyAPI", "tooling/run-anyapi.mjs"], ["Express 4", "tooling/run-express4.mjs"],
    ["native databases", "tooling/run-native.mjs"]];
  const { entries, diagnostics } = vibe64TestFilesInspection({ status: "ready", lines: backends.map(([label, runner]) =>
    `- Files of \`${label}\` matching \`tests/**/*.test.js\`: \`node\` \`${runner}\``) });
  assert.deepEqual([entries.length, diagnostics], [4, []], "identical globs across parts are no refusal");
  for (const [label, runner] of backends) {
    assert.deepEqual(testFileRuns(entries, ["tests/rest/get.test.js"], { label }).runs.map((run) => [run.label, [...run.argv, ...run.args]]),
      [[label, ["node", runner, "tests/rest/get.test.js"]]], label);
  }
  assert.deepEqual(testFileRuns(entries, ["tests/rest/get.test.js"]).runs.map(({ label }) => label), ["node tests"]);
});

test("testFileRuns refuses a file no pattern matches, naming the patterns, and runs nothing", () => {
  const entries = parseVibe64TestFilesLines(["- Files of `unit` matching `tests/**/*.test.js` `lib/*.test.js`: `node` `--test`"]);
  const { refusal, runs } = testFileRuns(entries, ["tests/a.test.js", "src/app.js", "README.md"]);
  assert.equal(runs, undefined);
  assert.equal(refusal.reason, "src/app.js, README.md match no file pattern: the Stack's ## Test files patterns are "
    + "`tests/**/*.test.js` (unit), `lib/*.test.js` (unit)");
  assert.match(refusal.fix, /declare their runner under the Stack's ## Test files \(- Files of `<label>` matching `<glob>`/u);
  assert.equal(testFileRuns([], ["tests/a.test.js"]).refusal.reason,
    "tests/a.test.js matches no file pattern: the Stack's ## Test files declares no file patterns");
});

test("Shards of splits a Verification part into shards, its option and most shards declared by its label", () => {
  const inspection = vibe64TestFilesInspection({ status: "ready", lines: [
    "- Files of `server` matching `tests/**/*.test.js`: `node` `--test`",
    "- Shards of `browser`: sharded `--shard={k}/{n}` up to 12"
  ] });
  assert.deepEqual(inspection.entries, [{ label: "server", patterns: ["tests/**/*.test.js"], argv: ["node", "--test"] }]);
  assert.deepEqual(inspection.shards, [{ label: "browser", shard: { argument: "--shard={k}/{n}", max: 12 }, line: 2 }]);
  assert.equal(vibe64TestFilesInspection({ status: "ready", lines: ["- Shards of `e2e`: sharded `--shard={k}/{n}` up to 4"] })
    .status, "ready", "a section of Shards of entries alone is declared");

  const verification = [{ label: "lint", argv: ["npm", "run", "lint"] }, { label: "browser", argv: ["npm", "run", "test:e2e"] }];
  assert.deepEqual(testFiles.shardedVerification(verification, inspection.shards), [
    { label: "lint", argv: ["npm", "run", "lint"] },
    { label: "browser", argv: ["npm", "run", "test:e2e"], shard: { argument: "--shard={k}/{n}", max: 12 } }
  ]);
  assert.throws(() => testFiles.shardedVerification(verification.slice(0, 1), inspection.shards),
    (error) => /Shards of `browser` names no Verification entry \(line 2\)/u.test(error.message) && error.details.line === 2);

  for (const [lines, message, line] of [
    [["- Shards of `browser`: `--shard={k}/{n}` up to 12"], /Use: - Shards of `verification-label`: sharded/u, 1],
    [["- Files of `unit` matching `*.py`: `pytest`", "- Shards of `browser`: sharded `--shard={k}/{n}` up to"], /Use: - Shards of/u, 2],
    [["- Shards of `browser`: sharded `--shard={k}` up to 12"], /holding \{k\} and \{n\} once each/u, 1],
    [["- Shards of `browser`: sharded `--shard={k}/{k}` up to 12"], /holding \{k\} and \{n\} once each/u, 1],
    [["- Shards of `browser`: sharded `shard={k}/{n}` up to 12"], /holding \{k\} and \{n\} once each/u, 1],
    [["- Shards of `browser`: sharded `--shard={k}/{n}` up to 1"], /up to 2 or more shards/u, 1],
    [["- Shards of `b`: sharded `--shard={k}/{n}` up to 3", "- Shards of `b`: sharded `--shard={k}/{n}` up to 4"],
      /Duplicate sharded Verification label/u, 2]
  ]) {
    assert.throws(() => vibe64TestFilesInspection({ status: "ready", lines }), (error) => message.test(error.message)
      && error.details.line === line && error.message.endsWith(" Exact grammar: vibe64-helper spec test-files."), lines.join(" | "));
  }
});

test("expandShards makes a sharded part n checks, labelled and given its shard, n held to 1..max", () => {
  const browser = { label: "browser", argv: ["npm", "run", "test:e2e"], shard: { argument: "--shard={k}/{n}", max: 12 } };
  assert.deepEqual(testFileRunners.expandShards(browser, 3), [1, 2, 3].map((k) => ({
    label: `browser (shard ${k} of 3)`,
    argv: ["npm", "run", "test:e2e", "--", `--shard=${k}/3`],
    part: "browser",
    shard: { argument: "--shard={k}/{n}", max: 12, k, n: 3 }
  })));
  assert.deepEqual(testFileRunners.expandShards(browser, 40).map(({ label }) => label).at(-1), "browser (shard 12 of 12)");
  assert.deepEqual(testFileRunners.expandShards(browser, 0).map(({ argv }) => argv),
    [["npm", "run", "test:e2e", "--", "--shard=1/1"]]);
  // A command that already hands its script arguments after -- gets the shard after them; a runner's own takes it as is.
  assert.deepEqual(testFileRunners.expandShards({ ...browser, argv: ["npm", "run", "test:e2e", "--", "--x"] }, 2)[1].argv,
    ["npm", "run", "test:e2e", "--", "--x", "--shard=2/2"]);
  assert.deepEqual(testFileRunners.expandShards({ ...browser, argv: ["npx", "playwright", "test"] }, 2)[0].argv,
    ["npx", "playwright", "test", "--shard=1/2"]);
  // npm takes every option before a `--` as its own, whatever stands before `run`: `npm --prefix app run e2e
  // --shard=1/2` would run the script unsharded.
  assert.deepEqual(testFileRunners.expandShards({ ...browser, argv: ["npm", "--prefix", "app", "run", "test:e2e"] }, 2)[0].argv,
    ["npm", "--prefix", "app", "run", "test:e2e", "--", "--shard=1/2"]);
});

// 23 Dec 2026, the operator's choice for the owner: a Stack whose lint runs inside a combined Verification part (JSKIT's
// one `application` part, `jskit verify`, whose parts are lint, Genesis's check and the suites) had no lint part to give
// files to, so item 16's lint of named files never reached it; `Lint of` names the linter command such a part runs.
test("Lint of declares the linter a combined Verification part runs, which lints named files", () => {
  const LINT = ["npm", "--prefix=app", "exec", "--no", "--", "eslint"];
  const inspection = vibe64TestFilesInspection({ status: "ready", lines: [
    "- Files of `application` matching `app/tests/**/*.test.js`: `node` `app/tooling/run-tests.mjs`",
    "- Lint of `application`: `npm` `--prefix=app` `exec` `--no` `--` `eslint`",
    "- Shards of `browser`: sharded `--shard={k}/{n}` up to 4"
  ] });
  assert.deepEqual(inspection.lints, [{ label: "application", argv: LINT, line: 2 }]);
  // A lint is neither a Files of nor a Shards of entry.
  assert.deepEqual(inspection.entries,
    [{ label: "application", patterns: ["app/tests/**/*.test.js"], argv: ["node", "app/tooling/run-tests.mjs"] }]);
  assert.deepEqual(inspection.shards.map(({ label }) => label), ["browser"]);
  assert.deepEqual(parseVibe64TestFilesLines(["- Lint of `application`: `npx` `eslint`", "- Files of `unit` matching `*.py`: `pytest`"]),
    [{ label: "unit", patterns: ["*.py"], argv: ["pytest"] }]);
  assert.deepEqual(vibe64TestFilesInspection({ status: "ready", lines: ["- Files of `unit` matching `*.py`: `pytest`"] }).lints, [], "a Stack may declare no lint");
  assert.equal(vibe64TestFilesInspection({ status: "ready", lines: ["- Lint of `app`: `npx` `eslint`"] }).status, "ready",
    "a section of Lint of entries alone is declared");

  for (const [lines, message, line] of [
    [["- Lint of `app`: npx eslint"], /backticked/u, 1],
    [["- Files of `unit` matching `*.py`: `pytest`", "- Lint of `app` `npx` `eslint`"], /Use: - Lint of `verification-label`: `command` `argument`\.\.\./u, 2],
    [["- Lint of `app`: `npx` `eslint`", "- Lint of `app`: `npm` `exec` `--no` `--` `eslint`"], /Duplicate lint Verification label/u, 2],
    [["- Lint of `app`: `../bin/eslint`"], /safe executable/u, 1]
  ]) {
    assert.throws(() => vibe64TestFilesInspection({ status: "ready", lines }), (error) => message.test(error.message)
      && error.details.line === line && error.message.endsWith(" Exact grammar: vibe64-helper spec test-files."), lines.join(" | "));
  }

  // Its label must be a Verification entry's, as a Shards of entry's.
  const verification = [{ label: "application", argv: ["npm", "--prefix", "app", "run", "verify"] }];
  assert.deepEqual(testFiles.verificationLints(verification, inspection.lints), inspection.lints);
  assert.throws(() => testFiles.verificationLints([{ label: "unit", argv: ["npm", "test"] }], inspection.lints),
    (error) => /Lint of `application` names no Verification entry \(line 2\)/u.test(error.message) && error.details.line === 2);
});

// Nowhere is a lint a test runner: no whole-suite run in a turn's shell, no runner whose pass carries over.
test("a lint is no test runner: no whole-suite run, no runner of a check's records", () => {
  const scripts = { lint: "eslint --max-warnings=0" };
  for (const argv of [["npx", "eslint"], ["npm", "run", "lint"]]) {
    assert.equal(runnerOf({ argv, scripts }), null, argv.join(" "));
    assert.equal(runsWholeSuite(argv, { scripts }), false, argv.join(" "));
  }
});
