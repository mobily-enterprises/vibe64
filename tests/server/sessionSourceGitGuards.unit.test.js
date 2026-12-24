import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  ensureSessionSourceGitAlternatesDissociated,
  inspectSessionSourceMergeState
} from "@local/vibe64-runtime/server/sessionSourceGit";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Guard Test",
  GIT_AUTHOR_EMAIL: "guard@example.test",
  GIT_COMMITTER_NAME: "Guard Test",
  GIT_COMMITTER_EMAIL: "guard@example.test"
};

async function git(cwd, ...args) {
  return (await execFileAsync("git", args, { cwd, env: GIT_ENV })).stdout.trim();
}

async function temporaryFolder(t) {
  const folder = await mkdtemp(path.join(tmpdir(), "vibe64-source-git-"));
  t.after(() => rm(folder, { force: true, recursive: true }));
  return folder;
}

async function createRepository(folder, name = "repo") {
  const root = path.join(folder, name);
  await mkdir(root, { recursive: true });
  await git(root, "init", "--initial-branch=main");
  await writeFile(path.join(root, "app.txt"), "initial\n");
  await git(root, "add", "app.txt");
  await git(root, "commit", "-m", "initial");
  return root;
}

test("dissociating a session source's Git alternates needs a source root, and a source that is no repository has nothing to repair", async (t) => {
  const folder = await temporaryFolder(t);
  let exclusiveRuns = 0;
  const runExclusive = (operation) => {
    exclusiveRuns += 1;
    return operation();
  };
  for (const sourceRoot of ["", "   ", undefined]) {
    await assert.rejects(
      ensureSessionSourceGitAlternatesDissociated(sourceRoot, { runExclusive }),
      (error) => error.code === "vibe64_session_source_dissociate_root_required"
    );
  }
  const plain = path.join(folder, "plain");
  await mkdir(plain);
  assert.deepEqual(await ensureSessionSourceGitAlternatesDissociated(plain, { runExclusive }), {
    alternatesPath: "",
    ok: true,
    repaired: false,
    sourceRoot: plain
  });
  const repository = await createRepository(folder);
  const result = await ensureSessionSourceGitAlternatesDissociated(repository, { runExclusive });
  assert.equal(result.repaired, false);
  assert.equal(exclusiveRuns, 0, "a source that borrows nothing is never repaired under the source lock");
});

test("a source whose Git alternates file lies outside the source is refused and its file left alone", async (t) => {
  const folder = await temporaryFolder(t);
  const repository = await createRepository(folder);
  const linked = path.join(folder, "linked-source");
  await git(repository, "worktree", "add", "--detach", linked);
  // A linked checkout keeps its objects, and so its alternates file, in the repository it was linked from.
  const alternatesFile = path.join(repository, ".git", "objects", "info", "alternates");
  const borrowed = `${path.join(folder, "borrowed", "objects")}\n`;
  await mkdir(path.dirname(alternatesFile), { recursive: true });
  await writeFile(alternatesFile, borrowed);

  let exclusiveRuns = 0;
  await assert.rejects(
    ensureSessionSourceGitAlternatesDissociated(linked, {
      runExclusive: (operation) => {
        exclusiveRuns += 1;
        return operation();
      }
    }),
    (error) => error.code === "vibe64_session_source_git_alternates_outside_source" && error.message.includes(alternatesFile)
  );
  assert.equal(exclusiveRuns, 0);
  assert.equal(await readFile(alternatesFile, "utf8"), borrowed);
});

test("merge-state inspection finds no conflicts without a source or Git folder, and refuses a Git folder that is not a repository", async (t) => {
  const folder = await temporaryFolder(t);
  const none = { conflictedFiles: [], hasConflicts: false };
  assert.deepEqual(await inspectSessionSourceMergeState(""), none);
  assert.deepEqual(await inspectSessionSourceMergeState(path.join(folder, "missing")), none);
  const plain = path.join(folder, "plain");
  await mkdir(plain);
  assert.deepEqual(await inspectSessionSourceMergeState(plain), none);

  const broken = path.join(folder, "broken");
  await mkdir(path.join(broken, ".git"), { recursive: true });
  await assert.rejects(
    inspectSessionSourceMergeState(broken),
    (error) => error.code === "vibe64_session_source_conflict_inspection_failed" && error.message.startsWith("Cannot inspect session source conflicts")
  );
});
