// A pass's finish commits Genesis's pass record in the editor's own process (genesisPassRun.js's default runner), as
// a managed host runs it, where the editor's account has no Git name or email: 26 Dec 2026, "Genesis refused to finish
// it: git failed: git exited with status 128.", the record left written and staged, so the tree was no longer clean
// and every later finish was refused for that. Here Git has no identity anywhere (no global or system config, a HOME
// with none, and user.useConfigOnly, as on a machine whose name gives Git no address to guess). The record's commit
// takes the identity of the session's speaker record, as every commit in its source does (F34): a finish whose record
// names the session's person records the pass in a commit naming them, and one whose record names nobody (written
// before records held an identity, F58: F34 gave such a finish an empty name, which Git refused) records it in a
// commit naming Vibe64 itself. No caller passes an identity.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { initializeGenesisProject } from "@local/vibe64-genesis/server";
import { assertCommandSpawnerRuns, startCommandSpawner } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import { createGenesisPassRun } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";

// A real Genesis call runs Git a few times: the steps below are some 10 of them.
const TIMEOUT = { timeout: 120_000 };
const IDENTITY_ENV = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];
// The session's speaker record, as the store keeps it (sessionCommitIdentityRecord.js).
const SPEAKER_RECORD = JSON.stringify({
  author: { email: "sam@shop.example", name: "Sam Shop" },
  committer: { email: "vibe64@shop.example", name: "Vibe64" },
  personKey: "sam",
  schema: 1,
  source: "stand-in",
  version: 0
});
let base;
let root;
let context;
const saved = {};

// The test's own commits name a setup author on their command line; the repository and the editor's env name no one.
const git = (...args) => execFileSync("git", ["-c", "user.name=Setup", "-c", "user.email=setup@example.invalid", ...args], {
  cwd: root, encoding: "utf8"
}).trim();
const head = () => git("rev-parse", "HEAD");

/**
 * A new Genesis project as `sessionId`'s source, where Vibe64 makes a session's source (which the rule reads the
 * session from), whose git the test's own commands then run in; its pass context with `metadata`.
 */
async function sessionSource(sessionId, metadata) {
  root = path.join(base, "sessions", "active", sessionId, "source");
  await mkdir(root, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  // Git guesses no name or address: it uses only what config gives, which is none.
  git("config", "user.useConfigOnly", "true");
  await writeFile(path.join(root, "src.js"), "export const a = 1;\n");
  await initializeGenesisProject({ projectRoot: root });
  await writeFile(path.join(root, "genesis", "blueprint.md"), "# Blueprint\n\nA tiny library.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Start");
  const trusted = path.join(base, "trusted", sessionId);
  return {
    runtime: { store: { paths: () => ({ trustedRecordsRoot: trusted }) } },
    session: { metadata, sessionId },
    sourceRoot: root
  };
}

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "genesis-pass-finish-identity-"));
  const home = path.join(base, "home");
  await mkdir(home);
  // The editor's env: a HOME and XDG folder with no Git config, no system config, and no identity of its own.
  for (const name of ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", ...IDENTITY_ENV]) saved[name] = process.env[name];
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
  for (const name of ["GIT_CONFIG_GLOBAL", ...IDENTITY_ENV]) delete process.env[name];
  startCommandSpawner();
  await assertCommandSpawnerRuns();
  context = await sessionSource("session-1", { session_git_commit_identity: SPEAKER_RECORD });
}, TIMEOUT);

after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(base, { recursive: true, force: true });
});

/** Runs `pass` to its finish's last step as `context`'s work, and returns the commit it starts at. */
async function readyToFinish(passRun, runContext, pass) {
  const started = await passRun.start(runContext, { pass, scope: { kind: "whole" } });
  const { ledger } = await passRun.status(runContext, { pass });
  await passRun.tick(runContext, { files: ledger.unread, by: "host:vibe64" });
  await passRun.step(runContext, { step: "fixed" });
  await passRun.step(runContext, { step: "reviewed", through: "HEAD" });
  const { tree } = await passRun.status(runContext);
  await passRun.step(runContext, { step: "verified", head: head(), tree, exit: 0, ref: "chk-all" });
  assert.equal(started.run.startCommit, head());
  return head();
}

test("a finish commits the record naming the session's speaker", TIMEOUT, async () => {
  const passRun = createGenesisPassRun();
  const before = await readyToFinish(passRun, context, "deslop");
  // With the speaker record, the finish records the pass in a commit naming the session's person, and the editor's env
  // names no one.
  const finished = await passRun.finish(context, { next: false });
  assert.deepEqual([finished.recorded, finished.recordCommit], [true, head()]);
  assert.equal(git("log", "-1", "--format=%an <%ae>|%cn <%ce>", finished.recordCommit),
    "Sam Shop <sam@shop.example>|Vibe64 <vibe64@shop.example>");
  assert.equal(git("show", "--name-only", "--format=%s", finished.recordCommit), `Pass finished: Deslop at ${before.slice(0, 7)}\n\ngenesis/passes.json`);
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
  for (const name of IDENTITY_ENV) assert.equal(process.env[name], undefined, `${name} stays out of the editor's env`);
});

test("a finish whose speaker record is from before F34 (no identity) records the pass in a commit naming Vibe64", TIMEOUT, async () => {
  const passRun = createGenesisPassRun();
  // A session of its own whose actor was recorded before records held an identity: no commit identity.
  const preF34 = await sessionSource("session-2", { session_git_command_actor_user_key: "sam" });
  const before = await readyToFinish(passRun, preF34, "deslop");
  const finished = await passRun.finish(preF34, { next: false });
  assert.deepEqual([finished.recorded, finished.recordCommit], [true, head()]);
  assert.equal(git("log", "-1", "--format=%an <%ae>|%cn <%ce>", finished.recordCommit),
    "Vibe64 <vibe64@local.users.vibe64.invalid>|Vibe64 <vibe64@local.users.vibe64.invalid>");
  assert.equal(git("show", "--name-only", "--format=%s", finished.recordCommit), `Pass finished: Deslop at ${before.slice(0, 7)}\n\ngenesis/passes.json`);
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
  for (const name of IDENTITY_ENV) assert.equal(process.env[name], undefined, `${name} stays out of the editor's env`);
});
