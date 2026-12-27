import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsPromises, { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { after } from "node:test";
import { withPreChangeWorktree } from "../../packages/vibe64-terminals/src/server/planItemChecks.js";

// F60, 27 Dec 2026: a proof run's worktree got each npm root's installed dependencies by a walk in the editor, a readdir,
// a link and their paths for each file, which took 18.2% of a live editor's main thread. Each root is now mirrored by one
// `cp` in its own process, hard links where the file system allows them and a copy where it doesn't, with every link
// kept as it is, so a workspace package's relative link names the worktree's own package; the run's writes stay in the
// worktree, and removing the worktree never follows a link into what it names.
const DEPENDENCY_FILES = 10_000;
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "a@example.invalid",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "a@example.invalid"
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const realCp = execFileSync("sh", ["-c", "command -v cp"], { encoding: "utf8" }).trim();

const scratch = await mkdtemp(path.join(os.tmpdir(), "v64-dependency-mirror-"));
after(() => rm(scratch, { recursive: true, force: true }));
// Where Vibe64 makes a session's source, which is the only place its metadata may name one (sessionSourcePath.js).
const sourceRoot = path.join(scratch, "sessions", "active", "session-1", "source");
const outside = path.join(scratch, "outside");
await mkdir(path.join(sourceRoot, "packages", "lib"), { recursive: true });
await mkdir(path.join(sourceRoot, "library"), { recursive: true });
await mkdir(outside, { recursive: true });
await writeFile(path.join(outside, "kept.js"), "export const kept = true;\n");
await writeFile(path.join(sourceRoot, "package.json"), "{ \"name\": \"app\", \"workspaces\": [\"packages/*\"] }\n");
await writeFile(path.join(sourceRoot, "package-lock.json"), "{ \"lockfileVersion\": 3 }\n");
await writeFile(path.join(sourceRoot, "packages", "lib", "index.js"), "export const lib = \"base\";\n");
await writeFile(path.join(sourceRoot, "library", "package.json"), "{ \"name\": \"library\" }\n");
await writeFile(path.join(sourceRoot, "library", "package-lock.json"), "{ \"lockfileVersion\": 3 }\n");
git(sourceRoot, "init", "-q");
git(sourceRoot, "add", "-A");
git(sourceRoot, "commit", "-qm", "Base");
const head = git(sourceRoot, "rev-parse", "HEAD");
// The installed dependencies: 10,000 files in 100 packages, a workspace package's relative link, a link out of the tree.
const modules = path.join(sourceRoot, "node_modules");
for (let dep = 0; dep < 100; dep += 1) {
  const folder = path.join(modules, `dep-${dep}`);
  await mkdir(folder, { recursive: true });
  await Promise.all(Array.from({ length: DEPENDENCY_FILES / 100 }, (_, file) =>
    writeFile(path.join(folder, `file-${file}.js`), `export const file = ${file};\n`)));
}
await symlink("../packages/lib", path.join(modules, "lib"));
await symlink(outside, path.join(modules, "outside"));
await mkdir(path.join(sourceRoot, "library", "node_modules", "tool"), { recursive: true });
await writeFile(path.join(sourceRoot, "library", "node_modules", "tool", "index.js"), "export const tool = 1;\n");

/** A `cp` on PATH that logs each call and runs the real one, refusing hard links when `noLinks` (another file system). */
async function loggedCp(name, { noLinks = false } = {}) {
  const bin = path.join(scratch, `bin-${name}`);
  const log = path.join(bin, "calls.log");
  await mkdir(bin, { recursive: true });
  await writeFile(log, "");
  const refuse = noLinks ? "case \" $* \" in *\" -l \"*) echo 'cp: Invalid cross-device link' >&2; exit 1;; esac\n" : "";
  await writeFile(path.join(bin, "cp"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${refuse}exec '${realCp}' "$@"\n`);
  await chmod(path.join(bin, "cp"), 0o755);
  return { bin, calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean) };
}

/** Runs `run` in a proof worktree of HEAD with `cp` from `bin`, counting each fs call before it that names a node_modules. */
async function proofWorktree(t, bin, run) {
  const counted = { calls: 0, on: true };
  const methods = Object.keys(fsPromises).filter((name) => typeof fsPromises[name] === "function" && name !== "constants");
  for (const name of methods) {
    const original = fsPromises[name];
    t.mock.method(fsPromises, name, function spied(...args) {
      if (counted.on && args.some((arg) => String(arg).includes("node_modules"))) counted.calls += 1;
      return original.apply(this, args);
    });
  }
  syncBuiltinESMExports();
  const path0 = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${path0}`;
  try {
    const answer = await withPreChangeWorktree(sourceRoot, head, [], async (folder) => {
      counted.on = false;
      return run(folder);
    }, async () => ({ verification: [] }), [], head);
    return { answer, calls: counted.calls };
  } finally {
    process.env.PATH = path0;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

/** What a proof worktree's dependencies are, read in the run. */
async function readMirror(folder) {
  const first = path.join(folder, "node_modules", "dep-0", "file-0.js");
  // A run's own cache, as vite writes node_modules/.vite: it stays in the worktree.
  fs.mkdirSync(path.join(folder, "node_modules", ".vite"));
  fs.writeFileSync(path.join(folder, "node_modules", ".vite", "cache.json"), "{}\n");
  return {
    content: fs.readFileSync(first, "utf8"),
    sameFile: fs.statSync(first).ino === fs.statSync(path.join(modules, "dep-0", "file-0.js")).ino,
    files: fs.readdirSync(path.join(folder, "node_modules", "dep-99")).length,
    lib: fs.realpathSync(path.join(folder, "node_modules", "lib")) === fs.realpathSync(path.join(folder, "packages", "lib")),
    outside: fs.readlinkSync(path.join(folder, "node_modules", "outside")),
    tool: fs.readFileSync(path.join(folder, "library", "node_modules", "tool", "index.js"), "utf8")
  };
}

/** The session's installed dependencies are as they were, and nothing a link names was removed with the worktree. */
async function assertSessionKept() {
  assert.equal((await readdir(path.join(modules, "dep-99"))).length, DEPENDENCY_FILES / 100);
  assert.equal(await readFile(path.join(outside, "kept.js"), "utf8"), "export const kept = true;\n");
  assert.equal(await readFile(path.join(sourceRoot, "packages", "lib", "index.js"), "utf8"), "export const lib = \"base\";\n");
  assert.equal(await realpath(path.join(modules, "lib")), await realpath(path.join(sourceRoot, "packages", "lib")));
  await assert.rejects(stat(path.join(modules, ".vite")), { code: "ENOENT" });
  assert.deepEqual(await readdir(path.join(scratch, "sessions", "active", "session-1", "check-copies")).catch(() => []), []);
}

test("a proof worktree gets each npm root's dependencies as hard links by one cp each, with O(1) fs calls in the editor", async (t) => {
  const cp = await loggedCp("links");
  const { answer, calls } = await proofWorktree(t, cp.bin, readMirror);
  assert.ok(calls <= 10, `fs calls over node_modules before the run: ${calls}`);
  assert.deepEqual(answer, {
    content: "export const file = 0;\n", sameFile: true, files: DEPENDENCY_FILES / 100, lib: true, outside,
    tool: "export const tool = 1;\n"
  });
  assert.deepEqual((await cp.calls()).map((call) => call.split(" ").slice(0, 3).join(" ")), ["-R -P -l", "-R -P -l"]);
  await assertSessionKept();
});

test("a root whose lockfile differs from the base's still takes one cp, and is named", async (t) => {
  const lockfile = path.join(sourceRoot, "library", "package-lock.json");
  await writeFile(lockfile, "{ \"lockfileVersion\": 3, \"packages\": {} }\n");
  t.after(() => writeFile(lockfile, "{ \"lockfileVersion\": 3 }\n"));
  const cp = await loggedCp("differ");
  const { answer, calls } = await proofWorktree(t, cp.bin, async () => ({ ran: true }));
  assert.ok(calls <= 10, `fs calls over node_modules before the run: ${calls}`);
  assert.deepEqual(answer, { ran: true, dependencies: "base dependencies differ from the session's (library/package-lock.json)" });
  assert.equal((await cp.calls()).length, 2);
  await assertSessionKept();
});

test("where hard links are refused, each root is copied by a second cp, links kept as they are", async (t) => {
  const cp = await loggedCp("no-links", { noLinks: true });
  const { answer } = await proofWorktree(t, cp.bin, readMirror);
  assert.deepEqual(answer, {
    content: "export const file = 0;\n", sameFile: false, files: DEPENDENCY_FILES / 100, lib: true, outside,
    tool: "export const tool = 1;\n"
  });
  assert.deepEqual((await cp.calls()).map((call) => call.split(" ").slice(0, 3).join(" ")),
    ["-R -P -l", "-R -P --", "-R -P -l", "-R -P --"]);
  await assertSessionKept();
});
