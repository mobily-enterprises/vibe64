// 25 Dec 2026: every open Passes page ran Genesis's pass listing on mount and on each idle, which walks the whole
// source to size each pass's runs, and every open page's read of a session's work ran Git over the session and each
// connected copy, shared only while reads overlapped. The listing is now kept while the session's commit and pass
// records are unchanged, and a page's work read is shared for 2 seconds after it ends.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { GENESIS_MASTER_PASS, GENESIS_PASSES } from "../fixtures/genesisPasses.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { createSessionWork } from "../../packages/vibe64-sessions/src/server/sessionWork.js";

// No pass run is open: Genesis's pass status (genesisPassRun.js) answers none, and the real Genesis is never run here.
const NO_PASS_RUN = Object.freeze({ status: async () => ({ run: null, queue: null }) });

const execFileAsync = promisify(execFile);
// Git reads no configuration of the machine, only the repository's own.
const GIT_ENV = Object.freeze({ PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const PAGES = 20;

async function temporaryDirectory(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

test("20 Passes page reads make one Genesis listing; a new commit or pass record makes a new one", async (t) => {
  const root = await temporaryDirectory(t, "v64-page-passes-");
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(source, "genesis"), { recursive: true });
  const git = async (...args) => (await execFileAsync("git", args, { cwd: source, env: GIT_ENV })).stdout.trim();
  await git("init", "-q", "--initial-branch=main");
  await git("config", "user.name", "Vibe64 Test");
  await git("config", "user.email", "vibe64@example.test");
  await writeFile(path.join(source, "app.txt"), "one\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "The app");
  let listings = 0;
  const passes = createProjectPasses({
    passRun: NO_PASS_RUN,
    sessionContext: async (sessionId) => ({
      runtime: { stateRoot: path.join(root, "state") },
      session: { sessionId, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } }
    }),
    listPasses: async () => {
      listings += 1;
      return { unavailable: null, passes: GENESIS_PASSES.map((pass) => ({ ...pass, lastRun: null, runs: [] })), master: GENESIS_MASTER_PASS };
    },
    countCommits: async () => 1,
    countFiles: async () => 1
  });
  const read = () => passes.readSessionPasses("session-1");
  // Half the pages read at once, the other half after.
  const first = await Promise.all(Array.from({ length: PAGES / 2 }, read));
  for (let page = 0; page < PAGES / 2; page += 1) first.push(await read());
  assert.ok(first.every((result) => result.ok === true && result.passes.length === GENESIS_PASSES.length), JSON.stringify(first[0]));
  assert.equal(listings, 1, "one Genesis listing for 20 page reads");

  await writeFile(path.join(source, "genesis", "passes.json"), "{\"passes\":{}}\n");
  await read();
  assert.equal(listings, 2, "a pass record written gives a new listing");
  await read();
  assert.equal(listings, 2);
  await writeFile(path.join(source, "app.txt"), "two\n");
  await git("commit", "-q", "-am", "A change");
  await read();
  assert.equal(listings, 3, "a new commit gives a new listing");
});

// The session's work as the sessions service reads it, with a work inspection that counts its runs and a clock.
function sessionWork() {
  const clock = { now: 1_000_000 };
  const inspected = { count: 0 };
  const metadata = { source_path: "/srv/projects/shop/sessions/active/session-1/source", canonical_commit: "a".repeat(40) };
  const runtime = {
    stateRoot: "/srv/projects/shop/state",
    getSessionWithoutSource: async (sessionId) => ({ sessionId, metadata: { ...metadata } }),
    store: { readBackgroundTask: async () => null, listSessionConversations: async () => [] }
  };
  const work = createSessionWork({
    logger: silentLogger,
    masterPassRunning: async () => false,
    project: { createRuntimeWithoutSource: async () => runtime },
    publishSessionChanged: async () => {},
    recovery: {
      recoverInterruptedSave: async () => null,
      recoverInterruptedUpdate: async () => null,
      resolveSupersededUpdateFailure: async () => null,
      resolveRepairedUpdateFailure: async () => null
    },
    repositoryUpdates: {},
    terminals: {
      inspectSessionWork: async () => {
        inspected.count += 1;
        await new Promise((resolve) => setImmediate(resolve));
        return { unsaved: true, changeCount: inspected.count };
      }
    },
    workOperations: { operationId: () => "" },
    workspaceSetup: {},
    now: () => clock.now
  });
  return { clock, inspected, metadata, work };
}

test("20 page reads of a session's work make one work read, shared for 2 seconds after it ends", async () => {
  const { clock, inspected, metadata, work } = sessionWork();
  const page = () => work.inspectSessionWork("session-1", { reuseRecent: true });
  const answers = await Promise.all(Array.from({ length: PAGES / 2 }, page));
  clock.now += 1_000;
  for (let read = 0; read < PAGES / 2; read += 1) answers.push(await page());
  assert.ok(answers.every((answer) => answer.ok === true && answer.changeCount === 1), JSON.stringify(answers.at(-1)));
  assert.equal(inspected.count, 1, "one work read for 20 page reads");
  clock.now += 1_000;
  assert.equal((await page()).changeCount, 2, "2 seconds after the read ended, a page reads again");
  // Save and the other callers that act on the answer read the files as they are now.
  assert.equal((await work.inspectSessionWork("session-1")).changeCount, 3);
  // A new saved commit is another read.
  metadata.canonical_commit = "b".repeat(40);
  assert.equal((await page()).changeCount, 4);
  assert.equal(inspected.count, 4);
});
