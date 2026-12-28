import path from "node:path";

/**
 * Which runner a check's named files go to, from the Stack's `## Test files` (testFiles.js): each file to the first entry
 * (of the checked Verification part, when the check names one) one of whose patterns matches it, given after the entry's
 * command as plain arguments. A `Files of` entry never runs a linter: `Lint of` is a lint's. Nothing here guesses a runner
 * for a file. The runners Vibe64 recognises in a command (runnerOf, runsWholeSuite) are for reading a run's own words,
 * never for choosing where a file goes.
 */

const base = (word) => path.posix.basename(String(word)).replace(/\.(?:phar|[cm]?js|cmd|exe)$/u, "");
const option = (word) => String(word).startsWith("-");
// Words a runner may stand behind: package runners, environment managers and interpreters (`python3 -m`, `php`, `node`).
const WRAPPER = /^(?:npx|npm|pnpm|yarn|bunx|exec|run|dlx|uv|poetry|pipenv|pdm|hatch|bundle|php|node|python(?:\d+(?:\.\d+)?)?)$/u;
const VITEST_RUN = new Set(["run", "watch", "dev"]);

// Each runner Vibe64 recognises in a command, and where it stands in it (`at`).
const RUNNERS = Object.freeze([
  { name: "jskit test", at: (t, i) => base(t[i]) === "jskit" && ["test", "verify"].includes(t[i + 1]) },
  { name: "playwright test", at: (t, i) => base(t[i]) === "playwright" && t[i + 1] === "test" },
  { name: "pytest", at: (t, i) => ["pytest", "py.test"].includes(base(t[i])) },
  { name: "phpunit", at: (t, i) => ["phpunit", "pest"].includes(base(t[i])) },
  { name: "rspec", at: (t, i) => base(t[i]) === "rspec" },
  { name: "jest", at: (t, i) => base(t[i]) === "jest" },
  { name: "vitest", at: (t, i) => base(t[i]) === "vitest" && (t[i + 1] === undefined || option(t[i + 1]) || VITEST_RUN.has(t[i + 1])) },
  { name: "node --test", at: (t, i) => base(t[i]) === "node" && t.slice(i + 1).includes("--test") },
  { name: "go test", at: (t, i) => base(t[i]) === "go" && t[i + 1] === "test" },
  { name: "cargo test", at: (t, i) => base(t[i]) === "cargo" && t[i + 1] === "test" }
].map((runner) => Object.freeze(runner)));

const plainFile = (file) => path.posix.normalize(String(file).replaceAll("\\", "/")).replace(/^\.\//u, "");

// Runners that read the names after them as filters or packages, never file paths.
const NO_FILE_PATHS = new Set(["go test", "cargo test"]);
// Runners that read each name after them as a regular expression of a test file's path: a file goes as its exact path.
const PATH_PATTERNS = new Set(["playwright test", "jest"]);
const GLOB = /[*?[{]/u;
const DECLARE = "declare a runner script that takes file paths, its command ending where the files go";

/** A path as a regular expression that matches only it, from wherever the runner reads paths from. */
const exactPath = (file) => `(?:^|/)${plainFile(file).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`;

/** Whether `word` names files under `pattern` itself: a path it matches, or a folder its files are in (`.` holds all). */
function namesPatternFiles(word, pattern) {
  const plain = plainFile(word);
  if (plain === "." || path.posix.matchesGlob(plain, pattern)) return true;
  const literal = pattern.split("/").findIndex((part) => GLOB.test(part));
  const folder = pattern.split("/").slice(0, literal < 0 ? -1 : literal).join("/");
  return folder !== "" && (folder === plain || folder.startsWith(`${plain}/`) || plain.startsWith(`${folder}/`));
}

// The linters a `Lint of` command runs (testFiles.js): a lint of the files given after it, never a test runner.
const LINTERS = new Set(["eslint", "biome", "oxlint", "stylelint", "ruff", "rubocop", "golangci-lint"]);

/** The linter among a command's words, by its name (`node_modules/.bin/eslint`, `eslint.cmd`), or "". */
const linterIn = (argv) => argv.map((word) => String(word).split("/").at(-1).replace(/\.(?:[cm]?js|cmd|exe)$/u, ""))
  .find((name) => LINTERS.has(name)) || "";

/**
 * Why a `Files of` entry is a lint, and its fix, or null: its command, or its npm script, runs a linter, which is never a
 * test runner; a lint of named files is a `Lint of` entry's (testFiles.js).
 */
function lintFilesEntry({ label, argv }, scripts = {}) {
  const own = linterIn(argv);
  const resolved = resolveCommand(argv, scripts);
  const linter = own || (resolved.problem ? "" : linterIn(resolved.tokens));
  if (!linter) return null;
  // Its own words name the linter: they are the Lint of command; a script that runs one needs the linter's own command.
  const command = own ? argv.map((word) => `\`${word}\``).join(" ") : `\`<command>\` \`<argument>\`..., a command that runs ${linter}`;
  return {
    reason: `Files of \`${label}\` runs ${linter}, a linter, which is never a test runner`,
    fix: `declare it as - Lint of \`${label}\`: ${command}`
  };
}

/**
 * Why a `Files of` entry's runner can't run exactly the files given after its command, or "": it is a linter
 * (lintFilesEntry); it reads them as filters (go test, cargo test); its command, or its npm script, names files of its
 * own (a glob, a path its patterns hold); or an npm command hands them to npm, with no `--` of its own. `scripts`:
 * package.json's, for an npm script's own words.
 * @param {{ label: string, patterns: string[], argv: string[] }} entry
 * @param {Record<string, string>} [scripts]
 */
function testFilesEntryProblem({ label, patterns, argv }, scripts = {}) {
  const lint = lintFilesEntry({ label, argv }, scripts);
  if (lint) return `${lint.reason}: ${lint.fix}`;
  if (handsOnAfterDashes(argv)) {
    return `Files of \`${label}\` hands its files to npm, which takes them as its own: end the command with \`--\``;
  }
  const runner = runnerOf({ argv, scripts });
  if (NO_FILE_PATHS.has(runner?.name)) return `Files of \`${label}\` runs ${runner.name}, which reads names as filters, never file paths: ${DECLARE}`;
  const resolved = resolveCommand(argv, scripts);
  const words = (resolved.problem ? argv : resolved.tokens).slice(1).filter((word) => !option(word) && word !== "--");
  const own = words.find((word) => GLOB.test(word) || patterns.some((pattern) => namesPatternFiles(word, pattern)));
  return own === undefined ? "" : `Files of \`${label}\`'s command names files of its own (\`${own}\`), so it would run more than the files given: ${DECLARE}`;
}

/**
 * The runs that take `files`: each file goes to the first entry one of whose patterns matches it (its path from the
 * project's root); each run is that entry's label, its command (`argv`), its runner's name (`runner`, runnerOf's), its
 * files in the order named, and the words that name them after the command (`args`): each file's path, or, for a runner
 * that reads names as path patterns (Playwright, Jest), its exact path as one. Given a `label`, the Verification part a
 * check names by its command, the files go only to that part's entries: two parts' patterns may match one file (a lint
 * part's `**\/*.js` and the tests'), and the check runs its own part's runner or nothing. A file no pattern matches, a name
 * that starts with `-`, or an entry whose runner can't run exactly its files (testFilesEntryProblem) is refused.
 * @param {{ label: string, patterns: string[], argv: string[] }[]} entries the Stack's `Files of` entries, in order
 * @param {string[]} files paths from the project's root
 * @param {{ scripts?: Record<string, string>, label?: string }} [options] package.json's scripts, for an npm script
 *   entry; the part whose entries alone take the files
 * @returns {{ runs: { label: string, argv: string[], runner: string, files: string[], args: string[] }[] }
 *   | { refusal: { reason: string, fix: string } }}
 */
function testFileRuns(entries, files, { scripts = {}, label } = {}) {
  const every = Array.isArray(entries) ? entries : [];
  const part = typeof label === "string";
  const declared = part ? every.filter((entry) => entry.label === label) : every;
  const named = (Array.isArray(files) ? files : []).map(String);
  const dashed = named.filter(option);
  if (dashed.length > 0) {
    return { refusal: { reason: `${dashed.join(", ")} ${dashed.length === 1 ? "starts" : "start"} with -, which no test file's name does`, fix: "name test files" } };
  }
  const runs = [];
  const unmatched = [];
  for (const file of named) {
    const entry = declared.find(({ patterns }) => patterns.some((pattern) => path.posix.matchesGlob(plainFile(file), pattern)));
    if (!entry) {
      unmatched.push(file);
      continue;
    }
    const run = runs.find((candidate) => candidate.entry === entry);
    if (run) run.files.push(file);
    else runs.push({ entry, files: [file] });
  }
  if (unmatched.length > 0) {
    const patterns = declared.flatMap((entry) => entry.patterns.map((pattern) => `\`${pattern}\` (${entry.label})`));
    const of = part ? ` of \`${label}\`` : "";
    const known = patterns.length ? `the Stack's ## Test files patterns${of} are ${patterns.join(", ")}`
      : part ? `the Stack's ## Test files declares no Files of \`${label}\`` : "the Stack's ## Test files declares no file patterns";
    const declare = `declare their runner under the Stack's ## Test files (- Files of \`${part ? label : "<label>"}\` `
      + "matching `<glob>`: `<command>`; vibe64-helper spec test-files)";
    return {
      refusal: {
        reason: `${unmatched.join(", ")} ${unmatched.length === 1 ? "matches" : "match"} no file pattern${of}: ${known}`,
        fix: part ? `name ${label}'s test files, check another part's files with that part's Verification command, or ${declare}`
          : `name test files a pattern matches, or ${declare}`
      }
    };
  }
  for (const { entry } of runs) {
    const lint = lintFilesEntry(entry, scripts);
    if (lint) return { refusal: lint };
    const problem = testFilesEntryProblem(entry, scripts);
    if (problem) return { refusal: { reason: problem, fix: "" } };
  }
  return {
    runs: runs.map(({ entry, files: own }) => {
      const runner = runnerOf({ argv: entry.argv, scripts })?.name || "";
      return { label: entry.label, argv: entry.argv, runner, files: own, args: PATH_PATTERNS.has(runner) ? own.map(exactPath) : own };
    })
  };
}

/** The runner a command runs, behind its wrappers (`npx`, `uv run`, `python3 -m`, `bundle exec`), or null. */
function findRunner(tokens) {
  for (let at = 0; at < tokens.length; at += 1) {
    const runner = RUNNERS.find((candidate) => candidate.at(tokens, at));
    if (runner) return { runner, at };
    if (!option(tokens[at]) && !WRAPPER.test(base(tokens[at]))) return null;
  }
  return null;
}

// The package managers whose scripts a command may name, and whether its script's arguments follow a `--` (npm keeps the
// options before one for itself).
const MANAGERS = Object.freeze({ npm: { dashes: true }, pnpm: { dashes: false }, yarn: { dashes: false } });
// npm takes every option before a `--` as its own, wherever it stands (`npm --prefix app run e2e --shard=1/2` runs the
// script unsharded): what a command hands on to its script goes after a `--` of its own unless the command has one.
const handsOnAfterDashes = (argv) => Boolean(MANAGERS[argv[0]]?.dashes) && !argv.includes("--");
// A script Vibe64 reads as one command: words and globs, no shell of its own.
const PLAIN_SCRIPT = /^[^;&|<>$`'"\\(){}\n]+$/u;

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
  return { name, args: manager.dashes ? [...before.filter((word) => !option(word)), ...after] : rest.filter((word) => word !== "--") };
}

/**
 * What a command runs: its own words, or a script's, read through each script it calls in turn, with `scriptArgs`, every
 * argument the calls hand on to the last script.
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
  return { tokens: [...inner.tokens, ...call.args], scriptArgs: [...(inner.scriptArgs || []), ...call.args] };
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
  const given = resolved.scriptArgs ? resolved.scriptArgs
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

export { LINTERS, expandShards, handsOnAfterDashes, linterIn, runnerOf, runsWholeSuite, testFileRuns, testFilesEntryProblem };
