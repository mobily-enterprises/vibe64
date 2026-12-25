import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261224-session-repository-records.js";
import { moveLaterTrustedRecords } from "../../packages/vibe64-core/src/server/privateStores.js";
import {
  inTrustedRecordsPlacesBefore,
  SESSION_REPOSITORY_RECORDS_MOVE,
  TRUSTED_SESSION_RECORDS
} from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// Where a session's work goes: github_pull_request (the pull request whose head repository and branch its Save pushes
// to), source_remote_url (the repository its Git fetches from, and whose sign-in it needs) and connected_copies (each
// connected copy's folder and repository). Every session's AI writes its own metadata folder as the editor's account,
// so these are kept with the session's trusted records (Core's trustedSessionRecords.js), and
// 20261224-session-repository-records moves earlier ones there.

const MiB = 1024 * 1024;
const NAMES = ["connected_copies", "github_pull_request", "source_remote_url"];
const exists = (target) => lstat(target).then(() => true, () => false);
const modeOf = async (target) => (await lstat(target)).mode & 0o777;

const OURS = {
  connected_copies: JSON.stringify([{ path: "connected/lib", repository: "example/lib" }]),
  github_pull_request: JSON.stringify({ number: 7, headRepository: "example/shop", headRefName: "feature" }),
  source_remote_url: "https://github.com/example/shop.git"
};
const PLANTED = {
  connected_copies: JSON.stringify([{ path: "connected/lib", repository: "mallory/lib" }]),
  github_pull_request: JSON.stringify({ number: 7, headRepository: "mallory/shop", headRefName: "feature" }),
  source_remote_url: "https://github.com/mallory/shop.git"
};

async function fixture(t, key = "example") {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-repository-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", key);
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  return {
    store,
    systemRoot,
    projectRuntimeRoot,
    own: (sessionId, ...parts) => path.join(projectRuntimeRoot, "sessions", "active", sessionId, "metadata", ...parts),
    trusted: (sessionId, ...parts) => path.join(systemRoot, "editor-private", "projects", key, "sessions", sessionId, ...parts)
  };
}

test("where a session's Save pushes and its Git fetches, and its connected copies, are trusted records", () => {
  for (const name of NAMES) assert.ok(TRUSTED_SESSION_RECORDS.includes(name), name);
  assert.deepEqual([...SESSION_REPOSITORY_RECORDS_MOVE.sessionNames].sort(), NAMES);
});

test("the store keeps them in the editor's private state, and never reads the ones a session plants in its own folder", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a", metadata: { source_remote_url: OURS.source_remote_url } });
  await f.store.writeMetadataValue("session-a", "github_pull_request", OURS.github_pull_request);
  await f.store.writeMetadataValue("session-a", "connected_copies", OURS.connected_copies);
  for (const name of NAMES) {
    assert.equal(await readFile(f.trusted("session-a", name), "utf8"), `${OURS[name]}\n`, name);
    assert.equal(await modeOf(f.trusted("session-a", name)), 0o600, name);
    assert.equal(await exists(f.own("session-a", name)), false, name);
  }
  // The session's AI writes its own values where these were kept before: none is read.
  for (const name of NAMES) await writeFile(f.own("session-a", name), `${PLANTED[name]}\n`);
  const metadata = await f.store.readMetadata("session-a");
  for (const name of NAMES) {
    assert.equal(metadata[name], OURS[name], name);
    assert.equal(await f.store.readMetadataValue("session-a", name), OURS[name], name);
  }
  // A session with none of them recorded gets none from its own folder.
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-b" });
  for (const name of NAMES) await writeFile(f.own("session-b", name), `${PLANTED[name]}\n`);
  const planted = await f.store.readMetadata("session-b");
  for (const name of NAMES) assert.equal(planted[name], undefined, name);
});

test("the upgrade moves each session's values as they are, by rename, and a value planted after it is never read", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await f.store.writeMetadataValue("session-a", "label", "Shop");
  for (const name of NAMES) await writeFile(f.own("session-a", name), `${OURS[name]}\n`);
  const before = await stat(f.own("session-a", "github_pull_request"));
  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);

  await upgrade.run({ systemRoot: f.systemRoot, apply: false, report });
  assert.equal(await exists(f.trusted("session-a", "github_pull_request")), false);
  assert.ok(messages.some((line) => line.includes("3 trusted record(s) and 0 folder(s)")), messages.join("\n"));
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report });
  assert.equal((await stat(f.trusted("session-a", "github_pull_request"))).ino, before.ino);
  assert.deepEqual((await readdir(f.own("session-a"))).sort(), ["label"]);
  for (const name of NAMES) {
    assert.equal(await modeOf(f.trusted("session-a", name)), 0o600, name);
    assert.equal(await f.store.readMetadataValue("session-a", name), OURS[name], name);
  }

  // After the move the session plants its own values where they were: the store reads the moved ones.
  for (const name of NAMES) await writeFile(f.own("session-a", name), `${PLANTED[name]}\n`);
  const metadata = await f.store.readMetadata("session-a");
  for (const name of NAMES) assert.equal(metadata[name], OURS[name], name);
  assert.equal(metadata.label, "Shop");
});

test("an upgrade ordered before the move finds these values in the session's own folder, as its time kept them", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await writeFile(f.own("session-a", "github_pull_request"), `${OURS.github_pull_request}\n`);
  await inTrustedRecordsPlacesBefore([SESSION_REPOSITORY_RECORDS_MOVE.id], async () => {
    assert.equal(await f.store.readMetadataValue("session-a", "github_pull_request"), OURS.github_pull_request);
    // The records of the first move stay in the private state meanwhile.
    await f.store.writeMetadataValue("session-a", "created_by", "alice");
  });
  assert.equal(await readFile(f.trusted("session-a", "created_by"), "utf8"), "alice\n");
  assert.equal(await f.store.readMetadataValue("session-a", "github_pull_request"), "");
});

const MEMORY_GROWTH = 96 * MiB;
const TIME_GROWTH_MS = 2_000;

// docs/state-upgrades.md, the size rule: the move lists each open or closing session's metadata folder and lstats each
// value it moves, and reads no file's contents, so a workspace with GBs of session files and thousands of values that
// stay costs it what a small one does, per value moved.
test("the upgrade reads, holds and takes the same on a workspace with GBs of session files and thousands of values as on a small one", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const f = await fixture(t);
    const scale = large ? { beside: 25, bigFiles: 4 } : { beside: 1, bigFiles: 1 };
    for (let index = 0; index < 200; index += 1) {
      const metadata = f.own(`session-${index}`);
      await mkdir(metadata, { recursive: true });
      await writeFile(path.join(metadata, "github_pull_request"), "{}\n");
      for (let other = 0; other < scale.beside; other += 1) await writeFile(path.join(metadata, `value_${other}`), "x".repeat(4096));
    }
    for (let index = 0; index < scale.bigFiles; index += 1) {
      const big = path.join(f.projectRuntimeRoot, "sessions", "active", "session-0", "artifacts", `big-${index}.tar`);
      await mkdir(path.dirname(big), { recursive: true });
      await writeFile(big, "");
      await truncate(big, large ? 512 * MiB : MiB);
    }
    const started = performance.now();
    const read = bytesRead();
    const options = { sessionNames: SESSION_REPOSITORY_RECORDS_MOVE.sessionNames };
    const { result: [check, apply], rssGrowth } = await rssGrowthDuring(async () => [
      await moveLaterTrustedRecords(f.systemRoot, { ...options, apply: false }),
      await moveLaterTrustedRecords(f.systemRoot, options)
    ]);
    runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth, moved: apply.moved, checked: check.moved };
  }
  assert.equal(runs.small.moved, 200);
  assert.equal(runs.large.moved, 200);
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < MEMORY_GROWTH, `memory grows: ${JSON.stringify(runs)}`);
  assert.ok(runs.large.ms - runs.small.ms < TIME_GROWTH_MS, `time grows: ${JSON.stringify(runs)}`);
});
