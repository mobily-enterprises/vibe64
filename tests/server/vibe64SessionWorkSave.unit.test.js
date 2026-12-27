import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import {
  inspectSessionChangeDiff,
  inspectSessionChanges,
  inspectSessionWork,
  prepareSessionWorkSaveMessage,
  prepareSessionPullRequestBranch,
  recoverSessionWorkSave,
  retireSessionWorkSave,
  saveSessionWork as saveManagedSessionWorkImplementation,
  saveSessionWorkDirect as saveSessionWorkImplementation,
  sessionOwnMessages
} from "../../packages/vibe64-terminals/src/server/sessionWorkSave.js";
import {
  checkSessionUpdates,
  checkSessionUpdatesDirect,
  updateSessionWork
} from "../../packages/vibe64-terminals/src/server/sessionWorkUpdate.js";
import { inspectSessionWorkDirect } from "../../packages/vibe64-terminals/src/server/sessionWorkInspection.js";
import { updateSessionWorkInProcess } from "./sessionWorkUpdateTestHelpers.js";
import { updateWorktreeChangedError } from "../../packages/vibe64-terminals/src/server/sessionWorktreeSwitch.js";
import {
  inspectSessionUpdateFailure,
  recoverSessionWorkUpdate
} from "../../packages/vibe64-terminals/src/server/sessionWorkUpdateRecovery.js";
import { safeChangePath } from "../../packages/vibe64-terminals/src/server/gitRecords.js";
import {
  __testables as repositoryStorageTestables,
  canonicalRepositoryInitializeScript,
  canonicalRepositoryInstallRefScript
} from "../../packages/vibe64-execution/src/server/repositoryStorage.js";
import { vibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { createSessionSource } from "../../packages/vibe64-terminals/src/server/sessionSource.js";
import { endChildInput } from "./childInputTestHelpers.js";
import { withSessionWorkOperationsInProcess } from "./sessionWorkOperationsInProcess.js";
import { withSystemGitConfigWithoutHooks } from "./vibe64TestHelpers.js";

const { canonicalRepositoryBackupPath } = repositoryStorageTestables;

const execFileAsync = promisify(execFile);

async function git(cwd, args, input = undefined) {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "vibe64@example.test",
      GIT_AUTHOR_NAME: "Vibe64 Test",
      GIT_COMMITTER_EMAIL: "vibe64@example.test",
      GIT_COMMITTER_NAME: "Vibe64 Test"
    },
    input
  });
  return String(result.stdout || "").trim();
}

// Git with the token reaches GitHub over HTTPS only (githubTokenGit.js); these
// tests' GitHub is a repository on this computer.
function localGithub(request = {}) {
  return { ...request, env: { ...(request.env || {}), GIT_ALLOW_PROTOCOL: "https:file" } };
}

const TEST_GIT_IDENTITY = {
  GIT_AUTHOR_EMAIL: "vibe64@example.test",
  GIT_AUTHOR_NAME: "Vibe64 Test",
  GIT_COMMITTER_EMAIL: "vibe64@example.test",
  GIT_COMMITTER_NAME: "Vibe64 Test"
};

// Starts every command as a process, the session work child included: the managed Save and Update tests use it.
async function childCommandRunner(request = {}) {
  return new Promise((resolve) => {
    const child = spawn(request.command, request.args || [], {
      cwd: request.cwd,
      env: {
        ...process.env,
        ...TEST_GIT_IDENTITY,
        ...(request.env || {})
      }
    });
    let stderr = "";
    let stdout = "";
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", (error) => resolve({
      code: "git_failed",
      error: error.message,
      ok: false,
      output: `${stdout}${stderr}`,
      stderr,
      stdout
    }));
    child.once("close", (code) => resolve({
      ...(code === 0 ? {} : { code: "git_failed" }),
      ok: code === 0,
      output: stdout,
      stderr,
      stdout
    }));
    endChildInput(child, request.input ?? undefined);
  });
}

// The other tests run the session work child's operations in this process (sessionWorkOperationsInProcess.js).
const commandRunner = withSessionWorkOperationsInProcess(childCommandRunner, TEST_GIT_IDENTITY);

function saveSessionWork(input = {}) {
  return saveSessionWorkImplementation({
    message: "Improve tested project behavior",
    ...input
  });
}

async function createRemoteFixture(root) {
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, seed]);
  await writeFile(path.join(seed, "shared.txt"), "initial\n", "utf8");
  await git(seed, ["add", "shared.txt"]);
  await git(seed, ["commit", "-m", "initial"]);
  await git(seed, ["push", "origin", "main"]);
  return {
    baseCommit: await git(seed, ["rev-parse", "HEAD"]),
    remote,
    seed
  };
}

async function sessionForRemote(root, fixture, id = "session-1") {
  const source = path.join(root, id);
  await git(root, ["clone", "--branch", "main", fixture.remote, source]);
  await git(source, ["checkout", "-b", `vibe64/${id}`]);
  // Like a created session source, it keeps no local copy of the cloned branch.
  await git(source, ["branch", "-D", "main"]);
  return {
    metadata: {
      base_branch: "main",
      base_commit: fixture.baseCommit,
      branch: `vibe64/${id}`,
      source_path: source,
      source_remote_url: fixture.remote
    },
    sessionId: id,
    sourcePath: source
  };
}

function githubProject(root, remote) {
  const projectRuntimeRoot = path.join(root, "project-runtime");
  return {
    githubMirrorPath: path.join(projectRuntimeRoot, "github-mirror", "repository.git"),
    githubRepository: {
      fullName: "example/project",
      cloneUrl: remote
    },
    path: path.join(root, "project-cache"),
    projectRuntimeRoot,
    repository: {
      defaultBranch: "main",
      mode: "github"
    },
    repositoryMode: "github",
    slug: "test-project"
  };
}

function runScript(script = "", cwd = "") {
  return execFileAsync("bash", ["-lc", script], {
    cwd,
    encoding: "utf8"
  });
}

function managedGitProject(root, canonicalRepositoryPath) {
  return {
    canonicalRepositoryPath,
    path: path.join(root, "project-cache"),
    repository: {
      defaultBranch: "main",
      mode: "managed_git"
    },
    repositoryMode: "managed_git"
  };
}

// Save's request to its child process, which carries its message, is held to 1 MiB: past about 1,500 commits of a few
// hundred bytes since the saved version, the session's own messages whole no longer fit, and Save failed.
test("Save keeps the session's own commit messages whole up to 256 KB, then each one's subject, then how many more", () => {
  const commits = (count) => Array.from({ length: count }, (_value, index) =>
    `Change ${index} of the shop\n\n${`Why change ${index} was made. `.repeat(20)}`);
  const few = commits(5);
  assert.equal(sessionOwnMessages(few), few.join("\n\n"));
  const sizes = [600, 1600, 20000].map((count) => {
    const message = sessionOwnMessages(commits(count));
    assert.ok(Buffer.byteLength(message) <= 256 * 1024, `${count} commits: ${Buffer.byteLength(message)} bytes`);
    return message;
  });
  // 600 long messages are about 300 KB: each keeps its subject, oldest first.
  assert.deepEqual(sizes[0].split("\n").slice(0, 2), ["Change 0 of the shop", "Change 1 of the shop"]);
  assert.equal(sizes[0].split("\n").length, 600);
  assert.match(sizes[2], /\n\.\.\.and \d+ more commits$/u);
  const kept = sizes[2].split("\n").length - 1;
  assert.equal(sizes[2].split("\n").at(-1), `...and ${20000 - kept} more commits`);
});

test("Save uses two foreground managed jobs and defers disposable cache maintenance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-stages-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    const requests = [];
    const progressStages = [];
    await writeFile(path.join(session.sourcePath, "saved.txt"), "saved\n", "utf8");

    const saveMessageInput = await prepareSessionWorkSaveMessage({
      derivedArtifactPaths: [],
      limit: 40,
      operationId: "save-managed-stages",
      project,
      runCommand: async (request) => {
        requests.push(request);
        return childCommandRunner(request);
      },
      session
    });
    let finishMaintenance;
    const maintenanceFinished = new Promise((resolve) => {
      finishMaintenance = resolve;
    });

    const result = await saveManagedSessionWorkImplementation({
      checkpoint: saveMessageInput.checkpoint,
      derivedArtifactPaths: [],
      message: "Save through bounded managed stages",
      onCacheMaintenance: finishMaintenance,
      onProgress: async ({ stage }) => {
        progressStages.push(stage);
      },
      operationId: "save-managed-stages",
      project,
      runCommand: async (request) => {
        requests.push(request);
        return childCommandRunner(request);
      },
      session
    });
    const cacheMaintenance = await maintenanceFinished;

    const payloads = requests.map((request) => JSON.parse(String(request.input || "{}")));
    assert.equal(result.status, "saved");
    assert.equal(result.cacheMaintenance.status, "deferred");
    assert.equal(cacheMaintenance.status, "current", JSON.stringify(cacheMaintenance));
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    assert.equal(requests.length, 3);
    assert.ok(requests.every((request) => request.command === "node"));
    assert.deepEqual(payloads.map((payload) => payload.operation), [
      "save-message",
      "save",
      "save-maintenance"
    ]);
    // Each child process receives this process's host profile.
    assert.ok(payloads.every((payload) => JSON.stringify(payload.hostProfile) === JSON.stringify(vibe64Host())));
    assert.deepEqual(progressStages, ["publishing"]);
    assert.deepEqual(saveMessageInput.changes.files.map((file) => file.path), ["saved.txt"]);
    const saveRefs = () => git(session.sourcePath, ["for-each-ref", "--format=%(refname)", "refs/vibe64/save"]);
    // The prepared ref is recovery evidence until the caller records the result.
    assert.match(await saveRefs(), /\/prepared$/u);
    await retireSessionWorkSave({ operationId: "save-managed-stages", project, runCommand: childCommandRunner, session });
    assert.equal(await saveRefs(), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed Save keeps a Stack whose newer section proposal is pending", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-stack-contract-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    const { initializeGenesisProject, addGenesisStack } = await import("@local/vibe64-genesis/server");
    await initializeGenesisProject({ projectRoot: session.sourcePath });
    await addGenesisStack({ projectRoot: session.sourcePath, pieces: ["nodejs"] });
    const stackPath = path.join(session.sourcePath, "genesis/stack.md");
    const complete = await readFile(stackPath, "utf8");
    const incomplete = complete.replace(/\n## Connected development\n[\s\S]*?(?=\n## |$)/u, "");
    assert.notEqual(incomplete, complete);
    await writeFile(stackPath, incomplete);
    const input = { operationId: "pending-stack-proposal", project, session, runCommand: childCommandRunner,
      derivedArtifactPaths: [".genesis/machine-city.json", ".genesis/program-city.json"] };
    // Genesis reports an unadopted component section as a pending proposal, not
    // an incomplete Stack, so Save neither blocks nor adopts it.
    const prepared = await prepareSessionWorkSaveMessage(input);
    assert.ok(prepared.checkpoint.checkpointCommit);
    assert.equal(await readFile(stackPath, "utf8"), incomplete, "Save cannot rewrite authored source");
    let finishMaintenance;
    const maintenance = new Promise(resolve => { finishMaintenance = resolve; });
    const saved = await saveManagedSessionWorkImplementation({ ...input,
      checkpoint: prepared.checkpoint, message: "Save pending Stack", onCacheMaintenance: finishMaintenance });
    await maintenance;
    assert.equal(saved.status, "saved");
    assert.equal(await git(fixture.remote, ["rev-parse", "main"]), saved.saveCommit);
    assert.equal(await git(fixture.remote, ["show", "main:genesis/stack.md"]), incomplete.trim());
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed Save publishes its named checkpoint and preserves work added during naming", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-naming-race-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "shared.txt"), "named checkpoint\n", "utf8");
    const saveMessageInput = await prepareSessionWorkSaveMessage({
      operationId: "save-naming-race",
      project,
      runCommand: childCommandRunner,
      session
    });
    await writeFile(path.join(session.sourcePath, "shared.txt"), "later work\n", "utf8");
    let maintained = false;
    let finishMaintenance;
    const maintenance = new Promise(resolve => { finishMaintenance = resolve; });

    const result = await saveManagedSessionWorkImplementation({
      checkpoint: saveMessageInput.checkpoint,
      message: "Save the named work",
      onCacheMaintenance: (outcome) => {
        maintained = true;
        finishMaintenance(outcome);
      },
      operationId: "save-naming-race",
      project,
      runCommand: childCommandRunner,
      session
    });
    // Save refreshes the GitHub mirror's cache after it answers, writing below this test's folder: the folder is
    // removed only once that has ended, or the removal races its write (ENOTEMPTY).
    await maintenance;
    assert.equal(maintained, true, "Save's cache maintenance ended before the test removes its folder");
    assert.equal(result.status, "saved");
    assert.equal(result.reconciled, true);
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    assert.equal(await git(fixture.remote, ["show", "main:shared.txt"]), "named checkpoint");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.saveCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "later work\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /shared\.txt/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("work inspection compares the complete session tree with its verified canonical base", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    const hostileMarker = path.join(project.path, ".git", "HOSTILE");
    const requests = [];
    let activeCommands = 0;
    let peakActiveCommands = 0;
    await mkdir(path.dirname(hostileMarker), { recursive: true });
    await writeFile(hostileMarker, "must remain untouched\n", "utf8");
    await writeFile(path.join(session.sourcePath, "committed-locally.txt"), "session work\n", "utf8");
    await git(session.sourcePath, ["add", "committed-locally.txt"]);
    await git(session.sourcePath, ["commit", "-m", "local session commit"]);

    const result = await inspectSessionWork({
      project,
      runCommand: async (request) => {
        requests.push(request);
        activeCommands += 1;
        peakActiveCommands = Math.max(peakActiveCommands, activeCommands);
        try {
          return await commandRunner(request);
        } finally {
          activeCommands -= 1;
        }
      },
      session
    });

    assert.equal(result.ok, true);
    assert.equal(result.repositoryMode, "github");
    assert.deepEqual(result.destination, { sessionId: session.sessionId, mode: "github", repository: "example/project", branch: "main" });
    assert.equal(result.canonicalCommit, fixture.baseCommit);
    assert.equal(result.sessionHead, await git(session.sourcePath, ["rev-parse", "HEAD"]));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].command, "node");
    assert.deepEqual(requests[0].runtimes, ["node26", "git"]);
    assert.ok(requests.every((request) => path.resolve(request.cwd) !== path.resolve(project.path)));
    assert.ok(requests.every((request) => !(request.allowedRoots || [])
      .some((rootPath) => path.resolve(rootPath) === path.resolve(project.path))));
    assert.ok(requests.every((request) => request.execution?.label === "Inspecting session work"));
    assert.ok(requests.every((request) => request.execution?.projectSlug === "test-project"));
    assert.ok(requests.every((request) => request.execution?.sessionId === session.sessionId));
    assert.equal(new Set(requests.map((request) => request.execution?.operationId)).size, 1);
    assert.equal(peakActiveCommands, 1);
    assert.equal(await readFile(hostileMarker, "utf8"), "must remain untouched\n");
    assert.equal(result.dirty, false, "the working tree itself is clean");
    assert.equal(result.unsaved, true, "the complete session tree still differs from canonical");
    assert.equal(result.ahead, 1);
    assert.equal(result.behind, 0);
    assert.equal(result.updateAvailable, false);
    assert.equal(result.worktreeClean, true);
    assert.equal(path.resolve(result.worktreeTopLevel), path.resolve(session.sourcePath));
    assert.deepEqual(result.changedPaths, ["committed-locally.txt"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("current changes returns a bounded canonical file list and one selected-file diff", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "shared.txt"), "changed\n", "utf8");
    await writeFile(path.join(session.sourcePath, "new file.txt"), "new\n", "utf8");

    const requests = [];
    const changes = await inspectSessionChanges({
      limit: 1,
      project: githubProject(root, fixture.remote),
      runCommand: async (request) => {
        requests.push(request);
        return commandRunner(request);
      },
      session
    });

    assert.equal(changes.unsaved, true);
    assert.deepEqual(changes.destination, { sessionId: session.sessionId, mode: "github", repository: "example/project", branch: "main" });
    assert.equal(changes.totalCount, 2);
    assert.equal(changes.files.length, 1);
    assert.equal(changes.truncated, true);
    assert.deepEqual(changes.files[0], {
      added: 1,
      deleted: 0,
      path: "new file.txt",
      status: "A"
    });
    assert.equal(changes.initialDiff.path, "new file.txt");
    assert.match(changes.initialDiff.diff, /\+new/u);
    assert.equal(changes.initialDiff.worktreeTree, changes.worktreeTree);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].command, "node");

    const fileDiff = await inspectSessionChangeDiff({
      path: "shared.txt",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(fileDiff.path, "shared.txt");
    assert.match(fileDiff.diff, /-initial/u);
    assert.match(fileDiff.diff, /\+changed/u);
    assert.equal(fileDiff.truncated, false);

    await assert.rejects(inspectSessionChangeDiff({
      path: "../outside.txt",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), (error) => error.code === "vibe64_session_change_path_invalid");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("current changes isolates a deleted file from its replacement directory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-change-file-directory-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await git(session.sourcePath, ["rm", "shared.txt"]);
    await mkdir(path.join(session.sourcePath, "shared.txt"));
    await writeFile(path.join(session.sourcePath, "shared.txt", "child.txt"), "replacement child\n", "utf8");
    const requests = [];
    const changes = await inspectSessionChanges({
      project,
      runCommand: async (request) => {
        requests.push(request);
        return commandRunner(request);
      },
      session
    });
    assert.deepEqual(changes.files, [
      { added: 0, deleted: 1, path: "shared.txt", status: "D" },
      { added: 1, deleted: 0, path: "shared.txt/child.txt", status: "A" }
    ]);
    assert.equal(changes.totalCount, 2);
    assert.deepEqual(new Set(changes.changedPaths), new Set(["shared.txt", "shared.txt/child.txt"]));

    await t.test("initialDiff contains only the selected deleted file from the same snapshot", () => {
      assert.equal(requests.length, 1);
      assert.equal(requests[0].command, "node");
      assert.equal(changes.initialDiff.path, changes.files[0].path);
      assert.equal(changes.initialDiff.worktreeTree, changes.worktreeTree);
      assert.ok(changes.initialDiff.diff.split("\n").includes("-initial"));
      assert.equal(changes.initialDiff.diff.includes("replacement child"), false, changes.initialDiff.diff);
      assert.equal(changes.initialDiff.diff.split("\n").filter((line) => line.startsWith("diff --git ")).length, 1);
    });

    for (const [filePath, expectedLine, excludedLine] of [
      ["shared.txt", "-initial", "+replacement child"],
      ["shared.txt/child.txt", "+replacement child", "-initial"]
    ]) {
      await t.test(`explicit diff for ${filePath} stays within that exact entry in one job`, async () => {
        const selectedRequests = [];
        const diff = await inspectSessionChangeDiff({
          path: filePath,
          project,
          runCommand: async (request) => {
            selectedRequests.push(request);
            return commandRunner(request);
          },
          session
        });
        assert.equal(selectedRequests.length, 1);
        assert.equal(selectedRequests[0].command, "node");
        assert.equal(diff.path, filePath);
        assert.equal(diff.canonicalCommit, fixture.baseCommit);
        assert.equal(diff.worktreeTree, changes.worktreeTree);
        const lines = diff.diff.split("\n");
        assert.ok(lines.includes(expectedLine), diff.diff);
        assert.equal(lines.includes(excludedLine), false, diff.diff);
        assert.equal(lines.filter((line) => line.startsWith("diff --git ")).length, 1);
      });
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

for (const entry of [
  { label: "wildcard", path: "[ab].txt", otherPath: "a.txt" },
  { label: "leading-colon", path: ":literal.txt", otherPath: "literal.txt" },
  { label: "whitespace", path: " report.txt ", otherPath: "report.txt" },
  { label: "tab-bearing", path: "tab\tname.txt", otherPath: "tab-name.txt" },
  { label: "backslash", path: "nested\\file.txt", otherPath: "nested/file.txt" }
]) {
  test(`current changes treats a ${entry.label} filename literally`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-change-literal-path-"));
    try {
      const fixture = await createRemoteFixture(root);
      const session = await sessionForRemote(root, fixture);
      const project = githubProject(root, fixture.remote);
      await mkdir(path.dirname(path.join(session.sourcePath, entry.path)), { recursive: true });
      await mkdir(path.dirname(path.join(session.sourcePath, entry.otherPath)), { recursive: true });
      await writeFile(path.join(session.sourcePath, entry.path), "selected literal filename\n", "utf8");
      await writeFile(path.join(session.sourcePath, entry.otherPath), "unrelated matching filename\n", "utf8");

      const initialRequests = [];
      const changes = await inspectSessionChanges({
        project,
        runCommand: async (request) => {
          initialRequests.push(request);
          return commandRunner(request);
        },
        session
      });
      assert.equal(changes.canonicalCommit, fixture.baseCommit);
      assert.equal(initialRequests.length, 1);
      assert.equal(initialRequests[0].command, "node");
      assert.equal(initialRequests[0].execution.sessionId, session.sessionId);

      await t.test("retains both exact file identities and their nonzero counts", () => {
        assert.equal(changes.totalCount, 2);
        assert.equal(changes.files.length, 2);
        assert.equal(changes.truncated, false);
        assert.deepEqual(new Set(changes.changedPaths), new Set([entry.path, entry.otherPath]));
        assert.deepEqual(new Set(changes.files.map((file) => file.path)), new Set([entry.path, entry.otherPath]));
        for (const filePath of [entry.path, entry.otherPath]) {
          assert.deepEqual(
            changes.files.find((file) => file.path === filePath),
            { added: 1, deleted: 0, path: filePath, status: "A" }
          );
        }
      });

      await t.test("initialDiff contains only the selected file from the same snapshot", () => {
        assert.equal(changes.initialDiff.path, changes.files[0].path);
        assert.equal(changes.initialDiff.worktreeTree, changes.worktreeTree);
        const firstIsSelected = changes.files[0].path === entry.path;
        const expectedText = firstIsSelected ? "selected literal filename" : "unrelated matching filename";
        const excludedText = firstIsSelected ? "unrelated matching filename" : "selected literal filename";
        assert.ok(changes.initialDiff.diff.split("\n").includes(`+${expectedText}`), changes.initialDiff.diff);
        assert.equal(changes.initialDiff.diff.includes(excludedText), false, changes.initialDiff.diff);
      });

      await t.test("explicit selected-file diff contains only that file in one job", async () => {
        const selectedRequests = [];
        const fileDiff = await inspectSessionChangeDiff({
          path: entry.path,
          project,
          runCommand: async (request) => {
            selectedRequests.push(request);
            return commandRunner(request);
          },
          session
        });
        assert.equal(selectedRequests.length, 1);
        assert.equal(selectedRequests[0].command, "node");
        assert.equal(selectedRequests[0].execution.sessionId, session.sessionId);
        assert.equal(fileDiff.path, entry.path);
        assert.equal(fileDiff.canonicalCommit, fixture.baseCommit);
        assert.equal(fileDiff.worktreeTree, changes.worktreeTree);
        assert.ok(fileDiff.diff.split("\n").includes("+selected literal filename"), fileDiff.diff);
        assert.equal(fileDiff.diff.includes("unrelated matching filename"), false, fileDiff.diff);
      });

      await t.test("unchanged files and traversal remain rejected", async () => {
        await assert.rejects(inspectSessionChangeDiff({
          path: "shared.txt",
          project,
          runCommand: commandRunner,
          session
        }), (error) => error.code === "vibe64_session_change_not_found");
        await assert.rejects(inspectSessionChangeDiff({
          path: "../outside.txt",
          project,
          runCommand: commandRunner,
          session
        }), (error) => error.code === "vibe64_session_change_path_invalid");
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

test("changed-file path validation rejects absolute paths, traversal and NUL", () => {
  assert.equal(safeChangePath("nested/file.txt"), "nested/file.txt");
  for (const invalidPath of [
    "", "/outside.txt", "..", "../outside.txt", "nested/../../outside.txt", "file\0name.txt",
    "./nested/file.txt", "nested//file.txt", "nested/../file.txt"
  ]) {
    assert.throws(() => safeChangePath(invalidPath), { code: "vibe64_session_change_path_invalid" });
  }
});

test("current changes preserves renamed filenames and binary statistics", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-change-rename-binary-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const renamedPath = " renamed\tfile.txt ";
    const binaryPath = "binary\tdata.bin";
    await git(session.sourcePath, ["mv", "--", "shared.txt", renamedPath]);
    await writeFile(path.join(session.sourcePath, binaryPath), Buffer.from([0, 1, 2, 3]));
    const requests = [];
    const changes = await inspectSessionChanges({
      project: githubProject(root, fixture.remote),
      runCommand: async (request) => {
        requests.push(request);
        return commandRunner(request);
      },
      session
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].command, "node");
    assert.equal(changes.totalCount, 2);
    assert.equal(changes.files.length, 2);
    assert.deepEqual(changes.files.find((file) => file.path === renamedPath), {
      added: 0,
      deleted: 0,
      path: renamedPath,
      previousPath: "shared.txt",
      status: "R"
    });
    assert.deepEqual(changes.files.find((file) => file.path === binaryPath), {
      added: null,
      deleted: null,
      path: binaryPath,
      status: "A"
    });
    assert.equal(changes.initialDiff.path, changes.files[0].path);
    assert.equal(changes.initialDiff.worktreeTree, changes.worktreeTree);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("local-source current changes reuses one snapshot for its initial file diff", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const baseline = path.join(root, "baseline");
    await git(root, ["init", "--initial-branch=main", baseline]);
    await writeFile(path.join(baseline, "app.txt"), "initial\n", "utf8");
    await git(baseline, ["add", "app.txt"]);
    await git(baseline, ["commit", "-m", "initial"]);
    const baseCommit = await git(baseline, ["rev-parse", "HEAD"]);
    const source = path.join(root, "session-local");
    await git(root, ["clone", "--branch", "main", baseline, source]);
    await git(source, ["checkout", "-b", "vibe64/session-local"]);
    await writeFile(path.join(source, "app.txt"), "changed locally\n", "utf8");

    const changes = await inspectSessionChanges({
      project: {
        sourceRoot: baseline,
        repository: { defaultBranch: "main", mode: "local_source" }
      },
      runCommand: commandRunner,
      session: {
        metadata: {
          base_branch: "main",
          base_commit: baseCommit,
          branch: "vibe64/session-local",
          source_path: source
        },
        sessionId: "session-local",
        sourcePath: source
      }
    });

    assert.equal(changes.repositoryMode, "local_source");
    assert.equal(changes.canonicalCommit, baseCommit);
    assert.deepEqual(changes.files.map(({ path: filePath }) => filePath), ["app.txt"]);
    assert.equal(changes.initialDiff.path, "app.txt");
    assert.match(changes.initialDiff.diff, /-initial/u);
    assert.match(changes.initialDiff.diff, /\+changed locally/u);
    assert.equal(changes.initialDiff.worktreeTree, changes.worktreeTree);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("an update check counts both sides' versions with one Git command and asks the local baseline three things, refusing each unfinished operation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-counts-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    for (const name of ["one", "two"]) {
      await writeFile(path.join(session.sourcePath, `${name}.txt`), `${name}\n`, "utf8");
      await git(session.sourcePath, ["add", `${name}.txt`]);
      await git(session.sourcePath, ["commit", "-m", `session ${name}`]);
    }
    await writeFile(path.join(fixture.seed, "saved.txt"), "saved\n", "utf8");
    await git(fixture.seed, ["add", "saved.txt"]);
    await git(fixture.seed, ["commit", "-m", "saved in the baseline"]);
    const project = { sourceRoot: fixture.seed, repository: { mode: "local_source", defaultBranch: "main" } };
    const calls = [];
    const runCommand = (request) => {
      calls.push(request);
      return commandRunner(request);
    };
    const counts = (args) => calls.filter((request) => args.every((arg) => request.args?.includes(arg))).length;

    const check = await checkSessionUpdatesDirect({ project, runCommand, session });
    assert.deepEqual([check.ahead, check.behind], [2, 1]);
    assert.equal(check.relationship, "diverged");
    assert.equal(counts(["rev-list", "--count"]), 1, "one count gives both sides");
    assert.equal(counts(["merge-base"]), 1, "only the history check asks for ancestry; the count answers the rest");
    assert.equal(
      calls.filter((request) => path.resolve(request.cwd || "") === path.resolve(fixture.seed)).length,
      3,
      "the local baseline is asked its branch, its status, and its unfinished operations with HEAD in one look"
    );

    calls.length = 0;
    const inspected = await inspectSessionWorkDirect({ project, runCommand, session });
    assert.deepEqual([inspected.ahead, inspected.behind], [2, 1]);
    assert.equal(counts(["rev-list", "--count"]), 1);

    const head = await git(fixture.seed, ["rev-parse", "HEAD"]);
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"]) {
      await writeFile(path.join(fixture.seed, ".git", marker), `${head}\n`, "utf8");
      await assert.rejects(
        checkSessionUpdatesDirect({ project, runCommand: commandRunner, session }),
        { code: "vibe64_session_save_local_operation_in_progress" },
        marker
      );
      await rm(path.join(fixture.seed, ".git", marker));
    }
    assert.deepEqual(
      [(await checkSessionUpdatesDirect({ project, runCommand: commandRunner, session })).canonicalCommit],
      [head]
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

async function localBaseline(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const fixture = await createRemoteFixture(root);
  const session = await sessionForRemote(root, fixture);
  const project = { sourceRoot: fixture.seed, repository: { mode: "local_source", defaultBranch: "main" } };
  return { fixture, project, root, session };
}

// The local baseline is the person's own folder: Save never reads it, let alone writes it, while it holds unsaved work.
test("a local baseline with unsaved work is refused and left as it was", async () => {
  const { fixture, project, root, session } = await localBaseline("vibe64-local-baseline-dirty-");
  try {
    const tracked = (await git(fixture.seed, ["ls-files"])).split("\n")[0];
    const trackedText = await readFile(path.join(fixture.seed, tracked), "utf8");
    for (const [change, undo] of [
      [() => writeFile(path.join(fixture.seed, tracked), "the person's unsaved edit\n"), () => git(fixture.seed, ["checkout", "--", tracked])],
      [() => writeFile(path.join(fixture.seed, "draft.txt"), "the person's new file\n"), () => rm(path.join(fixture.seed, "draft.txt"))]
    ]) {
      await change();
      const status = await git(fixture.seed, ["status", "--porcelain", "--untracked-files=all"]);
      await assert.rejects(checkSessionUpdatesDirect({ project, runCommand: commandRunner, session }), {
        code: "vibe64_session_save_local_authority_dirty",
        message: "The local project baseline has unsaved work. Save cannot overwrite it."
      });
      assert.equal(await git(fixture.seed, ["status", "--porcelain", "--untracked-files=all"]), status, "the folder is as it was");
      await undo();
    }
    assert.equal(await readFile(path.join(fixture.seed, tracked), "utf8"), trackedText);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// A baseline that moves between Save's check of it and its read is refused rather than read half-way.
test("a local baseline that moves while it is read is refused and keeps what landed", async () => {
  const { fixture, project, root, session } = await localBaseline("vibe64-local-baseline-moved-");
  try {
    const head = await git(fixture.seed, ["rev-parse", "HEAD"]);
    // A commit lands in the folder after Save checked it and before it fetched from it.
    let moved = "";
    const moving = async (request) => {
      if (!moved && request.args?.includes("fetch") && request.args.includes(fixture.seed)) {
        await writeFile(path.join(fixture.seed, "landed.txt"), "landed meanwhile\n");
        await git(fixture.seed, ["add", "landed.txt"]);
        await git(fixture.seed, ["commit", "-m", "landed meanwhile"]);
        moved = await git(fixture.seed, ["rev-parse", "HEAD"]);
      }
      return commandRunner(request);
    };
    await assert.rejects(checkSessionUpdatesDirect({ project, runCommand: moving, session }), {
      code: "vibe64_session_save_authority_changed_during_read"
    });
    assert.notEqual(moved, "");
    assert.notEqual(moved, head);
    assert.equal(await git(fixture.seed, ["rev-parse", "HEAD"]), moved, "the folder keeps what landed");
    assert.equal((await checkSessionUpdatesDirect({ project, runCommand: commandRunner, session })).canonicalCommit, moved);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("canonical checks return project-configured source identity despite stale session metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-canonical-source-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    Object.assign(session.metadata, {
      repository_mode: "local_source",
      base_branch: "obsolete",
      source_default_branch: "obsolete",
      source_remote_url: "https://obsolete.example/project.git"
    });
    const check = await checkSessionUpdates({
      project: {
        projectRuntimeRoot: path.join(root, "project-runtime"),
        repository: {
          mode: "github",
          defaultBranch: "main",
          github: { cloneUrl: fixture.remote }
        }
      },
      runCommand: commandRunner,
      session
    });
    assert.equal(check.sessionCurrent, true);
    assert.deepEqual(check.canonicalSource, {
      authority: "github",
      commit: fixture.baseCommit,
      ref: "refs/heads/main",
      repository: fixture.remote
    });
    for (const [repository, code] of [
      [{ mode: "github", github: { cloneUrl: fixture.remote } }, "vibe64_session_save_context_incomplete"],
      [{ mode: "github", defaultBranch: "main" }, "vibe64_session_save_authority_missing"],
      [{ mode: "managed_git", defaultBranch: "main" }, "vibe64_session_save_authority_missing"]
    ]) {
      await assert.rejects(checkSessionUpdates({
        project: { repository },
        runCommand: () => assert.fail("Incomplete project authority must fail before Git runs"),
        session
      }), { code });
    }
    const localCheck = await checkSessionUpdates({
      project: {
        sourceRoot: fixture.seed,
        repository: { mode: "local_source", defaultBranch: "main" }
      },
      runCommand: commandRunner,
      session
    });
    assert.deepEqual(localCheck.canonicalSource, {
      authority: "local_source",
      commit: fixture.baseCommit,
      ref: "refs/heads/main"
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed Update admits four stages and persists recovery before changing source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-stages-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "mine.txt"), "unsaved work\n");
    await writeFile(path.join(fixture.seed, "incoming.txt"), "saved upstream\n");
    await git(fixture.seed, ["add", "."]);
    await git(fixture.seed, ["commit", "-m", "upstream"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    const canonical = await git(fixture.seed, ["rev-parse", "HEAD"]);
    const requests = [];
    const stages = [];
    let locked = false;
    let recovery;
    let invalidated = false;
    const result = await updateSessionWork({
      project,
      session,
      operationId: "managed-update",
      async runProjectSourceExclusive(operation) {
        assert.equal(locked, false);
        locked = true;
        try { return await operation(); } finally { locked = false; }
      },
      async onProgress(progress) {
        stages.push(progress.stage);
        if (progress.stage === "prepared") {
          recovery = progress;
          assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
        }
      },
      async beforeSourceChange() {
        assert.equal(locked, true);
        assert.ok(recovery.checkpointCommit);
        assert.ok(recovery.mergedCommit);
        invalidated = true;
      },
      async runCommand(request) {
        assert.equal(locked, true);
        assert.equal(request.command, "node");
        const operation = JSON.parse(request.input).operation;
        requests.push(operation);
        if (operation === "update-apply") assert.equal(invalidated, true);
        return childCommandRunner(request);
      }
    });
    assert.equal(result.status, "updated");
    assert.equal(result.reconciled, true);
    assert.deepEqual(requests, ["update-checkpoint", "update-prepare", "update-derived", "update-apply"]);
    assert.deepEqual(stages, ["repository-lock", "checkpointing", "checkpointed", "merging", "regenerating", "prepared", "mutating"]);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), canonical);
    assert.equal(await readFile(path.join(session.sourcePath, "mine.txt"), "utf8"), "unsaved work\n");
    assert.equal(await readFile(path.join(session.sourcePath, "incoming.txt"), "utf8"), "saved upstream\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed Update leaves source untouched when merge conflicts cross the helper boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-conflict-stage-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "shared.txt"), "my work\n");
    await writeFile(path.join(fixture.seed, "shared.txt"), "their work\n");
    await git(fixture.seed, ["commit", "-am", "upstream"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    const requests = [];
    await assert.rejects(updateSessionWork({
      project: githubProject(root, fixture.remote),
      session,
      beforeSourceChange() { assert.fail("Conflicts must not invalidate preparation."); },
      runCommand(request) {
        requests.push(JSON.parse(request.input).operation);
        return childCommandRunner(request);
      }
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_conflict");
      assert.deepEqual(error.details.conflictPaths, ["shared.txt"]);
      assert.ok(error.details.conflictRecovery.checkpointTree);
      return true;
    });
    assert.deepEqual(requests, ["update-checkpoint", "update-prepare"]);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "my work\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("failed Update evidence follows a conflict the session repairs with Git outside Save or Update", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-failure-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(fixture.seed, "shared.txt"), "their work\n");
    await git(fixture.seed, ["commit", "-am", "saved elsewhere"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    await writeFile(path.join(session.sourcePath, "shared.txt"), "my work\n");
    await git(session.sourcePath, ["commit", "-am", "session work"]);
    const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
    let targetCommit = "";
    await assert.rejects(updateSessionWork(input), (error) => {
      targetCommit = error.details.conflictRecovery.canonicalCommit;
      return error.code === "vibe64_session_update_conflict";
    });
    // Crosses the same helper boundary as the managed Update.
    const evidence = () => inspectSessionUpdateFailure({ ...input, targetCommit });

    // Nothing is repaired: HEAD lacks the saved version the Update tried to reach.
    const sessionHead = await git(session.sourcePath, ["rev-parse", "HEAD"]);
    assert.deepEqual(await evidence(), {
      canonicalCommit: targetCommit, gitOperation: "", sessionHead, targetInHead: false, unmergedPaths: [], updateNeeded: true
    });

    // The session's assistant rebases with Git itself and stops on the same conflict.
    await git(session.sourcePath, ["fetch", "origin"]);
    await assert.rejects(git(session.sourcePath, ["rebase", "origin/main"]));
    const stopped = await evidence();
    assert.equal(stopped.gitOperation, "rebase");
    assert.deepEqual(stopped.unmergedPaths, ["shared.txt"]);
    assert.equal(stopped.targetInHead, true, "a stopped rebase already sits on the target");

    // It resolves the file and finishes the rebase: nothing about the Update still applies.
    await writeFile(path.join(session.sourcePath, "shared.txt"), "their work\nmy work\n");
    await git(session.sourcePath, ["add", "shared.txt"]);
    await git(session.sourcePath, ["-c", "core.editor=true", "rebase", "--continue"]);
    assert.deepEqual(await evidence(), {
      canonicalCommit: targetCommit,
      gitOperation: "",
      sessionHead: await git(session.sourcePath, ["rev-parse", "HEAD"]),
      targetInHead: true,
      unmergedPaths: [],
      updateNeeded: false
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Update preserves unsaved session work while advancing to newer GitHub work", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "remote.txt"), "remote\n", "utf8");
    await git(canonicalWriter, ["add", "remote.txt"]);
    await git(canonicalWriter, ["commit", "-m", "remote advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await writeFile(path.join(session.sourcePath, "local.txt"), "local\n", "utf8");

    const checkRequests = [];
    const check = await checkSessionUpdates({
      operationId: "check-github-update",
      project: githubProject(root, fixture.remote),
      runCommand: async (request) => {
        checkRequests.push(request);
        return commandRunner(request);
      },
      session
    });
    assert.equal(check.behind, 1);
    assert.equal(check.ahead, 0);
    assert.equal(check.relationship, "behind");
    assert.equal(check.updateStrategy, "rebase");
    assert.equal(check.updateAvailable, true);
    assert.equal(check.incomingVersions.length, 1);
    assert.equal(check.incomingVersions[0].commit, canonicalCommit);
    assert.equal(check.incomingVersions[0].message, "remote advance");
    assert.equal(check.incomingVersionsTruncated, false);
    assert.equal(checkRequests.length, 1);
    assert.equal(checkRequests[0].command, "node");
    assert.deepEqual(checkRequests[0].runtimes, ["node26", "git"]);
    assert.ok(checkRequests.every((request) => (
      request.execution?.label === "Checking repository for updates" &&
      request.execution?.operationId === "check-github-update" &&
      request.execution?.ownerId === session.sessionId &&
      request.execution?.projectSlug === "test-project" &&
      request.execution?.sessionId === session.sessionId
    )));

    const result = await updateSessionWork({
      operationId: "apply-github-update",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(result.status, "updated");
    assert.equal(result.canonicalCommit, canonicalCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /local\.txt/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

/** A saved version that changes shared.txt and adds remote.txt, and a session with its own local.txt. */
async function sessionBehindSavedWork(root) {
  const fixture = await createRemoteFixture(root);
  const session = await sessionForRemote(root, fixture);
  const canonicalWriter = path.join(root, "canonical-writer");
  await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
  await writeFile(path.join(canonicalWriter, "shared.txt"), "saved elsewhere\n", "utf8");
  await writeFile(path.join(canonicalWriter, "remote.txt"), "remote\n", "utf8");
  await git(canonicalWriter, ["add", "shared.txt", "remote.txt"]);
  await git(canonicalWriter, ["commit", "-m", "remote advance"]);
  await git(canonicalWriter, ["push", "origin", "main"]);
  await writeFile(path.join(session.sourcePath, "local.txt"), "local\n", "utf8");
  return { canonicalCommit: await git(canonicalWriter, ["rev-parse", "HEAD"]), fixture, session };
}

test("Update runs while the AI writes files it does not change, keeps them, and lists the files it changed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { canonicalCommit, fixture, session } = await sessionBehindSavedWork(root);
    const result = await updateSessionWork({
      // Between Update's checkpoint and its switch, as the main chat's AI keeps working.
      async beforeSourceChange() {
        await writeFile(path.join(session.sourcePath, "local.txt"), "local, edited by the AI\n", "utf8");
        await writeFile(path.join(session.sourcePath, "ai.txt"), "new from the AI\n", "utf8");
      },
      operationId: "update-while-ai-works",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(result.status, "updated");
    assert.deepEqual(result.updatedPaths, ["remote.txt", "shared.txt"]);
    assert.equal(result.updatedPathCount, 2);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "saved elsewhere\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local, edited by the AI\n");
    assert.equal(await readFile(path.join(session.sourcePath, "ai.txt"), "utf8"), "new from the AI\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Update stops with nothing lost when a file it changes is written before its switch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    await assert.rejects(updateSessionWork({
      async beforeSourceChange() {
        await writeFile(path.join(session.sourcePath, "shared.txt"), "edited by the AI\n", "utf8");
      },
      operationId: "update-file-written-before-switch",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_worktree_changed");
      assert.match(error.message, /^A file changed while Update ran \(shared\.txt\), so Update stopped and put this session back as it was, keeping every change\. Nothing was lost\. Try Update again\.$/u);
      assert.equal(error.details.undone, true);
      return true;
    });
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "edited by the AI\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    await assert.rejects(readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), { code: "ENOENT" });
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a file written after Update switched it puts the session back with every change kept", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    let written = false;
    await assert.rejects(updateSessionWorkInProcess({
      operationId: "update-file-written-after-switch",
      project: githubProject(root, fixture.remote),
      // The AI writes a file Update just changed, right after Update's switch.
      async runCommand(request) {
        if (!written && request.command === "git" && request.args[0] === "update-ref" && request.args[1] === "HEAD") {
          written = true;
          await writeFile(path.join(session.sourcePath, "shared.txt"), "written after the switch\n", "utf8");
        }
        return commandRunner(request);
      },
      session
    }), { code: "vibe64_session_update_worktree_changed" });
    assert.equal(written, true);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "written after the switch\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    await assert.rejects(readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), { code: "ENOENT" });
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a failure after Update switched the session, with nothing written meanwhile, puts it back exactly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    const shared = await readFile(path.join(session.sourcePath, "shared.txt"), "utf8");
    let failed = false;
    await assert.rejects(updateSessionWorkInProcess({
      operationId: "update-failed-after-switch",
      project: githubProject(root, fixture.remote),
      async runCommand(request) {
        if (!failed && request.command === "git" && request.args[0] === "update-ref" && request.args[1] === "HEAD") {
          failed = true;
          throw new Error("HEAD could not move.");
        }
        return commandRunner(request);
      },
      session
    }), /HEAD could not move/u);
    assert.equal(failed, true);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), shared);
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    await assert.rejects(readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), { code: "ENOENT" });
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a rollback keeps files the AI deleted or renamed while Update ran", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    await writeFile(path.join(session.sourcePath, "notes.txt"), "notes\n", "utf8");
    let written = false;
    await assert.rejects(updateSessionWorkInProcess({
      operationId: "update-rollback-with-deletion",
      project: githubProject(root, fixture.remote),
      // Right after Update's switch the AI deletes a file and renames another, both of which Update leaves alone,
      // and writes a file Update changed, which puts the session back.
      async runCommand(request) {
        if (!written && request.command === "git" && request.args[0] === "update-ref" && request.args[1] === "HEAD") {
          written = true;
          await rm(path.join(session.sourcePath, "local.txt"));
          await rename(path.join(session.sourcePath, "notes.txt"), path.join(session.sourcePath, "renamed.txt"));
          await writeFile(path.join(session.sourcePath, "shared.txt"), "written after the switch\n", "utf8");
        }
        return commandRunner(request);
      },
      session
    }), { code: "vibe64_session_update_worktree_changed" });
    assert.equal(written, true);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "written after the switch\n");
    assert.equal(await readFile(path.join(session.sourcePath, "renamed.txt"), "utf8"), "notes\n");
    for (const gone of ["local.txt", "notes.txt", "remote.txt"]) {
      await assert.rejects(readFile(path.join(session.sourcePath, gone), "utf8"), { code: "ENOENT" });
    }
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

for (const change of ["deleted", "renamed"]) {
  test(`Update keeps a file it changes that the AI ${change} before its switch`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
    try {
      const { fixture, session } = await sessionBehindSavedWork(root);
      const shared = path.join(session.sourcePath, "shared.txt");
      await assert.rejects(updateSessionWork({
        async beforeSourceChange() {
          if (change === "deleted") await rm(shared);
          else await rename(shared, path.join(session.sourcePath, "moved.txt"));
        },
        operationId: `update-file-${change}-before-switch`,
        project: githubProject(root, fixture.remote),
        runCommand: commandRunner,
        session
      }), (error) => {
        assert.equal(error.code, "vibe64_session_update_worktree_changed");
        assert.match(error.message, /^A file changed while Update ran \(shared\.txt\), so Update stopped/u);
        return true;
      });
      assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
      await assert.rejects(readFile(shared, "utf8"), { code: "ENOENT" });
      if (change === "renamed") assert.equal(await readFile(path.join(session.sourcePath, "moved.txt"), "utf8"), "initial\n");
      await assert.rejects(readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), { code: "ENOENT" });
      assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
      assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

test("Update refuses, changing nothing, to replace a local file Git ignores", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    await writeFile(path.join(session.sourcePath, ".git", "info", "exclude"), "remote.txt\n", "utf8");
    await writeFile(path.join(session.sourcePath, "remote.txt"), "my own copy\n", "utf8");
    await assert.rejects(updateSessionWork({
      operationId: "update-over-ignored-file",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_ignored_file");
      assert.match(error.message, /remote\.txt/u);
      return true;
    });
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "my own copy\n");
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "initial\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a Git commit made while Update runs stops it and leaves every file as it is", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    let aiCommit = "";
    await assert.rejects(updateSessionWorkInProcess({
      operationId: "update-with-ai-commit",
      project: githubProject(root, fixture.remote),
      // Right after Update moved HEAD, the AI writes a file Update changed and commits it.
      async runCommand(request) {
        const result = await commandRunner(request);
        if (!aiCommit && request.command === "git" && request.args[0] === "update-ref" && request.args[1] === "HEAD") {
          await writeFile(path.join(session.sourcePath, "shared.txt"), "committed by the AI\n", "utf8");
          await git(session.sourcePath, ["commit", "-q", "-m", "AI work", "--", "shared.txt"]);
          aiCommit = await git(session.sourcePath, ["rev-parse", "HEAD"]);
        }
        return result;
      },
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_head_moved");
      assert.match(error.message, /commit was made in this session while Update ran/u);
      return true;
    });
    assert.notEqual(aiCommit, "");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), aiCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "committed by the AI\n");
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a session that stays updated because files kept changing is on the saved version it shows", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { canonicalCommit, fixture, session } = await sessionBehindSavedWork(root);
    let headFailed = false;
    let switches = 0;
    await assert.rejects(updateSessionWorkInProcess({
      operationId: "update-stays-updated",
      project: githubProject(root, fixture.remote),
      // HEAD fails to move after the switch while the AI writes a file Update changed, and every switch back is
      // refused, as Git refuses while files keep changing.
      async runCommand(request) {
        if (request.command === "git" && request.args[0] === "update-ref" && request.args[1] === "HEAD" && !headFailed) {
          headFailed = true;
          await writeFile(path.join(session.sourcePath, "shared.txt"), "written after the switch\n", "utf8");
          return { code: "git_failed", ok: false, output: "", stderr: "HEAD could not move.", stdout: "" };
        }
        // A worktree switch (`read-tree -m -u`), not a tree write's own index (`read-tree -m` alone).
        if (request.command === "git" && request.args[0] === "read-tree" && request.args[1] === "-m" && request.args[2] === "-u") {
          switches += 1;
          if (switches > 1) {
            return { code: "git_failed", ok: false, output: "", stderr: "error: Entry 'remote.txt' not uptodate. Cannot merge.", stdout: "" };
          }
        }
        return commandRunner(request);
      },
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_worktree_changed");
      assert.match(error.message, /^Files kept changing while Update ran \(shared\.txt\), so this session stays updated/u);
      assert.equal(error.details.undone, false);
      return true;
    });
    assert.equal(switches, 4);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "written after the switch\n");
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("an Update notice with no file to name lists none", () => {
  assert.match(updateWorktreeChangedError([], { undone: false }).message, /^Files kept changing while Update ran, so this session stays updated/u);
  assert.match(updateWorktreeChangedError([]).message, /^A file changed while Update ran, so Update stopped/u);
});

test("Update waits for a Git index lock the AI holds for a moment", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { canonicalCommit, fixture, session } = await sessionBehindSavedWork(root);
    const lock = path.join(session.sourcePath, ".git", "index.lock");
    await writeFile(lock, "", "utf8");
    // The AI lets its index lock go once Git has refused Update for it. Update's stages run in this process, so each
    // Git command it runs, and Git's refusal, passes through this runner.
    let refusals = 0;
    const result = await updateSessionWorkInProcess({
      operationId: "update-waits-for-index-lock",
      project: githubProject(root, fixture.remote),
      async runCommand(request) {
        const answer = await commandRunner(request);
        if (answer?.ok !== true && /index\.lock'?: File exists/u.test(String(answer.stderr || answer.output || ""))) {
          refusals += 1;
          await rm(lock);
        }
        return answer;
      },
      session
    });
    assert.equal(refusals, 1, "Git refused Update while the AI held the index lock");
    assert.equal(result.status, "updated");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), canonicalCommit);
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

for (const localEdits of [false, true]) {
  test(`Update invalidates preparation before replacing source (local edits: ${localEdits})`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-preparation-"));
    try {
      const fixture = await createRemoteFixture(root);
      const session = await sessionForRemote(root, fixture);
      const canonicalWriter = path.join(root, "canonical-writer");
      await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
      const manifest = '{"devDependencies":{"genesis-compiler":"1.5.0"}}\n';
      await writeFile(path.join(canonicalWriter, "package.json"), manifest);
      await git(canonicalWriter, ["add", "package.json"]);
      await git(canonicalWriter, ["commit", "-m", "Declare project dependencies"]);
      await git(canonicalWriter, ["push", "origin", "main"]);
      if (localEdits) await writeFile(path.join(session.sourcePath, "local.txt"), "Keep local work.\n");
      const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
      await assert.rejects(updateSessionWork({
        ...input,
        beforeSourceChange: async () => { throw new Error("Preparation state could not be persisted."); }
      }), /Preparation state could not be persisted/u);
      assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
      await assert.rejects(readFile(path.join(session.sourcePath, "package.json")), { code: "ENOENT" });

      let invalidations = 0;
      const beforeSourceChange = async () => {
        assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
        await assert.rejects(readFile(path.join(session.sourcePath, "package.json")), { code: "ENOENT" });
        invalidations += 1;
      };
      assert.equal((await updateSessionWork({ ...input, beforeSourceChange })).status, "updated");
      assert.equal(invalidations, 1);
      assert.equal(await readFile(path.join(session.sourcePath, "package.json"), "utf8"), manifest);
      assert.equal((await updateSessionWork({ ...input, beforeSourceChange })).status, "already_current");
      assert.equal(invalidations, 1, "A no-op Update must retain preparation.");
      if (localEdits) assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "Keep local work.\n");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

test("Update resolves Genesis-derived overlap by regenerating from the merged authored source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer-derived");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    for (const worktreePath of [session.sourcePath, canonicalWriter]) {
      await mkdir(path.join(worktreePath, ".genesis"), { recursive: true });
    }
    await writeFile(path.join(canonicalWriter, "remote.txt"), "remote\n", "utf8");
    await writeFile(path.join(canonicalWriter, ".genesis", "machine-city.json"), "{\"remote\":true}\n", "utf8");
    await git(canonicalWriter, ["add", "remote.txt", ".genesis/machine-city.json"]);
    await git(canonicalWriter, ["commit", "-m", "remote authored advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await writeFile(path.join(session.sourcePath, "local.txt"), "local\n", "utf8");
    await writeFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "{\"local\":true}\n", "utf8");

    const result = await updateSessionWorkInProcess({
      derivedArtifactPaths: [".genesis/machine-city.json", ".genesis/program-city.json"],
      operationId: "update-derived-overlap",
      project: githubProject(root, fixture.remote),
      refreshDerivedArtifacts: async ({ projectRoot }) => {
        await mkdir(path.join(projectRoot, ".genesis"), { recursive: true });
        const local = await readFile(path.join(projectRoot, "local.txt"), "utf8");
        const remote = await readFile(path.join(projectRoot, "remote.txt"), "utf8");
        const content = JSON.stringify({ local: local.trim(), remote: remote.trim() }) + "\n";
        await writeFile(path.join(projectRoot, ".genesis", "machine-city.json"), content, "utf8");
        await writeFile(path.join(projectRoot, ".genesis", "program-city.json"), content, "utf8");
      },
      runCommand: commandRunner,
      session
    });

    assert.equal(result.status, "updated");
    assert.equal(result.canonicalCommit, canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");
    assert.equal(
      await readFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "utf8"),
      '{"local":"local","remote":"remote"}\n'
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("repeated update checks retain only the stable canonical cache ref", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-check-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);

    await checkSessionUpdates({
      operationId: "check-one",
      project,
      runCommand: commandRunner,
      session
    });
    await checkSessionUpdates({
      operationId: "check-two",
      project,
      runCommand: commandRunner,
      session
    });

    assert.equal(
      await git(session.sourcePath, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/vibe64/save"
      ]),
      ""
    );
    assert.equal(
      (await git(session.sourcePath, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/vibe64/canonical"
      ])).split("\n").filter(Boolean).length,
      1
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Update check distinguishes diverged history from a normal fast-forward", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "session-commit.txt"), "session\n", "utf8");
    await git(session.sourcePath, ["add", "session-commit.txt"]);
    await git(session.sourcePath, ["commit", "-m", "session commit"]);

    const canonicalWriter = path.join(root, "canonical-writer-diverged");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "remote-commit.txt"), "remote\n", "utf8");
    await git(canonicalWriter, ["add", "remote-commit.txt"]);
    await git(canonicalWriter, ["commit", "-m", "remote commit"]);
    await git(canonicalWriter, ["push", "origin", "main"]);

    const check = await checkSessionUpdates({
      operationId: "check-diverged-update",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(check.ahead, 1);
    assert.equal(check.behind, 1);
    assert.equal(check.relationship, "diverged");
    assert.equal(check.updateAvailable, true);
    assert.equal(check.updateStrategy, "rebase");
    assert.equal(check.incomingVersions.length, 1);
    assert.equal(check.incomingVersions[0].message, "remote commit");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Update leaves HEAD, index, and worktree untouched when newer work conflicts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "shared.txt"), "remote\n", "utf8");
    await writeFile(path.join(canonicalWriter, "remote-only.txt"), "remote only\n", "utf8");
    await git(canonicalWriter, ["add", "shared.txt", "remote-only.txt"]);
    await git(canonicalWriter, ["commit", "-m", "remote conflict"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await writeFile(path.join(session.sourcePath, "shared.txt"), "local\n", "utf8");
    await writeFile(path.join(session.sourcePath, "local-only.txt"), "local only\n", "utf8");
    const beforeHead = await git(session.sourcePath, ["rev-parse", "HEAD"]);
    const beforeIndex = await git(session.sourcePath, ["write-tree"]);
    const beforeStatus = await git(session.sourcePath, ["status", "--porcelain=v1", "-z"]);
    let conflictRecovery = null;

    await assert.rejects(updateSessionWork({
      operationId: "apply-conflicting-update",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), (error) => {
      conflictRecovery = error.details?.conflictRecovery || null;
      assert.equal(error.code, "vibe64_session_update_conflict");
      assert.deepEqual(error.details?.conflictPaths, ["shared.txt"]);
      assert.ok(conflictRecovery);
      return true;
    });
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), beforeHead);
    assert.equal(await git(session.sourcePath, ["write-tree"]), beforeIndex);
    assert.equal(await git(session.sourcePath, ["status", "--porcelain=v1", "-z"]), beforeStatus);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "local\n");
    // A conflicting Update never changes the canonical repository.
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), canonicalCommit);

    await assert.rejects(updateSessionWork({
      conflictRecovery,
      operationId: "retry-unreviewed-conflict",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_conflict");
      assert.match(error.message, /1 file needs review/u);
      assert.notEqual(error.details.conflictRecovery.reviewId, conflictRecovery.reviewId);
      conflictRecovery = error.details.conflictRecovery;
      return true;
    });
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), beforeHead);
    assert.equal(await git(session.sourcePath, ["write-tree"]), beforeIndex);

    await writeFile(path.join(session.sourcePath, "shared.txt"), "remote\nlocal\n", "utf8");
    await assert.rejects(updateSessionWork({
      conflictRecovery,
      operationId: "fresh-attempt-after-edits",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_conflict");
      assert.match(error.message, /1 file needs review/u);
      conflictRecovery = error.details.conflictRecovery;
      return true;
    });
    const updated = await updateSessionWork({
      conflictRecovery,
      reviewedConflictId: conflictRecovery.reviewId,
      operationId: "retry-reviewed-conflict",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(updated.status, "updated");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), updated.canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "remote\nlocal\n");
    assert.equal(await readFile(path.join(session.sourcePath, "remote-only.txt"), "utf8"), "remote only\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local-only.txt"), "utf8"), "local only\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /shared\.txt/u);
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /local-only\.txt/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Update fetches the latest saved version on a fresh attempt after a conflict", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-fresh-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(fixture.seed, "shared.txt"), "remote\n");
    await git(fixture.seed, ["add", "."]);
    await git(fixture.seed, ["commit", "-m", "conflicting saved version"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    await writeFile(path.join(session.sourcePath, "shared.txt"), "local\n");
    const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
    let conflictRecovery;
    await assert.rejects(updateSessionWork(input), (error) => {
      conflictRecovery = error.details.conflictRecovery;
      return error.code === "vibe64_session_update_conflict";
    });

    await writeFile(path.join(session.sourcePath, "ongoing-work.txt"), "Keep my new work.\n");
    await writeFile(path.join(fixture.seed, "shared.txt"), "local\n");
    await writeFile(path.join(fixture.seed, "upstream.txt"), "New saved work.\n");
    await git(fixture.seed, ["add", "."]);
    await git(fixture.seed, ["commit", "-m", "resolved saved version"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    const updated = await updateSessionWork({ ...input, conflictRecovery });
    assert.equal(updated.status, "updated");
    assert.equal(updated.canonicalCommit, await git(fixture.seed, ["rev-parse", "HEAD"]));
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), updated.canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "local\n");
    assert.equal(await readFile(path.join(session.sourcePath, "ongoing-work.txt"), "utf8"), "Keep my new work.\n");
    assert.equal(await readFile(path.join(session.sourcePath, "upstream.txt"), "utf8"), "New saved work.\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Update starts fresh after partial repairs and reports only the remaining conflicts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-partial-"));
  try {
    const fixture = await createRemoteFixture(root);
    await writeFile(path.join(fixture.seed, "second.txt"), "initial\n");
    await git(fixture.seed, ["add", "."]);
    await git(fixture.seed, ["commit", "-m", "second baseline"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    fixture.baseCommit = await git(fixture.seed, ["rev-parse", "HEAD"]);
    const session = await sessionForRemote(root, fixture);
    for (const filename of ["shared.txt", "second.txt"]) {
      await writeFile(path.join(fixture.seed, filename), "remote\n");
      await writeFile(path.join(session.sourcePath, filename), "local\n");
    }
    await git(fixture.seed, ["add", "."]);
    await git(fixture.seed, ["commit", "-m", "saved changes"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
    let recovery;
    await assert.rejects(updateSessionWork(input), (error) => {
      recovery = error.details.conflictRecovery;
      return error.code === "vibe64_session_update_conflict";
    });
    const baseline = recovery.checkpointTree;
    await writeFile(path.join(session.sourcePath, "shared.txt"), "remote\n");
    await writeFile(path.join(session.sourcePath, "ongoing-work.txt"), "New work\n");
    await assert.rejects(updateSessionWork({ ...input, conflictRecovery: recovery }), (error) => {
      assert.match(error.message, /1 file needs review/u);
      assert.deepEqual(error.details.conflictPaths, ["second.txt"]);
      assert.notEqual(error.details.conflictRecovery.reviewId, recovery.reviewId);
      recovery = error.details.conflictRecovery;
      assert.notEqual(recovery.checkpointTree, baseline);
      return true;
    });
    await writeFile(path.join(session.sourcePath, "second.txt"), "remote\nlocal\n");
    assert.equal((await updateSessionWork({
      ...input, conflictRecovery: recovery, reviewedConflictId: recovery.reviewId
    })).status, "updated");
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "remote\n");
    assert.equal(await readFile(path.join(session.sourcePath, "second.txt"), "utf8"), "remote\nlocal\n");
    assert.equal(await readFile(path.join(session.sourcePath, "ongoing-work.txt"), "utf8"), "New work\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

for (const scenario of ["reviewed", "legacy-review", "newer-canonical", "newer-commit-same-files", "new-conflict"]) {
  test(`Update accepts a reviewed document without artificial edits: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-reviewed-"));
    try {
      const fixture = await createRemoteFixture(root);
      await writeFile(path.join(fixture.seed, "data-overview.json"), '{"reference":"old","position":0}\n');
      await git(fixture.seed, ["add", "."]);
      await git(fixture.seed, ["commit", "-m", "overview baseline"]);
      await git(fixture.seed, ["push", "origin", "main"]);
      fixture.baseCommit = await git(fixture.seed, ["rev-parse", "HEAD"]);
      const session = await sessionForRemote(root, fixture);
      await writeFile(path.join(fixture.seed, "data-overview.json"), '{"reference":"portable","position":0}\n');
      await writeFile(path.join(fixture.seed, "shared.txt"), "remote\n");
      await git(fixture.seed, ["add", "."]);
      await git(fixture.seed, ["commit", "-m", "portable references"]);
      await git(fixture.seed, ["push", "origin", "main"]);
      const prepared = '{"reference":"portable","position":42}\n';
      await writeFile(path.join(session.sourcePath, "data-overview.json"), prepared);
      const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
      let conflictRecovery;
      await assert.rejects(updateSessionWork(input), (error) => {
        conflictRecovery = error.details.conflictRecovery;
        assert.deepEqual(error.details.conflictPaths, ["data-overview.json"]);
        return error.code === "vibe64_session_update_conflict";
      });
      if (scenario === "legacy-review") delete conflictRecovery.reviewId;
      await assert.rejects(updateSessionWork({ ...input, conflictRecovery }), (error) => {
        assert.match(error.message, /1 file needs review/u);
        assert.notEqual(error.details.conflictRecovery.reviewId, conflictRecovery.reviewId);
        conflictRecovery = error.details.conflictRecovery;
        return true;
      });
      const reviewedConflictId = conflictRecovery.reviewId;
      assert.ok(reviewedConflictId);
      await writeFile(path.join(session.sourcePath, "ongoing-work.txt"), "Keep newer work.\n");
      if (scenario === "newer-canonical") {
        await writeFile(path.join(fixture.seed, "later.txt"), "New saved work.\n");
        await git(fixture.seed, ["add", "."]);
        await git(fixture.seed, ["commit", "-m", "newer saved version"]);
        await git(fixture.seed, ["push", "origin", "main"]);
      }
      if (scenario === "newer-commit-same-files") {
        await git(fixture.seed, ["commit", "--allow-empty", "-m", "new saved version, same files"]);
        await git(fixture.seed, ["push", "origin", "main"]);
      }
      if (scenario === "new-conflict") {
        await writeFile(path.join(session.sourcePath, "shared.txt"), "local\n");
      }
      if (!["reviewed", "legacy-review"].includes(scenario)) {
        const head = await git(session.sourcePath, ["rev-parse", "HEAD"]);
        const index = await git(session.sourcePath, ["write-tree"]);
        const status = await git(session.sourcePath, ["status", "--porcelain=v1", "-z"]);
        await assert.rejects(updateSessionWork({ ...input, conflictRecovery, reviewedConflictId }), (error) => {
          assert.equal(error.code, "vibe64_session_update_conflict");
          conflictRecovery = error.details.conflictRecovery;
          assert.notEqual(conflictRecovery.reviewId, reviewedConflictId);
          return true;
        });
        await assert.rejects(updateSessionWork({ ...input, conflictRecovery, reviewedConflictId }), {
          code: "vibe64_session_update_conflict"
        });
        assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), head);
        assert.equal(await git(session.sourcePath, ["write-tree"]), index);
        assert.equal(await git(session.sourcePath, ["status", "--porcelain=v1", "-z"]), status);
        assert.equal(await readFile(path.join(session.sourcePath, "data-overview.json"), "utf8"), prepared);
        return;
      }
      const result = await updateSessionWork({ ...input, conflictRecovery, reviewedConflictId });
      assert.equal(result.status, "updated");
      assert.equal(await readFile(path.join(session.sourcePath, "data-overview.json"), "utf8"), prepared);
      assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "remote\n");
      assert.equal(await readFile(path.join(session.sourcePath, "ongoing-work.txt"), "utf8"), "Keep newer work.\n");
      assert.equal(await git(fixture.seed, ["rev-parse", "HEAD"]), result.canonicalCommit);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

for (const scenario of ["repaired", "unreviewed", "unrelated", "derived", "upstream"]) {
  test(`Update retains recovery when the conflict list shrinks: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-shrinking-"));
    try {
      const fixture = await createRemoteFixture(root);
      await writeFile(path.join(fixture.seed, "second.txt"), "initial\n");
      await git(fixture.seed, ["add", "second.txt"]);
      await git(fixture.seed, ["commit", "-m", "second baseline"]);
      await git(fixture.seed, ["push", "origin", "main"]);
      fixture.baseCommit = await git(fixture.seed, ["rev-parse", "HEAD"]);
      const session = await sessionForRemote(root, fixture);
      for (const filename of ["shared.txt", "second.txt"]) {
        await writeFile(path.join(fixture.seed, filename), "remote\n");
        await writeFile(path.join(session.sourcePath, filename), "local\n");
      }
      await git(fixture.seed, ["add", "shared.txt", "second.txt"]);
      await git(fixture.seed, ["commit", "-m", "saved changes"]);
      await git(fixture.seed, ["push", "origin", "main"]);
      const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
      let conflictRecovery;
      await assert.rejects(updateSessionWork({ ...input, operationId: "initial-conflict" }), (error) => {
        assert.equal(error.code, "vibe64_session_update_conflict");
        assert.deepEqual(error.details.conflictPaths, ["second.txt", "shared.txt"]);
        conflictRecovery = error.details.conflictRecovery;
        return true;
      });
      await writeFile(path.join(session.sourcePath, "shared.txt"), "remote\n");
      if (scenario !== "unreviewed") {
        await writeFile(path.join(session.sourcePath, "second.txt"), "remote\nlocal\n");
      }
      if (scenario === "unrelated") await writeFile(path.join(session.sourcePath, "unrelated.txt"), "New work\n");
      if (scenario === "upstream") {
        await writeFile(path.join(fixture.seed, "later.txt"), "Another saved change\n");
        await git(fixture.seed, ["add", "later.txt"]);
        await git(fixture.seed, ["commit", "-m", "newer saved version"]);
        await git(fixture.seed, ["push", "origin", "main"]);
      }
      if (scenario === "derived") {
        await mkdir(path.join(session.sourcePath, ".genesis"));
        await writeFile(path.join(session.sourcePath, ".genesis/machine-city.json"), "{}\n");
        input.derivedArtifactPaths = [".genesis/machine-city.json"];
        input.refreshDerivedArtifacts = async ({ projectRoot }) => {
          await mkdir(path.join(projectRoot, ".genesis"), { recursive: true });
          await writeFile(path.join(projectRoot, ".genesis/machine-city.json"), '{"regenerated":true}\n');
        };
      }
      const headBefore = await git(session.sourcePath, ["rev-parse", "HEAD"]);
      const indexBefore = await git(session.sourcePath, ["write-tree"]);
      const statusBefore = await git(session.sourcePath, ["status", "--porcelain=v1", "-z"]);
      const update = scenario === "derived" ? updateSessionWorkInProcess : updateSessionWork;
      const updating = update({
        ...input, conflictRecovery, operationId: "check-repair",
        reviewedConflictId: scenario === "unreviewed" ? "" : conflictRecovery.reviewId
      });
      if (["unreviewed", "upstream"].includes(scenario)) {
        await assert.rejects(updating, (error) => {
          assert.equal(error.code, "vibe64_session_update_conflict");
          assert.deepEqual(error.details.conflictPaths, ["second.txt"]);
          assert.match(error.message, /1 file needs review/u);
          return true;
        });
        assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), headBefore);
        assert.equal(await git(session.sourcePath, ["write-tree"]), indexBefore);
        assert.equal(await git(session.sourcePath, ["status", "--porcelain=v1", "-z"]), statusBefore);
      } else {
        const result = await updating;
        assert.equal(result.status, "updated");
        assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "remote\n");
        assert.equal(await readFile(path.join(session.sourcePath, "second.txt"), "utf8"), "remote\nlocal\n");
        assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.canonicalCommit);
        if (scenario === "unrelated") {
          assert.equal(await readFile(path.join(session.sourcePath, "unrelated.txt"), "utf8"), "New work\n");
        }
        if (scenario === "derived") {
          assert.equal(await readFile(path.join(session.sourcePath, ".genesis/machine-city.json"), "utf8"), '{"regenerated":true}\n');
        }
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}

test("Update verifies a repaired document while preserving edits made after the conflict", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-repair-"));
  try {
    const fixture = await createRemoteFixture(root);
    const body = Array.from({ length: 20 }, (_, index) => `Record ${index}.`).join("\n");
    await writeFile(path.join(fixture.seed, "shared.txt"), `Old heading\n${body}\n`);
    await git(fixture.seed, ["add", "shared.txt"]);
    await git(fixture.seed, ["commit", "-m", "document baseline"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    fixture.baseCommit = await git(fixture.seed, ["rev-parse", "HEAD"]);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(fixture.seed, "shared.txt"), `Corrected heading\n${body}\n`);
    await git(fixture.seed, ["add", "shared.txt"]);
    await git(fixture.seed, ["commit", "-m", "correct heading"]);
    await git(fixture.seed, ["push", "origin", "main"]);
    await writeFile(path.join(session.sourcePath, "shared.txt"), `Session heading\n${body}\nSession decisions.\n`);
    const input = { project: githubProject(root, fixture.remote), runCommand: commandRunner, session };
    let conflictRecovery;
    await assert.rejects(updateSessionWork({ ...input, operationId: "before-repair" }), (error) => {
      assert.equal(error.code, "vibe64_session_update_conflict");
      conflictRecovery = error.details.conflictRecovery;
      return true;
    });
    const corrected = `Corrected heading\n${body}\nSession decisions.\n`;
    await writeFile(path.join(session.sourcePath, "shared.txt"), corrected);
    await writeFile(path.join(session.sourcePath, "ongoing-work.txt"), "Keep these newer edits.\n");
    const updated = await updateSessionWork({ ...input, conflictRecovery, operationId: "after-repair" });
    assert.equal(updated.status, "updated");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), updated.canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), corrected);
    assert.equal(await readFile(path.join(session.sourcePath, "ongoing-work.txt"), "utf8"), "Keep these newer edits.\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /shared\.txt/u);
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /ongoing-work\.txt/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Update recovery applies the prepared result exactly once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "remote.txt"), "remote\n", "utf8");
    await git(canonicalWriter, ["add", "remote.txt"]);
    await git(canonicalWriter, ["commit", "-m", "remote advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    await writeFile(path.join(session.sourcePath, "local.txt"), "local\n", "utf8");
    let recovery = {};

    await assert.rejects(updateSessionWork({
      onProgress: async (progress) => {
        recovery = { ...recovery, ...progress };
        if (progress.stage === "mutating") {
          throw new Error("simulated restart");
        }
      },
      operationId: "recover-update",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), /simulated restart/u);

    let invalidations = 0;
    const recover = () => recoverSessionWorkUpdate({
      beforeSourceChange: async () => {
        assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), recovery.oldHead);
        invalidations += 1;
      },
      project: githubProject(root, fixture.remote),
      recovery,
      runCommand: commandRunner,
      session
    });
    const result = await recover();
    assert.equal(result.recovered, true);
    assert.equal(invalidations, 1);
    assert.equal(result.status, "updated");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), recovery.canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");

    // The same recovery again, as after a restart before its outcome was recorded, finds the result already applied:
    // it changes nothing, so it neither applies it again nor invalidates the workspace preparation again.
    const repeated = await recover();
    assert.equal(repeated.status, "updated");
    assert.equal(invalidations, 1);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), recovery.canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /local\.txt/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Update recovery refuses, changing nothing, to replace a local file Git ignores", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    let recovery = {};
    await assert.rejects(updateSessionWork({
      onProgress: async (progress) => {
        recovery = { ...recovery, ...progress };
        if (progress.stage === "mutating") throw new Error("simulated restart");
      },
      operationId: "recover-update-over-ignored-file",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), /simulated restart/u);
    // A local file Git ignores, where the saved version now has one: the checkpoint never captured it.
    await writeFile(path.join(session.sourcePath, ".git", "info", "exclude"), "remote.txt\n", "utf8");
    await writeFile(path.join(session.sourcePath, "remote.txt"), "my own copy\n", "utf8");

    await assert.rejects(recoverSessionWorkUpdate({
      project: githubProject(root, fixture.remote),
      recovery,
      runCommand: commandRunner,
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_update_ignored_file");
      assert.match(error.message, /remote\.txt/u);
      return true;
    });
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "my own copy\n");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), recovery.oldHead);
    assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "initial\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("local-source Update imports the clean project baseline as canonical authority", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const baseline = path.join(root, "baseline");
    await git(root, ["init", "--initial-branch=main", baseline]);
    await writeFile(path.join(baseline, "base.txt"), "initial\n", "utf8");
    await git(baseline, ["add", "base.txt"]);
    await git(baseline, ["commit", "-m", "initial"]);
    const baseCommit = await git(baseline, ["rev-parse", "HEAD"]);
    const source = path.join(root, "session-local");
    await git(root, ["clone", "--branch", "main", baseline, source]);
    await git(source, ["checkout", "-b", "vibe64/session-local"]);
    await writeFile(path.join(source, "local.txt"), "local\n", "utf8");
    await writeFile(path.join(baseline, "remote.txt"), "baseline\n", "utf8");
    await git(baseline, ["add", "remote.txt"]);
    await git(baseline, ["commit", "-m", "baseline advance"]);
    const canonicalCommit = await git(baseline, ["rev-parse", "HEAD"]);
    const project = {
      sourceRoot: baseline,
      repository: { defaultBranch: "main", mode: "local_source" }
    };
    const session = {
      metadata: {
        base_branch: "main",
        base_commit: baseCommit,
        branch: "vibe64/session-local",
        source_path: source
      },
      sessionId: "session-local",
      sourcePath: source
    };

    const result = await updateSessionWork({
      operationId: "local-update",
      project,
      runCommand: commandRunner,
      session
    });
    assert.equal(result.canonicalCommit, canonicalCommit);
    assert.equal(await git(source, ["rev-parse", "HEAD"]), canonicalCommit);
    assert.equal(await readFile(path.join(source, "remote.txt"), "utf8"), "baseline\n");
    assert.equal(await readFile(path.join(source, "local.txt"), "utf8"), "local\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save refuses canonical advances until explicit Update rebases the session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "remote.txt"), "remote\n", "utf8");
    await git(canonicalWriter, ["add", "remote.txt"]);
    await git(canonicalWriter, ["commit", "-m", "canonical advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await writeFile(path.join(session.sourcePath, "local.txt"), "local\n", "utf8");

    const project = githubProject(root, fixture.remote);
    await assert.rejects(saveSessionWork({
      operationId: "save-before-rebase",
      project,
      runCommand: commandRunner,
      session
    }), (error) => error.code === "vibe64_session_save_update_required");
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");

    const updated = await updateSessionWork({
      operationId: "rebase-before-save",
      project,
      runCommand: commandRunner,
      session
    });
    session.metadata.base_commit = updated.canonicalCommit;
    const result = await saveSessionWork({
      operationId: "save-1",
      project,
      runCommand: commandRunner,
      session
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, "saved");
    assert.equal(result.reconciled, true);
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.saveCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", `${result.saveCommit}^`]), canonicalCommit);
    assert.equal(
      await git(session.sourcePath, ["log", "-1", "--format=%s"]),
      "Improve tested project behavior"
    );
    assert.equal(await readFile(path.join(session.sourcePath, "remote.txt"), "utf8"), "remote\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.equal(await git(session.sourcePath, ["status", "--porcelain"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("an update check counts the files the newer saved versions change and names the branch they are on", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-files-"));
  try {
    const { fixture, session } = await sessionBehindSavedWork(root);
    const check = await checkSessionUpdates({
      operationId: "check-files",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(check.behind, 1);
    // shared.txt and remote.txt: what the newer version changes, not the session's own local.txt.
    assert.equal(check.incomingFileCount, 2);
    assert.equal(check.branch, "main");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save behind main refuses with how many newer saved versions, when and how many files, and names Update then Save", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-behind-"));
  try {
    const { canonicalCommit, fixture, session } = await sessionBehindSavedWork(root);
    const error = await saveSessionWork({
      operationId: "save-behind",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }).then(() => assert.fail("Save went ahead behind main"), (failure) => failure);
    assert.equal(error.code, "vibe64_session_save_update_required");
    assert.match(error.message, /^Main has 1 newer saved version \((just now|1 minute ago), 2 files\)\. Update this session to take it in \(your unsaved work stays\), then Save\.$/u);
    assert.doesNotMatch(error.message, /merge/iu);
    // The facts travel with the refusal, so each reader says them in its own clock and names the sessions Save recorded.
    assert.equal(error.details.newerSaved.behind, 1);
    assert.equal(error.details.newerSaved.branch, "main");
    assert.equal(error.details.newerSaved.incomingFileCount, 2);
    assert.deepEqual(error.details.newerSaved.incomingVersions.map(version => version.commit), [canonicalCommit]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("verified GitHub Saves refresh cold, warm, and stale mirrors only after remote verification", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-mirror-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    const requests = [];
    const token = "save-private-token";
    const runCommand = async (request) => {
      requests.push(request);
      return commandRunner(localGithub(request));
    };
    const save = async (operationId, filename) => {
      await writeFile(path.join(session.sourcePath, filename), `${operationId}\n`, "utf8");
      const requestOffset = requests.length;
      const result = await saveSessionWork({
        commandOptions: {
          gitAuthToken: token,
          gitTransport: "github-token"
        },
        operationId,
        project,
        runCommand,
        session
      });
      const operationRequests = requests.slice(requestOffset);
      const verificationIndex = operationRequests.findIndex((request) => (
        request.command === "git" && request.args?.[0] === "ls-remote"
      ));
      const refreshIndex = operationRequests.findIndex((request) => (
        request.command === "bash" && request.args?.includes("vibe64-github-mirror-refresh")
      ));
      assert.ok(verificationIndex >= 0);
      assert.ok(refreshIndex > verificationIndex);
      const refreshRequest = operationRequests[refreshIndex];
      assert.equal(refreshRequest.gitAuthToken, token);
      assert.equal(refreshRequest.gitTransport, "github-token");
      assert.ok(refreshRequest.args.includes(fixture.remote));
      assert.ok(refreshRequest.args.includes(project.githubMirrorPath));
      assert.equal(JSON.stringify(refreshRequest.args).includes(token), false);
      assert.equal(JSON.stringify(result).includes(token), false);
      assert.deepEqual(result.cacheMaintenance, {
        attempted: true,
        branch: "main",
        kind: "github_mirror",
        mirrorCommit: result.saveCommit,
        retryable: false,
        status: "current",
        verifiedCommit: result.saveCommit
      });
      assert.equal(
        await git(root, ["--git-dir", project.githubMirrorPath, "rev-parse", "refs/heads/main"]),
        result.saveCommit
      );
      assert.equal(
        await git(root, ["--git-dir", project.githubMirrorPath, "remote", "get-url", "origin"]),
        fixture.remote
      );
      session.metadata.base_commit = result.saveCommit;
      session.metadata.canonical_commit = result.saveCommit;
      return result;
    };

    const cold = await save("save-cold-mirror", "cold.txt");
    const warm = await save("save-warm-mirror", "warm.txt");
    assert.notEqual(cold.saveCommit, warm.saveCommit);

    const canonicalWriter = path.join(root, "external-canonical-writer");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "external.txt"), "external canonical advance\n", "utf8");
    await git(canonicalWriter, ["add", "external.txt"]);
    await git(canonicalWriter, ["commit", "-m", "external canonical advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const externalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    assert.equal(
      await git(root, ["--git-dir", project.githubMirrorPath, "rev-parse", "refs/heads/main"]),
      warm.saveCommit,
      "the mirror is stale before the next verified Save"
    );

    const updated = await updateSessionWork({
      operationId: "update-before-stale-mirror-save",
      project,
      runCommand,
      session
    });
    assert.equal(updated.canonicalCommit, externalCommit);
    session.metadata.base_commit = updated.canonicalCommit;
    session.metadata.canonical_commit = updated.canonicalCommit;
    const stale = await save("save-stale-mirror", "after-external.txt");
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), stale.saveCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", `${stale.saveCommit}^`]), externalCommit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a GitHub mirror failure remains a visible retryable warning after successful publication", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-mirror-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    const progress = [];
    let rejectedRefresh = false;
    await writeFile(path.join(session.sourcePath, "published-despite-cache.txt"), "saved\n", "utf8");

    const first = await saveSessionWork({
      onProgress: async (event) => {
        progress.push(event);
      },
      operationId: "save-cache-refresh-failure",
      project,
      runCommand: async (request) => {
        if (
          !rejectedRefresh &&
          request.command === "bash" &&
          request.args?.includes("vibe64-github-mirror-refresh")
        ) {
          rejectedRefresh = true;
          return {
            code: "vibe64_test_cache_refresh_failed",
            ok: false,
            stderr: "simulated disposable cache failure"
          };
        }
        return commandRunner(request);
      },
      session
    });

    assert.equal(first.status, "saved");
    assert.equal(first.reconciled, true);
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), first.saveCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), first.saveCommit);
    assert.equal(first.cacheMaintenance.status, "retryable");
    assert.equal(first.cacheMaintenance.retryable, true);
    assert.equal(first.cacheMaintenance.reason, "refresh_failed");
    assert.equal(first.cacheMaintenance.code, "vibe64_test_cache_refresh_failed");
    assert.match(first.cacheMaintenance.message, /work was saved/u);
    assert.equal(progress.at(-1).kind, "cache-warning");
    assert.equal(progress.at(-1).cacheMaintenance.status, "retryable");

    session.metadata.base_commit = first.saveCommit;
    session.metadata.canonical_commit = first.saveCommit;
    await writeFile(path.join(session.sourcePath, "cache-retry.txt"), "retry\n", "utf8");
    const retry = await saveSessionWork({
      operationId: "save-cache-refresh-retry",
      project,
      runCommand: commandRunner,
      session
    });
    assert.equal(retry.cacheMaintenance.status, "current");
    assert.equal(retry.cacheMaintenance.retryable, false);
    assert.equal(
      await git(root, ["--git-dir", project.githubMirrorPath, "rev-parse", "refs/heads/main"]),
      retry.saveCommit
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("GitHub Saves never refresh the mirror before a publish is accepted and verified", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-no-mirror-"));
  try {
    const runCase = async (name, operation) => {
      const caseRoot = path.join(root, name);
      await mkdir(caseRoot, { recursive: true });
      const fixture = await createRemoteFixture(caseRoot);
      const session = await sessionForRemote(caseRoot, fixture);
      const project = githubProject(caseRoot, fixture.remote);
      const requests = [];
      await operation({
        fixture,
        project,
        requests,
        runCommand: async (request) => {
          requests.push(request);
          return commandRunner(request);
        },
        session
      });
      assert.equal(
        requests.some((request) => (
          request.command === "bash" &&
          request.args?.includes("vibe64-github-mirror-refresh")
        )),
        false,
        name
      );
      await assert.rejects(access(project.githubMirrorPath), { code: "ENOENT" }, `${name}: no mirror was made`);
    };

    await runCase("no-changes", async ({ project, runCommand, session }) => {
      await assert.rejects(saveSessionWork({
        operationId: "save-no-changes",
        project,
        runCommand,
        session
      }), (error) => error.code === "vibe64_session_save_no_changes");
    });

    await runCase("canonical-conflict", async ({ fixture, project, runCommand, session }) => {
      const writer = path.join(path.dirname(fixture.remote), "conflict-writer");
      await git(path.dirname(fixture.remote), ["clone", "--branch", "main", fixture.remote, writer]);
      await writeFile(path.join(writer, "shared.txt"), "canonical conflict\n", "utf8");
      await git(writer, ["add", "shared.txt"]);
      await git(writer, ["commit", "-m", "canonical conflict"]);
      await git(writer, ["push", "origin", "main"]);
      await writeFile(path.join(session.sourcePath, "shared.txt"), "session conflict\n", "utf8");
      await assert.rejects(saveSessionWork({
        operationId: "save-canonical-conflict",
        project,
        runCommand,
        session
      }), (error) => error.code === "vibe64_session_save_update_required");
    });

    await runCase("push-rejected", async ({ project, requests, session }) => {
      await writeFile(path.join(session.sourcePath, "push-rejected.txt"), "local\n", "utf8");
      await assert.rejects(saveSessionWork({
        operationId: "save-push-rejected",
        project,
        runCommand: async (request) => {
          requests.push(request);
          if (request.command === "git" && request.args?.[0] === "push") {
            return {
              code: "vibe64_test_push_rejected",
              ok: false,
              stderr: "simulated push rejection"
            };
          }
          return commandRunner(request);
        },
        session
      }), (error) => error.code === "vibe64_test_push_rejected");
    });

    await runCase("verification-mismatch", async ({ fixture, project, requests, session }) => {
      let pushed = false;
      await writeFile(path.join(session.sourcePath, "verification-mismatch.txt"), "local\n", "utf8");
      await assert.rejects(saveSessionWork({
        operationId: "save-verification-mismatch",
        project,
        runCommand: async (request) => {
          requests.push(request);
          if (request.command === "git" && request.args?.[0] === "push") {
            const result = await commandRunner(request);
            pushed = result.ok === true;
            return result;
          }
          if (pushed && request.command === "git" && request.args?.[0] === "ls-remote") {
            return {
              ok: true,
              stdout: `${fixture.baseCommit}\trefs/heads/main\n`
            };
          }
          return commandRunner(request);
        },
        session
      }), (error) => error.code === "vibe64_session_save_verification_failed");
      assert.equal(pushed, true);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("GitHub PR-required push rejection preserves session work and distinguishes other branch rules", async () => {
  for (const [reason, expectedCode] of [
    ["remote: error: GH006: Protected branch update failed.\nremote: Changes must be made through a pull request.", "vibe64_pull_request_required"],
    ["remote: error: GH013: Repository rule violations found.\nremote: - Changes must be made through a pull request.", "vibe64_pull_request_required"],
    ["remote: error: GH013: Repository rule violations found.\nremote: - Commits must have verified signatures.", "git_failed"]
  ]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-pr-required-"));
    try {
      const fixture = await createRemoteFixture(root);
      const session = await sessionForRemote(root, fixture);
      const project = githubProject(root, fixture.remote);
      await writeFile(path.join(session.sourcePath, "shared.txt"), "keep my changes\n");
      await writeFile(path.join(session.sourcePath, "new.txt"), "keep my new file\n");
      const before = await git(session.sourcePath, ["status", "--porcelain"]);
      let pushes = 0;
      await assert.rejects(saveSessionWork({
        operationId: "save-pr-required", project, session,
        runCommand: async request => {
          if (request.command === "git" && request.args?.[0] === "push") {
            pushes++;
            return { ok: false, code: "git_failed", stderr: reason };
          }
          return commandRunner(request);
        }
      }), error => {
        assert.equal(error.code, expectedCode);
        assert.ok(error.message.includes(reason), "retain GitHub's actual rejection");
        if (expectedCode === "vibe64_pull_request_required") assert.match(error.message, /Your work remains in this session/u);
        return true;
      });
      assert.equal(pushes, 1);
      assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), fixture.baseCommit);
      assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
      assert.equal(await git(session.sourcePath, ["status", "--porcelain"]), before);
      assert.equal(await readFile(path.join(session.sourcePath, "shared.txt"), "utf8"), "keep my changes\n");
      assert.equal(await readFile(path.join(session.sourcePath, "new.txt"), "utf8"), "keep my new file\n");
      if (expectedCode === "vibe64_pull_request_required") {
        session.metadata.github_pull_request = JSON.stringify({ number: null, title: "Recover rejected Save", body: "", url: "",
          baseRepository: "example/project", baseBranch: "main", headRepository: "example/project",
          headBranch: "vibe64/recovered", headCommit: fixture.baseCommit });
        const runCommand = request => commandRunner({ ...request,
          args: request.args.map(arg => arg === "https://github.com/example/project.git" ? fixture.remote : arg) });
        await prepareSessionPullRequestBranch({ project, session, runCommand });
        const saved = await saveSessionWork({ project, session, runCommand, operationId: "save-to-pr" });
        assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), fixture.baseCommit);
        assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/vibe64/recovered"]), saved.saveCommit);
        assert.equal(await git(fixture.remote, ["show", "vibe64/recovered:shared.txt"]), "keep my changes");
        assert.equal(await git(fixture.remote, ["show", "vibe64/recovered:new.txt"]), "keep my new file");
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }
});

test("a second Save also requires explicit Update after a later canonical advance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "first.txt"), "first\n", "utf8");
    const first = await saveSessionWork({
      operationId: "save-first",
      project,
      runCommand: commandRunner,
      session
    });
    session.metadata.base_commit = first.saveCommit;

    const canonicalWriter = path.join(root, "canonical-writer-second");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "canonical-second.txt"), "canonical\n", "utf8");
    await git(canonicalWriter, ["add", "canonical-second.txt"]);
    await git(canonicalWriter, ["commit", "-m", "later canonical advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalSecond = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await writeFile(path.join(session.sourcePath, "second.txt"), "second\n", "utf8");

    await assert.rejects(saveSessionWork({
      operationId: "save-second-before-rebase",
      project,
      runCommand: commandRunner,
      session
    }), (error) => error.code === "vibe64_session_save_update_required");

    const updated = await updateSessionWork({
      operationId: "rebase-second-save",
      project,
      runCommand: commandRunner,
      session
    });
    session.metadata.base_commit = updated.canonicalCommit;
    const second = await saveSessionWork({
      operationId: "save-second",
      project,
      runCommand: commandRunner,
      session
    });

    assert.equal(second.status, "saved");
    assert.equal(await git(session.sourcePath, ["rev-parse", `${second.saveCommit}^`]), canonicalSecond);
    assert.equal(await readFile(path.join(session.sourcePath, "first.txt"), "utf8"), "first\n");
    assert.equal(await readFile(path.join(session.sourcePath, "second.txt"), "utf8"), "second\n");
    assert.equal(await readFile(path.join(session.sourcePath, "canonical-second.txt"), "utf8"), "canonical\n");
    assert.equal(await git(session.sourcePath, ["status", "--porcelain"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("concurrent GitHub Saves serialize, then the losing session updates and saves with an exact mirror", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-concurrent-"));
  try {
    const fixture = await createRemoteFixture(root);
    const firstSession = await sessionForRemote(root, fixture, "session-first");
    const secondSession = await sessionForRemote(root, fixture, "session-second");
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(firstSession.sourcePath, "first-session.txt"), "first\n", "utf8");
    await writeFile(path.join(secondSession.sourcePath, "second-session.txt"), "second\n", "utf8");
    let releasePrevious = Promise.resolve();
    const runProjectSourceExclusive = async (operation) => {
      const previous = releasePrevious;
      let release;
      releasePrevious = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    };

    const attempts = await Promise.allSettled([
      saveSessionWork({
        operationId: "concurrent-save-first",
        project,
        runCommand: commandRunner,
        runProjectSourceExclusive,
        session: firstSession
      }),
      saveSessionWork({
        operationId: "concurrent-save-second",
        project,
        runCommand: commandRunner,
        runProjectSourceExclusive,
        session: secondSession
      })
    ]);
    const successes = attempts.filter((attempt) => attempt.status === "fulfilled");
    const failures = attempts.filter((attempt) => attempt.status === "rejected");
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason.code, "vibe64_session_save_update_required");
    const firstPublished = successes[0].value;
    assert.equal(firstPublished.cacheMaintenance.status, "current");
    assert.equal(
      await git(root, ["--git-dir", project.githubMirrorPath, "rev-parse", "refs/heads/main"]),
      firstPublished.saveCommit
    );

    const losingSession = attempts[0].status === "rejected" ? firstSession : secondSession;
    const updated = await updateSessionWork({
      operationId: "update-concurrent-loser",
      project,
      runCommand: commandRunner,
      runProjectSourceExclusive,
      session: losingSession
    });
    losingSession.metadata.base_commit = updated.canonicalCommit;
    losingSession.metadata.canonical_commit = updated.canonicalCommit;
    const secondPublished = await saveSessionWork({
      operationId: "save-concurrent-loser-after-update",
      project,
      runCommand: commandRunner,
      runProjectSourceExclusive,
      session: losingSession
    });
    assert.equal(secondPublished.cacheMaintenance.status, "current");
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), secondPublished.saveCommit);
    assert.equal(
      await git(root, ["--git-dir", project.githubMirrorPath, "rev-parse", "refs/heads/main"]),
      secondPublished.saveCommit
    );
    assert.equal(await git(losingSession.sourcePath, ["show", "HEAD:first-session.txt"]), "first");
    assert.equal(await git(losingSession.sourcePath, ["show", "HEAD:second-session.txt"]), "second");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save advances the session baseline while preserving work added during publication", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "saved.txt"), "saved\n", "utf8");
    let changedDuringSave = false;

    const result = await saveSessionWork({
      onProgress: async ({ stage }) => {
        if (stage === "prepared" && !changedDuringSave) {
          changedDuringSave = true;
          await writeFile(path.join(session.sourcePath, "late.txt"), "late\n", "utf8");
        }
      },
      operationId: "save-concurrent-worktree",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(result.status, "saved");
    assert.equal(result.reconciled, true);
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    // The published Save holds the work captured before publication, and not the file written during it.
    assert.equal(await git(fixture.remote, ["show", "main:saved.txt"]), "saved");
    await assert.rejects(git(fixture.remote, ["show", "main:late.txt"]), /path 'late\.txt' does not exist in 'main'/u);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.saveCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "late.txt"), "utf8"), "late\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /late\.txt/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

/** Save of authored work whose regenerated Genesis artifact differs from the session's copy. */
function saveWithRegeneratedArtifact(root, fixture, session, onProgress) {
  return saveSessionWork({
    derivedArtifactPaths: [".genesis/machine-city.json"],
    onProgress,
    operationId: "save-regenerated-artifact",
    project: githubProject(root, fixture.remote),
    refreshDerivedArtifacts: async ({ projectRoot }) => {
      await mkdir(path.join(projectRoot, ".genesis"), { recursive: true });
      await writeFile(path.join(projectRoot, ".genesis", "machine-city.json"), "{\"regenerated\":true}\n", "utf8");
    },
    runCommand: commandRunner,
    session
  });
}

async function sessionWithArtifact(root) {
  const fixture = await createRemoteFixture(root);
  const session = await sessionForRemote(root, fixture);
  await mkdir(path.join(session.sourcePath, ".genesis"), { recursive: true });
  await writeFile(path.join(session.sourcePath, "authored.txt"), "authored\n", "utf8");
  await writeFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "{\"session\":true}\n", "utf8");
  return { fixture, session };
}

test("Save moves the session onto its regenerated files while keeping a file the AI wrote meanwhile", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const { fixture, session } = await sessionWithArtifact(root);
    const result = await saveWithRegeneratedArtifact(root, fixture, session, async ({ stage }) => {
      if (stage === "prepared") await writeFile(path.join(session.sourcePath, "authored.txt"), "edited during Save\n", "utf8");
    });
    assert.equal(result.status, "saved");
    assert.equal(result.reconciled, true);
    assert.equal(result.unsavedPathCount, 1);
    assert.deepEqual(result.refreshedPaths, [".genesis/machine-city.json"]);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.saveCommit);
    assert.equal(await git(fixture.remote, ["show", "main:authored.txt"]), "authored");
    assert.equal(await readFile(path.join(session.sourcePath, "authored.txt"), "utf8"), "edited during Save\n");
    assert.equal(await readFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "utf8"), "{\"regenerated\":true}\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save keeps a file the AI wrote that Save itself changes as unsaved work, and a later Update has nothing to merge", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const { fixture, session } = await sessionWithArtifact(root);
    const aiCopy = "{\"written by the AI\":true}\n";
    const result = await saveWithRegeneratedArtifact(root, fixture, session, async ({ stage }) => {
      if (stage !== "prepared") return;
      await writeFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), aiCopy, "utf8");
      await writeFile(path.join(session.sourcePath, "authored.txt"), "edited during Save\n", "utf8");
    });
    assert.equal(result.status, "saved");
    assert.equal(result.reconciled, true);
    assert.equal(result.unsavedPathCount, 2);
    assert.deepEqual(result.refreshedPaths, []);
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.saveCommit);
    assert.equal(await readFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "utf8"), aiCopy);
    assert.equal(await readFile(path.join(session.sourcePath, "authored.txt"), "utf8"), "edited during Save\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
    assert.equal(await git(session.sourcePath, ["diff", "--name-only"]), ".genesis/machine-city.json\nauthored.txt");
    const update = await updateSessionWork({
      operationId: "update-after-save-with-ai-writes",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session: { ...session, metadata: { ...session.metadata, base_commit: result.saveCommit, canonical_commit: result.saveCommit } }
    });
    assert.equal(update.status, "already_current");
    assert.equal(await readFile(path.join(session.sourcePath, "authored.txt"), "utf8"), "edited during Save\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save keeps a file the AI deleted that Save itself regenerates deleted", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const { fixture, session } = await sessionWithArtifact(root);
    const artifact = path.join(session.sourcePath, ".genesis", "machine-city.json");
    const result = await saveWithRegeneratedArtifact(root, fixture, session, async ({ stage }) => {
      if (stage === "prepared") await rm(artifact);
    });
    assert.equal(result.status, "saved");
    assert.equal(result.reconciled, true);
    assert.equal(result.unsavedPathCount, 1);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), result.saveCommit);
    await assert.rejects(readFile(artifact, "utf8"), { code: "ENOENT" });
    assert.equal(await readFile(path.join(session.sourcePath, "authored.txt"), "utf8"), "authored\n");
    assert.equal(await git(session.sourcePath, ["diff", "--cached", "--name-only"]), "");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed-Git Save uses the guarded canonical push and preserves its backup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  // A host's system Git config may turn every repository's hooks off: the canonical repository's guard still runs.
  try {
    await withSystemGitConfigWithoutHooks(root, async () => {
      const requests = [];
      const fixture = await createRemoteFixture(root);
      const canonicalRepositoryPath = path.join(root, "canonical-repository", "repository.git");
      await runScript(canonicalRepositoryInitializeScript({
        defaultBranch: "main",
        repositoryPath: canonicalRepositoryPath
      }), root);
      await runScript(canonicalRepositoryInstallRefScript({
        repositoryPath: canonicalRepositoryPath,
        sourceRef: "refs/heads/main",
        sourceRepository: fixture.seed,
        targetRef: "refs/heads/main"
      }), root);
      const session = await sessionForRemote(root, {
        ...fixture,
        remote: canonicalRepositoryPath
      }, "managed-session");
      await writeFile(path.join(session.sourcePath, "managed.txt"), "managed\n", "utf8");

      const result = await saveSessionWork({
        operationId: "save-managed",
        project: managedGitProject(root, canonicalRepositoryPath),
        runCommand: async (request) => {
          requests.push(request);
          return commandRunner(request);
        },
        session
      });

      assert.equal(result.mode, "managed_git");
      assert.equal(result.status, "saved");
      assert.deepEqual(result.cacheMaintenance, {
        attempted: false,
        kind: "none",
        retryable: false,
        status: "not_applicable"
      });
      assert.equal(requests.some((request) => request.command === "bash"), false);
      assert.equal(
        await git(root, ["--git-dir", canonicalRepositoryPath, "rev-parse", "refs/heads/main"]),
        result.saveCommit
      );
      assert.equal(
        await git(root, [
          "--git-dir",
          canonicalRepositoryBackupPath(canonicalRepositoryPath),
          "for-each-ref",
          "--format=%(objectname)",
          "refs/vibe64/backups/heads/main"
        ]),
        fixture.baseCommit
      );
      assert.equal(await readFile(path.join(session.sourcePath, "managed.txt"), "utf8"), "managed\n");
      assert.equal(await git(session.sourcePath, ["status", "--porcelain"]), "");
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed-Git Update reads the guarded canonical authority without publishing session work", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-update-"));
  try {
    const fixture = await createRemoteFixture(root);
    const canonicalRepositoryPath = path.join(root, "canonical-repository", "repository.git");
    await runScript(canonicalRepositoryInitializeScript({
      defaultBranch: "main",
      repositoryPath: canonicalRepositoryPath
    }), root);
    await runScript(canonicalRepositoryInstallRefScript({
      repositoryPath: canonicalRepositoryPath,
      sourceRef: "refs/heads/main",
      sourceRepository: fixture.seed,
      targetRef: "refs/heads/main"
    }), root);
    const session = await sessionForRemote(root, {
      ...fixture,
      remote: canonicalRepositoryPath
    }, "managed-update");
    await writeFile(path.join(session.sourcePath, "local.txt"), "local\n", "utf8");

    await writeFile(path.join(fixture.seed, "canonical.txt"), "canonical\n", "utf8");
    await git(fixture.seed, ["add", "canonical.txt"]);
    await git(fixture.seed, ["commit", "-m", "managed canonical advance"]);
    await git(fixture.seed, ["remote", "add", "canonical", canonicalRepositoryPath]);
    await git(fixture.seed, [
      "push",
      "--push-option=vibe64-atomic",
      "canonical",
      "HEAD:refs/heads/main"
    ]);
    const canonicalCommit = await git(fixture.seed, ["rev-parse", "HEAD"]);

    const result = await updateSessionWork({
      operationId: "managed-update",
      project: managedGitProject(root, canonicalRepositoryPath),
      runCommand: commandRunner,
      session
    });

    assert.equal(result.mode, "managed_git");
    assert.equal(result.canonicalCommit, canonicalCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), canonicalCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "canonical.txt"), "utf8"), "canonical\n");
    assert.equal(await readFile(path.join(session.sourcePath, "local.txt"), "utf8"), "local\n");
    assert.match(await git(session.sourcePath, ["status", "--porcelain"]), /local\.txt/u);
    assert.equal(
      await git(root, ["--git-dir", canonicalRepositoryPath, "rev-parse", "refs/heads/main"]),
      canonicalCommit,
      "Update must not publish session work"
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save does not inspect sibling work before canonical publication", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const sibling = await sessionForRemote(root, fixture, "session-2");
    await writeFile(path.join(session.sourcePath, "shared.txt"), "current\n", "utf8");
    await writeFile(path.join(sibling.sourcePath, "shared.txt"), "sibling\n", "utf8");
    const requests = [];

    const project = githubProject(root, fixture.remote);
    const result = await saveSessionWork({
      operationId: "save-without-sibling-scan",
      project,
      runCommand: async (request) => {
        requests.push(request);
        return commandRunner(request);
      },
      session
    });

    assert.equal(result.status, "saved");
    // No command Save starts runs in, may reach, names or is handed the sibling's source.
    const siblingRoot = path.resolve(sibling.sourcePath);
    const atOrBelowSibling = (candidate) => {
      const relative = path.relative(siblingRoot, path.resolve(String(candidate || ".")));
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    };
    assert.ok(requests.length > 0);
    for (const request of requests) {
      assert.equal(atOrBelowSibling(request.cwd), false, `cwd ${request.cwd}`);
      assert.deepEqual((request.allowedRoots || []).filter(atOrBelowSibling), [], "allowedRoots");
      assert.deepEqual((request.gitSafeDirectories || []).filter(atOrBelowSibling), [], "gitSafeDirectories");
      assert.equal([...(request.args || []), String(request.input ?? "")].some((value) => String(value).includes(siblingRoot)), false,
        `${request.command} ${(request.args || []).join(" ")}`);
    }
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    assert.equal(await readFile(path.join(sibling.sourcePath, "shared.txt"), "utf8"), "sibling\n");
    assert.equal(
      await git(session.sourcePath, ["for-each-ref", "--format=%(refname)", "refs/vibe64/save"]),
      ""
    );
    assert.equal(
      await git(sibling.sourcePath, ["for-each-ref", "--format=%(refname)", "refs/vibe64/save"]),
      ""
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save regenerates Genesis-derived artifacts from captured authored work", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await mkdir(path.join(session.sourcePath, ".genesis"), { recursive: true });
    await writeFile(path.join(session.sourcePath, "authored.txt"), "authored\n", "utf8");
    await writeFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "{\"session\":true}\n", "utf8");
    const project = githubProject(root, fixture.remote);

    const result = await saveSessionWork({
      derivedArtifactPaths: [".genesis/machine-city.json", ".genesis/program-city.json"],
      operationId: "save-derived-artifact",
      project,
      refreshDerivedArtifacts: async ({ projectRoot }) => {
        await mkdir(path.join(projectRoot, ".genesis"), { recursive: true });
        const authored = await readFile(path.join(projectRoot, "authored.txt"), "utf8");
        await writeFile(
          path.join(projectRoot, ".genesis", "machine-city.json"),
          JSON.stringify({ authored: authored.trim() }) + "\n",
          "utf8"
        );
        await writeFile(
          path.join(projectRoot, ".genesis", "program-city.json"),
          JSON.stringify({ authored: authored.trim() }) + "\n",
          "utf8"
        );
      },
      runCommand: commandRunner,
      session
    });

    assert.equal(result.status, "saved");
    assert.deepEqual(result.changedPaths, ["authored.txt"]);
    assert.equal(
      await git(fixture.remote, ["show", "main:.genesis/machine-city.json"]),
      '{"authored":"authored"}'
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Genesis failing to regenerate the derived artifacts never stops a Save", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await mkdir(path.join(session.sourcePath, ".genesis"), { recursive: true });
    await writeFile(path.join(session.sourcePath, "authored.txt"), "important\n", "utf8");
    await writeFile(path.join(session.sourcePath, ".genesis", "machine-city.json"), "{\"session\":true}\n", "utf8");

    const result = await saveSessionWork({
      derivedArtifactPaths: [".genesis/machine-city.json", ".genesis/program-city.json"],
      operationId: "save-derived-refresh-failure",
      project: githubProject(root, fixture.remote),
      refreshDerivedArtifacts: async () => {
        throw Object.assign(new TypeError("Cannot read properties of undefined (reading 'nodes')"), { code: "GENESIS_BROKEN" });
      },
      runCommand: commandRunner,
      session
    });

    assert.equal(result.status, "saved");
    assert.deepEqual(result.changedPaths, ["authored.txt"]);
    assert.deepEqual(result.derivedArtifactsKept, {
      code: "GENESIS_BROKEN",
      message: "Cannot read properties of undefined (reading 'nodes')"
    });
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), result.saveCommit);
    assert.equal(await git(fixture.remote, ["show", "main:authored.txt"]), "important");
    // The Save keeps the project's derived artifacts as they were, never the session's unregenerated copy.
    await assert.rejects(
      git(fixture.remote, ["show", "main:.genesis/machine-city.json"]),
      /path '\.genesis\/machine-city\.json' does not exist in 'main'/u
    );
    assert.equal(await readFile(path.join(session.sourcePath, "authored.txt"), "utf8"), "important\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("work inspection trusts only the platform-verified canonical snapshot, not mutable tracking refs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "published.txt"), "published\n", "utf8");
    await git(session.sourcePath, ["add", "published.txt"]);
    await git(session.sourcePath, ["commit", "-m", "published work"]);
    await git(session.sourcePath, ["push", "origin", "HEAD:main"]);

    const publishedCommit = await git(session.sourcePath, ["rev-parse", "HEAD"]);
    await mkdir(path.join(session.sourcePath, "node_modules", "ignored-package"), { recursive: true });
    await writeFile(path.join(session.sourcePath, ".git", "info", "exclude"), "node_modules/\n", "utf8");
    await writeFile(path.join(session.sourcePath, "node_modules", "ignored-package", "index.js"), "ignored\n", "utf8");

    const beforeCheck = await inspectSessionWork({
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(beforeCheck.canonicalCommit, fixture.baseCommit);
    assert.equal(beforeCheck.unsaved, true);

    const checked = await checkSessionUpdates({
      operationId: "check-pulled-canonical",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(checked.behind, 0);
    assert.equal(checked.reconciled, true);
    assert.equal(checked.sessionCurrent, true);
    assert.equal(checked.updateAvailable, false);

    const inspected = await inspectSessionWork({
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(inspected.unsaved, false);
    assert.deepEqual(inspected.changedPaths, []);
    assert.equal(inspected.canonicalCommit, publishedCommit);
    assert.equal(inspected.changeBaseCommit, publishedCommit);
    assert.equal(inspected.sessionMatchesCanonical, true);

    const updated = await updateSessionWork({
      operationId: "update-pulled-canonical",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    assert.equal(updated.status, "already_current");
    assert.equal(updated.canonicalCommit, publishedCommit);
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), publishedCommit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save publishes only session-authored work after the session incorporates canonical updates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer-pulled");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "canonical.txt"), "canonical\n", "utf8");
    await git(canonicalWriter, ["add", "canonical.txt"]);
    await git(canonicalWriter, ["commit", "-m", "canonical update"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);

    await git(session.sourcePath, ["pull", "--ff-only", "origin", "main"]);
    await writeFile(path.join(session.sourcePath, "session-only.txt"), "session\n", "utf8");

    const result = await saveSessionWork({
      operationId: "save-after-pull",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(result.changeBaseCommit, canonicalCommit);
    assert.deepEqual(result.changedPaths, ["session-only.txt"]);
    assert.equal(await git(session.sourcePath, ["rev-parse", `${result.saveCommit}^`]), canonicalCommit);
    assert.equal(
      await git(session.sourcePath, ["diff-tree", "--no-commit-id", "--name-only", "-r", result.saveCommit]),
      "session-only.txt"
    );
    assert.equal(await readFile(path.join(session.sourcePath, "canonical.txt"), "utf8"), "canonical\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("work inspection reports a canonical advance as an update instead of local changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const canonicalWriter = path.join(root, "canonical-writer-observed");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "remote.txt"), "remote\n", "utf8");
    await git(canonicalWriter, ["add", "remote.txt"]);
    await git(canonicalWriter, ["commit", "-m", "remote advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await git(session.sourcePath, ["fetch", "origin", "main"]);

    await checkSessionUpdates({
      operationId: "check-observed-canonical",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    const inspected = await inspectSessionWork({
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(inspected.unsaved, false);
    assert.deepEqual(inspected.changedPaths, []);
    assert.equal(inspected.canonicalCommit, canonicalCommit);
    assert.equal(inspected.changeBaseCommit, fixture.baseCommit);
    assert.equal(inspected.behind, 1);
    assert.equal(inspected.updateAvailable, true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("work inspection does not resurrect saved work when canonical advances beyond the session head", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "already-saved.txt"), "saved\n", "utf8");
    await git(session.sourcePath, ["add", "already-saved.txt"]);
    await git(session.sourcePath, ["commit", "-m", "already saved"]);
    await git(session.sourcePath, ["push", "origin", "HEAD:main"]);
    const sessionHead = await git(session.sourcePath, ["rev-parse", "HEAD"]);

    const canonicalWriter = path.join(root, "canonical-writer-after-session");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "canonical-only.txt"), "canonical\n", "utf8");
    await git(canonicalWriter, ["add", "canonical-only.txt"]);
    await git(canonicalWriter, ["commit", "-m", "canonical advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    const canonicalCommit = await git(canonicalWriter, ["rev-parse", "HEAD"]);
    await git(session.sourcePath, ["fetch", "origin", "main"]);

    await checkSessionUpdates({
      operationId: "check-canonical-after-session",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    const inspected = await inspectSessionWork({
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(inspected.sessionHead, sessionHead);
    assert.equal(inspected.canonicalCommit, canonicalCommit);
    assert.equal(inspected.changeBaseCommit, sessionHead);
    assert.equal(inspected.unsaved, false);
    assert.deepEqual(inspected.changedPaths, []);
    assert.equal(inspected.behind, 1);
    assert.equal(inspected.updateAvailable, true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("work inspection reports only new session edits when canonical advances beyond the session head", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "already-saved.txt"), "saved\n", "utf8");
    await git(session.sourcePath, ["add", "already-saved.txt"]);
    await git(session.sourcePath, ["commit", "-m", "already saved"]);
    await git(session.sourcePath, ["push", "origin", "HEAD:main"]);
    const sessionHead = await git(session.sourcePath, ["rev-parse", "HEAD"]);

    const canonicalWriter = path.join(root, "canonical-writer-with-session-edit");
    await git(root, ["clone", "--branch", "main", fixture.remote, canonicalWriter]);
    await writeFile(path.join(canonicalWriter, "canonical-only.txt"), "canonical\n", "utf8");
    await git(canonicalWriter, ["add", "canonical-only.txt"]);
    await git(canonicalWriter, ["commit", "-m", "canonical advance"]);
    await git(canonicalWriter, ["push", "origin", "main"]);
    await git(session.sourcePath, ["fetch", "origin", "main"]);

    await checkSessionUpdates({
      operationId: "check-canonical-with-session-edit",
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });
    await writeFile(path.join(session.sourcePath, "session-only.txt"), "session\n", "utf8");

    const inspected = await inspectSessionWork({
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    });

    assert.equal(inspected.changeBaseCommit, sessionHead);
    assert.equal(inspected.unsaved, true);
    assert.deepEqual(inspected.changedPaths, ["session-only.txt"]);
    assert.equal(inspected.behind, 1);
    assert.equal(inspected.updateAvailable, true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("local-source Save advances the clean configured baseline", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const requests = [];
    const baseline = path.join(root, "baseline");
    await git(root, ["init", "--initial-branch=main", baseline]);
    await writeFile(path.join(baseline, "app.txt"), "initial\n", "utf8");
    await git(baseline, ["add", "app.txt"]);
    await git(baseline, ["commit", "-m", "initial"]);
    const baseCommit = await git(baseline, ["rev-parse", "HEAD"]);
    const source = path.join(root, "session-local");
    await git(root, ["clone", "--branch", "main", baseline, source]);
    await git(source, ["checkout", "-b", "vibe64/session-local"]);
    await writeFile(path.join(source, "app.txt"), "saved\n", "utf8");
    const session = {
      metadata: {
        base_branch: "main",
        base_commit: baseCommit,
        branch: "vibe64/session-local",
        source_path: source
      },
      sessionId: "session-local",
      sourcePath: source
    };
    const result = await saveSessionWork({
      operationId: "save-local",
      project: {
        sourceRoot: baseline,
        repository: {
          defaultBranch: "main",
          mode: "local_source"
        }
      },
      runCommand: async (request) => {
        requests.push(request);
        return commandRunner(request);
      },
      session
    });
    assert.equal(result.status, "saved");
    assert.deepEqual(result.cacheMaintenance, {
      attempted: false,
      kind: "none",
      retryable: false,
      status: "not_applicable"
    });
    assert.equal(requests.some((request) => request.command === "bash"), false);
    assert.equal(await git(baseline, ["rev-parse", "HEAD"]), result.saveCommit);
    assert.equal(await readFile(path.join(baseline, "app.txt"), "utf8"), "saved\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

for (const mode of ["local_source", "managed_git"]) {
  test(`${mode} Update and Save work in a created session without a local default branch`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-created-session-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const fixture = await createRemoteFixture(root);
    let project;
    let advance;
    let canonicalHead;
    if (mode === "local_source") {
      project = { repository: { defaultBranch: "main", mode }, repositoryMode: mode, sourceRoot: fixture.seed };
      advance = async () => git(fixture.seed, ["commit", "-m", "baseline advance"]);
      canonicalHead = () => git(fixture.seed, ["rev-parse", "refs/heads/main"]);
    } else {
      const canonicalRepositoryPath = path.join(root, "canonical-repository", "repository.git");
      await runScript(canonicalRepositoryInitializeScript({ defaultBranch: "main", repositoryPath: canonicalRepositoryPath }), root);
      await runScript(canonicalRepositoryInstallRefScript({ repositoryPath: canonicalRepositoryPath,
        sourceRef: "refs/heads/main", sourceRepository: fixture.seed, targetRef: "refs/heads/main" }), root);
      project = managedGitProject(root, canonicalRepositoryPath);
      advance = async () => {
        await git(fixture.seed, ["commit", "-m", "canonical advance"]);
        await git(fixture.seed, ["push", "--push-option=vibe64-atomic", canonicalRepositoryPath, "HEAD:refs/heads/main"]);
      };
      canonicalHead = () => git(root, ["--git-dir", canonicalRepositoryPath, "rev-parse", "refs/heads/main"]);
    }
    const metadata = {};
    const created = await createSessionSource({ env: process.env, project, runCommand: commandRunner,
      runtime: { projectContextRoot: root, projectSessionSourceRoot: path.join(root, "sessions") },
      session: { sessionId: "created" },
      store: { async mutateSession(_id, write) { return write(); },
        async writeMetadataValue(_id, name, value) { metadata[name] = value; } } });
    const session = { metadata, sessionId: "created", sourcePath: created.sourcePath };
    const branches = () => git(created.sourcePath, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
    assert.equal(metadata.source_default_branch_local, "removed");
    assert.equal(await branches(), "refs/heads/vibe64/created");

    await writeFile(path.join(created.sourcePath, "session.txt"), "session work\n", "utf8");
    await writeFile(path.join(fixture.seed, "canonical.txt"), "canonical\n", "utf8");
    await git(fixture.seed, ["add", "canonical.txt"]);
    await advance();
    const advanced = await canonicalHead();
    assert.equal((await checkSessionUpdates({ operationId: "created-check", project, runCommand: commandRunner, session })).updateAvailable, true);
    const updated = await updateSessionWork({ operationId: "created-update", project, runCommand: commandRunner, session });
    assert.equal(updated.canonicalCommit, advanced);
    metadata.base_commit = metadata.canonical_commit = updated.canonicalCommit;
    const saved = await saveSessionWork({ operationId: "created-save", project, runCommand: commandRunner, session });

    assert.equal(saved.status, "saved");
    assert.equal(await canonicalHead(), saved.saveCommit);
    assert.equal(await git(created.sourcePath, ["rev-parse", `${saved.saveCommit}^`]), advanced);
    assert.equal(await git(created.sourcePath, ["show", `${saved.saveCommit}:session.txt`]), "session work");
    assert.equal(await branches(), "refs/heads/vibe64/created", "Update and Save never recreate the default branch");
  });
}

test("local-source Save rejects a baseline checked out on the wrong branch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const baseline = path.join(root, "baseline");
    await git(root, ["init", "--initial-branch=main", baseline]);
    await writeFile(path.join(baseline, "app.txt"), "initial\n", "utf8");
    await git(baseline, ["add", "app.txt"]);
    await git(baseline, ["commit", "-m", "initial"]);
    const baseCommit = await git(baseline, ["rev-parse", "HEAD"]);
    await git(baseline, ["checkout", "-b", "other"]);
    const source = path.join(root, "session-local");
    await git(root, ["clone", baseline, source]);
    await git(source, ["checkout", "-b", "vibe64/session-local", baseCommit]);
    await writeFile(path.join(source, "app.txt"), "session\n", "utf8");

    await assert.rejects(saveSessionWork({
      operationId: "save-local-wrong-branch",
      project: {
        sourceRoot: baseline,
        repository: {
          defaultBranch: "main",
          mode: "local_source"
        }
      },
      runCommand: commandRunner,
      session: {
        metadata: {
          base_branch: "main",
          base_commit: baseCommit,
          source_path: source
        },
        sessionId: "session-local",
        sourcePath: source
      }
    }), (error) => error.code === "vibe64_session_save_local_branch_mismatch");
    assert.equal(await git(baseline, ["rev-parse", "HEAD"]), baseCommit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("local-source interrupted Save recovery verifies the clean baseline before reconciling", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const baseline = path.join(root, "baseline");
    await git(root, ["init", "--initial-branch=main", baseline]);
    await writeFile(path.join(baseline, "app.txt"), "initial\n", "utf8");
    await git(baseline, ["add", "app.txt"]);
    await git(baseline, ["commit", "-m", "initial"]);
    const baseCommit = await git(baseline, ["rev-parse", "HEAD"]);
    const source = path.join(root, "session-local");
    await git(root, ["clone", "--branch", "main", baseline, source]);
    await git(source, ["checkout", "-b", "vibe64/session-local"]);
    await writeFile(path.join(source, "app.txt"), "saved\n", "utf8");
    const session = {
      metadata: {
        base_branch: "main",
        base_commit: baseCommit,
        branch: "vibe64/session-local",
        source_path: source
      },
      sessionId: "session-local",
      sourcePath: source
    };
    const project = {
      sourceRoot: baseline,
      repository: {
        defaultBranch: "main",
        mode: "local_source"
      }
    };
    let recovery = {};
    await assert.rejects(saveSessionWork({
      onProgress: async (progress) => {
        recovery = { ...recovery, ...progress };
        if (progress.stage === "published") {
          throw new Error("simulated service restart");
        }
      },
      operationId: "save-local-recovery",
      project,
      runCommand: commandRunner,
      session
    }), /simulated service restart/u);

    const result = await recoverSessionWorkSave({
      project,
      recovery,
      runCommand: commandRunner,
      session
    });

    assert.equal(result.recovered, true);
    assert.equal(result.reconciled, true);
    assert.equal(await git(baseline, ["status", "--porcelain"]), "");
    assert.equal(await git(baseline, ["rev-parse", "HEAD"]), recovery.proposedCommit);
    assert.equal(await git(source, ["rev-parse", "HEAD"]), recovery.proposedCommit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("restart recovery recognizes a transaction that already reconciled before its result was stored", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-recovery-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "reconciled.txt"), "reconciled\n", "utf8");
    const saved = await saveSessionWork({
      deferCacheMaintenance: true,
      operationId: "save-recover-reconciled",
      project,
      runCommand: commandRunner,
      session
    });

    const recovered = await recoverSessionWorkSave({
      project,
      recovery: {
        operationId: "save-recover-reconciled"
      },
      runCommand: commandRunner,
      session
    });

    assert.equal(recovered.reconciled, true);
    assert.equal(recovered.saveCommit, saved.saveCommit);
    assert.equal(recovered.status, "saved");
    assert.equal(await git(session.sourcePath, ["status", "--porcelain"]), "");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), saved.saveCommit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Save recovery verifies published authority and reconciles without republishing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "recovered.txt"), "recovered\n", "utf8");
    let recovery = {};
    await assert.rejects(saveSessionWork({
      operationId: "save-recover-published",
      onProgress: async (progress) => {
        recovery = { ...recovery, ...progress };
        if (progress.stage === "published") {
          throw new Error("simulated service restart");
        }
      },
      project,
      runCommand: commandRunner,
      session
    }), /simulated service restart/u);
    const publishedCommit = await git(fixture.remote, ["rev-parse", "refs/heads/main"]);
    assert.equal(publishedCommit, recovery.proposedCommit);
    assert.notEqual(await git(session.sourcePath, ["rev-parse", "HEAD"]), publishedCommit);

    const result = await recoverSessionWorkSave({
      project,
      recovery: {
        operationId: "save-recover-published"
      },
      runCommand: commandRunner,
      session
    });

    assert.equal(result.recovered, true);
    assert.equal(result.reconciled, true);
    assert.equal(result.saveCommit, publishedCommit);
    assert.equal(result.cacheMaintenance.status, "current");
    assert.equal(result.cacheMaintenance.mirrorCommit, publishedCommit);
    assert.equal(
      await git(root, ["--git-dir", project.githubMirrorPath, "rev-parse", "refs/heads/main"]),
      publishedCommit
    );
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), publishedCommit);
    assert.equal(await readFile(path.join(session.sourcePath, "recovered.txt"), "utf8"), "recovered\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Save recovery records a published Save that newer saved work already builds on, without publishing again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "recovered.txt"), "recovered\n", "utf8");
    let recovery = {};
    await assert.rejects(saveSessionWork({
      operationId: "save-recover-built-on",
      onProgress: async (progress) => {
        recovery = { ...recovery, ...progress };
        if (progress.stage === "published") {
          throw new Error("simulated service restart");
        }
      },
      project,
      runCommand: commandRunner,
      session
    }), /simulated service restart/u);
    const publishedCommit = await git(fixture.remote, ["rev-parse", "refs/heads/main"]);
    assert.equal(publishedCommit, recovery.proposedCommit);
    // Another session updates onto the published Save and saves on top of it before this recovery runs.
    const other = path.join(root, "other-writer");
    await git(root, ["clone", "--branch", "main", fixture.remote, other]);
    await writeFile(path.join(other, "newer.txt"), "newer\n", "utf8");
    await git(other, ["add", "newer.txt"]);
    await git(other, ["commit", "-m", "Newer saved work"]);
    await git(other, ["push", "origin", "main"]);
    const newerCommit = await git(other, ["rev-parse", "HEAD"]);

    const result = await recoverSessionWorkSave({ project, recovery: { operationId: "save-recover-built-on" }, runCommand: commandRunner, session });

    assert.equal(result.recovered, true);
    assert.equal(result.reconciled, true);
    assert.equal(result.saveCommit, publishedCommit, "the Save is recorded as the commit it published");
    assert.equal(result.authorityCommit, newerCommit);
    assert.equal(result.cacheMaintenance.status, "current");
    assert.equal(result.cacheMaintenance.mirrorCommit, newerCommit);
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), newerCommit, "nothing was published again");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), publishedCommit, "the newer work is left to Update");
    assert.equal(await readFile(path.join(session.sourcePath, "recovered.txt"), "utf8"), "recovered\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Save recovery refuses saved history that no longer holds its published commit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "recovered.txt"), "recovered\n", "utf8");
    await assert.rejects(saveSessionWork({
      operationId: "save-recover-rewritten",
      onProgress: async (progress) => {
        if (progress.stage === "published") throw new Error("simulated service restart");
      },
      project,
      runCommand: commandRunner,
      session
    }), /simulated service restart/u);
    // Someone force-pushes other work over the published Save.
    await writeFile(path.join(fixture.seed, "other.txt"), "other\n", "utf8");
    await git(fixture.seed, ["add", "other.txt"]);
    await git(fixture.seed, ["commit", "-m", "Other work"]);
    await git(fixture.seed, ["push", "--force", "origin", "main"]);

    await assert.rejects(
      recoverSessionWorkSave({ project, recovery: { operationId: "save-recover-rewritten" }, runCommand: commandRunner, session }),
      { code: "vibe64_session_save_recovery_history_advanced" }
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Save recovery leaves the session on a commit made in it since that Save", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    await writeFile(path.join(session.sourcePath, "recovered.txt"), "recovered\n", "utf8");
    let recovery = {};
    await assert.rejects(saveSessionWork({
      operationId: "save-recover-moved-head",
      onProgress: async (progress) => {
        recovery = { ...recovery, ...progress };
        if (progress.stage === "published") {
          throw new Error("simulated service restart");
        }
      },
      project,
      runCommand: commandRunner,
      session
    }), /simulated service restart/u);
    // The session's AI commits before the recovery runs.
    await writeFile(path.join(session.sourcePath, "later.txt"), "later\n", "utf8");
    await git(session.sourcePath, ["add", "later.txt"]);
    await git(session.sourcePath, ["commit", "-m", "Later work"]);
    const later = await git(session.sourcePath, ["rev-parse", "HEAD"]);

    const result = await recoverSessionWorkSave({ project, recovery, runCommand: commandRunner, session });

    assert.equal(result.recovered, true);
    assert.equal(result.reconciled, false);
    assert.equal(result.status, "published_needs_reconcile");
    assert.equal(await git(session.sourcePath, ["rev-parse", "HEAD"]), later, "the commit made since the Save stays");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("interrupted Save recovery never republishes when authority is still unchanged", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    await writeFile(path.join(session.sourcePath, "not-published.txt"), "local\n", "utf8");
    await assert.rejects(saveSessionWork({
      operationId: "save-recover-unpublished",
      onProgress: async (progress) => {
        if (progress.stage === "publishing") {
          throw new Error("simulated service restart");
        }
      },
      project: githubProject(root, fixture.remote),
      runCommand: commandRunner,
      session
    }), /simulated service restart/u);

    await assert.rejects(recoverSessionWorkSave({
      project: githubProject(root, fixture.remote),
      recovery: {
        operationId: "save-recover-unpublished"
      },
      runCommand: commandRunner,
      session
    }), (error) => {
      assert.equal(error.code, "vibe64_session_save_interrupted_retryable");
      assert.equal(error.retryable, true);
      return true;
    });
    assert.equal(await git(fixture.remote, ["rev-parse", "refs/heads/main"]), fixture.baseCommit);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Save reports when its commit carries the stand-in Git identity", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-identity-"));
  try {
    const fixture = await createRemoteFixture(root);
    const session = await sessionForRemote(root, fixture);
    const project = githubProject(root, fixture.remote);
    const save = async (operationId, filename, env = {}) => {
      await writeFile(path.join(session.sourcePath, filename), `${operationId}\n`, "utf8");
      const result = await saveSessionWork({
        commandOptions: { gitAuthToken: "identity-token", gitTransport: "github-token" },
        operationId,
        project,
        runCommand: (request) => commandRunner(localGithub({ ...request, env: { ...(request.env || {}), ...env } })),
        session
      });
      session.metadata.base_commit = result.saveCommit;
      session.metadata.canonical_commit = result.saveCommit;
      return result;
    };
    const own = await save("save-own-identity", "own.txt");
    assert.equal(own.standInIdentity, false);
    const standIn = await save("save-stand-in-identity", "stand-in.txt", {
      GIT_AUTHOR_EMAIL: "ana@local.users.vibe64.invalid",
      GIT_AUTHOR_NAME: "ana via Vibe64"
    });
    assert.equal(standIn.standInIdentity, true);
    assert.equal(await git(root, ["--git-dir", fixture.remote, "show", "-s", "--format=%ae", standIn.saveCommit]),
      "ana@local.users.vibe64.invalid");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
