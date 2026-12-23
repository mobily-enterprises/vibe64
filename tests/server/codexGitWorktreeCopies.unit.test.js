import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { createSessionGitPlaces, placeGitCommand } from "../../packages/vibe64-terminals/src/server/codexGitCommandPlaces.js";
import { realGitPath } from "../../packages/vibe64-terminals/src/server/codexGitCommandLocal.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { withEditorTemp } from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

// A throwaway copy of the session's work tree in its temporary folder, as a tool that breaks the product on purpose
// makes one (Genesis 1.10.66's `genesis break run`, 23 Dec 2026, refused with GIT_EXEC_FAILED): a linked worktree of
// the source keeps its index, HEAD, ORIG_HEAD and logs in the source's own `.git/worktrees/<name>`, and its commits and
// added files in the source's object store, so every write there changes the session's repository from outside it and
// stays refused. The refusal names that reason and the copy that works instead, a repository of its own, and never
// advises running the command in the source, where it would change the session's own index. Placement probes with real
// Git, so the test sees what Git itself finds in each copy.

const run = promisify(execFile);

async function gitFixture(root) {
  const real = await realpath(root);
  const source = path.join(real, "managed", "sessions", "active", "worktree-copies", "source");
  const home = path.join(real, "home");
  for (const folder of [source, home]) await mkdir(folder, { recursive: true });
  const temp = sessionTempPath(source);
  await mkdir(temp, { mode: 0o770 });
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
  return { git, head: await git(source, "rev-parse", "HEAD"), place, source, temp };
}

function assertBorrowedRefusal(result, { gitFolder, source, temp, workTree }, label) {
  assert.equal(result.failure?.code, "vibe64_codex_git_command_place_mixed", `${label}: ${result.failure?.error}`);
  const message = result.failure.error;
  assert.ok(message.includes(`would change this session's source from outside it: ${workTree} keeps its index and HEAD in ${gitFolder}`), `${label}: ${message}`);
  assert.ok(message.includes(`git clone --shared --no-checkout ${source} <folder in ${temp}>`), `${label}: ${message}`);
  assert.equal(message.includes(`git -C ${source}`), false, `${label} would send the command to the source's own index: ${message}`);
}

test("a linked worktree of the source in the temporary folder is refused every write, naming the source's Git folder it would change and the copy to make instead", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { git, place, source, temp } = await gitFixture(root);
    const workTree = path.join(temp, "genesis-break-copy");
    // Made as Genesis 1.10.66 made it: from the source, which the source's rules allow.
    await git(source, "worktree", "add", "--detach", "--no-checkout", "--quiet", workTree, "HEAD");
    const gitFolder = await realpath(path.join(source, ".git", "worktrees", "genesis-break-copy"));
    const expected = { gitFolder, source, temp, workTree };
    for (const args of [["reset", "--quiet"], ["add", "README.md"], ["commit", "-m", "Broken"], ["checkout", "--detach", "HEAD"],
      ["update-index", "--refresh"]]) {
      assertBorrowedRefusal(await place(args, workTree), expected, args.join(" "));
    }
    // Named from elsewhere in the temporary folder, it is the same worktree.
    assertBorrowedRefusal(await place(["-C", workTree, "reset", "--quiet"], temp), expected, "-C reset");

    // Reading it still reads the source, without Git's optional locks.
    for (const args of [["status"], ["log"], ["ls-files"]]) {
      const read = await place(args, workTree);
      assert.equal(read.failure, undefined, `${args.join(" ")}: ${read.failure?.error}`);
      assert.deepEqual(read.place, { kind: "temp", path: workTree, root: temp });
      assert.deepEqual(read.readRoots, [source]);
      assert.equal(read.env.GIT_OPTIONAL_LOCKS, "0");
    }
    await git(source, "worktree", "remove", "--force", "--force", workTree);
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
