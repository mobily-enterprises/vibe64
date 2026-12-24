import path from "node:path";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { commandFailureMessage } from "@local/vibe64-core/server/commandFailureDetail";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { validRepositoryBranch } from "@local/vibe64-core/server/projectRepository";
import { githubApi, requireGithubRepository } from "./githubApi.js";
import { runProjectSourceExclusive } from "./projectSourceMutationLock.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

// The branches a read answers at most, and by default: the picker and Colleague's tool show 10 at a time.
const BRANCH_PAGE = 10;
// The most of a GitHub GraphQL connection one request answers.
const GITHUB_PAGE_MAX = 100;
const ROW_FIELDS = "name target { oid }";
const unreadable = () => new Error("GitHub returned an unreadable branch list.");

/** A ref as a branch row, or null for none. */
function rowOf(ref) {
  return typeof ref?.name === "string" && typeof ref.target?.oid === "string" ? { name: ref.name, commit: ref.target.oid } : null;
}

/**
 * One GraphQL request of the repository at a time: its fields, with the variables they declare.
 * @param {(endpoint: string, payload?: unknown, method?: string) => Promise<any>} api
 * @param {string} repository owner/name
 * @returns {(declared: string, fields: string, variables: object) => Promise<any>}
 */
function githubRepositoryRead(api, repository) {
  const [owner, name] = repository.split("/");
  return async function read(declared, fields, variables) {
    const result = await api("graphql", {
      query: `query($owner:String!, $name:String!${declared}) { repository(owner:$owner, name:$name) { ${fields} } }`,
      variables: { owner, name, ...variables }
    });
    const found = result?.data?.repository;
    if (!found || typeof found !== "object") throw unreadable();
    return found;
  };
}

/**
 * GitHub's branches as a read shows them, each read one GraphQL request of the repository, never every page of its
 * branch list: a page in name order after `offset`, those whose names match `search` when given (GitHub's own order,
 * match and count), with the project branch's row; or the rows of names asked for exactly.
 * @param {(endpoint: string, payload?: unknown, method?: string) => Promise<any>} api
 * @param {string} repository owner/name
 */
function githubBranches(api, repository) {
  const read = githubRepositoryRead(api, repository);

  return Object.freeze({
    /** Each name's row, or null where GitHub has no such branch: one request. @param {string[]} names */
    async named(names) {
      const declared = names.map((_, index) => `, $b${index}:String!`).join("");
      const fields = names.map((_, index) => `b${index}: ref(qualifiedName:$b${index}) { ${ROW_FIELDS} }`).join(" ");
      const found = await read(declared, fields, Object.fromEntries(names.map((branch, index) => [`b${index}`, `refs/heads/${branch}`])));
      return names.map((_, index) => rowOf(found[`b${index}`]));
    },
    /**
     * The rows from `offset`, `limit` of them, in name order, of the branches matching `search` (all without one), their
     * count and the project branch's row: one request while `offset + limit` is 100 or less, one each 100 past it.
     * @param {{ search?: string, offset: number, limit: number, projectBranch?: string }} asked
     */
    async page({ search, offset, limit, projectBranch }) {
      const rows = [];
      let after = null;
      let total = 0;
      let projectRow = null;
      for (let first = true; ; first = false) {
        const take = Math.min(GITHUB_PAGE_MAX, offset + limit - rows.length);
        const own = first && projectBranch;
        const found = await read(
          `, $take:Int!, $after:String, $search:String${own ? ", $projectBranch:String!" : ""}`,
          `refs(refPrefix:"refs/heads/", first:$take, after:$after, query:$search, orderBy:{ field:ALPHABETICAL, direction:ASC }) {
            totalCount pageInfo { hasNextPage endCursor } nodes { ${ROW_FIELDS} }
          }${own ? ` projectBranch: ref(qualifiedName:$projectBranch) { ${ROW_FIELDS} }` : ""}`,
          { take, after, search: search || null, ...(own ? { projectBranch: `refs/heads/${projectBranch}` } : {}) }
        );
        const refs = found.refs;
        if (!Array.isArray(refs?.nodes) || !Number.isSafeInteger(refs.totalCount)) throw unreadable();
        if (own) projectRow = rowOf(found.projectBranch);
        total = refs.totalCount;
        rows.push(...refs.nodes.map(rowOf).filter(Boolean));
        if (rows.length >= offset + limit || !refs.pageInfo?.hasNextPage || !refs.pageInfo.endCursor) break;
        after = refs.pageInfo.endCursor;
      }
      return { rows: rows.slice(offset, offset + limit), total, projectRow };
    }
  });
}

/**
 * The Vibe64 Git repository's branches, read from its refs at once (no outside request), as GitHub's reads answer them.
 * @param {() => Promise<Array<{ name: string, commit: string }>>} listed every branch, in name order
 */
function localBranches(listed) {
  return Object.freeze({
    /** @param {string[]} names */
    async named(names) {
      const all = await listed();
      return names.map((name) => all.find((branch) => branch.name === name) ?? null);
    },
    /** @param {{ search?: string, offset: number, limit: number, projectBranch?: string }} asked */
    async page({ search, offset, limit, projectBranch }) {
      const all = await listed();
      const words = String(search || "").toLowerCase();
      const matched = words ? all.filter((branch) => branch.name.toLowerCase().includes(words)) : all;
      const projectRow = all.find((branch) => branch.name === projectBranch) ?? null;
      return { rows: matched.slice(offset, offset + limit), total: matched.length, projectRow };
    }
  });
}

/**
 * Where a project's branches are read: GitHub through `api` as the request's person (`repository` its owner/name), or
 * the Vibe64 Git repository through `git`, its arguments run against the project's canonical repository. A local
 * folder has neither, and is refused.
 * @param {object} project
 * @param {{ vibe64User?: object }} input
 * @param {{ runCommand: Function, env: RuntimeEnv }} options
 */
function branchRepository(project, input, { runCommand, env }) {
  const mode = project.repositoryMode || project.repository?.mode;
  if (!["github", "managed_git"].includes(mode)) {
    throw vibe64Error(
      "Use the local Git controls to switch the opened folder before creating a session.",
      "vibe64_repository_branches_local_folder"
    );
  }
  const api = mode === "github" ? githubApi(input, { env, runCommand, feature: "Branches", failureCode: "vibe64_github_branches_failed" }) : null;
  const repository = api ? requireGithubRepository(project, "Branches") : "";
  const root = project.canonicalRepositoryPath;
  /** @param {string[]} args */
  async function git(args) {
    if (!path.isAbsolute(root || "")) throw new Error("The Vibe64 repository is unavailable.");
    const result = await runCommand({
      actor: "daemon",
      allowedRoots: [root],
      command: "git",
      args: ["--git-dir", root, ...args],
      cwd: root,
      envPolicy: "project",
      mode: "capture",
      purpose: "source",
      runtimes: ["git"],
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024
    });
    if (!result.ok) throw new Error(commandFailureMessage("The repository branch operation failed.", result));
    return String(result.stdout || "").trim();
  }
  return { api, repository, git };
}

/**
 * Reads the project's branches, or creates one from a checked commit. A read answers what it shows: a page of at most
 * 10 branches in name order (`offset`, `limit`), those whose names match `search` when given, with their count and
 * the project branch's commit (`defaultCommit`), or one branch by its exact `name`; a GitHub project's read is one
 * request of GitHub (a page past the first 100 one more each 100), never every page of its branch list. Only creating a
 * branch holds the project's source lock: a read changes nothing, and Git reads refs whole beside a writer, so the
 * picker never waits behind a source operation (nor one behind it).
 * @param {object} project
 * @param {object} input
 * @param {object} options
 * @param {RuntimeEnv} options.env the server's environment, which names the GitHub account mode
 */
async function repositoryBranches(project, input = {}, {
  runCommand = runVibe64Command,
  env,
  runExclusive = runProjectSourceExclusive
}) {
  const { api, repository, git } = branchRepository(project, input, { runCommand, env });
  const root = project.canonicalRepositoryPath;
  async function refsListed() {
    const refs = await git(["for-each-ref", "--sort=refname", "--format=%(refname:lstrip=2)%09%(objectname)", "refs/heads"]);
    return refs.split("\n").filter(Boolean).map((line) => {
      const [name, commit] = line.split("\t");
      return { name, commit };
    });
  }
  const branches = api ? githubBranches(api, repository) : localBranches(refsListed);
  const defaultBranch = project.repository?.defaultBranch;
  if (!input.selection) {
    if (input.name !== undefined) {
      const [found] = await branches.named([input.name]);
      return { ok: true, branches: found ? [found] : [], defaultBranch, total: found ? 1 : 0, offset: 0, nextOffset: null };
    }
    const offset = input.offset || 0;
    const limit = Math.min(input.limit || BRANCH_PAGE, BRANCH_PAGE);
    const { rows, total, projectRow } = await branches.page({ search: input.search, offset, limit, projectBranch: defaultBranch });
    return {
      ok: true,
      branches: rows,
      defaultBranch,
      defaultCommit: projectRow?.commit ?? null,
      total,
      offset,
      nextOffset: offset + rows.length < total ? offset + rows.length : null
    };
  }
  const { name, fromBranch, expectedCommit } = input.selection;
  if (!validRepositoryBranch(name) || (fromBranch && !validRepositoryBranch(fromBranch))) {
    throw vibe64Error("Choose a valid repository branch.", "vibe64_repository_branch_name_invalid");
  }
  /** The branch the selection names, its source checked against the commit the person reviewed. */
  async function checkedSource() {
    const [source, existing] = await branches.named(fromBranch ? [fromBranch, name] : [name]);
    if (!source || !/^[a-f0-9]{40,64}$/u.test(expectedCommit || "") || source.commit !== expectedCommit) {
      throw vibe64Error(
        "The source branch changed. Refresh the branch list and review it again.",
        "vibe64_repository_branch_source_changed"
      );
    }
    return { source, existing };
  }
  if (!fromBranch) {
    const { source } = await checkedSource();
    return { name, commit: source.commit };
  }
  return runExclusive(project.projectRuntimeRoot, async () => {
    const { source, existing } = await checkedSource();
    if (existing) {
      throw vibe64Error("That branch already exists. Open it as a session instead.", "vibe64_repository_branch_exists");
    }
    if (api) {
      await api(`repos/${repository}/git/refs`, { ref: `refs/heads/${name}`, sha: source.commit });
    } else {
      await git(["push", "--push-option=vibe64-atomic", `--force-with-lease=refs/heads/${name}:`,
        root, `${source.commit}:refs/heads/${name}`]);
    }
    return { name, commit: source.commit };
  }, { operation: "create-session-branch" });
}

export { branchRepository, githubRepositoryRead, repositoryBranches };
