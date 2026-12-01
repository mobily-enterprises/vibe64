import assert from "node:assert/strict";
import test from "node:test";
import { repositoryBranches } from "../../packages/vibe64-project/src/server/repositoryBranches.js";
import { createGithubBranchesStandIn } from "../fixtures/githubBranchesStandIn.js";

// The branch picker and Colleague's branch tool read what they show of a GitHub project's branches: a page of 10 in
// name order with the project branch, the 10 whose names match a search, or one branch by its name; a session made on
// a branch reads the branches it names. Each is one request of GitHub (the stand-in), at 5 branches and at 1,000,
// never every page of the repository's branch list.

const user = { username: "alice", home: "/home/alice", uid: 1001, gid: 1001 };
const project = { repositoryMode: "github", repository: { defaultBranch: "main", mode: "github" }, projectRuntimeRoot: "/test/project",
  githubRepository: { fullName: "example/project", cloneUrl: "https://github.com/example/project.git" } };

/** A repository of `count` branches: `main` and `feature-0001`…, the project branch after the first 10 by name past 10. */
const branchNames = (count) => ["main", ...Array.from({ length: count - 1 }, (_, index) => `feature-${String(index + 1).padStart(4, "0")}`)];

/** What each read and session choice asks of GitHub at a repository of `count` branches, and what it answers. */
async function readsAt(count) {
  const github = createGithubBranchesStandIn(branchNames(count));
  const options = { env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" }, runCommand: github.runCommand, runExclusive: async (_root, operation) => operation() };
  const asks = {
    picker: { limit: 10 },
    search: { search: "0004", limit: 10 },
    exact: { name: "main" },
    third: { offset: 20, limit: 10 },
    newBranch: { selection: { name: "feature-new", fromBranch: "main", expectedCommit: github.commit("main") } },
    existing: { selection: { name: "main", expectedCommit: github.commit("main") } }
  };
  const requests = {};
  const answers = {};
  for (const [read, input] of Object.entries(asks)) {
    const before = github.calls().length;
    answers[read] = await repositoryBranches(project, { ...input, vibe64User: user }, options);
    requests[read] = github.calls().length - before;
  }
  return { github, requests, answers };
}

test("each branch read is one request of GitHub at 5 branches and at 1,000, where each read listed every branch 100 a request (1 and 11)", async () => {
  const few = await readsAt(5);
  const many = await readsAt(1000);
  const each = { picker: 1, search: 1, exact: 1, third: 1, newBranch: 2, existing: 1 };
  assert.deepEqual({ few: few.requests, many: many.requests }, { few: each, many: each });

  for (const { github, answers } of [few, many]) {
    const names = github.names().filter((name) => name !== "feature-new");
    const rows = (list) => list.map((name) => ({ name, commit: github.commit(name) }));
    assert.deepEqual(answers.picker.branches, rows(names.slice(0, 10)), "the first 10 in name order");
    assert.deepEqual([answers.picker.total, answers.picker.defaultBranch, answers.picker.defaultCommit], [names.length, "main", github.commit("main")]);
    assert.equal(answers.picker.nextOffset, names.length > 10 ? 10 : null);
    assert.deepEqual(answers.search.branches, rows(names.filter((name) => name.includes("0004")).slice(0, 10)), "only the names matching");
    assert.deepEqual(answers.exact.branches, rows(["main"]));
    assert.deepEqual(answers.third.branches, rows(names.slice(20, 30)));
    assert.deepEqual(answers.newBranch, { name: "feature-new", commit: github.commit("main") });
    assert.equal(github.commit("feature-new"), github.commit("main"), "the new branch starts at its source's commit");
    assert.deepEqual(answers.existing, { name: "main", commit: github.commit("main") });
  }
  assert.ok(!many.answers.picker.branches.some((branch) => branch.name === "main"), "at 1,000 the project branch is past the first page, its commit beside it");
});

test("a session's branch choice is refused from the branches it names: a changed source, an existing new name, a source GitHub hasn't", async () => {
  const github = createGithubBranchesStandIn(branchNames(1000));
  const options = { env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" }, runCommand: github.runCommand, runExclusive: async (_root, operation) => operation() };
  const choose = (selection) => repositoryBranches(project, { selection, vibe64User: user }, options);
  for (const [selection, code] of [
    [{ name: "main", expectedCommit: "b".repeat(40) }, "vibe64_repository_branch_source_changed"],
    [{ name: "feature-0500", fromBranch: "main", expectedCommit: github.commit("main") }, "vibe64_repository_branch_exists"],
    [{ name: "feature-new", fromBranch: "gone", expectedCommit: github.commit("main") }, "vibe64_repository_branch_source_changed"]
  ]) {
    const before = github.calls().length;
    await assert.rejects(choose(selection), { code });
    assert.deepEqual(github.calls().slice(before), ["POST graphql"], JSON.stringify(selection));
  }
  assert.equal(github.commit("feature-new"), undefined, "nothing was made");
});
