import path from "node:path";

import { listingLoadFailures, resultsReader } from "./testFileResults.js";

/**
 * How a check's runner takes named files and says which files it would run without running a test: what a host runs for
 * a check of named files (`vibe64-helper check -- <check> -- <files>` in a session), and the listing it asks first,
 * so that such a check runs exactly the named files, never the whole suite. Every command here is the runner's own
 * normal command line, as on a laptop or in CI; none of it needs Vibe64. A runner it doesn't know, or a command it can't
 * read as one runner, is refused with the reason and the fix (a `## Test files` entry, testFiles.js), never guessed at.
 */

const base = (word) => path.posix.basename(String(word)).replace(/\.(?:phar|[cm]?js|cmd|exe)$/u, "");
const option = (word) => String(word).startsWith("-");
// Words a runner may stand behind: package runners, environment managers and interpreters (`python3 -m`, `php`, `node`).
const WRAPPER = /^(?:npx|npm|pnpm|yarn|bunx|exec|run|dlx|uv|poetry|pipenv|pdm|hatch|bundle|php|node|python(?:\d+(?:\.\d+)?)?)$/u;

/** A listed path as the check's own: relative to its folder, POSIX, without `./` or `:line:col`. */
function own(file, cwd) {
  const plain = String(file).trim().replaceAll("\\", "/").replace(/(?::\d+){1,2}$/u, "");
  const relative = path.posix.isAbsolute(plain) && cwd ? path.posix.relative(String(cwd).replaceAll("\\", "/"), plain) : plain;
  return path.posix.normalize(relative).replace(/^\.\//u, "");
}
const filesOf = (paths, cwd) => ({ files: [...new Set(paths.map((file) => own(file, cwd)).filter(Boolean))].sort() });
// A listing of one path per line, the first group of `pattern`.
const lines = (pattern) => (output, { cwd }) => filesOf(String(output).split("\n")
  .map((line) => line.trimEnd().match(pattern)?.[1]).filter(Boolean), cwd);
// The last line `jskit test --list`, `jskit verify --list` and `playwright test --list` print: `Total: 2 files`,
// `Total: 3 tests in 2 files`. Playwright's lines name tests, so only the count and the names in them are known.
function totalLine(output) {
  const match = (String(output).trimEnd().split("\n").at(-1) || "").match(/^Total: (?:.* )?(\d+) files?$/u);
  return match ? { total: Number(match[1]) } : null;
}
// The last line holding a JSON object, for a listing that may print warnings before its report.
function lastJson(output, start) {
  const text = String(output);
  const at = text.lastIndexOf(start);
  if (at < 0) return null;
  try {
    return JSON.parse(text.slice(at, text.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
}
function rspecFiles(output, { cwd }) {
  const report = lastJson(output, '{"version"');
  return report ? filesOf((report.examples || []).map((example) => example.file_path), cwd) : null;
}
const stem = (file) => path.posix.basename(own(file, ""), ".rs");
function cargoFiles(output, { cwd, files }) {
  const metadata = lastJson(output, '{"packages"');
  if (!metadata) return null;
  const names = new Set(files.map(stem));
  const targets = (metadata.packages || []).flatMap((pkg) => pkg.targets || []);
  return filesOf(targets.filter((target) => target.kind?.includes("test") && names.has(target.name)).map((target) => target.src_path), cwd);
}

/** The runner's words after it, all options written whole (`--name=value`): then the only operands are the files. */
function operandsProblem(command, unit, words, fix, does = "runs") {
  const operand = words.find((word) => !option(word));
  return operand === undefined ? null : {
    reason: `${command} ${does} every ${unit} it is given, and \`${operand}\` would be one (a ${unit} of the command's own, or an `
      + "option's value written apart)",
    fix
  };
}

const VITEST_RUN = new Set(["run", "watch", "dev"]);
const GO_TEST_FILES = '{{range .TestGoFiles}}{{$.Dir}}/{{.}}{{"\\n"}}{{end}}{{range .XTestGoFiles}}{{$.Dir}}/{{.}}{{"\\n"}}{{end}}';
const CARGO_TARGETS = /^--(?:lib|bins?|tests?|examples?|benches|bench|all-targets|doc)(?:=|$)/u;

// Each runner Vibe64 knows: where it stands in a command (`at`), what it refuses (`check`), how it takes the files
// (`take`, the files themselves unless said), how it lists what it would run, running no test, and how that listing
// reads (`read`). A runner lists either with options added before the files (`options`), so its listing is its command
// with them, a script's included, or with a command of its own (`list`); one with neither runs exactly the operands it
// is given, so they are its listing. One without `check` refuses nothing; without `take` it takes the files as they are.
const RUNNERS = Object.freeze([
  { name: "jskit test", at: (t, i) => base(t[i]) === "jskit" && ["test", "verify"].includes(t[i + 1]), options: ["--list"], read: totalLine },
  { name: "playwright test", at: (t, i) => base(t[i]) === "playwright" && t[i + 1] === "test", options: ["--list"], read: totalLine },
  {
    name: "pytest",
    at: (t, i) => ["pytest", "py.test"].includes(base(t[i])),
    options: ["--collect-only", "-q"],
    // `tests/test_a.py::test_one`, or `tests/test_a.py: 2` under -qq.
    read: lines(/^([^\s:]+?)(?:::|: \d+$)/u)
  },
  { name: "phpunit", at: (t, i) => ["phpunit", "pest"].includes(base(t[i])), options: ["--list-test-files"], read: lines(/^ - (\S.*)$/u) },
  { name: "rspec", at: (t, i) => base(t[i]) === "rspec", options: ["--dry-run", "--format", "json"], read: rspecFiles },
  { name: "jest", at: (t, i) => base(t[i]) === "jest", options: ["--listTests"], read: lines(/^(\/\S.*)$/u) },
  {
    name: "vitest",
    at: (t, i) => base(t[i]) === "vitest" && (t[i + 1] === undefined || option(t[i + 1]) || VITEST_RUN.has(t[i + 1])),
    list: (prefix, [vitest, ...rest], take) => [...prefix, vitest, "list", ...(VITEST_RUN.has(rest[0]) ? rest.slice(1) : rest),
      "--filesOnly", ...take],
    read: lines(/^(\S+)$/u)
  },
  {
    name: "node --test",
    at: (t, i) => base(t[i]) === "node" && t.slice(i + 1).includes("--test"),
    check: (words) => operandsProblem(
      "node --test",
      "path",
      words.slice(1).filter((word) => word !== "--test"),
      "write node's options as --option=value, and leave the test files to the check: under `## Test files`, declare "
        + "`node` `--test` and its options alone"
    )
  },
  {
    name: "go test",
    at: (t, i) => base(t[i]) === "go" && t[i + 1] === "test",
    check: (words, files) => {
      const other = files.find((file) => !file.endsWith("_test.go"));
      if (other !== undefined) return { reason: `go test runs packages, and ${other} is no _test.go file of one`, fix: "name the packages' _test.go files" };
      return operandsProblem("go test", "package", words.slice(2), "write go test's flags as -flag=value, and leave the packages to "
        + "the check: under `## Test files`, declare `go` `test` and its flags alone");
    },
    // A package runs every test file it holds: its folder, once.
    take: (files) => [...new Set(files.map((file) => path.posix.dirname(own(file, ""))))].map((dir) => (dir === "." ? "." : `./${dir}`)),
    list: (prefix, words, take) => [...prefix, "go", "list", ...words.filter((word) => /^-tags=/u.test(word)), "-f", GO_TEST_FILES, ...take],
    read: lines(/^(\/\S.*\.go)$/u)
  },
  {
    name: "cargo test",
    at: (t, i) => base(t[i]) === "cargo" && t[i + 1] === "test",
    check: (words, files) => {
      const selects = words.slice(2).find((word) => CARGO_TARGETS.test(word));
      if (selects) return { reason: `cargo test runs only the integration test targets the files are, and ${selects} selects others`, fix: `remove ${selects} from the command, or run the part whole` };
      const other = files.find((file) => !/(?:^|\/)tests\/[^/]+\.rs$/u.test(own(file, "")));
      return other === undefined ? null : {
        reason: `cargo test runs integration test targets, tests/<name>.rs files, and ${other} is none`,
        fix: "name integration test files, or run the part whole"
      };
    },
    take: (files) => files.flatMap((file) => ["--test", stem(file)]),
    list: (prefix, words) => [...prefix, "cargo", "metadata", "--no-deps", "--format-version", "1",
      ...words.filter((word) => /^--manifest-path=/u.test(word))],
    read: cargoFiles
  }
].map((runner) => Object.freeze({ check: () => null, take: (files) => files, ...runner })));
const RUNNER_NAMES = RUNNERS.map(({ name }) => name).join(", ");

// The linters a check of named files may lint exactly the files with: a Verification part that lints (`- Verify
// \`lint\`: \`npm\` \`run\` \`lint\``), then `--` and the files (23 Dec 2026, the operator: two projects' Security passes
// couldn't lint the files they changed, as eslint was no runner of this table, so their fixers skipped lint or ran
// eslint on the workspace's own machine). Only namedFilesPlan reads them: a lint is no test runner anywhere else, so a
// turn's shell lint is no whole-suite run (runsWholeSuite) and a lint part's pass never carries over from another tree,
// as it reads every file (runnerOf, checkRecords.js). ESLint lints exactly the paths it is given, so they are its
// listing, as node --test's; a script's own path (`eslint .`) would lint the whole project too.
const ESLINT_FIX = "leave the files to the check: write the script as `eslint` and its options alone (ESLint 9 and later lint "
  + "the project given no files), or under `## Test files` declare `npm` `exec` `--no` `--` `eslint` and its options alone";
const LINTERS = Object.freeze([
  {
    name: "eslint",
    at: (t, i) => base(t[i]) === "eslint",
    check: (words) => operandsProblem("eslint", "path", words.slice(1), ESLINT_FIX, "lints")
  }
].map((linter) => Object.freeze({ take: (files) => files, ...linter })));
const LINTER_NAMES = LINTERS.map(({ name }) => name).join(", ");
const FIX = "under the Stack's ## Test files, declare the runner's own command for the check's files (- Files of `<label>`: "
  + `\`pytest\`, say; vibe64-helper spec test-files), one of these runners: ${RUNNER_NAMES}, or for a lint ${LINTER_NAMES}`;
// A Stack's `Lint of` entry (testFiles.js) lints with a linter alone: a test runner there would run tests as its lint.
const LINT_FIX = "under the Stack's ## Test files, declare the linter's own command for the part (- Lint of `<label>`: `npm` `exec` "
  + "`--no` `--` `eslint`; vibe64-helper spec test-files)";

/** The runner of `table` a command runs, behind its wrappers (`npx`, `uv run`, `python3 -m`, `bundle exec`), or null. */
function findRunner(tokens, table = RUNNERS) {
  for (let at = 0; at < tokens.length; at += 1) {
    const runner = table.find((candidate) => candidate.at(tokens, at));
    if (runner) return { runner, at };
    if (!option(tokens[at]) && !WRAPPER.test(base(tokens[at]))) return null;
  }
  return null;
}

// The package managers whose scripts a check may name: how each runs its script for a listing, without the pre and post
// scripts around it, how it runs an installed command without a script (for a listing that is a command of its own),
// and whether its script's arguments follow a `--` (npm keeps the options before one for itself: `npm run verify
// --list` hands the script no --list).
const MANAGERS = Object.freeze({
  npm: { run: (name) => ["npm", "run", "--silent", "--ignore-scripts", name, "--"], exec: ["npm", "exec", "--no", "--"], dashes: true },
  pnpm: { run: (name) => ["pnpm", "run", name], exec: ["pnpm", "exec"], dashes: false },
  yarn: { run: (name) => ["yarn", "run", name], exec: ["yarn", "run"], dashes: false }
});
// npm takes every option before a `--` as its own, wherever it stands (`npm --prefix app run e2e --shard=1/2` runs the
// script unsharded): what a command hands on to its script goes after a `--` of its own unless the command has one.
const handsOnAfterDashes = (argv) => Boolean(MANAGERS[argv[0]]?.dashes) && !argv.includes("--");
// A script Vibe64 reads as one command: words and globs, no shell of its own.
const PLAIN_SCRIPT = /^[^;&|<>$`'"\\(){}\n]+$/u;
const GLOB = /[*?[]/u;

/** A package manager's call of a package.json script: its name, the arguments it hands on, its manager. */
function scriptCall(argv) {
  const manager = MANAGERS[argv[0]];
  if (!manager) return null;
  let index = 2;
  let name = "test";
  if (["run", "run-script"].includes(argv[1])) {
    while (option(argv[index])) index += 1;
    name = argv[index];
    index += 1;
  } else if (!["test", "t"].includes(argv[1])) {
    return null;
  }
  if (!name) return null;
  const rest = argv.slice(index);
  const dash = rest.indexOf("--");
  const before = dash < 0 ? rest : rest.slice(0, dash);
  const after = dash < 0 ? [] : rest.slice(dash + 1);
  return {
    name,
    manager,
    args: manager.dashes ? [...before.filter((word) => !option(word)), ...after] : rest.filter((word) => word !== "--"),
    // The files go after a `--` of their own unless the command already has one.
    dashes: manager.dashes && dash < 0
  };
}

/**
 * What a command runs: its own words, or a script's, read through each script it calls in turn. `script` is the last
 * script in that chain, the one that runs the runner, with every argument the calls hand on: a listing runs it, so the
 * shell expands its globs as in the run, and no npm between takes the listing's options.
 */
function resolveCommand(argv, scripts, depth = 0) {
  const call = scriptCall(argv);
  if (!call) return { tokens: argv };
  const shown = argv.join(" ");
  const text = scripts?.[call.name];
  if (typeof text !== "string") return { problem: `${shown} names no script ${call.name} in package.json` };
  if (!PLAIN_SCRIPT.test(text) || depth >= 4 || /^[A-Za-z_]\w*=/u.test(text.trim())) {
    return { problem: `${shown} runs \`${text}\`, which is more than one plain command (a shell's own words or variables)` };
  }
  const inner = resolveCommand(text.trim().split(/\s+/u), scripts, depth + 1);
  if (inner.problem) return inner;
  const script = inner.script ? { ...inner.script, args: [...inner.script.args, ...call.args] }
    : { manager: call.manager, name: call.name, text: text.trim(), args: call.args };
  return { tokens: [...inner.tokens, ...call.args], script, dashes: call.dashes, shown, text: text.trim() };
}

/** The command that lists what the runner would run: its own with options added, or its listing command. */
function listingArgv(runner, { tokens, script }, at, take) {
  if (runner.options) {
    const command = script ? [...script.manager.run(script.name), ...script.args] : tokens;
    return [...command, ...runner.options, ...take];
  }
  if (!runner.list) return null;
  const listed = runner.list(tokens.slice(0, at), tokens.slice(at), take);
  // Run outside the script, its words get no shell: a glob in them would list other files than the run takes.
  if (script && GLOB.test(script.text)) return { problem: `its script \`${script.text}\` has a glob, which ${runner.name}'s listing can't expand as the script does` };
  return script ? [...script.manager.exec, ...listed] : listed;
}

const OWN_RUNNER = "the project's own runner";

/**
 * How the run's per-test results are read (testFileResults.js): `results`, the runner's reader ({ runner, proof, args,
 * report }: `proof` false for a linter, whose run never proves a fix; `known` false for a runner with no reader, whose
 * run can't say which tests ran), and `resultsArgv`, the run's command with the reader's `args` just before the files
 * (vitest's --reporter=verbose, Playwright's --reporter=list): runArgv itself stays the runner's command as it was.
 * @param {string} runner the runner table's name
 * @param {string[]} runArgv the run's command, the files last
 * @param {number} at where the files start in it
 */
function resultsOf(runner, runArgv, at) {
  const reader = resultsReader(runner);
  const args = reader ? [...reader.args] : [];
  return {
    results: { runner, known: Boolean(reader), proof: reader ? reader.proof : true, args, report: reader?.report || "" },
    resultsArgv: [...runArgv.slice(0, at), ...args, ...runArgv.slice(at)]
  };
}

// The runners whose listing loads the named files, so a file that can't load fails it (F67, 27 Dec 2026): Playwright's
// `--list` and `vitest list` import each spec, and a project's own listing may (public Vibe64's browser part lists with
// Playwright). Their failed listing is read for the named files' load errors (testFileResults.js listingLoadFailures).
// Every other runner's failed listing is only that: jskit test, jest and go list files without loading them, and pytest's,
// rspec's, PHPUnit's and cargo's errors are no Node load errors that tie to a file.
const LOADS_TO_LIST = Object.freeze(["playwright test", "vitest", OWN_RUNNER]);

/**
 * The named files a failed listing of them could not load, each with its error's lines, or null when its failure is
 * not theirs (testFileResults.js listingLoadFailures).
 * @param {string[]} named
 */
const loadFailuresOf = (named) => ({ output, exit, sources, cwd }) => listingLoadFailures({ output, exit, files: named, sources, cwd });

/**
 * A runner of the project's own, whose Test files entry says how it lists (`listed with`): given those options and the
 * files, it prints the files it would run, one per line, then `Total: N file(s)`, running no test, as `jskit test
 * --list` does. A script lists through itself, its options after its `--`, so npm never takes them.
 */
function declaredPlan(command, named, listWith, resultsLike) {
  const call = scriptCall(command);
  const dashes = handsOnAfterDashes(command) ? ["--"] : [];
  const listCommand = call ? [...call.manager.run(call.name), ...call.args] : [...command, ...dashes];
  return {
    runner: OWN_RUNNER,
    runArgv: [...command, ...dashes, ...named],
    listArgv: [...listCommand, ...listWith, ...named],
    read: (output) => totalLine(output),
    loadFailures: loadFailuresOf(named),
    // Its results are read as the table runner's its entry declares they follow (`results like`), else by its exit.
    ...resultsOf(resultsLike || OWN_RUNNER, [...command, ...dashes, ...named], [...command, ...dashes].length)
  };
}

/**
 * How a check runs the named files, and how its runner lists them first.
 * @param {{ argv: string[], files: string[], scripts?: Record<string, string>, listWith?: string[], resultsLike?: string }} input argv: the
 *   command that runs the check's files (its Test files entry, else its Verification command); files: the names,
 *   relative to the check's folder; scripts: package.json's, where the command is a package manager's script;
 *   listWith: the entry's `listed with` options, for a runner of the project's own; lint: argv is a `Lint of` entry's,
 *   which only a linter may run; tests: the run proves tests (a fix's or a plan item's red and green), which only a test
 *   runner may run: a linter's part is refused, with `lints` its linter's name beside the refusal; resultsLike: the
 *   table runner whose per-test report a runner of the project's own prints (its entry's `results like`), so its plan's
 *   `results` read as that runner's
 * @returns {{ runner: string, runArgv: string[], listArgv: string[] | null,
 *   read: (output: string, context: { cwd: string }) => { files: string[] } | { total: number } | null }
 *   | { refusal: { reason: string, fix: string }, lints?: string }} listArgv null: the runner runs exactly the files it
 *   is given, so they are its listing; read gives null for output that is no listing of the runner's; loadFailures:
 *   the named files a failed listing couldn't load, or null, always null for a runner whose listing loads no file
 *   (LOADS_TO_LIST)
 */
function namedFilesPlan({ argv, files, scripts = {}, listWith = null, lint = false, tests = false, resultsLike = null }) {
  const command = (Array.isArray(argv) ? argv : []).map(String);
  const named = (Array.isArray(files) ? files : []).map(String);
  if (Array.isArray(listWith) && listWith.length > 0 && !lint) return declaredPlan(command, named, listWith.map(String), resultsLike);
  const resolved = resolveCommand(command, scripts);
  if (resolved.problem) return { refusal: { reason: resolved.problem, fix: lint ? LINT_FIX : FIX } };
  const where = resolved.text ? `${resolved.shown} runs \`${resolved.text}\`: ` : "";
  const found = lint ? findRunner(resolved.tokens, LINTERS) : findRunner(resolved.tokens) || findRunner(resolved.tokens, LINTERS);
  // A proof's run (26 Dec 2026, the operator: from 23 Dec a Verification's `lint` part listed before its tests took a fix
  // check's files, so its red "passed" and its green proved findings whose tests never ran) is a test runner's alone.
  if (found && tests && LINTERS.includes(found.runner)) {
    const reason = `${where || `${command.join(" ")}: `}${found.runner.name} lints the files and runs no test of them`;
    return { lints: found.runner.name, refusal: { reason, fix: FIX } };
  }
  if (!found && lint) {
    const reason = `${where || `${command.join(" ")}: `}no linter Vibe64 knows (${LINTER_NAMES}), which lints exactly the files it is given`;
    return { refusal: { reason, fix: LINT_FIX } };
  }
  if (!found) {
    return {
      refusal: {
        reason: `${where || `${command.join(" ")}: `}no test runner Vibe64 can ask which files it would run without running them`,
        fix: FIX
      }
    };
  }
  const { runner, at } = found;
  const problem = runner.check(resolved.tokens.slice(at), named);
  if (problem) return { refusal: { reason: `${where}${problem.reason}`, fix: problem.fix } };
  const take = runner.take(named);
  const listArgv = listingArgv(runner, resolved, at, take);
  if (listArgv?.problem) return { refusal: { reason: `${where}${listArgv.problem}`, fix: FIX } };
  const before = [...command, ...(resolved.dashes ? ["--"] : [])];
  return {
    runner: runner.name,
    runArgv: [...before, ...take],
    listArgv,
    read: (output, { cwd = "" } = {}) => (runner.read ? runner.read(output, { cwd, files: named }) : filesOf(named, "")),
    loadFailures: LOADS_TO_LIST.includes(runner.name) ? loadFailuresOf(named) : () => null,
    ...resultsOf(runner.name, [...before, ...take], before.length)
  };
}

// The words that name a runner, before what it is given: `jskit test`, `vitest run`, `go test`.
const RUNNER_WORDS = Object.freeze({ "jskit test": 2, "playwright test": 2, "go test": 2, "cargo test": 2 });
// What runs every package of a Go module: the operand a whole run gives.
const GO_EVERY_PACKAGE = /^\.?\.\.\.$|^\.\/\.\.\.$/u;

/**
 * Whether a command runs a whole suite: one of the Stack's Verification commands, word for word, or a runner Vibe64
 * knows given no files of its own (`npm test` whose script runs one, `npx vitest run`, `pytest`, `go test ./...`). A
 * file, folder or package a command names (`npm test -- tests/a.test.js`) makes it a focused run; a script's own
 * operands (`node --test tests/*.test.js`) are its whole suite.
 * @param {string[]} argv
 * @param {{ verification?: string[][], scripts?: Record<string, string> }} [declared] the Stack's Verification commands
 *   and package.json's scripts
 */
function runsWholeSuite(argv, { verification = [], scripts = {} } = {}) {
  const command = (Array.isArray(argv) ? argv : []).map(String);
  if (!command.length) return false;
  const declares = (declared) => declared.length === command.length && declared.every((word, index) => word === command[index]);
  if (verification.some(declares)) return true;
  const resolved = resolveCommand(command, scripts);
  if (resolved.problem) return false;
  const found = findRunner(resolved.tokens);
  if (!found) return false;
  const { runner, at } = found;
  const given = resolved.script ? resolved.script.args
    : resolved.tokens.slice(at + (RUNNER_WORDS[runner.name] || 1)).filter((word) => !(runner.name === "node --test" && word === "--test"));
  const operands = given.filter((word) => !option(word) && !(runner.name === "vitest" && VITEST_RUN.has(word)));
  return operands.every((word) => runner.name === "go test" && GO_EVERY_PACKAGE.test(word));
}

/**
 * The runner a command runs, behind its scripts and wrappers, with its words as they run (`tokens`, the runner at
 * `at`) and the operands of its own there (`operands`: what it would run besides anything it is given, a script's own
 * words included); null for a command Vibe64 can't read as one runner of the table.
 * @param {{ argv: string[], scripts?: Record<string, string> }} input
 * @returns {{ name: string, tokens: string[], at: number, operands: string[] } | null}
 */
function runnerOf({ argv, scripts = {} }) {
  const resolved = resolveCommand((Array.isArray(argv) ? argv : []).map(String), scripts);
  if (resolved.problem) return null;
  const found = findRunner(resolved.tokens);
  if (!found) return null;
  const { runner, at } = found;
  const words = resolved.tokens.slice(at + (RUNNER_WORDS[runner.name] || 1));
  // cargo test hands what follows its `--` to the test binaries: their own options and filters, never a target.
  const own = runner.name === "cargo test" && words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
  const operands = own.filter((word) => !option(word) && !(runner.name === "node --test" && word === "--test")
    && !(runner.name === "vitest" && VITEST_RUN.has(word)));
  // `jskit verify` runs several parts (lint, Genesis's check, the test suites), stops at the first that fails and gives
  // its arguments to the last: its files are one part's, never the whole command's.
  const multiPart = runner.name === "jskit test" && resolved.tokens[at + 1] === "verify";
  return { name: runner.name, tokens: resolved.tokens, at, operands, multiPart };
}

/**
 * A sharded Verification part (its entry's `shard`, from `## Test files`' `Shards of`) as `n` checks, `n` held to 1..max:
 * each labelled `<label> (shard k of n)`, its argv the part's with the shard argument filled in (an npm command's after
 * a `--` of its own unless it has one), `part` the part's label and `shard` with its `k` and `n`.
 * @param {{ label: string, argv: string[], shard: { argument: string, max: number } }} entry
 * @param {number} n the shards wanted: the free slots across ready machines at placement
 */
function expandShards(entry, n) {
  const { argument, max } = entry.shard;
  const count = Math.min(max, Math.max(1, Math.floor(Number(n)) || 1));
  const dashes = handsOnAfterDashes(entry.argv) ? ["--"] : [];
  return Array.from({ length: count }, (_, index) => {
    const k = index + 1;
    return {
      ...entry,
      label: `${entry.label} (shard ${k} of ${count})`,
      argv: [...entry.argv, ...dashes, argument.replace("{k}", String(k)).replace("{n}", String(count))],
      part: entry.label,
      shard: { ...entry.shard, k, n: count }
    };
  });
}

export { LINTER_NAMES, RUNNER_NAMES, expandShards, namedFilesPlan, runnerOf, runsWholeSuite };
