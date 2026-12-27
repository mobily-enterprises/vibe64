import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { pathExists } from "@local/vibe64-core/server/core";
import {
  checkConnectedCopies,
  inspectConnectedCopies,
  recoverConnectedCopySaves,
  recoverConnectedCopyUpdate,
  saveConnectedCopies,
  updateConnectedCopies
} from "../../packages/vibe64-terminals/src/server/sessionConnectedCopies.js";
import { connectedCopyExecution } from "../../packages/vibe64-terminals/src/server/serviceSessionConnectedCopies.js";
import { createServiceWorkspacePreparation } from "../../packages/vibe64-terminals/src/server/serviceWorkspacePreparation.js";
import {
  commitInCopy,
  copyPath,
  fixture,
  git,
  githubRepository,
  prepare,
  pushPeer,
  remoteMain,
  SESSION_ID,
  sessionService
} from "./connectedCopiesTestHelpers.js";

function save(f, { beforePush, events = [], executionFor = f.executionFor, recordCommits = f.recordCommits } = {}) {
  return saveConnectedCopies({
    beforePush: async () => {
      events.push("beforePush");
      await beforePush?.();
    },
    copies: f.copies(),
    derivedArtifactPaths: [],
    executionFor,
    nameSave: async (_prepared, copy) => `Save ${copy.name}`,
    onProgress: async ({ message }) => { events.push(message); },
    operationId: "save-1",
    project: f.project,
    recordCommits: async (commits) => {
      events.push(`record ${Object.keys(commits).join(",")}`);
      await recordCommits(commits);
    },
    session: f.session
  });
}

function update(f, input = {}) {
  return updateConnectedCopies({
    copies: f.copies(),
    derivedArtifactPaths: [],
    executionFor: f.executionFor,
    operationId: "update-1",
    project: f.project,
    recordCommits: f.recordCommits,
    session: f.session,
    ...input
  });
}

test("Prepare copies each listed repository from its default branch, through its mirror when one matches, and keeps no dependency on the mirror", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools", { branch: "trunk" });
  const mirror = async (repository, origin) => {
    const mirrorPath = path.join(f.root, "mirrors", repository.name, "repository.git");
    await mkdir(path.dirname(mirrorPath), { recursive: true });
    await git(f.root, ["clone", "--mirror", repository.bare, mirrorPath]);
    await git(f.root, ["--git-dir", mirrorPath, "remote", "set-url", "origin", origin]);
    return { mirrorPath, remoteUrl: `https://github.com/example/${repository.name}.git` };
  };
  const mirrors = {
    "example/library": await mirror(library, "https://github.com/example/library.git"),
    // A mirror of something else is never used.
    "example/tools": await mirror(tools, "https://github.com/example/elsewhere.git")
  };
  const requests = [];

  const prepared = await prepare(f, ["library", "tools"], { mirrorFor: async (fullName) => mirrors[fullName], requests });

  assert.deepEqual(prepared.lines, [
    `[Connected] library copied at ${library.base.slice(0, 12)}.`,
    `[Connected] tools copied at ${tools.base.slice(0, 12)}.`
  ]);
  assert.deepEqual(f.copies(), [
    { name: "library", repository: "example/library", branch: "main", path: copyPath(f, "library"), baseCommit: library.base, canonicalCommit: library.base },
    { name: "tools", repository: "example/tools", branch: "trunk", path: copyPath(f, "tools"), baseCommit: tools.base, canonicalCommit: tools.base }
  ]);
  const clones = requests.filter(request => request.args?.includes("clone"));
  assert.equal(clones.length, 2);
  assert.ok(clones[0].args.includes("--reference") && clones[0].args.includes(mirrors["example/library"].mirrorPath));
  assert.equal(clones[1].args.includes("--reference"), false);

  await rm(path.join(f.root, "mirrors"), { force: true, recursive: true });
  for (const [copy, repository] of [[copyPath(f, "library"), library], [copyPath(f, "tools"), tools]]) {
    assert.equal(await pathExists(path.join(copy, ".git", "objects", "info", "alternates")), false);
    await git(copy, ["fsck", "--connectivity-only", "--no-dangling"]);
    assert.equal(await git(copy, ["rev-parse", "HEAD"]), repository.base);
    assert.equal(await git(copy, ["branch", "--show-current"]), `vibe64/${SESSION_ID}`);
    assert.equal(await git(copy, ["branch", "--list", repository.branch]), "");
    assert.equal(await git(copy, ["config", "--get", "remote.origin.url"]), `https://github.com/example/${repository.name}.git`);
  }

  // Prepare again: existing copies are never fetched or replaced.
  requests.length = 0;
  await pushPeer(library, "later.txt", "later\n");
  assert.deepEqual((await prepare(f, ["library", "tools"], { requests })).lines, [
    `[Connected] library ready at ${library.base.slice(0, 12)}.`,
    `[Connected] tools ready at ${tools.base.slice(0, 12)}.`
  ]);
  assert.equal(requests.length, 0);
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), library.base);

  // A copy no longer listed goes when it holds no work, and stays when it does.
  assert.deepEqual((await prepare(f, ["library"])).lines, [
    `[Connected] library ready at ${library.base.slice(0, 12)}.`,
    "[Connected] tools removed; it is no longer listed."
  ]);
  assert.equal(await pathExists(copyPath(f, "tools")), false);
  await writeFile(path.join(copyPath(f, "library"), "notes.md"), "unsaved\n");
  assert.deepEqual((await prepare(f, [])).lines, [
    "[Connected] library kept: it is no longer listed but holds 1 uncommitted file. Save it or move it away, then prepare again."
  ]);
  assert.deepEqual(f.copies().map(copy => copy.name), ["library"]);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "notes.md"), "utf8"), "unsaved\n");
});

test("Prepare refuses this project's own repository and a folder it did not record", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  await assert.rejects(prepare(f, ["project"]), (error) => {
    assert.equal(error.code, "vibe64_connected_source_self_reference");
    assert.match(error.message, /^Connected repository project: It is this project's own repository/u);
    return true;
  });
  await mkdir(path.join(copyPath(f, "library"), "stray"), { recursive: true });
  await assert.rejects(prepare(f, ["library"]), { code: "vibe64_connected_copy_path_exists" });
  assert.equal(await pathExists(path.join(copyPath(f, "library"), "stray")), true);
  assert.deepEqual(f.copies(), []);
});

/** A copy's Git state that Prepare must leave as it found it. */
async function copyState(copy) {
  return Promise.all([
    git(copy, ["rev-parse", "HEAD"]),
    git(copy, ["status", "--porcelain=v1", "--untracked-files=all"]),
    git(copy, ["stash", "list"]),
    git(copy, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
  ]);
}

test("Prepare keeps a copy no longer listed while it holds any work, Save's or not, and names that work", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  const copy = copyPath(f, "library");
  const sequenceEditor = (todo) => ["-c", `sequence.editor=sh -c 'printf "${todo}\\n" >"$1"' -`];
  const sideBranch = async (commit) => {
    await git(copy, ["switch", "-c", "side"]);
    await commit();
    await git(copy, ["switch", "-"]);
  };
  const cases = [
    {
      work: "1 stash",
      make: async () => {
        await writeFile(path.join(copy, "library.txt"), "stashed\n");
        await git(copy, ["stash"]);
      },
      undo: () => git(copy, ["stash", "drop"])
    },
    {
      work: "1 commit its main lacks",
      make: () => commitInCopy(f, "library", "session.txt", "session\n"),
      undo: () => git(copy, ["reset", "--hard", library.base])
    },
    {
      // A commit on a branch the session is not on is work too.
      work: "1 commit its main lacks",
      make: () => sideBranch(() => commitInCopy(f, "library", "side.txt", "side\n")),
      undo: () => git(copy, ["branch", "-D", "side"])
    },
    {
      work: "a rebase in progress",
      make: () => git(copy, [...sequenceEditor("break"), "rebase", "-i", "HEAD"]),
      undo: () => git(copy, ["rebase", "--abort"])
    },
    {
      work: "a merge in progress",
      make: async () => {
        await sideBranch(() => git(copy, ["commit", "--allow-empty", "-m", "side"]));
        await git(copy, ["merge", "--no-ff", "--no-commit", "side"]);
        await git(copy, ["branch", "-D", "side"]);
      },
      undo: () => git(copy, ["merge", "--abort"])
    },
    {
      work: "2 uncommitted files and 1 stash",
      make: async () => {
        await writeFile(path.join(copy, "library.txt"), "stashed\n");
        await git(copy, ["stash"]);
        await writeFile(path.join(copy, "notes.md"), "unsaved\n");
        await writeFile(path.join(copy, "library.txt"), "changed\n");
      },
      undo: async () => {
        await rm(path.join(copy, "notes.md"));
        await git(copy, ["checkout", "--", "library.txt"]);
        await git(copy, ["stash", "drop"]);
      }
    }
  ];
  const recorded = f.copies();
  for (const { make, undo, work } of cases) {
    await make();
    const before = await copyState(copy);
    assert.deepEqual((await prepare(f, ["tools"])).lines, [
      `[Connected] tools ready at ${tools.base.slice(0, 12)}.`,
      `[Connected] library kept: it is no longer listed but holds ${work}. Save it or move it away, then prepare again.`
    ], work);
    assert.deepEqual(await copyState(copy), before, work);
    assert.deepEqual(f.copies().map(item => item.name).sort(), recorded.map(item => item.name).sort());
    await undo();
  }

  // Control: once nothing is left in it, the copy goes.
  assert.deepEqual((await prepare(f, ["tools"])).lines, [
    `[Connected] tools ready at ${tools.base.slice(0, 12)}.`,
    "[Connected] library removed; it is no longer listed."
  ]);
  assert.equal(await pathExists(copy), false);
  assert.deepEqual(f.copies().map(item => item.name), ["tools"]);
});

test("Prepare refuses, changing nothing, a copy whose connection now names another repository of the same name, and names its work", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library", { owner: "archive" });
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["archive/library", "tools"]);
  // The list now names another repository whose folder is also connected/library.
  const library = await githubRepository(f, "library");
  const copy = copyPath(f, "library");
  const recorded = f.copies();

  for (const work of ["", " and holds 1 uncommitted file and 1 stash"]) {
    if (work) {
      await writeFile(path.join(copy, "library.txt"), "stashed\n");
      await git(copy, ["stash"]);
      await writeFile(path.join(copy, "notes.md"), "unsaved\n");
    }
    const before = await copyState(copy);
    const requests = [];
    // tools is no longer listed and holds no work, yet it stays: nothing changes.
    await assert.rejects(prepare(f, ["library"], { requests }), (error) => {
      assert.equal(error.code, "vibe64_connected_copy_repository_changed");
      assert.equal(error.message, `Connected repository library now names example/library, but this session's copy at ${copy} is a clone of archive/library${work}. Nothing was changed. Save any work in it, move the folder away, then prepare again.`);
      return true;
    });
    assert.deepEqual(await copyState(copy), before);
    assert.deepEqual(f.copies(), recorded);
    assert.deepEqual((await readdir(f.connectedRoot)).sort(), ["library", "tools"]);
    assert.deepEqual(requests, []);
  }

  // Moving the folder away, as the refusal says, lets Prepare copy the new repository.
  await rename(copy, path.join(f.root, "old-library"));
  assert.deepEqual((await prepare(f, ["library", "tools"])).lines, [
    `[Connected] library copied at ${library.base.slice(0, 12)}.`,
    `[Connected] tools ready at ${tools.base.slice(0, 12)}.`
  ]);
  assert.deepEqual(f.copies().map(item => [item.name, item.repository, item.baseCommit]), [
    ["library", "example/library", library.base],
    ["tools", "example/tools", tools.base]
  ]);
  assert.equal(await git(copy, ["config", "--get", "remote.origin.url"]), "https://github.com/example/library.git");
});

test("Update brings every copy onto its main; a copy that conflicts stays exactly as it was while the others update", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  const docs = await githubRepository(f, "docs");
  await prepare(f, ["library", "tools", "docs"]);
  const librarySession = await commitInCopy(f, "library", "library.txt", "session\n");
  await commitInCopy(f, "tools", "session.txt", "session\n");
  await pushPeer(library, "library.txt", "peer\n");
  const toolsPeer = await pushPeer(tools, "peer.txt", "peer\n");

  // The update check sees the copies whose main moved.
  const checks = await checkConnectedCopies({
    copies: f.copies(), executionFor: f.executionFor, operationId: "check-1", project: f.project, session: f.session
  });
  assert.deepEqual(checks.map(check => [check.name, check.updateAvailable]), [["library", true], ["tools", true], ["docs", false]]);

  const results = await update(f);

  assert.deepEqual(results.map(result => [result.name, result.status]), [["library", "failed"], ["tools", "updated"], ["docs", "already_current"]]);
  assert.equal(results[0].code, "vibe64_session_update_conflict");
  assert.deepEqual(results[0].conflictPaths, ["../connected/library/library.txt"]);
  assert.match(results[0].line, /^\[Connected\] library was not updated and is unchanged: /u);
  assert.equal(results[1].line, `[Connected] tools updated to ${toolsPeer.slice(0, 12)}.`);
  assert.equal(results[2].line, "[Connected] docs was already current.");

  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), librarySession);
  assert.equal(await git(copyPath(f, "library"), ["status", "--porcelain"]), "");
  assert.equal(await readFile(path.join(copyPath(f, "library"), "library.txt"), "utf8"), "session\n");
  // Update moves the copy onto its main and keeps the session's work on top, unsaved.
  assert.equal(await git(copyPath(f, "tools"), ["rev-parse", "HEAD"]), toolsPeer);
  assert.match(await git(copyPath(f, "tools"), ["status", "--porcelain"]), /session\.txt/u);
  assert.equal(await readFile(path.join(copyPath(f, "tools"), "peer.txt"), "utf8"), "peer\n");
  assert.equal(await readFile(path.join(copyPath(f, "tools"), "session.txt"), "utf8"), "session\n");
  assert.equal(await git(copyPath(f, "docs"), ["rev-parse", "HEAD"]), docs.base);
  const recorded = Object.fromEntries(f.copies().map(copy => [copy.name, copy.canonicalCommit]));
  assert.deepEqual(recorded, { library: library.base, tools: toolsPeer, docs: docs.base });
});

test("Save refuses before any push while a copy is behind its main, even a copy with nothing to save", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  const toolsPeer = await pushPeer(tools, "peer.txt", "peer\n");
  const events = [];

  await assert.rejects(save(f, { events }), (error) => {
    assert.equal(error.code, "vibe64_session_save_update_required");
    assert.equal(error.details.connectedRepository, "tools");
    assert.equal(error.details.updateRequired, true);
    // How many newer saved versions the copy's main has, when and how many files, and the one fix: Update, then Save.
    assert.match(error.message, /^In connected repository tools, main has 1 newer saved version \((just now|1 minute ago), 1 file\)\. Update this session to take it in \(your unsaved work stays\), then Save\.$/u);
    assert.equal(error.details.newerSaved.repository, "tools");
    assert.equal(error.details.newerSaved.incomingVersions[0].commit, toolsPeer);
    return true;
  });
  assert.deepEqual(events, []);
  assert.equal(await remoteMain(library), library.base);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "work.txt"), "utf8"), "library work\n");
  assert.deepEqual((await inspectConnectedCopies({
    copies: f.copies(), project: f.project, runCommand: f.github(), session: f.session
  })).map(copy => [copy.name, copy.unsaved, copy.behind]), [["library", true, 0], ["tools", false, 1]]);

  // Control: once the copy is current, the same Save goes ahead and saves only the copy with work.
  assert.equal((await update(f)).find(result => result.name === "tools").canonicalCommit, toolsPeer);
  const saved = await save(f, { events });
  assert.deepEqual(saved.map(result => result.name), ["library"]);
  assert.equal(events[0], "beforePush");
  assert.equal(await remoteMain(library), saved[0].saveCommit);
  assert.equal(await remoteMain(tools), toolsPeer);
});

test("a copy's work names the main commit and base it was measured against, so a page can tell what an update check changed", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  const inspect = async () => (await inspectConnectedCopies({
    copies: f.copies(), project: f.project, runCommand: f.github(), session: f.session
  })).map(copy => [copy.name, copy.canonicalCommit, copy.baseCommit, copy.behind]);
  assert.deepEqual(await inspect(), [["library", library.base, library.base, 0], ["tools", tools.base, tools.base, 0]]);

  // A check finds tools' main moved and records it: the next read is measured against that main, and says so.
  const toolsPeer = await pushPeer(tools, "peer.txt", "peer\n");
  const checks = await checkConnectedCopies({
    copies: f.copies(), executionFor: f.executionFor, operationId: "check-1", project: f.project, session: f.session
  });
  await f.recordCommits(Object.fromEntries(checks.map(check => [check.name, { canonicalCommit: check.canonicalCommit }])));
  assert.deepEqual(await inspect(), [["library", library.base, library.base, 0], ["tools", toolsPeer, tools.base, 1]]);
});

test("Save pushes each copy in order and records it before the next; the session's own check runs first and a refusal stops it", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  await commitInCopy(f, "tools", "work.txt", "tools work\n");

  // The session's own repository behind its main refuses Save before any copy is pushed.
  const ownBehind = Object.assign(new Error("The saved branch has changed."), { code: "vibe64_session_save_update_required" });
  await assert.rejects(save(f, { beforePush: () => { throw ownBehind; } }), ownBehind);
  assert.equal(await remoteMain(library), library.base);
  assert.equal(await remoteMain(tools), tools.base);

  const events = [];
  const saved = await save(f, { events });

  assert.deepEqual(saved.map(result => result.name), ["library", "tools"]);
  // Each copy's saved files, as the session's source names them.
  assert.deepEqual(saved.map(result => result.changedPaths), [["../connected/library/work.txt"], ["../connected/tools/work.txt"]]);
  const [librarySave, toolsSave] = saved.map(result => result.saveCommit);
  assert.deepEqual(events, [
    "beforePush",
    "Saving library.",
    "record library",
    `[Connected] library saved at ${librarySave.slice(0, 12)}.`,
    "Saving tools.",
    "record tools",
    `[Connected] tools saved at ${toolsSave.slice(0, 12)}.`
  ]);
  assert.equal(await remoteMain(library), librarySave);
  assert.equal(await remoteMain(tools), toolsSave);
  assert.equal(await git(library.bare, ["show", `${librarySave}:work.txt`]), "library work");
  assert.deepEqual(f.copies().map(copy => [copy.name, copy.canonicalCommit]), [["library", librarySave], ["tools", toolsSave]]);
  assert.equal(await git(copyPath(f, "library"), ["status", "--porcelain"]), "");
});

test("a copy's push refused because its main moved becomes Update first and stops Save before the next copy", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  await writeFile(path.join(copyPath(f, "tools"), "work.txt"), "tools work\n");
  // Someone saves to library's main while this Save pushes: its push is refused once.
  const peer = await pushPeer(library, "peer.txt", "peer\n", "refs/heads/peer");
  const hook = path.join(library.bare, "hooks", "pre-receive");
  await writeFile(hook, [
    "#!/bin/sh",
    "rm -f \"$0\"",
    `env -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git update-ref refs/heads/main ${peer}`,
    "echo 'refused: main moved' >&2",
    "exit 1",
    ""
  ].join("\n"), { mode: 0o755 });
  const events = [];

  await assert.rejects(save(f, { events }), (error) => {
    assert.equal(error.code, "vibe64_session_save_update_required");
    assert.equal(error.details.connectedRepository, "library");
    // Main moved while the copy pushed: Vibe64 knows only that it has newer saved work.
    assert.equal(error.message, "In connected repository library, main has newer saved work. Update this session to take it in (your unsaved work stays), then Save.");
    return true;
  });
  assert.equal(await pathExists(hook), false, "the push reached the repository");
  assert.equal(await remoteMain(library), peer);
  assert.equal(await remoteMain(tools), tools.base);
  assert.deepEqual(events, ["beforePush", "Saving library."]);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "work.txt"), "utf8"), "library work\n");
  assert.deepEqual(f.copies().map(copy => copy.canonicalCommit), [library.base, tools.base]);
});

test("Save recovery records a copy whose push landed before Save could record it, and leaves a copy that Save never pushed", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  await writeFile(path.join(copyPath(f, "tools"), "work.txt"), "tools work\n");

  await assert.rejects(save(f, { recordCommits: async () => { throw new Error("simulated service restart"); } }), /simulated service restart/u);
  const pushed = await remoteMain(library);
  assert.notEqual(pushed, library.base);
  assert.equal(await remoteMain(tools), tools.base);
  assert.deepEqual(f.copies().map(copy => copy.canonicalCommit), [library.base, tools.base]);

  const recover = (operationId) => recoverConnectedCopySaves({
    copies: f.copies(), executionFor: f.executionFor, operationId, project: f.project, recordCommits: f.recordCommits, session: f.session
  });
  assert.deepEqual(await recover(""), []);
  assert.deepEqual(await recover("save-1"), [{ name: "library", saveCommit: pushed }]);
  assert.deepEqual(f.copies().map(copy => [copy.name, copy.baseCommit, copy.canonicalCommit]), [
    ["library", pushed, pushed],
    ["tools", tools.base, tools.base]
  ]);
  assert.equal(await remoteMain(library), pushed);
  assert.equal(await remoteMain(tools), tools.base);
  assert.equal(await readFile(path.join(copyPath(f, "tools"), "work.txt"), "utf8"), "tools work\n");
  // The recovered Save is retired: recovering again finds nothing to record.
  assert.deepEqual(await recover("save-1"), []);
});

test("a copy whose Git commands cannot run names its repository once, in Save and in Update", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  await prepare(f, ["library"]);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  const codexGitCommand = {
    sessionWorkSaveContext: async () => ({ code: "vibe64_test_actor_unavailable", error: "spawn gh ENOENT", ok: false })
  };
  const executionFor = (copy) => connectedCopyExecution({ codexGitCommand, copy, env: {}, session: f.session });

  await assert.rejects(save(f, { executionFor }), { code: "vibe64_test_actor_unavailable", message: "Connected repository library: spawn gh ENOENT" });
  const [updated] = await update(f, { executionFor });
  assert.equal(updated.line, "[Connected] library was not updated and is unchanged: spawn gh ENOENT");
});

test("a copy keeps derived artifacts only when it is itself a Genesis project", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await mkdir(path.join(tools.seed, "genesis"));
  await pushPeer(tools, "genesis/blueprint.md", "# Tools\n");
  await prepare(f, ["library", "tools"]);
  for (const name of ["library", "tools"]) await writeFile(path.join(copyPath(f, name), "derived.json"), "{}\n");

  const inspected = await inspectConnectedCopies({
    copies: f.copies(), derivedArtifactPaths: ["derived.json"], project: f.project, runCommand: f.github(), session: f.session
  });

  // A plain repository has no derived artifacts: the file is its work. The Genesis copy regenerates it.
  assert.deepEqual(inspected.map(copy => [copy.name, copy.unsaved]), [["library", true], ["tools", false]]);
});

test("a copy that conflicts on Update reports its conflict for review, named by its repository, and its reviewed repair resumes in that copy only", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  const tools = await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  const librarySession = await commitInCopy(f, "library", "library.txt", "session\n");
  const peer = await pushPeer(library, "library.txt", "peer\n");
  const progress = [];

  const [conflicted, current] = await update(f, { onProgress: async (entry) => { progress.push(entry); } });

  assert.equal(current.status, "already_current");
  assert.equal(conflicted.code, "vibe64_session_update_conflict");
  assert.deepEqual(conflicted.conflictPaths, ["../connected/library/library.txt"]);
  assert.equal(conflicted.error, "1 file in connected repository library needs review before this session can update: " +
    "../connected/library/library.txt. Resolve it manually or with AI, then use Review resolved conflicts to apply Update. " +
    "Fix it with AI can help with the repair.");
  assert.equal(conflicted.conflictRecovery.connectedRepository, "library");
  assert.deepEqual(conflicted.conflictRecovery.conflictPaths, conflicted.conflictPaths);
  assert.ok(conflicted.conflictRecovery.reviewId);
  assert.deepEqual(progress.map(entry => [entry.stage, entry.connectedUpdate]), [
    ["connected-failed", null],
    ["connected-updated", null]
  ]);

  // The person or the AI resolves the file in the copy, then Update applies the reviewed resolution.
  await writeFile(path.join(copyPath(f, "library"), "library.txt"), "peer and session\n");
  const [repaired] = await update(f, {
    conflictRecovery: conflicted.conflictRecovery,
    operationId: "update-2",
    reviewedConflictId: conflicted.conflictRecovery.reviewId
  });

  assert.equal(repaired.status, "updated");
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), peer);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "library.txt"), "utf8"), "peer and session\n");
  assert.notEqual(peer, librarySession);
  assert.equal(f.copies().find(copy => copy.name === "library").canonicalCommit, peer);
  assert.equal(await remoteMain(tools), tools.base);
});

test("a copy's Update interrupted after it was prepared recovers from the update it reported, as the session's own does", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "session work\n");
  const peer = await pushPeer(library, "peer.txt", "peer\n");
  const reported = [];

  // Vibe64 stops just before the prepared update changes the copy.
  const [stopped] = await update(f, {
    beforeSourceChange: async () => { throw new Error("simulated service restart"); },
    onProgress: async (entry) => { if (entry.connectedUpdate) reported.push(entry.connectedUpdate); }
  });

  assert.equal(stopped.status, "failed");
  assert.equal(reported.length, 1);
  assert.equal(reported[0].name, "library");
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), library.base);
  assert.equal(f.copies()[0].canonicalCommit, library.base);

  const recovered = await recoverConnectedCopyUpdate({
    connectedUpdate: reported[0],
    copies: f.copies(),
    executionFor: f.executionFor,
    project: f.project,
    recordCommits: f.recordCommits,
    session: f.session
  });

  assert.deepEqual(recovered, { canonicalCommit: peer, line: `[Connected] library updated to ${peer.slice(0, 12)}.`, name: "library" });
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), peer);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "peer.txt"), "utf8"), "peer\n");
  assert.equal(await readFile(path.join(copyPath(f, "library"), "work.txt"), "utf8"), "session work\n");
  assert.deepEqual([f.copies()[0].baseCommit, f.copies()[0].canonicalCommit], [peer, peer]);
});

test("Save of copies alone pushes them without the session's own pull request rule or behind check, and leaves its own repository alone", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f, { requirePullRequest: true });
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  // The session's own main moved, but the session has nothing of its own to save.
  const ownPeer = await pushPeer(service.own, "peer.txt", "peer\n");

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });

  assert.equal(saved.status, "saved");
  assert.equal(saved.saveCommit, undefined);
  assert.deepEqual(saved.connected.map(copy => copy.name), ["library"]);
  assert.equal(await remoteMain(library), saved.connected[0].saveCommit);
  assert.equal(await git(library.bare, ["show", `${saved.connected[0].saveCommit}:work.txt`]), "library work");
  assert.equal(await remoteMain(service.own), ownPeer);
  assert.equal(f.session.metadata.canonical_commit, service.own.base);
});

// A pull request proposes the session's own commits: one whose only work is in a copy has nothing to propose. Before,
// its Save pushed the copy straight to its main, then wrote an empty canonical and base commit into the session.
test("a pull request of a session whose only work is in a copy is refused before any copy pushes, and its commits stay", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  const libraryMain = await remoteMain(library);
  Object.assign(f.session.metadata, {
    github_pull_request: JSON.stringify({ baseRepository: "example/project", headBranch: "vibe64/proposal", headRepository: "example/project" }),
    session_git_command_actor_scope: "owner",
    session_git_command_actor_session_id: SESSION_ID,
    session_git_command_actor_source_root: f.session.sourcePath,
    session_git_command_actor_user_key: "owner"
  });
  const published = [];
  service.project.publishSessionPullRequest = async (source) => {
    published.push(source);
    return { ...source, number: 7 };
  };

  await assert.rejects(service.work.createSessionPullRequest(SESSION_ID, {
    destinationReview: { ...service.destinationReview, branch: "vibe64/proposal" },
    operationId: "pull-request-1",
    title: "Propose the library work"
  }), { code: "vibe64_session_pull_request_no_own_work" });

  assert.equal(await remoteMain(library), libraryMain, "the copy pushed nothing");
  assert.deepEqual([f.session.metadata.canonical_commit, f.session.metadata.base_commit], [service.own.base, service.own.base]);
  assert.deepEqual(published, []);
});

// Refused only inside its Save, the pull request had already linked the session to its proposal branch and pushed that
// branch, so the "Save it instead" Save, and every later one, went to the proposal branch with no pull request.
test("a pull request of a session whose only work is in a copy is refused before the session is linked or anything pushes", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  const libraryMain = await remoteMain(library);
  Object.assign(f.session.metadata, {
    session_git_command_actor_scope: "owner",
    session_git_command_actor_session_id: SESSION_ID,
    session_git_command_actor_source_root: f.session.sourcePath,
    session_git_command_actor_user_key: "owner"
  });
  const linked = { ...f.session.metadata };
  service.project.preparePullRequestSource = async () => ({
    baseRepository: "example/project", headBranch: "vibe64/proposal", headRepository: "example/project"
  });

  await assert.rejects(service.work.createSessionPullRequest(SESSION_ID, {
    destinationReview: service.destinationReview,
    operationId: "pull-request-1",
    title: "Propose the library work"
  }), { code: "vibe64_session_pull_request_no_own_work" });

  assert.deepEqual(
    ["github_pull_request", "source_remote_url", "repository_mode"].map(name => f.session.metadata[name]),
    [undefined, linked.source_remote_url, linked.repository_mode],
    "the session's Saves still go where they went"
  );
  assert.equal(await git(service.own.bare, ["for-each-ref", "refs/heads/vibe64/proposal"]), "", "no proposal branch was pushed");
  assert.equal(await remoteMain(library), libraryMain, "the copy pushed nothing");

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });
  assert.equal(await remoteMain(library), saved.connected[0].saveCommit, "Save, as the refusal says, saves the copy to its main");
});

// With no work anywhere, the pull request linked the session to its proposal branch and pushed it, and only then did
// its Save refuse "no work to save": the session's later Saves went to a proposal branch with no pull request.
test("a pull request of a session with no work at all is refused before the session is linked, with copies or without", async (t) => {
  for (const connected of [["library"], []]) {
    const f = await fixture(t);
    if (connected.length) await githubRepository(f, "library");
    await prepare(f, connected);
    const service = await sessionService(f);
    Object.assign(f.session.metadata, {
      session_git_command_actor_scope: "owner",
      session_git_command_actor_session_id: SESSION_ID,
      session_git_command_actor_source_root: f.session.sourcePath,
      session_git_command_actor_user_key: "owner"
    });
    const linked = { ...f.session.metadata };
    service.project.preparePullRequestSource = async () => ({
      baseRepository: "example/project", headBranch: "vibe64/proposal", headRepository: "example/project"
    });

    await assert.rejects(service.work.createSessionPullRequest(SESSION_ID, {
      destinationReview: service.destinationReview,
      operationId: "pull-request-1",
      title: "Propose nothing"
    }), { code: "vibe64_session_save_no_changes", message: "This session has no work to save." }, `copies: ${connected}`);

    assert.deepEqual(
      ["github_pull_request", "source_remote_url", "repository_mode"].map(name => f.session.metadata[name]),
      [undefined, linked.source_remote_url, linked.repository_mode],
      `copies: ${connected}: the session's Saves still go where they went`
    );
    assert.equal(await git(service.own.bare, ["for-each-ref", "refs/heads/vibe64/proposal"]), "", `copies: ${connected}: no proposal branch`);
  }
});

test("a Save of the session and a copy gives both commits the message the session's AI recorded, word for word", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  await writeFile(path.join(f.session.sourcePath, "own.txt"), "own work\n");
  const story = "Fix the library's retry and its caller together\n\nSymptom: \"retry: undefined\".\nCause: the caller passed no options.\nClass: every caller; all pass them now.";
  assert.equal(await service.work.recordSessionSaveMessage(SESSION_ID, { message: story }), story);

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });

  assert.equal(saved.status, "saved");
  assert.equal(await git(library.bare, ["log", "-1", "--format=%B", saved.connected[0].saveCommit]), story);
  assert.equal(await git(service.own.bare, ["log", "-1", "--format=%B", saved.saveCommit]), story);
  assert.equal(saved.recordedMessageOlder, undefined);
  assert.equal(f.session.metadata.session_save_message, undefined, "the message is spent once saved");
});

/** Commits `file` in `folder` with `message`, as a session's AI commits its own work. */
async function commitOwn(folder, file, message) {
  await writeFile(path.join(folder, file), `${file}\n`);
  await git(folder, ["add", file]);
  await git(folder, ["commit", "-m", message]);
}

// With no message recorded, Save's commit is the session's own commits' messages, oldest first and whole, in every
// repository it commits: until 16 Dec 2026 Save named it from the changed files and threw some 120 commits' messages
// away, `Public:` lines and all.
test("a Save with no recorded message keeps the messages of the session's own commits, oldest first, whole", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  const first = "Fix the caller's retry\n\nCause: no options.\n\nPublic: Fix the caller's retry";
  const second = "Name the retry's limit";
  await commitOwn(f.session.sourcePath, "one.txt", first);
  await commitOwn(f.session.sourcePath, "two.txt", second);
  await writeFile(path.join(f.session.sourcePath, "unsaved.txt"), "work not yet committed\n");
  await commitOwn(copyPath(f, "library"), "lib.txt", "Give the library a retry limit");

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });

  assert.equal(saved.status, "saved");
  assert.equal(await git(service.own.bare, ["log", "-1", "--format=%B", saved.saveCommit]), `${first}\n\n${second}`);
  assert.equal(await git(library.bare, ["log", "-1", "--format=%B", saved.connected[0].saveCommit]), "Give the library a retry limit");
});

test("a recorded message wins over the session's own commits' messages", async (t) => {
  const f = await fixture(t);
  await prepare(f, []);
  const service = await sessionService(f);
  await commitOwn(f.session.sourcePath, "one.txt", "A message the recorded one replaces");
  const story = "Give the retry a limit\n\nCause: it retried forever.";
  await service.work.recordSessionSaveMessage(SESSION_ID, { message: story });

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });

  assert.equal(await git(service.own.bare, ["log", "-1", "--format=%B", saved.saveCommit]), story);
});

test("a Save with no recorded message and no commits of the session's own is named for its changes", async (t) => {
  const f = await fixture(t);
  await prepare(f, []);
  const service = await sessionService(f);
  await writeFile(path.join(f.session.sourcePath, "own.txt"), "own work\n");

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });

  // The Helper names it; with no Helper here, Save's own fallback name does.
  assert.match(await git(service.own.bare, ["log", "-1", "--format=%B", saved.saveCommit]), /^Save work [0-9a-f]{12}$/u);
});

// The message covers every repository Save commits: a copy edited after it was recorded makes it older than the work
// in the copy and in the session's own repository alike, so Save names both commits itself.
test("a Save after a copy changed since the AI recorded its message uses it in neither repository", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  await writeFile(path.join(f.session.sourcePath, "own.txt"), "own work\n");
  await service.work.recordSessionSaveMessage(SESSION_ID, { message: "Fix the library's retry and its caller together" });
  await writeFile(path.join(copyPath(f, "library"), "later.txt"), "library work after the message\n");

  const saved = await service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" });

  assert.equal(saved.status, "saved");
  assert.match(await git(library.bare, ["log", "-1", "--format=%B", saved.connected[0].saveCommit]), /^Save work [0-9a-f]{12}$/u);
  assert.match(await git(service.own.bare, ["log", "-1", "--format=%B", saved.saveCommit]), /^Save work [0-9a-f]{12}$/u);
  assert.equal(saved.recordedMessageOlder, true);
  assert.equal(f.session.metadata.session_save_message, undefined, "the record is cleared once Save saved");
});

test("Save refuses before any copy is pushed while the session's own repository, which has work, is behind its main", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  await writeFile(path.join(f.session.sourcePath, "own.txt"), "own work\n");
  const ownPeer = await pushPeer(service.own, "peer.txt", "peer\n");

  await assert.rejects(
    service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" }),
    (error) => {
      assert.equal(error.code, "vibe64_session_save_update_required");
      assert.match(error.message, /^Main has 1 newer saved version \((just now|1 minute ago), 1 file\)\. Update this session to take it in \(your unsaved work stays\), then Save\.$/u);
      assert.equal(error.details.newerSaved.incomingVersions[0].commit, ownPeer);
      return true;
    }
  );
  assert.equal(await remoteMain(library), library.base);
  assert.equal(await remoteMain(service.own), ownPeer);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "work.txt"), "utf8"), "library work\n");
});

// Every session page load reads the session's work. Its own repository and each copy are separate repositories, each
// read by its own process, so the answer waits for the slowest of them, not for their sum.
test("a session's work reads its own repository and its copies at the same time", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  const reads = { [path.resolve(f.session.sourcePath)]: "own", [path.resolve(copyPath(f, "library"))]: "library" };
  const events = [];
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function recordedSpawn(options) {
    const started = spawn.call(this, options);
    const read = reads[path.resolve(String(options?.cwd || ""))];
    if (read && (options?.args || []).some(arg => String(arg).endsWith("sessionWorkOperationCommand.js"))) {
      events.push(`start ${read}`);
      this.once("exit", () => events.push(`exit ${read}`));
    }
    return started;
  };
  let work;
  try {
    work = await service.inspection.inspectSessionWork(SESSION_ID);
  } finally {
    ChildProcess.prototype.spawn = spawn;
  }
  assert.deepEqual(work.connected.map(copy => [copy.name, copy.status, copy.unsaved]), [["library", "ready", false]]);
  assert.equal(work.unsaved, false);
  assert.deepEqual(events.slice(0, 2).sort(), ["start library", "start own"], events.join(", "));
});

// Every session page load checks the session for updates, and the first check after a restart (or after its 25 s)
// fetches each repository from GitHub: on a hosted workspace about 2 s each, 4.6 s for a session with one copy. Its own
// repository and each copy are separate repositories, so one hold of the project source lock covers them all, fetched
// at the same time: the check waits for the slowest fetch, not for their sum, and no Save starts between them.
test("an update check fetches its own repository and its copies at the same time, under one hold of the source lock", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  let holds = 0;
  let holding = 0;
  const service = await sessionService(f, {
    runProjectSourceExclusive: async (operation) => {
      holds += 1;
      holding += 1;
      try {
        return await operation();
      } finally {
        holding -= 1;
      }
    }
  });
  const github = f.github;
  let checking = 0;
  let mostAtOnce = 0;
  let checksOutsideHold = 0;
  f.github = (requests) => {
    const run = github(requests);
    return async (request = {}) => {
      if (!String(request.input || "").includes('"operation":"check-updates"')) return run(request);
      if (!holding) checksOutsideHold += 1;
      checking += 1;
      mostAtOnce = Math.max(mostAtOnce, checking);
      try {
        return await run(request);
      } finally {
        checking -= 1;
      }
    };
  };

  const check = await service.inspection.checkSessionUpdates(SESSION_ID, {});

  assert.equal(check.updateAvailable, false);
  assert.deepEqual(check.connected.map(copy => [copy.name, copy.updateAvailable]), [["library", false], ["tools", false]]);
  assert.equal(holds, 1, "the check holds the project source lock once");
  assert.equal(checksOutsideHold, 0);
  assert.equal(mostAtOnce, 3, "the session's own repository and both copies are checked at the same time");
});

test("copies checked at the same time fail with the first failing copy in their order, as copies checked in turn did", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  await githubRepository(f, "tools");
  await prepare(f, ["library", "tools"]);
  let toolsFailed;
  const toolsFailure = new Promise((resolve) => { toolsFailed = resolve; });

  // tools fails first; library, listed first, fails after it.
  await assert.rejects(checkConnectedCopies({
    copies: f.copies(),
    executionFor: async (copy) => {
      if (copy.name === "tools") {
        toolsFailed();
        throw new Error("tools could not be read");
      }
      await toolsFailure;
      throw new Error("library could not be read");
    },
    operationId: "check-1",
    project: f.project,
    session: f.session
  }), (error) => {
    assert.match(error.message, /library could not be read/u);
    return true;
  });
});

test("an interrupted Save of copies alone recovers as saved once every copy it pushed is recorded", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");
  const write = f.store.writeMetadataValue;
  // Vibe64 stops after the copy's push, before Save records it: the write of the copy's pushed commit fails. The
  // writes Save makes before it pushes (the session's speaker record, say) still land.
  f.store.writeMetadataValue = async (sessionId, name, value) => {
    if (name === "connected_copies") throw new Error("simulated service restart");
    return write(sessionId, name, value);
  };
  await assert.rejects(
    service.work.saveSessionWork(SESSION_ID, { destinationReview: service.destinationReview, operationId: "save-1" }),
    /simulated service restart/u
  );
  f.store.writeMetadataValue = write;
  const pushed = await remoteMain(library);
  assert.notEqual(pushed, library.base);

  const recovered = await service.work.recoverSessionWorkSave(SESSION_ID, { recovery: { operationId: "save-1", status: "running" } });

  assert.equal(recovered.status, "saved");
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.saveCommit, undefined);
  assert.deepEqual(recovered.connected, [{ name: "library", saveCommit: pushed }]);
  assert.equal(f.copies()[0].canonicalCommit, pushed);
  assert.equal(f.session.metadata.canonical_commit, service.own.base);
});

test("an interrupted Save of copies alone stays retryable while a copy still holds unsaved work", async (t) => {
  const f = await fixture(t);
  await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "library work\n");

  // This Save never pushed: the copy's work is still unsaved.
  await assert.rejects(
    service.work.recoverSessionWorkSave(SESSION_ID, { recovery: { operationId: "save-1", status: "running" } }),
    { code: "vibe64_session_save_interrupted_retryable" }
  );
});

test("the service routes a copy's conflict review to that copy, and failure inspection reads that copy's checkout", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const service = await sessionService(f);
  await commitInCopy(f, "library", "library.txt", "session\n");
  const peer = await pushPeer(library, "library.txt", "peer\n");

  const conflicted = await service.work.updateSessionWork(SESSION_ID, { operationId: "update-1" });
  assert.equal(conflicted.status, "already_current");
  const recovery = conflicted.connected[0].conflictRecovery;
  assert.equal(recovery.connectedRepository, "library");
  const failure = (connectedRepository) => service.inspection.inspectSessionUpdateFailure(SESSION_ID, {
    connectedRepository,
    targetCommit: recovery.canonicalCommit
  });
  assert.deepEqual([(await failure("library")).targetInHead, (await failure("library")).updateNeeded], [false, true]);
  // The session's own checkout knows nothing of the copy's main.
  assert.equal((await failure("")).updateNeeded, false);

  await writeFile(path.join(copyPath(f, "library"), "library.txt"), "peer and session\n");
  const repaired = await service.work.updateSessionWork(SESSION_ID, {
    conflictRecovery: recovery,
    operationId: "update-2",
    reviewedConflictId: recovery.reviewId
  });

  assert.equal(repaired.connected[0].status, "updated");
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), peer);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "library.txt"), "utf8"), "peer and session\n");
  assert.equal((await failure("library")).targetInHead, true);
});

test("an interrupted Update recovers the copy it was applying before the session's own repository", async (t) => {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  let stop = true;
  const service = await sessionService(f, {
    invalidateWorkspaceSetup: async () => {
      if (stop) throw new Error("simulated service restart");
    }
  });
  await writeFile(path.join(copyPath(f, "library"), "work.txt"), "session work\n");
  const peer = await pushPeer(library, "peer.txt", "peer\n");
  const reported = [];
  await service.work.updateSessionWork(SESSION_ID, {
    onProgress: async (entry) => { if (entry.connectedUpdate) reported.push(entry.connectedUpdate); },
    operationId: "update-1"
  });
  assert.equal(reported.length, 1);
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), library.base);
  stop = false;

  // The session's own repository had not started, so its part stays retryable, as it is without copies.
  await assert.rejects(
    service.work.recoverSessionWorkUpdate(SESSION_ID, { recovery: { connectedUpdate: reported.at(-1), operationId: "update-1", status: "running" } }),
    { code: "vibe64_session_update_interrupted_retryable" }
  );
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), peer);
  assert.equal(await readFile(path.join(copyPath(f, "library"), "work.txt"), "utf8"), "session work\n");
  assert.equal(f.copies()[0].canonicalCommit, peer);
});

/**
 * An Update of a session whose copy `library` has a peer's work to take, while a preparation runs: the session's
 * workspace preparation service over a runner whose run ends when `finishPreparation` is called.
 */
async function updateDuringPreparation(t, { runningPreparationWaitMs } = {}) {
  const f = await fixture(t);
  const library = await githubRepository(f, "library");
  await prepare(f, ["library"]);
  const peer = await pushPeer(library, "peer.txt", "peer\n");
  const run = Promise.withResolvers();
  let running = true;
  const order = [];
  f.session.workspaceSetup = { currentLabel: "Install dependencies", status: "running" };
  const workspacePreparation = createServiceWorkspacePreparation({
    project: {},
    publishSessionChanged: {},
    restartPreviewAfterSetup: async () => ({ ok: true }),
    runningPreparationWaitMs,
    sessionAccess: { publishTerminalSessionChanged: async () => {} },
    workspaceSetup: {
      invalidate: async ({ sourceChange }) => { order.push(`required, source change: ${sourceChange}`); },
      wait: () => running ? run.promise : null
    }
  });
  const service = await sessionService(f, { workspacePreparation });
  const waiting = Promise.withResolvers();
  const progress = [];
  const finishPreparation = () => {
    order.push("preparation finished");
    running = false;
    run.resolve({ status: "succeeded" });
  };
  const update = (input = {}) => service.work.updateSessionWork(SESSION_ID, {
    onProgress: async (entry) => {
      progress.push(entry.message);
      if (entry.stage === "workspace-setup-waiting") waiting.resolve();
    },
    operationId: "update-1",
    ...input
  });
  // Resolves once the Update waits for the preparation; an Update that ends first did not wait.
  const waitingFor = (updating) => Promise.race([waiting.promise, updating.then(
    (result) => assert.fail(`Update did not wait for the running preparation: ${JSON.stringify(result)}`),
    (error) => assert.fail(`Update did not wait for the running preparation: ${error.message}`)
  )]);
  return { f, finishPreparation, library, order, peer, progress, update, waitingFor };
}

test("an Update during a running preparation waits for it, saying so, and then updates", async (t) => {
  const { f, finishPreparation, order, peer, progress, update, waitingFor } = await updateDuringPreparation(t);
  const updating = update();
  await waitingFor(updating);
  assert.deepEqual(progress, ["The workspace is being prepared (Install dependencies); waiting for it to finish."]);
  assert.deepEqual(order, [], "Update changes nothing while the preparation runs");
  finishPreparation();
  const updated = await updating;
  assert.equal(updated.connected[0].status, "updated");
  assert.equal(await git(copyPath(f, "library"), ["rev-parse", "HEAD"]), peer);
  // Marked required only after the run ended, keeping the record of what it prepared.
  assert.deepEqual(order, ["preparation finished", "required, source change: true"]);
});

test("Cancel ends an Update that waits for a running preparation, and a preparation past the wait's bound refuses, naming it", async (t) => {
  const cancelled = await updateDuringPreparation(t);
  const controller = new AbortController();
  const updating = cancelled.update({ signal: controller.signal });
  await cancelled.waitingFor(updating);
  controller.abort();
  await assert.rejects(updating, { code: "vibe64_session_update_cancelled" });
  assert.deepEqual(cancelled.order, []);
  assert.equal(await git(copyPath(cancelled.f, "library"), ["rev-parse", "HEAD"]), cancelled.library.base);

  const stuck = await updateDuringPreparation(t, { runningPreparationWaitMs: 20 });
  await assert.rejects(stuck.update(), {
    code: "vibe64_workspace_setup_running",
    message: "The workspace is being prepared (Install dependencies). Try again when it finishes."
  });
  assert.deepEqual(stuck.order, []);
  assert.equal(await git(copyPath(stuck.f, "library"), ["rev-parse", "HEAD"]), stuck.library.base);
  stuck.finishPreparation();
});
