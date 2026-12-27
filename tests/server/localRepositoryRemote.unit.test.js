import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { localRepositoryRemote } from "../../packages/vibe64-project/src/server/localRepositoryRemote.js";
import { saveSessionWorkDirect } from "../../packages/vibe64-terminals/src/server/sessionWorkSave.js";
import { checkSessionUpdatesDirect, updateSessionWork } from "../../packages/vibe64-terminals/src/server/sessionWorkUpdate.js";
import { runCaptureCommand } from "../../packages/vibe64-execution/src/server/engines/capture.js";

const exec = promisify(execFile);
// Git sees only what it needs to run (PATH, HOME, TMPDIR), never the shell's GIT_DIR, GIT_WORK_TREE or GIT_SSH_COMMAND.
const baseEnv = Object.fromEntries(["PATH", "HOME", "TMPDIR"].filter((name) => process.env[name] !== undefined)
  .map((name) => [name, process.env[name]]));
const env = { ...baseEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Remote Test", GIT_AUTHOR_EMAIL: "remote@example.test",
  GIT_COMMITTER_NAME: "Remote Test", GIT_COMMITTER_EMAIL: "remote@example.test" };
async function git(cwd, ...args) { return (await exec("git", args, { cwd, env })).stdout.trim(); }
const runCommand = (request) => runCaptureCommand(request.command, request.args, {
  cwd: request.cwd, env: { ...env, ...(request.env || {}) }, input: request.input,
  timeout: 10_000, maxBuffer: 2 * 1024 * 1024
});
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-remote-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = path.join(root, "upstream.git");
  const source = path.join(root, "project");
  const peer = path.join(root, "peer");
  await git(root, "init", "--bare", "--initial-branch=trunk", remote);
  await git(root, "clone", remote, source);
  await writeFile(path.join(source, "base.txt"), "base\n");
  await git(source, "add", "."); await git(source, "commit", "-m", "base");
  await git(source, "push", "-u", "origin", "trunk");
  await git(source, "remote", "rename", "origin", "company");
  await git(root, "clone", remote, peer);
  const project = { sourceRoot: source, projectRuntimeRoot: path.join(root, "runtime"),
    repositoryMode: "local_source", repository: { mode: "local_source", defaultBranch: "trunk" }, slug: "test" };
  const events = [];
  const options = { runCommand, logger: { info: (event) => events.push(event), warn: (event) => events.push(event) } };
  const call = (input = {}) => localRepositoryRemote(project, input, options);
  async function commit(cwd, file, value) {
    await writeFile(path.join(cwd, file), value);
    await git(cwd, "add", file); await git(cwd, "commit", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  }
  return { root, remote, source, peer, project, events, options, call, commit };
}

test("creates and switches local branches without pushing, rejects dirty or stale reviews, and keeps session binding", async (t) => {
  const f = await fixture(t);
  const state = await f.call();
  const created = await f.call({ action: "create", branch: "feature/search", review: state.review });
  assert.equal(created.branch, "feature/search");
  assert.equal(created.head, state.head);
  assert.deepEqual(created.localBranches, ["feature/search", "trunk"]);
  assert.equal(await git(f.root, "--git-dir", f.remote, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/trunk");
  await assert.rejects(f.call({ action: "switch", branch: "trunk", review: state.review }), { code: "vibe64_remote_review_changed" });
  await writeFile(path.join(f.source, "keep.txt"), "my work");
  await assert.rejects(f.call({ action: "switch", branch: "trunk", review: created.review }), { code: "vibe64_remote_dirty" });
  assert.equal(await readFile(path.join(f.source, "keep.txt"), "utf8"), "my work");
  await rm(path.join(f.source, "keep.txt"));
  await assert.rejects(f.call({ action: "create", branch: "-bad", review: created.review }), { code: "vibe64_remote_branch_invalid" });
  await assert.rejects(checkSessionUpdatesDirect({
    project: { ...f.project, repository: { mode: "local_source", defaultBranch: "feature/search" } },
    session: { sessionId: "old", sourcePath: f.peer, metadata: { base_commit: state.head, local_source_branch: "trunk" } },
    runCommand
  }), { code: "vibe64_session_local_branch_changed" });
  const switched = await f.call({ action: "switch", branch: "trunk", review: created.review });
  assert.equal(switched.branch, "trunk");
  assert.equal(switched.head, state.head);
});

test("uses the original folder's upstream, fetches without moving files, and pulls with a reviewed destination", async (t) => {
  const f = await fixture(t);
  const before = await git(f.source, "rev-parse", "HEAD");
  await f.commit(f.peer, "incoming.txt", "remote\n"); await git(f.peer, "push");
  const state = await f.call({ action: "fetch" });
  assert.equal(state.branch, "trunk"); assert.equal(state.upstream.remote, "company");
  assert.equal(state.push.branch, "trunk"); assert.equal(state.incoming, 1);
  assert.equal(await git(f.source, "rev-parse", "HEAD"), before);
  await assert.rejects(readFile(path.join(f.source, "incoming.txt")), { code: "ENOENT" });
  const pulled = await f.call({ action: "pull", review: state.review });
  assert.equal(pulled.incoming, 0); assert.equal(await readFile(path.join(f.source, "incoming.txt"), "utf8"), "remote\n");
  assert.ok(f.events.some((event) => event.event === "vibe64.remote.completed"));
});

test("pushes local saves and honors a fork, custom branch mapping and separate push URL", async (t) => {
  const f = await fixture(t);
  const fork = path.join(f.root, "fork.git");
  await git(f.root, "init", "--bare", fork);
  await git(f.source, "remote", "add", "fork", f.remote);
  await git(f.source, "remote", "set-url", "--push", "fork", fork);
  let state = await f.call();
  state = await f.call({ action: "configure", review: state.review,
    settings: { remote: "company", branch: "trunk", pushRemote: "fork", pushBranch: "feature/demo" } });
  assert.equal(state.push.branch, "feature/demo");
  assert.equal(await git(f.source, "config", "branch.trunk.remote"), "company");
  await f.commit(f.source, "local.txt", "local\n");
  state = await f.call({ action: "fetch" });
  assert.equal(state.outgoing, 2); assert.equal(state.incoming, 0);
  const original = await git(f.peer, "rev-parse", "HEAD");
  await f.call({ action: "push", review: state.review });
  assert.equal(await git(f.root, "--git-dir", fork, "rev-parse", "refs/heads/feature/demo"), state.head);
  assert.equal(await git(f.root, "--git-dir", f.remote, "rev-parse", "refs/heads/trunk"), original);
});

test("stale reviews, dirty folders, divergent pushes and merge conflicts preserve work", async (t) => {
  const f = await fixture(t);
  let state = await f.call({ action: "fetch" });
  await f.commit(f.peer, "base.txt", "theirs\n"); await git(f.peer, "push");
  await assert.rejects(f.call({ action: "pull", review: state.review }), { code: "vibe64_remote_commits_changed" });
  state = await f.call({ action: "fetch" });
  await writeFile(path.join(f.source, "dirty.txt"), "keep\n");
  await assert.rejects(f.call({ action: "pull", review: state.review }), { code: "vibe64_remote_dirty" });
  await rm(path.join(f.source, "dirty.txt"));
  await f.commit(f.source, "base.txt", "ours\n"); state = await f.call({ action: "fetch" });
  await assert.rejects(f.call({ action: "push", review: state.review }), { code: "vibe64_remote_push_rejected" });
  await assert.rejects(f.call({ action: "pull", review: state.review }), { code: "vibe64_remote_merge_required" });
  await assert.rejects(f.call({ action: "pull", review: state.review, merge: true }), { code: "vibe64_remote_merge_conflict" });
  assert.equal(await readFile(path.join(f.source, "base.txt"), "utf8"), "ours\n");
  assert.equal(await git(f.source, "status", "--porcelain"), "");
});

test("explicit non-conflicting merge keeps local history and permits a normal push", async (t) => {
  const f = await fixture(t);
  const local = await f.commit(f.source, "local.txt", "ours\n");
  await f.commit(f.peer, "remote.txt", "theirs\n"); await git(f.peer, "push");
  const state = await f.call({ action: "fetch" });
  const merged = await f.call({ action: "pull", review: state.review, merge: true });
  await git(f.source, "merge-base", "--is-ancestor", local, merged.head);
  assert.equal((await git(f.source, "show", "-s", "--format=%P", "HEAD")).split(" ").length, 2);
  await f.call({ action: "push", review: merged.review });
});

test("terminal configuration changes invalidate review; offline failures do not become current", async (t) => {
  const f = await fixture(t);
  const state = await f.call({ action: "fetch" });
  await git(f.source, "remote", "set-url", "company", path.join(f.root, "missing.git"));
  await assert.rejects(f.call({ action: "push", review: state.review }), { code: "vibe64_remote_review_changed" });
  const failed = await f.call({ action: "fetch" });
  assert.ok(failed.error); assert.equal(failed.incoming, null); assert.equal(failed.outgoing, null);
  await git(f.source, "checkout", "--detach");
  assert.equal((await f.call()).branch, "");
});

test("a fetch asks the remote outside the project source lock, so a slow remote never holds Save behind it", async (t) => {
  const f = await fixture(t);
  let held = false;
  const underLock = [];
  const asked = [];
  const call = (input) => localRepositoryRemote(f.project, input, {
    ...f.options,
    runCommand: (request) => {
      if (["ls-remote", "fetch"].includes(request.args[0])) (held ? underLock : asked).push(request.args[0]);
      return runCommand(request);
    },
    runExclusive: async (_root, operation) => {
      held = true;
      try { return await operation(); } finally { held = false; }
    }
  });
  await git(f.source, "remote", "add", "fork", f.remote);
  await f.commit(f.peer, "incoming.txt", "remote\n"); await git(f.peer, "push");
  const fetched = await call({ action: "fetch" });
  assert.equal(fetched.incoming, 1);
  assert.equal(fetched.error, "");
  // A push destination of its own is a second remote to ask.
  const configured = await call({ action: "configure", review: fetched.review,
    settings: { remote: "company", branch: "trunk", pushRemote: "fork", pushBranch: "feature/demo" } });
  const both = await call({ action: "fetch" });
  assert.equal(both.incoming, 1);
  assert.equal(both.push.branch, "feature/demo");
  assert.equal(configured.push.remote, "fork");
  assert.deepEqual(underLock, [], "no remote is asked while the project source lock is held");
  assert.deepEqual(asked, ["ls-remote", "fetch", "ls-remote", "fetch", "ls-remote"]);
});

// 27 Dec 2026: a fetch outside the lock that finished after a Push stored the remote as it was before the Push, so
// the page showed the pushed commit as still outgoing until the next refresh.
test("a fetch that finishes after a Push never replaces the Push's newer observation", async (t) => {
  const f = await fixture(t);
  await f.commit(f.source, "local.txt", "local\n");
  const state = await f.call({ action: "fetch" });
  assert.equal(state.outgoing, 1);
  let reached;
  const atGate = new Promise((resolve) => { reached = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = localRepositoryRemote(f.project, { action: "fetch" }, {
    ...f.options,
    runCommand: async (request) => {
      const result = await runCommand(request);
      if (request.args[0] === "rev-parse" && String(request.args[2]).startsWith("refs/vibe64/remotes/")) {
        reached();
        await gate;
      }
      return result;
    }
  });
  await atGate;
  const pushed = await f.call({ action: "push", review: state.review });
  assert.equal(pushed.outgoing, 0);
  release();
  await slow;
  assert.equal((await f.call({ action: "fetch", background: true })).outgoing, 0);
});

test("catalogue GitHub and managed repositories never invoke standalone Git controls", async () => {
  for (const mode of ["github", "managed_git"]) {
    const project = { repositoryMode: mode, sourceRoot: "/must-not-run" };
    const options = { runCommand: () => { throw new Error("Unexpected Git execution"); }, logger: console };
    assert.deepEqual(await localRepositoryRemote(project, {}, options), { ok: true, supported: false });
    for (const action of ["fetch", "pull", "push", "configure"]) {
      await assert.rejects(localRepositoryRemote(project, { action }, options), { code: "vibe64_remote_local_only" });
    }
  }
});

test("terminal rebase: review replays only session changes, preserves session work, then Save and Push work", async (t) => {
  const f = await fixture(t);
  const oldBase = await f.commit(f.source, "local.txt", "saved locally\n");
  const sourcePath = path.join(f.root, "session");
  await git(f.root, "clone", f.source, sourcePath); await git(sourcePath, "checkout", "-b", "vibe64/session");
  const session = { sessionId: "session", sourcePath, metadata: { source_path: sourcePath,
    branch: "vibe64/session", base_branch: "trunk", base_commit: oldBase } };
  await writeFile(path.join(sourcePath, "session.txt"), "ongoing session work\n");
  await f.commit(f.peer, "remote.txt", "upstream\n"); await git(f.peer, "push");
  await git(f.source, "pull", "--rebase");
  const input = { project: f.project, session, runCommand };
  const check = await checkSessionUpdatesDirect(input);
  assert.ok(check.historyReview); assert.deepEqual(check.historyReview.changedPaths, ["session.txt"]);
  await assert.rejects(updateSessionWork(input), { code: "vibe64_session_history_review_required" });
  const updated = await updateSessionWork({ ...input, historyReview: check.historyReview });
  assert.equal(updated.reconciled, true);
  assert.equal(await readFile(path.join(sourcePath, "session.txt"), "utf8"), "ongoing session work\n");
  assert.equal(await readFile(path.join(sourcePath, "remote.txt"), "utf8"), "upstream\n");
  session.metadata.base_commit = updated.canonicalCommit;
  session.metadata.canonical_commit = updated.canonicalCommit;
  const saved = await saveSessionWorkDirect({ ...input, message: "Save preserved session work" });
  assert.equal(saved.reconciled, true);
  const state = await f.call({ action: "fetch" });
  await f.call({ action: "push", review: state.review });
  assert.equal(await git(f.root, "--git-dir", f.remote, "show", "trunk:session.txt"), "ongoing session work");
});

test("history recovery refuses changed reviews and leaves catalogue history-rewrite behavior unchanged", async (t) => {
  const f = await fixture(t);
  const oldBase = await f.commit(f.source, "local.txt", "saved\n");
  const sourcePath = path.join(f.root, "session");
  await git(f.root, "clone", f.source, sourcePath); await git(sourcePath, "checkout", "-b", "vibe64/session");
  const session = { sessionId: "session", sourcePath, metadata: { branch: "vibe64/session", base_branch: "trunk", base_commit: oldBase } };
  await git(f.source, "reset", "--hard", "HEAD~1");
  const input = { project: f.project, session, runCommand };
  const check = await checkSessionUpdatesDirect(input);
  await writeFile(path.join(sourcePath, "after-review.txt"), "new work\n");
  await assert.rejects(updateSessionWork({ ...input, historyReview: check.historyReview }), { code: "vibe64_session_history_review_required" });
  assert.equal(await git(sourcePath, "rev-parse", "HEAD"), oldBase);
  const project = { ...f.project, repositoryMode: "github", repository: { defaultBranch: "trunk", mode: "github", github: { cloneUrl: f.remote } }, githubRepository: { cloneUrl: f.remote } };
  await assert.rejects(checkSessionUpdatesDirect({ ...input, project }), { code: "vibe64_session_update_history_diverged" });
});

test("a catalogue session that rewrote and published the saved history adopts it as its base", async (t) => {
  const f = await fixture(t);
  const sourcePath = path.join(f.root, "session");
  await git(f.root, "clone", f.remote, sourcePath); await git(sourcePath, "checkout", "-b", "vibe64/session");
  await f.commit(sourcePath, "a.txt", "a\n");
  const oldBase = await f.commit(sourcePath, "b.txt", "b\n");
  await git(sourcePath, "push", "origin", "HEAD:trunk");
  await git(sourcePath, "reset", "--soft", "HEAD~2"); await git(sourcePath, "commit", "-m", "a and b");
  const rewritten = await git(sourcePath, "rev-parse", "HEAD");
  await git(sourcePath, "push", "--force", "origin", "HEAD:trunk");
  const project = { ...f.project, repositoryMode: "github", repository: { defaultBranch: "trunk", mode: "github", github: { cloneUrl: f.remote } }, githubRepository: { cloneUrl: f.remote } };
  const session = { sessionId: "session", sourcePath, metadata: { source_path: sourcePath,
    branch: "vibe64/session", base_branch: "trunk", base_commit: oldBase } };
  const input = { project, session, runCommand };
  const check = await checkSessionUpdatesDirect(input);
  assert.equal(check.canonicalCommit, rewritten);
  assert.equal(check.reconciled, true);
  assert.equal(check.updateAvailable, false);
  assert.equal(check.historyReview, undefined);
  assert.equal((await updateSessionWork(input)).status, "already_current");
  await git(sourcePath, "reset", "--hard", oldBase);
  await assert.rejects(checkSessionUpdatesDirect(input), { code: "vibe64_session_update_history_diverged" });
});

test("unconfigured branches require an explicit upstream, and ambiguous Git settings are not guessed", async (t) => {
  const f = await fixture(t);
  await git(f.source, "branch", "--unset-upstream");
  let state = await f.call({ action: "fetch" });
  assert.equal(state.upstream, null);
  assert.equal(state.push, null);
  state = await f.call({ action: "configure", review: state.review,
    settings: { remote: "company", branch: "trunk", pushRemote: "company", pushBranch: "new-branch" } });
  state = await f.call({ action: "fetch" });
  assert.equal(state.outgoing, 1);
  await f.call({ action: "push", review: state.review });
  assert.equal(await git(f.root, "--git-dir", f.remote, "rev-parse", "new-branch"), state.head);
  await git(f.source, "config", "--add", "branch.trunk.merge", "refs/heads/another");
  assert.equal((await f.call()).upstream, null);
  await git(f.source, "remote", "set-url", "--add", "--push", "company", f.remote);
  await git(f.source, "remote", "set-url", "--add", "--push", "company", f.peer);
  assert.equal((await f.call()).push, null);
});

test("background refresh is throttled; manual fetch and failed refresh remain observable", async (t) => {
  const f = await fixture(t);
  const before = await f.call({ action: "fetch", background: true });
  await f.commit(f.peer, "later.txt", "later\n"); await git(f.peer, "push");
  const throttled = await f.call({ action: "fetch", background: true });
  assert.equal(throttled.checkedAt, before.checkedAt); assert.equal(throttled.incoming, 0);
  assert.equal((await f.call({ action: "fetch" })).incoming, 1);
  await rm(f.remote, { recursive: true });
  const failed = await f.call({ action: "fetch" });
  assert.ok(failed.checkedAt); assert.ok(failed.error); assert.equal(failed.incoming, null);
  assert.equal(f.events.at(-1).event, "vibe64.remote.failed");
});

// 23 Dec 2026: the once-a-minute background refresh, inside the project source lock, listed every remote-tracking ref
// and ran a full working-tree status, neither of which the page reads: its answer grew with the remote's branches and
// its time with the folder's files.
test("a background refresh runs the same Git reads and answers the same fields at 1 and 41 remote-tracking branches", async (t) => {
  const f = await fixture(t);
  const ran = [];
  const counting = { ...f.options, runCommand: (request) => { ran.push(request.args.join(" ")); return runCommand(request); } };
  const refresh = () => localRepositoryRemote(f.project, { action: "fetch", background: true }, counting);
  // The refresh that is due (the first, then once a minute) also asks the remote; the same fetch answers Fetch.
  const due = () => localRepositoryRemote(f.project, { action: "fetch" }, counting);
  await refresh();
  ran.length = 0;
  const small = await refresh();
  const smallReads = ran.splice(0);
  await due();
  const smallDueReads = ran.splice(0);
  execFileSync("git", ["update-ref", "--stdin"], { cwd: f.source, env,
    input: Array.from({ length: 40 }, (_, index) => `create refs/remotes/company/topic-${index} HEAD\n`).join("") });
  for (let index = 0; index < 40; index++) await writeFile(path.join(f.source, `untracked-${index}.txt`), "x\n");
  const large = await refresh();
  assert.deepEqual(ran.splice(0), smallReads);
  await due();
  assert.deepEqual(ran.splice(0), smallDueReads, "the due refresh's reads do not grow with branches or files either");
  assert.ok(smallDueReads.some((args) => args.startsWith("ls-remote ")), "the due refresh asks the remote");
  assert.deepEqual(Object.keys(large).sort(), Object.keys(small).sort());
  assert.equal(large.branches, undefined);
  assert.equal(large.dirty, undefined);
  assert.deepEqual(large.localBranches, ["trunk"]);
  for (const reads of [smallReads, smallDueReads]) {
    assert.ok(!reads.some((args) => args.startsWith("status ") || args.includes("refs/remotes")), reads.join("\n"));
  }
});

test("reviewed history recovery uses the ordinary conflict repair and rejects a changed baseline", async (t) => {
  const f = await fixture(t);
  const oldBase = await f.commit(f.source, "local.txt", "old\n");
  const sourcePath = path.join(f.root, "session");
  await git(f.root, "clone", f.source, sourcePath); await git(sourcePath, "checkout", "-b", "vibe64/session");
  const session = { sessionId: "session", sourcePath, metadata: { branch: "vibe64/session", base_commit: oldBase } };
  await writeFile(path.join(sourcePath, "base.txt"), "session change\n");
  await git(f.source, "reset", "--hard", "HEAD~1");
  await f.commit(f.source, "base.txt", "new baseline\n");
  const input = { project: f.project, session, runCommand };
  const check = await checkSessionUpdatesDirect(input);
  let conflictRecovery;
  await assert.rejects(updateSessionWork({ ...input, historyReview: check.historyReview }), (error) => {
    assert.equal(error.code, "vibe64_session_update_conflict");
    conflictRecovery = error.details.conflictRecovery;
    return true;
  });
  assert.equal(await readFile(path.join(sourcePath, "base.txt"), "utf8"), "session change\n");
  assert.equal(await git(sourcePath, "rev-parse", "HEAD"), oldBase);
  await writeFile(path.join(sourcePath, "base.txt"), "resolved by user\n");
  const result = await updateSessionWork({ ...input, conflictRecovery, reviewedConflictId: conflictRecovery.reviewId });
  assert.equal(result.reconciled, true);
  assert.equal(await readFile(path.join(sourcePath, "base.txt"), "utf8"), "resolved by user\n");
  await assert.rejects(readFile(path.join(sourcePath, "local.txt")), { code: "ENOENT" });
  await f.commit(f.source, "more.txt", "changed baseline\n");
  await assert.rejects(updateSessionWork({ ...input, conflictRecovery, reviewedConflictId: conflictRecovery.reviewId }),
    { code: "vibe64_session_history_review_required" });
});

test("new local sessions refuse to follow a different project branch", async (t) => {
  const f = await fixture(t);
  const sourcePath = path.join(f.root, "session");
  await git(f.root, "clone", f.source, sourcePath); await git(sourcePath, "checkout", "-b", "vibe64/session");
  const session = { sessionId: "session", sourcePath, metadata: { branch: "vibe64/session",
    base_commit: await git(sourcePath, "rev-parse", "HEAD"), local_source_branch: "trunk" } };
  const project = { ...f.project, repository: { ...f.project.repository, defaultBranch: "different" } };
  await assert.rejects(checkSessionUpdatesDirect({ project, session, runCommand }), { code: "vibe64_session_local_branch_changed" });
});

test("a folder without Git is a calm state; version control starts only on request", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-remote-plain-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp folder.
  const plainEnv = { ...env, GIT_CEILING_DIRECTORIES: root };
  const plainRun = (request) => runCaptureCommand(request.command, request.args, {
    cwd: request.cwd, env: { ...plainEnv, ...(request.env || {}) }, timeout: 10_000
  });
  const source = path.join(root, "project");
  await exec("mkdir", [source]);
  const project = { sourceRoot: source, projectRuntimeRoot: path.join(root, "runtime"), repositoryMode: "local_source", slug: "plain" };
  const call = (input = {}) => localRepositoryRemote(project, input, { runCommand: plainRun, logger: console });
  assert.deepEqual(await call({ action: "fetch", background: true }), { ok: true, supported: true, repository: false });
  await assert.rejects(call({ action: "push", review: {} }), { code: "vibe64_remote_not_repository" });
  const started = await call({ action: "init" });
  assert.equal(started.branch, "main");
  assert.equal(started.head, "");
  assert.equal((await exec("git", ["rev-parse", "--git-dir"], { cwd: source, env: plainEnv })).stdout.trim(), ".git");
  await assert.rejects(call({ action: "init" }), { code: "vibe64_remote_already_repository" });
});

test("missing Git and failed commit signing read as plain sentences", async (t) => {
  const f = await fixture(t);
  const missing = (request) => runCaptureCommand(`missing-${request.command}`, request.args, { cwd: request.cwd, env, timeout: 10_000 })
    .then((result) => ({ ...result, error: String(result.error || "").replace(/missing-git/gu, "git") }));
  await assert.rejects(localRepositoryRemote(f.project, { action: "fetch" }, { runCommand: missing, logger: console }),
    (error) => error.code === "vibe64_git_missing" && /^Git isn't installed on this computer\./u.test(error.message));

  await f.commit(f.peer, "incoming.txt", "remote\n"); await git(f.peer, "push");
  await f.commit(f.source, "local.txt", "local\n");
  const state = await f.call({ action: "fetch" });
  const signing = (request) => runCommand({ ...request, env: { ...(request.env || {}),
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "true",
    GIT_CONFIG_KEY_1: "gpg.program", GIT_CONFIG_VALUE_1: "false" } });
  await assert.rejects(localRepositoryRemote(f.project, { action: "pull", merge: true, review: state.review }, { runCommand: signing, logger: console }),
    (error) => error.code === "vibe64_git_signing_failed" && /sign every commit/u.test(error.message));
  assert.equal(await git(f.source, "status", "--porcelain"), "");
});

test("configure refuses a remote with wildcard push mappings and leaves the person's Git configuration as it was", async (t) => {
  const f = await fixture(t);
  await git(f.source, "config", "--add", "remote.company.push", "refs/heads/*:refs/heads/*");
  const settings = { remote: "company", branch: "trunk", pushRemote: "company", pushBranch: "feature/demo" };
  const state = await f.call();
  const before = await git(f.source, "config", "--local", "--list");
  await assert.rejects(
    f.call({ action: "configure", review: state.review, settings }),
    (error) => error.code === "vibe64_remote_wildcard_push" && /wildcard push mappings/u.test(error.message)
  );
  assert.equal(await git(f.source, "config", "--local", "--list"), before, "no setting was changed");
  assert.equal(await git(f.source, "config", "--get-all", "remote.company.push"), "refs/heads/*:refs/heads/*");
  // The same refusal for the mapping that pushes every branch: ":" (matching branches).
  await git(f.source, "config", "--unset-all", "remote.company.push");
  await git(f.source, "config", "--add", "remote.company.push", ":");
  const matching = await f.call();
  await assert.rejects(f.call({ action: "configure", review: matching.review, settings }), { code: "vibe64_remote_wildcard_push" });
});

test("a deleted upstream branch is reported on fetch and refuses a pull, never an opaque Git failure", async (t) => {
  const f = await fixture(t);
  const state = await f.call({ action: "fetch" });
  assert.equal(state.error, "");
  await git(f.root, "--git-dir", f.remote, "update-ref", "-d", "refs/heads/trunk");
  const fetched = await f.call({ action: "fetch" });
  assert.equal(fetched.error, "The upstream branch company/trunk no longer exists. Choose an upstream in Remote settings.");
  assert.equal(fetched.incoming, null);
  await assert.rejects(
    f.call({ action: "pull", review: state.review }),
    (error) => error.code === "vibe64_remote_upstream_missing" && error.params?.remote === "company" && error.params?.branch === "trunk"
  );
});
