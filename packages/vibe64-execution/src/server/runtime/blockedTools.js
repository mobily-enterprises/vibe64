import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { openFileBeneath } from "../filesBeneath.js";
import { runtimePackRoot } from "./runtimePacks.js";

/**
 * Where a host's runtime guard records each tool it refuses, besides printing why: the guard-bin shim a command
 * reaches for a runtime it did not declare appends one line, `<tool>\t<Stack runtime>` (the runtime empty when no
 * Stack runtime provides the tool), to the file this variable names, when that is an existing regular file it may
 * write. A tool that hides what its child printed still leaves that line: node-gyp keeps only "find Python -
 * executable path is ''" of the guard's refusal, so a failed install read as a puzzling Python error.
 */
const BLOCKED_TOOLS_FILE_ENV = "VIBE64_BLOCKED_TOOLS_FILE";
const BLOCKED_TOOLS_RECORD_MAX_BYTES = 16 * 1024;
const BLOCKED_TOOLS_MAX = 8;
const BLOCKED_TOOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;
const STACK_RUNTIME_PATTERN = /^(?:[a-z0-9][a-z0-9-]{0,39})?$/u;

/**
 * The refused tools a record holds, each once, in the order they were refused; a malformed line is skipped.
 * @param {string} text
 * @returns {{ tool: string, runtime: string }[]}
 */
function parseBlockedTools(text = "") {
  const tools = new Map();
  for (const line of String(text).split("\n")) {
    const [tool = "", runtime = "", ...rest] = line.replace(/\r$/u, "").split("\t");
    if (rest.length || !BLOCKED_TOOL_PATTERN.test(tool) || !STACK_RUNTIME_PATTERN.test(runtime) || tools.has(tool)) continue;
    tools.set(tool, { tool, runtime });
    if (tools.size === BLOCKED_TOOLS_MAX) break;
  }
  return [...tools.values()];
}

/**
 * One line per refused tool, which ends the failed command's output. `declaration` is where the command's runtimes
 * are declared, when its caller knows (a Workspace setup step's `with` runtimes); Vibe64's own commands name none.
 * @param {{ tool: string, runtime: string }[]} blockedTools
 * @param {string} [declaration]
 */
function blockedToolsText(blockedTools = [], declaration = "") {
  return blockedTools.map(({ tool, runtime }) => {
    if (!runtime) return `Blocked by Vibe64: ${tool} is not available to this command.`;
    const needs = `Blocked by Vibe64: ${tool} needs the Stack runtime \`${runtime}\``;
    return declaration ? `${needs}; add it to ${declaration}.` : `${needs}.`;
  }).join("\n");
}

/**
 * A failed command's result with the tools the guard refused it: listed as `blockedTools`, and named at the end of
 * its stderr and output, where its caller shows a failure, whatever the tool that ran them did with their stderr.
 * @template {{ ok?: boolean, output?: string, outputEncoding?: string, stderr?: string }} Result
 * @param {Result} result
 * @param {{ tool: string, runtime: string }[]} blockedTools
 * @param {string} [declaration]
 * @returns {Result & { blockedTools?: { tool: string, runtime: string }[] }}
 */
function withBlockedTools(result, blockedTools = [], declaration = "") {
  if (!result || result.ok === true || !blockedTools.length) return result;
  if (result.outputEncoding === "base64") return { ...result, blockedTools };
  const text = blockedToolsText(blockedTools, declaration);
  const appended = (value = "") => [String(value || "").trimEnd(), text].filter(Boolean).join("\n");
  return { ...result, blockedTools, output: appended(result.output), stderr: appended(result.stderr) };
}

/**
 * A finite command's record of refused tools, while it runs: an empty file only the editor's own identity may write,
 * in the command's temporary folder (the session's own, or the editor's, which on a host with packs is also its
 * commands'). A host without packs has no guard, so it gets none, and a record that cannot be made leaves the command
 * as it was. A command running as another identity cannot write it, and keeps the guard's own message only; an
 * application's own command, inside its sandbox, cannot even see it, so it gets none.
 * @param {{ stagingAccount?: string, tempDirectory?: string }} request
 */
async function openBlockedToolsRecord({ stagingAccount = "", tempDirectory = "" } = {}) {
  if (!runtimePackRoot() || stagingAccount) return null;
  const folder = path.isAbsolute(tempDirectory) ? tempDirectory : os.tmpdir();
  const filePath = path.join(folder, `vibe64-blocked-tools-${randomUUID()}`);
  try {
    await (await open(filePath, "wx", 0o600)).close();
  } catch {
    return null;
  }
  return Object.freeze({
    path: filePath,
    /**
     * The result as the command's caller sees it: a failure names each tool the guard refused it.
     * @template {{ ok?: boolean }} Result
     * @param {Result} result @param {string} [declaration]
     */
    async annotate(result, declaration = "") {
      if (!result || result.ok === true) return result;
      let text = "";
      try {
        // The command can write its temporary folder: the record is read as itself, never through a link it left in
        // the record's place (filesBeneath, links: "none"); a refused record leaves the result as it was.
        const { handle } = await openFileBeneath(folder, path.basename(filePath), {
          links: "none",
          area: "the command's temporary folder"
        });
        try {
          const buffer = Buffer.alloc(BLOCKED_TOOLS_RECORD_MAX_BYTES);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          text = buffer.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
      } catch {
        return result;
      }
      return withBlockedTools(result, parseBlockedTools(text), declaration);
    },
    async close() {
      await unlink(filePath).catch(() => {});
    }
  });
}

export {
  BLOCKED_TOOLS_FILE_ENV,
  blockedToolsText,
  openBlockedToolsRecord,
  parseBlockedTools,
  withBlockedTools
};
