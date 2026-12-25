// Busy sessions at a real size, for editorLoad.unit.test.js and jskitHistoryReadCost.unit.test.js: each session's source
// (one commit of SOURCE_FILES files), its Main chat's native Claude Code conversation (a main transcript and 2,000 helper
// transcripts, about 400 MB together), its read coverage as the editor left it (200,000 reads, every transcript's cursor
// at its end), its plan with 300 archived plans, and its pass's ledger over the source. Everything is written as
// repeated blocks: one session is built, and every other one copies its native files, so a run makes them in seconds.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const SOURCE_FILES = 2000;
const HELPER_FILES = 2000;
const HELPER_BYTES = 155 * 1024;
const MAIN_BYTES = 100 * 1024 * 1024;
const STORED_READS = 200_000;
const ARCHIVED_PLANS = 300;
const LINES = 8;
const PASS = "review";
const REQUEST = "Review the whole app.";
const AT = "2026-12-24T09:00:00.000Z";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const sourceName = (index) => `src/f${String(index).padStart(4, "0")}.js`;
const fileText = (name) => Array.from({ length: LINES }, (_, line) => `export const line${line} = ${JSON.stringify(`${name}:${line}`)};`).join("\n") + "\n";
const helperId = (index) => `h${String(index).padStart(4, "0")}`;
const uuidOf = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const conversationIdOf = (session) => `0000000${session}-0000-4000-8000-00000000c0de`.slice(-36);

/** Claude Code's project folder name for a working folder (JSKIT claudeHistory.js claudeProjectDirectoryName). */
async function claudeProjectFolder(configRoot, workdir) {
  const name = (await realpath(workdir)).normalize("NFC").replace(/[^a-zA-Z0-9]/gu, "-");
  if (name.length > 200) throw new Error(`The test's working folder is too long for Claude Code's exact folder name: ${workdir}`);
  return path.join(configRoot, "projects", name);
}

/** Claude Code's Read of a whole file, as its transcript records it (two lines). */
function readEntry(source, name, id, at = AT) {
  const file = path.join(source, name);
  const lines = fileText(name).replace(/\n$/u, "").split("\n");
  return [
    { type: "assistant", timestamp: at, cwd: source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } },
    { type: "user", timestamp: at, toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }
  ].map((entry) => JSON.stringify(entry) + "\n").join("");
}

/** The PostToolUse hook event Claude Code sends for that Read, as a helper's (agentSessionCommandHook.js). */
function readHookEvent(mainTranscript, helper, source, name) {
  const file = path.join(source, name);
  const content = fileText(name).replace(/\n$/u, "");
  return { engine: "claude", event: { hook_event_name: "PostToolUse", transcript_path: mainTranscript, agent_id: helper, cwd: source,
    tool_name: "Read", tool_input: { file_path: file },
    tool_response: { type: "text", file: { filePath: file, content, numLines: LINES, startLine: 1, totalLines: LINES } } } };
}

/**
 * One turn of a Main chat, as Claude Code saves it: the person's message, the AI's Read and its result, its answer, each
 * frame with its own uuid and message id, so the history's projection folds each once (about 2.5 KB).
 */
function mainTurn(index, source) {
  const id = (k) => uuidOf(index * 4 + k + 16);
  const at = new Date(Date.parse(AT) + index * 1000).toISOString();
  const name = sourceName(index % SOURCE_FILES);
  const file = path.join(source, name);
  const lines = fileText(name).replace(/\n$/u, "").split("\n");
  const words = `Turn ${index}: `.padEnd(600, "the plan's next item and what it changes ");
  return [
    { type: "user", uuid: id(0), parentUuid: uuidOf(index * 4 + 15), timestamp: at, cwd: source, message: { role: "user", content: words } },
    { type: "assistant", uuid: id(1), parentUuid: id(0), timestamp: at, cwd: source, message: { id: `msg_${index}_a`, role: "assistant", model: "claude",
      content: [{ type: "text", text: words }, { type: "tool_use", id: `toolu_${index}`, name: "Read", input: { file_path: file } }] } },
    { type: "user", uuid: id(2), parentUuid: id(1), timestamp: at, cwd: source,
      toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${index}`, content: lines.map((line, n) => `${n + 1}\t${line}`).join("\n") }] } },
    { type: "assistant", uuid: id(3), parentUuid: id(2), timestamp: at, cwd: source, message: { id: `msg_${index}_b`, role: "assistant", model: "claude",
      stop_reason: "end_turn", content: [{ type: "text", text: words }] } }
  ].map((frame) => JSON.stringify(frame) + "\n").join("");
}

/**
 * A Main chat's native transcript of about `bytes`: an unfinished goal, then turns, written in large chunks. Returns
 * the size written and the number of turns.
 */
async function writeMainTranscript(file, bytes, source) {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, "w");
  let size = 0;
  let turn = 0;
  try {
    const goal = JSON.stringify({ type: "attachment", uuid: uuidOf(1), parentUuid: null, timestamp: AT, cwd: source,
      attachment: { type: "goal_status", condition: "Finish every item of the plan.", met: false, sentinel: true } }) + "\n";
    await handle.write(goal);
    size += Buffer.byteLength(goal);
    while (size < bytes) {
      let chunk = "";
      while (chunk.length < 8 * 1024 * 1024 && size + chunk.length < bytes) chunk += mainTurn(turn++, source);
      const written = Buffer.from(chunk);
      await handle.write(written);
      size += written.length;
    }
  } finally {
    await handle.close();
  }
  return { size, turns: turn };
}

/** One more turn appended to a Main chat's transcript (what a turn adds before the next goal read): its bytes. */
async function appendMainTurn(file, index, source) {
  const text = mainTurn(index, source);
  const handle = await open(file, "a");
  try {
    await handle.write(text);
  } finally {
    await handle.close();
  }
  return Buffer.byteLength(text);
}

/** A helper's transcript: its brief, then whole-file Reads, repeated to about HELPER_BYTES. */
function helperTranscript(source) {
  const brief = JSON.stringify({ type: "user", timestamp: AT, message: { role: "user", content: "Read your part of src/ in full." } }) + "\n";
  const reads = [];
  let size = brief.length;
  for (let index = 0; size < HELPER_BYTES; index += 1) {
    const entry = readEntry(source, sourceName(index % SOURCE_FILES), `toolu_old_${index}`);
    reads.push(entry);
    size += entry.length;
  }
  return Buffer.from(brief + reads.join(""));
}

/** The session's source: one commit of SOURCE_FILES files, written by one `git fast-import` and checked out. */
function writeSource(source) {
  const blob = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const files = Array.from({ length: SOURCE_FILES }, (_, index) => sourceName(index));
  const commit = [`commit refs/heads/main\ncommitter Test <test@example.com> ${Math.floor(Date.parse(AT) / 1000)} +0000\n${blob("start")}`,
    ...files.map((name) => `M 100644 inline ${name}\n${blob(fileText(name))}`)].join("");
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  execFileSync("git", ["-C", source, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", source, "config", "maintenance.auto", "false"]);
  execFileSync("git", ["-C", source, "fast-import", "--quiet"], { input: commit, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("git", ["-C", source, "reset", "-q", "--hard"]);
}

/** 300 archived plans, each a plan and Progress document and its archive record, as archiving leaves them. */
async function writeArchivedPlans(planFolder) {
  for (const folder of ["plan", "progress", "archive"]) await mkdir(path.join(planFolder, folder), { recursive: true, mode: 0o700 });
  for (let index = 0; index < ARCHIVED_PLANS; index += 1) {
    const text = [`# Archived plan ${index}`, "Status: completed", "", `What plan ${index} changed.`, "",
      ...Array.from({ length: 30 }, (_, item) => `- [x] ${item + 1}. Item ${item + 1} of plan ${index}\n  Depends on: none\n  Tests: refactor`), ""].join("\n");
    const progress = `# Progress\n\n${"Built and checked. ".repeat(40)}\n`;
    const planRevision = sha256(text);
    const progressRevision = sha256(progress);
    const id = sha256("vibe64-plan-progress-v1\0" + JSON.stringify([planRevision, progressRevision]));
    const archivedAt = new Date(Date.parse(AT) - (ARCHIVED_PLANS - index) * 3_600_000).toISOString();
    await writeFile(path.join(planFolder, "plan", `${planRevision}.md`), text, { mode: 0o600 });
    await writeFile(path.join(planFolder, "progress", `${progressRevision}.md`), progress, { mode: 0o600 });
    await writeFile(path.join(planFolder, "archive", `${id}.json`), JSON.stringify({ schemaVersion: 1, planRevision, progressRevision, archivedAt }) + "\n", { mode: 0o600 });
  }
}

/** Runs `work` on each item, `limit` at a time. */
async function eachLimited(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await work(items[index], index);
    }
  }));
}

/**
 * The read coverage index as the editor leaves it: STORED_READS reads in `reads.jsonl`, and every transcript's cursor at
 * its end in `index.json` (schema 3), so a query reads only what is appended after.
 */
async function writeCoverageIndex(directory, source, transcripts) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const hash = sha256(fileText(sourceName(0)));
  const lines = [];
  for (let index = 0; index < STORED_READS; index += 1) {
    const transcript = transcripts.helpers[index % transcripts.helpers.length];
    lines.push(JSON.stringify({ engine: "claude", file: path.join(source, sourceName(index % SOURCE_FILES)), start: 1, end: LINES, total: LINES, hash,
      transcript, offset: (index * 997) % HELPER_BYTES, at: AT }));
  }
  await writeFile(path.join(directory, "reads.jsonl"), lines.join("\n") + "\n", { mode: 0o600 });
  const cursors = {};
  for (const [file, kind] of [...transcripts.main.map((file) => [file, "main"]), ...transcripts.helpers.map((file) => [file, "helper"])]) {
    const info = await lstat(file);
    cursors[file] = { offset: info.size, ino: info.ino, kind };
  }
  await writeFile(path.join(directory, "index.json"), JSON.stringify({
    schemaVersion: 3, transcripts: cursors, hooks: { offset: 0, ino: null, engines: [] }, reads: STORED_READS, appended: STORED_READS
  }), { mode: 0o600 });
}

/**
 * Writes `count` busy sessions under `root`, the first one's native files copied for the others. `startLedger` (this
 * tree's startPassLedger, or null on a release without pass ledgers) starts each session's pass; `newPlan` makes its
 * current plan.
 * @returns {Promise<{ configRoot: string, sessions: object[], nativeBytes: number, nativeFiles: number }>}
 */
async function writeBusySessions(root, count, { startLedger, newPlan }) {
  const configRoot = path.join(await realpath(root), "claude");
  const sessions = [];
  let first = null;
  for (let index = 0; index < count; index += 1) {
    const sessionId = `load-${index}`;
    const base = path.join(await realpath(root), `s${index}`);
    const source = path.join(base, "sessions", "active", sessionId, "source");
    const sessionRoot = path.join(base, "state");
    await mkdir(source, { recursive: true });
    await mkdir(sessionRoot, { recursive: true });
    writeSource(source);
    const conversationId = conversationIdOf(index);
    const projectFolder = await claudeProjectFolder(configRoot, source);
    const main = path.join(projectFolder, `${conversationId}.jsonl`);
    const subagents = path.join(projectFolder, conversationId, "subagents");
    await mkdir(subagents, { recursive: true });
    const helpers = Array.from({ length: HELPER_FILES }, (_, helper) => path.join(subagents, `agent-${helperId(helper)}.jsonl`));
    if (!first) {
      await writeMainTranscript(main, MAIN_BYTES, source);
      const block = helperTranscript(source);
      await eachLimited(helpers, 32, (file) => writeFile(file, block));
      first = { main, helpers };
    } else {
      await copyFile(first.main, main);
      await eachLimited(helpers, 32, (file, helper) => copyFile(first.helpers[helper], file));
    }
    await writeCoverageIndex(path.join(sessionRoot, "read-coverage"), source, { main: [main], helpers });
    await writeArchivedPlans(path.join(sessionRoot, "plans"));
    const metadata = { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone",
      claude_conversation_id: conversationId, claude_conversation_workdir: source };
    const session = { sessionId, metadata };
    const context = { session, runtime: { store: {
      paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }), readMetadataValue: async () => ""
    } } };
    await newPlan(context);
    if (startLedger) {
      await startLedger(context, { pass: PASS, request: REQUEST, listPasses: async () => ({ passes: [{ id: PASS, runs: [{ request: REQUEST }] }] }),
        listTests: async () => ({ files: [] }) });
    }
    sessions.push({ sessionId, source, sessionRoot, conversationId, main, subagents, metadata });
  }
  const names = await readdir(path.dirname(first.main), { recursive: true });
  return { configRoot, sessions, nativeBytes: MAIN_BYTES + HELPER_FILES * HELPER_BYTES, nativeFiles: names.filter((name) => name.endsWith(".jsonl")).length };
}

export {
  ARCHIVED_PLANS, HELPER_FILES, LINES, MAIN_BYTES, PASS, REQUEST, SOURCE_FILES, STORED_READS,
  appendMainTurn, claudeProjectFolder, fileText, helperId, readEntry, readHookEvent, sourceName, writeBusySessions, writeMainTranscript
};
