// The Stack check: every Vibe64-owned Stack section read at once with the grammar Vibe64 reads it with. Genesis carries
// these sections as opaque text, so its own check never reads them, and each is otherwise read only by the step that
// uses it: a bad Deployment entry waits unnoticed until Staging, Production or a test machine's container refuses it.
// `vibe64 spec --check` (vibe64-helper spec --check in a session) and Vibe64's own verify run this check, where a
// person or agent checks the Stack.
import { VIBE64_APPLICATION_DEPLOYMENT_SECTION, vibe64DeploymentInspection } from "./applicationDeployment.js";
import { VIBE64_ARCHITECTURE_INSPECTION_SECTION, vibe64ArchitectureInspection } from "./architectureInspection.js";
import { VIBE64_ARCHITECTURE_LAYOUT_SECTION, vibe64ArchitectureLayout } from "./architectureLayout.js";
import { VIBE64_BROWSER_SUITES_SECTION, vibe64BrowserSuitesInspection } from "./browserSuites.js";
import { VIBE64_CONNECTED_DEVELOPMENT_SECTION, vibe64ConnectedDevelopmentInspection } from "./connectedDevelopment.js";
import { VIBE64_INTEGRATION_SETUP_SECTION, vibe64IntegrationSetupInspection } from "./integrationSetup.js";
import { VIBE64_OUTPUTS_SECTION, vibe64OutputsInspection } from "./outputs.js";
import { VIBE64_PACKAGING_SECTION, vibe64PackagingInspection } from "./packaging.js";
import { GENESIS_STACK_PATH } from "./projectContractAttention.js";
import { VIBE64_PROJECT_SERVICES_SECTION, vibe64ProjectServicesInspection } from "./projectServices.js";
import { VIBE64_RESOURCE_ESTIMATES_SECTION, vibe64ResourceEstimatesInspection } from "./resourceEstimates.js";
import { VIBE64_STAGING_DATA_SECTION, vibe64StagingDataInspection } from "./stagingData.js";
import { VIBE64_TEST_FILES_SECTION, testFilesVerificationDiagnostics } from "./testFiles.js";
import { VIBE64_WORKSPACE_SETUP_SECTION, parseVibe64WorkspaceSetupLines } from "./workspaceSetup.js";

// Each section's strict reader, given its Genesis section, the Stack's environment, every checked section by name and
// the Stack's Verification commands.
// Only the grammar is checked: what the environment lacks now (a missing resource) and what the source lacks now (a
// Workspace setup step waiting for a path) are not Stack problems.
const VIBE64_STACK_SECTION_READERS = Object.freeze({
  [VIBE64_ARCHITECTURE_INSPECTION_SECTION]: ({ section }) => vibe64ArchitectureInspection(section),
  [VIBE64_ARCHITECTURE_LAYOUT_SECTION]: ({ section }) => vibe64ArchitectureLayout(section),
  [VIBE64_BROWSER_SUITES_SECTION]: ({ section, byName }) => vibe64BrowserSuitesInspection({
    section,
    outputsSection: byName.get(VIBE64_OUTPUTS_SECTION)
  }),
  [VIBE64_CONNECTED_DEVELOPMENT_SECTION]: ({ section }) => vibe64ConnectedDevelopmentInspection(section),
  [VIBE64_APPLICATION_DEPLOYMENT_SECTION]: ({ section, environment }) => vibe64DeploymentInspection({ environment, section }),
  [VIBE64_INTEGRATION_SETUP_SECTION]: ({ section }) => vibe64IntegrationSetupInspection({ section }),
  [VIBE64_OUTPUTS_SECTION]: ({ section, environment }) => vibe64OutputsInspection({ environment, section }),
  [VIBE64_PACKAGING_SECTION]: ({ section, environment }) => vibe64PackagingInspection({ environment, section }),
  [VIBE64_PROJECT_SERVICES_SECTION]: ({ section }) => vibe64ProjectServicesInspection(section),
  [VIBE64_RESOURCE_ESTIMATES_SECTION]: ({ section, byName }) => vibe64ResourceEstimatesInspection({
    section,
    outputsSection: byName.get(VIBE64_OUTPUTS_SECTION),
    workspaceSetupSection: byName.get(VIBE64_WORKSPACE_SETUP_SECTION)
  }),
  [VIBE64_STAGING_DATA_SECTION]: ({ section, environment }) => vibe64StagingDataInspection({ environment, section }),
  [VIBE64_TEST_FILES_SECTION]: ({ section, verification }) => ({
    diagnostics: testFilesVerificationDiagnostics(section, verification)
  }),
  [VIBE64_WORKSPACE_SETUP_SECTION]: ({ section }) => {
    if (section.status === "ready") parseVibe64WorkspaceSetupLines(section.lines);
    return {};
  }
});
// The sections the check reads, in the order it reports them.
const VIBE64_CHECKED_STACK_SECTIONS = Object.freeze(Object.keys(VIBE64_STACK_SECTION_READERS).sort());
// A grammar refusal a reader returns rather than throws (Resource estimates keeps its own as a diagnostic).
const GRAMMAR_CODE = /^VIBE64_[A-Z_]+_INVALID$/u;

/**
 * Where a project section's line is in genesis/stack.md: Genesis drops the blank lines after the heading, so the
 * section's first line is the first non-blank line below `## <name>`. Null when the file does not show that line there.
 * @param {string[]} fileLines @param {string} name @param {string[]} sectionLines @param {number} line 1-based, in the section
 */
function stackFileLine(fileLines, name, sectionLines, line) {
  const heading = fileLines.findIndex((text) => text.trimEnd() === `## ${name}`);
  if (heading < 0 || !Number.isSafeInteger(line) || line < 1) return null;
  let first = heading + 1;
  while (first < fileLines.length && !fileLines[first].trim()) first += 1;
  const index = first + line - 1;
  return fileLines[index]?.trim() === String(sectionLines[line - 1] ?? "").trim() ? index + 1 : null;
}

/**
 * Every problem in the checked sections, each with where it is and the grammar's own message, which names the
 * allowed entries and the spec to read.
 * @param {{ sections: object[], environment: object, stackText?: string, verification?: { label: string }[] }} input
 *   sections: Genesis's inspections of VIBE64_CHECKED_STACK_SECTIONS, in that order; stackText: genesis/stack.md as
 *   read with them; verification: the Stack's Verification commands, which Test files labels name
 * @returns {{ section: string, source: string | null, file: string, line: number | null, sectionLine: number | null,
 *   entry: string, code: string, message: string }[]}
 */
function vibe64StackSectionProblems({ sections, environment, stackText = "", verification = [] }) {
  const byName = new Map(sections.map((section) => [section.name, section]));
  const fileLines = String(stackText).split("\n");
  const problems = [];
  const seen = new Set();
  const add = (name, { code, message, details = {} }) => {
    // A reader's message names its own section's path (`genesis/stack.md#Outputs`), even read through another's.
    const named = String(details.path || "").split("#")[1] || "";
    const sectionName = VIBE64_CHECKED_STACK_SECTIONS.find((candidate) => named.startsWith(candidate)) || name;
    const section = byName.get(sectionName) || {};
    const sectionLine = Number.isSafeInteger(details.line) ? details.line : null;
    const key = `${sectionName}\0${sectionLine}\0${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    const fromProject = section.source === "project";
    problems.push({
      section: sectionName,
      source: section.source || null,
      file: fromProject ? GENESIS_STACK_PATH : "",
      line: fromProject && sectionLine ? stackFileLine(fileLines, sectionName, section.lines || [], sectionLine) : null,
      sectionLine,
      entry: sectionLine ? String(section.lines?.[sectionLine - 1] ?? "").trim() : "",
      // A reader that refuses another section's entry keeps that section's own code as its cause.
      code: String(details.causeCode || code || ""),
      message: String(message)
    });
  };
  for (const name of VIBE64_CHECKED_STACK_SECTIONS) {
    const section = byName.get(name);
    if (!section) throw new Error(`The Stack check was not given the ${name} section.`);
    // Genesis could not compose the section (competing proposals): its own message says what to decide.
    if (section.diagnostics?.length) {
      for (const diagnostic of section.diagnostics) add(name, diagnostic);
      continue;
    }
    try {
      const read = VIBE64_STACK_SECTION_READERS[name]({ section, environment, byName, verification });
      for (const diagnostic of read.diagnostics || []) {
        if (GRAMMAR_CODE.test(diagnostic.code)) add(name, diagnostic);
      }
    } catch (error) {
      if (error?.name !== "Vibe64StackOperationError") throw error;
      add(name, error);
    }
  }
  return problems;
}

/**
 * One problem as the check prints it: where, the entry, then the grammar's message.
 * @param {ReturnType<typeof vibe64StackSectionProblems>[number]} problem
 */
function vibe64StackSectionProblemText({ section, source, file, line, sectionLine, entry, message }) {
  const lineText = line ? `:${line}` : sectionLine ? ` (line ${sectionLine} of the section)` : "";
  const where = file
    ? `${file}${lineText}, ## ${section}`
    : `## ${section}${lineText}, from the Stack piece ${String(source || "").replace(/^component:/u, "") || "that proposes it"}`;
  return `${where}${entry ? `: ${entry}` : ""}\n  ${message.replaceAll("\n", "\n  ")}`;
}

export { VIBE64_CHECKED_STACK_SECTIONS, vibe64StackSectionProblemText, vibe64StackSectionProblems };
