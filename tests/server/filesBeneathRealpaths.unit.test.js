import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import {
  appendFileBeneath, openFileBeneath, readFileBeneath, realPathBeneath
} from "@local/vibe64-execution/server/filesBeneath";

// F29, 26 Dec 2026: every read below a root looked up where the root and the file's folder really are (two realpaths
// through /proc/self/fd), which a read never uses; a live editor's session reads and command-result polls made them its
// largest filesystem call after lstat. The root's place is read from its handle's /proc link once, as it is opened (one
// readlink, which an absolute link's check needs as the root was then); the file's folder's place is looked up only
// where it is used: realPathBeneath and openFileBeneath's realPath.
const scratch = await mkdtemp(path.join(os.tmpdir(), "v64-beneath-realpaths-"));
after(() => rm(scratch, { recursive: true, force: true }));
const root = path.join(scratch, "root");
await mkdir(path.join(root, "a", "b"), { recursive: true });
await writeFile(path.join(root, "a", "b", "file"), "inside\n");
await writeFile(path.join(scratch, "outside"), "outside\n");
await symlink(path.join(root, "a", "b", "file"), path.join(root, "absolute-inside"));
await symlink(path.join(scratch, "outside"), path.join(root, "absolute-outside"));

// The real ones, before a mock takes their names (syncBuiltinESMExports moves this file's own imports to the mock too).
const originalRealpath = fsPromises.realpath;
const originalReadlink = fsPromises.readlink;

/** The realpath calls `run` makes through held folders, and its readlinks of a held folder's own /proc link. */
async function heldRealpaths(t, run) {
  const calls = { realpaths: 0, heldReadlinks: 0 };
  t.mock.method(fsPromises, "realpath", function counted(file, ...rest) {
    if (String(file).startsWith("/proc/self/fd/")) calls.realpaths += 1;
    return originalRealpath.call(this, file, ...rest);
  });
  t.mock.method(fsPromises, "readlink", function counted(file, ...rest) {
    if (/^\/proc\/self\/fd\/\d+$/u.test(String(file))) calls.heldReadlinks += 1;
    return originalReadlink.call(this, file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  return calls;
}

test("linux: a read or an append below the root looks up no real path, and reads the root's place once", {
  skip: process.platform !== "linux" && "Linux opens each folder held"
}, async (t) => {
  assert.deepEqual(await heldRealpaths(t, async () => {
    assert.equal(await readFileBeneath(root, "a/b/file", { encoding: "utf8" }), "inside\n");
    assert.equal(await readFileBeneath(root, "a/b/file", { encoding: "utf8", maxBytes: 64 }), "inside\n");
    await appendFileBeneath(root, "a/b/file", "more\n");
    await assert.rejects(readFileBeneath(root, "a/missing"), { code: "ENOENT" });
  }), { realpaths: 0, heldReadlinks: 4 });
  assert.equal(await readFile(path.join(root, "a", "b", "file"), "utf8"), "inside\n" + "more\n");
});

test("linux: an absolute link is still checked against where the root really is, and the real paths asked for are answered", {
  skip: process.platform !== "linux" && "Linux opens each folder held"
}, async (t) => {
  const real = await realpath(root);
  const calls = await heldRealpaths(t, async () => {
    assert.match(await readFileBeneath(root, "absolute-inside", { encoding: "utf8" }), /^inside\n/u);
    await assert.rejects(readFileBeneath(root, "absolute-outside"), { code: "vibe64_path_outside_root" });
    const { handle, realPath } = await openFileBeneath(root, "a/b/file");
    await handle.close();
    assert.equal(realPath, path.join(real, "a", "b", "file"));
    assert.equal(await realPathBeneath(root, ""), real);
    assert.equal(await realPathBeneath(root, "a/b/file"), path.join(real, "a", "b", "file"));
  });
  // The root's place is read once per opening (five), the file's folder's only where a real path is asked for (two).
  assert.deepEqual(calls, { realpaths: 2, heldReadlinks: 5 });
});

// An absolute link is checked against the root as it was opened, never against where the root's path leads by the time
// the link is reached: a root reached through a folder link, moved and replaced while it is walked, still reads what the
// opened root holds (the coordinator's review of F29: a lazy lookup of the root's place answered with its new place).
test("linux: an absolute link is checked against the root as opened, though the root is moved and replaced before the link is reached", {
  skip: process.platform !== "linux" && "Linux opens each folder held"
}, async (t) => {
  const parent = path.join(await realpath(scratch), "parent");
  const opened = path.join(parent, "root");
  await mkdir(path.join(opened, "inside"), { recursive: true });
  await writeFile(path.join(opened, "inside", "file"), "original\n");
  // The root is named through a link to its parent, so the path given and the place opened differ.
  const viaLink = path.join(scratch, "parent-link");
  await symlink(parent, viaLink);
  await symlink(path.join(opened, "inside", "file"), path.join(opened, "abs"));
  const originalLstat = fsPromises.lstat;
  let swapped = false;
  t.mock.method(fsPromises, "lstat", async function swapThenAnswer(file, ...rest) {
    const answer = await originalLstat.call(this, file, ...rest);
    if (!swapped && String(file).endsWith(`${path.sep}abs`)) {
      swapped = true;
      fs.renameSync(opened, `${opened}-moved`);
      fs.mkdirSync(path.join(opened, "inside"), { recursive: true });
      fs.writeFileSync(path.join(opened, "inside", "file"), "decoy\n");
    }
    return answer;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(await readFileBeneath(path.join(viaLink, "root"), "abs", { encoding: "utf8" }), "original\n");
  assert.equal(swapped, true);
});

// The other way round: a link that names where the root is moved to was outside the root as opened, and stays refused,
// though the root is moved there and its old path made a link elsewhere before the link is reached.
test("linux: an absolute link into where the root is moved to stays outside the root as opened", {
  skip: process.platform !== "linux" && "Linux opens each folder held"
}, async (t) => {
  const opened = path.join(await realpath(scratch), "moving-root");
  const elsewhere = path.join(await realpath(scratch), "elsewhere");
  await mkdir(path.join(opened, "inside"), { recursive: true });
  await mkdir(path.join(elsewhere, "inside"), { recursive: true });
  await writeFile(path.join(opened, "inside", "file"), "original\n");
  await writeFile(path.join(elsewhere, "inside", "file"), "elsewhere\n");
  await symlink(path.join(`${opened}-moved`, "inside", "file"), path.join(opened, "abs"));
  const originalLstat = fsPromises.lstat;
  let swapped = false;
  t.mock.method(fsPromises, "lstat", async function swapThenAnswer(file, ...rest) {
    const answer = await originalLstat.call(this, file, ...rest);
    if (!swapped && String(file).endsWith(`${path.sep}abs`)) {
      swapped = true;
      fs.renameSync(opened, `${opened}-moved`);
      fs.symlinkSync(elsewhere, opened);
    }
    return answer;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(readFileBeneath(opened, "abs", { encoding: "utf8" }), { code: "vibe64_path_outside_root" });
  assert.equal(swapped, true);
});
