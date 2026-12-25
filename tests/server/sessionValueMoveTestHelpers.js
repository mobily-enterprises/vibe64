import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { moveLaterTrustedRecords } from "../../packages/vibe64-core/src/server/privateStores.js";
import { inTrustedRecordsPlacesBefore, TRUSTED_SESSION_RECORDS } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// The tests every move of session metadata values into the trusted records (Core's trustedSessionRecords.js,
// LATER_RECORD_MOVES) owes: the store keeps them in the editor's private state and never reads a value the session
// plants in its own folder, before or after the move; the upgrade moves them as they are, by rename; an upgrade ordered
// before it finds them where its time kept them; and the size rule (docs/state-upgrades.md).

const MiB = 1024 * 1024;
const exists = (target) => lstat(target).then(() => true, () => false);
const modeOf = async (target) => (await lstat(target)).mode & 0o777;

async function fixture(t, prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "example");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  return {
    store,
    systemRoot,
    projectRuntimeRoot,
    own: (sessionId, ...parts) => path.join(projectRuntimeRoot, "sessions", "active", sessionId, "metadata", ...parts),
    trusted: (sessionId, ...parts) => path.join(systemRoot, "editor-private", "projects", "example", "sessions", sessionId, ...parts)
  };
}

/**
 * Declares the tests of one move of session values.
 * @param {{ upgrade: { id: string, run: Function }, move: { id: string, sessionNames: readonly string[] },
 *   ours: Record<string, string>, planted: Record<string, string>, what: string }} options
 */
function sessionValueMoveTests({ upgrade, move, ours, planted, what }) {
  const names = Object.keys(ours).sort();
  const prefix = `vibe64-${upgrade.id}-`;

  test(`${what} are trusted records, moved by ${upgrade.id}`, () => {
    assert.equal(upgrade.id, move.id);
    assert.deepEqual([...move.sessionNames].sort(), names);
    for (const name of names) assert.ok(TRUSTED_SESSION_RECORDS.includes(name), name);
  });

  test(`the store keeps ${what} in the editor's private state, and never reads the ones a session plants in its own folder`, async (t) => {
    const f = await fixture(t, prefix);
    await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a", metadata: { ...ours } });
    for (const name of names) {
      assert.equal(await readFile(f.trusted("session-a", name), "utf8"), `${ours[name]}\n`, name);
      assert.equal(await modeOf(f.trusted("session-a", name)), 0o600, name);
      assert.equal(await exists(f.own("session-a", name)), false, name);
    }
    for (const name of names) await writeFile(f.own("session-a", name), `${planted[name]}\n`);
    const metadata = await f.store.readMetadata("session-a");
    for (const name of names) {
      assert.equal(metadata[name], ours[name], name);
      assert.equal(await f.store.readMetadataValue("session-a", name), ours[name], name);
    }
    await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-b" });
    for (const name of names) await writeFile(f.own("session-b", name), `${planted[name]}\n`);
    const plantedOnly = await f.store.readMetadata("session-b");
    for (const name of names) assert.equal(plantedOnly[name], undefined, name);
  });

  test(`the upgrade moves ${what} as they are, by rename, and a value planted after it is never read`, async (t) => {
    const f = await fixture(t, prefix);
    await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
    await f.store.writeMetadataValue("session-a", "label", "Shop");
    for (const name of names) await writeFile(f.own("session-a", name), `${ours[name]}\n`);
    const before = await stat(f.own("session-a", names[0]));
    const messages = [];
    const report = (level, message) => messages.push(`${level}: ${message}`);
    await upgrade.run({ systemRoot: f.systemRoot, apply: false, report });
    assert.equal(await exists(f.trusted("session-a", names[0])), false);
    assert.ok(messages.some((line) => line.includes(`${names.length} trusted record(s) and 0 folder(s)`)), messages.join("\n"));
    await upgrade.run({ systemRoot: f.systemRoot, apply: true, report });
    assert.equal((await stat(f.trusted("session-a", names[0]))).ino, before.ino);
    assert.deepEqual((await readdir(f.own("session-a"))).sort(), ["label"]);
    for (const name of names) {
      assert.equal(await modeOf(f.trusted("session-a", name)), 0o600, name);
      assert.equal(await f.store.readMetadataValue("session-a", name), ours[name], name);
    }
    for (const name of names) await writeFile(f.own("session-a", name), `${planted[name]}\n`);
    const metadata = await f.store.readMetadata("session-a");
    for (const name of names) assert.equal(metadata[name], ours[name], name);
    assert.equal(metadata.label, "Shop");
  });

  test(`an upgrade ordered before ${upgrade.id} finds ${what} in the session's own folder, as its time kept them`, async (t) => {
    const f = await fixture(t, prefix);
    await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
    await writeFile(f.own("session-a", names[0]), `${ours[names[0]]}\n`);
    await inTrustedRecordsPlacesBefore([move.id], async () => {
      assert.equal(await f.store.readMetadataValue("session-a", names[0]), ours[names[0]]);
    });
    assert.equal(await f.store.readMetadataValue("session-a", names[0]), "");
  });

  // docs/state-upgrades.md, the size rule: the move lists each open or closing session's metadata folder and lstats each
  // value it moves, reading no file's contents, so GBs of session files and thousands of values that stay cost it what a
  // small workspace does, per value moved.
  test(`${upgrade.id} reads, holds and takes the same on a workspace with GBs of session files and thousands of values as on a small one`, IO_COUNTED, async (t) => {
    const runs = {};
    for (const [name, large] of [["small", false], ["large", true]]) {
      const f = await fixture(t, prefix);
      const scale = large ? { beside: 25, bigFiles: 4 } : { beside: 1, bigFiles: 1 };
      for (let index = 0; index < 200; index += 1) {
        const metadata = f.own(`session-${index}`);
        await mkdir(metadata, { recursive: true });
        await writeFile(path.join(metadata, names[0]), "x\n");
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
      const { result: [, apply], rssGrowth } = await rssGrowthDuring(async () => [
        await moveLaterTrustedRecords(f.systemRoot, { sessionNames: move.sessionNames, apply: false }),
        await moveLaterTrustedRecords(f.systemRoot, { sessionNames: move.sessionNames })
      ]);
      runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth, moved: apply.moved };
    }
    assert.equal(runs.small.moved, 200);
    assert.equal(runs.large.moved, 200);
    assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
    assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < 96 * MiB, `memory grows: ${JSON.stringify(runs)}`);
    assert.ok(runs.large.ms - runs.small.ms < 2_000, `time grows: ${JSON.stringify(runs)}`);
  });
}

export { sessionValueMoveTests };
