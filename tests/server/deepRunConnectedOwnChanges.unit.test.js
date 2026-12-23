import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, readDeepRunStatus } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planOwnChanges, planOwnChangesStart, planReviewKey } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { sourceGit } from "../../packages/vibe64-terminals/src/server/readCoverage/sourceGit.js";

// 23 Dec 2026, the Review reread of d9ca5695/39777aed: a deep run over a session with a connected copy names the copy's
// files `../connected/<name>/<file>`, and the session's own changes were asked of the source's Git for every file of the
// run. Git refused the copy's (`git ls-files --others -- ../connected/...`: outside the repository, exit 128), the
// refusal was taken for "no own changes", and every file the session edited after reading it in full, in the source as
// in the copy, counted as unread, with no word. Each repository now answers for its own files, and a Git failure is the
// counts' problem, never "no own changes".
const REQUEST = "Review the whole app.";

/** A file of `lines` lines. */
const text = (name, lines = 8) => Array.from({ length: lines }, (_, line) => `export const ${name}${line} = ${line};`).join("\n") + "\n";

const gitIn = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const commitIn = (root, message) => {
  gitIn(root, "add", "-A");
  gitIn(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
  return gitIn(root, "rev-parse", "HEAD");
};

/**
 * A session's source and its connected copy `lib` beside it (`../connected/lib`), each its own repository, a deep run's
 * plan over both, and a helper of the run that reads files in full. `fail(args)`: a Git call of the run's own-change
 * judging that fails while it says so.
 */
async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-connected-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionId = "connected-session";
  const sessionDir = path.join(root, "sessions", "active", sessionId);
  const source = path.join(sessionDir, "source");
  const copy = path.join(sessionDir, "connected", "lib");
  await mkdir(path.join(source, "src"), { recursive: true });
  await mkdir(path.join(copy, "src"), { recursive: true });
  for (const name of ["a", "z"]) await writeFile(path.join(source, "src", `${name}.js`), text(name));
  for (const name of ["b", "d", "f"]) await writeFile(path.join(copy, "src", `${name}.js`), text(name));
  for (const repository of [source, copy]) {
    execFileSync("git", ["init", "-q", repository]);
    gitIn(repository, "config", "gc.auto", "0");
    gitIn(repository, "config", "maintenance.auto", "false");
  }
  const canonical = commitIn(source, "start");
  const copyCanonical = { commit: commitIn(copy, "start") };
  // A file the session made in the copy, never committed.
  await writeFile(path.join(copy, "src", "new.js"), text("n"));
  const sessionRecord = { sessionId, metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source",
    source_path: source, canonical_commit: canonical } };
  const claude = path.join(root, "claude");
  await mkdir(path.join(claude, "subagents"), { recursive: true });
  const main = path.join(claude, "main.jsonl");
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: REQUEST } }) + "\n");
  const helper = path.join(claude, "subagents", "agent-1.jsonl");
  await writeFile(helper, JSON.stringify({ type: "user", message: { role: "user", content: `Reader: ${REQUEST} Read your files in full.` } }) + "\n");
  const transcripts = { main: [main], helpers: [helper], unmeasured: [] };
  let calls = 0;
  // Claude Code's Read of a whole file, as its transcript records it.
  const readEntry = async (file) => {
    const lines = (await readFile(file, "utf8")).replace(/\n$/u, "").split("\n");
    const id = `toolu_${++calls}`;
    return [
      { type: "assistant", cwd: source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } },
      { type: "user", toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }
    ].map((entry) => JSON.stringify(entry) + "\n").join("");
  };
  const failing = { when: null };
  const git = (where, args, options) => failing.when?.(where, args)
    ? Promise.reject(Object.assign(new Error(`git ${args[0]} failed in ${where}: fatal: the test's failure`), { code: "vibe64_source_git_failed" }))
    : sourceGit(where, args, options);
  const sessionRoot = path.join(root, sessionId);
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => transcripts,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null });
  const sources = {
    sourceRoot: source, connectedRoots: [copy], transcripts: async () => transcripts, requestText: REQUEST,
    reviewed: () => planOwnChanges(sessionRecord),
    reviewKey: () => planReviewKey(sessionRecord),
    ownChangesStart: () => planOwnChangesStart(sessionRecord),
    // Where each copy's own changes start: its canonical commit, as the session's record of its copies names it.
    connectedOwnChangesFrom: async () => ({ [copy]: copyCanonical.commit }),
    git,
    coverage
  };
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const plan = ["# Review", "", `Deep run: ${REQUEST}`, "",
    "- [ ] Part 1: source", "  Files: `src/`",
    "- [ ] Part 2: lib", "  Files: `../connected/lib/`", ""].join("\n");
  await manageWorkPlan(context, { operation: "new", text: plan }, "senior", { deepRun: async () => sources });
  const parts = async () => {
    const status = await readDeepRunStatus(context, async () => sources);
    assert.equal(status.problem, undefined, "the counts have no problem");
    return Object.fromEntries(status.parts.map((part) => [part.title, part.missingFiles]));
  };
  return {
    source, copy, copyCanonical, failing, parts, commitIn, record: path.join(sessionRoot, "plans", "deep-run.json"),
    status: () => readDeepRunStatus(context, async () => sources),
    reads: async (...files) => {
      let entries = "";
      for (const file of files) entries += await readEntry(file);
      await writeFile(helper, (await readFile(helper, "utf8")) + entries);
    }
  };
}

test("the session's own edits keep files read in full read, in the source and in a connected copy", async (t) => {
  const run = await session(t);
  const at = (root, name) => path.join(root, "src", name);
  await run.reads(at(run.source, "a.js"), ...["b.js", "d.js", "f.js", "new.js"].map((name) => at(run.copy, name)));
  assert.deepEqual(await run.parts(), { "Part 1: source": ["src/z.js"], "Part 2: lib": [] });
  // A change from outside reaches the copy (an Update brings main's commit in: the copy's canonical commit moves to it).
  await writeFile(at(run.copy, "f.js"), text("f", 9));
  run.copyCanonical.commit = run.commitIn(run.copy, "From main");
  // Then the session's own changes: an edit left uncommitted in the source and in the copy, an edit of the file it made
  // in the copy, and an edit the copy commits.
  await writeFile(at(run.source, "a.js"), text("a", 12));
  await writeFile(at(run.copy, "b.js"), text("b", 3));
  await writeFile(at(run.copy, "new.js"), text("n", 20));
  await writeFile(at(run.copy, "d.js"), text("d", 5));
  run.commitIn(run.copy, "The session's own fix");
  await writeFile(at(run.copy, "b.js"), text("b", 4));
  // Each own edit keeps its file read; the change from outside needs a read again, as does the file never read.
  assert.deepEqual(await run.parts(), {
    "Part 1: source": ["src/z.js"],
    "Part 2: lib": ["../connected/lib/src/f.js"]
  });
});

test("a Git failure while judging the session's own changes is the counts' problem, never no own changes", async (t) => {
  const run = await session(t);
  await run.reads(path.join(run.source, "src", "a.js"), path.join(run.copy, "src", "b.js"));
  await writeFile(path.join(run.source, "src", "a.js"), text("a", 12));
  await writeFile(path.join(run.copy, "src", "b.js"), text("b", 3));
  // The source's listing of HEAD, which its working tree's own change is judged against, fails.
  run.failing.when = (where, args) => where === run.source && args.includes("--full-tree");
  const failed = await run.status();
  assert.match(String(failed.problem), /could not read the session's own changes.*the test's failure/su);
  assert.deepEqual(failed.parts, []);
  // As does the copy's: Git's refusal is said, never taken for "no own changes".
  run.failing.when = (where, args) => where === run.copy && args.includes("--full-tree");
  const copyFailed = await run.status();
  assert.match(String(copyFailed.problem), /could not read the session's own changes.*the test's failure/su);
  // Once Git answers, both edits are the session's own and keep their files read.
  run.failing.when = null;
  assert.deepEqual(await run.parts(), { "Part 1: source": ["src/z.js"], "Part 2: lib": ["../connected/lib/src/d.js", "../connected/lib/src/f.js", "../connected/lib/src/new.js"] });
});

test("a deep run's kept counts follow a connected copy's commits, which move no file of it", async (t) => {
  const run = await session(t);
  const b = path.join(run.copy, "src", "b.js");
  await run.reads(b);
  await writeFile(b, text("b", 3));
  const before = await run.parts();
  assert.deepEqual(before["Part 2: lib"], ["../connected/lib/src/d.js", "../connected/lib/src/f.js", "../connected/lib/src/new.js"]);
  // The copy commits the edit and its canonical commit moves there (a Save of the copy): Git touches no file, so no
  // stat moves, yet what the copy's files are judged through did. The kept counts say what counting again from nothing
  // says.
  run.copyCanonical.commit = run.commitIn(run.copy, "Saved");
  const kept = await run.parts();
  const record = JSON.parse(await readFile(run.record, "utf8"));
  assert.ok(record.counts?.connected?.["../connected/lib"], "the kept counts keep the copy's state");
  delete record.counts;
  await writeFile(run.record, JSON.stringify(record) + "\n");
  assert.deepEqual(kept, await run.parts());
});
