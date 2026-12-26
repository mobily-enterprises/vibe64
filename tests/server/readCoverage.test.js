import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import {
  coverageCommandSource, createAgentCoverageCommand, readCoverageCommandInput, readCoverageText
} from "../../packages/vibe64-terminals/src/server/readCoverage/agentCoverageCommand.js";

// Read coverage on its own: for any files and any window, which files the session's agents received in full, partly
// or not at all, with each read's evidence and whether it still matches the file. It knows nothing of plans or passes.
const FILES = {
  "src/a.js": "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  "src/b.js": Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
  "src/c.js": "export {};\n",
  "README.md": "# Shop\n"
};

async function fixture(t, { unmeasured = [], resolveTurn = async () => null, readSourceFile } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-read-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), text);
  }
  const main = path.join(root, "claude", "main.jsonl");
  await mkdir(path.join(root, "claude", "main", "subagents"), { recursive: true });
  await writeFile(main, "");
  const transcripts = { main: [main], helpers: [], unmeasured };
  const git = async (directory, args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" });
  const coverage = createReadCoverage({
    sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, stateDirectory: path.join(root, "state"), resolveTurn, git,
    ...(readSourceFile ? { readSourceFile } : {})
  });
  let calls = 0;
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const call = async (file, name, input, content, extra = {}) => {
    const id = `toolu_${++calls}`;
    const timestamp = new Date(clock += 1000).toISOString();
    await appendFile(file, JSON.stringify({ type: "assistant", cwd: source, timestamp,
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } }) + "\n");
    await appendFile(file, JSON.stringify({ type: "user", timestamp, ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(extra.isError ? { is_error: true } : {}) }] } }) + "\n");
    return timestamp;
  };
  // A Read and its result. `structured: false` is a Read as a helper agent's transcript keeps it (Claude Code 2.1.308):
  // only the numbered lines, a file's final newline shown as one more, empty, numbered line, and no toolUseResult.
  const read = async (name, { start = 1, limit = 2000, file = main, structured = true } = {}) => {
    const full = path.isAbsolute(name) ? name : path.join(source, name);
    const text = await readFile(full, "utf8");
    // Claude Code shows a line without its end, CRLF as LF.
    const lines = text.split(/\r?\n/u);
    if (lines.at(-1) === "") lines.pop();
    const returned = lines.slice(start - 1, start - 1 + limit);
    const shown = !structured && text.endsWith("\n") && start - 1 + limit >= lines.length ? [...returned, ""] : returned;
    return call(file, "Read", { file_path: full, offset: start, limit }, shown.map((line, index) => `${start + index}\t${line}`).join("\n"),
      structured ? { toolUseResult: { type: "text", file: { filePath: full, content: returned.join("\n"), numLines: returned.length, startLine: start, totalLines: lines.length } } } : {});
  };
  const bash = (command, output, file = main) => call(file, "Bash", { command }, output);
  const helper = async (name, brief) => {
    const file = path.join(root, "claude", "main", "subagents", `agent-${name}.jsonl`);
    await writeFile(file, JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: brief } }) + "\n");
    transcripts.helpers.push(file);
    return file;
  };
  const commit = (message) => {
    execFileSync("git", ["-C", source, "add", "-A"]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message]);
    return execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  };
  execFileSync("git", ["init", "-q", source]);
  return { root, source, main, coverage, read, bash, helper, transcripts, commit, content: (name) => readFile(path.join(source, name), "utf8") };
}

const byPath = (result) => Object.fromEntries(result.files.map((file) => [file.path, file]));

test("says which files were received in full, partly or not at all, with each read's evidence", async (t) => {
  const f = await fixture(t);
  await f.read("src/a.js");
  await f.read("src/b.js", { start: 1, limit: 10 });
  await f.read("src/b.js", { start: 11, limit: 5 });
  // Searches prove nothing.
  await f.bash("grep -n export src/c.js", "1:export {};");
  const result = await f.coverage.read({ files: ["src/a.js", "src/b.js", "src/c.js", "src/missing.js"] });
  const files = byPath(result);
  assert.deepEqual(result.counts, { files: 4, full: 1, partial: 1, none: 2 });
  assert.deepEqual(result.at, { tree: "working" });
  assert.equal(files["src/a.js"].status, "full");
  assert.equal(files["src/a.js"].lines, 3);
  assert.equal(files["src/a.js"].linesReceived, 3);
  const [evidence] = files["src/a.js"].reads;
  assert.deepEqual({ engine: evidence.engine, agent: evidence.agent, transcript: evidence.transcript, start: evidence.start,
    end: evidence.end, total: evidence.total, matches: evidence.matches },
  { engine: "claude", agent: "main", transcript: f.main, start: 1, end: 3, total: 3, matches: true });
  assert.match(evidence.hash, /^[a-f0-9]{64}$/u);
  assert.match(evidence.at, /^2026-12-06T10:00:\d\d(?:\.\d{3})?Z$/u);
  assert.equal(files["src/b.js"].status, "partial");
  assert.equal(files["src/b.js"].linesReceived, 15);
  assert.equal(files["src/b.js"].reads.length, 2);
  assert.equal(files["src/c.js"].status, "none");
  assert.deepEqual(files["src/missing.js"], { path: "src/missing.js", exists: false, lines: null, status: "none", linesReceived: 0, linesRead: [], staleReads: 0, reads: [] });
});

// PR-YP2CH49B, 23 Dec 2026, a project's Master pass: a deep run's part was refused three times for
// mobile/android/gradlew.bat (112 lines, CRLF) after two full Reads, as a file's lines kept their CR while the Read
// tool's lines, CRLF shown as LF, had none. A line ends at LF or CRLF, wherever it is read.
test("a full read of a file with CRLF or mixed line ends counts as one with LF does, by the Read tool or the shell", async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.source, "gradlew.bat"), "@echo off\r\nset A=1\r\n\r\nexit /b 0\r\n");
  await writeFile(path.join(f.source, "mixed.txt"), "one\r\ntwo\nthree\r\n");
  for (const name of ["cat.bat", "sed.bat", "numbered.bat", "part.bat"]) await writeFile(path.join(f.source, name), "rem a\r\nrem b\r\n");
  await f.read("gradlew.bat");
  await f.read("mixed.txt");
  // The shell prints the CRs.
  await f.bash("cat cat.bat", "rem a\r\nrem b\r\n");
  await f.bash("sed -n '1,2p' sed.bat", "rem a\r\nrem b\r\n");
  await f.bash("cat -n numbered.bat", "     1\trem a\r\n     2\trem b\r\n");
  await f.bash("cat -n part.bat; echo done", "     1\trem a\r\n     2\trem b\r\ndone\n");
  const names = ["gradlew.bat", "mixed.txt", "cat.bat", "sed.bat", "numbered.bat", "part.bat"];
  const files = byPath(await f.coverage.read({ files: names }));
  assert.deepEqual(names.map((name) => [files[name].status, files[name].lines, files[name].linesReceived]),
    [["full", 4, 4], ["full", 3, 3], ["full", 2, 2], ["full", 2, 2], ["full", 2, 2], ["full", 2, 2]]);
});

// A deep run since a commit names changed ranges (`path:start-end`), and a range counts once every line of it was read:
// a file says exactly which of its current lines its matching reads received, as joined runs of lines.
test("says which of a file's current lines were read, as joined runs, and a stale read gives none", async (t) => {
  const f = await fixture(t);
  await f.read("src/b.js", { start: 1, limit: 10 });
  await f.read("src/b.js", { start: 8, limit: 5 });
  await f.read("src/b.js", { start: 21, limit: 3 });
  await f.read("src/b.js", { start: 24, limit: 2 });
  const b = byPath(await f.coverage.read({ files: ["src/b.js"] }))["src/b.js"];
  assert.equal(b.status, "partial");
  assert.deepEqual(b.linesRead, [[1, 12], [21, 25]]);
  assert.equal(b.linesReceived, 17);
  await f.read("src/a.js");
  await writeFile(path.join(f.source, "src/a.js"), "const a = 10;\nconst b = 2;\nconst c = 3;\n");
  assert.deepEqual(byPath(await f.coverage.read({ files: ["src/a.js"] }))["src/a.js"].linesRead, []);
});

test("a read keeps its evidence after the file changes, and says it no longer matches", async (t) => {
  const f = await fixture(t);
  await f.read("src/a.js");
  // The file changes before Vibe64 first looks: the Read's own content still says what the agent received.
  await writeFile(path.join(f.source, "src/a.js"), "const a = 10;\nconst b = 2;\nconst c = 3;\n");
  const changed = byPath(await f.coverage.read({ files: ["src/a.js"] }))["src/a.js"];
  assert.equal(changed.status, "partial");
  assert.equal(changed.staleReads, 1);
  assert.equal(changed.reads[0].matches, false);
  await f.read("src/a.js");
  const reread = byPath(await f.coverage.read({ files: ["src/a.js"] }))["src/a.js"];
  assert.equal(reread.status, "full");
  assert.deepEqual(reread.reads.map((read) => read.matches), [false, true]);
});

// 23 Dec 2026: a deep run's every coverage query read each of its inventory's ~5,500 files in full, in the working
// tree, though its reads reached a few: a file no read reached is there or not, as at a commit.
test("a query in the working tree reads only the files its reads reached, at 500 files as at 5,000", async (t) => {
  const contentReads = [];
  const f = await fixture(t, { readSourceFile: (file) => {
    contentReads.push(file);
    return readFile(file, "utf8");
  } });
  const write = async (from, to) => {
    await mkdir(path.join(f.source, "inventory"), { recursive: true });
    await Promise.all(Array.from({ length: to - from }, (_, index) =>
      writeFile(path.join(f.source, "inventory", `file-${from + index}.js`), `export const n = ${from + index};\n`)));
  };
  const names = (count) => Array.from({ length: count }, (_, index) => `inventory/file-${index}.js`);
  await write(0, 500);
  for (const name of ["inventory/file-1.js", "inventory/file-2.js", "inventory/file-3.js"]) await f.read(name);
  for (const size of [500, 5000]) {
    if (size === 5000) await write(500, 5000);
    contentReads.length = 0;
    const result = await f.coverage.read({ files: [...names(size), "inventory/missing.js"] });
    assert.deepEqual(result.counts, { files: size + 1, full: 3, partial: 0, none: size - 2 });
    assert.deepEqual(contentReads.map((file) => path.relative(f.source, file)).sort(),
      ["inventory/file-1.js", "inventory/file-2.js", "inventory/file-3.js"]);
    const files = byPath(result);
    assert.deepEqual(files["inventory/file-9.js"], { path: "inventory/file-9.js", exists: true, lines: null, status: "none", linesReceived: 0, linesRead: [], staleReads: 0, reads: [] });
    assert.equal(files["inventory/missing.js"].exists, false);
  }
});

test("globs name every matching file, read or not, and shell prints count when they are exactly the files", async (t) => {
  const f = await fixture(t);
  await f.bash("cat -n src/a.js", (await f.content("src/a.js")).replace(/\n$/u, "").split("\n").map((line, index) => `${String(index + 1).padStart(6)}\t${line}`).join("\n"));
  await f.bash("sed -n '1,30p' src/b.js | head -n 5", "line 1\nline 2\nline 3\nline 4\nline 5");
  const result = await f.coverage.read({ files: ["src/*.js"] });
  assert.deepEqual(result.files.map((file) => [file.path, file.status]), [["src/a.js", "full"], ["src/b.js", "none"], ["src/c.js", "none"]]);
  assert.equal(byPath(result)["src/a.js"].reads[0].engine, "claude");
});

test("a window counts only the reads since a marker, a time or a turn", async (t) => {
  const turns = new Map();
  const f = await fixture(t, { resolveTurn: async (turn) => turns.get(turn) || null });
  await f.read("src/a.js");
  const marker = await f.coverage.mark();
  assert.equal(typeof marker, "string");
  const second = await f.read("src/c.js");
  turns.set("turn-2", second);
  await f.read("README.md");
  const sinceMarker = byPath(await f.coverage.read({ files: ["src/a.js", "src/c.js", "README.md"], since: { marker } }));
  assert.deepEqual([sinceMarker["src/a.js"].status, sinceMarker["src/c.js"].status, sinceMarker["README.md"].status], ["none", "full", "full"]);
  const sinceTime = byPath(await f.coverage.read({ files: ["src/c.js", "README.md"], since: { time: new Date(Date.parse(second) + 500).toISOString() } }));
  assert.deepEqual([sinceTime["src/c.js"].status, sinceTime["README.md"].status], ["none", "full"]);
  const sinceTurn = await f.coverage.read({ files: ["src/a.js", "src/c.js"], since: { turn: "turn-2" } });
  assert.deepEqual(sinceTurn.files.map((file) => file.status), ["none", "full"]);
  assert.equal(sinceTurn.since.time, second);
  await assert.rejects(f.coverage.read({ files: ["src/a.js"], since: { turn: "unknown" } }), { code: "vibe64_read_coverage_turn_unknown" });
  await assert.rejects(f.coverage.read({ files: ["src/a.js"], since: { marker: "not-a-marker" } }), { code: "vibe64_read_coverage_marker_invalid" });
});

// 24 Dec 2026: every agent of the session counts, whatever its brief says (a pass's ledger needs no run line in a
// helper's brief; the `--brief` filter for the deep run's `Deep run:` line is gone).
test("helper agents count, whatever their brief says", async (t) => {
  const f = await fixture(t);
  const named = await f.helper("one", "Read the server.\nRUN-42");
  const other = await f.helper("two", "Read the client.");
  await f.read("src/a.js", { file: named });
  await f.read("src/b.js", { file: other });
  const all = byPath(await f.coverage.read({ files: ["src/a.js", "src/b.js"] }));
  assert.deepEqual([all["src/a.js"].status, all["src/b.js"].status], ["full", "full"]);
  assert.equal(all["src/a.js"].reads[0].agent, "helper");
  assert.equal(all["src/a.js"].reads[0].transcript, named);
  assert.equal(all["src/b.js"].reads[0].transcript, other);
});

// 12 Dec 2026: a deep run's reviewers, all helper agents, Read 5,733 times and none counted (548 of 3,008 files):
// Claude Code keeps a helper's Read result as its numbered lines alone, without the toolUseResult the main
// conversation's has. Those lines count when they are the file's lines; an index built before they counted is read again.
test("a helper agent's Read counts from its numbered lines, and an index from before they counted is read again", async (t) => {
  const f = await fixture(t);
  const helper = await f.helper("one", "Deep run: Review the whole app.");
  await f.read("src/a.js", { file: helper, structured: false });
  await f.read("src/b.js", { file: helper, structured: false, limit: 10 });
  await f.read("src/c.js", { file: helper, structured: false });
  await f.read("README.md", { file: helper, structured: false });
  await writeFile(path.join(f.source, "README.md"), "# Shop\nNow changed.\n");
  const state = path.join(f.root, "state", "index.json");
  // The index as version 1 left it: every transcript read to its end, and no helper Read among its reads.
  await mkdir(path.dirname(state), { recursive: true });
  const ends = {};
  for (const transcript of [f.main, helper]) ends[transcript] = { offset: (await readFile(transcript)).length, kind: transcript === f.main ? "main" : "helper" };
  await writeFile(state, JSON.stringify({ schemaVersion: 1, transcripts: ends, reads: [] }));
  const files = byPath(await f.coverage.read({ files: ["src/a.js", "src/b.js", "src/c.js", "README.md"] }));
  assert.deepEqual(Object.values(files).map((file) => [file.path, file.status, file.linesReceived]),
    [["src/a.js", "full", 3], ["src/b.js", "partial", 10], ["src/c.js", "full", 1], ["README.md", "none", 0]]);
  assert.deepEqual(files["src/a.js"].reads.map(({ agent, start, end, total, matches }) => ({ agent, start, end, total, matches })),
    [{ agent: "helper", start: 1, end: 3, total: 3, matches: true }]);
  // Index schema 3 since 23 Dec 2026 (its reads in reads.jsonl): a version 1 index is still read again from the start.
  assert.equal(JSON.parse(await readFile(state, "utf8")).schemaVersion, 3);
});

// 12 Dec 2026: 108 of the files a project's deep run never counted were printed whole by commands that did more than
// read: a ledger written first (often a here-document), a grep or ls beside it, a `cd … &&` before a `for` loop. Each
// read in such a command counts when what it prints is in the output whole, line for line.
test("a read inside a longer command counts when what it prints is in the output whole", async (t) => {
  const f = await fixture(t);
  const numbered = (text, from = 1) => text.replace(/\n$/u, "").split("\n").map((line, index) => `${String(from + index).padStart(6)}\t${line}`).join("\n");
  const a = await f.content("src/a.js");
  const b = await f.content("src/b.js");
  const c = await f.content("src/c.js");
  // README.md has changed since this read: what it showed no longer counts, and src/a.js, printed after it under the
  // numbers that followed on from its old length, still does.
  await f.bash("printf '# Ledger\\n' > ledger.md; cat -n README.md src/a.js; grep -n line src/c.js",
    `${numbered(`# The shop\nas it was\n${a}`)}\n`);
  await f.bash("cat > ledger.md <<'EOF'\n- [read] src/c.js — it's \"done\"\nEOF\ncd src && for f in c.js README.md; do echo \"=== $f\"; cat -n \"$f\" 2>/dev/null; done",
    `=== c.js\n${numbered(c)}\n=== README.md`);
  await f.bash("cat -n src/b.js | sed -n '1,5p'; ls src", `${numbered(b).split("\n").slice(0, 5).join("\n")}\na.js\nb.js\nc.js`);
  // A read whose output never came (its && never ran) counts nothing, nor does a part the reader can't work out.
  await f.bash("grep -q nothing src/a.js && cat -n README.md; cat -n $(echo README.md)", "");
  const files = byPath(await f.coverage.read({ files: ["src/a.js", "src/b.js", "src/c.js", "README.md"] }));
  assert.deepEqual(Object.values(files).map((file) => [file.path, file.status, file.linesReceived]),
    [["src/a.js", "full", 3], ["src/b.js", "partial", 5], ["src/c.js", "full", 1], ["README.md", "none", 0]]);
});

// A shell read names its files relative to the directory it runs in: a `cd <dir> &&` or `cd <dir>;` before it, and a
// loop after such a `cd` or with its own `cd` inside, resolve each path against the directory in effect. It still counts only when its output is
// the whole file or a full range, and a `cd` out of the source reads files that are not the source's.
test("a shell read with relative paths after a cd counts each file in the directory it ran in", async (t) => {
  const f = await fixture(t);
  const numbered = (text, from = 1) => text.replace(/\n$/u, "").split("\n").map((line, index) => `${String(from + index).padStart(6)}\t${line}`).join("\n");
  const put = async (name, text) => {
    await mkdir(path.dirname(path.join(f.source, name)), { recursive: true });
    await writeFile(path.join(f.source, name), text);
  };
  const files = {
    "pkg/src/a.js": "export const a = 1;\n", "pkg/src/semi.js": "export const semi = 1;\n",
    "pkg/a.js": "one\n", "pkg/b.js": "two\nthree\n", "pkg/lib/x.js": "x\n", "pkg/lib/y.js": "y\nyy\n",
    "pkg/lib/z.js": "lib z\n", "pkg/src/z.js": "src z\nend\n", "pkg/head.js": "h1\nh2\nh3\nh4\n", "pkg/outside.js": "same text\n"
  };
  for (const [name, text] of Object.entries(files)) await put(name, text);
  // A copy outside the source, the same text at the same relative name.
  const outside = path.join(f.root, "elsewhere");
  await mkdir(path.join(outside, "pkg"), { recursive: true });
  await writeFile(path.join(outside, "pkg/outside.js"), files["pkg/outside.js"]);
  await f.bash("cd pkg && cat -n src/a.js", `${numbered(files["pkg/src/a.js"])}\n`);
  await f.bash("cd pkg/src; cat -n semi.js", `${numbered(files["pkg/src/semi.js"])}\n`);
  await f.bash("cd pkg && for f in a.js b.js; do cat -n \"$f\"; done", `${numbered(files["pkg/a.js"])}\n${numbered(files["pkg/b.js"])}\n`);
  await f.bash("cd pkg; cd lib; for f in x.js y.js; do echo \"== $f\"; cat \"$f\"; done", "== x.js\nx\n== y.js\ny\nyy\n");
  // A loop whose body moves: each read in the directory its iteration is in.
  await f.bash("for d in pkg/lib pkg/src; do cd \"$d\" && cat -n z.js; cd ../..; done",
    `${numbered(files["pkg/lib/z.js"])}\n${numbered(files["pkg/src/z.js"])}\n`);
  // A head is no read, nor is a file outside the source.
  await f.bash("cd pkg && head -n 4 head.js", files["pkg/head.js"]);
  await f.bash(`cd ${outside} && cat -n pkg/outside.js`, `${numbered(files["pkg/outside.js"])}\n`);
  const result = byPath(await f.coverage.read({ files: Object.keys(files) }));
  assert.deepEqual(Object.keys(files).map((name) => [name, result[name].status]), [
    ["pkg/src/a.js", "full"], ["pkg/src/semi.js", "full"], ["pkg/a.js", "full"], ["pkg/b.js", "full"],
    ["pkg/lib/x.js", "full"], ["pkg/lib/y.js", "full"], ["pkg/lib/z.js", "full"], ["pkg/src/z.js", "full"],
    ["pkg/head.js", "none"], ["pkg/outside.js", "none"]
  ]);
});

// 26 Dec 2026: a pass's ledger never ticked eight files an agent had printed whole through a loop variable, and it read
// them again one by one. A `for` loop over literal names reads each one its variable takes, quoted or not, with a step
// in its body that prints something else (a `printf` header, a `wc -l`) beside it; a loop over anything that cannot be
// worked out for certain (a substitution, a variable set elsewhere, a glob that matches nothing) reads nothing.
test("a for loop over literal names counts each file its variable prints, and anything it cannot work out none", async (t) => {
  const f = await fixture(t);
  const numbered = (text) => text.replace(/\n$/u, "").split("\n").map((line, index) => `${String(index + 1).padStart(6)}\t${line}`).join("\n");
  const files = {
    "loop/a.js": "export const a = 1;\n", "loop/b.js": "const b = 2;\nexport { b };\n", "loop/c.js": "c\n", "loop/d.js": "d\ndd\n",
    "loop/e.js": "e one\n", "loop/g.js": "g one\ng two\n", "loop/sub.js": "sub\n", "loop/env.js": "env\n",
    "loop/q.js": "q\n", "loop/r.js": "r\n", "loop/moved.js": "moved\n"
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(f.source, name)), { recursive: true });
    await writeFile(path.join(f.source, name), text);
  }
  await f.bash("for f in loop/a.js loop/b.js; do sed -n '1,400p' \"$f\"; done", `${files["loop/a.js"]}${files["loop/b.js"]}`);
  await f.bash("for f in loop/c.js loop/d.js; do cat $f; done", `${files["loop/c.js"]}${files["loop/d.js"]}`);
  await f.bash("for f in loop/e.js loop/g.js; do printf '== %s\\n' \"$f\"; wc -l \"$f\"; cat -n \"$f\"; done",
    `== loop/e.js\n1 loop/e.js\n${numbered(files["loop/e.js"])}\n== loop/g.js\n2 loop/g.js\n${numbered(files["loop/g.js"])}\n`);
  // What the loop takes cannot be worked out: its files are none, whatever the output shows.
  await f.bash("for f in $(ls loop/sub.js); do cat \"$f\"; done", files["loop/sub.js"]);
  await f.bash("for f in $NAMES; do cat \"$f\"; done", files["loop/env.js"]);
  await f.bash("for f in loop/*.none; do cat \"$f\"; done", files["loop/env.js"]);
  // A body that sets the variable again prints another file: the one the loop named is not in the output, so it is none.
  await f.bash("for f in loop/q.js; do f=loop/r.js; cat \"$f\"; done", files["loop/r.js"]);
  // A body whose `cd` cannot be worked out reads nothing.
  await f.bash("for f in moved.js; do cd \"$(echo loop)\"; cat \"$f\"; done", files["loop/moved.js"]);
  const result = byPath(await f.coverage.read({ files: Object.keys(files) }));
  assert.deepEqual(Object.keys(files).map((name) => [name, result[name].status]), [
    ["loop/a.js", "full"], ["loop/b.js", "full"], ["loop/c.js", "full"], ["loop/d.js", "full"],
    ["loop/e.js", "full"], ["loop/g.js", "full"], ["loop/sub.js", "none"], ["loop/env.js", "none"],
    ["loop/q.js", "none"], ["loop/r.js", "none"], ["loop/moved.js", "none"]
  ]);
});

// 12 Dec 2026: a deep run's every `plan read` failed with "Maximum call stack size exceeded" once an agent had printed a
// log of 200,000 lines whole: each line of a shell read went into one call as a spread argument.
test("a shell read of a file of hundreds of thousands of lines counts it, line for line", async (t) => {
  const f = await fixture(t);
  const lines = Array.from({ length: 200_000 }, (_, index) => `log line ${index + 1}`);
  await writeFile(path.join(f.source, "run.log"), `${lines.join("\n")}\n`);
  await f.bash("cat run.log", `${lines.join("\n")}\n`);
  const files = byPath(await f.coverage.read({ files: ["run.log"] }));
  assert.deepEqual([files["run.log"].status, files["run.log"].linesReceived], ["full", 200_000]);
});

// 12 Dec 2026: a project's deep run could never count its route files (`src/pages/account/[section].vue`): every name was
// taken as a glob when it held a glob's characters, and `[section]` matched only `s.vue`, `e.vue` and the like.
test("a name that is a file is that file, a glob's characters in it or not", async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.source, "src/pages"), { recursive: true });
  await writeFile(path.join(f.source, "src/pages/[slug].vue"), "<template>\n  <p>page</p>\n</template>\n");
  await f.read("src/pages/[slug].vue");
  const named = await f.coverage.read({ files: ["src/pages/[slug].vue"] });
  assert.deepEqual(named.files.map((file) => [file.path, file.status, file.linesReceived]), [["src/pages/[slug].vue", "full", 3]]);
  // A glob is still a glob.
  const globbed = await f.coverage.read({ files: ["src/pages/*.vue"] });
  assert.deepEqual(globbed.files.map((file) => file.path), ["src/pages/[slug].vue"]);
});

// 24 Dec 2026, security pass: read coverage runs in the editor, which can read what the session's units cannot, and
// `coverage read ../../../<folder>/**` listed and stat'ed files outside the session's source. A name must be the
// source's or a listed connected copy's, refused before any file is looked at; one that leads out through a link is
// not there, even when a read of it was recorded.
test("a query names only the session's source and its connected copies, and refuses any other name", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.root, "private");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "secret.txt"), "token = s3cret\n");
  await symlink(outside, path.join(f.source, "linked"));
  for (const name of ["../private/secret.txt", "../private/**", "../../*", path.join(outside, "secret.txt"),
    "src/../../private/secret.txt", "{..,src}/private/*", "src/{x,..}/private/*", "../connected/shop/x.js", ".."]) {
    await assert.rejects(f.coverage.read({ files: ["src/a.js", name] }), { code: "vibe64_read_coverage_path_outside" }, name);
  }
  await f.read(path.join(f.source, "linked", "secret.txt"));
  const linked = byPath(await f.coverage.read({ files: ["linked/secret.txt"] }))["linked/secret.txt"];
  assert.deepEqual([linked.exists, linked.lines, linked.status, linked.linesReceived], [false, null, "none", 0]);
  assert.deepEqual((await f.coverage.read({ files: ["linked/*", "linked/**/*.txt"] })).files, []);
  // A listed connected copy is named from the source's root, and its files count as the source's do.
  const shop = path.join(f.root, "connected", "shop");
  await mkdir(shop, { recursive: true });
  await writeFile(path.join(shop, "x.js"), "export const x = 1;\n");
  await f.read(path.join(shop, "x.js"));
  const connected = createReadCoverage({ sourceRoot: f.source, connectedRoots: [shop], transcripts: async () => f.transcripts,
    stateDirectory: path.join(f.root, "connected-state"), resolveTurn: async () => null });
  assert.deepEqual((await connected.read({ files: ["../connected/shop/*.js"] })).files.map((file) => [file.path, file.status]),
    [["../connected/shop/x.js", "full"]]);
  await assert.rejects(connected.read({ files: ["../connected/other/x.js"] }), { code: "vibe64_read_coverage_path_outside" });
  await assert.rejects(connected.read({ files: ["../connected/shop/../../private/secret.txt"] }), { code: "vibe64_read_coverage_path_outside" });
});

// 11 Dec 2026: every `vibe64-helper coverage` printed "The coverage command failed." and exited 1, its answer
// thrown away: the command took only an answer with ok true, which the session's control never sent.
test("vibe64-helper coverage prints the session control's answer and exits 0", async (t) => {
  const f = await fixture(t);
  await f.read("src/a.js");
  const command = createAgentCoverageCommand({ runInSessionProject: (_sessionId, operation) => operation({}), coverageFor: async () => f.coverage });
  const answers = [await command("session-1", { args: ["read", "src/a.js"] }), await command("session-1", { args: ["mark"] })];
  const socketPath = path.join(f.root, "control.sock");
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const answer = JSON.parse(body).args[0] === "mark" ? answers[1] : answers[0];
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const helper = path.join(f.root, "vibe64-coverage.mjs");
  await writeFile(helper, coverageCommandSource("VIBE64_TEST_COVERAGE_CONTROL", ""));
  const env = { PATH: process.env.PATH,
    VIBE64_TEST_COVERAGE_CONTROL: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { cwd: f.root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
  const read = await run(["read", "src/a.js"]);
  assert.deepEqual([read.exitCode, read.stderr], [0, ""]);
  assert.equal(read.stdout, `${answers[0].text}\n`);
  assert.match(read.stdout, /^1 file, as it is in the working tree: 1 read in full, 0 partly, 0 not at all\.\nfull {5}src\/a\.js {2}3 of 3 lines\n$/u);
  const mark = await run(["mark"]);
  assert.deepEqual([mark.exitCode, mark.stdout], [0, `${JSON.stringify(answers[1].coverage)}\n`]);
});

test("Codex reads count with their engine, a saved output counts once read to its end, and an unmeasured engine is named", async (t) => {
  const f = await fixture(t, { unmeasured: ["OpenCode"] });
  const rollout = path.join(f.root, "rollout.jsonl");
  await writeFile(rollout, "");
  f.transcripts.main.push(rollout);
  await appendFile(rollout, JSON.stringify({ timestamp: "2026-12-06T11:00:00Z", type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c1",
    arguments: JSON.stringify({ cmd: "cat README.md", workdir: f.source }) } }) + "\n");
  await appendFile(rollout, JSON.stringify({ timestamp: "2026-12-06T11:00:01Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1",
    output: `Chunk ID: 1\nWall time: 0.0 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\n${await f.content("README.md")}` } }) + "\n");
  const saved = path.join(f.root, "claude", "main", "tool-results", "x.txt");
  await mkdir(path.dirname(saved), { recursive: true });
  await writeFile(saved, await f.content("src/b.js"));
  await f.bash("cat src/b.js", `<persisted-output>\nOutput too large (31KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\nline 1\n</persisted-output>`);
  const before = await f.coverage.read({ files: ["README.md", "src/b.js"] });
  assert.deepEqual(before.unmeasured, ["OpenCode"]);
  assert.deepEqual(before.files.map((file) => [file.path, file.status, file.reads[0]?.engine]), [["README.md", "full", "codex"], ["src/b.js", "none", undefined]]);
  await f.read(saved);
  assert.equal(byPath(await f.coverage.read({ files: ["src/b.js"] }))["src/b.js"].status, "full");
});

test("vibe64-helper coverage reads its options and paths, and prints one line per file", () => {
  assert.deepEqual(readCoverageCommandInput(["read", "--since-turn", "t1", "--json", "src/**"]),
    { operation: "read", files: ["src/**"], since: { turn: "t1" }, json: true });
  assert.deepEqual(readCoverageCommandInput(["read", "--since-time=2026-12-06T10:00:00Z", "a.js"]),
    { operation: "read", files: ["a.js"], since: { time: "2026-12-06T10:00:00Z" }, json: false });
  assert.deepEqual(readCoverageCommandInput(["read", "--at", "HEAD", "src/**"]),
    { operation: "read", files: ["src/**"], at: "HEAD", json: false });
  assert.deepEqual(readCoverageCommandInput(["mark"]), { operation: "mark", files: [], json: false });
  // The brief filter went with the deep run's `Deep run:` line (24 Dec 2026).
  assert.throws(() => readCoverageCommandInput(["read", "--brief", "Deep run: x", "a.js"]), { code: "vibe64_read_coverage_option_unknown" });
  assert.throws(() => readCoverageCommandInput(["read"]), { code: "vibe64_read_coverage_files_required" });
  assert.throws(() => readCoverageCommandInput(["read", "--since-time", "x", "--since-turn", "y", "a"]), { code: "vibe64_read_coverage_window_invalid" });
  assert.throws(() => readCoverageCommandInput(["read", "--verbose", "a"]), { code: "vibe64_read_coverage_option_unknown" });
  const text = readCoverageText({ at: { tree: "working" }, since: null, unmeasured: [], counts: { files: 3, full: 1, partial: 1, none: 1 }, files: [
    { path: "src/a.js", exists: true, lines: 3, status: "full", linesReceived: 3, staleReads: 0, reads: [{}] },
    { path: "src/b.js", exists: true, lines: 30, status: "partial", linesReceived: 15, staleReads: 1, reads: [{}, {}] },
    { path: "src/x.js", exists: false, lines: null, status: "none", linesReceived: 0, staleReads: 0, reads: [] }
  ] });
  assert.equal(text, [
    "3 files, as they are in the working tree: 1 read in full, 1 partly, 1 not at all.",
    "full     src/a.js  3 of 3 lines",
    "partial  src/b.js  15 of 30 lines (1 read no longer matches the file)",
    "none     src/x.js  not found"
  ].join("\n"));
});

test("at a commit: a read counts when what it received is that file's content there, whenever it was read", async (t) => {
  const f = await fixture(t);
  const first = f.commit("first");
  await f.read("src/a.js");
  await f.read("src/b.js", { start: 1, limit: 10 });
  // The file moves on after the read, and is committed: at the first commit the read still counts; at HEAD it does not.
  await writeFile(path.join(f.source, "src/a.js"), "const a = 10;\nconst b = 2;\nconst c = 3;\n");
  await writeFile(path.join(f.source, "src/new.js"), "export const added = true;\n");
  const second = f.commit("second");
  const atFirst = await f.coverage.read({ files: ["src/*.js"], at: first });
  assert.deepEqual(atFirst.at, { commit: first });
  assert.deepEqual(atFirst.files.map((file) => [file.path, file.status]), [["src/a.js", "full"], ["src/b.js", "partial"], ["src/c.js", "none"]]);
  const atHead = await f.coverage.read({ files: ["src/*.js"], at: "HEAD" });
  assert.deepEqual(atHead.at, { commit: second });
  assert.deepEqual(atHead.files.map((file) => [file.path, file.status]), [["src/a.js", "partial"], ["src/b.js", "partial"], ["src/c.js", "none"], ["src/new.js", "none"]]);
  assert.equal(byPath(atHead)["src/a.js"].reads[0].matches, false);
  // A read made before a marker still counts at a commit when no window is asked; a window narrows who read and when.
  const marker = await f.coverage.mark();
  assert.equal(byPath(await f.coverage.read({ files: ["src/a.js"], at: first }))["src/a.js"].status, "full");
  assert.equal(byPath(await f.coverage.read({ files: ["src/a.js"], at: first, since: { marker } }))["src/a.js"].status, "none");
  await assert.rejects(f.coverage.read({ files: ["src/a.js"], at: "no-such-commit" }), { code: "vibe64_read_coverage_commit_unknown" });
});

test("the text says which commit it judged at, and names an engine it cannot measure", () => {
  const text = readCoverageText({ at: { commit: "a".repeat(40) }, since: { turn: "t1", time: "2026-12-06T10:00:00Z" }, unmeasured: ["OpenCode"],
    counts: { files: 1, full: 0, partial: 0, none: 1 }, files: [{ path: "a.js", exists: true, lines: 2, status: "none", linesReceived: 0, staleReads: 0, reads: [] }] });
  assert.equal(text, [
    "1 file, as it is at commit aaaaaaaaaaaa: 0 read in full, 0 partly, 1 not at all.",
    "Counting reads since turn t1 (2026-12-06T10:00:00Z).",
    "Vibe64 cannot measure what OpenCode reads: its reads are not counted.",
    "none     a.js  0 of 2 lines"
  ].join("\n"));
});

// 23 Dec 2026: every query wrote a busy session's 18 MB index back, whether it had found anything or not.
test("a query that finds nothing new leaves the index as it was; a new read writes it", async (t) => {
  const f = await fixture(t);
  await f.read("src/a.js");
  await f.coverage.read({ files: ["src/a.js"] });
  const index = path.join(f.root, "state", "index.json");
  const text = await readFile(index, "utf8");
  // An hour ago, with no wait: a write now, in place or by replacing the file, would show another time or file.
  const past = new Date(Date.now() - 3_600_000);
  await utimes(index, past, past);
  const written = await stat(index);
  assert.equal(byPath(await f.coverage.read({ files: ["src/a.js"] }))["src/a.js"].status, "full");
  const after = await stat(index);
  assert.deepEqual([after.ino, after.mtimeMs], [written.ino, written.mtimeMs]);
  await f.read("src/c.js");
  assert.equal(byPath(await f.coverage.read({ files: ["src/c.js"] }))["src/c.js"].status, "full");
  assert.notEqual(await readFile(index, "utf8"), text);
});
