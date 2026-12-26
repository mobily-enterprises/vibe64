// Reads recorded as they happen. Each engine's own hook hands the session's control every Read and shell command with
// what it returned: Claude Code's and Codex's PostToolUse (agentSessionCommandHook.js) and OpenCode's
// tool.execute.after (opencodeSessionEnvironmentPlugin.js), at `/agent-session-command/read-hook`. That is each engine's
// documented interface, never its private transcript format, and it covers helper agents as the main agent. The editor
// checks the lines against the file at that moment and appends what they prove to the session's read log, beside the
// coverage index (`hook-reads.jsonl`), which readCoverage.js reads as it reads transcripts. Transcripts stay read too
// (readCoverageReads.js): history from before the hooks, and output too large for the model to have seen whole, which
// only a transcript shows as the model got it. An event's files and folders are the session's AI's to name, so each is
// looked at only inside the session's source and its connected copies (coveragePlaces.js).
import { appendFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { coveragePlaces } from "./coveragePlaces.js";
import { eachLine, readToolLines, returnedRange, shellReads } from "./readCoverageReads.js";
import { text } from "../../shared/metadataValues.js";

const HOOK_LOG = "hook-reads.jsonl";
const ENGINE_NAMES = Object.freeze({ claude: "Claude Code", codex: "Codex", opencode: "OpenCode" });
// Output longer than an engine shows the model whole is left to the transcript, which holds what the model got:
// Claude Code saves a Bash output over 30,000 characters and shows a preview; Codex shows at most 10 KiB and 256 lines.
const SHOWN_WHOLE = Object.freeze({ claude: { characters: 30_000 }, codex: { characters: 10 * 1024, lines: 256 } });
// Claude Code's and Codex's PreToolUse hook runs every command through the session's wrapper (agentSessionCommandHook.js),
// a subagent's naming its agent first (VIBE64_AGENT_ID=<id>, for the repeated-command count only).
const WRAPPED = /^((?:VIBE64_AGENT_ID=[A-Za-z0-9_-]{1,64} )?)"\$VIBE64_WRAPPER" '([\s\S]*)'$/u;
const OPENCODE_LINE = /^(\d+): (.*)$/u;

/** A command as the agent wrote it, without the wrapper Vibe64's PreToolUse hook put around it. @param {string} command */
function ordinaryCommand(command) {
  let current = text(command);
  for (let wrapped = WRAPPED.exec(current); wrapped; wrapped = WRAPPED.exec(current)) {
    const inner = wrapped[2].replaceAll(`'"'"'`, "'");
    if (`${wrapped[1]}"$VIBE64_WRAPPER" '${inner.replaceAll("'", `'"'"'`)}'` !== current) break;
    current = inner;
  }
  return current;
}

/** Whether an engine showed the model this output whole. */
function shownWhole(engine, output) {
  const limit = SHOWN_WHOLE[engine];
  return !limit || output.length <= limit.characters && (!limit.lines || output.split("\n").length <= limit.lines);
}

/** OpenCode's read output: its `<content>`, each line numbered "12: ", the numbers following on. */
function openCodeReturned(output) {
  const content = /<content>\n([\s\S]*?)\n?<\/content>/u.exec(text(output))?.[1] ?? "";
  const returned = [];
  let start = null;
  for (const line of content.split(/\r?\n/u)) {
    const numbered = OPENCODE_LINE.exec(line);
    if (!numbered || (start !== null && Number(numbered[1]) !== start + returned.length)) break;
    start ??= Number(numbered[1]);
    returned.push(numbered[2]);
  }
  return { start, returned };
}

/**
 * What one hook event proves, before any is written: whose reads (`transcript`, the agent's own transcript, or
 * `opencode:<session>` for an engine without one), the agent (`main` or `helper`), the ranges it received of files as
 * they are now.
 * @param {string} engine claude, codex or opencode
 * @param {object} event the hook's payload (OpenCode's as the plugin sends it)
 * @param {object} places where files are read (coveragePlaces.js)
 * @returns {Promise<{ transcript: string, agent: string, ranges: object[] } | null>}
 */
async function hookEventReads(engine, event, places) {
  if (!event || typeof event !== "object") return null;
  if (engine === "claude" || engine === "codex") {
    const main = text(event.transcript_path);
    if (!path.isAbsolute(main)) return null;
    const helper = text(event.agent_id);
    // Claude Code names the conversation's transcript for every agent and keeps a helper's beside it; Codex names each
    // agent's own rollout.
    const transcript = helper && engine === "claude"
      ? path.join(main.replace(/\.jsonl$/u, ""), "subagents", `agent-${helper}.jsonl`)
      : main;
    const agent = helper ? "helper" : "main";
    // The tool call's id, as its transcript names it: what the hook proves of it is not proved again from there.
    const call = text(event.tool_use_id);
    const response = event.tool_response;
    if (event.tool_name === "Read" && engine === "claude") {
      const file = response?.file;
      if (!file || typeof file.content !== "string") return null;
      const name = text(file.filePath) || text(event.tool_input?.file_path);
      // A final newline at the file's end shows as one more, empty, line, which returnedRange leaves out.
      const range = await returnedRange(name, Number(file.startLine), readToolLines(file), places);
      return { transcript, agent, call, ranges: range ? [range] : [] };
    }
    if (event.tool_name !== "Bash") return null;
    const output = engine === "claude"
      ? [text(response?.stdout), text(response?.stderr)].filter(Boolean).join("\n")
      : typeof response === "string" ? response : text(response?.output);
    if (!shownWhole(engine, output) || !path.isAbsolute(text(event.cwd))) return { transcript, agent, call, ranges: [] };
    return { transcript, agent, call, ranges: await shellReads(ordinaryCommand(event.tool_input?.command), event.cwd, output, places) };
  }
  if (engine === "opencode") {
    const session = text(event.sessionID);
    if (!session || !path.isAbsolute(text(event.directory))) return null;
    const transcript = `opencode:${session}`;
    const agent = text(event.parentSessionID) ? "helper" : "main";
    const args = event.args && typeof event.args === "object" ? event.args : {};
    const metadata = event.metadata && typeof event.metadata === "object" ? event.metadata : {};
    if (metadata.truncated === true || metadata.display?.truncated === true) return { transcript, agent, ranges: [] };
    if (event.tool === "read") {
      const { start, returned } = openCodeReturned(event.output);
      const range = start ? await returnedRange(path.resolve(event.directory, text(args.filePath)), start, returned, places) : null;
      return { transcript, agent, ranges: range ? [range] : [] };
    }
    if (["bash", "shell"].includes(text(event.tool))) {
      const cwd = path.resolve(event.directory, text(args.workdir) || ".");
      return { transcript, agent, ranges: await shellReads(text(args.command), cwd, text(event.output), places) };
    }
  }
  return null;
}

/**
 * Appends what a hook event proves to the session's read log: one line per range, a read's transcript offset where the
 * engine keeps one (its size now, so a marker taken before counts it after), and its tool call's id (`call`) where the
 * hook gave one. Only files inside the session's source and its connected copies are read; without a source, nothing is.
 * @param {{ directory: string, sourceRoot: string, connectedRoots?: string[], engine: string, event: object,
 *   now?: () => Date }} input directory: the coverage index's
 * @returns {Promise<number>} the reads recorded
 */
async function recordHookEvent({ directory, sourceRoot, connectedRoots = [], engine, event, now = () => new Date() }) {
  if (typeof sourceRoot !== "string" || !path.isAbsolute(sourceRoot)) return 0;
  const found = await hookEventReads(text(engine), event, await coveragePlaces(sourceRoot, connectedRoots));
  if (!found) return 0;
  const at = now().toISOString();
  const offset = path.isAbsolute(found.transcript) ? (await stat(found.transcript).catch(() => null))?.size ?? 0 : null;
  const where = { ...(offset === null ? {} : { offset }), ...(found.call ? { call: found.call } : {}) };
  const { transcript, agent } = found;
  const lines = found.ranges.map((range) => ({ type: "read", engine, transcript, agent, ...range, at, ...where }));
  if (!lines.length) return 0;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await appendFile(path.join(directory, HOOK_LOG), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
  return found.ranges.length;
}

/**
 * Reads the read log's lines since `state.offset` (from its start when the file was replaced), each with the byte
 * offset it starts at, and moves the cursor past the last whole line.
 * @param {string} directory
 * @param {{ offset: number, ino: number | null }} state
 * @param {(record: object, offset: number) => void} onRecord
 */
async function scanHookLog(directory, state, onRecord) {
  const file = path.join(directory, HOOK_LOG);
  const info = await stat(file).catch(() => null);
  if (!info) return;
  if (state.ino !== info.ino || info.size < state.offset) Object.assign(state, { offset: 0, ino: info.ino });
  if (info.size === state.offset) return;
  state.offset = await eachLine(file, state.offset, info.size, (line, offset) => {
    try {
      onRecord(JSON.parse(line), offset);
    } catch {
      // A line the editor did not write whole is no record.
    }
  });
}

export { ENGINE_NAMES, hookEventReads, ordinaryCommand, recordHookEvent, scanHookLog };
