import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

import {
  ANSWER_UNCLONEABLE, JOB_TIMEOUT, POOL_CLOSED, UNKNOWN_JOB, WORKER_FAILED, createFileJobPool
} from "@local/vibe64-execution/server/fileJobs";
import { removeTree, removeTreeOffThread } from "@local/vibe64-execution/server/removeTree";

// readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
const RUNS_AS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const ROOT_SKIP_REASON = "root removes read-only folders anyway; covered by the non-root runs (a CI runner's account, a test machine's session account)";

const scratch = await mkdtemp(path.join(os.tmpdir(), "v64-file-jobs-"));
after(async () => {
  await openUp(scratch).catch(() => null);
  await rm(scratch, { recursive: true, force: true });
});

async function openUp(folder) {
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) await openUp(path.join(folder, entry.name));
  }
}

// A worker file of the tests' own jobs, served as public's worker serves removeTree.
const testWorker = path.join(scratch, "testWorker.mjs");
await writeFile(testWorker, `
import { serveFileJobs } from ${JSON.stringify(import.meta.resolve("@local/vibe64-execution/server/fileJobs"))};
class AppError extends Error {
  constructor(status, message, fields) { super(message); this.name = "AppError"; this.status = status; Object.assign(this, fields); }
}
serveFileJobs({
  echo: async (value) => value,
  refused: async () => {
    const cause = Object.assign(new Error("ENOENT: no such file or directory, lstat 'x'"), { code: "ENOENT", errno: -2, syscall: "lstat", path: "x" });
    throw new AppError(403, "“a” is a link to a place outside the session source.", {
      code: "vibe64_path_outside_root", details: { path: "a" }, params: { path: "a", area: "the session source" }, cause });
  },
  partial: async () => { throw Object.assign(new TypeError("half done"), { code: "half", done: ["a", "b"], left: ["c"], size: 10n }); },
  uncloneable: async () => ({ run: () => {} }),
  crash: async () => { setTimeout(() => { throw new Error("the worker fell over"); }); return new Promise(() => {}); },
  exit: async () => { process.exit(7); },
  hang: () => new Promise(() => {}),
  // Shared cells [running, most, let go]: counts itself running, then holds its worker until the test lets it go.
  held: async (buffer) => {
    const cells = new Int32Array(buffer);
    const running = Atomics.add(cells, 0, 1) + 1;
    for (let most = Atomics.load(cells, 1); running > most; most = Atomics.load(cells, 1)) Atomics.compareExchange(cells, 1, most, running);
    Atomics.wait(cells, 2, 0);
    Atomics.sub(cells, 0, 1);
  }
});
`);

/** A job's outcome as a caller sees it: its answer, or its error's class, message and fields. */
async function outcome(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    const fields = {};
    for (const key of Object.keys(error)) fields[key] = error[key];
    return { error: { name: error.name, message: error.message, fields } };
  }
}

/** Two copies of one tree, made by `make(root)`, for one removal in this thread and one off it. */
async function twoTrees(name, make) {
  const roots = [path.join(scratch, `${name}-on`), path.join(scratch, `${name}-off`)];
  for (const root of roots) {
    await mkdir(root, { recursive: true });
    await make(root);
  }
  return roots;
}

/** What is left below `root`, each entry with its kind and mode. */
async function leftBelow(root) {
  const left = [];
  async function walk(folder, name) {
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const at = path.join(folder, entry.name);
      const info = await lstat(at);
      left.push(`${name}/${entry.name} ${info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file"} ${(info.mode & 0o7777).toString(8)}`);
      if (entry.isDirectory() && (info.mode & 0o500) === 0o500) await walk(at, `${name}/${entry.name}`);
    }
  }
  await walk(root, ".");
  return left;
}

/** removeTree and removeTreeOffThread on the same tree: the same answer or error, and the same folder after. */
async function sameRemoval(name, make, target, options) {
  const [on, off] = await twoTrees(name, make);
  const here = await outcome(removeTree(path.join(on, target), options));
  const there = await outcome(removeTreeOffThread(path.join(off, target), options));
  const named = (result, root) => JSON.parse(JSON.stringify(result).replaceAll(root, "<root>"));
  assert.deepEqual(named(there, off), named(here, on), `${name}: the same answer`);
  assert.deepEqual(await leftBelow(off), await leftBelow(on), `${name}: the same tree after`);
  return here;
}

test("a tree removed off the main thread is removed exactly as removeTree removes it: read-only folders, a link never followed, a missing tree", {
  skip: RUNS_AS_ROOT && ROOT_SKIP_REASON
}, async () => {
  const readOnly = await sameRemoval("readonly", async (root) => {
    const tree = path.join(root, "tree");
    await mkdir(path.join(tree, "a", "b"), { recursive: true });
    await writeFile(path.join(tree, "a", "b", "file"), "x");
    await chmod(path.join(tree, "a", "b", "file"), 0o440);
    await chmod(path.join(tree, "a", "b"), 0o550);
    await chmod(path.join(tree, "a"), 0o2500);
  }, "tree");
  assert.deepEqual(readOnly, { value: undefined });

  await sameRemoval("link", async (root) => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep"), "kept\n");
    await chmod(outside, 0o550);
    await mkdir(path.join(root, "tree", "readonly"), { recursive: true });
    await symlink(outside, path.join(root, "tree", "readonly", "link"));
    await chmod(path.join(root, "tree", "readonly"), 0o550);
  }, "tree");
  assert.equal(await readFile(path.join(scratch, "link-off", "outside", "keep"), "utf8"), "kept\n");
  assert.equal((await stat(path.join(scratch, "link-off", "outside"))).mode & 0o7777, 0o550);

  assert.deepEqual(await sameRemoval("missing", async () => {}, "missing"), { value: undefined });
  const refused = await sameRemoval("missing-strict", async () => {}, "missing", { force: false });
  assert.equal(refused.error.fields.code, "ENOENT");
});

test("a removal that fails off the main thread fails with removeTree's own error: its class, message, code, errno, syscall and path", {
  skip: RUNS_AS_ROOT && ROOT_SKIP_REASON
}, async () => {
  // A folder whose parent its owner cannot write: removeTree opens up the tree, never the folder holding it.
  const failed = await sameRemoval("held", async (root) => {
    await mkdir(path.join(root, "parent", "tree", "inner"), { recursive: true });
    await writeFile(path.join(root, "parent", "tree", "inner", "file"), "x");
    await chmod(path.join(root, "parent"), 0o500);
  }, "parent/tree");
  assert.ok(["EACCES", "EPERM"].includes(failed.error.fields.code), JSON.stringify(failed));
  for (const field of ["errno", "syscall", "path"]) assert.ok(field in failed.error.fields, `${field} crosses back`);
});

test("an error crosses back whole: its class name, message, code, status, details, params, partial results and cause", async (t) => {
  const pool = createFileJobPool(pathToFileURL(testWorker), { size: 1, name: "the tests' jobs" });
  t.after(() => pool.close());
  const refused = await pool.run("refused").then(() => null, (error) => error);
  assert.equal(refused.name, "AppError");
  assert.equal(refused.message, "“a” is a link to a place outside the session source.");
  assert.deepEqual({ ...refused }, {
    status: 403, code: "vibe64_path_outside_root", details: { path: "a" }, params: { path: "a", area: "the session source" }
  });
  assert.match(refused.stack, /testWorker\.mjs/u, "the stack is the worker's");
  assert.deepEqual({ message: refused.cause.message, ...refused.cause },
    { message: "ENOENT: no such file or directory, lstat 'x'", code: "ENOENT", errno: -2, syscall: "lstat", path: "x" });

  const partial = await pool.run("partial").then(() => null, (error) => error);
  assert.ok(partial instanceof TypeError);
  assert.deepEqual({ ...partial }, { code: "half", done: ["a", "b"], left: ["c"], size: 10n });

  assert.deepEqual(await pool.run("echo", [{ bytes: Buffer.from("hi"), at: 1n, names: new Set(["a"]) }]),
    { bytes: new Uint8Array(Buffer.from("hi")), at: 1n, names: new Set(["a"]) });
  await assert.rejects(pool.run("uncloneable"), { code: ANSWER_UNCLONEABLE });
  await assert.rejects(pool.run("nothing"), { code: UNKNOWN_JOB, message: "This worker has no file job nothing." });
  await assert.rejects(pool.run("echo", [() => {}]), { name: "DataCloneError" });
  assert.equal(await pool.run("echo", ["after"]), "after", "a job refused before it started leaves its worker free");
});

test("a worker that dies mid-job fails that job saying so, and the pool starts a new worker for the next", async (t) => {
  const pool = createFileJobPool(pathToFileURL(testWorker), { size: 1, name: "the tests' jobs" });
  t.after(() => pool.close());
  const waiting = pool.run("echo", ["queued"]);
  await assert.rejects(pool.run("crash"), (error) => {
    assert.equal(error.code, WORKER_FAILED);
    assert.match(error.message, /^the tests' jobs' worker ended while running crash: the worker fell over\.$/u);
    assert.equal(error.cause.message, "the worker fell over");
    return true;
  });
  assert.equal(await waiting, "queued", "the job waiting behind it runs on a new worker");
  await assert.rejects(pool.run("exit"), { code: WORKER_FAILED, message: "the tests' jobs' worker ended while running exit: it exited with code 7." });
  assert.equal(await pool.run("echo", ["again"]), "again");
  assert.deepEqual(pool.state(), { workers: 1, running: 0, waiting: 0 });
});

test("a pool runs at most its size of jobs at once, the rest in order as workers free up", async (t) => {
  const pool = createFileJobPool(pathToFileURL(testWorker), { size: 2 });
  t.after(() => pool.close());
  const cells = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const jobs = Array.from({ length: 5 }, () => pool.run("held", [cells.buffer]));
  assert.deepEqual(pool.state(), { workers: 2, running: 2, waiting: 3 });
  while (Atomics.load(cells, 0) < 2) await new Promise((resolve) => setImmediate(resolve)); // both first jobs hold their workers
  assert.equal(Atomics.load(cells, 1), 2, "two run at once, the others wait");
  Atomics.store(cells, 2, 1);
  Atomics.notify(cells, 2);
  await Promise.all(jobs);
  assert.equal(Atomics.load(cells, 1), 2, "at most two at once, and two did run at once");
  assert.deepEqual(pool.state(), { workers: 2, running: 0, waiting: 0 });
});

test("a job's signal and timeout end it at once, its worker with it, and the next job runs", async (t) => {
  const pool = createFileJobPool(pathToFileURL(testWorker), { size: 1 });
  t.after(() => pool.close());
  const running = new AbortController();
  const hung = pool.run("hang", [], { signal: running.signal });
  const waitingAbort = new AbortController();
  const queued = pool.run("echo", ["never"], { signal: waitingAbort.signal });
  const behind = pool.run("echo", ["behind"]);
  waitingAbort.abort(new Error("not wanted"));
  await assert.rejects(queued, { message: "not wanted" });
  assert.deepEqual(pool.state(), { workers: 1, running: 1, waiting: 1 });
  running.abort(Object.assign(new Error("stopped"), { code: "stopped" }));
  await assert.rejects(hung, { code: "stopped" });
  assert.equal(await behind, "behind");
  await assert.rejects(pool.run("hang", [], { timeoutMs: 50 }), { code: JOB_TIMEOUT, message: "Vibe64's file jobs' hang did not finish within 50 ms." });
  assert.equal(await pool.run("echo", ["next"]), "next");
  await assert.rejects(pool.run("echo", [], { signal: AbortSignal.abort(new Error("already")) }), { message: "already" });
});

test("closing a pool ends its workers and fails its running and waiting jobs; it runs nothing after", async () => {
  const pool = createFileJobPool(pathToFileURL(testWorker), { size: 1 });
  const hung = pool.run("hang");
  const queued = pool.run("echo", ["never"]);
  assert.deepEqual(pool.state(), { workers: 1, running: 1, waiting: 1 });
  await pool.close();
  await assert.rejects(hung, { code: POOL_CLOSED });
  await assert.rejects(queued, { code: POOL_CLOSED });
  assert.deepEqual(pool.state(), { workers: 0, running: 0, waiting: 0 });
  await assert.rejects(pool.run("echo", ["late"]), { code: POOL_CLOSED });
});
