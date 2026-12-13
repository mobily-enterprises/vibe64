// Save keeps a finished pass's work as a commit of its own on the saved branch: the session's own commits since the
// saved version that are pass records (made when Vibe64 archived the pass's completed plan, their message ending with
// Genesis's "Pass finished: ..." line) each end a saved commit, so the pass's work, and only it, comes before the commit
// carrying its record. Update keeps each record's boundary too, so the Save after it still splits there.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { saveSessionWorkDirect } from "../../packages/vibe64-terminals/src/server/sessionWorkSave.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";
import { updateSessionWorkInProcess } from "./sessionWorkUpdateTestHelpers.js";

const RECORD = "Pass finished: Security pass at 1a2b3c4";
// A record commit whose message is the one the session's AI recorded for the pass's work, Genesis's line last.
const DESCRIBED_RECORD = `Guard the admin pages\n\nEvery admin route checks the role first.\n\n${RECORD}`;

async function commitFile(source, file, text, message) {
  await mkdir(path.dirname(path.join(source, file)), { recursive: true });
  await writeFile(path.join(source, file), text);
  await git(source, ["add", file]);
  await git(source, ["commit", "-m", message]);
  return git(source, ["rev-parse", "HEAD"]);
}

/**
 * A project on GitHub (a bare repository on this computer standing in for it) and a session of it, cloned as Vibe64
 * clones one. With `pullRequest`, the session works on pull request 7's head branch, feature/search, in alice/project.
 * @param {import("node:test").TestContext} t
 * @param {{ pullRequest?: boolean }} [options]
 */
async function sessionOnGithub(t, { pullRequest = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-pass-finished-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, seed]);
  await commitFile(seed, "app.txt", "app\n", "initial");
  await git(seed, ["push", "origin", "main"]);
  const branch = pullRequest ? "feature/search" : "main";
  if (pullRequest) {
    await git(seed, ["checkout", "-b", branch]);
    await commitFile(seed, "search.txt", "search\n", "Start search");
    await git(seed, ["push", "origin", branch]);
  }
  const base = await git(seed, ["rev-parse", "HEAD"]);
  const source = path.join(root, "session");
  await git(root, ["clone", "--branch", branch, remote, source]);
  await git(source, ["checkout", "-b", "vibe64/session-1"]);
  await git(source, ["branch", "-D", branch]);
  const url = pullRequest ? "https://github.com/alice/project.git" : remote;
  const session = {
    metadata: {
      base_branch: branch,
      base_commit: base,
      source_path: source,
      ...(pullRequest ? {
        github_pull_request: JSON.stringify({
          baseRepository: "example/project", headBranch: branch, headRepository: "alice/project", number: 7
        })
      } : {})
    },
    sessionId: "session-1",
    sourcePath: source
  };
  const project = {
    githubRepository: { cloneUrl: remote, fullName: "example/project" },
    repository: { defaultBranch: "main", mode: "github" },
    repositoryMode: "github",
    slug: "shop"
  };
  // The pull request's head repository's URL reaches the same bare repository.
  const runCommand = (request) => commandRunner({ ...request, args: request.args.map((arg) => arg === url ? remote : arg) });
  const save = () => saveSessionWorkDirect({ message: "Show search results", project, runCommand, session });
  // Another session's work saved to the branch meanwhile; Update brings it in, and records where the session now is.
  const advance = async () => {
    await git(seed, ["pull", "--quiet", "origin", branch]);
    await commitFile(seed, "billing.txt", "billing\n", "Add billing");
    await git(seed, ["push", "origin", branch]);
    return git(seed, ["rev-parse", "HEAD"]);
  };
  const update = async () => {
    const updated = await updateSessionWorkInProcess({ project, runCommand, session });
    session.metadata.base_commit = updated.canonicalCommit;
    session.metadata.canonical_commit = updated.canonicalCommit;
    return updated;
  };
  return { advance, base, branch, remote, save, source, update };
}

/** The session's own commits since `from`, oldest first: each one's subject and the files it changes. */
async function sessionCommits(source, from) {
  return savedCommits(source, "HEAD", from);
}

/** The saved branch's commits after `base`, oldest first: each one's subject and the files it changes. */
async function savedCommits(remote, branch, base) {
  const commits = (await git(remote, ["rev-list", "--reverse", `${base}..${branch}`])).split("\n").filter(Boolean);
  return Promise.all(commits.map(async (commit) => ({
    subject: await git(remote, ["log", "-1", "--format=%s", commit]),
    files: (await git(remote, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit])).split("\n").filter(Boolean).sort()
  })));
}

for (const pullRequest of [false, true]) {
  test(`${pullRequest ? "In pull request mode, a" : "A"} Save with work before and after a pass's record makes two saved commits, split at the record`, async (t) => {
    const f = await sessionOnGithub(t, { pullRequest });
    await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
    const record = await commitFile(f.source, "genesis/passes.json", "{\"security-pass\":{}}\n", DESCRIBED_RECORD);
    await commitFile(f.source, "src/search.js", "results\n", "Show results");
    await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");

    const saved = await f.save();

    assert.equal(saved.status, "saved");
    assert.deepEqual(await savedCommits(f.remote, f.branch, f.base), [
      { subject: "Guard the admin pages", files: ["genesis/passes.json", "src/guard.js"] },
      { subject: "Show search results", files: ["notes.txt", "src/search.js"] }
    ]);
    const [passCommit, lastCommit] = saved.savedCommits;
    // The pass's commit carries the record's whole message: what the work is, then Genesis's line.
    assert.equal(await git(f.remote, ["log", "-1", "--format=%B", passCommit]), DESCRIBED_RECORD);
    assert.equal(await git(f.remote, ["rev-parse", f.branch]), lastCommit);
    assert.equal(saved.saveCommit, lastCommit);
    // The pass's saved commit is its record's tree, on the saved version.
    assert.equal(await git(f.source, ["rev-parse", `${passCommit}^{tree}`]), await git(f.source, ["rev-parse", `${record}^{tree}`]));
    assert.equal(await git(f.source, ["rev-parse", `${passCommit}^`]), f.base);
    assert.equal(await git(f.source, ["rev-parse", "HEAD"]), lastCommit);
    assert.equal(await git(f.source, ["status", "--porcelain"]), "");
    if (pullRequest) assert.equal(await git(f.remote, ["rev-parse", "main"]), await git(f.remote, ["rev-parse", `${f.base}^`]));
  });
}

test("a Save whose work ends at a pass's record makes one saved commit, under the record's message", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await commitFile(f.source, "genesis/passes.json", "{\"security-pass\":{}}\n", RECORD);

  const saved = await f.save();

  assert.deepEqual(await savedCommits(f.remote, f.branch, f.base), [
    { subject: RECORD, files: ["genesis/passes.json", "src/guard.js"] }
  ]);
  assert.deepEqual(saved.savedCommits, [saved.saveCommit]);
});

test("a Save with no pass record folds the session's commits and changes into one saved commit", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");

  const saved = await f.save();

  assert.deepEqual(await savedCommits(f.remote, f.branch, f.base), [
    { subject: "Show search results", files: ["notes.txt", "src/guard.js"] }
  ]);
  assert.deepEqual(saved.savedCommits, [saved.saveCommit]);
});

test("Update keeps a pass's record as a commit of its own on the newer saved version, and leaves the later work uncommitted", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await commitFile(f.source, "genesis/passes.json", "{\"security-pass\":{}}\n", DESCRIBED_RECORD);
  await commitFile(f.source, "src/search.js", "results\n", "Show results");
  await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");
  const newer = await f.advance();

  const updated = await f.update();

  assert.equal(updated.status, "updated");
  assert.deepEqual(await sessionCommits(f.source, newer), [
    { subject: "Guard the admin pages", files: ["genesis/passes.json", "src/guard.js"] }
  ]);
  assert.equal(await git(f.source, ["log", "-1", "--format=%B"]), DESCRIBED_RECORD);
  assert.equal(await git(f.source, ["status", "--porcelain", "--untracked-files=all"]), "?? notes.txt\n?? src/search.js");
  assert.equal(await git(f.source, ["show", "HEAD:billing.txt"]), "billing", "the record commit stands on the newer saved version");

  // The Save after it splits at the record, as it would have without the Update.
  const saved = await f.save();
  assert.deepEqual(await savedCommits(f.remote, "main", newer), [
    { subject: "Guard the admin pages", files: ["genesis/passes.json", "src/guard.js"] },
    { subject: "Show search results", files: ["notes.txt", "src/search.js"] }
  ]);
  assert.equal(await git(f.source, ["rev-parse", "HEAD"]), saved.saveCommit);
});

test("Update without a pass record brings the session onto the newer saved version with all its work uncommitted, as ever", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");
  const newer = await f.advance();

  const updated = await f.update();

  assert.equal(updated.status, "updated");
  assert.equal(await git(f.source, ["rev-parse", "HEAD"]), newer);
  assert.equal(await git(f.source, ["status", "--porcelain", "--untracked-files=all"]), "?? notes.txt\n?? src/guard.js");
});
