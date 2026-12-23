import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsPromises, { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readDeepRunStatus, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { createTurnShellRuns } from "../../packages/vibe64-terminals/src/server/wholeSuiteRuns.js";

// 23 Dec 2026: plan commands of Security passes with 19 and 24 helper readers timed out, and a Security pass has 120 to
// 150. Every transcript read on a plan command's path goes on from where the last one stopped: after a small append, a
// plan view, a tick and an outcome's look for whole-suite runs read only the new bytes, at 15 helpers as at 150 (tens
// of megabytes of transcripts).
const REQUEST = "Review the whole app.";
const PLAN = [
  "# Review",
  "",
  `Deep run: ${REQUEST}`,
  "",
  "- [ ] Part 1: the source",
  "  Files: `src/`",
  "- [ ] Part 2: the readme",
  "  Files: `README.md`",
  ""
].join("\n");
const HELPER_BYTES = 200 * 1024;

// The bytes read from the transcripts' folder, through every reader's own fs/promises calls.
const counted = { root: null, bytes: 0 };
const inTranscripts = (file) => counted.root && typeof file === "string" && file.startsWith(counted.root);
const { open: realOpen, readFile: realReadFile } = fsPromises;
fsPromises.open = async (file, ...rest) => {
  const handle = await realOpen(file, ...rest);
  if (!inTranscripts(file)) return handle;
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    const result = await read(...args);
    counted.bytes += result.bytesRead;
    return result;
  };
  return handle;
};
fsPromises.readFile = async (file, ...rest) => {
  const text = await realReadFile(file, ...rest);
  if (inTranscripts(file)) counted.bytes += Buffer.byteLength(text);
  return text;
};
syncBuiltinESMExports();

/** A helper's transcript: its brief, carrying the run's request, then `bytes` of its replies. */
function helperTranscript(index, bytes) {
  const brief = JSON.stringify({ type: "user", message: { role: "user", content: `Reader ${index}: ${REQUEST} Read your files in full.` } });
  const reply = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(900) }] } });
  return [brief, ...Array.from({ length: Math.ceil(bytes / (reply.length + 1)) }, () => reply)].join("\n") + "\n";
}

/** Claude Code's Read of a whole file, then a Bash run of the whole suite, as a transcript records them. */
async function readAndRunSuite(transcript, file) {
  const lines = (await realReadFile(file, "utf8")).replace(/\n$/u, "").split("\n");
  const text = [
    { type: "assistant", cwd: path.dirname(file), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: file } }] } },
    { type: "user", toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "npm run verify" } }] } }
  ].map((entry) => JSON.stringify(entry) + "\n").join("");
  await appendFile(transcript, text);
  return Buffer.byteLength(text);
}

/** A session's deep run with `helpers` readers' transcripts, its plan made and viewed once. */
async function deepRun(t, helpers) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-transcripts-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  await writeFile(path.join(source, "README.md"), "# Shop\n");
  await writeFile(path.join(source, "src", "index.js"), "export const shop = true;\n");
  execFileSync("git", ["init", "-q", source]);
  execFileSync("git", ["-C", source, "add", "-A"]);
  execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "start"]);
  const transcriptsRoot = path.join(root, "claude");
  await mkdir(path.join(transcriptsRoot, "subagents"), { recursive: true });
  const main = path.join(transcriptsRoot, "main.jsonl");
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: REQUEST } }) + "\n");
  const helperFiles = Array.from({ length: helpers }, (_, index) => path.join(transcriptsRoot, "subagents", `agent-${index}.jsonl`));
  for (const [index, file] of helperFiles.entries()) await writeFile(file, helperTranscript(index, HELPER_BYTES));
  const transcripts = { main: [main], helpers: helperFiles, unmeasured: [] };
  const sessionRoot = path.join(root, "session");
  const context = { session: { sessionId: "transcripts-session" }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => transcripts,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null });
  const sources = { sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, requestText: REQUEST, coverage };
  // The turn started before any helper: an outcome looks for whole-suite runs in every helper's transcript.
  const shellRuns = createTurnShellRuns({}, {
    transcripts: async () => transcripts,
    stack: async () => ({ verification: [{ argv: ["npm", "run", "verify"] }], scripts: {} })
  });
  const turnStart = { [main]: { offset: 0 } };
  counted.root = transcriptsRoot;
  await manageWorkPlan(context, { operation: "new", text: PLAN }, "senior", { deepRun: async () => sources });
  await readDeepRunStatus(context, async () => sources);
  assert.deepEqual(await shellRuns.wholeSuiteRuns(context, turnStart), []);
  /** A plan view, a tick of Part 2 and an outcome's look for whole-suite runs, after helper 0 read the readme. */
  const afterRead = async () => {
    const appended = await readAndRunSuite(helperFiles[0], path.join(source, "README.md"));
    counted.bytes = 0;
    const status = await readDeepRunStatus(context, async () => sources);
    const page = await readWorkPlanPage(context);
    await manageWorkPlan(context, { operation: "write", text: PLAN.replace("- [ ] Part 2: the readme", "- [~] Part 2: the readme"),
      expectedRevision: page.revision, expectedProgressRevision: page.progressRevision, readThrough: page.readThrough },
    "junior", { agent: true, deepRun: async () => sources });
    const planBytes = counted.bytes;
    const runs = await shellRuns.wholeSuiteRuns(context, turnStart);
    return { appended, status, planBytes, outcomeBytes: counted.bytes - planBytes, runs };
  };
  return { afterRead, helperFiles };
}

test("after a small append, a plan view, a tick and an outcome read only the new bytes, at 15 helpers as at 150", async (t) => {
  const measured = [];
  for (const helpers of [15, 150]) {
    const run = await deepRun(t, helpers);
    const total = (await Promise.all(run.helperFiles.map((file) => fsPromises.stat(file)))).reduce((sum, info) => sum + info.size, 0);
    assert.ok(helpers < 150 || total > 25 * 1024 * 1024, `150 helpers' transcripts hold tens of megabytes (${total} bytes)`);
    const after = await run.afterRead();
    assert.deepEqual(after.status.parts.map((part) => part.readInFull), [0, 1], "the helper's read of the readme counts");
    assert.deepEqual(after.runs, ["npm run verify"], "the outcome finds the helper's whole-suite run");
    assert.equal(after.planBytes, after.appended, `${helpers} helpers: the plan commands read only the appended bytes`);
    assert.equal(after.outcomeBytes, after.appended, `${helpers} helpers: the outcome read only the appended bytes`);
    measured.push([after.planBytes, after.outcomeBytes]);
  }
  assert.deepEqual(measured[0], measured[1]);
});
