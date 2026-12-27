import {
  backtickedArguments, invalidStackOperation, isExplicitlyEmptyStackSection, processArguments, stackOperationSpecMessage
} from "./stackOperation.js";
import { SEVERAL, severalRunnersProblem } from "./testFileResults.js";

/**
 * `## Test files`: for a check the Stack's `## Verification` declares, the runner's own command that runs only the files
 * it is given (they go after it), where the Verification command can't take files itself: a script that names its own
 * (`node --test tests/*.test.js`), a custom script, or a runner behind make. Without an entry a check's files go after
 * its Verification command. It is the runner's normal command line, as on a laptop or in CI: nothing in it needs Vibe64.
 * How each runner lists the files before they run is Vibe64's own knowledge (testFileRunners.js), or, for a runner of the
 * project's own, the entry's `listed with` options: given them and the files, it prints the files it would run, one per
 * line, then `Total: N file(s)`, running no test, as `jskit test --list` does. Its `results like` names the runner of
 * Vibe64's table whose per-test report it prints and whose report options it hands on (`jskit test`, whose options a
 * wrapper passes to it), or several (`jskit test` `vitest`, a runner of the project's own that runs each file with its
 * own runner, each runner's report options handed on and each report read by its own reader): a plan item's or a fix's
 * run of its files reads which tests ran from that report
 * (testFileResults.js). Without it, Vibe64 can't tell which tests such a runner ran: those runs are judged by its exit,
 * as a runner Vibe64 reads no report of is, and their verdict says so.
 *
 * A `Shards of` entry splits a Verification part a whole run runs into shards, one check each: the runner's own argument
 * that runs one shard (`--shard={k}/{n}`), and the most shards it may be split into. Genesis owns `## Verification`'s
 * grammar, so the part's sharding is declared here, in Vibe64's section, by its Verification label.
 *
 * A `Lint of` entry names the linter command a Verification part runs among its others (a combined part, JSKIT's
 * `jskit verify`: lint, Genesis's check, the suites), so a check of that command, then `--` and files, lints exactly
 * those (testFileRunners.js's namedFilesPlan, given `lint`), while the part's whole run stays a whole run (23 Dec 2026,
 * the operator's choice for the owner: a Stack whose lint runs inside a combined part had no lint part to give files to).
 */

const VIBE64_TEST_FILES_SECTION = "Test files";
const VIBE64_TEST_FILES_CONTRACT = "vibe64.test-files.v1";
const CODE = "VIBE64_TEST_FILES_INVALID";
const LOCATION = "genesis/stack.md#Test files";
const TEST_FILES_ENTRY_FORMS = Object.freeze([
  "- Files of `verification-label`: `command` `argument`...",
  "- Files of `verification-label`, listed with `--option`...: `command` `argument`...",
  "- Shards of `verification-label`: sharded `--option={k}/{n}` up to <max>",
  "- Lint of `verification-label`: `command` `argument`...",
  "- Files of `verification-label`, listed with `--option`..., results like `runner`...: `command` `argument`..."
]);
const SHARD_ENTRY = /^- Shards of `([^`\r\n]+)`:[ \t]+sharded[ \t]+`([^`\r\n]+)`[ \t]+up to[ \t]+([1-9]\d*)$/u;

/** A `Shards of` entry's argument and maximum, refused naming its line unless the argument fills `{k}` and `{n}` once each. */
function shardEntry(source, line) {
  const match = source.match(SHARD_ENTRY);
  if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS[2]} (line ${line}: ${source})`, line);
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

/** A `Lint of` entry's label and command, refused naming its line unless it is the form. */
function lintEntry(source, line) {
  const match = source.match(/^- Lint of `([^`\r\n]+)`:[ \t]+(.+)$/u);
  if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS[3]} (line ${line}: ${source})`, line);
  return { label: match[1], argv: processArguments(match[2], CODE, LOCATION, "A Lint of command", line), line };
}

/**
 * @param {string[]} lines the section's lines
 * @returns {{ entries: { label: string, argv: string[], listWith?: string[], resultsLike?: string }[],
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
    const match = source.match(/^- Files of `([^`\r\n]+)`(?:, listed with ((?:`[^`\r\n]+`[ \t]*)+?))?(?:,? results like ((?:`[^`\r\n]+`[ \t]*)+?))?:[ \t]+(.+)$/u);
    if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS.join(" or ")}`, line);
    if (entries.some(({ label }) => label === match[1])) invalidStackOperation(CODE, LOCATION, "Duplicate Verification label.", line);
    const listWith = match[2] ? backtickedArguments(match[2].trim(), CODE, LOCATION, "Listed with", line) : null;
    if (listWith?.some((value) => !value.startsWith("-"))) {
      invalidStackOperation(CODE, LOCATION, "Listed with takes the runner's own listing options, each starting with -.", line);
    }
    const runners = match[3] ? backtickedArguments(match[3].trim(), CODE, LOCATION, "Results like", line) : [];
    // Several runners are one name, ` + ` between them (testFileResults.js resultsReader): each reads its own report.
    const resultsLike = runners.length ? runners.join(SEVERAL) : null;
    if (resultsLike && !listWith) invalidStackOperation(CODE, LOCATION, "Results like belongs to a runner of the project's own: one listed with its options.", line);
    const problem = resultsLike && severalRunnersProblem(runners);
    if (problem) invalidStackOperation(CODE, LOCATION, problem, line);
    entries.push({
      label: match[1],
      argv: processArguments(match[4], CODE, LOCATION, "A Test files command", line),
      ...(listWith ? { listWith } : {}),
      ...(resultsLike ? { resultsLike } : {})
    });
    labels.push({ kind: "Files", label: match[1], line });
  }
  if (!entries.length && !shards.length && !lints.length) invalidStackOperation(CODE, LOCATION, "Declare an entry or exactly `- Nothing.`.");
  return { entries, shards, lints, labels };
}

/**
 * @param {string[]} lines the section's lines
 * @returns {{ label: string, argv: string[], listWith?: string[], resultsLike?: string }[]} its `Files of` entries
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
