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
