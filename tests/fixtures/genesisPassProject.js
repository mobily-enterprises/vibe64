import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initializeGenesisProject } from "@local/vibe64-genesis/server";
import { startCommandSpawner } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";

// A small Genesis project in a temporary Git repository, for tests that drive passes through the real Genesis, as the
// pass adapter's default runner runs it in the editor's process (genesisPassRun.js runGenesisInEditor), its Git through
// the editor's command spawner.

/**
 * Makes a temporary Genesis project holding `files`, committed with its Blueprint, with a committer of its own.
 * @param {Record<string, string>} files repository-relative path → content
 * @returns {Promise<{ root: string, commit: (files: Record<string, string>, message: string) => Promise<string>,
 *   cleanup: () => Promise<void> }>}
 */
async function makePassRepo(files) {
  startCommandSpawner();
  const base = await mkdtemp(path.join(os.tmpdir(), "genesis-pass-project-"));
  const root = path.join(base, "source");
  await mkdir(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = async (changed, message) => {
    for (const [file, content] of Object.entries(changed)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    }
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Pass Project");
  git("config", "user.email", "pass-project@example.invalid");
  git("config", "commit.gpgsign", "false");
  await initializeGenesisProject({ projectRoot: root });
  await commit({ ...files, "genesis/blueprint.md": "# Blueprint\n\nA tiny app.\n" }, "Start");
  return { root, commit, cleanup: () => rm(base, { recursive: true, force: true }) };
}

export { makePassRepo };
