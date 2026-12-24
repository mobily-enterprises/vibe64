import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { preparedTool } from "./packagingRegistryTestTools.js";

// The publishing integration tests install their registries' tools once into the checkout's cache (Verdaccio from npm,
// pypiserver and twine into a Python venv). 23 Dec 2026 review: a venv stopped after its python existed was never
// built again, so every later run failed in pip until someone removed the cache by hand. Each install now goes into a
// folder of its own, and a pointer, replaced by rename once the install is proven ready, names the folder runs use.
// These tests install nothing: the install and the readiness check are stand-ins.

async function toolsRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-test-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const exists = (file) => stat(file).then(() => true, () => false);
const ready = (folder) => exists(path.join(folder, "ready"));

test("an install stopped half way is never used, and the next run installs afresh", async (t) => {
  const root = await toolsRoot(t);
  let installs = 0;
  const stopped = async (folder) => {
    installs += 1;
    await writeFile(path.join(folder, "half"), "");
    throw new Error("Stopped mid-install.");
  };
  await assert.rejects(preparedTool(root, "tool", { ready, install: stopped }), /Stopped mid-install/u);
  assert.deepEqual(await readdir(root), [], "nothing of the stopped install stays, and nothing names it");
  const install = async (folder) => {
    installs += 1;
    await writeFile(path.join(folder, "ready"), "");
  };
  const folder = await preparedTool(root, "tool", { ready, install });
  assert.equal(await ready(folder), true);
  assert.equal(await preparedTool(root, "tool", { ready, install }), folder, "a ready tool is used as it is");
  assert.equal(installs, 2);
});

test("an install that ends without its tool ready is refused and leaves nothing named", async (t) => {
  const root = await toolsRoot(t);
  await assert.rejects(preparedTool(root, "tool", { ready, install: async () => {} }), /tool was installed but is not ready/u);
  assert.deepEqual(await readdir(root), []);
});

test("a tool that stopped being ready is installed again into a folder of its own", async (t) => {
  const root = await toolsRoot(t);
  const install = async (folder) => writeFile(path.join(folder, "ready"), "");
  const first = await preparedTool(root, "tool", { ready, install });
  await rm(path.join(first, "ready"));
  const second = await preparedTool(root, "tool", { ready, install });
  assert.notEqual(second, first);
  assert.equal(await ready(second), true);
  assert.equal(await preparedTool(root, "tool", { ready, install }), second);
  assert.deepEqual((await readdir(root)).sort(), [path.basename(second), "tool.current"], "the install it replaced is removed");
});

test("two runs installing at once each finish their own install, never half of the other's, and both then use the one the pointer names", async (t) => {
  const root = await toolsRoot(t);
  let release;
  const bothStarted = new Promise((resolve) => { release = resolve; });
  let started = 0;
  const install = async (folder) => {
    if (++started === 2) release();
    await bothStarted;
    await writeFile(path.join(folder, "ready"), "");
  };
  const folders = await Promise.all([preparedTool(root, "tool", { ready, install }), preparedTool(root, "tool", { ready, install })]);
  assert.equal(started, 2, "both installed");
  assert.equal(folders[0], folders[1], "the run whose install lost uses the one the pointer names");
  assert.equal(await ready(folders[0]), true);
  assert.equal(await preparedTool(root, "tool", { ready, install }), folders[0], "the pointer names it");
  assert.deepEqual((await readdir(root)).sort(), [path.basename(folders[0]), "tool.current"], "the losing install is removed");
});

// 23 Dec 2026 review: an install nothing names was never removed, each a Verdaccio tree or a Python venv of hundreds of
// MB: the one a new install replaced, the loser of two installing at once, one stopped too hard to remove itself, and
// the folder the layout before the pointer kept (named as the tool is). An install under way is never touched.
test("a ready tool's run removes the folder the old layout kept and unnamed installs older than a day", async (t) => {
  const root = await toolsRoot(t);
  const install = async (folder) => writeFile(path.join(folder, "ready"), "");
  const current = await preparedTool(root, "tool", { ready, install });
  const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of ["tool", "tool-0123456789ab", "tool-ba9876543210", "other-0123456789ab"]) {
    await mkdir(path.join(root, name, "node_modules"), { recursive: true });
  }
  for (const name of ["tool", "tool-0123456789ab", "other-0123456789ab"]) await utimes(path.join(root, name), dayAgo, dayAgo);
  assert.equal(await preparedTool(root, "tool", { ready, install }), current);
  assert.deepEqual((await readdir(root)).sort(), ["other-0123456789ab", path.basename(current), "tool-ba9876543210", "tool.current"].sort(),
    "another tool's folders and a recent install, perhaps under way, stay");
});
