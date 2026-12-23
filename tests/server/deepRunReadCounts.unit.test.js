import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readDeepRunStatus, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planOwnChanges, planOwnChangesStart, planReviewKey } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";

// 23 Dec 2026, after hot patch 8d78ebf: in Master passes of 150 parts and 160 helpers, the first page of a plan read
// (the one with the deep run's counts) took 3 s one moment and over 15 s the next, and ticks 23-26 s. With helpers
// reading, every read brought new reads, so every plan view and tick worked out every part's counts again: a coverage
// query over the whole inventory and a snapshot of the working tree, holding the coverage index while it read the
// source, so a plan view that only needed the index's new reads waited behind a tick's whole query. A view now counts
// again only the parts whose files the new reads name, while the source is as the kept counts were worked out from, and
// a coverage query holds the index only while it takes its reads.
const REQUEST = "Review the whole app.";
const FILES = 20;
const LINES = 60;
const HELPER_BYTES = 200 * 1024;

/** A file of the source: `LINES` lines. */
const fileText = (part, index) => Array.from({ length: LINES }, (_, line) => `export const v${line} = ${part * 1000 + index + line};`).join("\n") + "\n";

/**
 * A session's deep run over `parts` parts of FILES files, its plan made, then each part's helper having read all but its
 * last file in full, in a transcript of real size, with coverage queries, the files they ask and snapshots of the
 * working tree counted. `hold`: a promise each read of a source file in a coverage query waits on, while set.
 */
async function deepRun(t, parts) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-reads-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionId = "reads-session";
  // A managed session's source, as the session readers accept one.
  const source = path.join(root, "sessions", "active", sessionId, "source");
  for (let part = 0; part < parts; part += 1) {
    await mkdir(path.join(source, "src", `p${part}`), { recursive: true });
    await Promise.all(Array.from({ length: FILES }, (_, index) => writeFile(path.join(source, "src", `p${part}`, `f${index}.js`), fileText(part, index))));
  }
  execFileSync("git", ["init", "-q", source]);
  // No background maintenance writing in the repository after a commit of thousands of files.
  execFileSync("git", ["-C", source, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", source, "config", "maintenance.auto", "false"]);
  const commit = (message) => {
    execFileSync("git", ["-C", source, "add", "-A"]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message]);
  };
  commit("start");
  const canonical = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const session = { sessionId, metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source",
    source_path: source, canonical_commit: canonical } };
  const claude = path.join(root, "claude");
  await mkdir(path.join(claude, "subagents"), { recursive: true });
  const main = path.join(claude, "main.jsonl");
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: REQUEST } }) + "\n");
  let calls = 0;
  // Claude Code's Read of a whole file, as its transcript records it.
  const readEntry = async (name) => {
    const file = path.join(source, name);
    const lines = (await readFile(file, "utf8")).replace(/\n$/u, "").split("\n");
    const id = `toolu_${++calls}`;
    return [
      { type: "assistant", cwd: source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } },
      { type: "user", toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }
    ].map((entry) => JSON.stringify(entry) + "\n").join("");
  };
  const reply = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(900) }] } }) + "\n";
  const transcripts = { main: [main], helpers: [], unmeasured: [] };
  /** A helper agent of the run, its brief carrying the run's request, then its replies (`bytes`) and its reads of `names`. */
  const helper = async (index, names, bytes = 0) => {
    const file = path.join(claude, "subagents", `agent-${index}.jsonl`);
    let text = JSON.stringify({ type: "user", message: { role: "user", content: `Reader ${index}: ${REQUEST} Read your files in full.` } }) + "\n";
    text += reply.repeat(Math.ceil(bytes / reply.length));
    for (const name of names) text += await readEntry(name);
    await writeFile(file, text);
    if (!transcripts.helpers.includes(file)) transcripts.helpers.push(file);
    return file;
  };
  // Each part's helper, started before the run's plan: its reads come after.
  const helpers = [];
  for (let part = 0; part < parts; part += 1) helpers.push(await helper(part, [], HELPER_BYTES));
  const counted = { queries: 0, asked: 0, snapshots: 0, hold: null, held: 0 };
  const sessionRoot = path.join(root, sessionId);
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => transcripts,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null,
    readSourceFile: async (file) => {
      if (counted.hold) {
        counted.held += 1;
        await counted.hold;
      }
      return readFile(file, "utf8");
    } });
  const sources = {
    sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, requestText: REQUEST,
    // A snapshot of the working tree, written as its own commit: own changes judged through the working tree itself
    // (`working`) take none.
    reviewed: async () => {
      const own = await planOwnChanges(session);
      if (!own.working) counted.snapshots += 1;
      return own;
    },
    reviewKey: () => planReviewKey(session),
    ownChangesStart: () => planOwnChangesStart(session),
    coverage: { ...coverage, read: (query) => {
      counted.queries += 1;
      counted.asked += query.files.length;
      return coverage.read(query);
    } }
  };
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const plan = ["# Review", "", `Deep run: ${REQUEST}`, "",
    ...Array.from({ length: parts }, (_, part) => [`- [ ] Part ${part + 1}: p${part}`, `  Files: \`src/p${part}/\``]).flat(), ""].join("\n");
  await manageWorkPlan(context, { operation: "new", text: plan }, "senior", { deepRun: async () => sources });
  for (const [part, file] of helpers.entries()) {
    let text = "";
    for (let index = 0; index < FILES - 1; index += 1) text += await readEntry(`src/p${part}/f${index}.js`);
    await appendFile(file, text);
  }
  const reset = () => Object.assign(counted, { queries: 0, asked: 0, snapshots: 0, held: 0 });
  /** One plan view, and what it cost. */
  const view = async () => {
    reset();
    const status = await readDeepRunStatus(context, async () => sources);
    return { status, queries: counted.queries, asked: counted.asked, snapshots: counted.snapshots };
  };
  /** The agent's plan write, from a read of the whole pair. */
  const write = async (text) => {
    const page = await readWorkPlanPage(context);
    return manageWorkPlan(context, { operation: "write", text, expectedRevision: page.revision,
      expectedProgressRevision: page.progressRevision, readThrough: page.readThrough }, "junior", { agent: true, deepRun: async () => sources });
  };
  const readInFull = (status) => status.parts.map((part) => part.readInFull);
  return {
    view, write, plan, helper, helpers, main, source, counted, commit, readInFull,
    // Another read by a helper already running.
    helperReads: async (index, name) => appendFile(helpers[index], await readEntry(name)),
    mainGrows: () => appendFile(main, reply)
  };
}

test("after a helper's read, a plan view counts again only the part it read, with no snapshot, at 15 parts as at 150", async (t) => {
  const measured = [];
  for (const parts of [15, 150]) {
    const run = await deepRun(t, parts);
    const first = await run.view();
    assert.deepEqual(run.readInFull(first.status), Array(parts).fill(FILES - 1), `${parts} parts: each part has all but one file read`);
    // Part 1's helper reads the file it had not.
    await run.helperReads(0, "src/p0/f19.js");
    const after = await run.view();
    assert.deepEqual(run.readInFull(after.status), [FILES, ...Array(parts - 1).fill(FILES - 1)], `${parts} parts: the read counts`);
    measured.push([after.queries, after.asked, after.snapshots]);
    // Nothing moved since: the kept counts, no query.
    const kept = await run.view();
    assert.deepEqual([kept.status, kept.queries], [after.status, 0], `${parts} parts`);
  }
  // One query of part 1's files, at 15 parts as at 150, and the working tree's snapshot kept from the counts before.
  assert.deepEqual(measured, [[1, FILES, 0], [1, FILES, 0]]);
});

test("a plan view's kept counts follow a new helper's reads, the session's own commit and its own edit, counting only the part each moved", async (t) => {
  const run = await deepRun(t, 15);
  await run.view();
  // A new helper agent of the run reads part 3's last file: only part 3 is counted again.
  await run.helper(99, ["src/p2/f19.js"]);
  const helped = await run.view();
  assert.deepEqual(run.readInFull(helped.status).slice(0, 4), [FILES - 1, FILES - 1, FILES, FILES - 1]);
  assert.deepEqual([helped.queries, helped.asked, helped.snapshots], [1, FILES, 0]);
  // A commit deletes part 4's unread file, which then needs no read: only part 4, whose file the commit changed, is
  // counted again, with no snapshot of the working tree (23 Dec 2026, hot patch 2: any commit or edit counted every part
  // again, after a snapshot).
  await rm(path.join(run.source, "src", "p3", "f19.js"));
  run.commit("Remove p3/f19.js");
  const committed = await run.view();
  assert.deepEqual(run.readInFull(committed.status).slice(0, 5), [FILES - 1, FILES - 1, FILES, FILES, FILES - 1]);
  assert.deepEqual([committed.queries, committed.asked, committed.snapshots], [1, FILES, 0]);
  // The session's own edit of a file read in full keeps it read: only its part is counted again.
  await writeFile(path.join(run.source, "src", "p4", "f0.js"), "export const edited = true;\n");
  const edited = await run.view();
  assert.deepEqual([edited.queries, edited.asked, edited.snapshots], [1, FILES, 0]);
  assert.equal(run.readInFull(edited.status)[4], FILES - 1, "the session's own edit keeps its file read");
  // Then reads come in again: only the part read is counted again, with the snapshot kept.
  await run.helperReads(5, "src/p5/f19.js");
  const again = await run.view();
  assert.deepEqual(run.readInFull(again.status).slice(4, 7), [FILES - 1, FILES, FILES - 1]);
  assert.deepEqual([again.queries, again.asked, again.snapshots], [1, FILES, 0]);
});

// The intermittent shape: a tick's gate works out its part's counts (a coverage query reading the source) while the
// running turn's transcript grows and the agent reads the plan again. The view's counts hold (no read came in), but the
// view asked the coverage index for its reads, which waited for the tick's whole query.
test("a plan view answers while a tick's coverage query is still reading the source, at 150 parts", async (t) => {
  const run = await deepRun(t, 150);
  await run.helperReads(0, "src/p0/f19.js");
  const before = await run.view();
  assert.equal(run.readInFull(before.status)[0], FILES);
  let release;
  run.counted.hold = new Promise((resolve) => { release = resolve; });
  const ticking = run.write(run.plan.replace("- [ ] Part 1: p0", "- [~] Part 1: p0"));
  try {
    // The tick's coverage query is reading part 1's files.
    while (run.counted.held < 1) await new Promise((resolve) => setImmediate(resolve));
    await run.mainGrows();
    let bound;
    // jskit-test: fixed-wait - a failure bound only: a plan view that waits for the tick's query never answers before it
    const waited = new Promise((resolve) => { bound = setTimeout(() => resolve("waited"), 5000); });
    const answered = await Promise.race([run.view(), waited]);
    clearTimeout(bound);
    assert.notEqual(answered, "waited", "the plan view waited for the tick's coverage query");
    assert.deepEqual([answered.status.parts, answered.queries], [before.status.parts, 0], "the view's counts are kept");
  } finally {
    release();
    run.counted.hold = null;
  }
  await ticking;
  const after = await run.view();
  assert.deepEqual(after.status.parts.slice(0, 2).map((part) => [part.mark, part.readInFull]), [[1, FILES], [0, FILES - 1]]);
});
