import assert from "node:assert/strict";
import test from "node:test";

import * as testFiles from "../../packages/vibe64-genesis/src/server/testFiles.js";
import * as testFileRunners from "../../packages/vibe64-genesis/src/server/testFileRunners.js";

const { parseVibe64TestFilesLines, vibe64TestFilesInspection } = testFiles;
const { namedFilesPlan, runnerOf, runsWholeSuite } = testFileRunners;

const CWD = "/work/app";
const plan = (argv, files, scripts) => namedFilesPlan({ argv, files, scripts });
const read = (planned, output, files) => planned.read(output, { cwd: CWD, files });

test("Test files declares, per Verification label, the runner's own command that takes named files", () => {
  assert.deepEqual(parseVibe64TestFilesLines([
    "- Files of `unit`: `node` `--test` `--test-concurrency=2`",
    "",
    "- Files of `python tests`: `python3` `-m` `pytest`"
  ]), [
    { label: "unit", argv: ["node", "--test", "--test-concurrency=2"] },
    { label: "python tests", argv: ["python3", "-m", "pytest"] }
  ]);
  assert.deepEqual(parseVibe64TestFilesLines(["- Files of `application`, listed with `--list`: `npm` `run` `test:full`"]),
    [{ label: "application", argv: ["npm", "run", "test:full"], listWith: ["--list"] }]);
  assert.throws(() => parseVibe64TestFilesLines(["- Files of `unit`, listed with `list`: `node` `run.mjs`"]), /each starting with -/u);
  assert.deepEqual(parseVibe64TestFilesLines(["- Nothing."]), []);
  for (const [lines, message] of [
    [["- Files of `unit`: node --test"], /separate non-empty backticked value|backticked/u],
    [["- Run `unit`: `node` `--test`"], /Use: - Files of `verification-label`: `command` `argument`\.\.\./u],
    [["- Files of `unit`: `node`", "- Files of `unit`: `pytest`"], /Duplicate Verification label/u],
    [["- Files of `unit`: `../bin/run`"], /safe executable/u]
  ]) {
    assert.throws(() => parseVibe64TestFilesLines(lines), (error) => message.test(error.message)
      && error.message.endsWith(" Exact grammar: vibe64-helper spec test-files."), lines.join(" | "));
  }
  assert.deepEqual(vibe64TestFilesInspection({ status: "missing" }).entries, []);
  assert.equal(vibe64TestFilesInspection({ status: "ready", lines: ["- Files of `unit`: `pytest`"] }).status, "ready");
});

test("Shards of splits a Verification part into shards, its option and most shards declared by its label", () => {
  const inspection = vibe64TestFilesInspection({ status: "ready", lines: [
    "- Files of `server`: `node` `--test`",
    "- Shards of `browser`: sharded `--shard={k}/{n}` up to 12"
  ] });
  assert.deepEqual(inspection.entries, [{ label: "server", argv: ["node", "--test"] }]);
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
    [["- Files of `unit`: `pytest`", "- Shards of `browser`: sharded `--shard={k}/{n}` up to"], /Use: - Shards of/u, 2],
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

test("a runner of the project's own behind npm's own options still gets its listing options after a --", () => {
  const own = namedFilesPlan({ argv: ["npm", "--prefix", "app", "run", "test:full"], files: ["tests/a.test.js"], listWith: ["--list"] });
  assert.deepEqual(own.listArgv, ["npm", "--prefix", "app", "run", "test:full", "--", "--list", "tests/a.test.js"]);
  assert.deepEqual(own.runArgv, ["npm", "--prefix", "app", "run", "test:full", "--", "tests/a.test.js"]);
});

test("pytest takes the files after its own options and lists them with --collect-only -q", () => {
  const planned = plan(["python3", "-m", "pytest", "-x"], ["tests/test_a.py", "tests/test_b.py"]);
  assert.deepEqual(planned.runArgv, ["python3", "-m", "pytest", "-x", "tests/test_a.py", "tests/test_b.py"]);
  assert.deepEqual(planned.listArgv, ["python3", "-m", "pytest", "-x", "--collect-only", "-q", "tests/test_a.py", "tests/test_b.py"]);
  // pytest 9's own listing (the test host's), and -qq's when the project's addopts already hold -q.
  assert.deepEqual(read(planned, "tests/test_a.py::test_one\ntests/test_a.py::test_two\ntests/test_b.py::test_b\n\n"
    + "3 tests collected in 0.00s\n"), { files: ["tests/test_a.py", "tests/test_b.py"] });
  assert.deepEqual(read(planned, "tests/test_a.py: 2\n\n"), { files: ["tests/test_a.py"] });
  assert.deepEqual(read(planned, "\nno tests collected in 0.00s\n"), { files: [] });
});

test("PHPUnit and Pest list with --list-test-files, absolute paths made the check's own", () => {
  const planned = plan(["php", "vendor/bin/phpunit"], ["tests/ATest.php"]);
  assert.deepEqual(planned.listArgv, ["php", "vendor/bin/phpunit", "--list-test-files", "tests/ATest.php"]);
  assert.deepEqual(read(planned, "PHPUnit 12.5.45 by Sebastian Bergmann and contributors.\n\nAvailable test files:\n"
    + ` - ${CWD}/tests/ATest.php\n - ${CWD}/tests/BTest.php\n`), { files: ["tests/ATest.php", "tests/BTest.php"] });
  assert.deepEqual(plan(["./vendor/bin/pest", "--parallel"], ["tests/A.php"]).listArgv,
    ["./vendor/bin/pest", "--parallel", "--list-test-files", "tests/A.php"]);
});

test("vitest lists with its list command, jest with --listTests, rspec with a JSON dry run", () => {
  const vitest = plan(["npx", "vitest", "run", "--coverage.enabled=false"], ["tests/a.test.js"]);
  assert.deepEqual(vitest.runArgv, ["npx", "vitest", "run", "--coverage.enabled=false", "tests/a.test.js"]);
  assert.deepEqual(vitest.listArgv, ["npx", "vitest", "list", "--coverage.enabled=false", "--filesOnly", "tests/a.test.js"]);
  // vitest 3's own: a name is a filter, so tests/a also lists tests/aa.test.js, which the host then refuses.
  assert.deepEqual(read(vitest, "tests/a.test.js\ntests/aa.test.js\n"), { files: ["tests/a.test.js", "tests/aa.test.js"] });
  const jest = plan(["jest", "--runTestsByPath"], ["src/a.test.js"]);
  assert.deepEqual(jest.listArgv, ["jest", "--runTestsByPath", "--listTests", "src/a.test.js"]);
  assert.deepEqual(read(jest, `${CWD}/src/a.test.js\n`), { files: ["src/a.test.js"] });
  const rspec = plan(["bundle", "exec", "rspec"], ["spec/a_spec.rb"]);
  assert.deepEqual(rspec.listArgv, ["bundle", "exec", "rspec", "--dry-run", "--format", "json", "spec/a_spec.rb"]);
  assert.deepEqual(read(rspec, 'warning: x\n{"version":"3.13.0","examples":[{"file_path":"./spec/a_spec.rb"},'
    + '{"file_path":"./spec/a_spec.rb"}],"summary":{}}\n'), { files: ["spec/a_spec.rb"] });
});

test("JSKIT and Playwright keep their --list and Total line", () => {
  const jskit = plan(["jskit", "test"], ["tests/a.test.js"]);
  assert.deepEqual(jskit.listArgv, ["jskit", "test", "--list", "tests/a.test.js"]);
  assert.deepEqual(read(jskit, "tests/a.test.js\nTotal: 1 file\n"), { total: 1 });
  assert.equal(read(jskit, "tests/a.test.js\n"), null, "no Total line: no listing");
});

test("node --test and go test run exactly the operands they are given; their options must say so", () => {
  const node = plan(["node", "--test", "--test-concurrency=2"], ["tests/a.test.js"]);
  assert.deepEqual(node.runArgv, ["node", "--test", "--test-concurrency=2", "tests/a.test.js"]);
  assert.equal(node.listArgv, null, "nothing to run: node takes exactly the files it is given");
  assert.deepEqual(read(node, "", ["tests/a.test.js"]), { files: ["tests/a.test.js"] });
  for (const argv of [["node", "--test", "tests/**/*.test.js"], ["node", "--test", "--test-reporter", "dot"]]) {
    assert.match(plan(argv, ["tests/a.test.js"]).refusal.reason, /node --test runs every path it is given/u, argv.join(" "));
  }

  const go = plan(["go", "test", "-race", "-tags=integration"], ["pkg/a/a_test.go", "pkg/a/b_test.go", "c_test.go"]);
  assert.deepEqual(go.runArgv, ["go", "test", "-race", "-tags=integration", "./pkg/a", "."]);
  assert.deepEqual(go.listArgv.slice(0, 3), ["go", "list", "-tags=integration"]);
  assert.deepEqual(go.listArgv.slice(-2), ["./pkg/a", "."]);
  assert.deepEqual(read(go, `${CWD}/pkg/a/a_test.go\n${CWD}/pkg/a/b_test.go\n${CWD}/pkg/a/x_test.go\n${CWD}/c_test.go\n`),
    { files: ["c_test.go", "pkg/a/a_test.go", "pkg/a/b_test.go", "pkg/a/x_test.go"] }, "a package's every test file runs");
  assert.match(plan(["go", "test", "./..."], ["a_test.go"]).refusal.reason, /go test runs every package it is given/u);
  assert.match(plan(["go", "test"], ["a.go"]).refusal.reason, /_test\.go/u);
});

// 23 Dec 2026, the operator: two projects' Security passes couldn't lint the files they changed through their Stack's
// lint part, as eslint was no runner Vibe64 knew ("npm run lint runs `eslint .`: no test runner Vibe64 can ask which
// files it would run without running them"), and the `## Test files` entry the refusal asked for was refused the same way.
test("a lint part lints exactly the named files with eslint, whose operands are its listing; a lint is no test runner elsewhere", () => {
  const scripts = { lint: "eslint --max-warnings=0", "lint:all": "eslint .", "lint:apart": "eslint --ext .js" };
  const script = plan(["npm", "run", "lint"], ["src/a.js", "src/b.js"], scripts);
  assert.deepEqual([script.runner, script.runArgv, script.listArgv], ["eslint", ["npm", "run", "lint", "--", "src/a.js", "src/b.js"], null]);
  assert.deepEqual(read(script, "", ["src/a.js", "src/b.js"]), { files: ["src/a.js", "src/b.js"] }, "the files it is given are its listing");
  // The Test files entry the refusal names: ESLint's own command, through npm.
  const declared = plan(["npm", "exec", "--no", "--", "eslint", "--max-warnings=0"], ["src/a.js"]);
  assert.deepEqual([declared.runArgv, declared.listArgv], [["npm", "exec", "--no", "--", "eslint", "--max-warnings=0", "src/a.js"], null]);
  assert.deepEqual(plan(["npx", "eslint"], ["src/a.js"]).runArgv, ["npx", "eslint", "src/a.js"]);
  // A path of the command's own would lint other files too: refused, saying how to leave the files to the check.
  for (const [name, operand] of [["lint:all", "."], ["lint:apart", ".js"]]) {
    const { refusal } = plan(["npm", "run", name], ["src/a.js"], scripts);
    assert.equal(refusal.reason, `npm run ${name} runs \`${scripts[name]}\`: eslint lints every path it is given, and \`${operand}\` would be `
      + "one (a path of the command's own, or an option's value written apart)");
    assert.match(refusal.fix, /write the script as `eslint` and its options alone .* `npm` `exec` `--no` `--` `eslint`/u);
  }
  assert.match(plan(["npm", "run", "missing"], ["src/a.js"], scripts).refusal.fix, /one of these runners: .*cargo test, or for a lint eslint$/u);
  // Nowhere else is a lint a test runner: no whole-suite run in a turn's shell, no runner whose pass carries over.
  for (const argv of [["npx", "eslint"], ["npm", "run", "lint"]]) {
    assert.equal(runnerOf({ argv, scripts }), null, argv.join(" "));
    assert.equal(runsWholeSuite(argv, { scripts }), false, argv.join(" "));
  }
});

// 23 Dec 2026, the operator's choice for the owner: a Stack whose lint runs inside a combined Verification part (JSKIT's
// one `application` part, `jskit verify`, whose parts are lint, Genesis's check and the suites) had no lint part to give
// files to, so item 16's lint of named files never reached it; `Lint of` names the linter command such a part runs.
test("Lint of declares the linter a combined Verification part runs, which lints named files; earlier forms read as before", () => {
  const LINT = ["npm", "--prefix=app", "exec", "--no", "--", "eslint"];
  const inspection = vibe64TestFilesInspection({ status: "ready", lines: [
    "- Files of `application`, listed with `--list`: `node` `app/tooling/run-tests.mjs`",
    "- Lint of `application`: `npm` `--prefix=app` `exec` `--no` `--` `eslint`",
    "- Shards of `browser`: sharded `--shard={k}/{n}` up to 4"
  ] });
  assert.deepEqual(inspection.lints, [{ label: "application", argv: LINT, line: 2 }]);
  // The Files of and Shards of entries are as an earlier Stack's: a lint is neither.
  assert.deepEqual(inspection.entries, [{ label: "application", argv: ["node", "app/tooling/run-tests.mjs"], listWith: ["--list"] }]);
  assert.deepEqual(inspection.shards.map(({ label }) => label), ["browser"]);
  assert.deepEqual(parseVibe64TestFilesLines(["- Lint of `application`: `npx` `eslint`", "- Files of `unit`: `pytest`"]),
    [{ label: "unit", argv: ["pytest"] }]);
  assert.deepEqual(vibe64TestFilesInspection({ status: "ready", lines: ["- Files of `unit`: `pytest`"] }).lints, [], "an earlier Stack declares no lint");
  assert.equal(vibe64TestFilesInspection({ status: "ready", lines: ["- Lint of `app`: `npx` `eslint`"] }).status, "ready",
    "a section of Lint of entries alone is declared");

  for (const [lines, message, line] of [
    [["- Lint of `app`: npx eslint"], /backticked/u, 1],
    [["- Files of `unit`: `pytest`", "- Lint of `app` `npx` `eslint`"], /Use: - Lint of `verification-label`: `command` `argument`\.\.\./u, 2],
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

  // Its plan lints exactly the files it is given with a linter Vibe64 knows, the files after it, which are its listing.
  const linted = namedFilesPlan({ argv: LINT, files: ["app/lib/a.js", "app/lib/b.js"], lint: true });
  assert.deepEqual([linted.runner, linted.runArgv, linted.listArgv], ["eslint", [...LINT, "app/lib/a.js", "app/lib/b.js"], null]);
  assert.deepEqual(read(linted, "", ["app/lib/a.js", "app/lib/b.js"]), { files: ["app/lib/a.js", "app/lib/b.js"] });
  const script = namedFilesPlan({ argv: ["npm", "run", "lint:files"], files: ["src/a.js"], scripts: { "lint:files": "eslint" }, lint: true });
  assert.deepEqual(script.runArgv, ["npm", "run", "lint:files", "--", "src/a.js"]);
  // A lint is a linter's: a test runner declared as one, or a script that lints paths of its own, is refused.
  assert.equal(namedFilesPlan({ argv: ["node", "--test"], files: ["src/a.js"], lint: true }).refusal.reason,
    "node --test: no linter Vibe64 knows (eslint), which lints exactly the files it is given");
  assert.match(namedFilesPlan({ argv: ["npm", "run", "lint"], files: ["src/a.js"], scripts: { lint: "eslint ." }, lint: true }).refusal.reason,
    /^npm run lint runs `eslint \.`: eslint lints every path it is given, and `\.` would be one/u);
});

test("cargo test runs the integration test targets the files are, listed by cargo metadata", () => {
  const cargo = plan(["cargo", "test", "--release"], ["tests/api.rs"]);
  assert.deepEqual(cargo.runArgv, ["cargo", "test", "--release", "--test", "api"]);
  assert.deepEqual(cargo.listArgv, ["cargo", "metadata", "--no-deps", "--format-version", "1"]);
  const metadata = (targets) => JSON.stringify({ packages: [{ targets }] });
  assert.deepEqual(read(cargo, metadata([
    { kind: ["lib"], name: "app", src_path: `${CWD}/src/lib.rs` },
    { kind: ["test"], name: "api", src_path: `${CWD}/tests/api.rs` },
    { kind: ["test"], name: "other", src_path: `${CWD}/tests/other.rs` }
  ]), ["tests/api.rs"]), { files: ["tests/api.rs"] });
  assert.match(plan(["cargo", "test", "--lib"], ["tests/api.rs"]).refusal.reason, /--lib/u);
  assert.equal(plan(["cargo", "test", "--lib"], ["tests/api.rs"]).refusal.fix, "remove --lib from the command, or run the part whole");
  assert.match(plan(["cargo", "test"], ["src/lib.rs"]).refusal.reason, /tests\/<name>\.rs/u);
});

test("an npm script's runner lists through the script, after its --, so npm never takes the listing's options", () => {
  const scripts = { verify: "jskit verify", "test:py": "pytest -q", glob: "node --test tests/*.test.js",
    custom: "node tooling/run-tests.mjs", chained: "npm run test:py", shell: "pytest && echo done",
    vt: "vitest run", "vt:glob": "vitest run tests/*.test.js" };
  const verify = plan(["npm", "run", "verify"], ["tests/a.test.js"], scripts);
  assert.deepEqual(verify.runArgv, ["npm", "run", "verify", "--", "tests/a.test.js"]);
  // Not `npm run verify --list`, whose --list npm keeps; nor the pre and post scripts around it.
  assert.deepEqual(verify.listArgv, ["npm", "run", "--silent", "--ignore-scripts", "verify", "--", "--list", "tests/a.test.js"]);
  // A command that already hands its script arguments after -- gets the files after them, not after a second --.
  const py = plan(["npm", "run", "test:py", "--", "-x"], ["t/test_a.py"], scripts);
  assert.deepEqual(py.runArgv, ["npm", "run", "test:py", "--", "-x", "t/test_a.py"]);
  assert.deepEqual(py.listArgv, ["npm", "run", "--silent", "--ignore-scripts", "test:py", "--", "-x", "--collect-only", "-q", "t/test_a.py"]);
  // A script that calls another lists through the last, which runs the runner, so no npm between takes the options.
  const chained = plan(["pnpm", "run", "chained"], ["t/test_a.py"], scripts);
  assert.deepEqual(chained.runArgv, ["pnpm", "run", "chained", "t/test_a.py"]);
  assert.deepEqual(chained.listArgv, ["npm", "run", "--silent", "--ignore-scripts", "test:py", "--", "--collect-only", "-q", "t/test_a.py"]);
  // vitest lists with a command of its own, run outside the script, which a glob in the script would make another.
  assert.deepEqual(plan(["npm", "run", "vt"], ["tests/a.test.js"], scripts).listArgv,
    ["npm", "exec", "--no", "--", "vitest", "list", "--filesOnly", "tests/a.test.js"]);
  assert.match(plan(["npm", "run", "vt:glob"], ["tests/a.test.js"], scripts).refusal.reason, /has a glob/u);
  assert.match(plan(["npm", "run", "glob"], ["tests/a.test.js"], scripts).refusal.reason, /tests\/\*\.test\.js/u);
  for (const name of ["custom", "shell", "missing"]) {
    const { refusal } = plan(["npm", "run", name], ["tests/a.test.js"], scripts);
    assert.match(refusal.reason, /npm run/u, name);
    assert.match(refusal.fix, /## Test files/u, name);
  }
});

test("a runner of the project's own lists as its entry says, through its script, with jskit test --list's Total line", () => {
  const own = namedFilesPlan({ argv: ["npm", "run", "test:full"], files: ["tests/server/a.test.js"], listWith: ["--list"],
    scripts: { "test:full": "node tooling/run-server-tests.mjs" } });
  assert.deepEqual(own.runArgv, ["npm", "run", "test:full", "--", "tests/server/a.test.js"]);
  assert.deepEqual(own.listArgv, ["npm", "run", "--silent", "--ignore-scripts", "test:full", "--", "--list", "tests/server/a.test.js"]);
  assert.deepEqual(read(own, "tests/server/a.test.js\nTotal: 1 file\n"), { total: 1 });
  assert.equal(read(own, "ran 1 test\n"), null);
  const direct = namedFilesPlan({ argv: ["node", "scripts/test-packages.mjs"], files: ["packages/a/test/x.test.js"], listWith: ["--list"] });
  assert.deepEqual(direct.listArgv, ["node", "scripts/test-packages.mjs", "--list", "packages/a/test/x.test.js"]);
});

// 26 Dec 2026, the operator: a proof's red and green (a fix check's, a plan item's) took a lint part's plan for its tests,
// so they linted the test files and ran none. A plan for tests refuses a linter, saying it lints; a check of named files
// with a lint part still lints them.
test("a plan for tests refuses a part that lints, naming its linter, while a lint part's check still lints the files", () => {
  const files = ["tests/a.test.js"];
  const linted = namedFilesPlan({ argv: ["eslint"], files });
  assert.deepEqual([linted.runner, linted.runArgv], ["eslint", ["eslint", "tests/a.test.js"]]);
  const scripted = namedFilesPlan({ argv: ["npm", "run", "lint"], files, scripts: { lint: "eslint" } });
  assert.deepEqual([scripted.runner, scripted.runArgv], ["eslint", ["npm", "run", "lint", "--", "tests/a.test.js"]]);

  const bare = namedFilesPlan({ argv: ["eslint"], files, tests: true });
  assert.equal(bare.lints, "eslint");
  assert.equal(bare.runArgv, undefined);
  assert.equal(bare.refusal.reason, "eslint: eslint lints the files and runs no test of them");
  const script = namedFilesPlan({ argv: ["npm", "run", "lint"], files, scripts: { lint: "eslint" }, tests: true });
  assert.equal(script.lints, "eslint");
  assert.equal(script.refusal.reason, "npm run lint runs `eslint`: eslint lints the files and runs no test of them");
  const tests = namedFilesPlan({ argv: ["node", "--test"], files, tests: true });
  assert.deepEqual([tests.runner, tests.runArgv, tests.lints], ["node --test", ["node", "--test", "tests/a.test.js"], undefined]);
});

// F44, 26 Dec 2026: a plan item's or a fix's run reads which tests ran from its runner's per-test report, so a runner of
// the project's own (listed with its options) declares whose report it prints and whose report options it hands on;
// without it, no report is read and those runs refuse its files, never a silent pass.
test("a runner of the project's own declares results like a table runner, whose report options its plan's resultsArgv carries", () => {
  assert.deepEqual(parseVibe64TestFilesLines(["- Files of `application`, listed with `--list`, results like `jskit test`: `node` `tooling/run-tests.mjs`"]),
    [{ label: "application", argv: ["node", "tooling/run-tests.mjs"], listWith: ["--list"], resultsLike: "jskit test" }]);
  assert.throws(() => parseVibe64TestFilesLines(["- Files of `application`, listed with `--list`, results like `pytest`: `node` `run.mjs`"]),
    /Results like names a test runner whose report Vibe64 reads: node --test, jskit test, vitest, playwright test/u);
  assert.throws(() => parseVibe64TestFilesLines(["- Files of `lint`, listed with `--list`, results like `eslint`: `node` `run.mjs`"]),
    /Results like names a test runner whose report Vibe64 reads/u);
  assert.throws(() => parseVibe64TestFilesLines(["- Files of `unit`, results like `jskit test`: `node` `run.mjs`"]),
    /Results like belongs to a runner of the project's own/u);
  const declared = namedFilesPlan({ argv: ["node", "tooling/run-tests.mjs"], files: ["tests/a.test.js"], listWith: ["--list"], resultsLike: "jskit test" });
  assert.equal(declared.runner, "the project's own runner");
  assert.deepEqual([declared.results.runner, declared.results.known, declared.results.proof], ["jskit test", true, true]);
  assert.deepEqual(declared.resultsArgv, ["node", "tooling/run-tests.mjs", "--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=junit", "--test-reporter-destination=stderr", "tests/a.test.js"]);
  assert.deepEqual(declared.runArgv, ["node", "tooling/run-tests.mjs", "tests/a.test.js"], "a plain check of the files runs as it did");
  const undeclared = namedFilesPlan({ argv: ["node", "tooling/run-tests.mjs"], files: ["tests/a.test.js"], listWith: ["--list"] });
  assert.equal(undeclared.results.known, false, "no report of an undeclared runner's is read");
});

// 27 Dec 2026: a runner of the project's own that runs each file with its own runner (public Vibe64's part: server
// files with jskit test, client files with vitest) names them all; each one's report options are handed on.
test("a runner of the project's own may declare results like several runners, each named once, whose reports differ", () => {
  const line = "- Files of `public Vibe64`, listed with `--list`, results like `jskit test` `vitest`: `node` `tooling/public-checks.mjs`";
  assert.deepEqual(parseVibe64TestFilesLines([line]),
    [{ label: "public Vibe64", argv: ["node", "tooling/public-checks.mjs"], listWith: ["--list"], resultsLike: "jskit test + vitest" }]);
  for (const [runners, refusal] of [["`jskit test` `node --test`", /print one report, so name one/u], ["`vitest` `vitest`", /names each runner once/u],
    ["`vitest` `eslint`", /names test runners whose report Vibe64 reads/u], ["`vitest` `pytest`", /names test runners whose report Vibe64 reads/u]]) {
    assert.throws(() => parseVibe64TestFilesLines([`- Files of \`p\`, listed with \`--list\`, results like ${runners}: \`node\` \`run.mjs\``]), refusal, runners);
  }
  const plan = namedFilesPlan({ argv: ["node", "tooling/public-checks.mjs"], files: ["tests/a.test.js", "tests/client/b.vitest.js"], listWith: ["--list"],
    resultsLike: "jskit test + vitest" });
  assert.deepEqual([plan.results.runner, plan.results.known, plan.results.proof], ["jskit test + vitest", true, true]);
  assert.deepEqual(plan.resultsArgv, ["node", "tooling/public-checks.mjs", "--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=junit", "--test-reporter-destination=stderr", "--reporter=verbose", "tests/a.test.js", "tests/client/b.vitest.js"]);
});
