import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The test side of the `genesis pass` stand-in (genesisPassStandIn.mjs): a runGenesis that runs it as the pass adapter
// runs the real Genesis CLI, and a small Git repository for it to run in. Tests that drive passes inject
// standInRunGenesis into createGenesisPassRun, so they never need the real Genesis.

const STAND_IN = fileURLToPath(new URL("./genesisPassStandIn.mjs", import.meta.url));

/**
 * Runs `genesis <args>` as the stand-in, in the session source, the way the adapter's runGenesis seam does.
 * The adapter also passes `stateDir`, which its args already carry, so it is ignored here.
 * @param {{ sourceRoot: string, args: string[], env?: Record<string, string> }} input args begin with "pass"
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
function standInRunGenesis({ sourceRoot, args, env = {} }) {
  return new Promise((resolve) => {
    execFile(process.execPath, [STAND_IN, ...args], { cwd: sourceRoot, env: { ...process.env, ...env }, encoding: "utf8" },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ exitCode, stdout, stderr: stderr || (error && typeof error.code !== "number" ? String(error.message) : "") });
      });
  });
}

/**
 * Makes a temporary Git repository holding `files`, committed, with a committer of its own.
 * @param {Record<string, string>} files repository-relative path → content
 * @returns {Promise<{ root: string, stateDir: (name: string) => string, commit: (files: Record<string, string>, message: string) => Promise<string>, cleanup: () => Promise<void> }>}
 */
async function makePassRepo(files) {
  const base = await mkdtemp(path.join(os.tmpdir(), "genesis-pass-stand-in-"));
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
  git("config", "user.name", "Pass Stand-in");
  git("config", "user.email", "stand-in@example.invalid");
  git("config", "commit.gpgsign", "false");
  await commit(files, "Start");
  return {
    root,
    stateDir: (name) => path.join(base, "state", name),
    commit,
    cleanup: () => rm(base, { recursive: true, force: true })
  };
}

export { makePassRepo, standInRunGenesis };
