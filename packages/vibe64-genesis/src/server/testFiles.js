import { backtickedArguments, invalidStackOperation, isExplicitlyEmptyStackSection, processArguments } from "./stackOperation.js";

/**
 * `## Test files`: for a check the Stack's `## Verification` declares, the runner's own command that runs only the files
 * it is given (they go after it), where the Verification command can't take files itself: a script that names its own
 * (`node --test tests/*.test.js`), a custom script, or a runner behind make. Without an entry a check's files go after
 * its Verification command. It is the runner's normal command line, as on a laptop or in CI: nothing in it needs Vibe64.
 * How each runner lists the files before they run is Vibe64's own knowledge (testFileRunners.js), or, for a runner of the
 * project's own, the entry's `listed with` options: given them and the files, it prints the files it would run, one per
 * line, then `Total: N file(s)`, running no test, as `jskit test --list` does.
 */

const VIBE64_TEST_FILES_SECTION = "Test files";
const VIBE64_TEST_FILES_CONTRACT = "vibe64.test-files.v1";
const CODE = "VIBE64_TEST_FILES_INVALID";
const LOCATION = "genesis/stack.md#Test files";
const TEST_FILES_ENTRY_FORMS = Object.freeze([
  "- Files of `verification-label`: `command` `argument`...",
  "- Files of `verification-label`, listed with `--option`...: `command` `argument`..."
]);

/**
 * @param {string[]} lines the section's lines
 * @returns {{ label: string, argv: string[], listWith?: string[] }[]}
 */
function parseVibe64TestFilesLines(lines) {
  if (!Array.isArray(lines)) invalidStackOperation(CODE, LOCATION, "Expected exact Test files section lines.");
  if (isExplicitlyEmptyStackSection(lines)) return [];
  const entries = [];
  for (const [index, text] of lines.entries()) {
    const source = text.trim();
    if (!source) continue;
    const line = index + 1;
    const match = source.match(/^- Files of `([^`\r\n]+)`(?:, listed with ((?:`[^`\r\n]+`[ \t]*)+))?:[ \t]+(.+)$/u);
    if (!match) invalidStackOperation(CODE, LOCATION, `Use: ${TEST_FILES_ENTRY_FORMS.join(" or ")}`, line);
    if (entries.some(({ label }) => label === match[1])) invalidStackOperation(CODE, LOCATION, "Duplicate Verification label.", line);
    const listWith = match[2] ? backtickedArguments(match[2].trim(), CODE, LOCATION, "Listed with", line) : null;
    if (listWith?.some((value) => !value.startsWith("-"))) {
      invalidStackOperation(CODE, LOCATION, "Listed with takes the runner's own listing options, each starting with -.", line);
    }
    entries.push({
      label: match[1],
      argv: processArguments(match[3], CODE, LOCATION, "A Test files command", line),
      ...(listWith ? { listWith } : {})
    });
  }
  if (!entries.length) invalidStackOperation(CODE, LOCATION, "Declare an entry or exactly `- Nothing.`.");
  return entries;
}

function vibe64TestFilesInspection(section = {}) {
  const entries = section.status === "ready" ? parseVibe64TestFilesLines(section.lines) : [];
  return {
    contract: VIBE64_TEST_FILES_CONTRACT,
    status: section.status === "blocked" ? "blocked" : entries.length ? "ready" : "unconfigured",
    entries,
    diagnostics: section.diagnostics || []
  };
}

export {
  TEST_FILES_ENTRY_FORMS, VIBE64_TEST_FILES_CONTRACT, VIBE64_TEST_FILES_SECTION,
  parseVibe64TestFilesLines, vibe64TestFilesInspection
};
