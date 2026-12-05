import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { removeTree } from "@local/vibe64-execution/server/removeTree";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
const RUNS_AS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

async function withScratch(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-remove-tree-"));
  try {
    return await run(root);
  } finally {
    // Whatever a failed check left read-only must not outlive the test.
    await chmodTree(root).catch(() => null);
    await rm(root, { force: true, recursive: true });
  }
}

async function chmodTree(folder) {
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) await chmodTree(path.join(folder, entry.name));
  }
}

test("a tree a tool left read-only is removed: 0550 and 2500 folders, 0440 files, a folder no one may enter", {
  skip: RUNS_AS_ROOT && "root removes read-only folders anyway"
}, async () => {
  await withScratch(async (root) => {
    // The incident's shape: a composition's .jskit folder 0550 with 0440 files, as a test run left it.
    const tree = path.join(root, "v64s-277a3147a033");
    const jskit = path.join(tree, "vibe64-online-composition-3e80E1", ".jskit");
    await mkdir(path.join(jskit, "cache"), { recursive: true });
    await writeFile(path.join(jskit, "cache", "entry.json"), "{}\n");
    await writeFile(path.join(jskit, "lock"), "x\n");
    const goCache = path.join(tree, "go", "pkg", "mod", "example.com", "lib@v1.0.0");
    await mkdir(goCache, { recursive: true });
    await writeFile(path.join(goCache, "lib.go"), "package lib\n");
    const closed = path.join(tree, "closed");
    await mkdir(path.join(closed, "inside"), { recursive: true });
    await writeFile(path.join(closed, "inside", "file"), "x\n");
    for (const file of [path.join(jskit, "cache", "entry.json"), path.join(jskit, "lock"), path.join(goCache, "lib.go")]) {
      await chmod(file, 0o440);
    }
    for (const folder of [path.join(jskit, "cache"), jskit, path.dirname(jskit)]) await chmod(folder, 0o550);
    for (const folder of [goCache, path.dirname(goCache)]) await chmod(folder, 0o2500);
    await chmod(closed, 0o000);

    await assert.rejects(rm(tree, { force: true, recursive: true }), (error) => ["EACCES", "EPERM"].includes(error.code),
      "a plain rm stops half way");
    await removeTree(tree);
    await assert.rejects(lstat(tree), { code: "ENOENT" });
  });
});

test("a link in the tree is removed, never followed: what it leads to keeps its files and its mode", {
  skip: RUNS_AS_ROOT && "root removes read-only folders anyway"
}, async () => {
  await withScratch(async (root) => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep"), "kept\n");
    await chmod(outside, 0o550);
    const tree = path.join(root, "tree");
    await mkdir(path.join(tree, "readonly"), { recursive: true });
    await symlink(outside, path.join(tree, "readonly", "link"));
    await chmod(path.join(tree, "readonly"), 0o550);

    await removeTree(tree);
    await assert.rejects(lstat(tree), { code: "ENOENT" });
    assert.equal(await readFile(path.join(outside, "keep"), "utf8"), "kept\n");
    assert.equal((await stat(outside)).mode & 0o7777, 0o550);
  });
});

test("a missing tree is no error, unless force is false", async () => {
  await withScratch(async (root) => {
    await removeTree(path.join(root, "missing"));
    await assert.rejects(removeTree(path.join(root, "missing"), { force: false }), { code: "ENOENT" });
  });
});

/** Each rm(...) or rmSync(...) call in `text`, its arguments to the matching parenthesis. */
function rmCalls(text) {
  const calls = [];
  for (const match of text.matchAll(/(?<![\w.])rm(?:Sync)?\s*\(/gu)) {
    let depth = 0;
    for (let index = match.index + match[0].length - 1; index < text.length; index += 1) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")" && --depth === 0) {
        calls.push(text.slice(match.index, index + 1).replace(/\s+/gu, " "));
        break;
      }
    }
  }
  return calls;
}

// The bug class lives wherever a recursive rm removes a tree a tool may have filled: every one goes through
// removeTree. The root exec helper's own removals (packages/*/src/host) run as root and hold their folders open.
test("no Vibe64 code removes a tree with a plain recursive rm", async () => {
  const offenders = [];
  async function scan(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const at = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "host") await scan(at);
      } else if (/\.(?:c|m)?js$/u.test(entry.name) && !at.endsWith(path.join("server", "removeTree.js"))) {
        const text = await readFile(at, "utf8");
        for (const call of rmCalls(text)) {
          if (/recursive:\s*true/u.test(call)) offenders.push(`${path.relative(REPOSITORY_ROOT, at)}: ${call.slice(0, 80)}`);
        }
      }
    }
  }
  const packagesRoot = path.join(REPOSITORY_ROOT, "packages");
  for (const name of await readdir(packagesRoot)) {
    const source = path.join(packagesRoot, name, "src");
    if (await stat(source).then((info) => info.isDirectory(), () => false)) await scan(source);
  }
  assert.deepEqual(offenders, [], "remove these trees with removeTree (@local/vibe64-execution/server/removeTree)");
});
