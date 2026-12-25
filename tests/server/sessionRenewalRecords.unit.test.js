import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261224-session-renewal-records.js";
import { moveLaterTrustedRecords } from "../../packages/vibe64-core/src/server/privateStores.js";
import {
  inTrustedRecordsPlacesBefore,
  LATER_RECORD_MOVES,
  SESSION_RENEWALS_MOVE
} from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// The session-renewal workflow's record names the person a renewal resumes as. Every session's AI, its commands and
// its Preview run as the editor's own account and write below the state root, so the record is kept in the project's
// private folder (Core's trustedSessionRecords.js), and 20261224-session-renewal-records moves an earlier one there.

const MiB = 1024 * 1024;
const exists = (target) => lstat(target).then(() => true, () => false);
const modeOf = async (target) => (await lstat(target)).mode & 0o777;

async function fixture(t, key = "example") {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-renewal-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", key);
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  return {
    store,
    systemRoot,
    projectRuntimeRoot,
    former: (...parts) => path.join(projectRuntimeRoot, "session-renewals", ...parts),
    trusted: (...parts) => path.join(systemRoot, "editor-private", "projects", key, "session-renewals", ...parts)
  };
}

const renewal = (sessionId, actorId) => ({ kind: "vibe64.session_renewal", schemaVersion: 1, sessionId, actor: { id: actorId } });

test("the store keeps a renewal's record in the project's private folder, and never reads one a session plants at the former place", async (t) => {
  const f = await fixture(t);
  await f.store.writeSessionRenewalStateRecord("session-a", renewal("session-a", "alice"));
  assert.equal(JSON.parse(await readFile(f.trusted("session-a.json"), "utf8")).actor.id, "alice");
  assert.equal(await modeOf(f.trusted("session-a.json")), 0o600);
  assert.equal(await modeOf(f.trusted()), 0o700);
  assert.equal(await exists(f.former()), false);

  // A session writes renewal records where the editor kept them before: one naming another actor for a real renewal,
  // and one for a renewal that never was.
  await mkdir(f.former(), { recursive: true });
  await writeFile(f.former("session-a.json"), JSON.stringify(renewal("session-a", "mallory")));
  await writeFile(f.former("session-b.json"), JSON.stringify(renewal("session-b", "mallory")));
  assert.equal(JSON.parse(await f.store.readSessionRenewalStateRecord("session-a")).actor.id, "alice");
  assert.equal(await f.store.readSessionRenewalStateRecord("session-b"), "");
  assert.deepEqual(await f.store.listSessionRenewalStateSessionIds(), ["session-a"]);
  // Nor does a planted record stop a session of its id being made: only the editor's own does.
  await f.store.assertSessionCreationAbsent("session-b");
  await assert.rejects(f.store.assertSessionCreationAbsent("session-a"), { code: "vibe64_session_creation_state_conflict" });
});

test("the upgrade moves each project's renewal records whole, by rename, and a record planted after it is never read", async (t) => {
  const f = await fixture(t);
  await mkdir(f.former(), { recursive: true });
  await writeFile(f.former("session-a.json"), JSON.stringify(renewal("session-a", "alice")));
  const before = await stat(f.former("session-a.json"));
  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);

  await upgrade.run({ systemRoot: f.systemRoot, apply: false, report });
  assert.equal(await exists(f.trusted()), false);
  assert.ok(messages.some((line) => line.includes("0 trusted record(s) and 1 folder(s)")), messages.join("\n"));
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report });
  assert.equal((await stat(f.trusted("session-a.json"))).ino, before.ino);
  assert.equal(await modeOf(f.trusted("session-a.json")), 0o600);
  assert.equal(await modeOf(f.trusted()), 0o700);
  assert.equal(await exists(f.former()), false);
  assert.equal(JSON.parse(await f.store.readSessionRenewalStateRecord("session-a")).actor.id, "alice");

  // After the move a session plants a record at the former place: the store never reads it.
  await mkdir(f.former(), { recursive: true });
  await writeFile(f.former("session-a.json"), JSON.stringify(renewal("session-a", "mallory")));
  await writeFile(f.former("session-c.json"), JSON.stringify(renewal("session-c", "mallory")));
  assert.equal(JSON.parse(await f.store.readSessionRenewalStateRecord("session-a")).actor.id, "alice");
  assert.equal(await f.store.readSessionRenewalStateRecord("session-c"), "");
  assert.deepEqual(await f.store.listSessionRenewalStateSessionIds(), ["session-a"]);
});

test("the upgrade leaves a renewal folder holding a link or a second name where it is, unread, and refuses a taken place", async (t) => {
  const f = await fixture(t);
  await mkdir(f.former(), { recursive: true });
  await writeFile(f.former("session-a.json"), JSON.stringify(renewal("session-a", "alice")));
  await link(f.former("session-a.json"), path.join(f.projectRuntimeRoot, "kept-name"));
  const messages = [];
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report: (level, message) => messages.push(`${level}: ${message}`) });
  assert.equal(await exists(f.trusted()), false);
  assert.ok(messages.some((line) => line.startsWith("warning:") && line.includes("session-renewals")), messages.join("\n"));

  const g = await fixture(t);
  await mkdir(g.former(), { recursive: true });
  await writeFile(g.former("session-a.json"), JSON.stringify(renewal("session-a", "alice")));
  await mkdir(g.trusted(), { recursive: true });
  await assert.rejects(
    upgrade.run({ systemRoot: g.systemRoot, apply: true, report() {} }),
    (error) => error.code === "vibe64_private_stores_refused" && error.message.includes("is taken")
  );
  assert.equal(await exists(g.former("session-a.json")), true);
});

test("an upgrade ordered before the move finds renewal records at the former place, as its time kept them", async (t) => {
  const f = await fixture(t);
  await mkdir(f.former(), { recursive: true });
  await writeFile(f.former("session-a.json"), JSON.stringify(renewal("session-a", "alice")));
  await inTrustedRecordsPlacesBefore([SESSION_RENEWALS_MOVE.id], async () => {
    assert.equal(JSON.parse(await f.store.readSessionRenewalStateRecord("session-a")).actor.id, "alice");
    await f.store.writeSessionRenewalStateRecord("session-a", renewal("session-a", "bob"));
  });
  assert.equal(JSON.parse(await readFile(f.former("session-a.json"), "utf8")).actor.id, "bob");
  assert.equal(await f.store.readSessionRenewalStateRecord("session-a"), "");
});

// The upgrade command keeps a later move's records at their former place for every upgrade ordered before it, and
// only for those, by the move's id: a move that is not a registered upgrade would keep them there for none.
test("every later move of trusted records is a registered upgrade, after the first move", () => {
  const registry = readFileSync(new URL("../../packages/vibe64-core/src/server/stateUpgrades.js", import.meta.url), "utf8");
  const imported = [...registry.matchAll(/from "\.\/stateUpgrades\/([0-9a-z-]+)\.js";/gu)].map((match) => match[1]);
  for (const move of LATER_RECORD_MOVES) {
    assert.ok(imported.indexOf(move.id) > imported.indexOf("20261203-trusted-records"), move.id);
  }
});

// What a large workspace may add to the move's peak memory and time: the large run has GBs of session files and
// thousands of renewal-unrelated files it must leave unread, and moves the same 200 folders.
const MEMORY_GROWTH = 96 * MiB;
const TIME_GROWTH_MS = 2_000;

// docs/state-upgrades.md, the size rule: the move lists the projects folder, lstats each project's session-renewals
// and walks only that folder, and reads no file's contents, so a workspace with GBs of session files and thousands of
// files beside costs it what a small one does, per folder moved.
test("the upgrade reads, holds and takes the same on a workspace with GBs of session files and thousands of files as on a small one", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const f = await fixture(t, "project-0");
    const projects = path.dirname(f.projectRuntimeRoot);
    const scale = large ? { beside: 25, bigFiles: 4 } : { beside: 1, bigFiles: 1 };
    for (let index = 0; index < 200; index += 1) {
      const project = path.join(projects, `project-${index}`);
      await mkdir(path.join(project, "session-renewals"), { recursive: true });
      await writeFile(path.join(project, "session-renewals", "session-a.json"), "{}\n");
      const metadata = path.join(project, "sessions", "active", "session-a", "metadata");
      await mkdir(metadata, { recursive: true });
      for (let other = 0; other < scale.beside; other += 1) await writeFile(path.join(metadata, `value_${other}`), "x".repeat(4096));
    }
    for (let index = 0; index < scale.bigFiles; index += 1) {
      const big = path.join(projects, "project-0", "sessions", "active", "session-a", "artifacts", `big-${index}.tar`);
      await mkdir(path.dirname(big), { recursive: true });
      await writeFile(big, "");
      await truncate(big, large ? 512 * MiB : MiB);
    }
    const started = performance.now();
    const read = bytesRead();
    const options = { projectFolders: SESSION_RENEWALS_MOVE.projectFolders };
    const { result: [check, apply], rssGrowth } = await rssGrowthDuring(async () => [
      await moveLaterTrustedRecords(f.systemRoot, { ...options, apply: false }),
      await moveLaterTrustedRecords(f.systemRoot, options)
    ]);
    runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth, moved: apply.moved, checked: check.moved };
    assert.equal((await readdir(path.join(f.systemRoot, "editor-private", "projects"))).length, 200);
  }
  assert.equal(runs.small.moved, 200);
  assert.equal(runs.large.moved, 200);
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < MEMORY_GROWTH, `memory grows: ${JSON.stringify(runs)}`);
  assert.ok(runs.large.ms - runs.small.ms < TIME_GROWTH_MS, `time grows: ${JSON.stringify(runs)}`);
});
