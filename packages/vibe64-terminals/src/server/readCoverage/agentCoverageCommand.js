// `vibe64-helper coverage`: read coverage (readCoverage.js) for the session's AI. `read` says which files its agents
// received in full, partly or not at all, as they are at a commit or in the working tree; `mark` gives a marker for a
// later read's window. The command line is parsed on the server, so every refusal names what the command takes.
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { coverageError } from "./readCoverage.js";

const WINDOW_OPTIONS = Object.freeze({ "--since-marker": "marker", "--since-time": "time", "--since-turn": "turn" });
const VALUE_OPTIONS = Object.freeze(["--at", ...Object.keys(WINDOW_OPTIONS)]);

const COVERAGE_USAGE = [
  "Usage: vibe64-helper coverage read [--at <commit>] [--since-marker M | --since-time ISO | --since-turn ID] [--json] <path|glob>...",
  "       vibe64-helper coverage mark",
  "read says, for each file (paths or globs from the source's root, connected copies as ../connected/<name>/...), whether",
  "this session's agents received it in full, partly or not at all, as it is at --at (a commit of the session's source,",
  "HEAD for instance) or, by default, in the working tree. A read counts when the lines it received are that file's",
  "lines there, whenever it was read: Read results whose ranges join up, or cat, cat -n, nl -ba and sed -n prints whose",
  "output is exactly the file. grep, rg, head, tail and output cut short never count; an output saved to tool-results",
  "counts once the saved file is read to its end. --since-* narrows which reads count: since a marker (from coverage",
  "mark), a time or a turn (a turn or message id); every agent of the session counts, its helpers too. --json prints",
  "each file's reads: engine, agent, transcript, time, range, the file's line count then, a hash of the lines and",
  "whether they match the file.",
  "It sees only this session's agents' recorded transcripts: reads in other sessions, or in transcripts an engine no",
  "longer keeps, are not counted, and an engine without a reader (OpenCode) is named and never counted."
].join("\n");

/**
 * The command line as a query: `{ operation, files, at?, since?, json }`.
 * @param {string[]} args
 */
function readCoverageCommandInput(args) {
  const [operation = "", ...rest] = args;
  if (!["read", "mark"].includes(operation)) throw coverageError("Use vibe64-helper coverage read or mark.", "vibe64_read_coverage_operation_invalid");
  const input = { operation, files: [], json: false };
  const windows = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--json") {
      input.json = true;
      continue;
    }
    const option = VALUE_OPTIONS.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (!option && arg.startsWith("-")) throw coverageError(`coverage ${operation} does not read ${arg.split("=")[0]}.`, "vibe64_read_coverage_option_unknown");
    if (!option) {
      input.files.push(arg);
      continue;
    }
    const value = arg === option ? rest[++index] : arg.slice(option.length + 1);
    if (value === undefined || value === "") throw coverageError(`${option} takes a value.`, "vibe64_read_coverage_option_value_missing");
    if (option === "--at") input.at = value;
    else windows.push({ [WINDOW_OPTIONS[option]]: value });
  }
  if (windows.length > 1) throw coverageError("Give one window: --since-marker, --since-time or --since-turn.", "vibe64_read_coverage_window_invalid");
  if (windows.length) input.since = windows[0];
  if (operation === "read" && !input.files.length) {
    throw coverageError("Name the files to check: paths or globs from the source's root.", "vibe64_read_coverage_files_required");
  }
  if (operation === "mark" && (input.files.length || input.at || input.since)) {
    throw coverageError("coverage mark takes no files or options.", "vibe64_read_coverage_option_unknown");
  }
  return input;
}

/** A count with its word, plural but for one: "3 files". The package's one copy (passLedgerCommands.js imports it). */
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** One line per file, after what was judged and how. @param {object} result readCoverage's answer */
function readCoverageText(result) {
  const where = result.at?.commit ? `${result.counts.files === 1 ? "as it is" : "as they are"} at commit ${result.at.commit.slice(0, 12)}`
    : `${result.counts.files === 1 ? "as it is" : "as they are"} in the working tree`;
  const lines = [
    `${plural(result.counts.files, "file")}, ${where}: ${result.counts.full} read in full, ${result.counts.partial} partly, ${result.counts.none} not at all.`
  ];
  if (result.since) {
    const since = result.since.turn ? `turn ${result.since.turn} (${result.since.time})` : result.since.time || "the marker";
    lines.push(`Counting reads since ${since}.`);
  }
  if (result.unmeasured?.length) lines.push(`Vibe64 cannot measure what ${result.unmeasured.join(" and ")} reads: its reads are not counted.`);
  for (const file of result.files) {
    const size = !file.exists ? "not found" : file.lines === null ? "not read" : `${file.linesReceived} of ${file.lines} lines`;
    const stale = file.staleReads ? ` (${plural(file.staleReads, "read")} no longer match${file.staleReads === 1 ? "es" : ""} the file)` : "";
    lines.push(`${file.status.padEnd(8)} ${file.path}  ${size}${stale}`);
  }
  return lines.join("\n");
}

/**
 * The session's `vibe64-coverage` command (`vibe64-helper coverage`), over the session control socket and identity as
 * the plan command uses them.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 */
function coverageCommandSource(controlEnvironmentName, controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = ${JSON.stringify(COVERAGE_USAGE)};
if (!args.length || ["--help", "-h", "help"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}
try {
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ args, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/coverage", timeout: 120000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(data)); } catch { reject(new Error("The session control answered something unreadable. Try again in a minute.")); }
      });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("The coverage command didn't answer in time.")));
    request.end(body);
  });
  if (result.ok !== true) {
    const usageError = String(result.code || "").startsWith("vibe64_read_coverage_");
    console.error(usageError ? \`\${result.error}\\n\\n\${usage}\` : (result.error || "The coverage command failed."));
    process.exit(usageError ? 2 : 1);
  }
  console.log(args.includes("--json") || args[0] === "mark" ? JSON.stringify(result.coverage) : result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/**
 * The session command `vibe64-helper coverage` reaches.
 * @param {object} dependencies
 * @param {(sessionId: string, operation: (bound: object) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(bound: object, sessionId: string) => Promise<{ read: Function, mark: Function }>} dependencies.coverageFor the
 *   session's read coverage
 */
function createAgentCoverageCommand({ runInSessionProject, coverageFor }) {
  /** @param {string} sessionId @param {{ args?: string[] }} input */
  return function readSessionCoverage(sessionId, input = {}) {
    return runInSessionProject(sessionId, async (bound) => {
      const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg ?? "")) : [];
      const query = readCoverageCommandInput(args);
      const coverage = await coverageFor(bound, sessionId);
      if (query.operation === "mark") {
        const marker = await coverage.mark();
        return { ok: true, coverage: { marker }, text: marker };
      }
      const { operation: _operation, json: _json, ...request } = query;
      const result = await coverage.read(request);
      return { ok: true, coverage: result, text: readCoverageText(result) };
    });
  };
}

export { COVERAGE_USAGE, coverageCommandSource, createAgentCoverageCommand, plural, readCoverageCommandInput, readCoverageText };
