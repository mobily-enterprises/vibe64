// The Passes list is polled by every open Passes page, and each process the editor starts for it waits for its own turn
// on a busy host (4 to 9 s a read on workspaces with several projects, 26 Dec 2026). A read therefore starts Git only
// for what changed since the last one: one count per distinct commit the passes count from, and none at all while the
// source's HEAD and its pass records are as they were. These tests count the processes a read starts, at two sizes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fsPromises, { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";

import { createGenesisPassRun, runGenesisInEditor } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";
import { initializeGenesisProject } from "@local/vibe64-genesis/server";
import { passRecordState } from "../../packages/vibe64-terminals/src/server/passRunPage.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { sourceHeadCommit } from "../../packages/vibe64-terminals/src/server/sourceHead.js";
import { startCommandSpawner } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";

const execFileAsync = promisify(execFile);
// The Git these tests run reads no configuration of the machine and only the repository's own settings.
const GIT_ENV = Object.freeze({ PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const START = Date.parse("2026-11-13T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const RECORD_FILE = path.join("genesis", "passes.json");

// A session on a real source of three commits (5 files, then 2 more, then 1 more), whose Genesis lists `passCount`
// passes, each last completed from the first or the second commit in turn: two distinct commits, whatever the count.
// Once Genesis's record file names a pass, its since-last commit is HEAD, as a pass recorded just now would be.
// With no pass run of its own, the session has none open.
const NO_PASS_RUN = Object.freeze({ status: async () => ({ run: null, queue: null }) });

async function session(t, passCount, { passRun = NO_PASS_RUN } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-counts-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "s1", "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  const git = async (...args) => (await execFileAsync("git", args, { cwd: source, env: GIT_ENV })).stdout.trim();
  await git("init", "-q", "--initial-branch=main");
  await git("config", "user.name", "Vibe64 Test");
  await git("config", "user.email", "vibe64@example.test");
  // A session that runs passes through the real Genesis holds a Genesis project.
  if (passRun !== NO_PASS_RUN) {
    startCommandSpawner();
    await initializeGenesisProject({ projectRoot: source });
    await writeFile(path.join(source, "genesis", "blueprint.md"), "# Blueprint\n\nA tiny app.\n");
  }
  const commit = async (files) => {
    for (const file of files) await writeFile(path.join(source, "src", file), `export default "${file}";\n`);
    await git("add", "-A");
    await git("commit", "-q", "-m", files.join(" "));
    return git("rev-parse", "HEAD");
  };
  const first = await commit(["a.js", "b.js", "c.js", "d.js", "e.js"]);
  const second = await commit(["f.js", "g.js"]);
  await commit(["h.js"]);
  let listings = 0;
  // The session's store, whose trusted records hold its pass state (genesisPassRun.js stateDir), never in the source.
  const store = { paths: () => ({ trustedRecordsRoot: path.join(root, "trusted") }) };
  const passes = createProjectPasses({
    passRun,
    sessionContext: async (sessionId) => ({
      runtime: { stateRoot: path.join(root, "state"), store },
      session: {
        sessionId,
        projectSessionSourceRoot: root,
        metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" }
      }
    }),
    listPasses: async () => {
      listings += 1;
      const recorded = await readRecord(source);
      const head = await git("rev-parse", "HEAD");
      return {
        master: { passes: [] },
        passes: Array.from({ length: passCount }, (_, index) => {
          const id = `pass-${index + 1}`;
          const since = recorded.includes(id) ? head : index % 2 ? second : first;
          return { id, title: id, recommend: { when: "after-change" }, lastRun: new Date(START - DAY).toISOString(),
            runs: [{ id: "since-last", commit: since }] };
        })
      };
    },
    now: () => START
  });
  // One read with the processes it started: Git's, as the child processes the test process started, and Genesis's
  // listing, which the real listPasses runs as one process.
  const read = async () => {
    const recorder = recordChildProcessStarts();
    const before = listings;
    const began = performance.now();
    try {
      const result = await passes.readSessionPasses("s1");
      assert.equal(result.ok, true, JSON.stringify(result));
      return {
        processes: recorder.starts.length + listings - before,
        ms: Math.round(performance.now() - began),
        ledger: result.ledger,
        files: Object.fromEntries(result.passes.map(({ id, filesSince }) => [id, filesSince])),
        commitsSince: result.fullTestSuite.commitsSince
      };
    } finally {
      recorder.stop();
    }
  };
  const context = { runtime: { stateRoot: path.join(root, "state"), store }, session: { sessionId: "s1" }, sourceRoot: source };
  return { commit, read, source, context, listings: () => listings };
}

// The passes Genesis's record file names; none while it is missing.
async function readRecord(source) {
  try {
    return Object.keys(JSON.parse(await readFile(path.join(source, RECORD_FILE), "utf8")));
  } catch {
    return [];
  }
}

const expectedFiles = (passCount, count) => Object.fromEntries(Array.from({ length: passCount }, (_, index) =>
  [`pass-${index + 1}`, count(index)]));

test("a read of the Passes list starts one count per distinct commit, and repeated reads with nothing changed start none", async (t) => {
  const firsts = {};
  for (const passCount of [3, 11]) {
    const { commit, read, source } = await session(t, passCount);
    const first = await read();
    // Since the first commit: f, g and h; since the second: h.
    assert.deepEqual(first.files, expectedFiles(passCount, (index) => index % 2 ? 1 : 3));
    assert.equal(first.commitsSince, 3, "the full test suite, never passed, counts every commit");
    firsts[passCount] = first.processes;
    const again = await read();
    const third = await read();
    t.diagnostic(`${passCount} passes: first read ${first.processes} processes in ${first.ms} ms; ` +
      `repeated reads ${again.processes} and ${third.processes} in ${again.ms} and ${third.ms} ms`);
    assert.deepEqual(again, { ...first, processes: 0, ms: again.ms }, `${passCount} passes: a repeated read starts no process`);
    assert.equal(third.processes, 0, `${passCount} passes: nor does the one after`);

    // A new commit shows on the next read, in every pass's count and the full test suite's.
    await commit(["i.js"]);
    const committed = await read();
    assert.deepEqual(committed.files, expectedFiles(passCount, (index) => index % 2 ? 2 : 4), "the new commit's file counts");
    assert.equal(committed.commitsSince, 4);
    assert.ok(committed.processes > 0, "a moved HEAD is counted again");
    assert.equal((await read()).processes, 0, "and kept again at the new HEAD");

    // A pass recorded since (Genesis's record file changed) shows on the next read too: it counts from HEAD now.
    await mkdir(path.join(source, "genesis"), { recursive: true });
    await writeFile(path.join(source, RECORD_FILE), `${JSON.stringify({ "pass-1": { lastRun: new Date(START).toISOString() } })}\n`);
    const recorded = await read();
    assert.equal(recorded.files["pass-1"], 0, "the pass recorded just now has nothing changed since");
    assert.deepEqual({ ...recorded.files, "pass-1": 4 }, committed.files, "every other pass keeps its count");
    assert.equal((await read()).processes, 0, "and the record's listing is kept");
  }
  assert.equal(firsts[11], firsts[3], "a first read starts no more processes for 11 passes than for 3 sharing the same commits");
});

test("HEAD read from the Git folder's files is Git's own, loose, packed or detached, and Git answers any other layout", async (t) => {
  const { commit, source } = await session(t, 1);
  const git = async (...args) => (await execFileAsync("git", args, { cwd: source, env: GIT_ENV })).stdout.trim();
  const fromFiles = async () => {
    const recorder = recordChildProcessStarts();
    try {
      return { head: await sourceHeadCommit(source), processes: recorder.starts.length };
    } finally {
      recorder.stop();
    }
  };
  assert.deepEqual(await fromFiles(), { head: await git("rev-parse", "HEAD"), processes: 0 }, "a loose branch ref");
  await git("pack-refs", "--all");
  assert.deepEqual(await fromFiles(), { head: await git("rev-parse", "HEAD"), processes: 0 }, "a packed branch ref");
  const moved = await commit(["j.js"]);
  assert.deepEqual(await fromFiles(), { head: moved, processes: 0 }, "a commit after packing writes the loose ref again");
  await git("checkout", "-q", "--detach", "HEAD~1");
  assert.deepEqual(await fromFiles(), { head: await git("rev-parse", "HEAD"), processes: 0 }, "a detached HEAD");
  // A linked work tree keeps its refs in a common folder, which is Git's to read.
  const linked = path.join(path.dirname(source), "linked");
  await git("worktree", "add", "-q", "--detach", linked, "main");
  const recorder = recordChildProcessStarts();
  try {
    assert.equal(await sourceHeadCommit(linked), moved);
    assert.ok(recorder.starts.length > 0, "Git answers for a linked work tree");
  } finally {
    recorder.stop();
  }
});

// Data pass, 26 Dec 2026: a HEAD whose branch is packed (after `git pack-refs` or gc, an idle branch's usual state) read
// the whole packed-refs on every poll, thousands of refs in a source with many turn checkpoints. It is read again only
// once the file changed.
test("a packed branch ref is read from packed-refs once while the file is as it was, however many polls ask", async (t) => {
  const { commit, source } = await session(t, 1);
  const git = async (...args) => (await execFileAsync("git", args, { cwd: source, env: GIT_ENV })).stdout.trim();
  // Many refs beside the branch, as a session's turn checkpoints leave them.
  const head = await git("rev-parse", "HEAD");
  const checkpoints = path.join(source, ".git", "refs", "vibe64", "checkpoints", "s");
  await mkdir(checkpoints, { recursive: true });
  for (let index = 0; index < 2000; index += 1) await writeFile(path.join(checkpoints, String(index)), `${head}\n`);
  await git("pack-refs", "--all");
  const packedRefs = path.join(source, ".git", "packed-refs");
  const opensOfPackedRefs = async (polls) => {
    const original = fsPromises.open;
    let opens = 0;
    fsPromises.open = function countedOpen(file, ...rest) {
      if (path.resolve(String(file)) === packedRefs) opens += 1;
      return original.call(this, file, ...rest);
    };
    syncBuiltinESMExports();
    try {
      for (let poll = 0; poll < polls; poll += 1) assert.equal(await sourceHeadCommit(source), head);
    } finally {
      fsPromises.open = original;
      syncBuiltinESMExports();
    }
    return opens;
  };
  const first = await opensOfPackedRefs(1);
  const twenty = await opensOfPackedRefs(20);
  t.diagnostic(`packed-refs opened by the first poll: ${first}; by the next 20 polls: ${twenty}`);
  assert.equal(first, 1, "the first poll reads packed-refs");
  assert.equal(twenty, 0, "20 more polls at an unchanged packed-refs read it no more than one does");

  // A commit, packed again, shows on the next poll.
  const moved = await commit(["k.js"]);
  await git("pack-refs", "--all");
  assert.equal(await sourceHeadCommit(source), moved);
});

// 26 Dec 2026: every Passes poll asked Genesis's pass status, a process that hashes the whole source, uncached. It is
// asked again only once Genesis, HEAD or the pass state changed, and every change Genesis reports shows on the next read.
test("a read of the Passes list asks Genesis's pass status once while HEAD and the pass state are as they were", async (t) => {
  for (const fileCount of [3, 40]) {
    const statuses = [];
    const passRun = createGenesisPassRun({ runGenesis: (input) => {
      if (input.args[1] === "status") statuses.push(input.args);
      return runGenesisInEditor(input);
    } });
    const { commit, read, context } = await session(t, 1, { passRun });
    await commit(Array.from({ length: fileCount }, (_, index) => `n${index}.js`));
    await passRun.start(context, { pass: "review", scope: { kind: "whole" }, request: "Review the whole app." });
    const first = await read();
    assert.equal(first.ledger.pass, "review");
    const total = first.ledger.counts.total;
    assert.ok(total >= fileCount, `the ledger lists the source's files: ${total}`);
    assert.equal(statuses.length, 1);
    const again = await read();
    t.diagnostic(`${fileCount} files: first read ${first.processes} processes, repeated read ${again.processes}`);
    assert.equal(again.processes, 0, `${fileCount} files: a repeated read starts no process, Genesis's status neither`);
    assert.deepEqual(again.ledger, first.ledger);

    // A tick changes the pass state: the next read shows it, and keeps it.
    await passRun.tick(context, { files: ["src/a.js"], by: "host:vibe64" });
    const ticked = await read();
    assert.equal(ticked.ledger.counts.ticked, 1);
    assert.equal(statuses.length, 2);
    assert.equal((await read()).processes, 0);
    // So does a file the AI leaves out, which waits for the person.
    await passRun.leaveOut(context, { files: ["src/b.js"], reason: "vendored", by: "host:vibe64" });
    assert.deepEqual((await read()).ledger.waiting, [{ path: "src/b.js", reason: "vendored" }]);
    // A new commit moves HEAD, which the status is measured at.
    await commit(["moved.js"]);
    await read();
    assert.equal(statuses.length, 4);
    assert.equal((await read()).processes, 0);
  }
});

// The session as its context names it, for a Passes list made here.
const sessionOf = (source) => ({
  sessionId: "s1",
  projectSessionSourceRoot: path.resolve(source, "..", "..", "..", ".."),
  metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" }
});

test("a pass status whose verification of HEAD rests on the code as it is now is asked again on every read", async (t) => {
  const { context, source } = await session(t, 1);
  const head = await sourceHeadCommit(source);
  const runFolder = path.join(path.dirname(context.runtime.stateRoot), "trusted", "passes", "review", "run");
  let asked = 0;
  const steps = [];
  const passRun = {
    stateDir: () => path.join(path.dirname(context.runtime.stateRoot), "trusted", "passes"),
    status: async () => {
      asked += 1;
      return { run: { pass: "review", title: "Review" }, step: { n: 5, of: 6, name: "Verification" }, steps: [...steps], head,
        tree: `t${asked}`, ledger: { total: 1, ticked: 1, leftOut: [], waiting: [], unread: [], unreadCount: 0 }, findings: [] };
    }
  };
  const passes = createProjectPasses({
    passRun,
    sessionContext: async () => ({ runtime: context.runtime, session: sessionOf(source) }),
    listPasses: async () => ({ master: { passes: [] }, passes: [] }),
    now: () => START
  });
  const poll = async () => (await passes.readSessionPasses("s1")).ledger;
  await poll();
  await poll();
  assert.equal(asked, 1, "a status with no verification is kept");
  steps.push({ step: "verified", evidence: { checkpoint: true, head } });
  await mkdir(runFolder, { recursive: true });
  await writeFile(path.join(runFolder, "steps.jsonl"), "1\n");
  await poll();
  await poll();
  assert.equal(asked, 2, "a checkpoint is HEAD's alone: kept");
  steps.push({ step: "verified", evidence: { head, tree: "t1", exit: 0, ref: "check-1" } });
  await writeFile(path.join(runFolder, "steps.jsonl"), "1\n2\n");
  await poll();
  await poll();
  await poll();
  assert.equal(asked, 5, "a verification of HEAD holds only while the code hashes the same: asked every time");
});

// 26 Dec 2026: Genesis's pass record files are in the source, which the session's AI writes, and every Passes poll read
// them following links and waiting on pipes: a pipe there pinned one of the editor's few file threads, and a link to
// /dev/zero grew its memory without end. Each is read only as a regular file, and anything else leaves the record
// unknown, never read by Genesis.
test("a pass record file that is a pipe or a link is refused at once, and Genesis is never asked to list it", async (t) => {
  const { read, source, listings } = await session(t, 1);
  await read();
  const before = listings();
  await mkdir(path.join(source, "genesis"), { recursive: true });
  const outside = path.join(path.dirname(source), "outside.json");
  await writeFile(outside, `${JSON.stringify({ "pass-1": { lastRun: new Date(START).toISOString() } })}\n`);
  await symlink(outside, path.join(source, RECORD_FILE));
  await assert.rejects(passRecordState(source), { code: "vibe64_source_file_not_regular" });
  await assert.rejects(read(), (error) => {
    assert.match(error.message, /vibe64_project_passes_record_unreadable|not a regular file/u);
    return true;
  });
  assert.equal(listings(), before, "Genesis is not asked to list a record behind a link");

  await rm(path.join(source, RECORD_FILE));
  await execFileAsync("mkfifo", [path.join(source, RECORD_FILE)]);
  // A reader stuck on the pipe would wait for a writer: one comes after a second, so a read that waits ends, and fails.
  const writer = setTimeout(async () => {
    const handle = await open(path.join(source, RECORD_FILE), constants.O_WRONLY | constants.O_NONBLOCK).catch(() => null);
    await handle?.writeFile("{}\n");
    await handle?.close();
  }, 1000);
  t.after(() => clearTimeout(writer));
  const began = performance.now();
  await assert.rejects(passRecordState(source), { code: "vibe64_source_file_not_regular" });
  await assert.rejects(read());
  assert.ok(performance.now() - began < 900, "nothing waits on the pipe");
  assert.equal(listings(), before);
});

test("a Stack edited but not committed shows in the Passes list's next read", async (t) => {
  const { read, source, listings } = await session(t, 1);
  await read();
  await read();
  const before = listings();
  await mkdir(path.join(source, "genesis"), { recursive: true });
  await writeFile(path.join(source, "genesis", "stack.md"), "# Stack\n");
  await read();
  assert.equal(listings(), before + 1, "the Stack's change is listed again");
  await read();
  assert.equal(listings(), before + 1, "and kept");
});
