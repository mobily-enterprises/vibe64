import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createLaunchRestartBaseline } from "../../packages/vibe64-terminals/src/server/launchRestart.js";
import { readPreparedTree, readStepInputs } from "../../packages/vibe64-terminals/src/server/workspaceSetupTree.js";
import { swapFolderAfterLookup } from "./swapBeforeOpening.js";

const execFileAsync = promisify(execFile);
const COMMIT = "a".repeat(40);

// The editor hashes files in the session's source to tell when a preparation or
// a launch is out of date. A file whose folder is swapped for a link after the
// editor looked at it, or a link the session left out of the source, must not
// be read outside the source (the editor's own files, or an endless device):
// its hash is that of the source's own content or none, never the outside file's.
async function withSource(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-source-hashes-"));
  t.after(() => rm(base, { force: true, recursive: true }));
  const outside = path.join(base, "editor-private");
  await mkdir(outside);
  await writeFile(path.join(outside, "f.txt"), "SECRET");
  return { base, outside };
}

async function sourceWith(base, name, text) {
  const sourcePath = path.join(base, name);
  await mkdir(path.join(sourcePath, "dir"), { recursive: true });
  await writeFile(path.join(sourcePath, "dir", "f.txt"), text);
  return sourcePath;
}

// Git as the preparation sees it: one commit and one untracked file, dir/f.txt.
async function fakeGit(command, args) {
  if (args[0] === "ls-files") return { ok: true, stdout: "" };
  return { ok: true, stdout: `# branch.oid ${COMMIT}\0? dir/f.txt\0` };
}

for (const [label, read] of [
  ["a preparation's tree", (sourcePath) => readPreparedTree({ sourcePath, recipeHash: "r", runCommand: fakeGit })],
  ["a step's inputs", (sourcePath) => readStepInputs({ sourcePath, inputs: ["dir"], runCommand: fakeGit })]
]) {
  test(`${label} never hashes a file through its folder swapped for a link after the check`, async (t) => {
    const { base, outside } = await withSource(t);
    // What the hash is when the editor reads the outside file's content.
    const outsideHash = await read(await sourceWith(base, "holds-secret", "SECRET"));
    // As long as the outside file, so only the content read can tell them apart.
    const sourcePath = await sourceWith(base, "source", "MINE!!");
    const swapped = swapFolderAfterLookup(t, {
      lookup: path.join(sourcePath, "dir", "f.txt"),
      folder: path.join(sourcePath, "dir"),
      target: outside,
      aside: path.join(base, "dir-aside")
    });
    const hashed = await read(sourcePath);
    assert.equal(swapped(), true);
    assert.notDeepEqual(hashed, outsideHash);
  });
}

test("a launch's restart baseline never hashes a file a link in the source leads to outside it", async (t) => {
  const { base, outside } = await withSource(t);
  const root = path.join(base, "app");
  await mkdir(path.join(root, "server"), { recursive: true });
  for (const args of [["init", "-q"], ["config", "user.email", "vibe64@example.test"], ["config", "user.name", "Vibe64 Test"]]) {
    await execFileAsync("git", args, { cwd: root });
  }
  await writeFile(path.join(root, "server", "app.js"), "export const value = 1;\n");
  await execFileAsync("git", ["add", "."], { cwd: root });
  await execFileAsync("git", ["commit", "-q", "-m", "Initial app"], { cwd: root });
  await symlink(path.join(outside, "f.txt"), path.join(root, "server", "leak.txt"));
  const baseline = await createLaunchRestartBaseline({ restartOnChange: { include: ["server/**"], label: "server files" }, worktreePath: root });
  assert.deepEqual(baseline.dirtyEntries, ["server/leak.txt\toutside"]);
});
