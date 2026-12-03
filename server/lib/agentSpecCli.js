// `vibe64 spec [<name>]`: prints the exact Vibe64-owned contracts that coding
// agents implement. Each spec lives with its owning package; the root app is the
// only place that may depend on all of them. `vibe64 spec --check [<folder>]`
// checks a project's Stack against them: every Vibe64-owned section read with its
// grammar (the Stack check, @local/vibe64-genesis's stackSectionCheck.js).
import { access, readFile } from "node:fs/promises";
import path from "node:path";

import { VIBE64_GENESIS_AGENT_SPECS } from "@local/vibe64-genesis/server/agentSpecs";
import { VIBE64_SOURCE_EDITOR_AGENT_SPECS } from "@local/vibe64-source-editor/server/agentSpecs";
import { VIBE64_TERMINALS_AGENT_SPECS } from "@local/vibe64-terminals/server/agentSpecs";

const VIBE64_AGENT_SPECS = Object.freeze([
  ...VIBE64_GENESIS_AGENT_SPECS,
  ...VIBE64_TERMINALS_AGENT_SPECS,
  ...VIBE64_SOURCE_EDITOR_AGENT_SPECS,
  {
    name: "training-content",
    title: "Teaching content format for vibe64 training validate and bundle",
    text: () => readFile(new URL("../../docs/training-content.md", import.meta.url), "utf8")
  }
]);

function agentSpecList() {
  const width = Math.max(...VIBE64_AGENT_SPECS.map(({ name }) => name.length));
  return [
    "Usage: vibe64 spec <name>",
    "       vibe64 spec --check [<project folder>]   check the Stack's Vibe64 sections against these contracts",
    "",
    "Vibe64-owned contracts:",
    ...VIBE64_AGENT_SPECS.map(({ name, title }) => `  ${name.padEnd(width)}  ${title}`)
  ].join("\n");
}

/** The project folder holding genesis/stack.md: the folder given, or the nearest one at or above cwd. */
async function stackProjectRoot(folder, cwd) {
  const start = path.resolve(cwd, folder || ".");
  for (let current = start; ; current = path.dirname(current)) {
    if (await access(path.join(current, "genesis", "stack.md")).then(() => true, () => false)) return current;
    if (folder || path.dirname(current) === current) return null;
  }
}

/**
 * The Stack check: exit 0 when every Vibe64 section reads with its grammar, 1 with each problem otherwise.
 * @param {string[]} args [<project folder>]
 */
async function runStackCheck(args, { cwd, write, writeError }) {
  if (args.length > 1) {
    writeError("Usage: vibe64 spec --check [<project folder>]");
    return 2;
  }
  const projectRoot = await stackProjectRoot(args[0], cwd);
  if (!projectRoot) {
    writeError(`No genesis/stack.md ${args[0] ? `in ${args[0]}` : "here or in a folder above"}: run the check in a project.`);
    return 2;
  }
  const { checkVibe64StackSections, genesisProjectFileDiagnostic, genesisProjectFileUnreadable, vibe64StackSectionProblemText } =
    await import("@local/vibe64-genesis/server");
  let checked;
  try {
    checked = await checkVibe64StackSections({ projectRoot });
  } catch (error) {
    if (!genesisProjectFileUnreadable(error)) throw error;
    writeError(`Stack check: Genesis cannot read the Stack. ${genesisProjectFileDiagnostic(error)}`);
    return 1;
  }
  const { problems, sections } = checked;
  if (problems.length === 0) {
    write(`Stack check: every Vibe64 section of the Stack reads with its grammar (${sections.join(", ")}).`);
    return 0;
  }
  writeError([
    `Stack check: ${problems.length} ${problems.length === 1 ? "problem" : "problems"} in the Stack's Vibe64 sections. `
      + "Vibe64 refuses the step that reads a section until it is fixed.",
    ...problems.map((problem) => `\n${vibe64StackSectionProblemText(problem)}`)
  ].join("\n"));
  return 1;
}

async function runAgentSpecCli(args = [], {
  cwd = process.cwd(),
  write = (text) => process.stdout.write(`${text.trimEnd()}\n`),
  writeError = (text) => process.stderr.write(`${text.trimEnd()}\n`)
} = {}) {
  const [name] = args;
  if (name === "--check") return runStackCheck(args.slice(1), { cwd, write, writeError });
  if (!name || name === "--help" || name === "-h") {
    write(agentSpecList());
    return 0;
  }
  const spec = args.length === 1 && VIBE64_AGENT_SPECS.find((entry) => entry.name === name);
  if (!spec) {
    writeError(`Unknown Vibe64 spec: ${args.join(" ")}.\n\n${agentSpecList()}`);
    return 2;
  }
  write(await spec.text());
  return 0;
}

const __testables = Object.freeze({ VIBE64_AGENT_SPECS });

export { runAgentSpecCli, __testables };
