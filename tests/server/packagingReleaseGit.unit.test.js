// Release Git (tags, exports, baseline reads, clones and pushes) runs through
// Vibe64's command gateway, never a bare process with the server's whole
// environment. (The Python publishing tools install outside every unit, into the
// editor's private state: publishingPrivateRoots.unit.test.js.)
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { releaseGit } from "../../packages/vibe64-packaging/src/server/git.js";

const ROOT = path.join(os.tmpdir(), "vibe64-release-git-project");

test("release Git runs as the daemon with the project policy and the repository marked safe", async () => {
  const requests = [];
  const ok = async (request) => { requests.push(request); return { ok: true, stdout: " abc \n" }; };
  assert.equal(await releaseGit(ROOT, ["rev-parse", "HEAD"], { runCommand: ok, env: { GIT_INDEX_FILE: "/tmp/index" }, stdin: "start\n" }), "abc");
  assert.deepEqual(
    (({ actor, command, args, cwd, allowedRoots, envPolicy, gitSafeDirectories, mode, purpose, env, input }) => ({ actor, command, args, cwd, allowedRoots, envPolicy, gitSafeDirectories, mode, purpose, env, input }))(requests[0]),
    { actor: "daemon", command: "git", args: ["rev-parse", "HEAD"], cwd: ROOT, allowedRoots: [ROOT], envPolicy: "project", gitSafeDirectories: [ROOT], mode: "capture", purpose: "source", env: { GIT_INDEX_FILE: "/tmp/index" }, input: "start\n" }
  );

  const refused = async () => ({ ok: false, stderr: "fatal: unable to access 'https://ada:secret@github.com/ada/notes.git/'" });
  assert.equal(await releaseGit(ROOT, ["rev-parse", "missing"], { runCommand: refused, optional: true }), null);
  await assert.rejects(releaseGit(ROOT, ["push"], { runCommand: refused, code: "VIBE64_PUBLISH_TAG_FAILED" }), (error) =>
    error.code === "VIBE64_PUBLISH_TAG_FAILED" && /\[credentials\]@github\.com/u.test(error.message) && !/secret/u.test(error.message));
  const missing = async () => ({ ok: false, error: "spawn git ENOENT" });
  await assert.rejects(releaseGit(ROOT, ["status"], { runCommand: missing, optional: true }), { code: "vibe64_git_missing" }, "a missing Git is said, even for an optional read");
});

test("release Git's unit sees its repository and the folders it names, and nothing else of the daemon's state", async () => {
  const requests = [];
  const ok = async (request) => { requests.push(request); return { ok: true, stdout: "" }; };
  await releaseGit(ROOT, ["tag", "v1"], { runCommand: ok });
  await releaseGit(ROOT, ["checkout", "--detach"], { runCommand: ok, read: ["/projects/shop/repository"] });
  // A command that only reads its repository names it read-only, and writes only what it names.
  await releaseGit(ROOT, ["checkout-index", "--all"], { runCommand: ok, read: [ROOT], write: ["/tmp/index", "/tmp/export"] });
  assert.deepEqual(requests.map((request) => request.view), [
    { read: [], write: [ROOT] },
    { read: ["/projects/shop/repository"], write: [ROOT] },
    { read: [ROOT], write: ["/tmp/index", "/tmp/export"] }
  ]);
});

test("no release module starts a process of its own", async () => {
  for (const file of [
    "packages/vibe64-packaging/src/server/release/exportCommit.js",
    "packages/vibe64-packaging/src/server/tagSavedCommit.js",
    "packages/vibe64-publishing/src/server/projectRepository.js",
    "packages/vibe64-publishing/src/server/service.js"
  ]) {
    assert.doesNotMatch(await readFile(path.join(import.meta.dirname, "../..", file), "utf8"), /node:child_process/u, file);
  }
});
