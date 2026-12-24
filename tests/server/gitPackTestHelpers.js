// A repository in the state Git's automatic maintenance acts on: more packs than its limit (gc.autoPackLimit, 50),
// made by one `git fast-import`, which closes a pack at each checkpoint.
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
// Past gc.autoPackLimit's 50, so Git's automatic maintenance would repack.
const MANY_PACKS = 55;

/**
 * Adds `count` packs to the repository at `repositoryPath`, one commit each on `refs/heads/upkeep-packs`, with no
 * maintenance of its own. Answers the branch's tip.
 * @param {string} repositoryPath a work tree or a bare repository
 * @param {number} [count]
 */
async function addPacks(repositoryPath, count = MANY_PACKS) {
  const blocks = [];
  for (let index = 1; index <= count; index += 1) {
    const message = `pack ${index}\n`;
    const content = `content ${index}\n`;
    blocks.push([
      "commit refs/heads/upkeep-packs",
      "committer Vibe64 Test <vibe64@example.test> 1700000000 +0000",
      `data ${Buffer.byteLength(message)}`,
      message,
      `M 644 inline pack-${index}.txt`,
      `data ${Buffer.byteLength(content)}`,
      content,
      "checkpoint",
      ""
    ].join("\n"));
  }
  // fastimport.unpackLimit=0 keeps each small checkpoint a pack rather than loose objects.
  const importing = execFileAsync("git", [
    "-c", "maintenance.auto=false", "-c", "fastimport.unpackLimit=0", "fast-import", "--quiet"
  ], { cwd: repositoryPath });
  importing.child.stdin.end(blocks.join(""));
  await importing;
  const { stdout } = await execFileAsync("git", ["rev-parse", "refs/heads/upkeep-packs"], { cwd: repositoryPath });
  return stdout.trim();
}

/** The number of packs in a Git folder. */
async function packCount(gitDir) {
  return (await readdir(path.join(gitDir, "objects", "pack"))).filter(name => name.endsWith(".pack")).length;
}

/**
 * Turns Git's automatic maintenance off in a test's own repository (a work tree or a bare one), as Vibe64 does in the
 * repositories it owns (gitUpkeep.js), with gc.auto too. From Git 2.54 every `git commit` starts a detached
 * `git maintenance run --auto`, which packs the repository behind a test while its next commits write: on 23 Dec 2026
 * two of three runs on the test machines lost a commit object mid-test. Call it before the repository's first commit.
 * @param {string} repositoryPath
 */
async function withoutGitMaintenance(repositoryPath) {
  await execFileAsync("git", ["config", "gc.auto", "0"], { cwd: repositoryPath });
  await execFileAsync("git", ["config", "maintenance.auto", "false"], { cwd: repositoryPath });
}

export { MANY_PACKS, addPacks, packCount, withoutGitMaintenance };
