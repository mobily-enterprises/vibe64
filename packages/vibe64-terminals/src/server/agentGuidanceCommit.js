// Commits what Vibe64's guidance refresh changed in files Git tracks, so a refresh the AI never asked for leaves no
// uncommitted work behind: a pass's start and finish, and every check of a clean tree, refused it (F17, 26 Dec 2026).
import { lstat } from "node:fs/promises";
import path from "node:path";
import { sourceGit } from "./afterPlanBase.js";

const AGENT_GUIDANCE_COMMIT_MESSAGE = "Refresh Genesis agent integrations and skills";
// A refresh during one of these leaves its files uncommitted, as before: committing would end it or mix into it.
const UNFINISHED_GIT_OPERATIONS = Object.freeze(["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD",
  "REVERT_HEAD", "sequencer"]);

function gitPaths(stdout = "") {
  return stdout.split("\0").filter(Boolean);
}

async function git(projectRoot, args) {
  const result = await sourceGit(projectRoot, args);
  if (!result.ok) throw Object.assign(new Error(`git ${args[0]} failed: ${result.output}`), { code: "vibe64_agent_guidance_git_failed" });
  return result.stdout;
}

/**
 * Commits, as a commit of its own, the files Git tracks among those Genesis reports the refresh changed, and nothing
 * else: `--only` leaves the person's other staged and unstaged changes exactly as they were, `--no-verify` runs none of
 * the project's hooks for a commit the person never made. New copies Git does not track stay uncommitted, in Current
 * changes, as before. Nothing is committed while a rebase, merge, cherry-pick or revert is unfinished, or the index
 * holds conflicts; then the files stay as the refresh left them and `skipped` says why.
 * @param {string} projectRoot the session source
 * @param {string[]} changedFiles project-relative paths Genesis reports changed
 * @returns {Promise<{ committed: string[], commit?: string, skipped?: string }>}
 */
async function commitAgentGuidanceRefresh(projectRoot, changedFiles = []) {
  const reported = [...new Set(changedFiles.map(String).filter(Boolean))];
  if (!reported.length) return { committed: [] };
  if (!(await sourceGit(projectRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).ok) {
    return { committed: [], skipped: "no-head" };
  }
  const gitDir = (await git(projectRoot, ["rev-parse", "--absolute-git-dir"])).trim();
  for (const marker of UNFINISHED_GIT_OPERATIONS) {
    if (await lstat(path.join(gitDir, marker)).catch(() => null)) return { committed: [], skipped: "operation-in-progress" };
  }
  if ((await git(projectRoot, ["ls-files", "--unmerged", "-z"])).length) return { committed: [], skipped: "conflicts" };
  // Tracked paths whose working copy differs from HEAD, a deleted one included; a reported folder names its files.
  const changed = ["--literal-pathspecs", "diff", "--name-only", "--no-renames", "-z", "HEAD", "--", ...reported];
  const paths = gitPaths(await git(projectRoot, changed));
  if (!paths.length) return { committed: [] };
  const commit = ["commit", "--only", "--no-verify", "--quiet", "-m", AGENT_GUIDANCE_COMMIT_MESSAGE, "--", ...paths];
  await git(projectRoot, ["--literal-pathspecs", ...commit]);
  return { committed: paths, commit: (await git(projectRoot, ["rev-parse", "HEAD"])).trim() };
}

export { AGENT_GUIDANCE_COMMIT_MESSAGE, commitAgentGuidanceRefresh };
