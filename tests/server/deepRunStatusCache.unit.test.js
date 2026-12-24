import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readDeepRunStatus, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";

// 23 Dec 2026: a plan view of a deep run over thousands of files ran a coverage query over the whole inventory and wrote
// deep-run.json each time. Its counts are kept with their key (the plan, the source's state, the coverage index's
// generation): a plan view whose key holds costs one Git call and no coverage query, at 50 files as at 5,000.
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

/** A session's deep run over `count` source files, its plan made, with Git calls and coverage queries counted. */
async function deepRun(t, count, plan = PLAN) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-cache-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  await writeFile(path.join(source, "README.md"), "# Shop\n");
  // In batches, within any machine's open-file limit.
  for (let start = 0; start < count; start += 500) {
    await Promise.all(Array.from({ length: Math.min(500, count - start) }, (_, offset) =>
      writeFile(path.join(source, "src", `file${start + offset}.js`), `export const n = ${start + offset};\n`)));
  }
  execFileSync("git", ["init", "-q", source]);
  // No background maintenance writing in the repository after a commit of thousands of files.
  execFileSync("git", ["-C", source, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", source, "config", "maintenance.auto", "false"]);
  execFileSync("git", ["-C", source, "add", "-A"]);
  execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "start"]);
  const sessionRoot = path.join(root, "session");
  const context = { session: { sessionId: "cache-session" }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const main = path.join(root, "claude", "main.jsonl");
  await mkdir(path.dirname(main), { recursive: true });
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: REQUEST } }) + "\n");
  const transcripts = { main: [main], helpers: [], unmeasured: [] };
  // `hold`: a promise each coverage query waits on before it starts, while one is set; `entered`, called as a query
  // begins to wait on it.
  const counted = { git: [], queries: 0, hold: null, entered: null };
  const git = async (directory, args, { input } = {}) => {
    counted.git.push(args.filter((arg, index) => arg !== "-c" && args[index - 1] !== "-c")[0]);
    return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", input });
  };
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => transcripts,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null, git });
  const sources = { sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, requestText: REQUEST, git,
    coverage: { ...coverage, read: async (query) => {
      counted.queries += 1;
      counted.entered?.();
      await counted.hold;
      return coverage.read(query);
    } } };
  let calls = 0;
  // Claude Code's Read of a whole file, as its transcript records it.
  const read = async (name) => {
    const file = path.join(source, name);
    const lines = (await readFile(file, "utf8")).replace(/\n$/u, "").split("\n");
    const id = `toolu_${++calls}`;
    await appendFile(main, JSON.stringify({ type: "assistant", cwd: source,
      message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } }) + "\n");
    await appendFile(main, JSON.stringify({ type: "user",
      toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }) + "\n");
  };
  await manageWorkPlan(context, { operation: "new", text: plan }, "senior", { deepRun: async () => sources });
  const record = path.join(sessionRoot, "plans", "deep-run.json");
  /** One plan view, and what it cost. */
  const view = async () => {
    counted.git.length = 0;
    counted.queries = 0;
    const status = await readDeepRunStatus(context, async () => sources);
    return { status, git: [...counted.git], queries: counted.queries };
  };
  /** The agent's plan write, from a read of the whole pair, and its coverage queries. */
  const write = async (text) => {
    counted.queries = 0;
    const page = await readWorkPlanPage(context);
    await manageWorkPlan(context, { operation: "write", text, expectedRevision: page.revision,
      expectedProgressRevision: page.progressRevision, readThrough: page.readThrough }, "junior", { agent: true, deepRun: async () => sources });
    return { queries: counted.queries };
  };
  return { read, view, write, record, main, context, counted };
}

/** The plan views whose costs are compared: after new reads came in (its counts worked out), then nothing changed. */
async function views(t, count) {
  const run = await deepRun(t, count);
  await run.read("README.md");
  const computed = await run.view();
  const kept = await run.view();
  assert.equal(computed.status.inventory, count + 1);
  assert.deepEqual(computed.status.parts.map((part) => part.readInFull), [0, 1]);
  assert.deepEqual(kept.status, computed.status);
  return { run, computed, kept };
}

test("a plan view costs the same Git calls and coverage queries at 50 inventory files as at 5,000", async (t) => {
  const small = await views(t, 50);
  const large = await views(t, 5000);
  assert.deepEqual([small.computed.git, small.computed.queries], [large.computed.git, large.computed.queries]);
  assert.equal(small.computed.queries, 1);
  // Nothing changed: the kept counts, one Git call (the source's state), and no coverage query.
  assert.deepEqual([small.kept.git, small.kept.queries], [["rev-parse"], 0]);
  assert.deepEqual([large.kept.git, large.kept.queries], [["rev-parse"], 0]);
});

test("a deep-run record without its counts' key is stale: its counts are worked out again, then kept", async (t) => {
  const { run } = await views(t, 50);
  const record = JSON.parse(await readFile(run.record, "utf8"));
  assert.ok(record.counts?.v && record.counts.head && record.counts.files, "the record keeps its counts with what they were worked out from");
  // A record an earlier release wrote: no counts, no key.
  delete record.counts;
  await writeFile(run.record, JSON.stringify(record) + "\n");
  const again = await run.view();
  assert.equal(again.queries, 1);
  assert.deepEqual(again.status.parts.map((part) => part.readInFull), [0, 1]);
  assert.equal((await run.view()).queries, 0);
});

// 23 Dec 2026 (the plan's review): a kept plan view or tick still asked the coverage for its generation, which parsed
// the whole coverage index (a busy session's is ~18 MB) and scanned the transcripts on every view. The generation is now
// read from the transcripts' and read log's places alone: a kept view parses no index, so it scans no transcript (a scan
// runs only after the index is parsed), and its cost doesn't grow with the stored read history.
test("a kept plan view parses no coverage index and scans no transcript, at 50 files as at 5,000", async (t) => {
  for (const count of [50, 5000]) {
    const { run, computed } = await views(t, count);
    const index = path.join(path.dirname(run.record), "read-coverage", "index.json");
    // An index no parse can read: a view that parsed it, or scanned a transcript into it, fails.
    await writeFile(index, "{");
    const kept = await run.view();
    assert.deepEqual([kept.status, kept.git, kept.queries], [computed.status, ["rev-parse"], 0], `${count} files`);
    assert.equal(await readFile(index, "utf8"), "{", "the kept view wrote no index");
  }
});

// The same for a tick its kept counts hold for: the agent marks the plan's cross-subsystem item built, which ticks no
// part, so the plan write consults the deep run's counts for every part and keeps them all (gateDeepRunChange).
test("a tick with kept counts parses no coverage index and scans no transcript", async (t) => {
  const plan = `${PLAN}- [ ] Cross-subsystem pass\n`;
  const run = await deepRun(t, 50, plan);
  await run.read("README.md");
  const computed = await run.view();
  assert.equal(computed.queries, 1);
  assert.deepEqual(computed.status.parts.map((part) => part.readInFull), [0, 1]);
  const index = path.join(path.dirname(run.record), "read-coverage", "index.json");
  // An index no parse can read: a tick that parsed it, or scanned a transcript into it, fails.
  await writeFile(index, "{");
  const ticked = plan.replace("- [ ] Cross-subsystem pass", "- [~] Cross-subsystem pass");
  assert.deepEqual(await run.write(ticked), { queries: 0 });
  assert.equal(await readFile(index, "utf8"), "{", "the tick wrote no index");
  // Its counts are kept for the plan as ticked: the next view makes no query either.
  const kept = await run.view();
  assert.deepEqual([kept.status.parts, kept.git, kept.queries], [computed.status.parts, ["rev-parse"], 0]);
});

// 23 Dec 2026, release 20261223-2ebc024: the running turn's own transcript grows at every tool call, which moved the
// kept counts' key, so every plan read and write of a Master pass worked its counts out again (a coverage query over the
// whole read history, a snapshot of the working tree, a Git log). A transcript that grew with no read in it keeps them.
test("a plan view after the transcript grew with no read in it keeps its counts, at 50 files as at 5,000", async (t) => {
  for (const count of [50, 5000]) {
    const { run, computed } = await views(t, count);
    await appendFile(run.main, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Next part." }] } }) + "\n");
    const kept = await run.view();
    assert.deepEqual([kept.status, kept.git, kept.queries], [computed.status, ["rev-parse"], 0], `${count} files`);
  }
});

// The same release worked a view's counts out under the plan's lock, so every plan read, write and outcome of the
// session queued behind one view for minutes. A plan read answers while a view is still counting.
test("a plan read answers while a deep run's view is still counting", async (t) => {
  const run = await deepRun(t, 50);
  await run.read("README.md");
  let release;
  run.counted.hold = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { run.counted.entered = resolve; });
  const counting = run.view();
  try {
    // The read starts only once the view is inside its coverage query, holding whatever it holds while it counts.
    const ended = counting.then(() => "ended", () => "ended");
    assert.equal(await Promise.race([entered.then(() => "counting"), ended]), "counting", "the view ended without a coverage query");
    let bound;
    // jskit-test: fixed-wait - a failure bound only: a plan read that waits for the view never answers before it
    const waited = new Promise((resolve) => { bound = setTimeout(() => resolve("waited"), 5000); });
    const answered = await Promise.race([readWorkPlanPage(run.context).then(() => "answered"), waited]);
    clearTimeout(bound);
    assert.equal(answered, "answered");
  } finally {
    release();
  }
  const { status, queries } = await counting;
  assert.equal(queries, 1);
  assert.deepEqual(status.parts.map((part) => part.readInFull), [0, 1]);
});

// A view worked out outside the plan's lock writes its record back only while the plan and the record are still the
// ones it counted from: a tick made meanwhile keeps the counts it stored for the plan as ticked.
test("a view that counted while a tick was written leaves the tick's counts in the record", async (t) => {
  const run = await deepRun(t, 50);
  await run.read("README.md");
  let release;
  run.counted.hold = new Promise((resolve) => { release = resolve; });
  const counting = run.view();
  // The view's coverage query waits; the tick, made meanwhile, runs whole (its own query waits on nothing).
  while (run.counted.queries < 1) await new Promise((resolve) => setImmediate(resolve));
  run.counted.hold = null;
  await run.write(PLAN.replace("- [ ] Part 2: the readme", "- [~] Part 2: the readme"));
  release();
  await counting;
  // The record keeps the tick's counts: the next view needs no coverage query.
  const after = await run.view();
  assert.deepEqual([after.git, after.queries], [["rev-parse"], 0]);
  assert.deepEqual(after.status.parts.map((part) => [part.mark, part.readInFull]), [[0, 0], [1, 1]]);
});

// 23 Dec 2026, release 54209cb: a Master pass's tick gated its deep run (a coverage query over every helper's reads)
// under the plan's lock; its caller gave up at 15 s, the gate went on, and every plan read of the session waited behind
// it. The gate is worked out outside the lock: a plan read, and a plan view, answer while a tick is still being gated.
test("a plan read and a plan view answer while a tick's deep-run gate is still counting", async (t) => {
  const run = await deepRun(t, 50);
  await run.read("README.md");
  await run.view();
  let release;
  run.counted.hold = new Promise((resolve) => { release = resolve; });
  const ticking = run.write(PLAN.replace("- [ ] Part 2: the readme", "- [~] Part 2: the readme"));
  try {
    // The tick is in its gate: its coverage query waits.
    while (run.counted.queries < 1) await new Promise((resolve) => setImmediate(resolve));
    let bound;
    // jskit-test: fixed-wait - a failure bound only: a plan read that waits for the gate never answers before it
    const waited = new Promise((resolve) => { bound = setTimeout(() => resolve("waited"), 5000); });
    const answered = await Promise.race([
      Promise.all([readWorkPlanPage(run.context), run.view()]).then(([page, viewed]) => ({ page, viewed })),
      waited
    ]);
    clearTimeout(bound);
    assert.notEqual(answered, "waited", "the plan read waited for the tick's gate");
    // The view is the plan as it was: the tick is not published while it is gated.
    assert.deepEqual(answered.viewed.status.parts.map((part) => part.mark), [0, 0]);
    assert.equal(answered.viewed.queries, 0);
  } finally {
    release();
  }
  await ticking;
  const after = await run.view();
  assert.deepEqual(after.status.parts.map((part) => [part.mark, part.readInFull]), [[0, 0], [1, 1]]);
  // A part's tick without its reads is still refused, gated outside the lock as it is.
  await assert.rejects(
    run.write(PLAN.replace("- [ ] Part 1: the source", "- [~] Part 1: the source").replace("- [ ] Part 2: the readme", "- [~] Part 2: the readme")),
    (error) => error.code === "vibe64_deep_run_unread"
  );
});
