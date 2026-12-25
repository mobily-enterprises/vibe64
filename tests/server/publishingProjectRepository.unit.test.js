// The Release dialog pushes the saved work when the plan needs it on the remote:
// the saved commit goes to the upstream branch, fast-forward only, and the
// baseline then reads as pushed. A diverged remote is never overwritten.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createProjectRepository } from "../../packages/vibe64-publishing/src/server/projectRepository.js";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=Ada", "-c", "user.email=ada@example.invalid", "-c", "commit.gpgSign=false", ...args], { stdio: "pipe" }).toString().trim();

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-push-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const remote = path.join(base, "remote.git");
  const root = path.join(base, "project");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  await writeFile(path.join(root, "README.md"), "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "One");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "-u", "origin", "main");
  const repository = createProjectRepository({
    readProject: async () => ({ repositoryMode: "local_source", sourceRoot: root, repository: { defaultBranch: "main" } })
  });
  return { base, remote, root, repository };
}

test("pushing the saved work fast-forwards the upstream branch and reads as pushed", async (t) => {
  const { remote, root, repository } = await fixture(t);
  await writeFile(path.join(root, "README.md"), "two\n");
  git(root, "commit", "-qam", "Two");
  const before = await repository.baseline();
  assert.equal(before.pushed, false);
  const result = await repository.pushSaved(before);
  assert.deepEqual(result, { pushed: true, remote: "origin", branch: "main" });
  assert.equal(git(remote, "rev-parse", "main"), before.commit);
  const after = await repository.baseline();
  assert.equal(after.pushed, true);
  assert.deepEqual(await repository.pushSaved(after), { pushed: false }, "nothing to push twice");
});

test("a remote that moved on is never overwritten", async (t) => {
  const { base, root, remote, repository } = await fixture(t);
  const other = path.join(base, "other");
  execFileSync("git", ["clone", "-q", remote, other]);
  await writeFile(path.join(other, "README.md"), "theirs\n");
  git(other, "commit", "-qam", "Theirs");
  git(other, "push", "-q", "origin", "main");
  await writeFile(path.join(root, "README.md"), "mine\n");
  git(root, "commit", "-qam", "Mine");
  const theirs = git(remote, "rev-parse", "main");
  await assert.rejects(repository.pushSaved(await repository.baseline()), { code: "vibe64_publishing_git_failed" });
  assert.equal(git(remote, "rev-parse", "main"), theirs);
  assert.equal((await repository.baseline()).pushed, false);
});

// 24 Dec 2026: the editor read the saved commit's Packaging and versions from a Git checkout in the workspace's
// temporary folder, which every session on a managed host reads and writes: a session could change what the editor
// read, or plant a link there for it to follow. The editor's own reads now come from the commit's files written into
// its private temporary folder; only Run checks, the project's own commands, get a Git checkout where they run.
test("the editor reads the saved commit in its private folder; the project's checks get a Git checkout of it", async (t) => {
  const { base, root } = await fixture(t);
  const commit = git(root, "rev-parse", "HEAD");
  const privateRoot = path.join(base, "editor-private", "publishing-tmp");
  const repository = createProjectRepository({
    readProject: async () => ({ repositoryMode: "local_source", sourceRoot: root, repository: { defaultBranch: "main" } }),
    tempFolder: async () => {
      await mkdir(privateRoot, { recursive: true, mode: 0o700 });
      return privateRoot;
    }
  });
  let editorRoot = "";
  const read = await repository.withCheckout(root, commit, async (checkout) => {
    editorRoot = checkout;
    return readFile(path.join(checkout, "README.md"), "utf8");
  });
  assert.equal(read, "one\n");
  assert.ok(editorRoot.startsWith(`${privateRoot}${path.sep}`), `${editorRoot} is in the editor's private folder`);
  await assert.rejects(access(editorRoot), "removed once read");

  const head = await repository.withProjectCheckout(root, commit, async (checkout) => {
    assert.ok(!checkout.startsWith(privateRoot), "the project's commands never get the private folder");
    return git(checkout, "rev-parse", "HEAD");
  });
  assert.equal(head, commit);
});
