// F34, 26 Dec 2026: three commit paths in a session's source gave three answers. The AI's commits named the person who
// last spoke (the managed Git gateway), the guidance refresh's commit named the editor's account ("<its login> via
// Vibe64"), and a pass finish's record commit had no identity at all until it was threaded through by hand. The rule now
// is one: every command the editor starts in a session's source takes the commit identity of the session's durable
// speaker record, which the work that starts it loaded (Execution's sessionCommitIdentity.js, Terminals'
// sessionCommitIdentityRecord.js), whoever the caller is. Nothing is looked up per command, so another server reads the
// same answer.
// F58, 27 Dec 2026: F34 gave a command whose work named nobody four empty GIT_* names, so Git refused its commit ("empty
// ident name (for <>) not allowed"). Every turn's recovery checkpoint failed in each session nobody had spoken in since
// F34 went live: its speaker record, written before records held an identity, names nobody. Such a commit now names
// Vibe64 itself ("Vibe64" at the workspace's stand-in address), never an empty name, never the editor's account; the
// next speaker write fills the record.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createAccountGitIdentityStore } from "../../packages/vibe64-core/src/server/accountGitIdentities.js";
import {
  heldSessionCommitIdentity,
  sessionCommitIdentityEnv,
  withSessionCommitIdentity
} from "../../packages/vibe64-execution/src/server/sessionCommitIdentity.js";
import { createGitTurnCheckpoint, createGitTurnCheckpointAsOneJob } from "../../packages/vibe64-execution/src/server/gitTurnCheckpoint.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { resolveCommandEnv, resolveCommandEnvAsync } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
import { commitAgentGuidanceRefresh } from "../../packages/vibe64-terminals/src/server/agentGuidanceCommit.js";
import { createCodexGitCommandService } from "../../packages/vibe64-terminals/src/server/codexGitCommand.js";
import {
  configureSpeakerCommitIdentity,
  sessionCommitIdentityRecord,
  withSessionSpeaker
} from "../../packages/vibe64-terminals/src/server/sessionCommitIdentityRecord.js";
import {
  recordSessionGitCommandActor,
  recordSessionSpeakerIdentity
} from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";
import { checkpointSessionTurn } from "../../packages/vibe64-terminals/src/server/sessionTurnCheckpoint.js";
import { createVirtualCommit, saveCommand } from "../../packages/vibe64-terminals/src/server/sessionWorkGit.js";
import { createSaveCommit } from "../../packages/vibe64-terminals/src/server/sessionWorkPublication.js";

const PUBLIC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const IDENTITY_ENV = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const USER_MODE = Object.freeze({ VIBE64_GITHUB_ACCOUNT_MODE: "user" });
const SETUP = ["-c", "user.name=Setup", "-c", "user.email=setup@example.invalid"];
// Vibe64's own identity in workspace "shop": what a commit names when its work gives no person.
const VIBE64 = Object.freeze({ email: "vibe64@shop.users.vibe64.invalid", name: "Vibe64" });
const VIBE64_LINE = `${VIBE64.name} <${VIBE64.email}>|${VIBE64.name} <${VIBE64.email}>`;
const VIBE64_ENV = Object.freeze({ GIT_AUTHOR_EMAIL: VIBE64.email, GIT_AUTHOR_NAME: VIBE64.name, GIT_COMMITTER_EMAIL: VIBE64.email, GIT_COMMITTER_NAME: VIBE64.name });
const LOGGER = Object.freeze({ level: "info", info() {}, warn() {}, error() {}, debug() {} });
const identityOf = (env) => Object.fromEntries(IDENTITY_ENV.map((name) => [name, env[name]]));
// A session whose speaker record was written before records held an identity: its actor, no commit identity.
const preF34Session = (sessionId = "session-1") => ({
  metadata: {
    session_git_command_actor_scope: "user", session_git_command_actor_session_id: sessionId,
    session_git_command_actor_updated_at: "2026-12-20T10:00:00.000Z", session_git_command_actor_user_key: "ana"
  },
  sessionId
});
let base;
let sourceRoot;
let systemRoot;
let accountStore;
const saved = {};

const git = (...args) => execFileSync("git", [...SETUP, ...args], { cwd: sourceRoot, encoding: "utf8" }).trim();
const named = (commit) => git("log", "-1", "--format=%an <%ae>|%cn <%ce>", commit);

/** A session store over one folder, as each server's store reads the shared state: nothing kept between calls. */
function sharedStore(folder, counts) {
  const file = (sessionId, name) => path.join(folder, sessionId, name);
  return {
    async mutateSession(_sessionId, operation) {
      counts.mutations = (counts.mutations || 0) + 1;
      return operation();
    },
    async readMetadataValue(sessionId, name) {
      counts.reads += 1;
      return readFile(file(sessionId, name), "utf8").catch(() => "");
    },
    async writeMetadataValue(sessionId, name, value) {
      counts.writes = { ...counts.writes, [name]: (counts.writes?.[name] || 0) + 1 };
      await mkdir(path.join(folder, sessionId), { recursive: true });
      await writeFile(file(sessionId, name), String(value));
    },
    /** The session as a request's load reads it: every metadata value, once. */
    async loadSession(sessionId) {
      counts.loads += 1;
      const names = await readdir(path.join(folder, sessionId)).catch(() => []);
      const metadata = {};
      for (const name of names) metadata[name] = await readFile(file(sessionId, name), "utf8");
      return {
        metadata: { ...metadata, source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" },
        sessionId
      };
    }
  };
}

/** The Account store the editor reads, counting each read. */
function countedAccounts(counts) {
  return {
    async read(personKey) {
      counts.accountReads += 1;
      return accountStore.read(personKey);
    }
  };
}

async function touch(file, text) {
  await writeFile(path.join(sourceRoot, file), text);
  git("add", file);
}

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "v64-session-commit-identity-"));
  sourceRoot = path.join(base, "projects", "shop", "sessions", "active", "session-1", "source");
  systemRoot = path.join(base, "state");
  const home = path.join(base, "home");
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  // The editor's own account has a Git identity of its own, and the repository one more: neither may name a commit.
  for (const name of ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "USER", ...IDENTITY_ENV]) saved[name] = process.env[name];
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Editor Account\n\temail = editor@host.invalid\n");
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1", USER: "editoracct" });
  for (const name of ["GIT_CONFIG_GLOBAL", ...IDENTITY_ENV]) delete process.env[name];
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "user.name", "Repository Config");
  git("config", "user.email", "repo@example.invalid");
  await touch("README.md", "# Shop\n");
  git("commit", "-q", "-m", "Start");
  accountStore = createAccountGitIdentityStore({ systemRoot });
  await accountStore.write("ana", { email: "ana@shop.example", name: "Ana Diaz" });
  await accountStore.write("bob", { email: "bob@shop.example", name: "Bob Ray" });
  configureSpeakerCommitIdentity({ accountStore, workspace: "shop" });
});

after(async () => {
  configureSpeakerCommitIdentity({ accountStore: null, workspace: "" });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(base, { recursive: true, force: true });
});

test("a command's identity: none outside a session's source, the work's speaker inside, Vibe64's own without one", () => {
  const record = { identity: { author: { email: "ana@shop.example", name: "Ana Diaz" }, committer: { email: "ana@shop.example", name: "Ana Diaz" } }, sessionId: "session-1" };
  assert.deepEqual(sessionCommitIdentityEnv({ args: ["commit"], command: "git", cwd: base }), {});
  assert.deepEqual(sessionCommitIdentityEnv({ args: ["commit"], command: "git", cwd: sourceRoot }), VIBE64_ENV);
  withSessionCommitIdentity(record, () => {
    assert.equal(sessionCommitIdentityEnv({ args: ["status"], command: "git", cwd: sourceRoot }).GIT_AUTHOR_NAME, "Ana Diaz");
    // -C names where Git runs; a node child started in the source takes it too (Save's operation, a checkpoint's job).
    assert.equal(sessionCommitIdentityEnv({ args: ["-C", sourceRoot, "commit"], command: "git", cwd: "/" }).GIT_AUTHOR_EMAIL, "ana@shop.example");
    assert.equal(sessionCommitIdentityEnv({ args: ["job.js"], command: "node", cwd: sourceRoot }).GIT_COMMITTER_NAME, "Ana Diaz");
    // Another session's source is never this work's: Vibe64 names its commits.
    const other = path.join(base, "projects", "shop", "sessions", "active", "session-2", "source");
    assert.deepEqual(sessionCommitIdentityEnv({ args: ["commit"], command: "git", cwd: other }), VIBE64_ENV);
  });
});

// The guard: whatever work starts a command in a session's source, its four names are never empty.
test("no command in a session's source is ever given an empty GIT_AUTHOR_* or GIT_COMMITTER_* name", async () => {
  const anaRecord = { identity: { author: { email: "ana@shop.example", name: "Ana Diaz" }, committer: { email: "ana@shop.example", name: "Ana Diaz" } }, sessionId: "session-1" };
  const halfRecord = { identity: { author: { email: "", name: "Ana Diaz" }, committer: { email: "ana@shop.example", name: "" } }, sessionId: "session-1" };
  const works = {
    "no work (a daemon's job)": (operation) => operation(),
    "another session's work": (operation) => withSessionCommitIdentity({ ...anaRecord, sessionId: "session-2" }, operation),
    "a record naming nobody": (operation) => withSessionSpeaker({ metadata: {}, sessionId: "session-1" }, operation),
    "a speaker record from before F34": (operation) => withSessionSpeaker(preF34Session(), operation),
    "a record with half an identity": (operation) => withSessionCommitIdentity(halfRecord, operation),
    "an empty record": (operation) => withSessionCommitIdentity({}, operation)
  };
  const copy = path.join(base, "projects", "shop", "sessions", "active", "session-1", "connected", "library");
  const requests = [
    { args: ["commit", "-m", "x"], command: "git", cwd: sourceRoot },
    { args: ["-C", sourceRoot, "commit-tree", "HEAD^{tree}"], command: "git", cwd: "/" },
    { args: ["merge", "--no-ff", "main"], command: "git", cwd: copy },
    { args: ["job.js"], command: "node", cwd: sourceRoot },
    { args: ["-lc", "git commit"], command: "bash", cwd: path.join(sourceRoot, "src") }
  ];
  const actor = { actor: "daemon", requiresRealUser: false, user: { home: process.env.HOME, username: "editoracct" } };
  for (const [work, run] of Object.entries(works)) {
    await run(async () => {
      for (const request of requests) {
        const env = sessionCommitIdentityEnv(request);
        assert.deepEqual(env, VIBE64_ENV, `${work}: ${request.command} ${request.args.join(" ")}`);
      }
      for (const mode of ["capture", "pty"]) {
        const options = {
          actor, baseEnv: { PATH: process.env.PATH, USER: "editoracct" },
          request: normalizeVibe64CommandRequest({ actor: "daemon", args: [], command: "bash", cwd: sourceRoot, envPolicy: "session", mode })
        };
        for (const env of [resolveCommandEnv(options), await resolveCommandEnvAsync(options)]) {
          for (const name of IDENTITY_ENV) assert.ok(String(env[name] || "").trim(), `${work}, ${mode}: ${name} is empty`);
          assert.deepEqual(identityOf(env), VIBE64_ENV, `${work}, ${mode}`);
        }
      }
    });
  }
});

test("the guidance refresh's commit names the session's speaker, never the editor's account or the repository's config", async () => {
  configureSpeakerCommitIdentity({ accountStore, workspace: "shop" });
  const counts = { accountReads: 0, loads: 0, reads: 0 };
  const store = sharedStore(path.join(base, "store-refresh"), counts);
  const runtime = { store };
  const recorded = await recordSessionGitCommandActor({
    env: USER_MODE, runtime, session: { metadata: { repository_mode: "local_source" }, sessionId: "session-1" },
    sourceRoot, vibe64User: { username: "ana" }
  });
  assert.equal(recorded.ok, true);
  await touch("AGENTS.md", "guidance one\n");
  await writeFile(path.join(sourceRoot, "AGENTS.md"), "guidance two\n");
  const session = await store.loadSession("session-1");
  const result = await withSessionSpeaker(session, () => commitAgentGuidanceRefresh(sourceRoot, ["AGENTS.md"]));
  assert.deepEqual(result.committed, ["AGENTS.md"]);
  assert.equal(named(result.commit), "Ana Diaz <ana@shop.example>|Ana Diaz <ana@shop.example>");
});

test("a commit in the source with no speaker record, or one from before F34, names Vibe64, never the editor's account", async () => {
  await writeFile(path.join(sourceRoot, "AGENTS.md"), "guidance three\n");
  const reads = await runVibe64Command({
    actor: "daemon", args: ["-C", sourceRoot, "status", "--porcelain"], command: "git", cwd: sourceRoot, envPolicy: "session",
    gitSafeDirectories: [sourceRoot], mode: "capture", purpose: "source", runtimes: ["git"]
  });
  assert.equal(reads.ok, true, reads.output || reads.error);
  // No work carries a record (a daemon's job): the commit is made, naming Vibe64.
  const unheld = await commitAgentGuidanceRefresh(sourceRoot, ["AGENTS.md"]);
  assert.deepEqual(unheld.committed, ["AGENTS.md"]);
  assert.equal(named(unheld.commit), VIBE64_LINE);
  // A speaker record written before records held an identity, and one naming nobody: the same.
  for (const [index, session] of [preF34Session(), { metadata: {}, sessionId: "session-1" }].entries()) {
    await writeFile(path.join(sourceRoot, "AGENTS.md"), `guidance four ${index}\n`);
    const result = await withSessionSpeaker(session, () => commitAgentGuidanceRefresh(sourceRoot, ["AGENTS.md"]));
    assert.deepEqual(result.committed, ["AGENTS.md"]);
    assert.equal(named(result.commit), VIBE64_LINE);
  }
});

test("a speaker change between two commits, on two servers over one shared store: the second commit names the new speaker", async () => {
  const counts = { accountReads: 0, loads: 0, reads: 0 };
  configureSpeakerCommitIdentity({ accountStore: countedAccounts(counts), workspace: "shop" });
  const folder = path.join(base, "store-shared");
  const serverA = { store: sharedStore(folder, counts) };
  const serverB = { store: sharedStore(folder, counts) };
  const local = { metadata: { repository_mode: "local_source" }, sessionId: "session-1" };
  await recordSessionGitCommandActor({ env: USER_MODE, runtime: serverA, session: local, sourceRoot, vibe64User: { username: "ana" } });
  assert.equal(counts.accountReads, 1, "the speaker change read Ana's Account once");

  // Server B takes the turn: one load of the session's record, then every command takes the identity from it.
  const first = await serverB.store.loadSession("session-1");
  const readsBefore = counts.reads;
  const accountReadsBefore = counts.accountReads;
  await withSessionSpeaker(first, async () => {
    for (let index = 0; index < 1000; index += 1) sessionCommitIdentityEnv({ args: ["status"], command: "git", cwd: sourceRoot });
  });
  assert.deepEqual([counts.reads - readsBefore, counts.accountReads - accountReadsBefore], [0, 0],
    "1,000 git reads read no identity beyond the turn's own load");

  const commits = [];
  for (const [index, file] of ["one.txt", "two.txt", "three.txt"].entries()) {
    await touch(file, `${index}\n`);
    const done = await withSessionSpeaker(first, () => runVibe64Command({
      actor: "daemon", args: ["-C", sourceRoot, "commit", "-q", "-m", `Commit ${file}`], command: "git", cwd: sourceRoot,
      envPolicy: "session", gitSafeDirectories: [sourceRoot], mode: "capture", purpose: "source", runtimes: ["git"]
    }));
    assert.equal(done.ok, true, done.output || done.error);
    commits.push(git("rev-parse", "HEAD"));
  }
  assert.deepEqual([counts.reads - readsBefore, counts.accountReads - accountReadsBefore], [0, 0],
    "N commits read no identity beyond the turn's own load");
  for (const commit of commits) assert.equal(named(commit), "Ana Diaz <ana@shop.example>|Ana Diaz <ana@shop.example>");

  // Bob speaks, on server A. Server B's next request loads the record again, and names Bob.
  await recordSessionGitCommandActor({ env: USER_MODE, runtime: serverA, session: local, sourceRoot, vibe64User: { username: "bob" } });
  assert.equal(counts.accountReads, accountReadsBefore + 1, "the speaker change read Bob's Account once");
  const second = await serverB.store.loadSession("session-1");
  await touch("four.txt", "4\n");
  const done = await withSessionSpeaker(second, () => runVibe64Command({
    actor: "daemon", args: ["-C", sourceRoot, "commit", "-q", "-m", "After Bob spoke"], command: "git", cwd: sourceRoot,
    envPolicy: "session", gitSafeDirectories: [sourceRoot], mode: "capture", purpose: "source", runtimes: ["git"]
  }));
  assert.equal(done.ok, true, done.output || done.error);
  assert.equal(named("HEAD"), "Bob Ray <bob@shop.example>|Bob Ray <bob@shop.example>");
  assert.deepEqual(JSON.parse(await serverB.store.readMetadataValue("session-1", "session_git_identities")).map((one) => one.name),
    ["Ana Diaz", "Bob Ray"], "the push check's record lists both");
});

test("a person with no Account identity is named \"<person> via Vibe64\", never the editor's account", async () => {
  configureSpeakerCommitIdentity({ accountStore, workspace: "shop" });
  const store = sharedStore(path.join(base, "store-standin"), { accountReads: 0, loads: 0, reads: 0 });
  await recordSessionGitCommandActor({
    env: USER_MODE, runtime: { store }, session: { metadata: { repository_mode: "local_source" }, sessionId: "session-1" },
    sourceRoot, vibe64User: { username: "cleo" }
  });
  const record = sessionCommitIdentityRecord(await store.loadSession("session-1"));
  assert.equal(record.identity.author.name, "cleo via Vibe64");
  assert.equal(record.identity.committer.name, "Vibe64");
  assert.equal(record.identity.source, "stand-in");
});

test("a turn's checkpoint commit names the session's speaker", async () => {
  const session = { metadata: {
    session_git_commit_identity: JSON.stringify({ author: { email: "ana@shop.example", name: "Ana Diaz" },
      committer: { email: "ana@shop.example", name: "Ana Diaz" }, personKey: "ana", schema: 1, source: "account", version: 1 })
  }, sessionId: "session-1" };
  await writeFile(path.join(sourceRoot, "five.txt"), "5\n");
  const checkpoint = await withSessionSpeaker(session, () => createGitTurnCheckpoint({
    outcome: "completed", outerTurnId: "turn-1", project: {}, runCommand: runVibe64Command, sessionId: "session-1",
    timestamp: new Date().toISOString(), worktreePath: sourceRoot
  }));
  assert.equal(named(checkpoint.commit), "Ana Diaz <ana@shop.example>|Ana Diaz <ana@shop.example>");
});

// F58's live path: the turn's checkpoint as the daemon makes it (sessionTurnCheckpoint.js, one job), over a session
// loaded with its record. A record from before F34 named nobody, and every checkpoint failed "empty ident name".
test("a turn's checkpoint, as the daemon makes it, commits naming Vibe64 for a pre-F34 record and the speaker for one with an identity", async () => {
  const where = { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" };
  const anaRecord = JSON.stringify({ author: { email: "ana@shop.example", name: "Ana Diaz" },
    committer: { email: "ana@shop.example", name: "Ana Diaz" }, personKey: "ana", schema: 1, source: "account", version: 1 });
  const checkpoint = async (session, outerTurnId) => {
    const events = [];
    const runtime = {
      getSessionWithoutSource: async () => session,
      store: { writeBackgroundTaskEvent: async (_id, _task, value) => (events.push(value), value.patch) }
    };
    await writeFile(path.join(sourceRoot, `${outerTurnId}.txt`), `${outerTurnId}\n`);
    const result = await checkpointSessionTurn({
      outerTurnId, project: { readCurrentProject: async () => ({}) }, publishSessionChanged: async () => {}, runtime, session,
      sessionId: "session-1", timestamp: new Date().toISOString(), trackShutdownWork: (work) => work
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(events.at(-1).event.kind, "checkpoint-created", events.at(-1).event.message);
    return named(result.checkpoint.commit);
  };
  const preF34 = preF34Session();
  assert.equal(await checkpoint({ ...preF34, metadata: { ...preF34.metadata, ...where } }, "turn-pre-f34"), VIBE64_LINE);
  assert.equal(await checkpoint({ metadata: { ...where }, sessionId: "session-1" }, "turn-nobody"), VIBE64_LINE);
  assert.equal(await checkpoint({ metadata: { ...where, session_git_commit_identity: anaRecord }, sessionId: "session-1" }, "turn-ana"),
    "Ana Diaz <ana@shop.example>|Ana Diaz <ana@shop.example>");
});

test("a checkpoint job no work's record holds commits naming Vibe64, never an empty name", async () => {
  await writeFile(path.join(sourceRoot, "unheld.txt"), "unheld\n");
  assert.equal(heldSessionCommitIdentity(), null, "no work holds a record here");
  const checkpoint = await createGitTurnCheckpointAsOneJob({
    outcome: "completed", outerTurnId: "turn-unheld", project: {}, runCommand: runVibe64Command, sessionId: "session-1",
    timestamp: new Date().toISOString(), worktreePath: sourceRoot
  });
  assert.equal(named(checkpoint.commit), VIBE64_LINE);
});

test("Save's and Update's commits, and Save's operation child's, made for a pre-F34 record name Vibe64", async () => {
  const service = createCodexGitCommandService({ env: {}, logger: LOGGER, project: {}, runGatewayCommand: runVibe64Command });
  const preF34 = preF34Session();
  const session = { ...preF34, metadata: { ...preF34.metadata, repository_mode: "local_source", source_path: sourceRoot,
    source_path_authority: "managed_session_source", source_kind: "session_clone" } };
  const execution = await service.sessionWorkSaveContext({ createsCommits: true, session });
  assert.equal(execution.ok, true, execution.error);
  const context = { mode: "managed_git", remoteUrl: "", sessionId: "session-1", worktreePath: sourceRoot };
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const options = { commandOptions: execution.commandOptions, project: {} };
  const saved = await createSaveCommit(execution.runCommand, context, { ...options, mergedTree: tree, message: "Save", parentCommit: head });
  const virtual = await createVirtualCommit(execution.runCommand, context, { ...options, baseCommit: head, message: "Update", tree });
  const script = `process.stdout.write(require("node:child_process").execFileSync("git", ["commit-tree", ${JSON.stringify(tree)}, "-p", ${JSON.stringify(head)}, "-m", "Child"], { encoding: "utf8" }))`;
  const child = await saveCommand(execution.runCommand, context, process.execPath, ["-e", script], options);
  assert.equal(child.ok, true, child.output || child.error);
  assert.deepEqual([saved, virtual, String(child.stdout).trim()].map(named), [VIBE64_LINE, VIBE64_LINE, VIBE64_LINE]);
});

test("Save's and Update's commands run as the work of the session record their request loaded", async () => {
  const seen = [];
  const service = createCodexGitCommandService({
    env: {}, logger: { level: "info", info() {}, warn() {}, error() {}, debug() {} }, project: {},
    runGatewayCommand: async () => {
      seen.push(heldSessionCommitIdentity());
      return { ok: true, stdout: "" };
    }
  });
  const session = { metadata: {
    repository_mode: "local_source", source_path: sourceRoot, source_path_authority: "managed_session_source",
    source_kind: "session_clone",
    session_git_commit_identity: JSON.stringify({ author: { email: "bob@shop.example", name: "Bob Ray" },
      committer: { email: "bob@shop.example", name: "Bob Ray" }, personKey: "bob", schema: 1, source: "account", version: 1 })
  }, sessionId: "session-1" };
  const execution = await service.sessionWorkSaveContext({ createsCommits: true, session });
  assert.equal(execution.ok, true, execution.error);
  await execution.runCommand({ args: ["status"], command: "git", cwd: sourceRoot });
  assert.equal(seen[0]?.sessionId, "session-1");
  assert.equal(seen[0]?.identity?.author.name, "Bob Ray");
});


test("a command in a session's source, whatever its mode, never takes the editor account's Git config or login name", async () => {
  const ana = { identity: { author: { email: "ana@shop.example", name: "Ana Diaz" }, committer: { email: "ana@shop.example", name: "Ana Diaz" } }, sessionId: "session-1" };
  const actor = { actor: "daemon", requiresRealUser: false, user: { home: process.env.HOME, username: "editoracct" } };
  const options = (mode, cwd) => ({
    actor,
    baseEnv: { PATH: process.env.PATH, USER: "editoracct" },
    request: normalizeVibe64CommandRequest({ actor: "daemon", args: [], command: "bash", cwd, envPolicy: "session", mode })
  });
  for (const mode of ["capture", "pty"]) {
    // Not the repository's config, not the account's ("Editor Account"), not its login ("editoracct via Vibe64"): Vibe64.
    assert.deepEqual(identityOf(resolveCommandEnv(options(mode, sourceRoot))), VIBE64_ENV, `${mode}, sync`);
    assert.deepEqual(identityOf(await resolveCommandEnvAsync(options(mode, sourceRoot))), VIBE64_ENV, `${mode}, async`);
    await withSessionCommitIdentity(ana, async () => {
      assert.equal(resolveCommandEnv(options(mode, sourceRoot)).GIT_AUTHOR_NAME, "Ana Diaz", `${mode}, sync`);
      assert.equal((await resolveCommandEnvAsync(options(mode, sourceRoot))).GIT_COMMITTER_EMAIL, "ana@shop.example", `${mode}, async`);
    });
  }
  // Outside every session's source a command keeps the identity it always had.
  assert.equal((await resolveCommandEnvAsync(options("capture", base))).GIT_AUTHOR_NAME, "Editor Account");
});

test("Save's commits, its virtual commits and its operation child's, on two servers over one shared store, name the speaker each request loaded", async () => {
  configureSpeakerCommitIdentity({ accountStore, workspace: "shop" });
  const counts = { accountReads: 0, loads: 0, reads: 0 };
  const folder = path.join(base, "store-save");
  const [storeA, storeB] = [sharedStore(folder, counts), sharedStore(folder, counts)];
  const [serverA, serverB] = [storeA, storeB].map(() => createCodexGitCommandService({
    env: {}, logger: LOGGER, project: {}, runGatewayCommand: runVibe64Command
  }));
  const local = { metadata: { repository_mode: "local_source" }, sessionId: "session-1" };
  const context = { mode: "managed_git", remoteUrl: "", sessionId: "session-1", worktreePath: sourceRoot };
  const save = async (server, store) => {
    const execution = await server.sessionWorkSaveContext({ createsCommits: true, session: await store.loadSession("session-1") });
    assert.equal(execution.ok, true, execution.error);
    const head = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    const options = { commandOptions: execution.commandOptions, project: {} };
    const saved = await createSaveCommit(execution.runCommand, context, { ...options, mergedTree: tree, message: "Save", parentCommit: head });
    const virtual = await createVirtualCommit(execution.runCommand, context, { ...options, baseCommit: head, message: "Virtual", tree });
    // Save's operation runs in a child process (sessionWorkOperationCommand.js), whose own Git takes what it was given.
    const script = `process.stdout.write(require("node:child_process").execFileSync("git", ["commit-tree", ${JSON.stringify(tree)}, "-p", ${JSON.stringify(head)}, "-m", "Child"], { encoding: "utf8" }))`;
    const child = await saveCommand(execution.runCommand, context, process.execPath, ["-e", script], options);
    assert.equal(child.ok, true, child.output || child.error);
    return [saved, virtual, String(child.stdout).trim()].map(named);
  };

  await recordSessionGitCommandActor({ env: USER_MODE, runtime: { store: storeA }, session: local, sourceRoot, vibe64User: { username: "ana" } });
  const anaLine = "Ana Diaz <ana@shop.example>|Ana Diaz <ana@shop.example>";
  assert.deepEqual(await save(serverB, storeB), [anaLine, anaLine, anaLine]);
  // Bob speaks on server A; server B's next Save loads the record again and names him in every commit it makes.
  await recordSessionGitCommandActor({ env: USER_MODE, runtime: { store: storeA }, session: local, sourceRoot, vibe64User: { username: "bob" } });
  const bobLine = "Bob Ray <bob@shop.example>|Bob Ray <bob@shop.example>";
  assert.deepEqual(await save(serverB, storeB), [bobLine, bobLine, bobLine]);
  assert.deepEqual(await save(serverA, storeA), [bobLine, bobLine, bobLine]);
});

test("a speaker change is one write of the session's record; the same speaker again writes none, and an Account change one at their next message", async () => {
  const counts = { accountReads: 0, loads: 0, reads: 0 };
  const accounts = createAccountGitIdentityStore({ systemRoot: path.join(base, "state-cost") });
  await accounts.write("dana", { email: "dana@shop.example", name: "Dana One" });
  await accounts.write("eli", { email: "eli@shop.example", name: "Eli Two" });
  configureSpeakerCommitIdentity({ accountStore: accounts, workspace: "shop" });
  const store = sharedStore(path.join(base, "store-cost"), counts);
  const session = { metadata: { repository_mode: "local_source" }, sessionId: "session-1" };
  const speak = (username) => recordSessionGitCommandActor({ env: USER_MODE, runtime: { store }, session, sourceRoot, vibe64User: { username } });
  const recordWrites = () => counts.writes?.session_git_commit_identity || 0;

  await speak("dana");
  assert.deepEqual([recordWrites(), counts.mutations], [1, 1], "Dana's first message: one write, in one mutation");
  await speak("dana");
  assert.equal(recordWrites(), 1, "Dana again, her Account unchanged: nothing written");
  await accounts.write("dana", { email: "dana@shop.example", name: "Dana Renamed" });
  // Her next message (a steer of her own turn too) records the new identity, and the next commit names it.
  await recordSessionSpeakerIdentity({ env: USER_MODE, runtime: { store }, session, vibe64User: { username: "dana" } });
  assert.equal(recordWrites(), 2);
  const record = sessionCommitIdentityRecord(await store.loadSession("session-1"));
  assert.deepEqual([record.identity.author.name, record.identity.version], ["Dana Renamed", 2]);
  await speak("eli");
  assert.equal(recordWrites(), 3, "Eli speaks: one write");
});

// Every place in the editor's own code that asks Git for a commit, by what it runs: a commit in a session's source goes
// through the session's rule (its work carries the speaker record); the rest are outside any session's source, each
// with the identity it uses and why. A new one fails here until it is placed. (A host's own commit paths are listed by
// the host's own rule test: public names none of them.) Each session-source path is run above with a record that names
// nobody (one from before F34) and with no work holding a record: the checkpoint (as the daemon's job), Save, Update,
// Save's operation child and the guidance refresh here, a pass finish in genesisPassFinishIdentity.unit.test.js; each
// commits naming Vibe64 (F58).
const COMMIT_PATHS = Object.freeze({
  "packages/vibe64-terminals/src/server/agentGuidanceCommit.js": "session source: the guidance refresh, run as the message's work (withMessageSpeaker), and a workspace preparation's `genesis migrate` (a pass record conversion or a Prepare workspace format migration), run as the session's work (workspaceSetupMigration.js, withSessionSpeaker)",
  "packages/vibe64-terminals/src/server/sessionWorkGit.js": "session source: Save's and Update's virtual commits, through sessionWorkSaveContext's runner (withSessionSpeaker)",
  "packages/vibe64-terminals/src/server/sessionWorkPublication.js": "session source: Save's own commits, through sessionWorkSaveContext's runner (withSessionSpeaker)",
  "packages/vibe64-execution/src/server/gitTurnCheckpoint.js": "session source: a turn's, Save's or Update's checkpoint, run as the session's work (sessionTurnCheckpoint.js, sessionWorkSaveContext); Vibe64 when no record names a person, as the daemon's job may run",
  "packages/vibe64-terminals/src/server/sessionSource.js": "outside: a stand-alone project's first empty commit in the person's own project folder on their own computer, made before any session or speaker exists; Git's own identity of the person running Vibe64 there",
  "packages/vibe64-project/src/server/managedProject.js": "outside: a new project's first commit, in a temporary folder before any session exists; the creating person's Account identity (creatorCommitIdentity), refused without a person, never the editor's account",
  "packages/vibe64-project/src/server/localRepositoryRemote.js": "outside: Merge remote changes in the person's own project folder on their own computer (a local project), as they asked; Git's own identity of the person running Vibe64 there"
});
// Files whose "commit" words make no commit and no tag object: lists of Git's operations, and a release's lightweight
// tags (tagSavedCommit.js, outside any session: update-ref --stdin's commit word, which names nobody).
const NOT_COMMITS = Object.freeze({
  "packages/vibe64-packaging/src/server/tagSavedCommit.js": "a release's lightweight tags, written with update-ref --stdin's commit word, which names nobody",
  "packages/vibe64-terminals/src/server/codexGitCommandOperations.js": "the managed gateway's list of Git operations",
  "packages/vibe64-execution/src/server/env/gitConfigEnv.js": "the list of Git's local operations"
});
// Genesis makes the pass record's commit through Vibe64's process starter (genesisProcessStarter.js), which applies the
// rule to each git it starts; it holds no `git commit` of Vibe64's own.
// A Git command line that makes a commit or a tag object: commit-tree, commit followed by one of its options, a merge
// that may make a merge commit (not --ff-only, not --abort), or an annotated tag.
const COMMIT_CALL = /["']commit-tree["']|["']commit["']\s*,\s*["']-|["']merge["']\s*,\s*(?:["']--no-ff|fastForward)|["']tag["']\s*,\s*["']-[as]["']/u;

async function sourceFiles(folder) {
  const found = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "tests" || entry.name.startsWith(".")) continue;
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) found.push(...await sourceFiles(full));
    else if (/\.(?:m?js)$/u.test(entry.name)) found.push(full);
  }
  return found;
}

test("every git commit or commit-tree in the editor's code is a known path, in a session's source or listed outside one", async () => {
  const callers = [];
  for (const file of await sourceFiles(path.join(PUBLIC_ROOT, "packages"))) {
    const text = await readFile(file, "utf8");
    if (COMMIT_CALL.test(text.replace(/^\s*(?:\/\/|\*).*$/gmu, ""))) callers.push(path.relative(PUBLIC_ROOT, file));
  }
  const unplaced = callers.filter((file) => !Object.hasOwn(COMMIT_PATHS, file) && !Object.hasOwn(NOT_COMMITS, file));
  assert.deepEqual(unplaced, [], "a commit path outside the rule's list: place it in COMMIT_PATHS with its identity and why");
  const gone = Object.keys(COMMIT_PATHS).filter((file) => !callers.includes(file));
  assert.deepEqual(gone, [], "a listed commit path no longer commits: take it off the list");
});
