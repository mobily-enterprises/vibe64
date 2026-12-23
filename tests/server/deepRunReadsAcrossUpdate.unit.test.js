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

// 24 Dec 2026, a pass session after hot patch 7: its Part 87 tick was refused, "86 of 3945 file(s) not read in full".
// Its helpers had read files in full in the morning, the session edited them in its own commits, and an Update in the
// evening put main's commits on the session's line, its ~2,140 own commits now one working-tree change on top of them.
// A file was judged only at the versions on the line, and the version a helper had read (an earlier own commit's) was
// on it no more, so a file main never changed counted as unread though every change of it was the session's own. A
// commit from main now cuts the versions of the files it changed only: once commits from outside are on the line, a file
// none of them changed is judged at any version, as a file the session made is.
const REQUEST = "Review the whole app.";

/** A file of `lines` lines. */
const text = (name, lines = 8) => Array.from({ length: lines }, (_, line) => `export const ${name}${line} = ${line};`).join("\n") + "\n";

const gitIn = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const commitIn = (root, message) => {
  gitIn(root, "add", "-A");
  gitIn(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
  return gitIn(root, "rev-parse", "HEAD");
};

/** A session's source with a deep run's plan over it, and a helper of the run that reads files in full. */
async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-update-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionId = "update-session";
  const sessionDir = path.join(root, "sessions", "active", sessionId);
  const source = path.join(sessionDir, "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  for (const name of ["a", "b", "z"]) await writeFile(path.join(source, "src", `${name}.js`), text(name));
  execFileSync("git", ["init", "-q", "-b", "session", source]);
  gitIn(source, "config", "gc.auto", "0");
  gitIn(source, "config", "maintenance.auto", "false");
  const canonical = commitIn(source, "start");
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
  const sessionRoot = path.join(root, sessionId);
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => transcripts,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null });
  const sources = {
    sourceRoot: source, transcripts: async () => transcripts, requestText: REQUEST,
    reviewed: () => planOwnChanges(sessionRecord),
    reviewKey: () => planReviewKey(sessionRecord),
    ownChangesStart: () => planOwnChangesStart(sessionRecord),
    savedCommits: async () => [],
    git: sourceGit,
    coverage
  };
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const plan = ["# Review", "", `Deep run: ${REQUEST}`, "", "- [ ] Part 1: source", "  Files: `src/`", ""].join("\n");
  await manageWorkPlan(context, { operation: "new", text: plan }, "senior", { deepRun: async () => sources });
  return {
    source, canonical, sessionRecord,
    parts: async () => {
      const status = await readDeepRunStatus(context, async () => sources);
      assert.equal(status.problem, undefined, "the counts have no problem");
      return Object.fromEntries(status.parts.map((part) => [part.title, part.missingFiles]));
    },
    reads: async (...files) => {
      let entries = "";
      for (const file of files) entries += await readEntry(file);
      await writeFile(helper, (await readFile(helper, "utf8")) + entries);
    }
  };
}

test("an Update keeps the run's reads of files main's commits never changed, the session's own edits of them included", async (t) => {
  const run = await session(t);
  const at = (name) => path.join(run.source, "src", name);
  // The session's own first edit of a.js, committed, then the helper's reads: a.js as the session's commit left it.
  await writeFile(at("a.js"), text("a", 10));
  commitIn(run.source, "The session's own first fix");
  await run.reads(at("a.js"), at("b.js"));
  assert.deepEqual(await run.parts(), { "Part 1: source": ["src/z.js"] });
  // The session commits its own second edit of a.js.
  await writeFile(at("a.js"), text("a", 12));
  const own = commitIn(run.source, "The session's own fix");
  assert.deepEqual(await run.parts(), { "Part 1: source": ["src/z.js"] });
  // Main moves on with commits that change b.js only (and a file of no part).
  gitIn(run.source, "checkout", "-q", "-b", "main", run.canonical);
  await writeFile(at("b.js"), text("b", 9));
  commitIn(run.source, "From main: b");
  await writeFile(path.join(run.source, "README.md"), "Main's own file.\n");
  const mainHead = commitIn(run.source, "From main: readme");
  // The Update: the session's line is main's now, its own commits one working-tree change on top of it (the version
  // of a.js the helper read is on the line no more), and the canonical history the session last saw is main's.
  gitIn(run.source, "checkout", "-q", "session");
  const diff = execFileSync("git", ["-C", run.source, "diff", "--binary", run.canonical, own], { encoding: "utf8" });
  gitIn(run.source, "reset", "-q", "--hard", mainHead);
  execFileSync("git", ["-C", run.source, "apply"], { input: diff });
  run.sessionRecord.metadata.canonical_commit = mainHead;
  // a.js stays read (every change of it since the run started is the session's own); b.js needs a read (main changed it).
  assert.deepEqual(await run.parts(), { "Part 1: source": ["src/b.js", "src/z.js"] });
});
