import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readDeepRunStatus, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { FILES, deepRunAtSize, fileName } from "./deepRunAtSizeFixture.js";

// 23 Dec 2026, hot patch 3 under a Master pass's load (152 parts, ~5,700 files, 7 helpers editing, reading and
// committing at once): a plan read counted for 86 s (counts 78 s), and the reads that joined it waited 25 to 70 s. A
// commit of the working tree's changes listed files in every part, so every part was counted again; a tick worked out
// every part the helpers had moved; and only a count of every part answered early. Under that load each command now
// counts only the parts whose files moved, a commit of the working tree as it is moves none, a tick judges only the
// part it raises, and every view, one that joined a count too, answers from the last counts once a count runs long.
const SIZE = { parts: 150, dirtyPerPart: 9 };
const HELPERS = 7;

/** A plan command's stages that time nothing and keep what the deep run's count notes (planCommandStages.js `note`). */
function noting() {
  const notes = [];
  return { notes, stages: { time: (_name, operation) => operation(), add: () => {}, note: (name, value) => notes.push({ name, ...value }) } };
}

/** The parts a run's coverage queries asked about since `reset`, by number. */
const askedParts = (run) => [...new Set(run.counted.asked.map((name) => Number(/^src\/p(\d+)\//u.exec(name)?.[1])))].sort((a, b) => a - b);
const reset = (run) => Object.assign(run.counted, { git: [], hashed: 0, sourceReads: 0, queries: 0, asked: [], snapshots: 0 });

/** A plan view with the command's stages noting, and what it cost. */
async function view(run, options = {}) {
  const { notes, stages } = noting();
  const status = await readDeepRunStatus(run.context, async () => run.sources, { stages, ...options });
  return { status, notes };
}

/** The agent's tick of a part, with its stages noting: the parts its gate asked about, its notes and any refusal. */
async function tick(run, text, part) {
  const ticked = text.replace(`- [ ] Part ${part + 1}: p${part}\n`, `- [~] Part ${part + 1}: p${part}\n`);
  const page = await readWorkPlanPage(run.context);
  const { notes, stages } = noting();
  reset(run);
  const refused = await manageWorkPlan(run.context, { operation: "write", text: ticked, expectedRevision: page.revision,
    expectedProgressRevision: page.progressRevision, readThrough: page.readThrough }, "junior",
  { agent: true, deepRun: async () => run.sources, stages }).then(() => null, (error) => error);
  return { refused, notes, parts: askedParts(run), text: refused ? text : ticked };
}

/** Each part's counts as a count of every part afresh gives them: the record's kept counts dropped first. */
async function afresh(run, root) {
  const file = path.join(root, "at-size-session", "plans", "deep-run.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  const kept = record.counts;
  delete record.counts;
  await writeFile(file, JSON.stringify(record) + "\n");
  const counted = await run.viewSettled();
  return { parts: counted.status.parts.map((part) => [part.readInFull, part.missing]), kept };
}

// One deep run at its size for the file's tests, which run in order.
let shared = null;
async function atSize(t) {
  if (shared) return shared;
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-load-"));
  const run = await deepRunAtSize(t, { root, ...SIZE });
  await run.view();
  shared = { root, run, text: run.plan };
  return shared;
}
test.after(() => shared && rm(shared.root, { recursive: true, force: true, maxRetries: 5 }));

// Measured 4.6 s on a 2-CPU test machine on 23 Dec 2026 with the fast-import fixture (about 6 s on the slower host office;
// 15 s there with the earlier fixture): a 150-part run over 5,550 files in real Git, fourteen helpers' reads, edits, a
// commit of the whole working tree and a tick. Twice its measure, above the 10 s default a host of that speed nears.
const LOAD_TIMEOUT_MS = 12_000;

test("under a pass's load, each plan view and tick counts only the parts that moved, a commit of the working tree moves none, and no count is of every part", { timeout: LOAD_TIMEOUT_MS }, async (t) => {
  const { root, run, text } = await atSize(t);
  const notes = [];
  const counted = [];
  // Round 1: seven helpers edit a file of their part they had read as HEAD has it and read their part's last file,
  // while the agent views the plan.
  reset(run);
  const helpers = (from) => Array.from({ length: HELPERS }, async (_, index) => {
    const part = from + index;
    await run.edit(part, 10);
    await run.helperReads(part, [fileName(part, FILES - 1)]);
  });
  const [first] = await Promise.all([view(run), ...helpers(20)]);
  notes.push(...first.notes);
  counted.push(...askedParts(run));
  // The pass commits every change of the working tree (`git add -A`, ~1,350 files in every part), the next seven helpers
  // read their part's last file, and the agent ticks part 21, which its helper read in full.
  run.commit("The pass's fixes");
  await Promise.all(Array.from({ length: HELPERS }, (_, index) => run.helperReads(27 + index, [fileName(27 + index, FILES - 1)])));
  const ticked = await tick(run, text, 20);
  assert.equal(ticked.refused, null, "part 21 is read in full: its own edit, now committed, keeps it read");
  shared.text = ticked.text;
  // A tick judges the part it raises, nothing the helpers or the commit moved.
  assert.deepEqual(ticked.parts, [20]);
  notes.push(...ticked.notes);
  // The view after them counts the parts the helpers moved, and none the commit did.
  reset(run);
  const after = await view(run);
  notes.push(...after.notes);
  counted.push(...askedParts(run));
  const settled = await run.viewSettled();
  const moved = new Set([...Array.from({ length: 2 * HELPERS }, (_, index) => 20 + index)]);
  assert.deepEqual([...new Set(counted)].filter((part) => !moved.has(part)), [], `only moved parts were counted: ${[...new Set(counted)]}`);
  // Every count noted what it asked, and none was of every part for a reason that drops every kept count.
  assert.ok(notes.filter((note) => note.name === "deepRunCounts").length >= 2, "each count noted what it asked");
  assert.deepEqual(notes.filter((note) => note.again), [], "no count of every part");
  const shown = settled.status.parts.map((part) => [part.readInFull, part.missing]);
  assert.deepEqual(shown.slice(20, 34), Array.from({ length: 2 * HELPERS }, () => [FILES, 0]));
  // And the counts are those a count of every part afresh gives.
  const fresh = await afresh(run, root);
  assert.deepEqual(shown, fresh.parts);
});

test("a view that joins a count answers from the last counts, refreshing, once the count runs past its bound", async (t) => {
  const { run } = await atSize(t);
  await run.viewSettled();
  // A helper reads part 51's last file: the next view counts that part, and its coverage query is held.
  await run.helperReads(50, [fileName(50, FILES - 1)]);
  let release;
  run.counted.hold = new Promise((resolve) => { release = resolve; });
  try {
    let bound;
    // jskit-test: fixed-wait - a failure bound only: a view that waits for the held count never answers before it
    const waited = new Promise((resolve) => { bound = setTimeout(() => resolve("waited"), 5000); });
    const started = view(run, { refreshAfterMs: 1 });
    // The second view joins the first's count.
    while (run.counted.queries < 1) await new Promise((resolve) => setImmediate(resolve));
    const answered = await Promise.race([Promise.all([started, view(run, { refreshAfterMs: 1 })]), waited]);
    clearTimeout(bound);
    assert.notEqual(answered, "waited", "a view waited for the count");
    for (const viewed of answered) {
      assert.equal(viewed.status.refreshing, true);
      assert.equal(viewed.status.parts[50].readInFull, FILES - 1, "the last counts, from before the read");
    }
  } finally {
    release();
    run.counted.hold = null;
  }
  const settled = await run.viewSettled();
  assert.equal(settled.status.parts[50].readInFull, FILES);
});

// One file of a commit that is no UTF-8 left every file of its `git cat-file --batch` to be read on its own, a Git
// process each, at every earlier version a count judged.
test("a count reads a commit's files in one batch, a file that is no UTF-8 on its own", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-blobs-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  const names = Array.from({ length: 50 }, (_, index) => `src/f${index}.js`);
  for (const [index, name] of names.entries()) await writeFile(path.join(source, name), `export const v = ${index};\nexport const w = ${index};\n`);
  // Latin-1, not UTF-8.
  await writeFile(path.join(source, "src/latin.js"), Buffer.from("// café\nexport const latin = 1;\n", "latin1"));
  const all = [...names.slice(0, 25), "src/latin.js", ...names.slice(25)];
  execFileSync("git", ["init", "-q", source]);
  const commit = (message) => {
    execFileSync("git", ["-C", source, "add", "-A"]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message]);
    return execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  };
  const before = commit("start");
  // Claude Code's Read of each file whole, as the commit has it.
  const main = path.join(root, "main.jsonl");
  let lines = "";
  for (const [index, name] of all.entries()) {
    const file = path.join(source, name);
    const read = (await readFile(file, "utf8")).replace(/\n$/u, "").split("\n");
    const id = `toolu_${index}`;
    lines += JSON.stringify({ type: "assistant", cwd: source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } }) + "\n";
    lines += JSON.stringify({ type: "user", toolUseResult: { type: "text", file: { filePath: file, content: read.join("\n"), numLines: read.length, startLine: 1, totalLines: read.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: read.map((line, at) => `${at + 1}\t${line}`).join("\n") }] } }) + "\n";
  }
  await writeFile(main, lines);
  for (const name of all) await writeFile(path.join(source, name), "export const changed = true;\n");
  commit("Change every file");
  const calls = [];
  const git = async (directory, args, { input } = {}) => {
    calls.push(args[0]);
    return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", input });
  };
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => ({ main: [main], helpers: [], unmeasured: [] }),
    stateDirectory: path.join(root, "coverage"), resolveTurn: async () => null, git });
  const covered = await coverage.read({ files: all, at: before });
  assert.deepEqual(covered.counts, { files: 51, full: 51, partial: 0, none: 0 });
  // The commit's listing, one batch, and the file that is no UTF-8 on its own.
  assert.deepEqual(calls.filter((command) => command === "cat-file").length, 2);
});
