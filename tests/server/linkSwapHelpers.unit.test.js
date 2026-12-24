import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { swapFileForLinkOnCall, swapFolderForLinkAfterCheck } from "./linkSwap.js";
import { swapFolderAfterLookup, swapFolderBeforeOpening } from "./swapBeforeOpening.js";

// The link-swap helpers tell a test whether its race landed, and every caller asserts it did before it asserts that
// nothing reached the link's target. A swap that failed (its folder already gone, a fixture's wrong path) must say
// so: counted as done, it would turn a link-safety test into one that passes with no link ever made.

async function scratch(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-link-swap-helpers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  const folder = path.join(root, "folder");
  await mkdir(outside);
  await mkdir(folder);
  await writeFile(path.join(folder, "entry"), "inside");
  return { root, outside, folder, missing: path.join(root, "missing") };
}

const isLinkTo = (file, target) => fs.lstatSync(file).isSymbolicLink() && fs.readlinkSync(file) === target;

test("a swap before an opening is counted only once its link is in place", async (t) => {
  const { root, outside, folder, missing } = await scratch(t);
  await t.test("a folder that is not there: no swap", async (t) => {
    const swapped = swapFolderBeforeOpening(t, { name: "entry", folder: missing, target: outside, aside: path.join(root, "aside-1") });
    await assert.rejects(fs.promises.readFile(path.join(folder, "entry")), { code: "ENOENT" });
    assert.equal(swapped(), false);
  });
  await t.test("a folder that is there: swapped for the link", async (t) => {
    const swapped = swapFolderBeforeOpening(t, { name: "entry", folder, target: outside, aside: path.join(root, "aside-2") });
    await assert.rejects(fs.promises.readFile(path.join(folder, "entry")), { code: "ENOENT" });
    assert.equal(swapped(), true);
    assert.equal(isLinkTo(folder, outside), true);
  });
});

test("a swap after a lookup is counted only once its link is in place", async (t) => {
  const { root, outside, folder, missing } = await scratch(t);
  await t.test("a folder that is not there: no swap", async (t) => {
    const swapped = swapFolderAfterLookup(t, { lookup: missing, folder: missing, target: outside, aside: path.join(root, "aside-1") });
    await assert.rejects(fs.promises.lstat(missing), { code: "ENOENT" });
    assert.equal(swapped(), false);
  });
  await t.test("a folder that is there: swapped for the link", async (t) => {
    const swapped = swapFolderAfterLookup(t, { lookup: folder, folder, target: outside, aside: path.join(root, "aside-2") });
    await fs.promises.lstat(folder);
    assert.equal(swapped(), true);
    assert.equal(isLinkTo(folder, outside), true);
  });
});

test("a swap after a check is counted only once its link is in place", async (t) => {
  const { outside, folder, missing } = await scratch(t);
  await t.test("a folder that is not there: no swap", async (t) => {
    const swapped = swapFolderForLinkAfterCheck(t, { trigger: folder, folder: missing, target: outside });
    await assert.rejects(fs.promises.lstat(folder), { code: "ENOENT" });
    assert.equal(swapped(), false);
  });
  await t.test("a folder that is there: swapped for the link", async (t) => {
    const swapped = swapFolderForLinkAfterCheck(t, { trigger: folder, folder, target: outside });
    await fs.promises.lstat(folder);
    assert.equal(swapped(), true);
    assert.equal(isLinkTo(folder, outside), true);
  });
});

test("a file swap on a call is counted only once its link is in place", async (t) => {
  const { root, outside, folder } = await scratch(t);
  await t.test("a file that is not there: no swap", async (t) => {
    const swap = swapFileForLinkOnCall(t, { name: "absent", nth: 1, target: outside });
    swap.arm();
    await assert.rejects(fs.promises.lstat(path.join(root, "absent")), { code: "ENOENT" });
    assert.equal(swap.swapped(), false);
  });
  await t.test("a file that is there: swapped for the link", async (t) => {
    const file = path.join(folder, "entry");
    const swap = swapFileForLinkOnCall(t, { name: "entry", nth: 1, target: outside });
    swap.arm();
    await fs.promises.lstat(file);
    assert.equal(swap.swapped(), true);
    assert.equal(isLinkTo(file, outside), true);
  });
});
