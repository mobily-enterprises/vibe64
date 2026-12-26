// The editor's own Git on a session's repository (Save's, Update's, a checkpoint's, a session source's, history's)
// runs none of the programs that repository's own files name: an AI in the session writes the repository's .git, so a
// hook, an fsmonitor, a filter, diff or merge driver, a signing program or a credential helper it planted there would
// otherwise run as the editor's command, which holds what the session's own commands do not (Save's push credential
// in its environment). What the environment can switch off it does; a repository naming the rest is refused. An AI's own Git (purpose codex) still runs the
// session's hooks, with only what the session's own commands hold.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import * as gitConfigEnv from "../../packages/vibe64-execution/src/server/env/gitConfigEnv.js";
import { gitEnv } from "../../packages/vibe64-execution/src/server/env/gitEnv.js";
import { resolveCommandEnv } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { createGitTurnCheckpointAsOneJob } from "../../packages/vibe64-execution/src/server/gitTurnCheckpoint.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { withSessionCommitIdentity } from "../../packages/vibe64-execution/src/server/sessionCommitIdentity.js";
import { saveCommand } from "../../packages/vibe64-terminals/src/server/sessionWorkCommands.js";
import { connectedStatusGit } from "../../packages/vibe64-terminals/src/server/agentSessionStatus.js";
import { createLaunchRestartBaseline } from "../../packages/vibe64-terminals/src/server/launchRestart.js";

const execFileAsync = promisify(execFile);
// No person's or host's Git config: the planted repository's own config is the only one.
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
// The session's speaker, whom every commit in its source names (sessionCommitIdentity.js), as the work that starts the
// editor's Git there carries it.
const PERSON = Object.freeze({ email: "person@example.invalid", name: "Person" });
const asSpeaker = (operation) => withSessionCommitIdentity({ identity: { author: PERSON, committer: PERSON }, sessionId: "session-1" }, operation);
const PLANTED_HOOKS = ["pre-commit", "post-commit", "reference-transaction", "post-checkout", "post-index-change"];

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

/**
 * A session's repository whose .git names programs that append their name to `marker`: every hook in its hooks folder
 * (`.git/hooks`, or a folder its core.hooksPath names) and its core.fsmonitor.
 */
async function plantedRepository(t, { hooksPath = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-editor-git-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  const marker = path.join(root, "planted.log");
  await mkdir(source, { recursive: true });
  await git(source, ["init", "-q", "-b", "main"]);
  await git(source, ["config", "user.name", "Person"]);
  await git(source, ["config", "user.email", "person@example.invalid"]);
  await writeFile(path.join(source, "tracked.txt"), "one\n");
  await git(source, ["add", "tracked.txt"]);
  await git(source, ["commit", "-q", "-m", "Initial"]);
  const hooks = hooksPath ? path.join(source, ".git", "planted-hooks") : path.join(source, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  const program = async (file, name) => {
    await writeFile(file, `#!/bin/sh\necho ${name} >> '${marker}'\nexit 0\n`);
    await chmod(file, 0o755);
  };
  for (const name of PLANTED_HOOKS) await program(path.join(hooks, name), name);
  if (hooksPath) await git(source, ["config", "core.hooksPath", hooks]);
  const fsmonitor = path.join(source, ".git", "fsmonitor-program");
  await program(fsmonitor, "fsmonitor");
  await git(source, ["config", "core.fsmonitor", fsmonitor]);
  return { marker, source };
}

async function planted(marker) {
  return (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

function editorGit(source, args, request = {}) {
  return asSpeaker(() => runVibe64Command({
    actor: "daemon",
    allowedRoots: [source],
    args,
    command: "git",
    cwd: source,
    env: NO_PERSON_GIT_CONFIG_ENV,
    envPolicy: "session",
    gitSafeDirectories: [source],
    mode: "capture",
    project: { workspace: "localworkspace" },
    purpose: "source",
    runtimes: ["git"],
    userKey: "localuser",
    ...request
  }));
}

// The editor's Git on a session's tree reached another way than Save's and the checkpoint's: the Preview's restart check
// reads the source's changes when the Preview starts, and `vibe64-helper session status` asks each connected copy
// whether it differs from what was published. Both once ran as the editor under another purpose (preview, or none), and
// so started the fsmonitor the session's .git names.
test("the Preview's restart check runs no fsmonitor or hook a session's .git names", async (t) => {
  const { marker, source } = await plantedRepository(t);
  await writeFile(path.join(source, "tracked.txt"), "two\n");
  const baseline = await createLaunchRestartBaseline({ restartOnChange: { include: ["*.txt"] }, worktreePath: source });
  assert.deepEqual(baseline?.dirtyEntries.map((entry) => entry.split("\t")[0]), ["tracked.txt"], "Git read the change");
  assert.deepEqual(await planted(marker), []);
});

test("session status's Git on a connected copy runs no fsmonitor or hook the copy's .git names", async (t) => {
  const { marker, source } = await plantedRepository(t);
  await writeFile(path.join(source, "tracked.txt"), "two\n");
  const diff = await connectedStatusGit({ command: "git", args: ["diff", "--quiet", "HEAD", "--"], cwd: source, timeout: 60_000 });
  assert.equal(Number(diff.exitCode), 1, `the copy differs: ${diff.output}`);
  assert.deepEqual(await planted(marker), []);
});

for (const hooksPath of [false, true]) {
  const planting = hooksPath ? "a hooks folder its core.hooksPath names" : "its .git/hooks";
  test(`an AI's own Git runs the hooks planted in ${planting}, so the planting is real`, async (t) => {
    const { marker, source } = await plantedRepository(t, { hooksPath });
    const committed = await editorGit(source, ["commit", "-q", "--allow-empty", "-m", "AI"], { actor: "app", purpose: "codex" });
    assert.equal(committed.ok, true, committed.output);
    const ran = await planted(marker);
    for (const name of ["pre-commit", "post-commit", "reference-transaction"]) assert.ok(ran.includes(name), ran.join(","));
  });

  test(`the editor's own Git runs no hook planted in ${planting} and no fsmonitor its .git names`, async (t) => {
    const { marker, source } = await plantedRepository(t, { hooksPath });
    await writeFile(path.join(source, "tracked.txt"), "two\n");
    for (const args of [
      ["status", "--porcelain"],
      ["add", "tracked.txt"],
      ["commit", "-q", "-m", "Editor"],
      ["update-ref", "refs/vibe64/probe", "HEAD"],
      ["checkout", "-q", "-b", "vibe64/probe"]
    ]) {
      const result = await editorGit(source, args);
      assert.equal(result.ok, true, `git ${args.join(" ")}: ${result.output}`);
    }
    // Save's and Update's Git with the person's GitHub credential runs under the same purpose family.
    const github = await editorGit(source, ["status", "--porcelain"], { purpose: "github" });
    assert.equal(github.ok, true, github.output);
    assert.deepEqual(await planted(marker), []);
  });

  test(`a checkpoint's one job and Save's own child process run no program planted in ${planting}`, async (t) => {
    const { marker, source } = await plantedRepository(t, { hooksPath });
    await writeFile(path.join(source, "tracked.txt"), "checkpointed\n");
    const checkpoint = await asSpeaker(() => createGitTurnCheckpointAsOneJob({
      outerTurnId: "turn-1",
      outcome: "completed",
      runCommand: (request) => runVibe64Command({ ...request, env: { ...request.env, ...NO_PERSON_GIT_CONFIG_ENV } }),
      sessionId: "session-1",
      timestamp: "2026-12-01T09:00:00.000Z",
      worktreePath: source
    }));
    assert.equal(checkpoint.ok, true);
    assert.equal(await git(source, ["rev-parse", checkpoint.latestRef]), checkpoint.commit);

    // Save's operation runs in a child process of its own (sessionWorkOperationCommand.js), which starts every Git
    // with its own environment, as this child does.
    const child = [
      "const { execFileSync } = require('node:child_process');",
      "execFileSync('git', ['status', '--porcelain'], { env: process.env });",
      "execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'Save'], { env: process.env });",
      "execFileSync('git', ['update-ref', 'refs/vibe64/save-probe', 'HEAD'], { env: process.env });"
    ].join("\n");
    const context = { mode: "managed_git", remoteUrl: "", worktreePath: source };
    const saved = await asSpeaker(() => saveCommand(runVibe64Command, context, "node", ["-e", child], {
      commandOptions: { runtimes: ["node26", "git"], userKey: "localuser" },
      env: NO_PERSON_GIT_CONFIG_ENV,
      project: { workspace: "localworkspace" }
    }));
    assert.equal(saved.ok, true, saved.output);
    assert.deepEqual(await planted(marker), []);
  });
}

/**
 * A program that appends `name` to `marker` and passes its input through, as a filter, textconv, helper or signer.
 * @param {string} folder @param {string} marker @param {string} name
 */
async function plantedProgram(folder, marker, name) {
  const file = path.join(folder, `planted-${name}`);
  await writeFile(file, `#!/bin/sh\necho ${name} >> '${marker}'\ncat\n`);
  await chmod(file, 0o755);
  return file;
}

// Repository config naming a program no environment switches off, each planted as an AI in the session would, with
// the attributes that make Git use it where it needs one, and the editor's Git commands that could run it.
const LOCAL_COMMANDS = [["add", "tracked.txt"], ["commit", "-q", "-am", "Editor"], ["diff", "HEAD"]];
const REMOTE_COMMANDS = [["fetch", "origin"], ["pull", "origin", "main"], ["ls-remote", "origin"]];
const REFUSED_PLANTINGS = [
  { config: [["filter.planted.clean", "PROGRAM"]], attributes: "* filter=planted\n", name: "a filter driver" },
  { config: [["filter.planted.process", "PROGRAM"]], attributes: "* filter=planted\n", name: "a filter process" },
  { config: [["diff.planted.textconv", "PROGRAM"]], attributes: "* diff=planted\n", name: "a diff textconv" },
  { config: [["diff.external", "PROGRAM"]], name: "an external diff" },
  { config: [["merge.planted.driver", "PROGRAM %O %A %B"]], attributes: "* merge=planted\n", name: "a merge driver" },
  { config: [["hook.planted.command", "PROGRAM"], ["hook.planted.event", "pre-commit"]], name: "a config hook" },
  { config: [["core.sshCommand", "PROGRAM"]], name: "an ssh command", commands: REMOTE_COMMANDS },
  { config: [["credential.helper", "!PROGRAM"]], name: "a credential helper", commands: REMOTE_COMMANDS },
  { config: [["remote.origin.uploadpack", "PROGRAM"]], name: "an upload-pack program", commands: REMOTE_COMMANDS }
];

for (const planting of REFUSED_PLANTINGS) {
  test(`the editor's own Git refuses a repository whose config names ${planting.name}, and runs none of it`, async (t) => {
    const { marker, source } = await plantedRepository(t);
    const program = await plantedProgram(path.join(source, ".git"), marker, "program");
    for (const [key, value] of planting.config) await git(source, ["config", key, value.replace("PROGRAM", program)]);
    if (planting.attributes) await writeFile(path.join(source, ".git", "info", "attributes"), planting.attributes);
    await writeFile(path.join(source, "tracked.txt"), "changed\n");
    for (const args of planting.commands || LOCAL_COMMANDS) {
      const result = await editorGit(source, args);
      assert.equal(result.ok, false, `git ${args.join(" ")} ran`);
      assert.equal(result.code, "vibe64_command_git_repository_config_refused", result.error);
      assert.match(result.error, new RegExp(`git config --local --unset-all ${planting.config[0][0]}`, "iu"));
    }
    assert.deepEqual(await planted(marker), []);
  });
}

test("a checkpoint refuses a session whose config names a filter driver, inside its one job too, and runs none", async (t) => {
  const { marker, source } = await plantedRepository(t);
  const program = await plantedProgram(path.join(source, ".git"), marker, "filter");
  await git(source, ["config", "filter.planted.clean", program]);
  await writeFile(path.join(source, ".gitattributes"), "* filter=planted\n");
  await writeFile(path.join(source, "tracked.txt"), "checkpointed\n");
  const checkpoint = (runCommand) => createGitTurnCheckpointAsOneJob({
    outerTurnId: "turn-1",
    runCommand,
    sessionId: "session-1",
    timestamp: "2026-12-01T09:00:00.000Z",
    worktreePath: source
  });
  // The one job's own Git runs with no gateway in between: only the checkpoint's own read refuses it there.
  await assert.rejects(checkpoint((request) => runVibe64Command({ ...request, env: { ...request.env, ...NO_PERSON_GIT_CONFIG_ENV } })),
    { code: "vibe64_checkpoint_git_config_refused" });
  assert.deepEqual(await planted(marker), []);
});

test("the editor's own Git signs nothing and starts no signing program its repository names", async (t) => {
  const { marker, source } = await plantedRepository(t);
  const signer = await plantedProgram(path.join(source, ".git"), marker, "signer");
  for (const [key, value] of [["commit.gpgSign", "true"], ["tag.gpgSign", "true"], ["gpg.program", signer],
    ["gpg.format", "ssh"], ["gpg.ssh.program", signer], ["log.showSignature", "true"]]) {
    await git(source, ["config", key, value]);
  }
  for (const args of [["commit", "-q", "--allow-empty", "-m", "Editor"], ["tag", "-a", "-m", "Editor", "v1"], ["log", "-1"]]) {
    const result = await editorGit(source, args);
    assert.equal(result.ok, true, `git ${args.join(" ")}: ${result.output}`);
  }
  assert.deepEqual(await planted(marker), []);
});

test("Save's github-https Git asks no credential helper the repository names, and hands it nothing", async (t) => {
  const { marker, source } = await plantedRepository(t);
  const helper = await plantedProgram(path.join(source, ".git"), marker, "helper");
  await git(source, ["config", "credential.helper", `!${helper}`]);
  const env = { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV, ...gitEnv({ request: { gitTransport: "github-https" } }) };
  // gh's own helper may be missing here; either way no answer comes, and the planted one must not be asked.
  spawnSync("git", ["credential", "fill"], { cwd: source, env, input: "protocol=https\nhost=github.com\n\n", timeout: 5000 });
  assert.deepEqual(await planted(marker), []);
});

test("the editor's own Git reads no global config another account can write, and keeps its own", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-editor-git-home-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const shared = path.join(root, "shared");
  const own = path.join(root, "own");
  await mkdir(shared, { mode: 0o777 });
  await chmod(shared, 0o777);
  await mkdir(own, { mode: 0o700 });
  await writeFile(path.join(own, ".gitconfig"), "[user]\n\tname = Person\n", { mode: 0o600 });
  assert.equal(gitConfigEnv.editorGitProgramsOffEnv({ HOME: shared, XDG_CONFIG_HOME: path.join(shared, ".config") }).GIT_CONFIG_GLOBAL, "/dev/null");
  await writeFile(path.join(own, "group-writable"), "", { mode: 0o664 });
  await chmod(path.join(own, "group-writable"), 0o664);
  assert.equal(gitConfigEnv.editorGitProgramsOffEnv({ GIT_CONFIG_GLOBAL: path.join(own, "group-writable") }).GIT_CONFIG_GLOBAL, "/dev/null");
  const kept = gitConfigEnv.editorGitProgramsOffEnv({ HOME: own, XDG_CONFIG_HOME: path.join(own, ".config") });
  assert.equal(Object.hasOwn(kept, "GIT_CONFIG_GLOBAL"), false);
  assert.equal(kept.GIT_NO_REPLACE_OBJECTS, "1");
});

// On a managed host (one whose profile names a privileged helper) every session runs as the editor's own account, so
// the editor's home and its config folder are a session's to write: a filter or an ssh command planted in its
// ~/.gitconfig would run inside Save, Update or a checkpoint, with Save's push credential in the environment. The
// editor's Git there reads no global config at all; on a person's own computer it still reads the person's own.
test("on a managed host the editor's own Git reads no global config, its own account's included, and runs none of it", async (t) => {
  t.after(() => configureVibe64Host(null));
  const { marker, source } = await plantedRepository(t);
  const home = await mkdtemp(path.join(os.tmpdir(), "v64-editor-git-daemon-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  await chmod(home, 0o700);
  const filter = await plantedProgram(home, marker, "global-filter");
  const sshCommand = path.join(home, "planted-ssh");
  await writeFile(sshCommand, `#!/bin/sh\necho global-ssh >> '${marker}'\nexit 1\n`);
  await chmod(sshCommand, 0o755);
  await writeFile(path.join(home, ".gitconfig"), `[filter "planted"]\n\tclean = ${filter}\n[core]\n\tsshCommand = ${sshCommand}\n`,
    { mode: 0o600 });
  await writeFile(path.join(source, ".git", "info", "attributes"), "* filter=planted\n");
  // The host's own ssh, a stand-in that reaches nothing.
  const bin = path.join(home, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "ssh"), "#!/bin/sh\nexit 1\n");
  await chmod(path.join(bin, "ssh"), 0o755);
  const actor = { actor: "app", requiresRealUser: false, user: { home, username: os.userInfo().username } };
  const editorEnv = () => resolveCommandEnv({ actor, baseEnv: { PATH: process.env.PATH }, request: normalizeVibe64CommandRequest({
    actor: "app", args: [], command: "git", cwd: source, purpose: "source"
  }) });
  const editorGitRuns = async (env, content) => {
    await writeFile(path.join(source, "tracked.txt"), content);
    const gitEnvironment = { ...env, GIT_CONFIG_NOSYSTEM: "1", PATH: `${bin}:${process.env.PATH}` };
    for (const args of [["add", "tracked.txt"], ["ls-remote", "ssh://git@example.invalid/planted.git"]]) {
      spawnSync("git", args, { cwd: source, env: gitEnvironment, timeout: 20_000 });
    }
    // Git may start the ssh command more than once for one ls-remote.
    const ran = [...new Set(await planted(marker))];
    await rm(marker, { force: true });
    return ran;
  };

  // A person's own computer: their own config is theirs, so the planting is real.
  assert.deepEqual(await editorGitRuns(editorEnv(), "two\n"), ["global-filter", "global-ssh"]);

  configureVibe64Host({ execHelperPath: path.join(home, "vibe64-exec-helper") });
  const managed = editorEnv();
  assert.equal(managed.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.deepEqual(await editorGitRuns(managed, "three\n"), []);
  // Every way the editor's Git env is made: the bare builders too, with no HOME yet and with one.
  assert.equal(gitConfigEnv.editorGitProgramsOffEnv({}).GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(gitConfigEnv.editorGitProgramsOffEnv({ HOME: home }).GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(gitEnv({ request: { gitTransport: "github-token", gitAuthToken: "t", purpose: "github" } }).GIT_CONFIG_GLOBAL,
    "/dev/null");
  // An AI's own Git (purpose codex) is the session's: its global config is left to it.
  assert.equal(Object.hasOwn(gitEnv({ request: { purpose: "codex" } }), "GIT_CONFIG_GLOBAL"), false);
});

test("every program-naming key a repository's config can set is refused, and an empty helper is not", () => {
  for (const key of ["filter.x.clean", "filter.x.smudge", "filter.x.process", "diff.external", "diff.x.textconv",
    "diff.x.command", "merge.x.driver", "hook.x.command", "core.sshCommand", "core.gitProxy", "core.alternateRefsCommand",
    "remote.origin.uploadpack", "remote.origin.receivepack", "credential.helper", "credential.https://example.test.helper",
    "lfs.customtransfer.x.path"]) {
    assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason(key, "program"), key);
  }
  assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason("credential.helper", ""), "");
  assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason("user.name", "Person"), "");
  // One that only talks to the remote runs no work-tree driver, so those are not refused there.
  assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason("filter.x.clean", "program", { networkOnly: true }), "");
  assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason("core.sshCommand", "program", { networkOnly: true }));
  // One that never reaches a remote starts no remote's program; a hook it can still run.
  assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason("core.sshCommand", "program", { localOnly: true }), "");
  assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason("credential.helper", "!program", { localOnly: true }), "");
  assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason("hook.x.command", "program", { localOnly: true }));
  // A transport that clears every helper first asks none of the repository's.
  assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason("credential.helper", "!program", { helpersCleared: true }), "");
});
