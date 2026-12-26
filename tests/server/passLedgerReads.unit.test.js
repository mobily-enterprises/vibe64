import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseLedgerRanges, passLedgerReads, readInFull } from "../../packages/vibe64-terminals/src/server/passLedgerReads.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";

// A pass's ledger file counts as read when the session's agents received it whole since the pass started: one read from
// line 1 to its line count then, or reads at that same line count joining up from line 1, across agents, whatever the
// file is now (the owner's design, 24 Dec 2026).
const ONE = { agent: "helper", transcript: "/t/agent-one.jsonl" };
const TWO = { agent: "helper", transcript: "/t/agent-two.jsonl" };
const at = (second) => `2026-12-24T10:00:${String(second).padStart(2, "0")}.000Z`;
const read = (who, start, end, total, second) => ({ ...who, start, end, total, at: at(second) });

test("one read from line 1 to the file's line count then makes it read, with that read's time, agent and transcript", () => {
  assert.deepEqual(readInFull([read(ONE, 1, 40, 40, 5)]), { at: at(5), agent: "helper", transcript: ONE.transcript, total: 40 });
  assert.equal(readInFull([]), null);
  assert.equal(readInFull([read(ONE, 1, 39, 40, 5)]), null);
});

test("chunked reads across two helpers join up, ticked by the read that completed them; a gap never does", () => {
  // Out of time order as given: the latest of the joining reads completes the file.
  const chunks = [read(TWO, 21, 40, 40, 9), read(ONE, 1, 12, 40, 6), read(ONE, 10, 20, 40, 7)];
  assert.deepEqual(readInFull(chunks), { at: at(9), agent: "helper", transcript: TWO.transcript, total: 40 });
  assert.equal(readInFull([read(ONE, 1, 19, 40, 6), read(TWO, 21, 40, 40, 7)]), null, "line 20 was never received");
  assert.equal(readInFull([read(ONE, 2, 40, 40, 6)]), null, "line 1 was never received");
});

test("reads at different line counts saw different versions and never join; an empty read receives nothing", () => {
  assert.equal(readInFull([read(ONE, 1, 20, 40, 6), read(TWO, 21, 41, 41, 7)]), null);
  // The same file read whole at its later line count counts on its own.
  assert.deepEqual(readInFull([read(ONE, 1, 20, 40, 6), read(TWO, 1, 41, 41, 7)]),
    { at: at(7), agent: "helper", transcript: TWO.transcript, total: 41 });
  assert.equal(readInFull([read(ONE, 1, 0, 0, 6)]), null);
});

test("a ranged line is read once reads at one line count cover every range", () => {
  const ranges = [[3, 5], [20, 25]];
  assert.equal(readInFull([read(ONE, 1, 10, 30, 6)], ranges), null, "only the first range was read");
  assert.deepEqual(readInFull([read(ONE, 1, 10, 30, 6), read(TWO, 18, 26, 30, 7)], ranges),
    { at: at(7), agent: "helper", transcript: TWO.transcript, total: 30 });
  assert.equal(readInFull([read(ONE, 1, 10, 30, 6), read(TWO, 18, 26, 31, 7)], ranges), null, "two versions");
  // A range past the read version's last line ends there; one starting past it was not in that version.
  assert.deepEqual(readInFull([read(ONE, 25, 30, 30, 6)], [[28, 32]]), { at: at(6), agent: "helper", transcript: ONE.transcript, total: 30 });
  assert.equal(readInFull([read(ONE, 1, 30, 30, 6)], [[31, 32]]), null);
});

test("a ledger line's ranges read a-b,c-d with line numbers from 1, and anything else is refused", () => {
  assert.deepEqual(parseLedgerRanges("1-13,40-60"), [[1, 13], [40, 60]]);
  assert.deepEqual(parseLedgerRanges("7-7"), [[7, 7]]);
  assert.equal(parseLedgerRanges(""), null);
  for (const info of ["0-3", "5-2", "1-2,", ",1-2", "a-b", "1-2;3-4", " 1-2", "1", "1-99999999999999999999"]) {
    assert.throws(() => parseLedgerRanges(info), { code: "vibe64_pass_ledger_ranges_invalid" }, info);
  }
});

// Through the session's read coverage index, from real transcript lines: two helpers' Claude Code Read results.
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-ledger-reads-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const lines = (count) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  await mkdir(path.join(source, "src"), { recursive: true });
  for (const name of ["long.js", "gap.js", "early.js", "never.js"]) await writeFile(path.join(source, "src", name), lines(30));
  const subagents = path.join(root, "claude", "main", "subagents");
  await mkdir(subagents, { recursive: true });
  const main = path.join(root, "claude", "main.jsonl");
  const helpers = [path.join(subagents, "agent-one.jsonl"), path.join(subagents, "agent-two.jsonl")];
  for (const file of [main, ...helpers]) await writeFile(file, "");
  const coverage = createReadCoverage({
    sourceRoot: source, connectedRoots: [], transcripts: async () => ({ main: [main], helpers, unmeasured: [] }),
    stateDirectory: path.join(root, "state"), resolveTurn: async () => null
  });
  let calls = 0;
  // A Read of lines start..end as Claude Code records it: the call, then its result with the file's line count then.
  const readLines = async (transcript, name, start, end, second) => {
    const id = `toolu_${++calls}`;
    const full = path.join(source, name);
    const returned = Array.from({ length: end - start + 1 }, (_, index) => `line ${start + index}`);
    await appendFile(transcript, JSON.stringify({ type: "assistant", cwd: source, timestamp: at(second),
      message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: full, offset: start, limit: returned.length } }] } }) + "\n");
    await appendFile(transcript, JSON.stringify({ type: "user", timestamp: at(second),
      toolUseResult: { type: "text", file: { filePath: full, content: returned.join("\n"), numLines: returned.length, startLine: start, totalLines: 30 } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: returned.map((line, index) => `${start + index}\t${line}`).join("\n") }] } }) + "\n");
  };
  return { source, main, helpers, coverage, readLines, lines };
}

test("through the session's index: two helpers' chunks tick, a gap and a read before the pass don't, an edit since keeps it", async (t) => {
  const f = await fixture(t);
  const [one, two] = f.helpers;
  await f.readLines(f.main, "src/early.js", 1, 30, 1);
  const start = at(5);
  await f.readLines(one, "src/long.js", 1, 12, 10);
  await f.readLines(two, "src/long.js", 13, 30, 11);
  await f.readLines(one, "src/gap.js", 1, 10, 12);
  await f.readLines(two, "src/gap.js", 12, 30, 13);
  // The file changes after it was read: its read stands as it was then.
  await writeFile(path.join(f.source, "src", "long.js"), f.lines(45));
  const files = ["src/long.js", "src/gap.js", "src/early.js", "src/never.js"].map((name) => ({ path: name }));
  const result = await passLedgerReads(f.coverage, { start, files });
  assert.deepEqual(Object.fromEntries(result.files), {
    "src/long.js": { at: at(11), agent: "helper", transcript: two, total: 30 },
    "src/gap.js": null,
    "src/early.js": null,
    "src/never.js": null
  });
  assert.deepEqual(result.unmeasured, []);
  // The same window from before the main agent's read counts it.
  assert.deepEqual((await passLedgerReads(f.coverage, { start: at(0), files: [{ path: "src/early.js" }] })).files.get("src/early.js"),
    { at: at(1), agent: "main", transcript: f.main, total: 30 });
});
