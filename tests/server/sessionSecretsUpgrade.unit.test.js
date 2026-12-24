import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261203-session-secret-values.js";
import { managedSessionSourcePath, SESSION_SOURCE_PATH_AUTHORITY_MANAGED, sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionSecretsPath } from "../../packages/vibe64-runtime/src/server/sessionTempFolder.js";
import { moveSessionSecretValues } from "../../packages/vibe64-runtime/src/server/sessionSecretsUpgrade.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const exists = (target) => stat(target).then(() => true, () => false);
const formerTmpDirs = new WeakMap();
const modeOf = async (target) => (await lstat(target)).mode & 0o7777;

// Release 22 kept a session's given values in `secrets` in its temporary folder (`v64s-<key>` in the editor's own
// temporary folder); this release keeps them in `v64-session-secrets/v64s-<key>` beside it. The fixture's temporary
// folder is its own, so the sessions' temporary folders and their values stay in it.
async function fixture(t, prefix = "vibe64-session-secrets-upgrade-") {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const tempRoot = path.join(root, "tmp");
  await mkdir(tempRoot, { mode: 0o2770 });
  await chmod(tempRoot, 0o2770);
  // The process's own TMPDIR is saved once for a test, whatever number of fixtures it makes, and put back by one hook.
  if (!formerTmpDirs.has(t)) {
    formerTmpDirs.set(t, process.env.TMPDIR);
    t.after(() => {
      const formerTmp = formerTmpDirs.get(t);
      if (formerTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = formerTmp;
    });
  }
  process.env.TMPDIR = tempRoot;
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "example");
  const sourcesRoot = path.join(root, "sources");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  async function session(sessionId, metadata = {}) {
    await store.createSession({ runtimeKind: "genesis", sessionId });
    const sourcePath = managedSessionSourcePath(sourcesRoot, sessionId);
    await mkdir(sourcePath, { recursive: true });
    const values = {
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
      ...metadata
    };
    for (const [name, value] of Object.entries(values)) {
      if (value !== null) await store.writeMetadataValue(sessionId, name, value);
    }
    const temp = sessionTempPath(sourcePath);
    await mkdir(temp, { recursive: true });
    return { old: path.join(temp, "secrets"), next: sessionSecretsPath(sourcePath), sourcePath, temp };
  }
  /** A folder of values as release 22's secretFiles.js left it: 0700, each value 0600. */
  async function given(folder, values) {
    await mkdir(folder, { mode: 0o700 });
    await chmod(folder, 0o700);
    for (const [name, value] of Object.entries(values)) {
      await writeFile(path.join(folder, name), value, { mode: 0o600 });
      await chmod(path.join(folder, name), 0o600);
    }
  }
  const messages = [];
  const run = (apply, operations = { moveSessionSecretValues }) => upgrade.run({
    apply, backupRoot: path.join(systemRoot, "upgrades", "backups", upgrade.id), systemRoot, ...operations,
    report: (level, message) => messages.push([level, message])
  });
  return { given, messages, root, run, session, tempRoot };
}

test("the given values' upgrade checks, then renames each session's folder of values beside the temporary folders, and nothing else", async (t) => {
  const f = await fixture(t);
  const active = await f.session("active");
  await f.given(active.old, { API_TOKEN: "token-value", DATABASE_PASSWORD: "password-value" });
  await writeFile(path.join(active.temp, "throwaway.txt"), "test output\n");
  const other = await f.session("other");
  await f.given(other.old, { STRIPE_TEST_KEY: "stripe-value" });
  const without = await f.session("without");
  // A link, a file or a folder others may enter named secrets is not what Vibe64 made: it stays, unread, never followed.
  const linked = await f.session("linked");
  const elsewhere = path.join(f.root, "elsewhere");
  await mkdir(elsewhere, { mode: 0o700 });
  await writeFile(path.join(elsewhere, "keep.txt"), "not the session's\n");
  await symlink(elsewhere, linked.old);
  const file = await f.session("file");
  await writeFile(file.old, "a file\n");
  const open = await f.session("open");
  await f.given(open.old, { SHARED: "shared-value" });
  await chmod(open.old, 0o750);
  // Its upgrade needs its owner.
  await assert.rejects(upgrade.run({ apply: false, report() {}, systemRoot: f.root }), /session record owner is required/u);

  // The check changes nothing.
  await f.run(false);
  assert.equal(await exists(path.dirname(active.next)), false);
  assert.deepEqual((await readdir(active.old)).sort(), ["API_TOKEN", "DATABASE_PASSWORD"]);
  assert.ok(f.messages.some(([level, message]) => level === "info" && message === `example/active: would move its given values from ${active.old} to ${active.next}.`));
  assert.ok(f.messages.some(([, message]) => message === "Sessions' given values: 2 sessions' to move."));
  for (const [id, kept] of Object.entries({ linked, file, open })) {
    assert.ok(f.messages.some(([level, message]) => level === "warning" &&
      message.startsWith(`example/${id}: ${kept.old} is not a folder of values Vibe64 made`)), kept.old);
  }

  f.messages.length = 0;
  await f.run(true);
  assert.equal(await exists(active.old), false);
  assert.equal(await exists(other.old), false);
  assert.deepEqual((await readdir(active.next)).sort(), ["API_TOKEN", "DATABASE_PASSWORD"]);
  assert.equal(await readFile(path.join(active.next, "API_TOKEN"), "utf8"), "token-value");
  assert.equal(await readFile(path.join(other.next, "STRIPE_TEST_KEY"), "utf8"), "stripe-value");
  // Each folder exactly 0700 and each value 0600, below the setgid temporary folder.
  assert.deepEqual([await modeOf(path.dirname(active.next)), await modeOf(active.next), await modeOf(path.join(active.next, "API_TOKEN"))],
    [0o700, 0o700, 0o600]);
  assert.equal(await exists(path.join(active.temp, "throwaway.txt")), true, "the temporary folder's other files stay");
  assert.equal(await exists(without.next), false);
  assert.equal(await exists(path.join(elsewhere, "keep.txt")), true);
  assert.equal((await lstat(linked.old)).isSymbolicLink(), true);
  assert.equal(await exists(file.old), true);
  assert.equal(await readFile(path.join(open.old, "SHARED"), "utf8"), "shared-value");
  assert.equal(await exists(open.next), false);
  assert.ok(f.messages.some(([, message]) => message === `example/active: moved its given values from ${active.old} to ${active.next}.`));
  assert.ok(f.messages.some(([, message]) => message === "Sessions' given values: 2 of 2 sessions' moved."));

  // A repeated apply finds nothing left to move.
  f.messages.length = 0;
  await f.run(true);
  assert.ok(f.messages.some(([, message]) => message === "No sessions' given values to move."));
});

test("the given values' upgrade stops, moving nothing, at values in both places or a sessions' secrets folder it did not make", async (t) => {
  const f = await fixture(t);
  const both = await f.session("both");
  await f.given(both.old, { OLD_KEY: "old-value" });
  await mkdir(path.dirname(both.next), { mode: 0o700 });
  await chmod(path.dirname(both.next), 0o700);
  await f.given(both.next, { NEW_KEY: "new-value" });
  for (const apply of [false, true]) {
    await assert.rejects(f.run(apply), (error) => error.message.includes(both.old) && error.message.includes(both.next) &&
      /none were moved/u.test(error.message));
  }
  assert.deepEqual(await readdir(both.old), ["OLD_KEY"]);
  assert.deepEqual(await readdir(both.next), ["NEW_KEY"]);

  // The sessions' secrets folder as a link, or one others may enter, stops the check and the apply.
  await rm(both.next, { recursive: true });
  const secretsRoot = path.dirname(both.next);
  await rm(secretsRoot, { recursive: true });
  const elsewhere = path.join(f.root, "elsewhere");
  await mkdir(elsewhere, { mode: 0o700 });
  await symlink(elsewhere, secretsRoot);
  for (const apply of [false, true]) {
    await assert.rejects(f.run(apply), (error) => error.message.startsWith(`${secretsRoot} is not a folder only this account enters`));
  }
  assert.deepEqual(await readdir(elsewhere), []);
  await rm(secretsRoot);
  await mkdir(secretsRoot, { mode: 0o750 });
  await chmod(secretsRoot, 0o750);
  await assert.rejects(f.run(true), /is not a folder only this account enters/u);
  assert.deepEqual(await readdir(secretsRoot), []);
  assert.deepEqual(await readdir(both.old), ["OLD_KEY"]);

  // Once what is there is removed, the apply moves the values.
  await rm(secretsRoot, { recursive: true });
  await f.run(true);
  assert.equal(await readFile(path.join(both.next, "OLD_KEY"), "utf8"), "old-value");
});

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): with the
// same sessions, GBs of files in their temporary folders and values, and thousands of files beside them, its check and
// apply read, hold and take what a small workspace's do: one lstat per session, one rename per session with values.
test("the given values' upgrade reads, holds and takes the same with GBs and thousands of files beside the values as without", IO_COUNTED, async (t) => {
  const SESSIONS = 40;
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const f = await fixture(t, `vibe64-session-secrets-bounds-${name}-`);
    const sessions = [];
    for (let index = 0; index < SESSIONS; index += 1) {
      const session = await f.session(`s${index}`);
      await f.given(session.old, { API_TOKEN: `value-${index}` });
      if (large) {
        await writeFile(path.join(session.old, "BIG"), "");
        await truncate(path.join(session.old, "BIG"), 16 * MiB);
        await writeFile(path.join(session.temp, "big.db"), "");
        await truncate(path.join(session.temp, "big.db"), 128 * MiB);
        for (let file = 0; file < 125; file += 1) await writeFile(path.join(session.temp, `f${file}.txt`), "output\n");
      }
      sessions.push(session);
    }
    const before = bytesRead();
    const started = performance.now();
    let checked = 0;
    let checkMs = 0;
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await f.run(false);
      checked = bytesRead();
      checkMs = performance.now() - started;
      await f.run(true);
    });
    const applyMs = performance.now() - started - checkMs;
    runs[name] = { checkRead: checked - before, applyRead: bytesRead() - checked, checkMs: Math.round(checkMs),
      applyMs: Math.round(applyMs), rssGrowth };
    for (const session of sessions) assert.equal(await exists(path.join(session.next, "API_TOKEN")), true);
    if (large) runs[name].gib = SESSIONS * (16 + 128) * MiB / GiB;
  }
  const summary = JSON.stringify(runs);
  for (const phase of ["checkRead", "applyRead"]) {
    assert.ok(runs.large[phase] - runs.small[phase] < MiB, `${phase} grows: ${summary}`);
  }
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < 64 * MiB, `memory grows: ${summary}`);
  // The proof of "does not grow" is the bytes and memory above. The time is only relative, so a loaded machine slows
  // both runs alike: the large apply takes a few times the small one at most, plus a floor for timer noise.
  assert.ok(runs.large.applyMs < runs.small.applyMs * 4 + 1_000, `large apply time: ${summary}`);
  t.diagnostic(summary);
});
