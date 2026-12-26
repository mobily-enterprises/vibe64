import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { createSessionGitPlaces, placeGitCommand } from "../../packages/vibe64-terminals/src/server/codexGitCommandPlaces.js";
import { localGitPlan, realGitPath } from "../../packages/vibe64-terminals/src/server/codexGitCommandLocal.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { withEditorTemp } from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

// A throwaway copy of the session's work tree in its temporary folder, as a tool that breaks the product on purpose
// makes one (Genesis 1.10.66's and 1.10.67's `genesis break run`, refused with GIT_EXEC_FAILED on 23 and 26 Dec 2026):
// a linked worktree of the source, made from the source, keeps its own index, HEAD and logs in the source's
// `.git/worktrees/<name>`, which names that work tree back, and its commits go to the source's objects. It is the
// session's own repository, so its writes run by the source's own rules (its identity, its refusals), never as plain
// Git, and never change the source's own index. A work tree that borrows a Git folder no worktree of it made (the
// source's own, through a `.git` file, or another worktree's) would change that folder's index from outside it and stays
// refused, naming the copy that works instead, a repository of its own, and never advising running the command in the
// source. Placement probes with real Git, so the test sees what Git itself finds in each copy.

const run = promisify(execFile);

async function gitFixture(root) {
  const real = await realpath(root);
  const source = path.join(real, "managed", "sessions", "active", "worktree-copies", "source");
  const home = path.join(real, "home");
  for (const folder of [source, home]) await mkdir(folder, { recursive: true });
  const temp = sessionTempPath(source);
  const other = path.join(real, "other-project");
  await mkdir(temp, { mode: 0o770 });
  await mkdir(other);
  const env = {
    GIT_AUTHOR_EMAIL: "tester@example.invalid",
    GIT_AUTHOR_NAME: "Throwaway Tester",
    GIT_COMMITTER_EMAIL: "tester@example.invalid",
    GIT_COMMITTER_NAME: "Throwaway Tester",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: home,
    PATH: path.dirname(realGitPath())
  };
  // Real Git, run as the fixture's own setup, outside any placement.
  const git = async (cwd, ...args) => (await run(realGitPath(), args, { cwd, env })).stdout.trim();
  await git(source, "init", "--quiet", "--initial-branch=main");
  await writeFile(path.join(source, "README.md"), "# Shop\n");
  await git(source, "add", "README.md");
  await git(source, "commit", "--quiet", "-m", "First");
  await git(other, "init", "--quiet", "--initial-branch=main");
  await git(other, "commit", "--quiet", "--allow-empty", "-m", "Other");
  const places = createSessionGitPlaces({ readCopies: async () => [], sourceRoot: source });
  // Plain local Git as the editor runs a probe or `remote -v`, from the command's working directory.
  const place = (args, cwd) => placeGitCommand({
    args,
    cwd,
    env: {},
    places,
    runPlainGit: async (gitArgs, gitEnv) => run(realGitPath(), gitArgs, { cwd, env: { ...env, ...gitEnv } }).then(
      ({ stdout }) => ({ ok: true, stdout }),
      (error) => ({ exitCode: error.code, ok: false, stdout: error.stdout || "" })
    )
  });
  return { git, head: await git(source, "rev-parse", "HEAD"), other, place, source, temp };
}

function assertBorrowedRefusal(result, { gitFolder, source, temp, workTree }, label) {
  assert.equal(result.failure?.code, "vibe64_codex_git_command_place_mixed", `${label}: ${result.failure?.error}`);
  const message = result.failure.error;
  assert.ok(message.includes(`would change this session's source from outside it: ${workTree} keeps its index and HEAD in ${gitFolder}`), `${label}: ${message}`);
  assert.ok(message.includes(`git clone --shared --no-checkout ${source} <folder in ${temp}>`), `${label}: ${message}`);
  assert.equal(message.includes(`git -C ${source}`), false, `${label} would send the command to the source's own index: ${message}`);
}

test("genesis break run's linked worktree of the source in the temporary folder is the source's own: its writes run by the source's rules and leave the source's index alone", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { git, place, source, temp } = await gitFixture(root);
    const workTree = path.join(temp, "genesis-break-copy");
    const inSource = { env: {}, place: { kind: "source", path: source, root: source } };
    // The session's own staged work, which nothing in the copy may change.
    await writeFile(path.join(source, "staged.md"), "Staged\n");
    await git(source, "add", "staged.md");

    // Genesis 1.10.67's privateCopy, step by step: the worktree made from the source, reset in the copy, removed from
    // the source.
    const add = ["worktree", "add", "--detach", "--no-checkout", "--quiet", workTree, "HEAD"];
    assert.deepEqual(await place(add, source), inSource);
    await git(source, ...add);
    await writeFile(path.join(workTree, "README.md"), "# Shop, broken on purpose\n");
    for (const [args, cwd] of [[["reset", "--quiet"], workTree], [["-C", workTree, "reset", "--quiet"], temp],
      [["add", "README.md"], workTree], [["commit", "-m", "Broken"], workTree], [["checkout", "--detach", "HEAD"], workTree]]) {
      const placed = await place(args, cwd);
      assert.equal(placed.failure, undefined, `${args.join(" ")}: ${placed.failure?.error}`);
      assert.deepEqual(placed, { env: {}, place: { kind: "source", path: cwd, root: source } }, args.join(" "));
    }
    await git(workTree, "reset", "--quiet");
    assert.equal(await git(source, "diff", "--cached", "--name-only"), "staged.md", "the source's own index is untouched");
    // Its plan is the source's: the session's identity for its commits, no shell identity, Git's ownership check
    // satisfied for the source and the copy.
    const plan = localGitPlan({ cwd: workTree, identity: { author: { email: "a@example.invalid", name: "A" },
      committer: { email: "a@example.invalid", name: "A" } }, place: { kind: "source", path: workTree, root: source } });
    assert.deepEqual(plan.config.slice(0, 2), [["safe.directory", source], ["safe.directory", workTree]]);
    assert.ok(plan.config.some(([name, value]) => name === "user.email" && value === "a@example.invalid"));
    assert.ok(plan.unset.includes("GIT_AUTHOR_EMAIL"));

    // Reading it still reads the source, as plain Git without its optional locks.
    for (const args of [["status"], ["log"], ["ls-files"]]) {
      const read = await place(args, workTree);
      assert.equal(read.failure, undefined, `${args.join(" ")}: ${read.failure?.error}`);
      assert.deepEqual(read.place, { kind: "temp", path: workTree, root: temp });
      assert.deepEqual(read.readRoots, [source]);
      assert.equal(read.env.GIT_OPTIONAL_LOCKS, "0");
    }
    const remove = ["worktree", "remove", "--force", "--force", workTree];
    assert.deepEqual(await place(remove, source), inSource);
    await git(source, ...remove);
  }));
});

test("the source's linked worktree in the temporary folder still refuses a write that reaches past it, and another project's worktree there stays outside the session", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { git, other, place, source, temp } = await gitFixture(root);
    const workTree = path.join(temp, "genesis-break-copy");
    await git(source, "worktree", "add", "--detach", "--quiet", workTree, "HEAD");
    const gitFolder = await realpath(path.join(source, ".git", "worktrees", "genesis-break-copy"));
    // A push from it to a repository of the temporary folder changes that one as well.
    await git(temp, "init", "--quiet", "--bare", "scratch.git");
    assertBorrowedRefusal(await place(["push", path.join(temp, "scratch.git"), "HEAD:refs/heads/x"], workTree),
      { gitFolder, source, temp, workTree }, "push to the temporary folder");
    // A .git file in the temporary folder leading to the Git folder of another worktree of the source (an agent's,
    // in the source) would change that worktree's index: it is no worktree the source made there.
    const agent = path.join(source, ".worktrees", "agent");
    await git(source, "worktree", "add", "--detach", "--quiet", agent, "HEAD");
    const agentFolder = await realpath(path.join(source, ".git", "worktrees", "agent"));
    const borrowed = path.join(temp, "borrowed-agent");
    await mkdir(borrowed);
    await writeFile(path.join(borrowed, ".git"), `gitdir: ${agentFolder}\n`);
    assertBorrowedRefusal(await place(["reset", "--quiet"], borrowed), { gitFolder: agentFolder, source, temp, workTree: borrowed },
      "another worktree's Git folder");
    // Another project's linked worktree in the temporary folder is outside the session.
    const foreign = path.join(temp, "foreign-copy");
    await git(other, "worktree", "add", "--detach", "--quiet", foreign, "HEAD");
    const refused = await place(["reset", "--quiet"], foreign);
    assert.equal(refused.failure?.code, "vibe64_codex_git_command_place_invalid", refused.failure?.error);
  }));
});

test("a work tree in the temporary folder whose .git file leads to the source's Git folder is refused every write with the same reason", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { place, source, temp } = await gitFixture(root);
    const workTree = path.join(temp, "borrowed");
    await mkdir(workTree);
    await writeFile(path.join(workTree, ".git"), `gitdir: ${path.join(source, ".git")}\n`);
    const expected = { gitFolder: await realpath(path.join(source, ".git")), source, temp, workTree };
    for (const args of [["reset", "--quiet"], ["add", "."], ["commit", "-m", "Broken"]]) {
      assertBorrowedRefusal(await place(args, workTree), expected, args.join(" "));
    }
  }));
});

test("the copy that works, a clone of the source sharing its objects, is made from the source and changed in the temporary folder as plain Git", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { git, head, place, source, temp } = await gitFixture(root);
    const copy = path.join(temp, "genesis-break-copy");
    await mkdir(copy);
    const clone = ["clone", "--shared", "--no-checkout", "--quiet", source, copy];
    const placed = await place(clone, source);
    assert.equal(placed.failure, undefined, placed.failure?.error);
    assert.deepEqual(placed.place, { kind: "temp", path: source, root: temp });
    assert.deepEqual(placed.readRoots, [source]);

    await git(source, ...clone);
    await writeFile(path.join(copy, "README.md"), "# Shop, broken on purpose\n");
    for (const args of [["reset", "--quiet", head], ["add", "README.md"], ["commit", "-m", "Broken"], ["status"]]) {
      const changed = await place(args, copy);
      assert.equal(changed.failure, undefined, `${args.join(" ")}: ${changed.failure?.error}`);
      assert.deepEqual(changed.place, { kind: "temp", path: copy, root: temp });
      assert.deepEqual(changed.readRoots, [], `${args.join(" ")} reads only the copy's own repository`);
    }
  }));
});

test("a temporary repository of its own whose push reaches the source keeps the refusal that sends it to the source", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { git, place, source, temp } = await gitFixture(root);
    const repo = path.join(temp, "scratch");
    await git(temp, "clone", "--quiet", source, repo);
    const pushed = await place(["push", "origin", "HEAD:refs/heads/scratch"], repo);
    assert.equal(pushed.failure?.code, "vibe64_codex_git_command_place_mixed", pushed.failure?.error);
    assert.ok(pushed.failure.error.includes(`would change this session's source (${source}) from outside it. Run it there, for example with git -C ${source}`),
      pushed.failure.error);
  }));
});
