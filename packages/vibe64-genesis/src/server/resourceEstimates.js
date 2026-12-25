import { parseVibe64OutputsLines } from "./outputs.js";
import { parseVibe64WorkspaceSetupLines } from "./workspaceSetup.js";
import {
  assertMatchingStackInspections,
  invalidStackOperation,
  isExplicitlyEmptyStackSection,
  stackOperationHash
} from "./stackOperation.js";

const VIBE64_RESOURCE_ESTIMATES_CONTRACT = "vibe64.resource-estimates.v1";
const VIBE64_RESOURCE_ESTIMATES_SECTION = "Resource estimates";
const ERROR_CODE = "VIBE64_RESOURCE_ESTIMATES_INVALID";
const MIB = 1024 * 1024;
const MAX_ESTIMATE_MIB = 1024 * 1024;
const FIELDS = new Map([
  ["Startup typical MiB", "startupTypical"],
  ["Startup high MiB", "startupHigh"],
  ["Running typical MiB", "runningTypical"],
  ["Running high MiB", "runningHigh"],
  ["Typical MiB", "typical"],
  ["High MiB", "high"]
]);

function invalid(resourcePath, message, line) {
  invalidStackOperation(ERROR_CODE, resourcePath, message, line);
}

function memoryPair(fields, typicalKey, highKey, resourcePath, line) {
  const typicalBytes = fields.get(typicalKey);
  const highBytes = fields.get(highKey);
  const label = (key) => [...FIELDS].find(([, value]) => value === key)[0];
  for (const key of [typicalKey, highKey]) {
    if (fields.get(key) === undefined) {
      invalid(resourcePath, `${label(key)} is missing: each resource phase requires typical and high estimates.`, line);
    }
  }
  if (typicalBytes > highBytes) {
    invalid(
      resourcePath,
      `${label(typicalKey)} (${typicalBytes / MIB}) is greater than ${label(highKey)} (${highBytes / MIB}): typical must be no greater than high.`,
      line
    );
  }
  return { typicalBytes, highBytes };
}

/**
 * @param {string[]} lines the section's exact lines
 * @param {{ path?: string, targets?: object[] | null, hasWorkspaceSetup?: boolean | null }} [options] targets: the
 *   Stack's Outputs targets, which each Output estimate must name; hasWorkspaceSetup: whether the Stack declares
 *   Workspace setup steps. Null when that section can't be read (Genesis blocks it, or its own grammar refuses it: its
 *   own problem): the estimates are then read for their grammar alone, an Output's phases by its fields.
 */
function parseVibe64ResourceEstimatesLines(lines, options = {}) {
  const {
    path: resourcePath = "genesis/stack.md#Resource estimates",
    targets = [],
    hasWorkspaceSetup = false
  } = options;
  if (
    !Array.isArray(lines)
    || lines.length > 2048
    || lines.some((line) => typeof line !== "string")
    || Buffer.byteLength(lines.join("\n"), "utf8") > 64 * 1024
  ) {
    invalid(resourcePath, "Resource estimates must be exact Stack section lines within 64 KiB and 2048 lines.");
  }
  const result = { version: 1, outputs: [], workspaceSetup: null };
  if (isExplicitlyEmptyStackSection(lines)) return result;
  const targetById = targets ? new Map(targets.map((target) => [target.id, target])) : null;
  const seen = new Set();
  let current = null;

  function finish() {
    if (!current) return;
    const { targetId, fields, line } = current;
    // An Output whose target can't be read is interactive when its fields say so.
    const mode = current.mode || ([...fields.keys()].some((key) => /^(?:startup|running)/u.test(key)) ? "interactive" : "finite");
    if (mode === "interactive") {
      if (fields.has("typical") || fields.has("high")) {
        invalid(resourcePath, "Interactive outputs require separate Startup and Running estimates.", line);
      }
      result.outputs.push({
        targetId,
        mode,
        startup: memoryPair(fields, "startupTypical", "startupHigh", resourcePath, line),
        running: memoryPair(fields, "runningTypical", "runningHigh", resourcePath, line)
      });
      return;
    }
    if (fields.size !== 2 || !fields.has("typical") || !fields.has("high")) {
      invalid(resourcePath, "Finite outputs and Workspace setup require only Typical MiB and High MiB.", line);
    }
    const execution = memoryPair(fields, "typical", "high", resourcePath, line);
    if (targetId) result.outputs.push({ targetId, mode, execution });
    else result.workspaceSetup = execution;
  }

  for (let index = 0; index < lines.length; index += 1) {
    const source = lines[index].trim();
    const line = index + 1;
    if (!source) continue;
    const output = source.match(/^### Output `([a-z0-9]+(?:-[a-z0-9]+)*)`$/u);
    if (output || source === "### Workspace setup") {
      finish();
      const targetId = output?.[1] || "";
      const key = targetId ? `output:${targetId}` : "workspace-setup";
      if (seen.has(key)) invalid(resourcePath, "Resource estimates contains a duplicate operation.", line);
      seen.add(key);
      const target = targetById?.get(targetId);
      if (targetId && targetById && !["interactive", "finite"].includes(target?.mode)) {
        invalid(resourcePath, `Resource estimate references an undeclared output: ${targetId}.`, line);
      }
      if (!targetId && hasWorkspaceSetup === false) {
        invalid(resourcePath, "Resource estimate references undeclared Workspace setup steps.", line);
      }
      current = { targetId, mode: targetId ? target?.mode || "" : "setup", fields: new Map(), line };
      continue;
    }
    const field = source.match(/^- ([A-Za-z ]+): `([1-9][0-9]*)`$/u);
    const name = field && FIELDS.get(field[1]);
    if (!current || !name) {
      invalid(
        resourcePath,
        `Expected an Output or Workspace setup heading followed by positive integer MiB estimates: ${[...FIELDS.keys()].map((label) => `- ${label}: \`number\``).join("; ")}.`,
        line
      );
    }
    if (current.fields.has(name)) invalid(resourcePath, `Duplicate resource field: ${field[1]}.`, line);
    const mib = Number(field[2]);
    if (!Number.isSafeInteger(mib) || mib > MAX_ESTIMATE_MIB) {
      invalid(resourcePath, `Resource estimates must be between 1 and ${MAX_ESTIMATE_MIB} MiB.`, line);
    }
    current.fields.set(name, mib * MIB);
  }
  finish();
  if (seen.size === 0) invalid(resourcePath, "Resource estimates needs an operation or exactly `- Nothing.`.");
  return result;
}

/** What another section's reader gives, or null when that section's own grammar refuses it (its own problem). */
function readOrNull(read) {
  try {
    return read();
  } catch (error) {
    if (error?.name !== "Vibe64StackOperationError") throw error;
    return null;
  }
}

function vibe64ResourceEstimatesInspection({
  section = {},
  outputsSection = {},
  workspaceSetupSection = {}
} = {}) {
  // A mixed-source read is not a bad optional hint: retry the whole inspection.
  assertMatchingStackInspections(section, outputsSection, "Resource estimates and Outputs");
  assertMatchingStackInspections(section, workspaceSetupSection, "Resource estimates and Workspace setup");
  const diagnostics = [...(section.diagnostics || [])];
  let parsed = { version: 1, outputs: [], workspaceSetup: null };
  if (section.status === "ready" && diagnostics.length === 0) {
    try {
      // A section that does not read, whether Genesis blocks it or its own grammar refuses it, is its own problem, not
      // one that declares nothing: the estimates are then read for their grammar alone.
      const outputsStatus = outputsSection.status;
      const setupStatus = workspaceSetupSection.status;
      parsed = parseVibe64ResourceEstimatesLines(section.lines, {
        targets: outputsStatus === "blocked" ? null
          : outputsStatus === "ready" ? readOrNull(() => parseVibe64OutputsLines(outputsSection.lines).targets) : [],
        hasWorkspaceSetup: setupStatus === "blocked" ? null
          : setupStatus === "ready" && readOrNull(() => parseVibe64WorkspaceSetupLines(workspaceSetupSection.lines).length > 0)
      });
    } catch (error) {
      if (error?.name !== "Vibe64StackOperationError") throw error;
      diagnostics.push({
        code: ERROR_CODE,
        message: error.message,
        details: { ...error.details, causeCode: error.code }
      });
    }
  }
  const status = diagnostics.length > 0
    ? "invalid"
    : parsed.outputs.length > 0 || parsed.workspaceSetup ? "ready" : "unconfigured";
  return {
    contract: VIBE64_RESOURCE_ESTIMATES_CONTRACT,
    status,
    stackHash: section.stackHash,
    sectionHash: section.sectionHash || "",
    estimatesHash: status === "ready" ? stackOperationHash(parsed) : "",
    source: section.source || null,
    outputs: parsed.outputs,
    workspaceSetup: parsed.workspaceSetup,
    fallbackReason: status === "invalid" ? "invalid-estimates" : status === "unconfigured" ? "not-declared" : null,
    diagnostics
  };
}

export {
  FIELDS as VIBE64_RESOURCE_ESTIMATE_FIELDS,
  MAX_ESTIMATE_MIB as VIBE64_RESOURCE_ESTIMATE_MAX_MIB,
  VIBE64_RESOURCE_ESTIMATES_CONTRACT,
  VIBE64_RESOURCE_ESTIMATES_SECTION,
  parseVibe64ResourceEstimatesLines,
  vibe64ResourceEstimatesInspection
};
