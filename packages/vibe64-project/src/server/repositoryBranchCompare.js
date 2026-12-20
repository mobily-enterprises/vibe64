import { runVibe64Command } from "@local/vibe64-execution/server";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { validRepositoryBranch } from "@local/vibe64-core/server/projectRepository";
import { branchRepository, githubRepositoryRead } from "./repositoryBranches.js";
import { runProjectSourceExclusive } from "./projectSourceMutationLock.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

// The branches an overview answers at most, and by default.
const OVERVIEW_PAGE = 20;
// The most of a GitHub GraphQL connection one request answers.
const GITHUB_PAGE_MAX = 100;
// The most commits and files a comparison answers.
const COMPARE_COMMITS = 50;
const COMPARE_FILES = 300;
// Separates the fields of one Git record.
const FIELD = "\u001f";
const GITHUB_FILE_STATUS = Object.freeze({ added: "A", removed: "D", modified: "M", renamed: "R", copied: "C", changed: "T" });

const unreadable = () => new Error("GitHub returned an unreadable branch comparison.");
const missingBranch = () => vibe64Error(
  "That branch is not in the repository. Refresh the branch list and choose it again.",
  "vibe64_repository_branch_missing",
  { status: 404 }
);

/** A date as ISO 8601 in UTC, or null for none. @param {unknown} value */
function isoDate(value) {
  const time = Date.parse(String(value || ""));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** The branch name asked, refused unless Git could name a branch so. @param {unknown} name */
function branchName(name) {
  if (!validRepositoryBranch(name)) {
    throw vibe64Error("Choose a valid repository branch.", "vibe64_repository_branch_name_invalid");
  }
  return /** @type {string} */ (name);
}

/**
 * The rows of one page from a listing read from `offset`, `limit + 1` names at most: the first `limit` that are not the
 * base, and where the next page starts in the listing (null when no branch but the base is left).
 * @param {Array<{ name: string }>} nodes the listing from `offset`
 * @param {{ base: string, offset: number, limit: number, listed: number }} page `listed` counts the whole listing
 */
function pageOf(nodes, { base, offset, limit, listed }) {
  const rows = [];
  let next = offset;
  for (const node of nodes) {
    if (rows.length === limit) break;
    next += 1;
    if (node.name !== base) rows.push(node);
  }
  const more = nodes.slice(next - offset).some((node) => node.name !== base) || offset + nodes.length < listed;
  return { rows, nextOffset: more ? next : null };
}

/**
 * GitHub's overview: the base's commit, and a page of branches each with its last commit and how far it is ahead of and
 * behind the base. One GraphQL request while `offset` is 0, one more each 100 branches skipped before it.
 * @param {(endpoint: string, payload?: unknown, method?: string) => Promise<any>} api
 * @param {string} repository owner/name
 * @param {{ base: string, search?: string, offset: number, limit: number }} asked
 */
async function githubOverview(api, repository, { base, search, offset, limit }) {
  const read = githubRepositoryRead(api, repository);
  const refs = (fields) => `refs(refPrefix:"refs/heads/", first:$take, after:$after, query:$search, orderBy:{ field:ALPHABETICAL, direction:ASC }) {
    totalCount pageInfo { hasNextPage endCursor } nodes { ${fields} }
  }`;
  const declared = ", $take:Int!, $after:String, $search:String";
  let after = null;
  for (let skipped = 0; skipped < offset;) {
    const found = (await read(declared, refs("name"), { take: Math.min(GITHUB_PAGE_MAX, offset - skipped), after, search: search || null })).refs;
    if (!Array.isArray(found?.nodes)) throw unreadable();
    skipped += found.nodes.length;
    if (!found.pageInfo?.hasNextPage || !found.pageInfo.endCursor || !found.nodes.length) break;
    after = found.pageInfo.endCursor;
  }
  // Ref.compare(headRef) compares the listed branch, as its base, with headRef: its aheadBy counts the commits the
  // project's base has that the branch lacks, its behindBy the commits the branch has that the base lacks.
  const found = await read(
    `${declared}, $base:String!, $baseRef:String!`,
    `baseRef: ref(qualifiedName:$baseRef) { target { oid } } ${refs(`name target { oid ... on Commit { committedDate messageHeadline author { name } } }
      compare(headRef:$base) { aheadBy behindBy }`)}`,
    { take: limit + 1, after, search: search || null, base, baseRef: `refs/heads/${base}` }
  );
  const baseCommit = found.baseRef?.target?.oid;
  if (typeof baseCommit !== "string") throw missingBranch();
  if (!Array.isArray(found.refs?.nodes) || !Number.isSafeInteger(found.refs.totalCount)) throw unreadable();
  const nodes = found.refs.nodes.filter((node) => typeof node?.name === "string" && typeof node.target?.oid === "string");
  const { rows, nextOffset } = pageOf(nodes, { base, offset, limit, listed: found.refs.totalCount });
  // GitHub counts the base among the branches its search matches; the overview leaves the base out.
  const baseListed = !search || nodes.some((node) => node.name === base) || base.toLowerCase().includes(search.toLowerCase());
  return {
    baseCommit,
    total: Math.max(0, found.refs.totalCount - (baseListed ? 1 : 0)),
    nextOffset,
    branches: rows.map(({ name, target, compare }) => ({
      name,
      commit: target.oid,
      committedAt: isoDate(target.committedDate),
      author: String(target.author?.name || ""),
      subject: String(target.messageHeadline || ""),
      ahead: Number.isSafeInteger(compare?.behindBy) ? compare.behindBy : null,
      behind: Number.isSafeInteger(compare?.aheadBy) ? compare.aheadBy : null
    }))
  };
}

/**
 * The Vibe64 Git repository's overview: every branch read from its refs at once, then one count of commits each side
 * for each branch of the page.
 * @param {(args: string[]) => Promise<string>} git
 * @param {{ base: string, search?: string, offset: number, limit: number }} asked
 */
async function localOverview(git, { base, search, offset, limit }) {
  const listing = await git(["for-each-ref", "--sort=refname",
    "--format=%(refname:lstrip=2)%1f%(objectname)%1f%(committerdate:iso-strict)%1f%(authorname)%1f%(contents:subject)", "refs/heads"]);
  const all = listing.split("\n").filter(Boolean).map((line) => {
    const [name, commit, committedAt, author, subject = ""] = line.split(FIELD);
    return { name, commit, committedAt: isoDate(committedAt), author, subject };
  });
  const baseCommit = all.find((branch) => branch.name === base)?.commit;
  if (!baseCommit) throw missingBranch();
  const words = String(search || "").toLowerCase();
  const matched = words ? all.filter((branch) => branch.name.toLowerCase().includes(words)) : all;
  const { rows, nextOffset } = pageOf(matched.slice(offset, offset + limit + 1), { base, offset, limit, listed: matched.length });
  const branches = await Promise.all(rows.map(async (row) => {
    // The left side counts the commits only the base has, the right side those only the branch has.
    const [behind, ahead] = (await git(["rev-list", "--left-right", "--count", `${baseCommit}...${row.commit}`])).split(/\s+/u).map(Number);
    return { ...row, ahead, behind };
  }));
  return { baseCommit, total: matched.filter((branch) => branch.name !== base).length, nextOffset, branches };
}

/**
 * GitHub's comparison of a branch with the base: one REST request, which answers at most 250 commits (the newest last)
 * and 300 files, with no count of files.
 * @param {(endpoint: string, payload?: unknown, method?: string, options?: object) => Promise<any>} api
 * @param {string} repository owner/name
 * @param {{ base: string, branch: string }} asked
 */
async function githubCompare(api, repository, { base, branch }) {
  const ref = (name) => encodeURIComponent(name).replace(/%2F/giu, "/");
  const found = await api(`repos/${repository}/compare/${ref(base)}...${ref(branch)}`, undefined, "GET", { allowNotFound: true });
  if (!found) throw missingBranch();
  if (!Array.isArray(found.commits) || !Array.isArray(found.files ?? [])) throw unreadable();
  const commits = found.commits.slice(-COMPARE_COMMITS).reverse().map((entry) => ({
    commit: String(entry.sha || ""),
    shortCommit: String(entry.sha || "").slice(0, 7),
    subject: String(entry.commit?.message || "").split("\n")[0],
    author: String(entry.commit?.author?.name || ""),
    committedAt: isoDate(entry.commit?.committer?.date)
  }));
  const files = (found.files ?? []).slice(0, COMPARE_FILES).map((file) => ({
    path: String(file.filename || ""),
    status: GITHUB_FILE_STATUS[file.status] || "M",
    ...(file.previous_filename ? { previousPath: String(file.previous_filename) } : {})
  }));
  const totalCommits = Number.isSafeInteger(found.total_commits) ? found.total_commits : found.commits.length;
  return {
    mergeBase: found.merge_base_commit?.sha ? String(found.merge_base_commit.sha) : null,
    commits,
    commitsTruncated: totalCommits > commits.length,
    files,
    // GitHub stops at 300 files and counts none: 300 may be more.
    filesTruncated: (found.files ?? []).length >= COMPARE_FILES
  };
}

/**
 * The Vibe64 Git repository's comparison of a branch with the base: the branch's own commits, newest first, and the
 * files it changes since the merge base.
 * @param {(args: string[]) => Promise<string>} git
 * @param {{ base: string, branch: string }} asked
 */
async function localCompare(git, { base, branch }) {
  const refs = await git(["for-each-ref", "--format=%(refname:lstrip=2)%1f%(objectname)", `refs/heads/${base}`, `refs/heads/${branch}`]);
  const commitOf = (name) => refs.split("\n").map((line) => line.split(FIELD)).find(([listed]) => listed === name)?.[1];
  const baseCommit = commitOf(base);
  const branchCommit = commitOf(branch);
  if (!baseCommit || !branchCommit) throw missingBranch();
  const [log, mergeBase] = await Promise.all([
    git(["log", `--format=%H${FIELD}%h${FIELD}%cI${FIELD}%an${FIELD}%s`, "-n", String(COMPARE_COMMITS + 1), `${baseCommit}..${branchCommit}`]),
    // Branches with no history in common have no merge base: their files are compared with the base itself.
    git(["merge-base", baseCommit, branchCommit]).catch(() => "")
  ]);
  const listed = log.split("\n").filter(Boolean).map((line) => {
    const [commit, shortCommit, committedAt, author, subject = ""] = line.split(FIELD);
    return { commit, shortCommit, subject, author, committedAt: isoDate(committedAt) };
  });
  const changes = (await git(["diff", "--name-status", "-z", "-M", mergeBase || baseCommit, branchCommit])).split("\0").filter(Boolean);
  const files = [];
  for (let index = 0; index < changes.length;) {
    const status = changes[index][0];
    if (status === "R" || status === "C") {
      files.push({ path: changes[index + 2], status, previousPath: changes[index + 1] });
      index += 3;
    } else {
      files.push({ path: changes[index + 1], status });
      index += 2;
    }
  }
  return {
    mergeBase: mergeBase || null,
    commits: listed.slice(0, COMPARE_COMMITS),
    commitsTruncated: listed.length > COMPARE_COMMITS,
    files: files.slice(0, COMPARE_FILES),
    filesTruncated: files.length > COMPARE_FILES
  };
}

/**
 * A page of the project's branches compared with a base branch (the project's branch unless `base` names another),
 * read only: each branch's last commit, its author, date and subject, and how many commits it has that the base lacks
 * (`ahead`) and the base has that it lacks (`behind`). The base itself is left out; `nextOffset` continues the list.
 * @param {object} project
 * @param {{ base?: string, search?: string, offset?: number, limit?: number, vibe64User?: object }} input
 * @param {{ runCommand?: Function, env: RuntimeEnv, runExclusive?: Function }} options
 */
async function repositoryBranchesOverview(project, input, {
  runCommand = runVibe64Command,
  env,
  runExclusive = runProjectSourceExclusive
}) {
  const { api, repository, git } = branchRepository(project, input, { runCommand, env });
  const base = branchName(input.base ?? project.repository?.defaultBranch);
  const offset = input.offset || 0;
  const limit = Math.min(input.limit || OVERVIEW_PAGE, OVERVIEW_PAGE);
  const asked = { base, search: input.search, offset, limit };
  return runExclusive(project.projectRuntimeRoot, async () => {
    const { baseCommit, total, nextOffset, branches } = api
      ? await githubOverview(api, repository, asked)
      : await localOverview(git, asked);
    return { ok: true, base, baseCommit, branches, total, offset, nextOffset };
  }, { operation: "read-repository-branches" });
}

/**
 * One branch compared with a base branch (the project's branch unless `base` names another), read only: the commits
 * the branch has that the base lacks, newest first, at most 50, and the files it changes since their merge base, at
 * most 300, each with whether more were left out.
 * @param {object} project
 * @param {{ branch: string, base?: string, vibe64User?: object }} input
 * @param {{ runCommand?: Function, env: RuntimeEnv, runExclusive?: Function }} options
 */
async function repositoryBranchCompare(project, input, {
  runCommand = runVibe64Command,
  env,
  runExclusive = runProjectSourceExclusive
}) {
  const { api, repository, git } = branchRepository(project, input, { runCommand, env });
  const base = branchName(input.base ?? project.repository?.defaultBranch);
  const branch = branchName(input.branch);
  return runExclusive(project.projectRuntimeRoot, async () => {
    const compared = api ? await githubCompare(api, repository, { base, branch }) : await localCompare(git, { base, branch });
    return { ok: true, base, branch, ...compared };
  }, { operation: "read-repository-branches" });
}

export { repositoryBranchCompare, repositoryBranchesOverview };
