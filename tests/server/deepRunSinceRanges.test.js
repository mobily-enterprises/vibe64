import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as genesis from "genesis-compiler";
import { listGenesisProjectChanges } from "../../packages/vibe64-genesis/src/server/index.js";
import { deepRunInventory } from "../../packages/vibe64-terminals/src/server/deepRunInventory.js";

// A deep run since a commit reads the changed lines with their context, as the installed Genesis lists them: each
// changed file's ranges, `path:start-end`, and the share of the source they change, past which the run covers the
// whole app instead. Vibe64's gate takes its inventory from this list.

const lines = (count, label) => Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join("\n") + "\n";

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-since-ranges-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  // A Genesis project with no Stack components, as `genesis init` leaves one: every text file counts as source.
  await mkdir(path.join(root, "genesis"));
  await writeFile(path.join(root, "genesis", "stack.md"), "# Stack\n\n## Components\n");
  const commit = (message) => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  return { root, commit, write: (name, text) => writeFile(path.join(root, name), text) };
}

test("the installed Genesis lists a change's lines with ten lines of context on each side, and no fallback", async (t) => {
  assert.equal(typeof genesis.inspectChanges, "function", "Genesis 1.10.55 or later lists a since-run's changed ranges");
  const repo = await repository(t);
  await repo.write("app.js", lines(60, "line"));
  await repo.write("other.js", lines(200, "other"));
  const base = repo.commit("first");
  await repo.write("app.js", lines(60, "line").replace("line 30\n", "line thirty\n"));
  repo.commit("change one line");
  const changes = await genesis.inspectChanges({ projectRoot: repo.root, rootMode: "directory", since: base });
  assert.deepEqual(changes.files.map(({ path: file, ranges }) => [file, ranges]), [["app.js", [{ start: 20, end: 40 }]]]);
  assert.equal(changes.fallback, false);
  assert.equal(changes.threshold, 0.5);
});

test("changes reaching half the source lines fall back to the whole app", async (t) => {
  const repo = await repository(t);
  await repo.write("app.js", lines(40, "line"));
  const base = repo.commit("first");
  await repo.write("app.js", lines(40, "changed"));
  repo.commit("change every line");
  const changes = await genesis.inspectChanges({ projectRoot: repo.root, rootMode: "directory", since: base });
  assert.equal(changes.fallback, true);
  assert.ok(changes.share >= 0.5);
});

// The gate's inventory for a run since a commit is Genesis's list: one `path:start-end` entry per changed range, files
// the pass leaves out dropped; when the changes reach half the source, every file of the whole app instead.
test("a since run's inventory is Genesis's changed ranges, or the whole app's files when it falls back", async (t) => {
  const repo = await repository(t);
  const git = async (root, args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  await repo.write("app.js", lines(60, "line"));
  await repo.write("small.js", lines(5, "small"));
  await repo.write("other.js", lines(200, "other"));
  const base = repo.commit("first");
  await repo.write("app.js", lines(60, "line").replace("line 3\n", "line three\n").replace("line 50\n", "line fifty\n"));
  await repo.write("small.js", lines(5, "small").replace("small 2\n", "small two\n"));
  repo.commit("change three lines");
  const scope = { kind: "since", commit: base };
  const changes = () => listGenesisProjectChanges({ projectRoot: repo.root, since: base });
  const listed = await deepRunInventory({ sourceRoot: repo.root, scope, changes, git });
  assert.deepEqual(listed.inventory, ["app.js:1-13", "app.js:40-60", "small.js:1-5"]);
  assert.equal(listed.fallback, false);
  assert.ok(listed.share > 0 && listed.share < 0.5);
  assert.deepEqual((await deepRunInventory({ sourceRoot: repo.root, scope, changes, git, leaveOut: ["small.js"] })).inventory,
    ["app.js:1-13", "app.js:40-60"]);
  await repo.write("other.js", lines(200, "rewritten"));
  repo.commit("rewrite most of the source");
  const fallback = await deepRunInventory({ sourceRoot: repo.root, scope, changes, git });
  assert.equal(fallback.fallback, true);
  assert.ok(fallback.share >= 0.5);
  assert.deepEqual(fallback.inventory, ["app.js", "other.js", "small.js"]);
  await assert.rejects(deepRunInventory({ sourceRoot: repo.root, scope, git }), /changed ranges/u);
});

// 22 Dec 2026 (a project's Master pass): its Review blocked on a 291,375-line file `npm run catalogue:settle` makes, which
// no agent reads line by line and only the person could accept as it is. A project marks such a file generated the way
// GitHub reads it, linguist's `linguist-generated` attribute in `.gitattributes`, and the inventory leaves it out: no
// size or line length decides. Set, or any value but `false`, marks it; `-linguist-generated` and `=false` unmark it.
test("files .gitattributes marks linguist-generated leave the inventory, whole or since a commit; an unmarked file of any size stays", async (t) => {
  const repo = await repository(t);
  const git = async (root, args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  await repo.write(".gitattributes", [
    "settled.js linguist-generated", "marked-true.js linguist-generated=true", "unmarked.js -linguist-generated",
    "marked-false.js linguist-generated=false", ""
  ].join("\n"));
  for (const name of ["settled.js", "marked-true.js", "unmarked.js", "marked-false.js"]) await repo.write(name, lines(20, name));
  await repo.write("app.js", lines(60, "line"));
  await repo.write("big.js", lines(30_000, "big"));
  const base = repo.commit("first");
  const kept = [".gitattributes", "app.js", "big.js", "marked-false.js", "unmarked.js"];
  assert.deepEqual((await deepRunInventory({ sourceRoot: repo.root, scope: { kind: "whole" }, git })).inventory, kept);
  // Since a commit: a change to a generated file is no range of the run's.
  await repo.write("settled.js", lines(20, "settled.js").replace("settled.js 10\n", "regenerated 10\n"));
  await repo.write("app.js", lines(60, "line").replace("line 30\n", "line thirty\n"));
  repo.commit("regenerate and change one line");
  const scope = { kind: "since", commit: base };
  const changes = () => listGenesisProjectChanges({ projectRoot: repo.root, since: base });
  assert.deepEqual((await deepRunInventory({ sourceRoot: repo.root, scope, changes, git })).inventory, ["app.js:20-40"]);
  // Falling back to the whole app, it leaves them out the same way.
  const fallback = await deepRunInventory({ sourceRoot: repo.root, scope, git,
    changes: async () => ({ files: [], fallback: true, share: 0.9 }) });
  assert.deepEqual([fallback.fallback, fallback.inventory], [true, kept]);
});

// A project's vendored copies (linguist's `linguist-vendored`) are no more its own source than generated files: GitHub
// leaves both out of its language counts, and so does the inventory, read in the same `git check-attr` call.
test("files .gitattributes marks linguist-vendored leave the inventory, whole or since a commit", async (t) => {
  const repo = await repository(t);
  const git = async (root, args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  await repo.write(".gitattributes", ["vendored.js linguist-vendored", "own.js -linguist-vendored", ""].join("\n"));
  await repo.write("vendored.js", lines(20, "lib"));
  await repo.write("own.js", lines(20, "own"));
  await repo.write("app.js", lines(60, "line"));
  const base = repo.commit("first");
  const kept = [".gitattributes", "app.js", "own.js"];
  assert.deepEqual((await deepRunInventory({ sourceRoot: repo.root, scope: { kind: "whole" }, git })).inventory, kept);
  await repo.write("vendored.js", lines(20, "lib").replace("lib 10\n", "updated 10\n"));
  await repo.write("app.js", lines(60, "line").replace("line 30\n", "line thirty\n"));
  repo.commit("update the vendored copy and change one line");
  const scope = { kind: "since", commit: base };
  const changes = () => listGenesisProjectChanges({ projectRoot: repo.root, since: base });
  assert.deepEqual((await deepRunInventory({ sourceRoot: repo.root, scope, changes, git })).inventory, ["app.js:20-40"]);
});
