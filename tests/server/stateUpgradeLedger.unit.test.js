import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { convertFormerLedger, ledgerExists, readLedgerSource, refuseUnconvertedLedger } from "../../packages/vibe64-core/src/server/stateUpgradeLedger.js";

const exec = promisify(execFile);
const ledgerOf = ids => `${JSON.stringify({ version: 1, applied: ids.map(id => ({ id, completedAt: "2026-11-20T00:00:00.000Z" })) }, null, 2)}\n`;
const earlier = ledgerOf(["20260923-codex-login-id", "20260923-routing-v2"]);
const later = ledgerOf(["20260923-codex-login-id", "20260923-routing-v2", "20261006-training-preparation"]);

async function state(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-ledger-convert-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await mkdir(path.join(systemRoot, "users"), { recursive: true });
  await writeFile(path.join(systemRoot, "users/owner.json"), "{}\n");
  return {
    root,
    systemRoot,
    former: path.join(systemRoot, "upgrades/applied.json"),
    current: path.join(systemRoot, "editor-private/upgrades/applied.json"),
    async put(file, text) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text, { mode: 0o644 });
    }
  };
}

const absent = file => lstat(file).then(() => false, error => error.code === "ENOENT");

// Where a state an editor before 1 Dec 2026 wrote keeps its ledger: upgrades/, where every session writes. Every place
// that takes in such state (a start, a restore of an archive or backup, a dev machine's state, a local install's next
// editor start) converts it with this, once and for good: the ledger, byte for byte, goes into the editor's private
// state, the daemon's alone, and leaves the old place, while the backups in upgrades/backups stay where they are.
test("a ledger left where editors before 1 Dec 2026 kept it moves into the private state, byte for byte, once", async t => {
  const f = await state(t);
  await f.put(f.former, earlier);
  await f.put(path.join(f.systemRoot, "upgrades/backups/20260923-routing-v2/routing.json"), "{}\n");
  assert.equal(await convertFormerLedger(f.systemRoot), "moved");
  assert.equal(await readFile(f.current, "utf8"), earlier);
  assert.equal((await stat(f.current)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(f.current))).mode & 0o777, 0o700);
  assert.ok(await absent(f.former), "the old place holds no ledger");
  assert.deepEqual(await readdir(path.join(f.systemRoot, "upgrades")), ["backups"], "an upgrade's backups stay where they are");
  assert.deepEqual(await readLedgerSource(f.systemRoot), { text: earlier });
  // Again: nothing to do.
  assert.equal(await convertFormerLedger(f.systemRoot), "current");
  assert.equal(await readFile(f.current, "utf8"), earlier);
});

test("a ledger in the private state is never replaced: one left in the old place beside it stays there, unread", async t => {
  const f = await state(t);
  await f.put(f.current, later);
  await f.put(f.former, earlier);
  assert.equal(await convertFormerLedger(f.systemRoot), "current");
  assert.equal(await readFile(f.current, "utf8"), later);
  assert.equal(await readFile(f.former, "utf8"), earlier);
});

test("state with no ledger in either place is left as it is: nothing is made", async t => {
  const f = await state(t);
  assert.equal(await convertFormerLedger(f.systemRoot), "none");
  assert.ok(await absent(path.join(f.systemRoot, "editor-private")));
  assert.ok(await absent(path.join(f.systemRoot, "upgrades")));
});

// A session runs as the editor's account and writes upgrades/: the conversion reads nothing through a link, never
// waits on a FIFO, and moves only a ledger. Whatever it refuses, it names, and nothing changes.
test("the conversion refuses, naming it, a link, a FIFO or anything but a ledger, and changes nothing", async t => {
  for (const [name, place, refused] of [
    ["the old folder, a link", async f => {
      await f.put(path.join(f.root, "elsewhere/applied.json"), earlier);
      await symlink(path.join(f.root, "elsewhere"), path.join(f.systemRoot, "upgrades"));
    }, "upgrades is not a folder"],
    ["the old ledger, a link", async f => {
      await f.put(path.join(f.root, "elsewhere/applied.json"), earlier);
      await mkdir(path.join(f.systemRoot, "upgrades"));
      await symlink(path.join(f.root, "elsewhere/applied.json"), f.former);
    }, "upgrades/applied.json is not a plain file"],
    ["the old ledger, a folder", async f => mkdir(f.former, { recursive: true }), "upgrades/applied.json is not a plain file"],
    ["the old ledger, a FIFO", async f => {
      await mkdir(path.dirname(f.former), { recursive: true });
      await exec("mkfifo", [f.former]);
    }, "upgrades/applied.json is not a plain file"],
    ["the old ledger, not a ledger", async f => f.put(f.former, "not json"), "upgrades/applied.json is not a state upgrade ledger"],
    ["the old ledger, a list", async f => f.put(f.former, "[]\n"), "upgrades/applied.json is not a state upgrade ledger"],
    ["the private state, a link", async f => {
      await f.put(f.former, earlier);
      await mkdir(path.join(f.root, "private"));
      await symlink(path.join(f.root, "private"), path.join(f.systemRoot, "editor-private"));
    }, "editor-private is not a folder"],
    ["the private ledger, a link", async f => {
      await f.put(f.former, earlier);
      await f.put(path.join(f.root, "elsewhere/applied.json"), later);
      await mkdir(path.dirname(f.current), { recursive: true });
      await symlink(path.join(f.root, "elsewhere/applied.json"), f.current);
    }, "editor-private/upgrades/applied.json is not a plain file"]
  ]) {
    const f = await state(t);
    await place(f);
    const before = await lstat(f.former).then(info => info.isFile() ? readFile(f.former, "utf8") : info.mode, () => null);
    // A FIFO is never waited on: an open that waits for a writer would hold the conversion, and the start, for ever.
    const waited = new AbortController();
    const outcome = await Promise.race([convertFormerLedger(f.systemRoot).then(() => "converted", error => error),
      delay(5_000, "waited", { signal: waited.signal }).catch(() => "")]);
    waited.abort();
    assert.ok(outcome instanceof Error && outcome.message.includes(path.join(f.systemRoot, refused)), `${name}: ${outcome}`);
    assert.equal(await lstat(f.former).then(info => info.isFile() ? readFile(f.former, "utf8") : info.mode, () => null), before, name);
    assert.deepEqual(await readdir(path.join(f.root, "private")).catch(() => []), [], `${name}: nothing is made through a link`);
    const elsewhere = await readFile(path.join(f.root, "elsewhere/applied.json"), "utf8").catch(() => null);
    assert.ok(elsewhere === null || elsewhere === earlier || elsewhere === later, name);
  }
});

// What the check and the baseline refuse before the conversion (refuseUnconvertedLedger) is what the conversion
// refuses: with no ledger in the private state, a link or another kind of file where the old folder should be, whatever
// it leads to, is refused by name. With one there, the old place is not looked at, by either.
test("with no private ledger, the old folder as a link or a file is refused as the conversion refuses it", async t => {
  for (const [name, place] of [
    ["a link to a folder with no ledger", async f => {
      await mkdir(path.join(f.root, "elsewhere"));
      await symlink(path.join(f.root, "elsewhere"), path.join(f.systemRoot, "upgrades"));
    }],
    ["a link to nothing", async f => symlink(path.join(f.root, "missing"), path.join(f.systemRoot, "upgrades"))],
    ["a file", async f => f.put(path.join(f.systemRoot, "upgrades"), earlier)]
  ]) {
    const f = await state(t);
    await place(f);
    const refused = error => error.message.includes(`${path.join(f.systemRoot, "upgrades")} is not a folder`);
    await assert.rejects(refuseUnconvertedLedger(f.systemRoot), refused, name);
    await assert.rejects(convertFormerLedger(f.systemRoot), refused, name);
  }
  const f = await state(t);
  await f.put(f.current, later);
  await symlink(f.root, path.join(f.systemRoot, "upgrades"));
  await refuseUnconvertedLedger(f.systemRoot);
  assert.equal(await convertFormerLedger(f.systemRoot), "current");
});

// From the release after the one that converted every receiver, the ledger is read only in the private state: one left
// in upgrades/ is neither read nor taken for a ledger there, whatever it says; the conversion, which every receiver
// keeps, still moves it in, and only then is it read.
test("the readers take the ledger only from the private state: one left in upgrades/ is not read until the conversion moves it in", async t => {
  const f = await state(t);
  await f.put(f.former, earlier);
  assert.equal(await readLedgerSource(f.systemRoot), null);
  assert.equal(await ledgerExists(f.systemRoot), false);
  assert.equal(await convertFormerLedger(f.systemRoot), "moved");
  assert.deepEqual(await readLedgerSource(f.systemRoot), { text: earlier });
  assert.equal(await ledgerExists(f.systemRoot), true);
  // A session's ledger in upgrades/ beside it changes nothing.
  await f.put(f.former, later);
  assert.deepEqual(await readLedgerSource(f.systemRoot), { text: earlier });
});
