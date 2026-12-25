import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  checkpointRefs,
  createGitTurnCheckpoint,
  createGitTurnCheckpointAsOneJob,
  writeGitWorktreeTree
} from "../../packages/vibe64-execution/src/server/gitTurnCheckpoint.js";
import {
  runVibe64Command
} from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { RUNTIME_ENTRIES } from "../../tooling/release/runtime-package.mjs";
import { endChildInput } from "./childInputTestHelpers.js";
import { withoutGitMaintenance } from "./gitPackTestHelpers.js";

const execFileAsync = promisify(execFile);
const CHECKPOINT_SERVER_ROOT = fileURLToPath(new URL("../../packages/vibe64-execution/src/server/", import.meta.url));

// The daemon checkpoints a turn as one job; Save and Update run the same
// sequence directly inside their own job. Both must give the same result.
async function checkpointAsOneJob(input = {}) {
  const requests = [];
  try {
    return await createGitTurnCheckpointAsOneJob({ ...input, runCommand: (request) => {
      requests.push(request);
      return runVibe64Command(request);
    } });
  } finally {
    assert.equal(requests.length, 1, "a turn checkpoint ran more than one job");
  }
}

const CHECKPOINT_ENTRY_POINTS = [
  ["in this process", (input) => createGitTurnCheckpoint({ ...input, runCommand: runVibe64Command })],
  ["as one job", checkpointAsOneJob]
];

for (const [entry, create] of CHECKPOINT_ENTRY_POINTS) {
  test(`turn checkpoints capture the complete saveable tree without changing the branch, index, or worktree (${entry})`, async () => {
    const root = await createRepository();
    try {
      const headBefore = await git(root, ["rev-parse", "HEAD"]);
      await writeFile(path.join(root, "tracked.txt"), "changed\n", "utf8");
      await writeFile(path.join(root, "untracked.txt"), "new\n", "utf8");
      const statusBefore = await git(root, ["status", "--porcelain=v1"]);
      const result = await create({
        outerTurnId: "client-message-1",
        outcome: "completed",
        sessionId: "session-1",
        timestamp: "2026-08-18T09:00:00.000Z",
        worktreePath: root
      });

      assert.equal(result.ok, true);
      assert.equal(result.created, true);
      assert.equal(await git(root, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(await git(root, ["status", "--porcelain=v1"]), statusBefore);
      assert.equal(await git(root, ["show", `${result.commit}:tracked.txt`]), "changed");
      assert.equal(await git(root, ["show", `${result.commit}:untracked.txt`]), "new");
      assert.equal(await git(root, ["rev-parse", result.latestRef]), result.commit);
      assert.equal((await readFile(path.join(root, "tracked.txt"), "utf8")), "changed\n");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

for (const [entry, create] of CHECKPOINT_ENTRY_POINTS) {
  test(`turn checkpoint retries are object-identical and a later turn advances latest (${entry})`, async () => {
    const root = await createRepository();
    try {
      await writeFile(path.join(root, "tracked.txt"), "turn one\n", "utf8");
      const input = {
        outerTurnId: "client-message-1",
        outcome: "completed",
        sessionId: "session-1",
        timestamp: "2026-08-18T09:00:00.000Z",
        worktreePath: root
      };
      const first = await create(input);
      const retry = await create(input);
      assert.equal(retry.created, false);
      assert.equal(retry.commit, first.commit);

      await writeFile(path.join(root, "tracked.txt"), "turn two\n", "utf8");
      const second = await create({
        ...input,
        outerTurnId: "provider-successor-independent-outer-turn",
        timestamp: "2026-08-18T09:05:00.000Z"
      });
      assert.notEqual(second.commit, first.commit);
      assert.equal(second.baseCommit, first.commit);
      assert.equal(await git(root, ["rev-parse", second.latestRef]), second.commit);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

for (const [entry, create] of CHECKPOINT_ENTRY_POINTS) {
  test(`a turn checkpoint names the source paths changed since the previous one, or says it cannot (${entry})`, async () => {
    const root = await createRepository();
    try {
      let minute = 0;
      const turn = () => {
        minute += 1;
        return create({ outerTurnId: `turn-${minute}`, outcome: "completed", sessionId: "session-1",
          timestamp: `2026-11-27T09:${String(minute).padStart(2, "0")}:00.000Z`, worktreePath: root });
      };
      await writeFile(path.join(root, "tracked.txt"), "turn one\n");
      // The first has HEAD as its parent, which misses what a turn committed.
      assert.equal((await turn()).changedPaths, null);
      await mkdir(path.join(root, "genesis"));
      await writeFile(path.join(root, "genesis", "engineering.md"), "# Engineering\n");
      await writeFile(path.join(root, "tracked.txt"), "turn two\n");
      assert.deepEqual((await turn()).changedPaths, ["genesis/engineering.md", "tracked.txt"]);
      // What the turn committed is still a change since the previous checkpoint.
      await writeFile(path.join(root, "tracked.txt"), "turn three\n");
      await git(root, ["commit", "-qam", "the agent's commit"]);
      assert.deepEqual((await turn()).changedPaths, ["tracked.txt"]);
      assert.deepEqual((await turn()).changedPaths, []);
      for (let index = 0; index <= 100; index += 1) await writeFile(path.join(root, `generated-${index}.txt`), "x\n");
      assert.equal((await turn()).changedPaths, null, "more than 100 changed paths are unknown");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

for (const [entry, create] of CHECKPOINT_ENTRY_POINTS) {
  test(`terminal outcome changes reuse the original checkpoint and retain its recorded outcome (${entry})`, async () => {
    const root = await createRepository();
    try {
      const input = { sessionId: "session-1", outerTurnId: "failed-claude-turn", outcome: "failed",
        timestamp: "2026-10-10T02:23:47.000Z", worktreePath: root };
      await writeFile(path.join(root, "tracked.txt"), "work before credit exhaustion\n");
      const first = await create(input);
      await writeFile(path.join(root, "tracked.txt"), "later work must not replace the snapshot\n");
      const later = await create({ ...input, outerTurnId: "later-turn", outcome: "completed" });
      const status = await git(root, ["status", "--porcelain=v1"]);
      const head = await git(root, ["rev-parse", "HEAD"]);
      for (const outcome of ["interrupted", "cancelled", "completed", "failed"]) {
        const retry = await create({ ...input, outcome, timestamp: "2026-10-10T02:23:49.000Z" });
        assert.equal(retry.commit, first.commit);
        assert.equal(retry.tree, first.tree);
        assert.equal(retry.created, false);
        assert.equal(retry.outcome, "failed");
        assert.equal(await git(root, ["rev-parse", retry.latestRef]), later.commit);
        assert.equal(await git(root, ["status", "--porcelain=v1"]), status);
        assert.equal(await git(root, ["rev-parse", "HEAD"]), head);
        assert.equal(await git(root, ["show", `${retry.commit}:tracked.txt`]), "work before credit exhaustion");
      }
    } finally { await rm(root, { force: true, recursive: true }); }
  });
}

for (const [entry, create] of CHECKPOINT_ENTRY_POINTS) {
  test(`checkpoint retries still reject a different session, turn or malformed recorded outcome (${entry})`, async () => {
    const root = await createRepository();
    try {
      const input = { sessionId: "session-1", outerTurnId: "turn-1", outcome: "failed",
        timestamp: "2026-10-10T02:23:47.000Z", worktreePath: root };
      const first = await create(input);
      const message = await git(root, ["show", "-s", "--format=%B", first.commit]);
      for (const corrupt of [message.replaceAll("session-1", "session-2"), message.replaceAll("turn-1", "turn-2"),
        message.replace("Vibe64-Turn-Outcome: failed", "Vibe64-Turn-Outcome: unknown")]) {
        const impostor = await git(root, ["commit-tree", first.tree, "-p", first.baseCommit, "-m", corrupt]);
        await git(root, ["update-ref", first.turnRef, impostor]);
        await assert.rejects(create({ ...input, outcome: "interrupted" }),
          { code: "vibe64_checkpoint_identity_mismatch" });
        assert.equal(await git(root, ["rev-parse", first.turnRef]), impostor);
        assert.equal(await git(root, ["rev-parse", first.latestRef]), first.commit);
      }
    } finally { await rm(root, { force: true, recursive: true }); }
  });
}

test("checkpoint publication retries a competing latest ref without losing either turn or changing source", async () => {
  const root = await createRepository();
  try {
    const input = { outerTurnId: "repair", outcome: "completed", runCommand: runVibe64Command, sessionId: "session-1",
      timestamp: "2026-08-18T09:00:00.000Z", worktreePath: root };
    const previous = await createGitTurnCheckpoint({ ...input, outerTurnId: "previous" });
    await writeFile(path.join(root, "tracked.txt"), "repaired work\n", "utf8");
    const head = await git(root, ["rev-parse", "HEAD"]);
    const status = await git(root, ["status", "--porcelain=v1"]);
    let competingCommit;
    let publications = 0;
    const checkpoint = await createGitTurnCheckpoint({ ...input, runCommand: async (request) => {
      if (request.args[0] === "update-ref" && request.args[1] === "--stdin") {
        publications += 1;
        if (publications === 1) {
          competingCommit = await git(root, ["commit-tree", `${head}^{tree}`, "-p", previous.commit, "-m", "Another completed turn"]);
          const competingRefs = checkpointRefs({ ...input, outerTurnId: "competing" });
          await git(root, ["update-ref", competingRefs.turnRef, competingCommit]);
          await git(root, ["update-ref", competingRefs.latestRef, competingCommit, previous.commit]);
        }
      }
      return runVibe64Command(request);
    } });
    assert.equal(publications, 2);
    assert.equal(checkpoint.baseCommit, competingCommit);
    assert.equal(await git(root, ["rev-parse", checkpoint.latestRef]), checkpoint.commit);
    assert.equal(await git(root, ["rev-parse", checkpoint.turnRef]), checkpoint.commit);
    assert.equal(await git(root, ["show", `${checkpoint.commit}:tracked.txt`]), "repaired work");
    assert.equal(await git(root, ["rev-parse", `${checkpoint.commit}^^`]), previous.commit);
    assert.equal(await git(root, ["rev-parse", "HEAD"]), head);
    assert.equal(await git(root, ["status", "--porcelain=v1"]), status);
    assert.equal((await createGitTurnCheckpoint(input)).commit, checkpoint.commit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("checkpoint publication leaves no partial turn ref and does not retry an unrelated Git failure", async () => {
  const root = await createRepository();
  try {
    const input = { outerTurnId: "repair", sessionId: "session-1",
      timestamp: "2026-08-18T09:00:00.000Z", worktreePath: root };
    let publications = 0;
    await assert.rejects(createGitTurnCheckpoint({ ...input, runCommand: async (request) => {
      if (request.args[0] === "update-ref") {
        publications += 1;
        return { ok: false, stderr: "Permission denied" };
      }
      return runVibe64Command(request);
    } }), /Permission denied/);
    assert.equal(publications, 1);
    assert.equal(await git(root, ["for-each-ref", "--format=%(refname)", "refs/vibe64/checkpoints"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("later checkpoints drop files that became ignored without removing them from the worktree", async () => {
  const root = await createRepository();
  try {
    const localPath = path.join(root, "local.bin");
    await writeFile(localPath, "local only\n", "utf8");
    const first = await createGitTurnCheckpoint({
      outerTurnId: "client-message-1",
      outcome: "completed",
      runCommand: runVibe64Command,
      sessionId: "session-1",
      timestamp: "2026-08-18T09:00:00.000Z",
      worktreePath: root
    });
    assert.equal(await git(root, ["show", `${first.commit}:local.bin`]), "local only");

    await writeFile(path.join(root, ".gitignore"), "/local.bin\n", "utf8");
    const second = await createGitTurnCheckpoint({
      outerTurnId: "client-message-2",
      outcome: "completed",
      runCommand: runVibe64Command,
      sessionId: "session-1",
      timestamp: "2026-08-18T09:05:00.000Z",
      worktreePath: root
    });

    assert.equal(second.baseCommit, first.commit);
    await assert.rejects(git(root, ["cat-file", "-e", `${second.commit}:local.bin`]));
    assert.equal(await readFile(localPath, "utf8"), "local only\n");
    assert.equal(await git(root, ["show", `${second.commit}:.gitignore`]), "/local.bin");
    assert.equal(second.tree, await writeGitWorktreeTree({
      baseCommit: "HEAD",
      runCommand: runVibe64Command,
      worktreePath: root
    }));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a worktree tree can overlay only selected resolution paths onto a prepared tree", async () => {
  const root = await createRepository();
  try {
    await writeFile(path.join(root, "canonical-only.txt"), "canonical\n", "utf8");
    await git(root, ["add", "canonical-only.txt"]);
    const preparedTree = await git(root, ["write-tree"]);
    await git(root, ["reset", "--", "canonical-only.txt"]);
    await writeFile(path.join(root, "tracked.txt"), "resolved\n", "utf8");
    await writeFile(path.join(root, "canonical-only.txt"), "old worktree\n", "utf8");

    const result = await writeGitWorktreeTree({
      baseCommit: preparedTree,
      paths: ["tracked.txt"],
      runCommand: runVibe64Command,
      worktreePath: root
    });

    assert.equal(await git(root, ["show", `${result}:tracked.txt`]), "resolved");
    assert.equal(await git(root, ["show", `${result}:canonical-only.txt`]), "canonical");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("selected conflict paths are literal filenames, never Git pathspecs", async () => {
  const root = await createRepository();
  try {
    const selected = ["file[1].txt", ":(glob)*"];
    for (const name of [...selected, "file1.txt"]) await writeFile(path.join(root, name), "original\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "Literal path fixtures"]);
    for (const name of selected) await writeFile(path.join(root, name), "resolved\n");
    await writeFile(path.join(root, "file1.txt"), "unrelated staged work\n");
    await git(root, ["add", "file1.txt"]);
    const index = await git(root, ["write-tree"]);
    const status = await git(root, ["status", "--porcelain"]);
    const tree = await writeGitWorktreeTree({ paths: selected, runCommand: runVibe64Command, worktreePath: root });
    for (const name of selected) assert.equal(await git(root, ["show", tree + ":" + name]), "resolved");
    assert.equal(await git(root, ["show", tree + ":file1.txt"]), "original");
    assert.equal(await git(root, ["write-tree"]), index);
    assert.equal(await git(root, ["status", "--porcelain"]), status);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the disk budget sizes only the selected paths, read literally as the tree adds them", async () => {
  const root = await createRepository();
  try {
    const selected = ["file[1].txt", ":(glob)*"];
    for (const name of selected) await writeFile(path.join(root, name), "original\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "Literal path fixtures"]);
    for (const name of selected) await writeFile(path.join(root, name), "resolved\n");
    // Large unselected work that the same names, read as pathspecs, would match.
    await writeFile(path.join(root, "file1.txt"), "u".repeat(4096));
    await writeFile(path.join(root, "tracked.txt"), "t".repeat(4096));
    const tree = await writeGitWorktreeTree({
      paths: selected,
      runCommand: runVibe64Command,
      temporaryDiskBudgetBytes: 1024,
      temporaryDiskReserveBytes: 0,
      worktreePath: root
    });
    for (const name of selected) assert.equal(await git(root, ["show", tree + ":" + name]), "resolved");
    assert.equal(await git(root, ["ls-tree", "--name-only", tree, "--", "file1.txt"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a worktree tree hashes the files that changed, not every tracked file, and is the tree an empty index gives", async () => {
  // Each /work read, update check and turn checkpoint writes the worktree's tree. Started from an empty index,
  // `git add -A` re-read and re-stored every tracked file each time; Git freshens each object it stores, counted here.
  const freshened = {};
  for (const files of [40, 400]) {
    const root = await createRepository();
    try {
      const written = [path.join(root, "tracked.txt")];
      for (let index = 0; index < files; index += 1) {
        const file = path.join(root, `dir${index % 8}`, `file${index}.txt`);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `file ${index}\n`);
        written.push(file);
      }
      // Files older than the index that records them, as files written before Git last looked at the worktree are.
      const hourAgo = new Date(Date.now() - 3_600_000);
      await Promise.all(written.map((file) => utimes(file, hourAgo, hourAgo)));
      await git(root, ["add", "-A"]);
      await git(root, ["commit", "-m", "files"]);
      await writeFile(path.join(root, "dir1", "file1.txt"), "changed\n");
      await writeFile(path.join(root, "new.txt"), "new\n");
      await rm(path.join(root, "dir2", "file2.txt"));
      const longAgo = new Date("2001-01-01T00:00:00.000Z");
      await Promise.all((await looseObjects(root)).map((file) => utimes(file, longAgo, longAgo)));

      const tree = await writeGitWorktreeTree({ runCommand: runVibe64Command, worktreePath: root });

      const times = await Promise.all((await looseObjects(root)).map(async (file) => (await stat(file)).mtimeMs));
      freshened[files] = times.filter((time) => time > longAgo.getTime()).length;
      assert.equal(tree, await emptyIndexTree(root), `${files} files`);
      assert.equal(await git(root, ["show", `${tree}:dir1/file1.txt`]), "changed");
      assert.equal(await git(root, ["show", `${tree}:new.txt`]), "new");
      await assert.rejects(git(root, ["cat-file", "-e", `${tree}:dir2/file2.txt`]));
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }
  assert.equal(freshened[400], freshened[40], `objects stored: ${JSON.stringify(freshened)}`);
});

// The session can write its own .git folder, so it can put a link in its
// index's place naming a file of the editor's own, or another project's index
// (its file names and contents' hashes). The editor copies the index to seed
// the temporary one the session's Git reads, and must not copy the file the
// link names there.
test("a worktree index that is a link is not copied into the temporary index the session's Git reads", async () => {
  const root = await createRepository();
  const other = await createRepository();
  try {
    await writeFile(path.join(other, "SECRET-other-project.txt"), "other\n");
    await git(other, ["add", "SECRET-other-project.txt"]);
    await git(other, ["commit", "-m", "other"]);
    await rm(path.join(root, ".git", "index"));
    await symlink(path.join(other, ".git", "index"), path.join(root, ".git", "index"));
    const seeded = [];
    const tree = await writeGitWorktreeTree({
      worktreePath: root,
      runCommand: async (request) => {
        if (request.args.includes("read-tree") && request.env?.GIT_INDEX_FILE) {
          seeded.push(await readFile(request.env.GIT_INDEX_FILE, "latin1").catch(() => ""));
        }
        return runVibe64Command(request);
      }
    });
    assert.doesNotMatch(seeded.join("\n"), /SECRET-other-project/u);
    assert.equal(tree, await emptyIndexTree(root), "the tree is the one an empty index gives");
  } finally {
    await rm(root, { force: true, recursive: true });
    await rm(other, { force: true, recursive: true });
  }
});

test("a worktree tree records files Git's index is told to skip, and is written during an unresolved merge", async () => {
  const root = await createRepository();
  try {
    await writeFile(path.join(root, "assumed.txt"), "assumed\n");
    await writeFile(path.join(root, "skipped.txt"), "skipped\n");
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-m", "flag fixtures"]);
    await git(root, ["update-index", "--assume-unchanged", "assumed.txt"]);
    await git(root, ["update-index", "--skip-worktree", "skipped.txt"]);
    await writeFile(path.join(root, "assumed.txt"), "assumed changed\n");
    await writeFile(path.join(root, "skipped.txt"), "skipped changed\n");
    const flagged = await writeGitWorktreeTree({ runCommand: runVibe64Command, worktreePath: root });
    assert.equal(await git(root, ["show", `${flagged}:assumed.txt`]), "assumed changed");
    assert.equal(await git(root, ["show", `${flagged}:skipped.txt`]), "skipped changed");
    assert.equal(flagged, await emptyIndexTree(root));

    await git(root, ["update-index", "--no-assume-unchanged", "assumed.txt"]);
    await git(root, ["update-index", "--no-skip-worktree", "skipped.txt"]);
    await git(root, ["checkout", "--", "."]);
    await git(root, ["checkout", "-b", "side"]);
    await writeFile(path.join(root, "tracked.txt"), "side\n");
    await git(root, ["commit", "-am", "side"]);
    await git(root, ["checkout", "main"]);
    await writeFile(path.join(root, "tracked.txt"), "main\n");
    await git(root, ["commit", "-am", "main"]);
    await assert.rejects(git(root, ["merge", "side"]));
    const conflicted = await writeGitWorktreeTree({ runCommand: runVibe64Command, worktreePath: root });
    assert.match(await git(root, ["show", `${conflicted}:tracked.txt`]), /^<<<<<<< HEAD\nmain\n[^]*\nside\n>>>>>>> side$/u);
    assert.equal(conflicted, await emptyIndexTree(root));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("turn checkpoint refs use safe digests and invalid identities fail closed", async () => {
  const refs = checkpointRefs({
    outerTurnId: "message/with spaces",
    sessionId: "session:with:punctuation"
  });
  assert.match(refs.turnRef, /^refs\/vibe64\/checkpoints\/[a-f0-9]{32}\/[a-f0-9]{32}$/u);
  await assert.rejects(createGitTurnCheckpoint({
    outerTurnId: "bad\nturn",
    outcome: "completed",
    sessionId: "session-1",
    timestamp: "2026-08-18T09:00:00.000Z",
    worktreePath: "/tmp"
  }), { code: "vibe64_checkpoint_outerturnid_invalid" });
});

test("whole-worktree checkpoint staging is serialized per worktree", async () => {
  const root = await createRepository();
  let activeAdds = 0;
  let maximumConcurrentAdds = 0;
  // Each staging runs its git commands through its own runner, so the test sees how far each has got.
  const commandsRun = [0, 0];
  const atAdd = [Promise.withResolvers(), Promise.withResolvers()];
  const runCommandFor = (staging) => async (request) => {
    commandsRun[staging] += 1;
    if (request.args?.[0] === "add") {
      activeAdds += 1;
      maximumConcurrentAdds = Math.max(maximumConcurrentAdds, activeAdds);
      atAdd[staging].resolve();
      // An add holds until the other staging is at its own add too, so unserialized adds always overlap; a staging
      // that has run no git command yet waits behind this one, as its first command comes before any wait of its own.
      if (commandsRun[1 - staging] > 0) await atAdd[1 - staging].promise;
      try {
        return await runVibe64Command(request);
      } finally {
        activeAdds -= 1;
      }
    }
    return runVibe64Command(request);
  };
  try {
    await writeFile(path.join(root, "tracked.txt"), "serialized\n", "utf8");

    const trees = await Promise.all([
      writeGitWorktreeTree({ runCommand: runCommandFor(0), worktreePath: root }),
      writeGitWorktreeTree({ runCommand: runCommandFor(1), worktreePath: root })
    ]);

    assert.equal(maximumConcurrentAdds, 1);
    assert.equal(trees[0], trees[1]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("checkpoint disk budget ignores ignored files and names oversized unignored candidates", async () => {
  const root = await createRepository();
  try {
    await writeFile(path.join(root, ".gitignore"), "/ignored.bin\n", "utf8");
    await writeFile(path.join(root, "ignored.bin"), "i".repeat(1024), "utf8");
    await writeGitWorktreeTree({
      runCommand: runVibe64Command,
      temporaryDiskBudgetBytes: 128,
      temporaryDiskReserveBytes: 0,
      worktreePath: root
    });

    await writeFile(path.join(root, "unignored.bin"), "u".repeat(1024), "utf8");
    await assert.rejects(writeGitWorktreeTree({
      runCommand: runVibe64Command,
      temporaryDiskBudgetBytes: 128,
      temporaryDiskReserveBytes: 0,
      worktreePath: root
    }), (error) => {
      assert.equal(error.code, "vibe64_checkpoint_disk_budget_exceeded");
      assert.match(error.message, /unignored\.bin/u);
      assert.doesNotMatch(error.message, /(?:^|[ ,])ignored\.bin \(/u);
      assert.match(error.message, /\.gitignore/u);
      return true;
    });
    const checkpointEntries = await readdir(path.join(root, ".git", "vibe64-checkpoints"));
    assert.equal(checkpointEntries.some((name) => name.startsWith(".tree-")), false);
    assert.equal(await readFile(path.join(root, "unignored.bin"), "utf8"), "u".repeat(1024));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a one-job checkpoint commits under the identity the daemon resolved for that job", async () => {
  const root = await createRepository();
  try {
    const result = await checkpointAsOneJob({
      outerTurnId: "identity-turn",
      project: { gitIdentity: { email: "bot@example.test", name: "Project Bot" } },
      sessionId: "session-1",
      timestamp: "2026-08-18T09:00:00.000Z",
      worktreePath: root
    });
    // Seconds since the epoch: Git versions spell UTC as "+00:00" or "Z".
    assert.equal(await git(root, ["show", "-s", "--format=%an <%ae>|%cn <%ce>|%at", result.commit]),
      `Project Bot <bot@example.test>|Project Bot <bot@example.test>|${Date.parse("2026-08-18T09:00:00.000Z") / 1000}`);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a one-job checkpoint keeps the disk budget refusal and leaves no temporary index", async () => {
  const root = await createRepository();
  try {
    await writeFile(path.join(root, "unignored.bin"), "u".repeat(1024), "utf8");
    await assert.rejects(checkpointAsOneJob({
      outerTurnId: "too-big",
      sessionId: "session-1",
      temporaryDiskBudgetBytes: 128,
      temporaryDiskReserveBytes: 0,
      timestamp: "2026-08-18T09:00:00.000Z",
      worktreePath: root
    }), (error) => {
      assert.equal(error.code, "vibe64_checkpoint_disk_budget_exceeded");
      assert.match(error.message, /unignored\.bin \(1 KiB\)/u);
      assert.match(error.message, /about 2 KiB of temporary space; the safe budget is 128 bytes\./u);
      assert.doesNotMatch(error.message, /1024 bytes|2048/u);
      return true;
    });
    assert.deepEqual((await readdir(path.join(root, ".git", "vibe64-checkpoints"))).filter((name) => name.startsWith(".tree-")), []);
    assert.equal(await git(root, ["for-each-ref", "--format=%(refname)", "refs/vibe64/checkpoints"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a job the host refused, killed or could not drain fails the checkpoint with the host's own words", async () => {
  const input = { outerTurnId: "turn-1", sessionId: "session-1", timestamp: "2026-08-18T09:00:00.000Z", worktreePath: "/tmp" };
  const finished = JSON.stringify({ ok: true, value: { ok: true, commit: "a".repeat(40) } });
  const hostFailures = [
    { code: "vibe64_capacity_rejected", error: "Vibe64 is too busy to start this work now." },
    { code: "vibe64_execution_oom_killed", stderr: "An out-of-memory kill stopped the managed command.", stdout: finished },
    { code: "vibe64_execution_cleanup_required", stderr: "The execution failed and its resource scope could not be proven empty." },
    { code: "vibe64_execution_drain_failed", error: "The managed execution could not be stopped and drained.", stdout: finished }
  ];
  for (const failure of hostFailures) {
    await assert.rejects(createGitTurnCheckpointAsOneJob({ ...input, runCommand: async () => ({ ok: false, ...failure }) }), {
      code: failure.code,
      message: failure.stderr || failure.error
    });
  }
});

// 23 Dec 2026 review: a checkpoint's job or Git stopped by its time limit was reported with only what it had printed by
// then, which read as Git's own reason. A timed-out capture is what runVibe64Command returns (engines/capture.js): the
// host's code and `timedOut` together, and the checkpoint keeps that code.
test("a checkpoint job or Git stopped by its time limit or a signal says so before what it printed", async () => {
  const input = { outerTurnId: "turn-1", sessionId: "session-1", timestamp: "2026-08-18T09:00:00.000Z", worktreePath: "/tmp" };
  const timedOut = { ok: false, code: "vibe64_command_capture_timed_out", exitCode: 1, signal: "SIGTERM", timedOut: true,
    stdout: "", stderr: "warning: slow disk\n", error: "Command timed out after 120000 milliseconds: node gitTurnCheckpointCommand.js" };
  const timedOutFailure = { code: "vibe64_command_capture_timed_out", message: "Git checkpoint command failed (timed out): warning: slow disk" };
  await assert.rejects(createGitTurnCheckpointAsOneJob({ ...input, runCommand: async () => timedOut }), timedOutFailure);
  await assert.rejects(createGitTurnCheckpointAsOneJob({ ...input, runCommand: async () => ({ ok: false, exitCode: 1, signal: "SIGKILL", stderr: "" }) }),
    { message: "Git checkpoint command failed (ended by SIGKILL)." });

  const root = await createRepository();
  try {
    await assert.rejects(createGitTurnCheckpoint({ ...input, worktreePath: root, runCommand: async (request) => (
      request.args[0] === "update-ref" ? timedOut : runVibe64Command(request)
    ) }), timedOutFailure);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a checkpoint job killed mid-run leaves no temporary index after the next checkpoint", async (t) => {
  const root = await createRepository();
  const bin = await mkdtemp(path.join(os.tmpdir(), "vibe64-checkpoint-git-"));
  t.after(() => Promise.all([root, bin].map((directory) => rm(directory, { force: true, recursive: true }))));
  const staging = path.join(bin, "staging");
  // A git that holds `add` until the test kills it, recording its pid first.
  await writeFile(path.join(bin, "git"), [
    "#!/bin/sh",
    `if [ "$1" = add ] && [ ! -e '${staging}' ]; then echo $$ > '${staging}'; exec sleep 60; fi`,
    `exec '${(await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim()}' "$@"`,
    ""
  ].join("\n"), { mode: 0o755 });
  const input = { outerTurnId: "killed-turn", sessionId: "session-1", timestamp: "2026-08-18T09:00:00.000Z", worktreePath: root };
  await writeFile(path.join(root, "tracked.txt"), "work in progress\n", "utf8");
  // Run the job's command as the gateway would, then SIGKILL it once it stages.
  await assert.rejects(createGitTurnCheckpointAsOneJob({ ...input, runCommand: (request) => new Promise((resolve) => {
    const child = spawn(process.execPath, request.args, {
      cwd: request.cwd,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ["pipe", "pipe", "ignore"]
    });
    endChildInput(child, request.input);
    const poll = setInterval(async () => {
      const pid = Number((await readFile(staging, "utf8").catch(() => "")).trim());
      if (!pid) return;
      clearInterval(poll);
      child.kill("SIGKILL");
      process.kill(pid, "SIGKILL");
    }, 20);
    child.once("close", () => {
      clearInterval(poll);
      resolve({ code: "vibe64_command_capture_failed", error: "Command was killed with SIGKILL", ok: false });
    });
  }) }), { code: "vibe64_command_capture_failed" });
  const checkpointRoot = path.join(root, ".git", "vibe64-checkpoints");
  const leftovers = (await readdir(checkpointRoot)).filter((name) => name.startsWith(".tree-"));
  assert.equal(leftovers.length, 1, "the killed run kept its temporary index");

  // Some time later the next checkpoint runs; a tree write in progress elsewhere is kept.
  const killedAt = new Date(Date.now() - 16 * 60_000);
  await utimes(path.join(checkpointRoot, leftovers[0]), killedAt, killedAt);
  await mkdir(path.join(checkpointRoot, ".tree-live"));
  const next = await checkpointAsOneJob(input);
  assert.equal(next.created, true);
  assert.equal(await git(root, ["show", `${next.commit}:tracked.txt`]), "work in progress");
  assert.deepEqual((await readdir(checkpointRoot)).filter((name) => name.startsWith(".tree-")), [".tree-live"]);
});

test("the checkpoint job's command ships in the release runtime", () => {
  assert.ok(RUNTIME_ENTRIES.includes("node_modules/@local/vibe64-execution/src/server/gitTurnCheckpointCommand.js"));
});

// Every turn end and Stop waits for this child, so it loads only the capture
// engine and the git sequence: no package and not the daemon's command runner.
test("the checkpoint job's command checkpoints without loading a package or the daemon's command runner", async (t) => {
  const root = await createRepository();
  const probe = await mkdtemp(path.join(os.tmpdir(), "vibe64-checkpoint-modules-"));
  t.after(() => Promise.all([root, probe].map((directory) => rm(directory, { force: true, recursive: true }))));
  const loadedLog = path.join(probe, "loaded.txt");
  const hooks = path.join(probe, "hooks.mjs");
  await writeFile(hooks, [
    "import { appendFileSync } from \"node:fs\";",
    "import { registerHooks } from \"node:module\";",
    "registerHooks({ resolve(specifier, context, nextResolve) {",
    "  const result = nextResolve(specifier, context);",
    `  if (result.url.startsWith("file:")) appendFileSync(${JSON.stringify(loadedLog)}, result.url + "\\n");`,
    "  return result;",
    "} });",
    ""
  ].join("\n"));
  await writeFile(path.join(root, "tracked.txt"), "work in progress\n", "utf8");
  const payload = { hostProfile: null, input: { outerTurnId: "module-turn", outcome: "completed", sessionId: "session-1",
    temporaryDiskBudgetBytes: 512 * 1024 * 1024, temporaryDiskReserveBytes: 0, timestamp: "2026-08-18T09:00:00.000Z", worktreePath: root } };
  const response = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(hooks).href, path.join(CHECKPOINT_SERVER_ROOT, "gitTurnCheckpointCommand.js")], {
      cwd: root,
      stdio: ["pipe", "pipe", "inherit"]
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout }));
    endChildInput(child, JSON.stringify(payload));
  });
  assert.equal(response.status, 0, response.stdout);
  const { value } = JSON.parse(response.stdout);
  assert.equal(await git(root, ["show", `${value.commit}:tracked.txt`]), "work in progress");
  const loaded = (await readFile(loadedLog, "utf8")).split("\n").filter(Boolean).map((url) => fileURLToPath(url))
    .filter((file) => file !== hooks && !file.includes(`${path.sep}tooling${path.sep}`));
  const outside = loaded.filter((file) => !file.startsWith(CHECKPOINT_SERVER_ROOT) || file.includes(`${path.sep}node_modules${path.sep}`));
  assert.deepEqual(outside, [], `the checkpoint child loaded ${outside.join(", ")}`);
  const relative = loaded.map((file) => path.relative(CHECKPOINT_SERVER_ROOT, file));
  for (const runnerModule of ["runVibe64Command.js", "request.js"]) {
    assert.ok(!relative.includes(runnerModule), `the checkpoint child loaded ${runnerModule}: ${relative.join(", ")}`);
  }
});

async function createRepository() {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-turn-checkpoint-"));
  await git(root, ["init", "--initial-branch=main"]);
  await withoutGitMaintenance(root);
  await git(root, ["config", "user.name", "Vibe64 Test"]);
  await git(root, ["config", "user.email", "vibe64@example.test"]);
  await writeFile(path.join(root, "tracked.txt"), "base\n", "utf8");
  await git(root, ["add", "tracked.txt"]);
  await git(root, ["commit", "-m", "base"]);
  return root;
}

// The worktree's tree as an empty index gives it: the tree read in, then every file added.
async function emptyIndexTree(root) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "empty-index-tree") };
  try {
    for (const args of [["read-tree", "HEAD"], ["add", "-A", "--", "."]]) {
      await execFileAsync("git", args, { cwd: root, encoding: "utf8", env });
    }
    return String((await execFileAsync("git", ["write-tree"], { cwd: root, encoding: "utf8", env })).stdout).trim();
  } finally {
    await rm(env.GIT_INDEX_FILE, { force: true });
  }
}

async function looseObjects(root) {
  const objects = path.join(root, ".git", "objects");
  const folders = (await readdir(objects)).filter((name) => /^[0-9a-f]{2}$/u.test(name));
  const files = await Promise.all(folders.map(async (folder) => (await readdir(path.join(objects, folder)))
    .map((name) => path.join(objects, folder, name))));
  return files.flat();
}

async function git(cwd, args) {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8"
  });
  return String(result.stdout || "").trim();
}
