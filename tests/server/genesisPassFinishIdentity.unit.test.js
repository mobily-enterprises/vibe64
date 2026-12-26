// A pass's finish commits Genesis's pass record in the editor's own process (genesisPassRun.js's default runner), as
// a managed host runs it, where the editor's account has no Git name or email: 26 Dec 2026, "Genesis refused to finish
// it: git failed: git exited with status 128.", the record left written and staged, so the tree was no longer clean
// and every later finish was refused for that. Here Git has no identity anywhere (no global or system config, a HOME
// with none, and user.useConfigOnly, as on a machine whose name gives Git no address to guess). The record's commit
// takes the identity of the session's speaker record, as every commit in its source does (F34): a finish whose session
// records nobody is refused in Vibe64's words and leaves the tree as it was, and a finish whose record names the
// session's person records the pass in a commit naming them. No caller passes an identity.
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

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "genesis-pass-finish-identity-"));
  // Where Vibe64 makes a session's source, which the rule reads the session from.
  root = path.join(base, "sessions", "active", "session-1", "source");
  const home = path.join(base, "home");
  await mkdir(root, { recursive: true });
  await mkdir(home);
  // The editor's env: a HOME and XDG folder with no Git config, no system config, and no identity of its own.
  for (const name of ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", ...IDENTITY_ENV]) saved[name] = process.env[name];
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
  for (const name of ["GIT_CONFIG_GLOBAL", ...IDENTITY_ENV]) delete process.env[name];
  startCommandSpawner();
  await assertCommandSpawnerRuns();
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  // Git guesses no name or address: it uses only what config gives, which is none.
  git("config", "user.useConfigOnly", "true");
  await writeFile(path.join(root, "src.js"), "export const a = 1;\n");
  await initializeGenesisProject({ projectRoot: root });
  await writeFile(path.join(root, "genesis", "blueprint.md"), "# Blueprint\n\nA tiny library.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Start");
  const trusted = path.join(base, "trusted");
  context = {
    runtime: { store: { paths: () => ({ trustedRecordsRoot: trusted }) } },
    session: { metadata: { session_git_commit_identity: SPEAKER_RECORD }, sessionId: "session-1" },
    sourceRoot: root
  };
}, TIMEOUT);

after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(base, { recursive: true, force: true });
});

test("a finish commits the record naming the session's speaker, and one whose session records nobody is refused and leaves the tree as it was", TIMEOUT, async () => {
  const passRun = createGenesisPassRun();
  const started = await passRun.start(context, { pass: "deslop", scope: { kind: "whole" } });
  const { ledger } = await passRun.status(context, { pass: "deslop" });
  await passRun.tick(context, { files: ledger.unread, by: "host:vibe64" });
  await passRun.step(context, { step: "fixed" });
  await passRun.step(context, { step: "reviewed", through: "HEAD" });
  const { tree } = await passRun.status(context);
  await passRun.step(context, { step: "verified", head: head(), tree, exit: 0, ref: "chk-all" });
  const before = head();
  assert.equal(started.run.startCommit, before);

  // A session whose record names nobody: Git is given an empty name, refuses, and the person reads Vibe64's reason.
  const nobody = { ...context, session: { metadata: {}, sessionId: "session-1" } };
  await assert.rejects(passRun.finish(nobody, { next: false }), (error) => {
    assert.match(error.message, /Vibe64 can't tell who this commit is for: no person has spoken in this session yet/u, error.message);
    return true;
  });
  assert.equal(head(), before, "nothing was committed");
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "", "the record is neither left staged nor changed");
  assert.equal((await passRun.status(context)).run.pass, "deslop", "the run stays open, to finish again");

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
