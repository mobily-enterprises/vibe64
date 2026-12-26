import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsPromises, { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createAgentPassCommand } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { createTurnShellRuns } from "../../packages/vibe64-terminals/src/server/wholeSuiteRuns.js";

// 23 Dec 2026: plan commands of Security passes with 19 and 24 helper readers timed out, and a Security pass has 120 to
// 150. Since 24 Dec a plan read reads no transcript at all, and since 26 Dec a pass's state is Genesis's (a fake of the
// adapter here): a tick, which asks the read tracker before it submits anything, and an outcome's look for whole-suite
// runs go on from where the last read stopped, so after a small append each reads only the new bytes, at 15 helpers as
// at 150 (tens of megabytes of transcripts).
const REQUEST = "Review the whole app.";
const PLAN = [
  "# Review",
  "",
  "- [ ] 1. Read the source and the readme",
  "  Tests: refactor",
  ""
].join("\n");
// When the pass started, before any read the test makes: a read counts for the ledger from then on.
const PASS_START = "2026-12-24T09:00:00.000Z";
const READ_AT = "2026-12-24T09:30:00.000Z";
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

/** A helper's transcript: its brief, then `bytes` of its replies. */
function helperTranscript(index, bytes) {
  const brief = JSON.stringify({ type: "user", message: { role: "user", content: `Reader ${index}: read src/ in full.` } });
  const reply = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(900) }] } });
  return [brief, ...Array.from({ length: Math.ceil(bytes / (reply.length + 1)) }, () => reply)].join("\n") + "\n";
}

/** Claude Code's Read of a whole file, then a Bash run of the whole suite, as a transcript records them. */
async function readAndRunSuite(transcript, file) {
  const lines = (await realReadFile(file, "utf8")).replace(/\n$/u, "").split("\n");
  const text = [
    { type: "assistant", cwd: path.dirname(file), timestamp: READ_AT, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: file } }] } },
    { type: "user", timestamp: READ_AT, toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "npm run verify" } }] } }
  ].map((entry) => JSON.stringify(entry) + "\n").join("");
  await appendFile(transcript, text);
  return Buffer.byteLength(text);
}

/**
 * Genesis's open run as the adapter answers it, with the source's two files unread until ticked; each tick submitted kept.
 * @param {string[]} files
 */
function genesisRun(files) {
  const unread = [...files];
  const ticks = [];
  return {
    ticks,
    async status() {
      return { run: { pass: "review", title: "Review", scope: { kind: "whole" }, startedAt: PASS_START, request: REQUEST },
        step: { n: 2, of: 6, name: "read" }, findings: [], ledger: { total: files.length, ticked: files.length - unread.length,
          leftOut: [], waiting: [], unread: [...unread], unreadCount: unread.length } };
    },
    async tick(_context, input) {
      ticks.push(input);
      for (const file of input.files) unread.splice(unread.indexOf(file), 1);
      return { ticked: input.files, already: [], unread: unread.length };
    }
  };
}

/** A session's pass with `helpers` readers' transcripts: its plan made, its run's ledger listing the source, swept once. */
async function passRun(t, helpers) {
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
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  const context = { session: { sessionId: "transcripts-session" }, runtime: { store } };
  const coverage = createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null });
  // The turn started before any helper: an outcome looks for whole-suite runs in every helper's transcript.
  const shellRuns = createTurnShellRuns({}, {
    transcripts: async () => transcripts,
    stack: async () => ({ verification: [{ argv: ["npm", "run", "verify"] }], scripts: {} })
  });
  const turnStart = { [main]: { offset: 0 } };
  counted.root = transcriptsRoot;
  await manageWorkPlan(context, { operation: "new", text: PLAN }, "senior");
  const genesis = genesisRun(["README.md", "src/index.js"]);
  const pass = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot: source }),
    coverageFor: async () => coverage,
    ledgerChanged: () => {},
    passRun: genesis
  });
  const tick = async (files = []) => (await pass("transcripts-session", { args: ["tick", ...files] })).pass;
  // The first sweep reads every transcript whole, as the pass's first tick does, and submits nothing.
  assert.deepEqual((await tick()).ticked, []);
  assert.deepEqual(genesis.ticks, []);
  assert.deepEqual(await shellRuns.wholeSuiteRuns(context, turnStart), []);
  /** A tick of the readme, a plan read and an outcome's look for whole-suite runs, after helper 0 read the readme. */
  const afterRead = async () => {
    const appended = await readAndRunSuite(helperFiles[0], path.join(source, "README.md"));
    counted.bytes = 0;
    const ticked = await tick(["README.md"]);
    const tickBytes = counted.bytes;
    const page = await manageWorkPlan(context, { operation: "read" }, "junior", { agent: true });
    const readBytes = counted.bytes - tickBytes;
    await manageWorkPlan(context, { operation: "progress-write", progressText: "# Progress\n\nThe readme is read.\n",
      expectedRevision: page.revision, expectedProgressRevision: page.progressRevision }, "junior", { agent: true });
    const writeBytes = counted.bytes - tickBytes - readBytes;
    const before = counted.bytes;
    const runs = await shellRuns.wholeSuiteRuns(context, turnStart);
    return { appended, tick: ticked, tickBytes, readBytes, writeBytes, outcomeBytes: counted.bytes - before, runs };
  };
  return { afterRead, helperFiles, genesis };
}

test("after a small append, a tick and an outcome read only the new bytes and a plan read or write none, at 15 helpers as at 150", async (t) => {
  const measured = [];
  for (const helpers of [15, 150]) {
    const run = await passRun(t, helpers);
    const total = (await Promise.all(run.helperFiles.map((file) => fsPromises.stat(file)))).reduce((sum, info) => sum + info.size, 0);
    assert.ok(helpers < 150 || total > 25 * 1024 * 1024, `150 helpers' transcripts hold tens of megabytes (${total} bytes)`);
    const after = await run.afterRead();
    assert.deepEqual(after.tick.ticked, ["README.md"], "the helper's read of the readme ticks it");
    assert.deepEqual(run.genesis.ticks, [{ files: ["README.md"], by: "host:vibe64" }], "only the readme goes to Genesis, as Vibe64's");
    assert.deepEqual(after.runs, ["npm run verify"], "the outcome finds the helper's whole-suite run");
    assert.equal(after.tickBytes, after.appended, `${helpers} helpers: the tick read only the appended bytes`);
    assert.deepEqual([after.readBytes, after.writeBytes], [0, 0], `${helpers} helpers: a plan read and write read no transcript`);
    assert.equal(after.outcomeBytes, after.appended, `${helpers} helpers: the outcome read only the appended bytes`);
    measured.push([after.tickBytes, after.outcomeBytes]);
  }
  assert.deepEqual(measured[0], measured[1]);
});
