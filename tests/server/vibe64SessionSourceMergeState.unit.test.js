import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { inspectSessionSourceMergeState } from "../../packages/vibe64-runtime/src/server/sessionSourceGit.js";
import { inspectSessionSource } from "../../packages/vibe64-runtime/src/server/sessionRuntimeChecks.js";
import { assertSourceInspectionHealthy } from "../../packages/vibe64-runtime/src/server/sessionSourceInspection.js";

const execFileAsync = promisify(execFile);
const REAL_GIT = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();

// A failing Git command fails the test at the step that ran it; the machine's own Git configuration takes no part.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
async function git(cwd, args = []) {
  return (await execFileAsync(REAL_GIT, args, { cwd, encoding: "utf8", env: GIT_ENV })).stdout.trim();
}

// A session source whose main and `other` branches change the same line.
async function conflictingSource(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-merge-state-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "source");
  await mkdir(source);
  await git(source, ["init", "--initial-branch=main"]);
  await git(source, ["config", "user.name", "Vibe64 Test"]);
  await git(source, ["config", "user.email", "vibe64@example.test"]);
  const commit = async (text) => {
    await writeFile(path.join(source, "app.txt"), `${text}\n`, "utf8");
    await git(source, ["add", "app.txt"]);
    await git(source, ["commit", "-m", text]);
  };
  await commit("initial");
  await git(source, ["checkout", "-b", "other"]);
  await commit("theirs");
  await git(source, ["checkout", "main"]);
  await commit("ours");
  return source;
}

// Counts the conflict listings the inspection asks Git for.
async function countedConflictChecks(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-merge-state-git-"));
  const log = path.join(root, "calls");
  await mkdir(path.join(root, "bin"));
  await writeFile(path.join(root, "bin", "git"), [
    "#!/bin/sh",
    `case "$*" in *--diff-filter=U*) echo check >> '${log}' ;; esac`,
    `exec '${REAL_GIT}' "$@"`,
    ""
  ].join("\n"), { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${path.join(root, "bin")}:${previousPath}`;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(root, { force: true, recursive: true });
  });
  return async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
}

test("a session's conflicts are listed again only after its Git index changes", async (t) => {
  const source = await conflictingSource(t);
  const checks = await countedConflictChecks(t);

  assert.deepEqual(await inspectSessionSourceMergeState(source), { conflictedFiles: [], hasConflicts: false });
  assert.deepEqual(await inspectSessionSourceMergeState(source), { conflictedFiles: [], hasConflicts: false });
  assert.equal(await checks(), 1, "an unchanged index is not inspected again");

  // The merge conflicts: Git exits non-zero and leaves the conflict in the index.
  await assert.rejects(git(source, ["merge", "other"]), (error) => /CONFLICT/u.test(error.stdout));
  const conflicted = await inspectSessionSourceMergeState(source);
  assert.deepEqual(conflicted, { conflictedFiles: ["app.txt"], hasConflicts: true });
  assert.equal(await checks(), 2, "the merge rewrote the index");
  conflicted.conflictedFiles.push("caller-edit.txt");
  assert.deepEqual(await inspectSessionSourceMergeState(source), { conflictedFiles: ["app.txt"], hasConflicts: true });
  assert.equal(await checks(), 2);

  await writeFile(path.join(source, "app.txt"), "resolved\n", "utf8");
  await git(source, ["add", "app.txt"]);
  assert.deepEqual(await inspectSessionSourceMergeState(source), { conflictedFiles: [], hasConflicts: false });
  assert.equal(await checks(), 3, "resolving the conflict rewrote the index");
});

test("an inspection that fails keeps its command's own error beside the person-facing message", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-inspection-cause-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // A managed session source, where the editor keeps one.
  const source = path.join(root, "sessions", "active", "failing", "source");
  await mkdir(source, { recursive: true });
  await git(source, ["init", "--initial-branch=main"]);
  // Git that fails the conflict listing, as a command the editor cannot start (ENOENT) or that refuses does.
  await mkdir(path.join(root, "bin"));
  await writeFile(path.join(root, "bin", "git"), [
    "#!/bin/sh",
    "case \"$*\" in *--diff-filter=U*) echo 'simulated: git cannot list conflicts' >&2; exit 128 ;; esac",
    `exec '${REAL_GIT}' "$@"`,
    ""
  ].join("\n"), { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${path.join(root, "bin")}:${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const session = {
    manifest: { runtimeKind: "genesis" },
    metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" },
    sessionId: "failing"
  };

  const inspection = await inspectSessionSource({ sourceInspectionAvailable: true }, session);
  assert.equal(inspection.status, "error");
  assert.equal(inspection.error.message, "Vibe64 could not inspect this application right now.");
  assert.match(inspection.error.cause, /Cannot inspect session source conflicts: simulated: git cannot list conflicts/u);
  assert.throws(() => assertSourceInspectionHealthy(inspection), (error) => {
    assert.equal(error.code, "vibe64_source_inspection_unavailable");
    assert.equal(error.message, "Vibe64 could not inspect this application right now.");
    assert.equal(error.cause, inspection.error.cause);
    assert.deepEqual(error.details, { cause: inspection.error.cause });
    return true;
  });

  // A runtime whose inspection is unavailable says why the same way.
  const unavailable = await inspectSessionSource({ sourceInspectionAvailable: true,
    sourceInspectionError: new Error("Controlled unavailable inspection") }, session);
  assert.equal(unavailable.error.cause, "Controlled unavailable inspection");
});
