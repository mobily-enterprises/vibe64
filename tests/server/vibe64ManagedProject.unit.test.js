import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  createEmptyCanonicalRepository,
  initializeManagedProject,
  materializeInitialProject,
  verifyManagedProjectSource
} from "@local/vibe64-project/server/managedProject";
import {
  configureAccountCommitIdentities,
  createAccountGitIdentityStore
} from "@local/vibe64-core/server/accountGitIdentities";
import { gitEnv } from "../../packages/vibe64-execution/src/server/env/gitEnv.js";
import { projectServiceCollaborators } from "./vibe64TestHelpers.js";

const execFileAsync = promisify(execFile);

// Git and the project scripts run with an environment of their own, not the machine's: its global and system Git config
// (init.defaultBranch, commit.gpgsign, core.hooksPath, safe.directory, identity) and its profile change what they do.
const TEST_ENV = Object.freeze({
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", HOME: os.tmpdir(), PATH: process.env.PATH ?? ""
});
const execGit = (args, options = {}) => execFileAsync("git", args, { env: TEST_ENV, ...options });

async function directCommand({ args = [], command = "", cwd = "", env = TEST_ENV, input, maxBuffer, outputEncoding } = {}) {
  try {
    const execution = execFileAsync(command, args, {
      cwd,
      env,
      maxBuffer: maxBuffer ?? 4 * 1024 * 1024,
      ...(outputEncoding === "base64" ? { encoding: "buffer" } : {})
    });
    // Git can end before it reads its input (a refusal comes first); writing to it then fails with EPIPE, and Git's
    // own status is the result, as the managed runner gives it.
    execution.child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") throw error;
    });
    if (input !== undefined) execution.child.stdin.end(input);
    const result = await execution;
    return {
      exitCode: 0,
      ok: true,
      stderr: String(result.stderr || ""),
      stdout: outputEncoding === "base64"
        ? result.stdout.toString("base64")
        : String(result.stdout || "")
    };
  } catch (error) {
    return {
      code: error.code,
      exitCode: Number(error.code) || 1,
      ok: false,
      stderr: String(error.stderr || error.message || ""),
      stdout: String(error.stdout || "")
    };
  }
}

test("initial project materialization publishes one authoritative commit through explicit callbacks", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-initial-project-"));
  t.after(() => rm(root, {
    force: true,
    recursive: true
  }));
  const projectRuntimeRoot = path.join(root, "runtime");
  await mkdir(projectRuntimeRoot);
  const calls = [];

  const result = await materializeInitialProject({
    afterAuthorityVerification: ({ commit }) => {
      calls.push(["after", commit]);
    },
    beforeAuthorityMutation: ({ commit }) => {
      calls.push(["before", commit]);
    },
    projectRuntimeRoot,
    publish: async ({ branch, commit, sourceRoot }) => {
      calls.push(["publish", commit]);
      assert.equal(branch, "main");
      assert.equal((await execGit([
        "-C", sourceRoot, "rev-list", "--count", "HEAD"
      ])).stdout.trim(), "1");
      return {
        branch: "untrusted-branch",
        commit: "untrusted-commit",
        published: true
      };
    },
    runCommand: directCommand
  });

  assert.match(result.materialization.commit, /^[0-9a-f]{40}$/u);
  assert.equal(result.materialization.branch, "main");
  assert.equal(result.materialization.published, true);
  assert.deepEqual(calls.map(([stage]) => stage), ["before", "publish", "after"]);
  assert.deepEqual(new Set(calls.map(([, commit]) => commit)), new Set([
    result.materialization.commit
  ]));
  assert.deepEqual(await readdir(path.join(projectRuntimeRoot, "tmp")), []);
});

test("managed projects begin as one canonical technology-neutral Genesis commit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-genesis-project-"));
  t.after(() => rm(root, {
    force: true,
    recursive: true
  }));
  const namespaceRoot = path.join(root, "namespace");
  const projectRuntimeRoot = path.join(root, "runtime");
  await Promise.all([
    mkdir(namespaceRoot),
    mkdir(projectRuntimeRoot)
  ]);

  const initialized = await initializeManagedProject({
    projectContextRoot: namespaceRoot,
    projectRuntimeRoot,
    runCommand: directCommand
  });
  const files = (await execGit([
    "--git-dir", initialized.repositoryPath, "ls-tree", "-r", "--name-only", "main"
  ])).stdout.trim().split("\n");
  const stack = (await execGit([
    "--git-dir", initialized.repositoryPath, "show", "main:genesis/stack.md"
  ])).stdout;

  assert.equal((await execGit([
    "--git-dir", initialized.repositoryPath, "rev-list", "--count", "main"
  ])).stdout.trim(), "1");
  assert.equal((await execGit([
    "--git-dir", initialized.repositoryPath, "show", "main:genesis/version"
  ])).stdout, "3\n");
  assert.match(stack, /## Components/u);
  assert.doesNotMatch(stack, /- `jskit`/u);
  assert.equal(files.includes("genesis/engineering.md"), true);
  // Genesis's own Agent Skill copies are regenerated in every working copy, like node_modules: the commit carries
  // the ignore block, never the copies.
  const ignore = (await execGit([
    "--git-dir", initialized.repositoryPath, "show", "main:.gitignore"
  ])).stdout.split("\n");
  for (const line of [
    "/.agents/skills/genesis-*/",
    "/.agents/skills/.genesis-managed.json",
    "/.claude/skills/genesis-*",
    "/.opencode/plugins/genesis-project-guidance.js"
  ]) assert.equal(ignore.includes(line), true, line);
  assert.deepEqual(files.filter((file) => /^(\.agents\/skills\/(genesis-|\.genesis-managed\.json)|\.claude\/skills\/genesis-|\.opencode\/plugins\/genesis-project-guidance\.js$)/u.test(file)), []);
  assert.equal(files.includes("package.json"), false);
  assert.deepEqual(await readdir(namespaceRoot), []);
  assert.deepEqual(await readdir(path.join(projectRuntimeRoot, "tmp")), []);
});


test("managed project initialization removes its temporary checkout after every failure stage", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-project-failures-"));
  t.after(() => rm(root, {
    force: true,
    recursive: true
  }));

  for (const stage of ["genesis", "commit", "canonical-init", "canonical-install", "verification"]) {
    const caseRoot = path.join(root, stage);
    const namespaceRoot = path.join(caseRoot, "namespace");
    const projectRuntimeRoot = path.join(caseRoot, "runtime");
    await Promise.all([
      mkdir(namespaceRoot, { recursive: true }),
      mkdir(projectRuntimeRoot, { recursive: true })
    ]);
    const runCommand = async (request) => {
      const script = String(request.args?.at(-1) || "");
      const shouldFail = (
        stage === "commit" &&
        request.command === "git" &&
        request.args?.includes("commit")
      ) || (
        stage === "canonical-init" &&
        request.command === "bash" &&
        script.includes("Canonical repository is ready at")
      ) || (
        stage === "canonical-install" &&
        request.command === "bash" &&
        script.includes("CANONICAL_INCOMING_REF")
      ) || (
        stage === "verification" &&
        request.command === "git" &&
        request.args?.includes("refs/heads/main^{commit}")
      );
      return shouldFail
        ? {
            code: `vibe64_test_${stage}_failed`,
            ok: false,
            stderr: `simulated ${stage} failure`
          }
        : directCommand(request);
    };

    // Each stage's rejection is the failure injected at it: its code, or the message the double gives.
    const injected = stage === "genesis" ? "simulated Genesis failure" : `simulated ${stage} failure`;
    await assert.rejects(
      () => initializeManagedProject({
        ...(stage === "genesis" ? {
          initializeProject: async () => {
            throw new Error("simulated Genesis failure");
          }
        } : {}),
        projectContextRoot: namespaceRoot,
        projectRuntimeRoot,
        runCommand,
      }),
      (error) => error?.code === `vibe64_test_${stage}_failed` || String(error?.message).includes(injected),
      stage
    );

    assert.deepEqual(await readdir(namespaceRoot), [], stage);
    assert.deepEqual(await readdir(path.join(projectRuntimeRoot, "tmp")), [], stage);
  }
});

async function pinnedSourceFixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-source-proof-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const namespaceRoot = path.join(root, "namespace");
  const projectRuntimeRoot = path.join(root, "runtime");
  await Promise.all([mkdir(namespaceRoot), mkdir(projectRuntimeRoot)]);
  const initialized = await initializeManagedProject({
    projectContextRoot: namespaceRoot,
    projectRuntimeRoot,
    runCommand: directCommand,
    initializeProject: async ({ projectRoot }) => {
      for (const file of files) {
        const filename = path.join(projectRoot, file.path);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, file.bytes, { mode: 0o644 });
      }
    }
  });
  return { ...initialized, root, namespaceRoot, projectRuntimeRoot, files };
}

async function repositorySnapshot(directory) {
  const records = [];
  async function visit(filename) {
    const info = await lstat(filename);
    const record = { path: path.relative(directory, filename), mode: info.mode,
      inode: info.ino, mtime: info.mtimeMs };
    if (info.isSymbolicLink()) record.link = await readlink(filename);
    else if (info.isFile()) record.bytes = (await readFile(filename)).toString("base64");
    records.push(record);
    if (info.isDirectory()) {
      for (const name of (await readdir(filename)).sort()) await visit(path.join(filename, name));
    }
  }
  await visit(directory);
  return records;
}

async function installFixtureTree(fixture, entry) {
  const gitArgs = ["--git-dir", fixture.repositoryPath];
  const tree = await directCommand({ command: "git", args: [...gitArgs, "mktree", "-z"], input: entry });
  assert.equal(tree.ok, true, tree.stderr);
  const commit = await directCommand({ command: "git", args: [
    ...gitArgs, "-c", "user.name=Vibe64", "-c", "user.email=vibe64@localhost",
    "commit-tree", tree.stdout.trim(), "-p", fixture.commit, "-m", "Source proof fixture"
  ] });
  assert.equal(commit.ok, true, commit.stderr);
  const update = await directCommand({ command: "git", args: [
    ...gitArgs, "update-ref", "refs/heads/main", commit.stdout.trim()
  ] });
  assert.equal(update.ok, true, update.stderr);
  return commit.stdout.trim();
}

test("managed source proof verifies every ordinary file including binary, empty and whitespace paths without writes", async (t) => {
  const files = [
    { path: "README.md", bytes: Buffer.from("Pinned greeting\n\n") },
    { path: "empty", bytes: Buffer.alloc(0) },
    { path: "nested/binary", bytes: Buffer.from([0, 255, 128, 13, 10, 32]) },
    { path: "nested/tab\tand\nnewline ", bytes: Buffer.from(" final whitespace \n") },
    { path: "unicode-\uFFFD", bytes: Buffer.from("UTF-8 filename") }
  ];
  const fixture = await pinnedSourceFixture(t, files);
  const before = await repositorySnapshot(fixture.repositoryPath);
  const requests = [];
  const proof = await verifyManagedProjectSource({
    ...fixture,
    runCommand: async (request) => {
      requests.push(request);
      return directCommand(request);
    }
  });
  assert.deepEqual(proof, { branch: "main", commit: fixture.commit });
  assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  assert.deepEqual(await readdir(fixture.namespaceRoot), []);
  assert.deepEqual(await readdir(path.join(fixture.projectRuntimeRoot, "tmp")), []);
  assert.equal(requests.find(request => request.args.includes("ls-tree")).outputEncoding, "base64");
  const hashes = requests.filter(request => request.args.includes("hash-object"));
  assert.equal(hashes.length, files.length);
  assert.equal(hashes.every(request => Buffer.isBuffer(request.input) && request.args.includes("--no-filters") && !request.args.includes("-w")), true);
});

test("managed source proof refuses missing, extra and changed canonical bytes without filtering or repair", async (t) => {
  const files = [{ path: "app.txt", bytes: Buffer.from("hello") },
    { path: "node_modules/declared.txt", bytes: Buffer.from("declared") }];
  const fixture = await pinnedSourceFixture(t, files);
  const before = await repositorySnapshot(fixture.repositoryPath);
  for (const [expected, messageCode] of [
    [files.slice(0, 1), "vibe64_managed_project_source_inventory_mismatch"],
    [[...files, { path: "missing.txt", bytes: Buffer.from("missing") }], "vibe64_managed_project_source_inventory_mismatch"],
    [[{ ...files[0], bytes: Buffer.from("HELLO") }, files[1]], "vibe64_managed_project_source_bytes_mismatch"],
    [[{ ...files[0], path: "other.txt" }, files[1]], "vibe64_managed_project_source_files_mismatch"]
  ]) {
    await assert.rejects(() => verifyManagedProjectSource({ ...fixture, files: expected, runCommand: directCommand }),
      { code: "vibe64_managed_project_source_mismatch", messageCode });
    assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  }
  // The generic proof excludes nothing. The installed reader, rather than this
  // Git owner, determines whether a directory belongs in the admitted exercise.
  assert.deepEqual(await verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
    { branch: "main", commit: fixture.commit });
});

test("a canonical listing past its bound is an inventory mismatch, as composing hosts read it", async (t) => {
  const fixture = await pinnedSourceFixture(t, [{ path: "app.txt", bytes: Buffer.from("hello") }]);
  // What a capture answers once the listing passed maxBuffer: the first part, and a failure that says so.
  const overflowing = async (request) => request.args.includes("ls-tree")
    ? { ok: false, exitCode: 0, code: "vibe64_command_capture_output_too_large", stdout: Buffer.from("100644").toString("base64"),
      stderr: "", error: "Command's stdout was larger than 33554432 characters: git ls-tree\nmaxBuffer exceeded" }
    : directCommand(request);
  await assert.rejects(() => verifyManagedProjectSource({ ...fixture, runCommand: overflowing }),
    { code: "vibe64_managed_project_source_mismatch", messageCode: "vibe64_managed_project_source_inventory_mismatch" });
});

test("managed source proof refuses executable, symlink, gitlink, non-UTF-8 and extra empty-tree entries", async (t) => {
  const fixture = await pinnedSourceFixture(t, [{ path: "app.txt", bytes: Buffer.from("hello") }]);
  const blob = (await execGit(["--git-dir", fixture.repositoryPath, "rev-parse", "main:app.txt"])).stdout.trim();
  for (const [mode, type, objectId] of [
    ["100755", "blob", blob], ["120000", "blob", blob], ["160000", "commit", fixture.commit]
  ]) {
    await installFixtureTree(fixture, Buffer.from(`${mode} ${type} ${objectId}\tapp.txt\0`));
    const before = await repositorySnapshot(fixture.repositoryPath);
    await assert.rejects(() => verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
      { code: "vibe64_managed_project_source_mismatch" });
    assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  }
  await installFixtureTree(fixture, Buffer.concat([
    Buffer.from(`100644 blob ${blob}\t`), Buffer.from([255]), Buffer.from("\0")
  ]));
  const before = await repositorySnapshot(fixture.repositoryPath);
  await assert.rejects(() => verifyManagedProjectSource({ ...fixture,
    files: [{ path: "\uFFFD", bytes: Buffer.from("hello") }], runCommand: directCommand }),
  { code: "vibe64_managed_project_source_mismatch", messageCode: "vibe64_managed_project_source_inventory_mismatch" });
  assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  const emptyTree = await directCommand({ command: "git", args: [
    "--git-dir", fixture.repositoryPath, "mktree", "-z"
  ], input: Buffer.alloc(0) });
  assert.equal(emptyTree.ok, true, emptyTree.stderr);
  await installFixtureTree(fixture, Buffer.from(
    `100644 blob ${blob}\tapp.txt\0` +
    `040000 tree ${emptyTree.stdout.trim()}\tempty-unexpected\0`
  ));
  const emptyTreeBefore = await repositorySnapshot(fixture.repositoryPath);
  await assert.rejects(() => verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
    { code: "vibe64_managed_project_source_mismatch", messageCode: "vibe64_managed_project_source_inventory_mismatch" });
  assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), emptyTreeBefore);
});

test("managed source proof enforces installed-source bounds and exact path inputs before Git reads", async (t) => {
  const oneMiB = Buffer.alloc(1024 * 1024, 65);
  const files = Array.from({ length: 512 }, (_, index) => ({
    path: `file-${String(index).padStart(3, "0")}`,
    bytes: index < 32 ? oneMiB : Buffer.alloc(0)
  }));
  const fixture = await pinnedSourceFixture(t, files);
  assert.deepEqual(await verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
    { branch: "main", commit: fixture.commit });
  const before = await repositorySnapshot(fixture.repositoryPath);
  const invalid = [
    [{ files: [...files, { path: "excess", bytes: Buffer.alloc(0) }] }, "vibe64_managed_project_source_invalid"],
    [{ files: [{ path: "large", bytes: Buffer.alloc(oneMiB.length + 1) }] }, "vibe64_managed_project_source_files_invalid"],
    [{ files: Array.from({ length: 33 }, (_, index) => ({ path: `large-${index}`, bytes: oneMiB })) }, "vibe64_managed_project_source_too_large"],
    [{ files: [{ path: "duplicate", bytes: oneMiB }, { path: "duplicate", bytes: oneMiB }] }, "vibe64_managed_project_source_files_invalid"],
    [{ files: [{ path: "string", bytes: "hello" }] }, "vibe64_managed_project_source_files_invalid"],
    [{ branch: " main " }, "vibe64_managed_project_source_invalid"],
    [{ projectRuntimeRoot: `${fixture.projectRuntimeRoot}/../runtime` }, "vibe64_managed_project_source_invalid"],
    ...["/absolute", "../escape", "nested/../escape", "nested//file", "./file", "nested\\file", "nul\0file"].map(filename => [{
      files: [{ path: filename, bytes: Buffer.alloc(0) }]
    }, "vibe64_managed_project_source_files_invalid"])
  ];
  for (const [change, code] of invalid) {
    await assert.rejects(() => verifyManagedProjectSource({ ...fixture, ...change,
      runCommand: () => { throw new Error("Invalid input reached Git."); } }),
    { code });
    assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  }
});

test("managed source proof refuses canonical storage aliases, non-bare repositories and unsafe refs", async (t) => {
  const fixture = await pinnedSourceFixture(t, [{ path: "app.txt", bytes: Buffer.from("hello") }]);
  const before = await repositorySnapshot(fixture.repositoryPath);
  const alias = path.join(fixture.root, "runtime-alias");
  await symlink(fixture.projectRuntimeRoot, alias);
  await assert.rejects(() => verifyManagedProjectSource({ ...fixture, projectRuntimeRoot: alias, runCommand: directCommand }),
    { code: "vibe64_managed_project_source_unsafe" });
  for (const original of [path.dirname(fixture.repositoryPath), fixture.repositoryPath]) {
    const moved = `${original}-actual`;
    await rename(original, moved);
    await symlink(moved, original);
    try {
      await assert.rejects(() => verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
        { code: "vibe64_managed_project_source_unsafe" });
    } finally {
      await rm(original);
      await rename(moved, original);
    }
  }
  assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  // A malformed branch is refused by its ref-format check, before any Git command reads the repository; a
  // well-formed branch that is missing gets past it and is refused where it fails to resolve.
  for (const [branch, refusedBy] of [["../escape", "check-ref-format"], ["main\nother", "check-ref-format"],
    ["main^{tree}", "check-ref-format"], ["missing", "rev-parse"]]) {
    const gitCalls = [];
    const recordingCommand = async (request) => {
      const result = await directCommand(request);
      gitCalls.push({ step: request.args.find(arg => ["check-ref-format", "rev-parse"].includes(arg)), args: request.args, ok: result.ok });
      return result;
    };
    await assert.rejects(() => verifyManagedProjectSource({ ...fixture, branch, runCommand: recordingCommand }));
    const refusal = gitCalls.at(-1);
    assert.equal(refusal.step, refusedBy, `${JSON.stringify(branch)} was refused by ${refusal.args.join(" ")}`);
    assert.equal(refusal.ok, false, JSON.stringify(branch));
    if (refusedBy === "check-ref-format") assert.equal(gitCalls.length, 1, `${JSON.stringify(branch)} reached ${gitCalls.length} Git commands`);
    assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
  }
  const preserved = `${fixture.repositoryPath}-preserved`;
  await rename(fixture.repositoryPath, preserved);
  await execGit(["init", "--bare", "--template=", fixture.repositoryPath]);
  await execGit(["--git-dir", fixture.repositoryPath, "config", "core.bare", "false"]);
  const nonBareBefore = await repositorySnapshot(fixture.repositoryPath);
  await assert.rejects(() => verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
    { code: "vibe64_managed_project_source_not_bare" });
  assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), nonBareBefore);
  assert.deepEqual(await repositorySnapshot(preserved), before);
});

test("managed source proof returns the resolved immutable commit when canonical authority advances during inspection", async (t) => {
  const fixture = await pinnedSourceFixture(t, [{ path: "app.txt", bytes: Buffer.from("hello") }]);
  const blob = await directCommand({ command: "git", args: [
    "--git-dir", fixture.repositoryPath, "hash-object", "-w", "--stdin"
  ], input: Buffer.from("later learner work") });
  assert.equal(blob.ok, true, blob.stderr);
  let laterCommit;
  const proof = await verifyManagedProjectSource({ ...fixture,
    runCommand: async (request) => {
      if (request.args.includes("ls-tree")) {
        assert.equal(request.args.at(-1), fixture.commit);
        laterCommit = await installFixtureTree(fixture,
          Buffer.from(`100644 blob ${blob.stdout.trim()}\tapp.txt\0`));
      }
      return directCommand(request);
    }
  });
  assert.notEqual(laterCommit, fixture.commit);
  assert.deepEqual(proof, { branch: "main", commit: fixture.commit });
  assert.equal((await execGit(["--git-dir", fixture.repositoryPath,
    "rev-parse", "refs/heads/main"])).stdout.trim(), laterCommit);
  const before = await repositorySnapshot(fixture.repositoryPath);
  await assert.rejects(() => verifyManagedProjectSource({ ...fixture, runCommand: directCommand }),
    { code: "vibe64_managed_project_source_mismatch" });
  assert.deepEqual(await repositorySnapshot(fixture.repositoryPath), before);
});


test("shared managed repository owner provisions and clones a real private practice source with exact pinned bytes", async () => {
  const { withTemporaryRoot } = await import("./vibe64TestHelpers.js");
  const { createStudioProjectContext } = await import("@local/vibe64-core/server/studioProjectContext");
  const { createService: createProject } = await import("../../packages/vibe64-project/src/server/service.js");
  const { createManagedProjectRepositoryService } = await import("@local/vibe64-project/server/managedRepository");
  const { createSessionSource } = await import("../../packages/vibe64-terminals/src/server/sessionSource.js");
  await withTemporaryRoot(async root => {
    const working = path.join(root, "working");
    await mkdir(working);
    const core = createStudioProjectContext({ env: process.env, explicitTargetRoot: working, explicitSystemRoot: path.join(root, "system"),
      explicitManagedSourceRoot: path.join(root, "source"), home: root, runtimeProfile: { local: true } });
    const project = createProject({ ...projectServiceCollaborators(), projectContext: core });
    const repository = createManagedProjectRepositoryService({ projectContext: core, project,
      initializeManagedProject: input => initializeManagedProject({ ...input, runCommand: directCommand }) });
    const actor = { uid: 42, username: "learner" };
    const training = { schemaVersion: 2, learnerKey: Buffer.from("42").toString("base64url"),
      practiceId: "12345678-1234-4234-8234-123456789abc",
      pin: { course: { courseId: "intro-course", release: "0.1.0" },
        topic: { schemaVersion: 1, topicId: "intro-topic", release: "0.1.0", repository: "example/learn-intro",
          commit: "b".repeat(40), topicHash: "a".repeat(64) }, lesson: { code: "INTRO-01", hash: "c".repeat(64) } },
      exercise: { kind: "bundled", sourcePath: "training/exercises/app" } };
    const slug = `training-${training.practiceId.replaceAll("-", "")}`;
    const files = [{ path: "README.md", bytes: Buffer.from("Exact installed exercise bytes.\n") }];
    await core.runWithPracticeProjectScope({ actor, training, access: "create" }, async () => {
      const created = await repository.createManagedGitProject({ slug, training }, { initializeProject: ({ projectRoot }) =>
        writeFile(path.join(projectRoot, files[0].path), files[0].bytes) });
      const state = await core.readWorkspaceProjectState({ slug });
      assert.equal(created.project.projectRoot, state.projectContextRoot);
      assert.equal(state.projectContextRoot, path.join(core.managedSourceRoot, ".learning", "NDI", training.practiceId, slug));
      assert.equal(state.projectRuntimeRoot, path.join(core.systemRoot, "projects", slug));
      assert.deepEqual(state.metadata.training, training);
      assert.equal(state.metadata.developmentDatabaseName, undefined, "Standalone composition does not invent managed database defaults.");
      const proof = await repository.verifyTrainingProjectSource({ slug, training }, { files });
      assert.match(proof.commit, /^[0-9a-f]{40}$/u);
      assert.equal(proof.branch, "main");
      const canonical = path.join(state.projectRuntimeRoot, "canonical-repository", "repository.git");
      assert.equal((await execGit(["--git-dir", canonical, "rev-list", "--count", proof.commit])).stdout.trim(), "1");
      await project.runInProjectContext(slug, async () => {
        const runtime = await project.createRuntimeWithoutSource({ createSessionSource: context =>
          project.runProjectSourceExclusive(async () => createSessionSource({ env: process.env, ...context, project: await project.readCurrentProject(),
            runCommand: directCommand }), { operation: "session-source-create" }) });
        const session = await runtime.createSession({ metadata: {}, sessionId: `training-${training.practiceId}`,
          sourceContext: { expectedCommit: proof.commit, vibe64User: actor } });
        const { sessionSourcePath } = await import("@local/vibe64-core/server/sessionSourcePath");
        const source = sessionSourcePath(session);
        assert.equal(source, path.join(state.projectContextRoot, "sessions", "active", session.sessionId, "source"));
        assert.deepEqual(await readFile(path.join(source, files[0].path)), files[0].bytes);
        assert.equal((await execGit(["-C", source, "rev-parse", "HEAD"])).stdout.trim(), proof.commit);
        assert.equal((await runtime.getSessionWithoutSource(session.sessionId)).sessionId, session.sessionId);
      });
    });
    assert.equal(core.targetRoot, working);
    await assert.rejects(() => core.readWorkspaceProject({ slug }), { code: "vibe64_project_catalog_unavailable" });
  });
});

test("creating a project without a usable Git says so in one plain sentence", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-initial-project-git-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectRuntimeRoot = path.join(root, "runtime");
  await mkdir(projectRuntimeRoot);
  const create = (runCommand) => materializeInitialProject({ projectRuntimeRoot, publish: async () => ({}), runCommand });

  const missingGit = (request) => directCommand({ ...request, command: `${request.command}-missing` })
    .then((result) => ({ ...result, stderr: "", error: `Command failed with ENOENT: git ${request.args.join(" ")}\nspawn git ENOENT` }));
  await assert.rejects(create(missingGit), (error) => error.code === "vibe64_git_missing" &&
    error.message.startsWith("Git isn't installed on this computer."));

  const oldGit = async (request) => request.args[0] === "init"
    ? { ok: false, exitCode: 129, stderr: "error: unknown option `initial-branch=main'\nusage: git init [-q | --quiet]" }
    : directCommand(request);
  await assert.rejects(create(oldGit), { code: "vibe64_git_too_old" });

  const signingGit = (request) => directCommand({ ...request,
    args: ["-c", "commit.gpgsign=true", "-c", "gpg.program=false", ...request.args] });
  await assert.rejects(create(signingGit), { code: "vibe64_git_signing_failed" });
  assert.deepEqual(await readdir(path.join(projectRuntimeRoot, "tmp")), []);
});

test("an empty canonical repository is created bare on the requested branch for its runtime root", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-empty-canonical-"));
  t.after(() => rm(root, {
    force: true,
    recursive: true
  }));
  const projectRuntimeRoot = path.join(root, "runtime");
  const requests = [];
  const repositoryPath = await createEmptyCanonicalRepository({
    defaultBranch: "trunk",
    projectRuntimeRoot,
    runCommand: (request) => {
      requests.push(request);
      return directCommand(request);
    }
  });

  assert.equal(repositoryPath, path.join(projectRuntimeRoot, "canonical-repository", "repository.git"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].actor, "daemon");
  assert.deepEqual(requests[0].allowedRoots, [path.dirname(repositoryPath)]);
  const git = (args) => execGit(["--git-dir", repositoryPath, ...args]).then((result) => result.stdout.trim());
  assert.equal(await git(["rev-parse", "--is-bare-repository"]), "true");
  assert.equal(await git(["symbolic-ref", "HEAD"]), "refs/heads/trunk");
  assert.equal(await git(["for-each-ref"]), "");

  await assert.rejects(
    () => createEmptyCanonicalRepository({
      projectRuntimeRoot: "relative/runtime",
      runCommand: directCommand
    }),
    {
      code: "vibe64_initial_project_runtime_root_invalid"
    }
  );
});

// A host's login profile may give Git command-scope config of its own: mobilynet's machines' login profile script
// exports GIT_CONFIG_COUNT=2 with core.hooksPath and core.fsmonitor, replacing a caller's entries, so a login shell
// loses every one Vibe64 gave its command (27 Nov: opening a GitHub project lost its token transport's credential
// helper so). The canonical repository's scripts keep their safe directories whatever such a profile sets: this
// test's profile replaces the entries the same way, from the home, and a git shim records what each git sees.
test("the canonical repository's scripts keep their safe directories whatever a login profile sets", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-login-profile-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const namespaceRoot = path.join(root, "namespace");
  const projectRuntimeRoot = path.join(root, "runtime");
  const home = path.join(root, "home");
  const shimRoot = path.join(root, "shim");
  const record = path.join(root, "safe-directories");
  await Promise.all([mkdir(namespaceRoot), mkdir(projectRuntimeRoot), mkdir(home), mkdir(shimRoot)]);
  await writeFile(path.join(home, ".bash_profile"),
    "export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null " +
    "GIT_CONFIG_KEY_1=core.fsmonitor GIT_CONFIG_VALUE_1=false\n");
  const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
  await writeFile(path.join(shimRoot, "git"), [
    "#!/bin/sh",
    `printf 'git:%s\\n' "$(${JSON.stringify(realGit)} config --get-all safe.directory | tr '\\n' ' ')" >> ${JSON.stringify(record)}`,
    `exec ${JSON.stringify(realGit)} "$@"`
  ].join("\n"), { mode: 0o755 });

  // The gateway's part for the canonical repository's own scripts: the command runs with the Git env its request
  // gives it, in a home whose login profile replaces it.
  const runCommand = (request) => request.command !== "bash" ? directCommand(request) : directCommand({
    ...request,
    env: { HOME: home, LANG: "C", PATH: `${shimRoot}:${process.env.PATH}`, ...gitEnv({ request }) }
  });
  await initializeManagedProject({ projectContextRoot: namespaceRoot, projectRuntimeRoot, runCommand });

  const seen = (await readFile(record, "utf8").catch(() => "")).split("\n").filter(Boolean);
  assert.ok(seen.length > 0, "the canonical repository's scripts ran git");
  for (const line of seen) {
    assert.ok(line.slice("git:".length).split(" ").includes(path.resolve(projectRuntimeRoot)),
      `git saw these safe directories: "${line.slice("git:".length).trim()}"`);
  }
});

test("a managed project is never created on top of a namespace that already holds something", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-namespace-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const namespaceRoot = path.join(root, "namespace");
  const projectRuntimeRoot = path.join(root, "runtime");
  await Promise.all([mkdir(namespaceRoot), mkdir(projectRuntimeRoot)]);
  await writeFile(path.join(namespaceRoot, "notes.txt"), "the person's file\n");
  const untouched = async () => {
    assert.deepEqual(await readdir(namespaceRoot), ["notes.txt"]);
    assert.equal(await readFile(path.join(namespaceRoot, "notes.txt"), "utf8"), "the person's file\n");
    assert.deepEqual(await readdir(projectRuntimeRoot), [], "nothing was made for the project");
  };
  const nothingMayRun = async () => { throw new Error("a refused namespace runs nothing"); };

  await assert.rejects(
    initializeManagedProject({ projectContextRoot: namespaceRoot, projectRuntimeRoot, initializeProject: nothingMayRun, runCommand: nothingMayRun }),
    (error) => error.code === "vibe64_managed_project_namespace_not_empty"
      && error.message === "A new managed project must start from an empty project namespace."
  );
  await untouched();

  for (const [projectContextRoot, runtime] of [["namespace", projectRuntimeRoot], [namespaceRoot, "runtime"], ["", projectRuntimeRoot]]) {
    await assert.rejects(
      initializeManagedProject({ projectContextRoot, projectRuntimeRoot: runtime, initializeProject: nothingMayRun, runCommand: nothingMayRun }),
      { code: "vibe64_managed_project_root_invalid" }
    );
  }
  await untouched();
});

// F34, 26 Dec 2026: a new project's first commit named "Vibe64 <vibe64@localhost>" in its arguments, which the command's
// own GIT_AUTHOR_* (the editor account's Git config, else its login name) overrode. It names the person creating the
// project, as their Account gives them, and is refused when no person is behind the request.
test("a new project's first commit names the creating person's Account identity, and is refused without a person", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-initial-project-identity-"));
  t.after(async () => {
    configureAccountCommitIdentities({});
    await rm(root, { force: true, recursive: true });
  });
  const accountStore = createAccountGitIdentityStore({ systemRoot: path.join(root, "state") });
  await accountStore.write("ana", { email: "ana@shop.example", name: "Ana Diaz" });
  configureAccountCommitIdentities({ accountMode: "user", accountStore, workspace: "shop" });
  const projectRuntimeRoot = path.join(root, "runtime");
  await mkdir(projectRuntimeRoot);
  const named = [];
  const publish = async ({ sourceRoot }) => {
    named.push((await execGit(["-C", sourceRoot, "log", "-1", "--format=%an <%ae>|%cn <%ce>"])).stdout.trim());
  };
  const initializeProject = ({ projectRoot }) => writeFile(path.join(projectRoot, "README.md"), "# Shop\n");
  await materializeInitialProject({ creator: { username: "ana" }, initializeProject, projectRuntimeRoot, publish, runCommand: directCommand });
  await materializeInitialProject({ creator: { username: "cleo" }, initializeProject, projectRuntimeRoot, publish, runCommand: directCommand });
  assert.deepEqual(named, [
    "Ana Diaz <ana@shop.example>|Ana Diaz <ana@shop.example>",
    "cleo via Vibe64 <cleo@shop.users.vibe64.invalid>|Vibe64 <vibe64@shop.users.vibe64.invalid>"
  ]);
  const ran = [];
  await assert.rejects(materializeInitialProject({
    creator: null, initializeProject, projectRuntimeRoot, publish,
    runCommand: async (request) => { ran.push(request.args); return directCommand(request); }
  }), (error) => {
    assert.equal(error.code, "vibe64_session_commit_identity_unknown");
    assert.match(error.message, /^Vibe64 can't tell who this commit is for: no person is behind this request/u);
    return true;
  });
  assert.deepEqual(ran, [], "refused before anything ran");
});
