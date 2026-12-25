// A saved commit exports into a clean folder from an ordinary checkout and from
// a bare canonical repository alike, with file times set to the commit time.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { exportSavedCommit } from "../../packages/vibe64-packaging/src/server/release/exportCommit.js";
import { gitProject } from "./packagingRegistryTestTools.js";

const run = promisify(execFile);

test("a saved commit exports from a working checkout and from a bare repository", async (t) => {
  const { root, commit } = await gitProject(t, { "package.json": "{\"name\":\"notes\"}\n", "src/index.js": "export {};\n" });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-export-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const bare = path.join(scratch, "canonical.git");
  await run("git", ["clone", "-q", "--bare", root, bare]);

  for (const [label, projectRoot] of [["checkout", root], ["bare", bare]]) {
    const directory = path.join(scratch, label);
    const exported = await exportSavedCommit({ projectRoot, commit, directory });
    assert.equal(await readFile(path.join(directory, "src", "index.js"), "utf8"), "export {};\n", label);
    assert.equal(Math.round((await stat(path.join(directory, "package.json"))).mtimeMs / 1000), exported.commitTime, `${label} file times are the commit time`);
    await assert.rejects(stat(path.join(directory, ".git")), `${label} export has no Git metadata`);
  }
});

test("a package build leaves out the project's Genesis and agent files, from checkouts and bare repositories", async (t) => {
  const { VIBE64_PACKAGING_SOURCE_EXCLUSIONS } = await import("../../packages/vibe64-genesis/src/server/packaging.js");
  const { root, commit } = await gitProject(t, {
    "pyproject.toml": "[project]\nname = \"weather-kit\"\n",
    "weather_kit/__init__.py": "",
    "genesis/stack.md": "# Stack\n",
    ".genesis/machine-city.json": "{}\n",
    ".agents/skills/genesis-project/SKILL.md": "skill\n",
    ".claude/settings.json": "{}\n",
    ".codex/hooks.json": "{}\n",
    ".opencode/plugins/genesis-project-guidance.js": "export {};\n",
    "docs/genesis.md": "kept: only the top-level folders are left out\n"
  });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-export-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const bare = path.join(scratch, "canonical.git");
  await run("git", ["clone", "-q", "--bare", root, bare]);
  for (const [label, projectRoot] of [["checkout", root], ["bare", bare]]) {
    const directory = path.join(scratch, label);
    await exportSavedCommit({ projectRoot, commit, directory, exclude: VIBE64_PACKAGING_SOURCE_EXCLUSIONS });
    for (const left of ["genesis", ".genesis", ".agents", ".claude", ".codex", ".opencode"]) {
      await assert.rejects(stat(path.join(directory, left)), `${label} export leaves out ${left}`);
    }
    assert.ok(await stat(path.join(directory, "weather_kit", "__init__.py")), `${label} keeps the package`);
    assert.ok(await stat(path.join(directory, "docs", "genesis.md")), `${label} keeps nested files that only share the name`);
  }
  const { stdout } = await run("git", ["-C", root, "status", "--porcelain"]);
  assert.equal(stdout, "", "the project's own index and worktree are untouched");
});

// 24 Dec 2026: the export folder is in a folder a session or the project's own code can write, and Git wrote the
// commit's files there itself (checkout-index), through whatever links it found on the way, from an index file in the
// workspace's temporary folder. The commit's files are now written from Git's objects by the editor, through no link.
test("an export folder swapped for a link is refused, and nothing is written where the link leads", async (t) => {
  const { root, commit } = await gitProject(t, { "package.json": "{\"name\":\"notes\"}\n", "src/index.js": "export {};\n" });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-export-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const elsewhere = path.join(scratch, "elsewhere");
  await mkdir(elsewhere);
  const directory = path.join(scratch, "work", "project");
  await mkdir(path.dirname(directory));
  await symlink(elsewhere, directory);
  await assert.rejects(exportSavedCommit({ projectRoot: root, commit, directory }), { code: "vibe64_path_link" });
  assert.deepEqual(await readdir(elsewhere), [], "nothing was written through the link");
});

test("an export keeps the commit's executable files, links and empty files as Git checks them out", async (t) => {
  const { root } = await gitProject(t, { "gradlew": "#!/bin/sh\necho build\n", "empty.txt": "", "assets/logo.bin": Buffer.from([0, 255, 10, 13, 0]) });
  await chmod(path.join(root, "gradlew"), 0o755);
  await symlink("assets/logo.bin", path.join(root, "logo"));
  await run("git", ["-C", root, "add", "-A"]);
  await run("git", ["-C", root, "-c", "user.name=Canary", "-c", "user.email=canary@example.invalid", "commit", "-q", "-m", "Link"]);
  const commit = (await run("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-export-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const directory = path.join(scratch, "project");
  const exported = await exportSavedCommit({ projectRoot: root, commit, directory });
  assert.equal((await stat(path.join(directory, "gradlew"))).mode & 0o100, 0o100, "gradlew stays executable");
  assert.equal((await stat(path.join(directory, "empty.txt"))).mode & 0o100, 0, "a plain file is not executable");
  assert.equal(await readFile(path.join(directory, "empty.txt"), "utf8"), "");
  assert.deepEqual([...await readFile(path.join(directory, "assets", "logo.bin"))], [0, 255, 10, 13, 0], "bytes exactly as committed");
  assert.ok((await lstat(path.join(directory, "logo"))).isSymbolicLink());
  assert.equal(await readlink(path.join(directory, "logo")), "assets/logo.bin");
  assert.equal(Math.round((await lstat(path.join(directory, "assets"))).mtimeMs / 1000), exported.commitTime, "folders get the commit time too");
});

test("an export is refused for a commit that is not a full id, a folder that is not absolute and one that is not empty, and writes nothing", async (t) => {
  const { root, commit } = await gitProject(t, { "package.json": "{\"name\":\"notes\"}\n", "src/index.js": "export {};\n" });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-export-refused-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const directory = path.join(scratch, "out");
  const refused = (fields, code) => assert.rejects(exportSavedCommit({ projectRoot: root, commit, directory, ...fields }), { code }, JSON.stringify(fields));

  await refused({ commit: commit.slice(0, 12) }, "VIBE64_PUBLISH_EXPORT_COMMIT_INVALID");
  await refused({ commit: "HEAD" }, "VIBE64_PUBLISH_EXPORT_COMMIT_INVALID");
  await refused({ commit: "" }, "VIBE64_PUBLISH_EXPORT_COMMIT_INVALID");
  await refused({ directory: "relative/out" }, "VIBE64_PUBLISH_EXPORT_FOLDER_INVALID");
  await refused({ projectRoot: "relative/project" }, "VIBE64_PUBLISH_EXPORT_ROOT_INVALID");
  await assert.rejects(stat(directory), { code: "ENOENT" }, "a refused export made no folder");

  // A folder with anything in it is no place for a release's files: an earlier build's would be built in again.
  await mkdir(directory);
  await writeFile(path.join(directory, "stale.txt"), "from an earlier build\n");
  await refused({}, "VIBE64_PUBLISH_EXPORT_FOLDER_NOT_EMPTY");
  assert.deepEqual(await readdir(directory), ["stale.txt"], "nothing was written over it");
  await rm(path.join(directory, "stale.txt"));
  // An empty folder is taken as it is.
  const exported = await exportSavedCommit({ projectRoot: root, commit, directory });
  assert.equal(exported.directory, directory);
  assert.equal(await readFile(path.join(directory, "src", "index.js"), "utf8"), "export {};\n");
});
