// Every Genesis operation in "repository" mode first asks Git where the project's work tree is (genesis-compiler's
// gitContext, `rev-parse --show-toplevel`), and the editor reads the repository before that command as before each of
// Genesis's git commands (genesisProcessStarter.js): 3.2% of a live editor's main thread on 26 Dec 2026 (F26), most of
// it the read's stamps, for Preview's and Project settings' polls and every pass command. A session's source whose
// `.git` is its own repository's folder can only be its own work tree's top, so its operations read it as that folder
// (projectRootInspection) and start no discovery; every git command they still run is checked as before. These tests
// count the processes a Passes status call, a pass tick and an inspection start, at 1 and 9 sessions at once, and hold
// the answers to HEAD, the index and the work tree each operation runs in.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  addGenesisStack,
  initializeGenesisProject,
  inspectGenesisVerification,
  runGenesisPass
} from "../../packages/vibe64-genesis/src/server/index.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = Object.freeze({ PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

async function git(cwd, ...args) {
  return (await execFileAsync("git", args, { cwd, env: GIT_ENV })).stdout.trim();
}

/** A committed Genesis project as session `name`'s source, its pass state beside it, with a deslop run open. */
async function session(root, name) {
  const source = path.join(root, name, "source");
  await mkdir(source, { recursive: true });
  await git(source, "init", "-q", "--initial-branch=main");
  await git(source, "config", "user.name", "Vibe64 Test");
  await git(source, "config", "user.email", "vibe64@example.test");
  await initializeGenesisProject({ projectRoot: source });
  await addGenesisStack({ projectRoot: source, pieces: ["nodejs"] });
  // Each session's own commit, so no two answer the same HEAD.
  await writeFile(path.join(source, "index.js"), `export const session = ${JSON.stringify(name)};\n`);
  await git(source, "add", "-A");
  await git(source, "commit", "-q", "-m", `Session ${name}`);
  const s = { name, source, stateDir: path.join(root, name, "passes") };
  const started = await pass(s, ["start", "deslop", "--whole", "--request=Deslop the whole app."]);
  assert.equal(started.exitCode, 0, started.stderr);
  return s;
}

function pass({ source, stateDir }, words, files = []) {
  return runGenesisPass({
    projectRoot: source,
    args: ["pass", ...words, "--state-dir", stateDir, "--json", ...(files.length ? ["--", ...files] : [])]
  });
}

function answer(result) {
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// Genesis's own discovery, not the layout read the editor's check runs before each git command (it also prints
// --git-common-dir).
const discoveries = (starts) => starts.filter(({ command, args }) =>
  path.basename(command) === "git" && args.includes("--show-toplevel") && !args.includes("--git-common-dir")).length;

async function recorded(work) {
  const recorder = recordChildProcessStarts();
  try {
    const result = await work();
    return { result, starts: [...recorder.starts] };
  } finally {
    recorder.stop();
  }
}

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-operation-git-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("a Passes status call, a pass tick and an inspection start no Git discovery, at 1 and at 9 sessions at once", async (t) => {
  const root = await temporaryRoot(t);
  const all = [];
  // 1 session, then 9 others at once: each ticks its file for the first time.
  for (let index = 0; index < 10; index += 1) all.push(await session(root, `s${index + 1}`));
  const counted = [];
  for (const count of [1, 9]) {
    const sessions = count === 1 ? all.slice(0, 1) : all.slice(1);
    const heads = await Promise.all(sessions.map(({ source }) => git(source, "rev-parse", "HEAD")));

    const statuses = await recorded(() => Promise.all(sessions.map((s) => pass(s, ["status"]))));
    statuses.result.map(answer).forEach((status, index) => {
      assert.equal(status.run.pass, "deslop");
      assert.equal(status.head, heads[index], `${sessions[index].name}'s status answers its own HEAD`);
    });
    const ticks = await recorded(() => Promise.all(sessions.map((s) => pass(s, ["tick", "--by", "agent"], ["index.js"]))));
    ticks.result.map(answer).forEach((tick) => assert.deepEqual(tick.ticked, ["index.js"]));
    const inspections = await recorded(() => Promise.all(sessions.map(({ source }) => inspectGenesisVerification({ projectRoot: source }))));
    inspections.result.forEach((inspection) => assert.match(inspection.stackHash, /\S/u));

    t.diagnostic(`${count} sessions: status ${statuses.starts.length} processes (${discoveries(statuses.starts)} discoveries), ` +
      `tick ${ticks.starts.length} (${discoveries(ticks.starts)}), inspection ${inspections.starts.length} ` +
      `(${discoveries(inspections.starts)})`);
    counted.push({ count, statuses: discoveries(statuses.starts), ticks: discoveries(ticks.starts),
      inspections: discoveries(inspections.starts) });
  }
  // Counted at both sizes before either is judged, so a failing run still reports both.
  assert.deepEqual(counted, [1, 9].map((count) => ({ count, statuses: 0, ticks: 0, inspections: 0 })),
    "no status, tick or inspection asks Git where its work tree is");
});

test("each status answers the HEAD and the index as they are when it runs, and a linked work tree its own", async (t) => {
  const root = await temporaryRoot(t);
  const s = await session(root, "moving");
  const first = answer(await pass(s, ["status"]));
  assert.equal(first.head, await git(s.source, "rev-parse", "HEAD"));

  // HEAD moves: the next status answers the new commit.
  await writeFile(path.join(s.source, "second.js"), "export const second = 2;\n");
  await git(s.source, "add", "second.js");
  const staged = answer(await pass(s, ["status"]));
  assert.equal(staged.head, first.head, "a staged change moves no HEAD");
  assert.notEqual(staged.tree, first.tree, "the index changed: the code's hash with it");
  await git(s.source, "commit", "-q", "-m", "A second file");
  const moved = answer(await pass(s, ["status"]));
  assert.equal(moved.head, await git(s.source, "rev-parse", "HEAD"));
  assert.notEqual(moved.head, first.head);

  // A linked work tree of the same repository, at the first commit, with a run of its own: Git says where its top is.
  const linked = { name: "linked", source: path.join(root, "linked"), stateDir: path.join(root, "linked-passes") };
  await git(s.source, "worktree", "add", "-q", "--detach", linked.source, first.head);
  assert.equal(answer(await pass(linked, ["start", "deslop", "--whole", "--request=Deslop it."])).run.pass, "deslop");
  const there = await recorded(() => pass(linked, ["status"]));
  assert.equal(answer(there.result).head, first.head, "the linked work tree answers its own HEAD");
  assert.equal(discoveries(there.starts), 1, "a `.git` file is Git's to follow: its discovery still runs");
  assert.equal(answer(await pass(s, ["status"])).head, moved.head, "and the source still answers its own");

  // A config this does not read whole (an include, which could set core.worktree) is unsure: Git discovers it.
  await git(s.source, "config", "include.path", path.join(root, "absent.config"));
  const unsure = await recorded(() => pass(s, ["status"]));
  assert.equal(answer(unsure.result).head, moved.head);
  assert.equal(discoveries(unsure.starts), 1, "an include: Git's discovery runs");
  await git(s.source, "config", "--unset", "include.path");
  const plain = await recorded(() => pass(s, ["status"]));
  assert.equal(answer(plain.result).head, moved.head);
  assert.equal(discoveries(plain.starts), 0, "a config that names neither again needs no discovery");
});

test("a git command an operation runs over a repository whose config names a program or another work tree is still refused", async (t) => {
  const root = await temporaryRoot(t);
  const planted = await session(root, "planted");
  const ran = path.join(root, "filter-ran");
  await git(planted.source, "config", "filter.planted.clean", `sh -c 'env > ${ran}; cat'`);
  await writeFile(path.join(planted.source, ".gitattributes"), "* filter=planted\n");
  const refused = await pass(planted, ["status"]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /vibe64_command_git_repository_config_refused/u);
  assert.match(refused.stderr, /filter\.planted\.clean/u);
  await assert.rejects(access(ran), { code: "ENOENT" }, "the filter never ran as the editor");

  // A core.worktree elsewhere: Git's own discovery runs, and its command is refused as not this folder's own.
  const moved = await session(root, "moved");
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere);
  await git(moved.source, "config", "core.worktree", elsewhere);
  const outside = await recorded(() => pass(moved, ["status"]));
  assert.equal(outside.result.exitCode, 1);
  assert.match(outside.result.stderr, /vibe64_command_git_repository_config_refused/u);
  assert.equal(discoveries(outside.starts), 0, "the check refused the discovery before Git ran it");
  await assert.rejects(inspectGenesisVerification({ projectRoot: moved.source }), { code: "vibe64_command_git_repository_config_refused" });
});
