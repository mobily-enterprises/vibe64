import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
// Root opens every folder, so these tests prove nothing there. The runs that cover them are not root: a CI runner's
// account and a test machine's session account.
const ROOT_SKIP_REASON = "root removes read-only folders anyway; covered by the non-root runs (a CI runner's account, a test machine's session account)";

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
  skip: RUNS_AS_ROOT && ROOT_SKIP_REASON
}, async () => {
  await withScratch(async (root) => {
    // The incident's shape: a composition's .jskit folder 0550 with 0440 files, as a test run left it.
    const tree = path.join(root, "v64s-277a3147a033");
    const jskit = path.join(tree, "app-composition-3e80E1", ".jskit");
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
  skip: RUNS_AS_ROOT && ROOT_SKIP_REASON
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

// A session's process can change its source while the editor removes it: a folder swapped for a link to a folder of the
// editor's own between the repair's look at it and its change must not have the link's target opened up.
test("linux: a folder swapped for a link during the permission repair leaves what the link leads to as it was", {
  skip: (RUNS_AS_ROOT && ROOT_SKIP_REASON) || (process.platform !== "linux" && "Linux opens each folder held")
}, async (t) => {
  await withScratch(async (root) => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep"), "kept\n");
    await chmod(outside, 0o550);
    const tree = path.join(root, "tree");
    const swappedFolder = path.join(tree, "readonly", "sub");
    await mkdir(swappedFolder, { recursive: true });
    await writeFile(path.join(swappedFolder, "file"), "x\n");
    await chmod(swappedFolder, 0o550);
    await chmod(path.dirname(swappedFolder), 0o550);
    let tried = false;
    let swapped = false;
    const swapAfter = (original) => async function swapThenAnswer(file, ...rest) {
      const result = await Reflect.apply(original, this, [file, ...rest]);
      if (!tried && path.basename(String(file)) === "sub") {
        tried = true;
        // Beside itself: moving a folder to another parent needs write permission on it, which it lacks.
        fs.renameSync(swappedFolder, `${swappedFolder}-aside`);
        fs.symlinkSync(outside, swappedFolder);
        swapped = true;
      }
      return result;
    };
    const originals = { lstat: fs.promises.lstat, open: fs.promises.open };
    fs.promises.lstat = swapAfter(originals.lstat);
    fs.promises.open = swapAfter(originals.open);
    syncBuiltinESMExports();
    t.after(() => {
      Object.assign(fs.promises, originals);
      syncBuiltinESMExports();
    });

    const removal = await removeTree(tree).then(() => null, (error) => error);
    assert.equal(swapped, true);
    assert.equal((await stat(outside)).mode & 0o7777, 0o550, "the link's target keeps its mode");
    assert.equal(await readFile(path.join(outside, "keep"), "utf8"), "kept\n");
    // The folder that was moved aside was the one held, so it too was opened up and removed.
    assert.equal(removal, null);
    await assert.rejects(lstat(tree), { code: "ENOENT" });
  });
});

test("a missing tree is no error, unless force is false", async () => {
  await withScratch(async (root) => {
    await removeTree(path.join(root, "missing"));
    await assert.rejects(removeTree(path.join(root, "missing"), { force: false }), { code: "ENOENT" });
  });
});

/** The arguments of the call whose opening parenthesis is at `open`, split at its own commas, or null when unclosed. */
function callArguments(text, open) {
  const parts = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < text.length; index += 1) {
    const character = text[index];
    if ("([{".includes(character)) depth += 1;
    else if (")]}".includes(character) && --depth === 0) return [...parts, text.slice(start, index)].map((part) => part.trim());
    else if (character === "," && depth === 1) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return null;
}

// Where rm or rmSync is named as a value rather than called: under another name it removes a tree unseen, as
// `removePath = rm` did in the project archive (`= rm`, `remove: rm`, `{ rm }`, `retry(rm, …)`, `rm as removeFile`),
// bare or through an object (`= fs.rm`, `remove: fsPromises.rm`, `retry(fs.promises.rmSync, …)`).
const RM_AS_VALUE = /(?:[=:(,{]|\?\?|\|\|)\s*(?:[\w$]+\.)*rm(?:Sync)?\s*(?=[,;)}\]]|$)/gmu;
const RM_RENAMED = /\brm(?:Sync)?\s+as\s+[\w$]+/gu;
// What names rm without using it: an import list (`import { readFile, rm } from …`, on one line or several).
const IMPORT_LIST = /\b(?:import|export)\s*(?:[\w$]+\s*,\s*)?\{[^}]*\}\s*from\s*["'][^"']*["']/gu;

/**
 * Each removal in `text` that may remove a tree with a plain rm: an rm or rmSync call, bare or through an object
 * (fs.rm, fs.promises.rm), whose options ask for recursive, or that the rule cannot read (a variable, a spread), and
 * each place rm is renamed or handed on as a value, which its later calls escape this rule through.
 */
function plainTreeRemovals(text) {
  const found = [];
  for (const match of text.matchAll(/(?<![\w$])rm(?:Sync)?\s*\(/gu)) {
    const [, ...options] = callArguments(text, match.index + match[0].length - 1) || [];
    const option = options.join(",");
    if (option && (!option.startsWith("{") || /\.\.\.|\brecursive\b(?!\s*:\s*false\b)/u.test(option))) {
      found.push(`${match[0]}${options.join(", ")}`.replace(/\s+/gu, " "));
    }
  }
  for (const match of text.matchAll(RM_RENAMED)) found.push(match[0]);
  for (const match of text.replace(IMPORT_LIST, "").matchAll(RM_AS_VALUE)) found.push(match[0].trim());
  return found;
}

test("the plain-rm rule sees every way a tree is removed with rm, and no removal of one file", () => {
  const caught = [
    "await rm(folder, { recursive: true, force: true });",
    "fs.rmSync(folder, {\n  force: true,\n  recursive: true\n});",
    "await fs.promises.rm(folder, { recursive: Boolean(deep) });",
    "await rm(folder, { force: true, recursive });",
    "await rm(folder, options);",
    "await rm(folder, { force: true, ...options });",
    "import { readFile, rm as removeFile } from \"node:fs/promises\";",
    "function service({ clock = Date.now, removePath = rm }) {}",
    "function service({\n  removePath = rm\n}) {}",
    "const remover = { remove: rm };",
    "const fileSystem = { readFile, rm };",
    "await retry(rmSync, folder);",
    "function service({ removePath = fs.rm }) {}",
    "function service({ removePath = fs.promises.rm }) {}",
    "const remover = { remove: fsPromises.rm };",
    "await retry(fs.promises.rmSync, folder);"
  ];
  for (const text of caught) assert.notDeepEqual(plainTreeRemovals(text), [], text);
  const passed = [
    "await rm(file);",
    "await rm(path.join(folder, name), { force: true });",
    "fs.rmSync(temporary, { force: true });",
    "await rm(folder, { recursive: false });",
    "import { readFile, rm } from \"node:fs/promises\";",
    "import {\n  mkdir,\n  rm,\n  rmdir\n} from \"node:fs/promises\";",
    "const script = \"rm -rf \\\"$staging_root\\\"\";",
    "await removeTree(folder, { force: true });"
  ];
  for (const text of passed) assert.deepEqual(plainTreeRemovals(text), [], text);
});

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
        for (const removal of plainTreeRemovals(text)) offenders.push(`${path.relative(REPOSITORY_ROOT, at)}: ${removal.slice(0, 80)}`);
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
