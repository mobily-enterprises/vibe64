import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { repositoryBranchCompare, repositoryBranchesOverview } from "../../packages/vibe64-project/src/server/repositoryBranchCompare.js";
import { runProjectSourceExclusive } from "../../packages/vibe64-project/src/server/projectSourceMutationLock.js";

// The Branches tab reads a page of the project's branches, each with its last commit and how far it is ahead of and
// behind a base branch, and one branch compared with the base: its own commits and the files it changes. Both only
// read: a Vibe64 Git repository through Git, a GitHub repository through one stand-in request each.

const execFileAsync = promisify(execFile);
const isolatedGit = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

/** Runs Git in `cwd` as `author` at `date`. */
async function git(cwd, args, { author = "Main Author", date = "2026-01-01T00:00:00Z" } = {}) {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...isolatedGit,
    GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: "author@example.test", GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: "author@example.test", GIT_COMMITTER_DATE: date } });
  return stdout.trim();
}

/** The project's command runner, running each command as asked and counting them. */
function localRunner() {
  const commands = [];
  async function runCommand(request) {
    commands.push(request.args.slice(2, 3).join(""));
    try {
      const { stdout } = await execFileAsync(request.command, request.args, { cwd: request.cwd, encoding: "utf8", env: { ...process.env, ...isolatedGit } });
      return { ok: true, stdout };
    } catch (error) {
      return { ok: false, stdout: error.stdout || "", stderr: error.stderr || error.message };
    }
  }
  return { runCommand, commands };
}

/**
 * A repository with main, and branches made from it: feature/one (two commits of its own; main moved on after it),
 * feature/two (one commit, made from main's newest) and stale (none of its own, left behind by main).
 */
async function withRepository(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-branch-compare-"));
  try {
    const commit = async (message, files, at, author = "Main Author") => {
      for (const [name, contents] of Object.entries(files)) {
        if (contents === null) await git(root, ["rm", "-q", name]);
        else await writeFile(path.join(root, name), contents, "utf8");
      }
      await git(root, ["add", "-A"]);
      await git(root, ["commit", "-q", "-m", message], { author, date: at });
      return git(root, ["rev-parse", "HEAD"]);
    };
    await git(root, ["init", "-q", "--initial-branch=main"]);
    const initial = await commit("Initial", { "a.txt": "a\n", "b.txt": "a file renamed whole on feature/one\n" }, "2026-01-01T00:00:00Z");
    await git(root, ["branch", "stale"]);
    await git(root, ["checkout", "-q", "-b", "feature/one"]);
    const oneFirst = await commit("One first", { "c.txt": "c\n" }, "2026-01-02T00:00:00Z", "One Author");
    await git(root, ["mv", "b.txt", "b-renamed.txt"]);
    const oneSecond = await commit("One second\n\nIts body.", { "a.txt": "a changed\n" }, "2026-01-03T00:00:00Z", "One Author");
    await git(root, ["checkout", "-q", "main"]);
    const mainLater = await commit("Main later", { "d.txt": "d\n" }, "2026-01-04T00:00:00Z");
    await git(root, ["checkout", "-q", "-b", "feature/two"]);
    const twoOnly = await commit("Two only", { "a.txt": null }, "2026-01-05T09:30:00+02:00", "Two Author");
    await git(root, ["checkout", "-q", "main"]);
    const project = { repositoryMode: "managed_git", repository: { mode: "managed_git", defaultBranch: "main" },
      canonicalRepositoryPath: path.join(root, ".git"), projectRuntimeRoot: root };
    await run({ project, commits: { initial, oneFirst, oneSecond, mainLater, twoOnly } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a Vibe64 Git overview pages the branches with their last commit and how far each is ahead of and behind the base", async () => {
  await withRepository(async ({ project, commits }) => {
    const { runCommand, commands } = localRunner();
    const read = (input) => repositoryBranchesOverview(project, input, { runCommand, env: {} });
    const row = (name, commit, committedAt, author, subject, ahead, behind) => ({ name, commit, committedAt, author, subject, ahead, behind });
    const one = row("feature/one", commits.oneSecond, "2026-01-03T00:00:00.000Z", "One Author", "One second", 2, 1);
    const two = row("feature/two", commits.twoOnly, "2026-01-05T07:30:00.000Z", "Two Author", "Two only", 1, 0);
    const stale = row("stale", commits.initial, "2026-01-01T00:00:00.000Z", "Main Author", "Initial", 0, 1);

    const first = await read({ limit: 2 });
    assert.deepEqual(first, { ok: true, base: "main", baseCommit: commits.mainLater, branches: [one, two], total: 3, offset: 0, nextOffset: 2 });
    assert.deepEqual(commands, ["for-each-ref", "rev-list", "rev-list"], "one listing, then one count per row of the page");
    const second = await read({ limit: 2, offset: first.nextOffset });
    assert.deepEqual([second.branches, second.total, second.offset, second.nextOffset], [[stale], 3, 2, null], "the base is left out");
    assert.deepEqual((await read({})).branches, [one, two, stale]);

    const searched = await read({ search: "TWO" });
    assert.deepEqual([searched.branches, searched.total, searched.nextOffset], [[two], 1, null]);
    assert.deepEqual([(await read({ search: "mai" })).branches, (await read({ search: "mai" })).total], [[], 0]);

    const fromOne = await read({ base: "feature/one" });
    assert.deepEqual([fromOne.base, fromOne.baseCommit], ["feature/one", commits.oneSecond]);
    assert.deepEqual(fromOne.branches.map(({ name, ahead, behind }) => [name, ahead, behind]),
      [["feature/two", 2, 2], ["main", 1, 2], ["stale", 0, 2]]);

    await assert.rejects(read({ base: "gone" }), { code: "vibe64_repository_branch_missing", status: 404 });
    const before = commands.length;
    await assert.rejects(read({ base: "--all" }), { code: "vibe64_repository_branch_name_invalid" });
    assert.equal(commands.length, before, "a name Git could read as an option runs nothing");
  });
});

test("a Vibe64 Git comparison answers the branch's own commits, newest first, and the files it changes since the merge base", async () => {
  await withRepository(async ({ project, commits }) => {
    const { runCommand, commands } = localRunner();
    const compare = (input) => repositoryBranchCompare(project, input, { runCommand, env: {} });

    const one = await compare({ branch: "feature/one" });
    assert.deepEqual(one, {
      ok: true, base: "main", branch: "feature/one", mergeBase: commits.initial,
      commits: [
        { commit: commits.oneSecond, shortCommit: commits.oneSecond.slice(0, 7), subject: "One second", author: "One Author", committedAt: "2026-01-03T00:00:00.000Z" },
        { commit: commits.oneFirst, shortCommit: commits.oneFirst.slice(0, 7), subject: "One first", author: "One Author", committedAt: "2026-01-02T00:00:00.000Z" }
      ],
      commitsTruncated: false,
      files: [
        { path: "a.txt", status: "M" },
        { path: "b-renamed.txt", status: "R", previousPath: "b.txt" },
        { path: "c.txt", status: "A" }
      ],
      filesTruncated: false
    });
    const two = await compare({ branch: "feature/two", base: "main" });
    assert.deepEqual([two.mergeBase, two.commits.map(({ subject }) => subject), two.files], [commits.mainLater, ["Two only"], [{ path: "a.txt", status: "D" }]]);
    const main = await compare({ branch: "main", base: "feature/one" });
    assert.deepEqual([main.commits.map(({ subject }) => subject), main.files], [["Main later"], [{ path: "d.txt", status: "A" }]]);

    for (const input of [{ branch: "gone" }, { branch: "feature/one", base: "gone" }]) {
      await assert.rejects(compare(input), { code: "vibe64_repository_branch_missing", status: 404 }, JSON.stringify(input));
    }
    const before = commands.length;
    await assert.rejects(compare({ branch: "-p" }), { code: "vibe64_repository_branch_name_invalid" });
    assert.equal(commands.length, before);
    await assert.rejects(repositoryBranchCompare({ ...project, repositoryMode: "local_source", repository: { mode: "local_source" } },
      { branch: "feature/one" }, { runCommand, env: {} }), { code: "vibe64_repository_branches_local_folder" });
  });
});

test("the overview and a comparison answer while a source operation holds the project's lock", async () => {
  await withRepository(async ({ project, commits }) => {
    const { runCommand } = localRunner();
    await runProjectSourceExclusive(project.projectRuntimeRoot, async () => {
      const overview = await repositoryBranchesOverview(project, {}, { runCommand, env: {} });
      assert.equal(overview.baseCommit, commits.mainLater);
      const compared = await repositoryBranchCompare(project, { branch: "feature/two" }, { runCommand, env: {} });
      assert.deepEqual(compared.commits.map(({ commit }) => commit), [commits.twoOnly]);
    });
  });
});

const user = { username: "alice", home: "/home/alice", uid: 1001, gid: 1001 };
const githubProject = { repositoryMode: "github", repository: { defaultBranch: "main", mode: "github" }, projectRuntimeRoot: "/test/project",
  githubRepository: { fullName: "example/project", cloneUrl: "https://github.com/example/project.git" } };

/**
 * GitHub as the Branches tab meets it, in memory: `main` and `feature-01`… each with its commit, author, date, subject
 * and how far it is ahead of and behind main. The GraphQL `refs` connection pages in name order (a cursor is the count
 * of names before it) and answers each ref's `compare(headRef)` as GitHub does, the ref as the comparison's base:
 * `aheadBy` the commits headRef has that the ref lacks. The REST compare answers `compare`, or GitHub's 404.
 * STAND-IN ONLY: the query is read for its fields, not parsed; compare answers only against main (null otherwise).
 */
function githubStandIn(count, compare = null) {
  const branches = ["main", ...Array.from({ length: count - 1 }, (_, index) => `feature-${String(index + 1).padStart(2, "0")}`)].sort()
    .map((name, index) => ({ name, oid: String(index + 1).padStart(40, "0"), committedDate: `2026-01-${String(index + 1).padStart(2, "0")}T12:00:00Z`,
      author: `Author ${index}`, subject: `Subject ${index}`, ahead: name === "main" ? 0 : index % 3, behind: name === "main" ? 0 : index }));
  const calls = [];
  function graphql({ query, variables }) {
    assert.equal(`${variables.owner}/${variables.name}`, "example/project");
    const full = /compare\(headRef:\$base\)/u.test(query);
    const matched = branches.filter(({ name }) => !variables.search || name.includes(variables.search));
    const from = variables.after ? Number(variables.after) : 0;
    const nodes = matched.slice(from, from + variables.take).map((branch) => {
      if (!full) return { name: branch.name };
      return { name: branch.name, target: { oid: branch.oid, committedDate: branch.committedDate, messageHeadline: branch.subject, author: { name: branch.author } },
        compare: variables.base === "main" ? { aheadBy: branch.behind, behindBy: branch.ahead } : null };
    });
    const end = from + nodes.length;
    const found = { refs: { totalCount: matched.length, pageInfo: { hasNextPage: end < matched.length, endCursor: nodes.length ? String(end) : null }, nodes } };
    if (full) {
      const base = branches.find(({ name }) => `refs/heads/${name}` === variables.baseRef);
      found.baseRef = base ? { target: { oid: base.oid } } : null;
    }
    return { data: { repository: found } };
  }
  async function runCommand(request) {
    const [, , , endpoint, , method] = request.args;
    calls.push(`${method} ${endpoint}`);
    if (method === "POST" && endpoint === "graphql") return { ok: true, stdout: JSON.stringify(graphql(JSON.parse(request.input))) };
    assert.equal(method, "GET");
    if (!compare || endpoint !== compare.endpoint) return { ok: false, stdout: JSON.stringify({ message: "Not Found", status: "404" }), stderr: "HTTP 404" };
    return { ok: true, stdout: JSON.stringify(compare.answer) };
  }
  return { branches, calls, options: { env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" }, runCommand } };
}

test("a GitHub overview reads each page in one request, the branch ahead by the commits only it has", async () => {
  const github = githubStandIn(30);
  const read = async (input) => {
    const before = github.calls.length;
    const answer = await repositoryBranchesOverview(githubProject, { ...input, vibe64User: user }, github.options);
    return { answer, requests: github.calls.length - before };
  };
  const rows = (names) => names.map((name) => {
    const branch = github.branches.find((each) => each.name === name);
    return { name, commit: branch.oid, committedAt: new Date(branch.committedDate).toISOString(), author: branch.author, subject: branch.subject,
      ahead: branch.ahead, behind: branch.behind };
  });
  const names = github.branches.map(({ name }) => name).filter((name) => name !== "main");

  const first = await read({});
  assert.deepEqual(first, { requests: 1, answer: { ok: true, base: "main", baseCommit: github.branches.find(({ name }) => name === "main").oid,
    branches: rows(names.slice(0, 20)), total: 29, offset: 0, nextOffset: 20 } });
  assert.ok(first.answer.branches.some(({ ahead, behind }) => ahead !== behind), "the stand-in tells ahead from behind");
  const second = await read({ offset: 20 });
  assert.deepEqual([second.answer.branches, second.answer.nextOffset, second.answer.total], [rows(names.slice(20, 29)), null, 29]);
  assert.equal(second.requests, 2, "the 20 branches before the page are skipped by name alone");
  const searched = await read({ search: "feature-1", limit: 5 });
  assert.deepEqual([searched.requests, searched.answer.branches, searched.answer.total, searched.answer.nextOffset],
    [1, rows(names.filter((name) => name.includes("feature-1")).slice(0, 5)), 10, 5]);
  await assert.rejects(read({ base: "gone" }), { code: "vibe64_repository_branch_missing" });
});

test("a GitHub comparison is one request: its commits newest first and at most 50, its files, and what GitHub left out", async () => {
  const commit = (index) => ({ sha: String(index).padStart(40, "a"),
    commit: { message: `Change ${index}\n\nBody ${index}`, author: { name: `Author ${index}` }, committer: { date: `2026-03-01T00:${String(index % 60).padStart(2, "0")}:00Z` } } });
  const small = { endpoint: "repos/example/project/compare/main...feature/one", answer: {
    total_commits: 2, merge_base_commit: { sha: "b".repeat(40) }, commits: [commit(1), commit(2)],
    files: [{ filename: "a.txt", status: "modified" }, { filename: "new.txt", status: "renamed", previous_filename: "old.txt" },
      { filename: "c.txt", status: "added" }, { filename: "d.txt", status: "removed" }] } };
  const github = githubStandIn(3, small);
  const compared = await repositoryBranchCompare(githubProject, { branch: "feature/one", vibe64User: user }, github.options);
  assert.deepEqual(github.calls, [`GET ${small.endpoint}`]);
  assert.deepEqual(compared, { ok: true, base: "main", branch: "feature/one", mergeBase: "b".repeat(40),
    commits: [2, 1].map((index) => ({ commit: commit(index).sha, shortCommit: commit(index).sha.slice(0, 7), subject: `Change ${index}`,
      author: `Author ${index}`, committedAt: `2026-03-01T00:0${index}:00.000Z` })),
    commitsTruncated: false,
    files: [{ path: "a.txt", status: "M" }, { path: "new.txt", status: "R", previousPath: "old.txt" }, { path: "c.txt", status: "A" }, { path: "d.txt", status: "D" }],
    filesTruncated: false });

  const large = { endpoint: "repos/example/project/compare/main...feature/big", answer: {
    total_commits: 400, merge_base_commit: { sha: "b".repeat(40) }, commits: Array.from({ length: 250 }, (_, index) => commit(index + 1)),
    files: Array.from({ length: 300 }, (_, index) => ({ filename: `file-${index}.txt`, status: "modified" })) } };
  const big = await repositoryBranchCompare(githubProject, { branch: "feature/big", vibe64User: user }, githubStandIn(3, large).options);
  assert.deepEqual(big.commits.map(({ subject }) => subject), Array.from({ length: 50 }, (_, index) => `Change ${250 - index}`));
  assert.deepEqual([big.commitsTruncated, big.files.length, big.filesTruncated], [true, 300, true]);

  await assert.rejects(repositoryBranchCompare(githubProject, { branch: "gone", vibe64User: user }, githubStandIn(3, small).options),
    { code: "vibe64_repository_branch_missing", status: 404 });
});
