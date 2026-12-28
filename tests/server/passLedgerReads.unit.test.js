import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { linesNotReceived, parseLedgerRanges, passLedgerReads, readInFull } from "../../packages/vibe64-terminals/src/server/passLedgerReads.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { recordHookEvent } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageHooks.js";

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

test("a file not read whole names the lines no read received, at the version its reads received most of", () => {
  // F20's reads as the hook recorded them before the fix: each 250-line range ending on a blank line lost it.
  const lost = new Set([4000, 7000]);
  const ranges = [];
  for (let start = 1; start <= 15_593; start += 250) {
    const end = Math.min(start + 249, 15_593);
    ranges.push(read(ONE, start, lost.has(end) ? end - 1 : end, 15_593, 5));
  }
  assert.equal(readInFull(ranges), null);
  assert.deepEqual(linesNotReceived(ranges), { total: 15_593, missing: [[4000, 4000], [7000, 7000]] });
  // Another version's reads cover less: the version read most is the one named.
  assert.deepEqual(linesNotReceived([read(ONE, 1, 10, 40, 5), read(TWO, 1, 30, 41, 6)]), { total: 41, missing: [[31, 41]] });
  // A ranged line names only its own ranges' missing lines, one past the version's end whole.
  assert.deepEqual(linesNotReceived([read(ONE, 1, 10, 30, 6)], [[3, 5], [20, 25], [31, 32]]), { total: 30, missing: [[20, 25], [31, 32]] });
  assert.equal(linesNotReceived([]), null);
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
  return { root, source, main, helpers, coverage, readLines, lines };
}

// F20, 26 Dec 2026, a project's Data pass: old/docs/development/verification-progress.md (15,593 lines, 956 KB) was read
// whole by a helper in 63 consecutive 250-line Reads, each complete, and never ticked. Claude Code's Read returns its
// lines joined by newlines, so a range whose last line is blank ends in a newline, and the hook took that newline for
// the file's last and dropped the blank line: the 12 ranges ending on one each left it unread.
test("a long file a helper Read whole in consecutive 250-line ranges, some ending on a blank line, ticks", async (t) => {
  const f = await fixture(t);
  const blankAtRangeEnd = new Set([1250, 4000, 4500, 7000, 9500, 10000, 11500, 12000, 13750, 14000, 14500, 15500]);
  const lines = Array.from({ length: 15_593 }, (_, index) => {
    const number = index + 1;
    if (blankAtRangeEnd.has(number) || (number % 9 === 0 && number % 250 !== 0)) return "";
    return `- ${number}: verification evidence, \`<tmp>/library-check-${number}.log\` `.padEnd(68, ".");
  });
  const name = "old/docs/development/verification-progress.md";
  const file = path.join(f.source, name);
  const text = `${lines.join("\n")}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  assert.ok(text.length > 900_000 && text.length < 1_000_000, `about the incident's 956 KB, not ${text.length}`);
  const start = new Date(Date.now() - 60_000).toISOString();
  // Claude Code's PostToolUse for a Read with offset and limit: the lines of its file split at newlines (its final
  // newline one more, empty, line), the range's joined by newlines.
  const all = text.split("\n");
  for (let offset = 1; offset <= all.length; offset += 250) {
    const range = all.slice(offset - 1, offset - 1 + 250);
    const recorded = await recordHookEvent({
      directory: path.join(f.root, "state"), sourceRoot: f.source, engine: "claude", event: {
        hook_event_name: "PostToolUse", tool_name: "Read", transcript_path: f.main, agent_id: "one", cwd: f.source,
        tool_use_id: `toolu_range_${offset}`, tool_input: { file_path: file, offset, limit: 250 },
        tool_response: { type: "text", file: { filePath: file, content: range.join("\n"), numLines: range.length, startLine: offset, totalLines: all.length } }
      }
    });
    assert.equal(recorded, 1, `the Read from line ${offset}`);
  }
  const result = await passLedgerReads(f.coverage, { start, files: [{ path: name }] });
  assert.deepEqual({ ...result.files.get(name), at: undefined }, { at: undefined, agent: "helper", transcript: f.helpers[0], total: 15_593 });
  const [covered] = (await f.coverage.read({ files: [name] })).files;
  assert.deepEqual([covered.status, covered.linesReceived, covered.staleReads], ["full", 15_593, 0]);
});

// The same in a transcript's Read result (toolUseResult): a range ending on a blank line lost it, its line count no
// longer matched numLines, and the read counted only if its numbered lines were still the file's when Vibe64 read the
// transcript, so a file edited since stayed unread.
test("a main agent's Read results ending on a blank line join up as they were, the file edited since", async (t) => {
  const f = await fixture(t);
  const name = "docs/notes.md";
  const file = path.join(f.source, name);
  const lines = ["# Notes", "first", "", "second", "third", "", "fourth"];
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.join("\n")}\n`);
  let calls = 0;
  const readRange = async (start, count) => {
    const id = `toolu_main_${++calls}`;
    const returned = lines.slice(start - 1, start - 1 + count);
    await appendFile(f.main, JSON.stringify({ type: "assistant", cwd: f.source, timestamp: at(10 + calls),
      message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file, offset: start, limit: count } }] } }) + "\n");
    await appendFile(f.main, JSON.stringify({ type: "user", timestamp: at(10 + calls),
      toolUseResult: { type: "text", file: { filePath: file, content: returned.join("\n"), numLines: returned.length, startLine: start, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: returned.map((line, index) => `${start + index}\t${line}`).join("\n") }] } }) + "\n");
  };
  await readRange(1, 3);
  await readRange(4, 3);
  await readRange(7, 1);
  // Edited before Vibe64 reads the transcript: the reads stand as they were.
  await writeFile(file, `${lines.join("\n").replace("first", "First")}\n`);
  const result = await passLedgerReads(f.coverage, { start: at(5), files: [{ path: name }] });
  assert.deepEqual(result.files.get(name), { at: at(13), agent: "main", transcript: f.main, total: 7 });
});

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

// #170 (support, 28 Dec 2026): the 15,593-line file read in line ranges still didn't tick. Claude Code counts a file's
// final newline as one more line (totalLines, and the last range's numLines and content): its middle ranges kept that
// count, while its last range, refused as "not the file's count", was taken from its numbered lines at the file's own
// count, one less, so the ranges never joined.
test("a main agent's Read results in ranges with Claude Code's line count, the final newline counted, join up", async (t) => {
  const f = await fixture(t);
  const name = "docs/progress.md";
  const file = path.join(f.source, name);
  const lines = ["# Progress", "one", "", "two", "three", "", "four"];
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.join("\n")}\n`);
  // Claude Code's view of the file: its lines and the empty one after its final newline.
  const claude = [...lines, ""];
  let calls = 0;
  const readRange = async (start, count) => {
    const id = `toolu_claude_${++calls}`;
    const returned = claude.slice(start - 1, start - 1 + count);
    await appendFile(f.main, JSON.stringify({ type: "assistant", cwd: f.source, timestamp: at(10 + calls),
      message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file, offset: start, limit: count } }] } }) + "\n");
    await appendFile(f.main, JSON.stringify({ type: "user", timestamp: at(10 + calls),
      toolUseResult: { type: "text", file: { filePath: file, content: returned.join("\n"), numLines: returned.length, startLine: start, totalLines: claude.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: returned.map((line, index) => `${start + index}\t${line}`).join("\n") }] } }) + "\n");
  };
  await readRange(1, 3);
  await readRange(4, 3);
  await readRange(7, 2);
  const result = await passLedgerReads(f.coverage, { start: at(5), files: [{ path: name }] });
  assert.ok(result.files.get(name), `read whole across its ranges: ${JSON.stringify(result.unreceived.get(name))}`);
});
