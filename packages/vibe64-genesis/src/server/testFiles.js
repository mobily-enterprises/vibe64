import {
  backtickedArguments, invalidStackOperation, isExplicitlyEmptyStackSection, processArguments, stackOperationSpecMessage
} from "./stackOperation.js";
import { testFilesEntryProblem } from "./testFileRunners.js";

/**
 * `## Test files`: which runner runs each test file, so nothing guesses (28 Dec 2026, the owner: "The Stack's `## Test
 * files` maps each file pattern to its runner"). A `Files of` entry gives one Verification part's file patterns (globs
 * from the project's root, `tests/**\/*.test.js`) and the command that runs such files, given after its words as plain
 * arguments. A check of named files runs each file with the first entry, in the section's order, one of whose patterns
 * matches it; a file no pattern matches is refused, naming the patterns (testFileRunners.js's testFileRuns). The command
 * is the runner's normal command line, as on a laptop or in CI: nothing in it needs Vibe64.
 *
 * A `Shards of` entry splits a Verification part a whole run runs into shards, one check each: the runner's own argument
 * that runs one shard (`--shard={k}/{n}`), and the most shards it may be split into. Genesis owns `## Verification`'s
 * grammar, so the part's sharding is declared here, in Vibe64's section, by its Verification label.
 *
 * A `Lint of` entry names the linter command a Verification part runs among its others (a combined part, JSKIT's
 * `jskit verify`: lint, Genesis's check, the suites), so a check of that command, then `--` and files, lints exactly
 * those, given after its words, while the part's whole run stays a whole run.
 */

const VIBE64_TEST_FILES_SECTION = "Test files";
const VIBE64_TEST_FILES_CONTRACT = "vibe64.test-files.v1";
const CODE = "VIBE64_TEST_FILES_INVALID";
const LOCATION = "genesis/stack.md#Test files";
const TEST_FILES_ENTRY_FORMS = Object.freeze([
  "- Files of `verification-label` matching `glob`...: `command` `argument`...",
  "- Shards of `verification-label`: sharded `--option={k}/{n}` up to <max>",
  "- Lint of `verification-label`: `command` `argument`..."
]);
// The form before patterns (28 Dec 2026, the owner: switch at once, no old form read), refused with its exact fix.
const OLD_FILES_ENTRY = /^- Files of `[^`\r\n]+`(?:, listed with (?:`[^`\r\n]+`[ \t]*)+?)?:[ \t]/u;
const OLD_FILES_FIX = "`Files of` now names its files: replace `, listed with …` with ` matching `<glob>`` (one or more globs, e.g. "
  + "`tests/**/*.test.js`) before the colon";
const SHARD_ENTRY = /^- Shards of `([^`\r\n]+)`:[ \t]+sharded[ \t]+`([^`\r\n]+)`[ \t]+up to[ \t]+([1-9]\d*)$/u;

/** A `Shards of` entry's argument and maximum, refused naming its line unless the argument fills `{k}` and `{n}` once each. */
function shardEntry(source, line) {
  const match = source.match(SHARD_ENTRY);
  if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS[1]} (line ${line}: ${source})`, line);
  const [, label, argument, maxText] = match;
  const placeholders = argument.match(/\{[^}]*\}/gu) || [];
  if (placeholders.length !== 2 || !placeholders.includes("{k}") || !placeholders.includes("{n}") || /\s/u.test(argument)
    || !argument.startsWith("-")) {
    const problem = `A shard argument is one option holding {k} and {n} once each, as \`--shard={k}/{n}\` (line ${line}: ${source})`;
    invalidStackOperation(CODE, LOCATION, problem, line);
  }
  const max = Number(maxText);
  if (!Number.isSafeInteger(max) || max < 2) {
    invalidStackOperation(CODE, LOCATION, `A sharded part goes up to 2 or more shards (line ${line}: ${source})`, line);
  }
  return { label, shard: { argument, max }, line };
}

// The linters a `Lint of` command may run: it lints the files given after it, never runs tests as a lint.
const LINTERS = new Set(["eslint", "biome", "oxlint", "stylelint", "ruff", "rubocop", "golangci-lint"]);
const linterOf = (argv) => argv.some((word) => LINTERS.has(word.split("/").at(-1).replace(/\.(?:[cm]?js|cmd|exe)$/u, "")));

/** A `Lint of` entry's label and command, refused naming its line unless it is the form and runs a linter. */
function lintEntry(source, line) {
  const match = source.match(/^- Lint of `([^`\r\n]+)`:[ \t]+(.+)$/u);
  if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS[2]} (line ${line}: ${source})`, line);
  const argv = processArguments(match[2], CODE, LOCATION, "A Lint of command", line);
  if (!linterOf(argv)) {
    invalidStackOperation(CODE, LOCATION, `A Lint of command runs a linter (${[...LINTERS].join(", ")}) (line ${line}: ${source})`, line);
  }
  return { label: match[1], argv, line };
}

/**
 * @param {string[]} lines the section's lines
 * @returns {{ entries: { label: string, patterns: string[], argv: string[] }[],
 *   shards: { label: string, shard: { argument: string, max: number }, line: number }[],
 *   lints: { label: string, argv: string[], line: number }[],
 *   labels: { kind: "Files" | "Shards" | "Lint", label: string, line: number }[] }} labels: every entry's, in order
 */
function parseTestFilesSection(lines) {
  if (!Array.isArray(lines)) invalidStackOperation(CODE, LOCATION, "Expected exact Test files section lines.");
  if (isExplicitlyEmptyStackSection(lines)) return { entries: [], shards: [], lints: [], labels: [] };
  const entries = [];
  const shards = [];
  const lints = [];
  const labels = [];
  for (const [index, text] of lines.entries()) {
    const source = text.trim();
    if (!source) continue;
    const line = index + 1;
    if (source.startsWith("- Lint of ")) {
      const entry = lintEntry(source, line);
      if (lints.some(({ label }) => label === entry.label)) invalidStackOperation(CODE, LOCATION, "Duplicate lint Verification label.", line);
      lints.push(entry);
      labels.push({ kind: "Lint", label: entry.label, line });
      continue;
    }
    if (source.startsWith("- Shards of ")) {
      const entry = shardEntry(source, line);
      if (shards.some(({ label }) => label === entry.label)) invalidStackOperation(CODE, LOCATION, "Duplicate sharded Verification label.", line);
      shards.push(entry);
      labels.push({ kind: "Shards", label: entry.label, line });
      continue;
    }
    if (OLD_FILES_ENTRY.test(source)) invalidStackOperation(CODE, LOCATION, `${OLD_FILES_FIX} (line ${line}: ${source})`, line);
    const match = source.match(/^- Files of `([^`\r\n]+)` matching ((?:`[^`\r\n]+`[ \t]*)+?):[ \t]+(.+)$/u);
    if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS.join(" or ")}`, line);
    const patterns = backtickedArguments(match[2].trim(), CODE, LOCATION, "Matching", line);
    if (patterns.some((pattern) => pattern.startsWith("/") || pattern.split("/").includes(".."))) {
      invalidStackOperation(CODE, LOCATION, "A file pattern is a glob from the project's root, never absolute or with `..`.", line);
    }
    if (entries.some(({ label }) => label === match[1])) invalidStackOperation(CODE, LOCATION, "Duplicate Verification label.", line);
    const entry = { label: match[1], patterns, argv: processArguments(match[3], CODE, LOCATION, "A Test files command", line) };
    // Its runner must run exactly the files given after it; an npm script's own words are checked where they are read.
    const problem = testFilesEntryProblem(entry);
    if (problem) invalidStackOperation(CODE, LOCATION, `${problem} (line ${line}: ${source})`, line);
    entries.push(entry);
    labels.push({ kind: "Files", label: match[1], line });
  }
  if (!entries.length && !shards.length && !lints.length) invalidStackOperation(CODE, LOCATION, "Declare an entry or exactly `- Nothing.`.");
  return { entries, shards, lints, labels };
}

/**
 * @param {string[]} lines the section's lines
 * @returns {{ label: string, patterns: string[], argv: string[] }[]} its `Files of` entries, in order
 */
const parseVibe64TestFilesLines = (lines) => parseTestFilesSection(lines).entries;

/**
 * The Verification commands with each sharded part's `shard` (`{ argument, max }`) from the section's `Shards of`
 * entries; a `Shards of` entry naming no Verification label is refused, naming its line.
 * @param {{ label: string, argv: string[] }[]} commands the Stack's Verification commands
 * @param {{ label: string, shard: { argument: string, max: number }, line: number }[]} shards
 */
function shardedVerification(commands, shards = []) {
  for (const { label, line } of shards) {
    if (!commands.some((command) => command.label === label)) {
      invalidStackOperation(CODE, LOCATION, `Shards of \`${label}\` names no Verification entry (line ${line}).`, line);
    }
  }
  return commands.map((command) => {
    const sharded = shards.find(({ label }) => label === command.label);
    return sharded ? { ...command, shard: sharded.shard } : command;
  });
}

/**
 * The section's `Lint of` entries, each naming a Verification entry's label; one naming none is refused, naming its line.
 * @param {{ label: string, argv: string[] }[]} commands the Stack's Verification commands
 * @param {{ label: string, argv: string[], line: number }[]} lints
 */
function verificationLints(commands, lints = []) {
  for (const { label, line } of lints) {
    if (!commands.some((command) => command.label === label)) {
      invalidStackOperation(CODE, LOCATION, `Lint of \`${label}\` names no Verification entry (line ${line}).`, line);
    }
  }
  return lints;
}

/**
 * Each entry whose label names no Verification entry, as a diagnostic naming its line: an entry serves a check the
 * Stack's Verification declares, so a label that names none is a mistake (a `Files of` one is otherwise never used, a
 * `Shards of` or `Lint of` one refused only when a run reads it). The Stack check reads the section with it, its grammar
 * refused as a parse refuses it.
 * @param {object} section Genesis's inspection of the section
 * @param {{ label: string }[]} commands the Stack's Verification commands
 * @returns {{ code: string, message: string, details: { path: string, line: number } }[]}
 */
function testFilesVerificationDiagnostics(section = {}, commands = []) {
  if (section.status !== "ready") return [];
  const declared = commands.map(({ label }) => label);
  const known = declared.length ? `Declared: ${declared.map((label) => `\`${label}\``).join(", ")}.` : "The Stack declares none.";
  return parseTestFilesSection(section.lines).labels.filter(({ label }) => !declared.includes(label))
    .map(({ kind, label, line }) => ({
      code: CODE,
      message: stackOperationSpecMessage(CODE, `${kind} of \`${label}\` names no Verification entry (line ${line}). ${known}`),
      details: { path: LOCATION, line }
    }));
}

function vibe64TestFilesInspection(section = {}) {
  const { entries, shards, lints } = section.status === "ready" ? parseTestFilesSection(section.lines)
    : { entries: [], shards: [], lints: [] };
  return {
    contract: VIBE64_TEST_FILES_CONTRACT,
    status: section.status === "blocked" ? "blocked" : entries.length || shards.length || lints.length ? "ready" : "unconfigured",
    entries,
    shards,
    lints,
    diagnostics: section.diagnostics || []
  };
}

export {
  TEST_FILES_ENTRY_FORMS, VIBE64_TEST_FILES_CONTRACT, VIBE64_TEST_FILES_SECTION,
  parseVibe64TestFilesLines, shardedVerification, testFilesVerificationDiagnostics, verificationLints,
  vibe64TestFilesInspection
};
