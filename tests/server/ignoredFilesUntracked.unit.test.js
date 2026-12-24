import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// A .gitignore rule has no effect on a file Git already tracks: generated output such as vue-router's route types
// (vite.config.mjs writes types/typed-router.d.ts on every dev or build scan) would keep arriving in unrelated commits
// and leave a checkout with working changes after every build.
test("no file the repository's .gitignore rules ignore is tracked", () => {
  const trackedButIgnored = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--ignored", "--exclude-per-directory=.gitignore"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  ).split("\0").filter(Boolean);
  assert.deepEqual(trackedButIgnored, [], "untrack them with git rm --cached, or stop ignoring them");
});
