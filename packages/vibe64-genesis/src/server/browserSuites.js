// The project's browser suites: each one's own command, in any language (`pytest tests/e2e`, `php artisan dusk`,
// `bundle exec rspec spec/system`, `npx playwright test`), and where it tests: on a declared test target, which Vibe64
// starts from the project's own Run command on its own data, or on the servers the suite starts itself. Vibe64 runs the
// command unchanged (`vibe64-helper playwright suite <id>`), so the same command passes on a laptop or in CI with no
// Vibe64 present; what Vibe64 adds around it (its unit, the test target, the base URL, the login state, the browsers)
// is in `vibe64-helper spec browser-tests`.
import {
  backtickedArguments, invalidStackOperation, isExplicitlyEmptyStackSection, oneLineText, processArguments,
  projectPath, runtimeArguments, unknownEntryMessage
} from "./stackOperation.js";
import { parseVibe64OutputsLines } from "./outputs.js";

const VIBE64_BROWSER_SUITES_SECTION = "Browser suites";
const VIBE64_BROWSER_SUITES_CONTRACT = "vibe64.browser-suites.v1";
const CODE = "VIBE64_BROWSER_SUITES_INVALID";
const LOCATION = "genesis/stack.md#Browser suites";
const SUITE_HEADING = /^### Suite `([^`\r\n]+)`:[ \t]+(.+)$/u;
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PLACEHOLDER = /\{[a-z][a-z0-9:-]*\}/u;
// The drivers a suite may need beside the browser, which only a host's browser runtime supplies: Vibe64 downloads none.
const BROWSER_SUITE_DRIVERS = Object.freeze(["chromedriver"]);
const BROWSER_SUITES_HEADING_FORM = "### Suite `id`: Label";
const BROWSER_SUITES_ENTRY_FORMS = Object.freeze([
  "- Runtimes: `runtime`...",
  "- Workdir: `path`",
  "- Run: `command` `argument`...",
  "- Target: `test-target-id`",
  "- Serves itself.",
  `- Driver: ${BROWSER_SUITE_DRIVERS.map((driver) => `\`${driver}\``).join(" or ")}`
]);
const WHERE = "needs exactly one of Target or `- Serves itself.`";

function invalid(message, line) {
  invalidStackOperation(CODE, LOCATION, message, line);
}

function setOnce(draft, field, value, line, label) {
  if (draft.seen.has(field)) invalid(`Duplicate ${label} entry in Browser suite ${draft.id}.`, line);
  draft.seen.add(field);
  draft[field] = value;
}

function oneValue(source, prefix, label, line) {
  return backtickedArguments(source.slice(prefix.length), CODE, LOCATION, label, line, { count: 1 })[0];
}

function parseSuiteLine(draft, source, line) {
  if (source.startsWith("- Runtimes: ")) {
    const runtimes = runtimeArguments(source.slice("- Runtimes: ".length), CODE, LOCATION, "Browser suite Runtimes", line);
    setOnce(draft, "runtimeRequirements", runtimes, line, "Runtimes");
  } else if (source.startsWith("- Workdir: ")) {
    const value = oneValue(source, "- Workdir: ", "Browser suite Workdir", line);
    const workdir = projectPath(value, CODE, LOCATION, "Browser suite Workdir", line);
    setOnce(draft, "workdir", workdir, line, "Workdir");
  } else if (source.startsWith("- Run: ")) {
    const argv = processArguments(source.slice("- Run: ".length), CODE, LOCATION, "Browser suite Run", line);
    if (argv.some((argument) => PLACEHOLDER.test(argument))) {
      invalid(`Browser suite ${draft.id}'s Run takes no placeholders: it is the project's own command, run unchanged. ` +
        "Vibe64 gives a suite on a test target its address in VIBE64_TEST_BASE_URL (and PLAYWRIGHT_BASE_URL, " +
        "PYTEST_BASE_URL), which the suite may read in place of its own.", line);
    }
    setOnce(draft, "argv", argv, line, "Run");
  } else if (source.startsWith("- Target: ")) {
    const target = oneValue(source, "- Target: ", "Browser suite Target", line);
    if (!ID_PATTERN.test(target)) invalid("Browser suite Target must be an output target id.", line);
    setOnce(draft, "target", target, line, "Target");
  } else if (source === "- Serves itself.") {
    setOnce(draft, "servesItself", true, line, "Serves itself");
  } else if (source.startsWith("- Driver: ")) {
    const driver = oneValue(source, "- Driver: ", "Browser suite Driver", line);
    if (!BROWSER_SUITE_DRIVERS.includes(driver)) {
      invalid(`Browser suite Driver must be ${BROWSER_SUITE_DRIVERS.map((value) => `\`${value}\``).join(" or ")}.`, line);
    }
    setOnce(draft, "driver", driver, line, "Driver");
  } else {
    invalid(unknownEntryMessage("Browser suite entry", source, BROWSER_SUITES_ENTRY_FORMS), line);
  }
}

// A suite on a target tests only a test server the project declares with its own data, never the person's Preview.
function isTestTarget(target = {}) {
  return target.mode === "interactive" && target.dataMode === "test" && target.presentation?.kind === "web";
}

function normalizeSuite(draft, targets) {
  if (!draft.argv) invalid(`Browser suite ${draft.id} needs one Run entry.`, draft.line);
  if (Boolean(draft.target) === Boolean(draft.servesItself)) invalid(`Browser suite ${draft.id} ${WHERE}.`, draft.line);
  if (draft.target && targets && !targets.some((target) => target.id === draft.target && isTestTarget(target))) {
    invalid(`Browser suite ${draft.id}'s Target ${draft.target} is not a declared web output target with ` +
      "`- Data: test`: a suite runs on a test server with its own data, never the person's development target. " +
      "Declare one in Outputs (vibe64-helper spec outputs), or let the suite serve itself.", draft.line);
  }
  return {
    id: draft.id,
    label: draft.label,
    workdir: draft.workdir,
    runtimeRequirements: draft.runtimeRequirements,
    argv: draft.argv,
    target: draft.target,
    servesItself: draft.servesItself,
    driver: draft.driver
  };
}

/**
 * The section's suites, in order.
 * @param {string[]} lines the section's exact lines
 * @param {{ targets?: object[] }} [options] targets: the Stack's Outputs targets, which each suite's Target must name as
 *   a web test-data target; without them only the grammar is read
 */
function parseVibe64BrowserSuitesLines(lines, { targets } = {}) {
  if (!Array.isArray(lines)) invalid("Expected exact Browser suites section lines.");
  if (isExplicitlyEmptyStackSection(lines)) return [];
  const suites = [];
  let draft = null;
  const finish = () => {
    if (draft) suites.push(normalizeSuite(draft, targets));
  };
  for (const [index, text] of lines.entries()) {
    const source = text.trim();
    if (!source) continue;
    const line = index + 1;
    const heading = source.match(SUITE_HEADING);
    if (heading) {
      finish();
      if (!ID_PATTERN.test(heading[1])) invalid("Browser suite id must use lowercase letters, digits, and single hyphens.", line);
      if (suites.some(({ id }) => id === heading[1])) invalid(`Browser suites contain a duplicate suite id: ${heading[1]}.`, line);
      draft = {
        id: heading[1],
        label: oneLineText(heading[2], CODE, LOCATION, "Browser suite label", line),
        workdir: ".",
        runtimeRequirements: [],
        argv: null,
        target: "",
        servesItself: false,
        driver: "",
        seen: new Set(),
        line
      };
      continue;
    }
    if (!draft) invalid(`## Browser suites must begin with a Suite heading: ${BROWSER_SUITES_HEADING_FORM}.`, line);
    if (source.startsWith("#")) {
      invalid(`Unknown Browser suite heading: ${source}. Use ${BROWSER_SUITES_HEADING_FORM}.`, line);
    }
    parseSuiteLine(draft, source, line);
  }
  finish();
  if (!suites.length) invalid("## Browser suites needs at least one Suite or exactly `- Nothing.`.");
  return suites;
}

/**
 * The Stack's browser suites, read against its Outputs (an Outputs section that does not read, whether Genesis blocked
 * it or its grammar refuses it, is its own problem, and its suites are then read for their grammar alone; a Stack with
 * no Outputs declares no target).
 * @param {{ section?: object, outputsSection?: object }} input Genesis's inspections of the two sections
 */
function vibe64BrowserSuitesInspection({ section = {}, outputsSection = {} } = {}) {
  let targets;
  if (outputsSection.status === "unconfigured") {
    targets = [];
  } else if (outputsSection.status === "ready") {
    try {
      targets = parseVibe64OutputsLines(outputsSection.lines).targets;
    } catch {
      targets = undefined;
    }
  }
  const suites = section.status === "ready" ? parseVibe64BrowserSuitesLines(section.lines, { targets }) : [];
  return {
    contract: VIBE64_BROWSER_SUITES_CONTRACT,
    status: section.status === "blocked" ? "blocked" : suites.length ? "ready" : "unconfigured",
    stackHash: section.stackHash,
    suites,
    diagnostics: section.diagnostics || []
  };
}

export {
  BROWSER_SUITE_DRIVERS,
  BROWSER_SUITES_ENTRY_FORMS,
  BROWSER_SUITES_HEADING_FORM,
  VIBE64_BROWSER_SUITES_CONTRACT,
  VIBE64_BROWSER_SUITES_SECTION,
  parseVibe64BrowserSuitesLines,
  vibe64BrowserSuitesInspection
};
