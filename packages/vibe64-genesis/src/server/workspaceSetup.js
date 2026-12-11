import { access } from "node:fs/promises";
import path from "node:path";

import {
  backtickedArguments,
  invalidStackOperation,
  isExplicitlyEmptyStackSection,
  isProjectGlob,
  oneLineText,
  stackCommand,
  stackOperationHash,
  uniqueSorted
} from "./stackOperation.js";

const VIBE64_WORKSPACE_SETUP_CONTRACT = "vibe64.workspace-setup.v1";
const VIBE64_WORKSPACE_SETUP_SECTION = "Workspace setup";
const ERROR_CODE = "VIBE64_WORKSPACE_SETUP_INVALID";
const WORKSPACE_SETUP_ENTRY_FORM = "- Prepare [database] `label` [from `path`...] with `runtime` [in `workdir`] [when|if `path` exists]: `command` `argument`...";
// `Prepare database` marks a step that prepares development's database (its migrations or seed data). A session runs it
// with the other steps; Staging never does, since Staging's database is its `## Staging data`'s and its Deployment's
// Migrate's.
const PREPARE_LINE = /^- Prepare (database )?`([^`\r\n]+)` (.+)$/u;
// The files a step reads, before its runtimes: from `package.json` `package-lock.json` with ...
const INPUTS_CLAUSE = /^from ((?:`[^`\r\n]+`[ \t]+)+)(with .+)$/u;

// A connected repository's file a step reads, named where the session keeps its copy, beside its source:
// ../connected/<name>/<glob>, <name> being the copy's folder (the repository's name, in lower case).
const CONNECTED_INPUT = /^\.\.\/connected\/([a-z0-9._-]+)\/(.+)$/u;

function invalid(setupPath, message, line, details = {}) {
  invalidStackOperation(ERROR_CODE, setupPath, message, line, details);
}

/**
 * The connected copy and the glob within it that a step's input names, or null for one of the project's own files.
 * @param {string} input
 * @returns {{ name: string, glob: string } | null}
 */
function connectedSetupInput(input) {
  const match = String(input).match(CONNECTED_INPUT);
  return match && ![".", ".."].includes(match[1]) ? { name: match[1], glob: match[2] } : null;
}

/** A step's `from` files, each named once: project globs, or a connected repository's beside the source. */
function setupInputs(source, setupPath, line) {
  const values = backtickedArguments(source, ERROR_CODE, setupPath, "Workspace setup inputs", line);
  if (values.some((value) => !isProjectGlob(connectedSetupInput(value)?.glob ?? value))) {
    invalid(setupPath, "Workspace setup inputs must be canonical project-relative globs using only * and ** wildcards, "
      + "or a connected repository's beside the source, `../connected/<name>/<glob>`.", line);
  }
  if (new Set(values).size !== values.length) invalid(setupPath, "Workspace setup inputs must name each path once.", line);
  return values;
}

function parseVibe64WorkspaceSetupLines(lines, options = {}) {
  const {
    path: setupPath = "genesis/stack.md#Workspace setup"
  } = options;
  if (!Array.isArray(lines)) {
    invalid(setupPath, "Workspace setup must be supplied as exact Stack section lines.");
  }
  if (isExplicitlyEmptyStackSection(lines)) return [];

  const steps = [];
  for (let index = 0; index < lines.length; index += 1) {
    const source = lines[index].trim();
    if (!source) continue;
    const line = index + 1;
    const entry = source.match(PREPARE_LINE);
    const inputs = entry?.[3].match(INPUTS_CLAUSE);
    if (!entry || (entry[3].startsWith("from ") && !inputs)) {
      invalid(
        setupPath,
        `Every Workspace setup entry must use: ${WORKSPACE_SETUP_ENTRY_FORM}`,
        line,
        { observed: source }
      );
    }

    steps.push({
      label: oneLineText(entry[2], ERROR_CODE, setupPath, "Workspace setup step label", line),
      ...(entry[1] ? { database: true } : {}),
      ...(inputs ? { inputs: setupInputs(inputs[1].trimEnd(), setupPath, line) } : {}),
      ...stackCommand(inputs ? inputs[2] : entry[3], ERROR_CODE, setupPath, "Workspace setup", line, {
        form: WORKSPACE_SETUP_ENTRY_FORM,
        observed: source
      })
    });
  }
  if (steps.length === 0) {
    invalid(setupPath, "## Workspace setup needs at least one Prepare entry or exactly `- Nothing.`.");
  }
  return steps;
}

async function pathExists(projectRoot, relativePath) {
  try {
    await access(path.join(projectRoot, relativePath));
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) return false;
    throw error;
  }
}

async function vibe64WorkspaceSetupInspection({ projectRoot, section = {} } = {}) {
  const diagnostics = [...(section.diagnostics || [])];
  let steps = [];
  if (section.status === "ready") steps = parseVibe64WorkspaceSetupLines(section.lines);
  const applicableSteps = [];
  const waitingFor = [];
  const root = path.resolve(projectRoot);
  if (diagnostics.length === 0) {
    for (const step of steps) {
      if (!step.condition || await pathExists(root, step.condition.pathExists)) {
        applicableSteps.push(step);
        continue;
      }
      if (step.condition.onMissing === "wait") waitingFor.push(step.condition.pathExists);
    }
  }
  if (waitingFor.length > 0) {
    const paths = uniqueSorted(waitingFor);
    diagnostics.push({
      code: "VIBE64_WORKSPACE_SETUP_WAITING",
      message: `Workspace setup is waiting for project ${paths.length === 1 ? "path" : "paths"}: ${paths.join(", ")}.`,
      details: { paths }
    });
  }
  const waiting = diagnostics.some(({ code }) => code === "VIBE64_WORKSPACE_SETUP_WAITING");
  const blocked = diagnostics.some(({ code }) => code !== "VIBE64_WORKSPACE_SETUP_WAITING");
  let status = "unconfigured";
  if (blocked) status = "blocked";
  else if (!waiting && applicableSteps.length > 0) status = "ready";
  const normalizedSteps = applicableSteps.map(({ condition: _condition, ...step }) => step);
  const recipe = { version: 1, steps: normalizedSteps };
  return {
    contract: VIBE64_WORKSPACE_SETUP_CONTRACT,
    status,
    stackHash: section.stackHash,
    recipeHash: status === "ready" ? stackOperationHash(recipe) : "",
    components: [...(section.components || [])],
    source: section.source || null,
    runtimeRequirements: uniqueSorted(
      normalizedSteps.flatMap((step) => step.runtimeRequirements)
    ),
    steps: normalizedSteps,
    diagnostics
  };
}

export {
  WORKSPACE_SETUP_ENTRY_FORM,
  connectedSetupInput,
  VIBE64_WORKSPACE_SETUP_CONTRACT,
  VIBE64_WORKSPACE_SETUP_SECTION,
  parseVibe64WorkspaceSetupLines,
  vibe64WorkspaceSetupInspection
};
