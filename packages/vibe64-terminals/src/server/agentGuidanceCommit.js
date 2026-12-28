// Commits what Vibe64 itself changed in a session's source, so a change the AI never asked for leaves no uncommitted
// work behind: Vibe64's guidance refresh (a pass's start and finish, and every check of a clean tree, refused it: F17,
// 26 Dec 2026), and what a workspace preparation's `genesis migrate` changes, a pass record it converts or a project
// format Prepare workspace migrates (which left the session reading "unsaved" right after a Save, with work nobody made:
// 28 Dec 2026).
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
 * The paths in the session source that already hold changes: each tracked one whose index or working copy differs from
 * HEAD (a deleted one included), and each one Git neither tracks nor ignores. What a commit of Vibe64's must not take.
 * @param {string} projectRoot the session source
 * @returns {Promise<Set<string>>}
 */
async function sourceChangedPaths(projectRoot) {
  const tracked = await git(projectRoot, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]);
  const untracked = await git(projectRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return new Set([...gitPaths(tracked), ...gitPaths(untracked)]);
}

/**
 * Commits, as a commit of its own with `message`, the paths among `changedFiles` (what Vibe64's own work reports it
 * changed) that Git shows changed, and nothing else: `--only` leaves the person's other staged and unstaged changes
 * exactly as they were, `--no-verify` runs none of the project's hooks for a commit the person never made. With
 * `includeNew`, a reported file Git neither tracks nor ignores is committed too; without it, it stays uncommitted.
 * Nothing is committed, and `skipped` says why, while a rebase, merge, cherry-pick or revert is unfinished, the index
 * holds conflicts, or (`changedBefore`, the paths sourceChangedPaths read before the work ran) one of those paths
 * already held changes of the session's own, which the commit would take with it (`mixed` names them); the files then
 * stay as the work left them.
 * @param {string} projectRoot the session source
 * @param {string[]} changedFiles project-relative paths the work reports changed
 * @param {{ message: string, includeNew?: boolean, changedBefore?: Set<string> | null }} options
 * @returns {Promise<{ committed: string[], commit?: string, skipped?: string, mixed?: string[] }>}
 */
async function commitVibe64Change(projectRoot, changedFiles = [], { message, includeNew = false, changedBefore = null }) {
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
  const added = includeNew
    ? gitPaths(await git(projectRoot, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...reported]))
    : [];
  const paths = [...gitPaths(await git(projectRoot, changed)), ...added];
  if (!paths.length) return { committed: [] };
  const mixed = changedBefore ? paths.filter((filePath) => changedBefore.has(filePath)) : [];
  if (mixed.length) return { committed: [], skipped: "changed-before", mixed };
  // A new file is made known to Git, with no content staged, so `--only` takes it as the work left it.
  if (added.length) await git(projectRoot, ["--literal-pathspecs", "add", "--intent-to-add", "--", ...added]);
  const commit = ["commit", "--only", "--no-verify", "--quiet", "-m", message, "--", ...paths];
  await git(projectRoot, ["--literal-pathspecs", ...commit]);
  return { committed: paths, commit: (await git(projectRoot, ["rev-parse", "HEAD"])).trim() };
}

/**
 * Commits, as a commit of its own, the files Git tracks among those Genesis reports the guidance refresh changed
 * (commitVibe64Change). New copies Git does not track stay uncommitted, in Current changes, as before.
 * @param {string} projectRoot the session source
 * @param {string[]} changedFiles project-relative paths Genesis reports changed
 * @returns {Promise<{ committed: string[], commit?: string, skipped?: string }>}
 */
function commitAgentGuidanceRefresh(projectRoot, changedFiles = []) {
  return commitVibe64Change(projectRoot, changedFiles, { message: AGENT_GUIDANCE_COMMIT_MESSAGE });
}

export { AGENT_GUIDANCE_COMMIT_MESSAGE, commitAgentGuidanceRefresh, commitVibe64Change, sourceChangedPaths };
