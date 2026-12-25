import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { githubGitAuthScript } from "../../packages/vibe64-execution/src/server/env/githubGitAuthShell.js";

const execFileAsync = promisify(execFile);

// The askpass helper went to $TMPDIR/vibe64-git-askpass-$$, a name anyone sharing that folder could plant ahead as a
// link: the token-printing script was written through it, and Git ran whatever was there. It was never removed.
test("GitHub auth shell writes its askpass helper where nothing can be planted ahead, and removes it on exit", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-askpass-"));
  try {
    const script = [
      "set -euo pipefail",
      githubGitAuthScript(),
      "gh() { if [ \"$1 $2\" = 'auth token' ]; then echo gh-token; fi; }",
      "ln -s \"$TMPDIR/planted-target\" \"$TMPDIR/vibe64-git-askpass-$$\"",
      "vibe64_enable_github_git_auth_for_url https://github.com/vibe64/example.git",
      "\"$GIT_ASKPASS\" 'Username for https://github.com'",
      "\"$GIT_ASKPASS\" 'Password for https://x-access-token@github.com'"
    ].join("\n");
    const { stdout } = await execFileAsync("bash", ["-c", script], {
      env: { PATH: process.env.PATH, TMPDIR: temporaryRoot }
    });
    const left = (await readdir(temporaryRoot)).map((name) => name.replace(/-\d+$/u, "-<pid>"));
    assert.deepEqual({ answers: stdout.trim().split("\n"), left }, {
      answers: ["x-access-token", "gh-token"],
      // Only the planted link: nothing was written through it, and the helper's own folder is gone.
      left: ["vibe64-git-askpass-<pid>"]
    });
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});
