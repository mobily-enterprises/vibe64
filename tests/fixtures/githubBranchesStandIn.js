import assert from "node:assert/strict";

// GitHub as the branch reads meet it, in memory and never over a network: a repository's branches, and each `gh api`
// call the project's GitHub client makes (`gh api --hostname github.com <endpoint> --method <method> [--input -]`)
// answered as GitHub answers it: the REST list of branches a page at a time (`repos/{r}/branches?per_page&page`), a
// branch made (`POST repos/{r}/git/refs`), and the GraphQL repository's `refs` (by `refPrefix`, `first`, `after`,
// `query` and name order, with `totalCount` and `pageInfo`) and `ref(qualifiedName)` reads under their aliases.
// STAND-IN ONLY: `query` matches a name containing it; a cursor is the count of names before it; the GraphQL query is
// read for its fields' aliases, not parsed.

/** A branch's commit, made from its place in the list. @param {number} index */
const commitOf = (index) => (index + 1).toString(16).padStart(40, "0");

/**
 * @param {string[]} names the repository's branches
 * @param {{ repository?: string }} [options] its owner/name
 */
function createGithubBranchesStandIn(names, { repository = "example/project" } = {}) {
  const branches = new Map(names.map((name, index) => [name, commitOf(index)]));
  const calls = [];
  const sorted = () => [...branches.keys()].sort((one, other) => (one < other ? -1 : one > other ? 1 : 0));
  const refNode = (name) => (branches.has(name) ? { name, target: { oid: branches.get(name) } } : null);

  /** GitHub's GraphQL answer for the repository's fields the query asks. */
  function graphql({ query, variables }) {
    assert.equal(`${variables.owner}/${variables.name}`, repository);
    const found = {};
    if (/\brefs\(/u.test(query)) {
      assert.match(query, /refPrefix:"refs\/heads\/"/u);
      assert.match(query, /orderBy:\{ field:ALPHABETICAL, direction:ASC \}/u);
      const matched = sorted().filter((name) => !variables.search || name.includes(variables.search));
      const from = variables.after ? Number(variables.after) : 0;
      const nodes = matched.slice(from, from + variables.take).map(refNode);
      const end = from + nodes.length;
      found.refs = { totalCount: matched.length, pageInfo: { hasNextPage: end < matched.length, endCursor: nodes.length ? String(end) : null }, nodes };
    }
    for (const [, alias, variable] of query.matchAll(/(\w+): ref\(qualifiedName:\$(\w+)\)/gu)) {
      found[alias] = refNode(String(variables[variable]).replace(/^refs\/heads\//u, ""));
    }
    return { data: { repository: found } };
  }

  /** The project's command runner, answering `gh api` as GitHub would. @param {any} request */
  async function runCommand(request) {
    assert.equal(request.command, "gh");
    const [api, hostFlag, host, endpoint, methodFlag, method] = request.args;
    assert.deepEqual([api, hostFlag, host, methodFlag], ["api", "--hostname", "github.com", "--method"]);
    calls.push(`${method} ${endpoint.replace(/\?.*$/u, "")}`);
    const body = request.input === undefined ? undefined : JSON.parse(request.input);
    let answer;
    if (method === "POST" && endpoint === "graphql") {
      answer = graphql(body);
    } else if (method === "GET" && endpoint.startsWith(`repos/${repository}/branches?`)) {
      const query = new URLSearchParams(endpoint.split("?")[1]);
      const perPage = Number(query.get("per_page") || 30);
      const page = Number(query.get("page") || 1);
      answer = sorted().slice((page - 1) * perPage, page * perPage).map((name) => ({ name, commit: { sha: branches.get(name) } }));
    } else if (method === "POST" && endpoint === `repos/${repository}/git/refs`) {
      const name = String(body.ref).replace(/^refs\/heads\//u, "");
      if (branches.has(name)) return { ok: false, stdout: JSON.stringify({ message: "Reference already exists", status: "422" }), stderr: "HTTP 422" };
      branches.set(name, body.sha);
      answer = { ref: body.ref, object: { sha: body.sha, type: "commit" } };
    } else {
      assert.fail(`The GitHub stand-in has no ${method} ${endpoint}`);
    }
    return { ok: true, stdout: JSON.stringify(answer) };
  }

  return Object.freeze({
    runCommand,
    /** Every call made, `METHOD endpoint` without its query. */
    calls: () => [...calls],
    /** A branch's commit, or undefined. @param {string} name */
    commit: (name) => branches.get(name),
    /** The branches in name order. */
    names: sorted
  });
}

export { commitOf, createGithubBranchesStandIn };
