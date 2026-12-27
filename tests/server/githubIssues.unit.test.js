import assert from "node:assert/strict";
import test from "node:test";
import { githubIssues } from "../../packages/vibe64-project/src/server/githubIssues.js";
import getPlacements from "../../src/placement.js";

const project = { repositoryMode: "github", githubRepository: { fullName: "example/project" } };
const user = { username: "alice", home: "/home/alice", uid: 1001, gid: 1001 };
const issue = { id: "I_seven", number: 7, state: "OPEN", viewerCanClose: true, viewerCanReopen: true,
  comments: { nodes: [], totalCount: 0, pageInfo: { hasPreviousPage: false } } };
const success = (body) => ({ ok: true, stdout: JSON.stringify(body) });

test("Issues is project-wide and both navigation surfaces hide it without GitHub", () => {
  const placement = getPlacements().find((entry) => entry.id === "vibe64.issues.link");
  assert.equal(placement.owner, "app-dashboard");
  assert.equal(placement.target, "page.section-nav");
  for (const visible of [placement.when, placement.props.visibleWhen]) {
    assert.equal(visible({}), false);
    assert.equal(visible({ projectContext: { repositoryMode: "managed_git" } }), false);
    assert.equal(visible({ projectContext: project }), true);
    assert.equal(visible({ projectContext: { repositoryMode: "local_source", githubRepository: project.githubRepository } }), true);
  }
});

function fixture(replies) {
  const calls = [];
  return { calls, options: { env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" },
    async runCommand(request) {
      calls.push(request);
      assert.ok(replies.length, "Unexpected GitHub request");
      return replies.shift();
    }
  } };
}

test("mention suggestions paginate participants and collaborators using the acting account and deduplicate logins", async () => {
  const page = (nodes, cursor = null) => ({ nodes, pageInfo: { hasNextPage: Boolean(cursor), endCursor: cursor } });
  const f = fixture([
    success({ data: { repository: { issue: { participants: page([{ login: "alice" }, null], "older-people") } } } }),
    success({ data: { repository: { issue: { participants: page([{ login: "early-commenter", name: "Early commenter" }]) } } } }),
    success({ data: { repository: { collaborators: page([{ login: "Alice" }], "more-collaborators") } } }),
    success({ data: { repository: { collaborators: page([{ login: "tamtest-octocat", name: "Tam Test" }]) } } })
  ]);
  const result = await githubIssues(project, { operation: "mentions", number: 7, vibe64User: user }, f.options);
  assert.deepEqual(result.users, [
    { login: "Alice", name: "" }, { login: "early-commenter", name: "Early commenter" }, { login: "tamtest-octocat", name: "Tam Test" }
  ]);
  assert.equal(result.warning, "");
  const queries = f.calls.map((call) => JSON.parse(call.input));
  assert.deepEqual(queries.map(({ variables }) => variables.cursor), [null, "older-people", null, "more-collaborators"]);
  assert.equal(queries[0].variables.number, 7);
  assert.match(queries[0].query, /participants\(first:100/u);
  assert.match(queries[2].query, /collaborators\(first:100, after:\$cursor, affiliation:ALL\)/u);
  for (const [index, call] of f.calls.entries()) {
    assert.equal(call.actor, "named-user");
    assert.equal(call.userKey, "alice");
    assert.equal(queries[index].variables.owner, "example");
    assert.equal(queries[index].variables.name, "project");
  }
});

test("new issue mentions load collaborators without an issue, and validate supplied issue numbers", async () => {
  const f = fixture([success({ data: { repository: { collaborators: {
    nodes: [{ login: "tamtest-octocat" }], pageInfo: { hasNextPage: false }
  } } } })]);
  const result = await githubIssues(project, { operation: "mentions", vibe64User: user }, f.options);
  assert.equal(result.users[0].login, "tamtest-octocat");
  assert.doesNotMatch(JSON.parse(f.calls[0].input).query, /participants|\$number/u);
  const invalid = fixture([]);
  for (const number of [0, -1, "", "../../7", 1.5]) {
    await assert.rejects(githubIssues(project, { operation: "mentions", number, vibe64User: user }, invalid.options),
      { code: "vibe64_issue_number_invalid" });
  }
  assert.equal(invalid.calls.length, 0);
});

test("restricted collaborator lists retain issue participants with a warning; total failure remains retryable", async () => {
  const denied = { ok: false, stderr: "403 Resource not accessible" };
  const f = fixture([
    success({ data: { repository: { issue: { participants: { nodes: [{ login: "early-commenter" }], pageInfo: { hasNextPage: false } } } } } }),
    denied
  ]);
  const result = await githubIssues(project, { operation: "mentions", number: 7, vibe64User: user }, f.options);
  assert.deepEqual(result.users, [{ login: "early-commenter", name: "" }]);
  assert.match(result.warning, /collaborators could not load/u);
  const failed = fixture([denied, denied]);
  await assert.rejects(githubIssues(project, { operation: "mentions", number: 7, vibe64User: user }, failed.options),
    { code: "vibe64_github_action_refused" });
  assert.equal(failed.calls.length, 2);
});

test("mention pagination stops on an invalid cursor and preserves already loaded people with a warning", async () => {
  const f = fixture([
    success({ data: { repository: { collaborators: { nodes: [{ login: "alice" }], pageInfo: { hasNextPage: true, endCursor: "same" } } } } }),
    success({ data: { repository: { collaborators: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "same" } } } } })
  ]);
  const result = await githubIssues(project, { operation: "mentions", vibe64User: user }, f.options);
  assert.deepEqual(result.users, [{ login: "alice", name: "" }]);
  assert.match(result.warning, /collaborators could not load/u);
  assert.equal(f.calls.length, 2);
});

test("lists only the selected repository's issues with bounded pagination and actor credentials", async () => {
  const f = fixture([success({ data: { search: { nodes: [{ number: 7 }, {}], issueCount: 26,
    pageInfo: { hasNextPage: true, endCursor: "next" } } } })]);
  const result = await githubIssues(project, { vibe64User: user, search: 'broken " repo:other/private', cursor: "page-two" }, f.options);
  assert.deepEqual(result.issues, [{ number: 7 }]);
  assert.equal(result.pageInfo.endCursor, "next");
  const request = f.calls[0];
  assert.equal(request.actor, "named-user");
  assert.equal(request.userKey, "alice");
  assert.equal(request.credentialHome.home, "/home/alice");
  assert.equal(request.cwd, "/home/alice");
  assert.equal(request.purpose, "github-api");
  assert.deepEqual(request.args, ["api", "--hostname", "github.com", "graphql", "--method", "POST", "--input", "-"]);
  const payload = JSON.parse(request.input);
  assert.equal(payload.variables.cursor, "page-two");
  assert.equal(payload.variables.search, 'repo:example/project is:issue is:open "broken   repo:other/private" in:title,body sort:updated-desc');
  assert.match(payload.query, /first:25/u);
  assert.equal(result.searchLimit, 1000);
});

test("browses repository issues beyond 1,000 without using capped search", async () => {
  const f = fixture([success({ data: { repository: { issues: {
    nodes: [{ number: 1001 }], totalCount: 1250,
    pageInfo: { hasNextPage: true, endCursor: "after-1025" }
  } } } })]);
  const result = await githubIssues(project, {
    vibe64User: user, cursor: "after-1000", state: "closed", labels: "help wanted"
  }, f.options);
  const payload = JSON.parse(f.calls[0].input);
  assert.match(payload.query, /issues\(first:25/u);
  assert.doesNotMatch(payload.query, /search\(/u);
  assert.deepEqual(payload.variables, {
    owner: "example", name: "project", cursor: "after-1000", states: ["CLOSED"], labels: ["help wanted"]
  });
  assert.equal(result.total, 1250);
  assert.equal(result.searchLimit, null);
  assert.deepEqual(result.issues, [{ number: 1001 }]);
  assert.deepEqual(result.pageInfo, { hasNextPage: true, endCursor: "after-1025" });
});

// A search that is only a number names an issue and is also ordinary text (a year, an error code).
const textPage = (nodes, issueCount = nodes.length, pageInfo = { hasNextPage: false, endCursor: null }) =>
  success({ data: { search: { nodes, issueCount, pageInfo } } });
const issue43 = { number: 43, title: "Daily Overview", body: "Shown each morning.", state: "open",
  html_url: "https://github.com/example/project/issues/43", user: { login: "alice" },
  comments: 2, labels: [{ name: "bug", color: "d73a4a" }] };

test("bare and hash-prefixed issue numbers show that issue first, then the issues whose title or body mention them", async () => {
  for (const search of ["43", "#43", " #43 "]) {
    const f = fixture([success(issue43), textPage([{ number: 50 }, { number: 43 }], 2, { hasNextPage: true, endCursor: "next" })]);
    const result = await githubIssues(project, { vibe64User: user, search }, f.options);
    assert.deepEqual(result.issues.map((entry) => entry.number), [43, 50], "the numbered issue first, listed once");
    assert.equal(result.total, 2, "GitHub's count already holds the numbered issue it found in the text");
    assert.equal(result.issues[0].state, "OPEN");
    assert.equal(result.issues[0].comments.totalCount, 2);
    assert.equal(result.issues[0].labels.totalCount, 1);
    assert.equal(result.searchLimit, 1000);
    assert.deepEqual(result.pageInfo, { hasNextPage: true, endCursor: "next" });
    assert.equal(f.calls[0].args[3], "repos/example/project/issues/43");
    assert.equal(f.calls[0].args[5], "GET");
    assert.equal(f.calls[0].userKey, "alice");
    assert.equal(JSON.parse(f.calls[1].input).variables.search,
      `repo:example/project is:issue is:open "${search.trim()}" in:title,body sort:updated-desc`);
  }
  // A year or an error code with no issue of that number still finds the issues that mention it.
  const f = fixture([{ ok: false, stdout: JSON.stringify({ message: "Not Found", status: "404" }) }, textPage([{ number: 7 }, { number: 9 }])]);
  const result = await githubIssues(project, { vibe64User: user, search: "2024" }, f.options);
  assert.deepEqual(result.issues, [{ number: 7 }, { number: 9 }]);
  assert.equal(result.total, 2);
});

test("a number-only search counts the numbered issue once on every page and shows it only on the first", async () => {
  for (const [body, total] of [["Shown each morning.", 31], ["Broken since build 43, see the log.", 30]]) {
    for (const cursor of [null, "page-two"]) {
      const f = fixture([success({ ...issue43, body }), textPage([{ number: 60 }], 30, { hasNextPage: true, endCursor: "after" })]);
      const result = await githubIssues(project, { vibe64User: user, search: "43", cursor }, f.options);
      assert.deepEqual(result.issues.map((entry) => entry.number), cursor ? [60] : [43, 60]);
      assert.equal(result.total, total, "the numbered issue adds one only when its own text does not mention the number");
      assert.equal(JSON.parse(f.calls[1].input).variables.cursor, cursor);
    }
  }
  // A later page that holds the numbered issue among the text matches does not list it again.
  const later = fixture([success({ ...issue43, title: "Fix 43" }), textPage([{ number: 43 }, { number: 61 }], 30)]);
  const result = await githubIssues(project, { vibe64User: user, search: "#43", cursor: "page-two" }, later.options);
  assert.deepEqual(result.issues.map((entry) => entry.number), [61]);
  assert.equal(result.total, 30);
});

test("label qualifiers reuse uncapped repository filtering for simple and quoted names", async () => {
  for (const [search, label] of [
    ["label:new", "new"], ['label:"help wanted"', "help wanted"],
    ['label:"needs \\"review\\""', 'needs "review"'], ['label:"path\\\\name"', "path\\name"],
    ['label:bug LABEL:"BUG"', "bug"]
  ]) {
    const f = fixture([success({ data: { repository: { issues: {
      nodes: [{ number: 1001 }], totalCount: 1250, pageInfo: { hasNextPage: true, endCursor: "next" }
    } } } })]);
    const result = await githubIssues(project, { vibe64User: user, search, state: "all", cursor: "after-1000" }, f.options);
    assert.deepEqual(JSON.parse(f.calls[0].input).variables, {
      owner: "example", name: "project", cursor: "after-1000", states: null, labels: [label]
    });
    assert.equal(result.searchLimit, null);
    assert.equal(result.total, 1250);
  }
});

test("typed labels combine with selected labels and leave other search qualifiers literal", async () => {
  const f = fixture([success({ data: { search: { nodes: [], issueCount: 0, pageInfo: { hasNextPage: false } } } })]);
  await githubIssues(project, {
    vibe64User: user, search: 'broken label:bug layout label:"help wanted" repo:other/private', labels: ["BUG"]
  }, f.options);
  assert.equal(JSON.parse(f.calls[0].input).variables.search,
    'repo:example/project is:issue is:open "broken layout repo:other/private" in:title,body label:"BUG" label:"help wanted" sort:updated-desc');
});

test("issue numbers retain exact lookup when combined with typed labels, and search the text with those labels", async () => {
  for (const [search, count] of [["#43 label:bug", 1], ['label:"missing label" 43', 0]]) {
    const f = fixture([success({ number: 43, title: "Daily Overview", state: "open", comments: 0, labels: [{ name: "bug" }] }), textPage([])]);
    const result = await githubIssues(project, { vibe64User: user, search }, f.options);
    assert.equal(f.calls[0].args[3], "repos/example/project/issues/43");
    assert.match(JSON.parse(f.calls[1].input).variables.search, /"#?43" in:title,body label:"(bug|missing label)"/u);
    assert.equal(result.total, count);
  }
});

test("empty typed labels are rejected and incomplete qualifiers remain ordinary text", async () => {
  const invalid = fixture([]);
  await assert.rejects(githubIssues(project, { vibe64User: user, search: 'label:""' }, invalid.options),
    { code: "vibe64_issue_labels_invalid" });
  assert.equal(invalid.calls.length, 0);
  for (const search of ['label:"unfinished', "label:"]) {
    const f = fixture([success({ data: { search: { nodes: [], issueCount: 0, pageInfo: { hasNextPage: false } } } })]);
    await githubIssues(project, { vibe64User: user, search }, f.options);
    assert.ok(JSON.parse(f.calls[0].input).variables.search.includes('"' + search.replaceAll('"', " ") + '" in:title,body'));
  }
});

test("number lookup respects state and every label, excludes pull requests and returns an empty missing result", async () => {
  const found = { number: 43, title: "Daily Overview", state: "closed", labels: [{ name: "bug" }, { name: "important" }] };
  for (const [response, filters, count] of [
    [success(found), {}, 0],
    [success(found), { state: "all" }, 1],
    [success(found), { state: "closed", labels: ["BUG", "important"] }, 1],
    [success(found), { state: "closed", labels: ["bug", "missing"] }, 0],
    [success({ ...found, pull_request: {} }), { state: "all" }, 0],
    [{ ok: false, stdout: JSON.stringify({ message: "Not Found", status: "404" }) }, {}, 0]
  ]) {
    const f = fixture([response, textPage([])]);
    const result = await githubIssues(project, { vibe64User: user, search: "#43", ...filters }, f.options);
    assert.equal(result.issues.length, count);
    assert.equal(result.total, count);
  }
  // A number that cannot be an issue number (0, or above 2^53) is ordinary text: searched, never looked up or refused.
  for (const search of ["0", "#0", "9007199254740992"]) {
    const f = fixture([textPage([{ number: 5 }], 1)]);
    const result = await githubIssues(project, { vibe64User: user, search }, f.options);
    assert.deepEqual(result.issues, [{ number: 5 }]);
    assert.equal(result.total, 1);
    assert.equal(result.searchLimit, 1000);
    assert.equal(f.calls.length, 1, "no issue lookup for a number that names no issue");
    assert.equal(JSON.parse(f.calls[0].input).variables.search,
      `repo:example/project is:issue is:open "${search}" in:title,body sort:updated-desc`);
  }
  const denied = fixture([{ ok: false, stderr: "HTTP 403" }]);
  await assert.rejects(githubIssues(project, { vibe64User: user, search: "43" }, denied.options), /permissions/u);
});

test("unfiltered browsing leaves the GitHub label filter unset in every state", async () => {
  for (const state of ["open", "closed", "all"]) {
    for (const labels of [undefined, []]) {
      const f = fixture([success({ data: { repository: { issues: {
        nodes: [{ number: 7 }], totalCount: 1, pageInfo: { hasNextPage: false }
      } } } })]);
      const result = await githubIssues(project, { vibe64User: user, state, labels }, f.options);
      const payload = JSON.parse(f.calls[0].input);
      assert.deepEqual(payload.variables.states, state === "all" ? null : [state.toUpperCase()]);
      assert.equal(payload.variables.labels, null);
      assert.doesNotMatch(payload.query, /search\(/u);
      assert.deepEqual(result.issues, [{ number: 7 }]);
      assert.equal(result.total, 1);
    }
  }
});

test("multiple labels require every label and disclose the search limit with or without text", async () => {
  for (const search of ["", "broken layout"]) {
    const f = fixture([success({ data: { search: {
      nodes: [{ number: 7 }], issueCount: 1234, pageInfo: { hasNextPage: true, endCursor: "next" }
    } } })]);
    const result = await githubIssues(project, {
      vibe64User: user, state: "all", labels: ["bug", "help wanted"], search, cursor: "next-25"
    }, f.options);
    const payload = JSON.parse(f.calls[0].input);
    assert.match(payload.query, /search\(/u);
    assert.match(payload.variables.search, /label:"bug" label:"help wanted"/u);
    assert.doesNotMatch(payload.variables.search, /is:open|is:closed/u);
    assert.equal(payload.variables.cursor, "next-25");
    assert.equal(result.total, 1234);
    assert.equal(result.searchLimit, 1000);
    if (search) assert.match(payload.variables.search, /"broken layout" in:title,body/u);
  }
});

test("label search values cannot introduce repository or state qualifiers", async () => {
  const labels = ['needs "review"', 'path\\name repo:other/private'];
  const f = fixture([success({ data: { search: {
    nodes: [], issueCount: 0, pageInfo: { hasNextPage: false }
  } } })]);
  await githubIssues(project, { vibe64User: user, labels }, f.options);
  const search = JSON.parse(f.calls[0].input).variables.search;
  assert.ok(search.startsWith("repo:example/project is:issue is:open "));
  assert.ok(search.includes('label:"needs \\"review\\""'));
  assert.ok(search.includes('label:"path\\\\name repo:other/private"'));
});

test("invalid label filters fail before contacting GitHub", async () => {
  const f = fixture([]);
  for (const labels of [{ name: "bug" }, [null], [""], ["   "], ["bug\nrepo:other/private"], Array(101).fill("bug")]) {
    await assert.rejects(githubIssues(project, { vibe64User: user, labels }, f.options), {
      code: "vibe64_issue_labels_invalid"
    });
  }
  assert.equal(f.calls.length, 0);
});

test("rejects non-GitHub projects, absent signed-in identity and invalid input before executing", async () => {
  const f = fixture([]);
  for (const target of [{}, { ...project, repositoryMode: "managed_git" }, { githubRepository: { fullName: "../other/path" } }]) {
    await assert.rejects(githubIssues(target, { vibe64User: user }, f.options), { code: "vibe64_github_project_required" });
  }
  await assert.rejects(githubIssues(project, {}, f.options), { code: "vibe64_os_user_required" });
  for (const [input, code] of [[{ operation: "read", number: "../../2" }, "vibe64_issue_number_invalid"],
    [{ operation: "state", number: 7, state: "all" }, "vibe64_issue_input_invalid"],
    [{ operation: "comment", number: 7, body: " " }, "vibe64_issue_input_invalid"],
    [{ operation: "comment", number: 7, body: "a".repeat(65537) }, "vibe64_issue_input_invalid"],
    [{ search: "a".repeat(201) }, "vibe64_issue_input_invalid"], [{ cursor: {} }, "vibe64_issue_input_invalid"]]) {
    await assert.rejects(githubIssues(project, { ...input, vibe64User: user }, f.options), { code });
  }
  assert.equal(f.calls.length, 0);
});

test("reads latest comments and requests older pages without treating pull requests as issues", async () => {
  const rendered = { ...issue, body: "![Image](https://github.com/user-attachments/assets/example)",
    bodyHTML: '<p><img src="https://private-user-images.githubusercontent.com/example?jwt=signed"></p>',
    comments: { ...issue.comments, nodes: [{ id: "comment", body: "**Update**", bodyHTML: "<p><strong>Update</strong></p>" }] } };
  const f = fixture([success({ data: { repository: { issue: rendered } } }), success({ data: { repository: { issue: null } } })]);
  const result = await githubIssues(project, { operation: "read", number: 7, cursor: "older", vibe64User: user }, f.options);
  assert.equal(result.issue.number, 7);
  assert.equal(result.issue.body, rendered.body);
  assert.equal(result.issue.bodyHTML, rendered.bodyHTML);
  assert.deepEqual(result.issue.comments.nodes, rendered.comments.nodes);
  const payload = JSON.parse(f.calls[0].input);
  assert.deepEqual(payload.variables, { owner: "example", name: "project", number: 7, cursor: "older" });
  assert.match(payload.query, /comments\(last:25, before:\$cursor\)/u);
  assert.match(payload.query, /title body bodyHTML/u);
  assert.match(payload.query, /id body bodyHTML createdAt/u);
  await assert.rejects(githubIssues(project, { operation: "comment", number: 9, body: "test", vibe64User: user }, f.options),
    { code: "vibe64_issue_not_found" });
  assert.equal(f.calls.length, 2);
});

test("close and reopen respect GitHub viewer permissions before mutating the fixed repository", async () => {
  for (const state of ["closed", "open"]) {
    const denied = fixture([success({ data: { repository: { issue: { ...issue, viewerCanClose: false, viewerCanReopen: false } } } })]);
    await assert.rejects(githubIssues(project, { operation: "state", number: 7, state, vibe64User: user }, denied.options),
      { code: "vibe64_issue_state_change_denied" });
    assert.equal(denied.calls.length, 1);
    const f = fixture([success({ data: { repository: { issue } } }), success({ state, state_reason: "completed" })]);
    const result = await githubIssues(project, { operation: "state", number: 7, state, vibe64User: user }, f.options);
    assert.equal(result.state, state.toUpperCase());
    assert.equal(f.calls[1].args[3], "repos/example/project/issues/7");
    assert.equal(f.calls[1].args[5], "PATCH");
    assert.deepEqual(JSON.parse(f.calls[1].input), { state, state_reason: state === "closed" ? "completed" : "reopened" });
  }
});

test("comments preserve Markdown literally through stdin and never retry an uncertain write", async () => {
  const body = "A `code` sample, $(literal), @mention\n\nThanks!";
  const f = fixture([success({ data: { repository: { issue } } }), success({ node_id: "comment-id", body, user: { login: "alice" } })]);
  const result = await githubIssues(project, { operation: "comment", number: 7, body, vibe64User: user }, f.options);
  assert.equal(result.comment.body, body);
  assert.deepEqual(JSON.parse(f.calls[1].input), { body });
  assert.equal(f.calls[1].args.includes(body), false);
  const failed = fixture([success({ data: { repository: { issue } } }), { ok: false, stderr: "private raw diagnostics" }]);
  await assert.rejects(githubIssues(project, { operation: "comment", number: 7, body, vibe64User: user }, failed.options),
    /Refresh the conversation before posting again/u);
  assert.equal(failed.calls.length, 2);
});

test("each invalid issue input is refused with its own sentence and never reaches GitHub", async () => {
  const f = fixture([]);
  for (const [input, message] of [
    [{ state: "merged" }, /^Choose open, closed or all issues\.$/u],
    [{ search: "a".repeat(201) }, /^Search for up to 200 characters\.$/u],
    [{ cursor: {} }, /^That page of issues is not valid\./u],
    [{ operation: "state", number: 7, state: "all" }, /^An issue can only be set to open or closed\.$/u],
    [{ operation: "comment", number: 7, body: "  " }, /^Write a comment before posting\.$/u],
    [{ operation: "edit-comment", number: 7, commentId: "c", body: 5 }, /^Write a comment before posting\.$/u],
    [{ operation: "comment", number: 7, body: "a".repeat(65537) }, /^A comment holds at most 65,536 characters\./u]
  ]) {
    await assert.rejects(githubIssues(project, { ...input, vibe64User: user }, f.options),
      (error) => error.code === "vibe64_issue_input_invalid" && message.test(error.message), JSON.stringify(input).slice(0, 60));
  }
  assert.equal(f.calls.length, 0);
});

test("a rate limit asks to wait, and a refusal GitHub explains is shown in its words, not as a permission or sign-in problem", async () => {
  const cases = [
    [{ ok: false, stderr: "gh: API rate limit exceeded for user ID 12. (HTTP 403)", stdout: JSON.stringify({ message: "API rate limit exceeded" }) },
      "vibe64_github_rate_limited", /^GitHub's rate limit was reached\. Wait a few minutes and try again\.$/u],
    [{ ok: false, stderr: "gh: Rate limit (HTTP 429)", stdout: "" }, "vibe64_github_rate_limited", /Wait a few minutes/u],
    // Digits and the word "permission" inside another failure are not a status.
    [{ ok: false, stderr: "gh: issue 4031 has no permission note (HTTP 422)", stdout: JSON.stringify({ message: "Validation Failed" }) },
      "vibe64_github_issues_failed", /^GitHub refused this request: Validation Failed$/u],
    [{ ok: false, stderr: "gh: Issues are disabled for this repo (HTTP 410)", stdout: JSON.stringify({ message: "Issues are disabled for this repo" }) },
      "vibe64_github_issues_failed", /^GitHub refused this request: Issues are disabled for this repo$/u]
  ];
  for (const [response, code, message] of cases) {
    const f = fixture([success({ data: { repository: { issue } } }), response]);
    await assert.rejects(githubIssues(project, { operation: "state", number: 7, state: "closed", vibe64User: user }, f.options),
      (error) => error.code === code && message.test(error.message));
  }
  // A definite refusal of a comment is not "could not be confirmed"; a server error still is.
  const refused = fixture([success({ data: { repository: { issue } } }),
    { ok: false, stderr: "gh: Unprocessable (HTTP 422)", stdout: JSON.stringify({ message: "Unprocessable" }) }]);
  await assert.rejects(githubIssues(project, { operation: "comment", number: 7, body: "hi", vibe64User: user }, refused.options),
    (error) => error.code === "vibe64_github_issues_failed" && error.message === "GitHub refused this request: Unprocessable");
  const unconfirmed = fixture([success({ data: { repository: { issue } } }),
    { ok: false, stderr: "gh: Bad gateway (HTTP 502)", stdout: "" }]);
  await assert.rejects(githubIssues(project, { operation: "comment", number: 7, body: "hi", vibe64User: user }, unconfirmed.options),
    { code: "vibe64_github_issue_comment_unconfirmed" });
});

test("upstream failures expose an actionable message without raw GitHub output", async () => {
  for (const [result, code] of [[{ ok: false, stderr: "HTTP 401 ghp_private" }, "vibe64_github_authentication_failed"],
    [success({ errors: [{ message: "private details" }] }), "vibe64_github_issues_failed"],
    [{ ok: true, stdout: "not json" }, "vibe64_github_issues_failed"], [success({ data: {} }), "vibe64_github_issue_list_unreadable"]]) {
    const f = fixture([result]);
    await assert.rejects(githubIssues(project, { vibe64User: user }, f.options), (error) => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /private|not json/u);
      return true;
    });
  }
});

const bug = { id: "LA_bug", name: "bug", color: "d73a4a", description: "Something isn't working" };
const documentation = { name: "documentation", color: "0075ca", description: "Documentation improvements" };
function labelPage(nodes, viewerPermission = "WRITE", pageInfo = { hasNextPage: false, endCursor: "" }) {
  return success({ data: { repository: { viewerPermission, labels: { nodes, pageInfo } } } });
}
// A label change's one read: the viewer's permission, the issue's id and each named label (null where none is named so).
function labelTargets(found, viewerPermission = "WRITE", target = issue) {
  return success({ data: { repository: { viewerPermission, issue: target && { id: target.id },
    ...Object.fromEntries(found.map((label, index) => [`label${index}`, label && { id: label.id, name: label.name }])) } } });
}

test("repository labels retain GitHub colors and include every page", async () => {
  const f = fixture([
    labelPage([bug], "TRIAGE", { hasNextPage: true, endCursor: "next-labels" }),
    labelPage([documentation], "TRIAGE")
  ]);
  const result = await githubIssues(project, { operation: "labels", vibe64User: user }, f.options);
  assert.deepEqual(result.labels, [bug, documentation]);
  assert.equal(result.canEditLabels, true);
  assert.equal(result.canCreateLabels, false);
  assert.equal(result.canCreateWithLabels, false);
  assert.equal(JSON.parse(f.calls[1].input).variables.cursor, "next-labels");
  assert.match(JSON.parse(f.calls[0].input).query, /labels\(first:100/u);
});

test("create label uses the acting account and publishes its literal name and normalized colour", async () => {
  for (const permission of ["WRITE", "MAINTAIN", "ADMIN"]) {
    const name = "Ready $(literal) `review`";
    const f = fixture([labelPage([bug], permission), success({ node_id: "LA_new", name, color: "aabbcc" })]);
    const result = await githubIssues(project, { operation: "create-label", name: ` ${name} `, color: "AABBCC", vibe64User: user }, f.options);
    assert.deepEqual(result.label, { id: "LA_new", name, color: "aabbcc", description: "" });
    assert.equal(f.calls[1].args[3], "repos/example/project/labels");
    assert.equal(f.calls[1].args[5], "POST");
    assert.equal(f.calls[1].userKey, "alice");
    assert.deepEqual(JSON.parse(f.calls[1].input), { name, color: "aabbcc" });
  }
});

test("creating label definitions requires write access and rejects duplicate names across catalog pages", async () => {
  for (const permission of ["TRIAGE", "READ", null]) {
    const f = fixture([labelPage([], permission)]);
    await assert.rejects(githubIssues(project, { operation: "create-label", name: "Ready", color: "0075ca", vibe64User: user }, f.options),
      { code: "vibe64_issue_label_creation_denied" });
    assert.equal(f.calls.length, 1);
  }
  const duplicate = fixture([labelPage([], "WRITE", { hasNextPage: true, endCursor: "next-labels" }), labelPage([bug])]);
  await assert.rejects(githubIssues(project, { operation: "create-label", name: " BUG ", color: "0075ca", vibe64User: user }, duplicate.options),
    /already exists/u);
  assert.equal(duplicate.calls.length, 2);
});

test("invalid label names and colours never reach GitHub; uncertain creation is not retried", async () => {
  const invalid = fixture([]);
  for (const payload of [
    { name: "" }, { name: " " }, { name: 1 }, { name: "x".repeat(51) }, { name: "a\nb" },
    { color: "#0075ca" }, { color: "red" }, { color: "abc" }, { color: "abcdgg" }, { color: null }
  ]) {
    await assert.rejects(githubIssues(project, { operation: "create-label", name: "Ready", color: "0075ca", ...payload, vibe64User: user }, invalid.options),
      { code: "name" in payload ? "vibe64_issue_label_name_invalid" : "vibe64_issue_label_color_invalid" });
  }
  assert.equal(invalid.calls.length, 0);
  for (const response of [{ ok: false, stderr: "upstream timeout" }, success({})]) {
    const f = fixture([labelPage([]), response]);
    await assert.rejects(githubIssues(project, { operation: "create-label", name: "Ready", color: "0075ca", vibe64User: user }, f.options),
      /Refresh the labels before trying again/u);
    assert.equal(f.calls.length, 2);
  }
});

test("create issue publishes literal title, Markdown and existing labels in the selected repository", async () => {
  const title = "Investigate $(literal) and `code`";
  const body = "## What happened\n\nA description with **Markdown**.";
  const f = fixture([labelPage([bug]), success({ number: 12, html_url: "https://github.com/example/project/issues/12" })]);
  const result = await githubIssues(project, { operation: "create", title, body, labels: ["bug"], vibe64User: user }, f.options);
  assert.equal(result.issue.number, 12);
  assert.equal(f.calls[1].args[3], "repos/example/project/issues");
  assert.equal(f.calls[1].args[5], "POST");
  assert.deepEqual(JSON.parse(f.calls[1].input), { title, body, labels: ["bug"] });
  assert.equal(f.calls[1].args.includes(title), false);
});

test("creating without labels is allowed; denied or missing labels never silently disappear", async () => {
  const unlabelled = fixture([success({ number: 12, html_url: "https://github.com/example/project/issues/12" })]);
  await githubIssues(project, { operation: "create", title: "New issue", vibe64User: user }, unlabelled.options);
  assert.deepEqual(JSON.parse(unlabelled.calls[0].input), { title: "New issue", body: "", labels: [] });
  for (const [permission, labels, code] of [
    ["READ", ["bug"], "vibe64_issue_labels_denied"],
    ["TRIAGE", ["bug"], "vibe64_issue_labels_denied"],
    ["WRITE", ["removed-label"], "vibe64_issue_label_unavailable"]
  ]) {
    const f = fixture([labelPage([bug], permission)]);
    await assert.rejects(githubIssues(project, { operation: "create", title: "New issue", labels, vibe64User: user }, f.options), { code });
    assert.equal(f.calls.length, 1);
  }
});

test("triage can replace or clear issue labels; PR numbers and read-only accounts cannot", async () => {
  for (const labels of [["bug"], []]) {
    const f = fixture([labelTargets(labels.map(() => bug), "TRIAGE"), success([])]);
    await githubIssues(project, { operation: "set-labels", number: 7, labels, vibe64User: user }, f.options);
    assert.equal(f.calls[1].args[3], "repos/example/project/issues/7/labels");
    assert.equal(f.calls[1].args[5], "PUT");
    assert.deepEqual(JSON.parse(f.calls[1].input), { labels });
  }
  const denied = fixture([labelTargets([], "READ")]);
  await assert.rejects(githubIssues(project, { operation: "set-labels", number: 7, labels: [], vibe64User: user }, denied.options), { code: "vibe64_issue_labels_denied" });
  const pr = fixture([labelTargets([bug], "WRITE", null)]);
  await assert.rejects(githubIssues(project, { operation: "set-labels", number: 9, labels: ["bug"], vibe64User: user }, pr.options), { code: "vibe64_issue_not_found" });
  // A name GitHub matches only in another case, or not at all, is no label of this repository: nothing is written.
  for (const found of [[null], [{ ...bug, name: "Bug" }]]) {
    const missing = fixture([labelTargets(found, "WRITE")]);
    await assert.rejects(githubIssues(project, { operation: "set-labels", number: 7, labels: ["bug"], labelMode: "add", vibe64User: user },
      missing.options), { code: "vibe64_issue_label_unavailable" });
    assert.equal(missing.calls.length, 1);
  }
});

test("invalid new issues and label payloads are rejected before requests; uncertain creation is never retried", async () => {
  const invalid = fixture([]);
  for (const [input, code] of [
    [{ operation: "create", title: " " }, "vibe64_issue_text_invalid"], [{ operation: "create", title: "a".repeat(257) }, "vibe64_issue_text_invalid"],
    [{ operation: "create", title: "Valid", body: "a".repeat(65537) }, "vibe64_issue_text_invalid"],
    [{ operation: "create", title: "Valid", labels: [null] }, "vibe64_issue_labels_invalid"],
    [{ operation: "set-labels", number: 7 }, "vibe64_issue_labels_invalid"],
    [{ operation: "set-labels", number: 7, labels: [""] }, "vibe64_issue_labels_invalid"],
    [{ operation: "set-labels", number: 7, labels: Array(101).fill("bug") }, "vibe64_issue_labels_invalid"]
  ]) {
    await assert.rejects(githubIssues(project, { ...input, vibe64User: user }, invalid.options), { code });
  }
  assert.equal(invalid.calls.length, 0);
  const failed = fixture([{ ok: false, stderr: "upstream timeout" }]);
  await assert.rejects(githubIssues(project, { operation: "create", title: "New issue", vibe64User: user }, failed.options), /Refresh the issue list before trying again/u);
  assert.equal(failed.calls.length, 1);
});


test("issue editing checks the acting viewer and updates only title and description", async () => {
  const f = fixture([
    success({ data: { repository: { issue: { ...issue, viewerCanUpdate: true } } } }), success({ number: 7 })
  ]);
  const result = await githubIssues(project, {
    operation: "edit", number: 7, title: "  Revised title  ", body: "", labels: ["unrelated"], vibe64User: user
  }, f.options);
  assert.equal(result.issue.number, 7);
  assert.equal(f.calls[1].args[3], "repos/example/project/issues/7");
  assert.equal(f.calls[1].args[5], "PATCH");
  assert.deepEqual(JSON.parse(f.calls[1].input), { title: "Revised title", body: "" });
  assert.match(JSON.parse(f.calls[0].input).query, /viewerCanUpdate/u);
  const denied = fixture([success({ data: { repository: { issue: { ...issue, viewerCanUpdate: false } } } })]);
  await assert.rejects(githubIssues(project, {
    operation: "edit", number: 7, title: "Revised", body: "Description", vibe64User: user
  }, denied.options), { code: "vibe64_issue_permission_denied" });
  assert.equal(denied.calls.length, 1);
});

test("comment editing verifies its repository, issue and viewer even for older comment pages", async () => {
  const commentId = "IC_older_comment";
  const body = "Updated **Markdown** and @alice";
  const parent = { number: 7, repository: { nameWithOwner: "example/project" } };
  const updated = { id: commentId, body, viewerCanUpdate: true };
  const f = fixture([
    success({ data: { node: { viewerCanUpdate: true, issue: parent } } }),
    success({ data: { updateIssueComment: { issueComment: updated } } })
  ]);
  const result = await githubIssues(project, { operation: "edit-comment", number: 7, commentId, body, vibe64User: user }, f.options);
  assert.deepEqual(result.comment, updated);
  assert.deepEqual(JSON.parse(f.calls[0].input).variables, { id: commentId });
  assert.deepEqual(JSON.parse(f.calls[1].input).variables, { input: { id: commentId, body } });
  assert.equal(f.calls[1].userKey, "alice");
  for (const [node, code] of [
    [null, "vibe64_issue_comment_not_found"],
    [{ issue: { ...parent, number: 8 }, viewerCanUpdate: true }, "vibe64_issue_comment_not_found"],
    [{ issue: { ...parent, repository: { nameWithOwner: "other/project" } }, viewerCanUpdate: true }, "vibe64_issue_comment_not_found"],
    [{ issue: parent, viewerCanUpdate: false }, "vibe64_issue_comment_edit_denied"]
  ]) {
    const denied = fixture([success({ data: { node } })]);
    await assert.rejects(githubIssues(project, { operation: "edit-comment", number: 7, commentId, body, vibe64User: user }, denied.options), { code });
    assert.equal(denied.calls.length, 1);
  }
});

test("add and remove labels use catalog ids and leave unrelated issue labels untouched", async () => {
  for (const labelMode of ["add", "remove"]) {
    const f = fixture([labelTargets([bug], "TRIAGE"), success({ data: {} })]);
    await githubIssues(project, { operation: "set-labels", number: 7, labels: ["bug", "bug"], labelMode, vibe64User: user }, f.options);
    assert.deepEqual(JSON.parse(f.calls[0].input).variables, { owner: "example", name: "project", number: 7, label0: "bug" });
    const payload = JSON.parse(f.calls[1].input);
    assert.match(payload.query, new RegExp(`${labelMode}Labels${labelMode === "add" ? "To" : "From"}Labelable`));
    assert.deepEqual(payload.variables, { input: { labelableId: "I_seven", labelIds: ["LA_bug"] } });
    assert.equal(f.calls[1].args[3], "graphql");
    assert.equal(f.calls[1].userKey, "alice");
  }
});

test("a label change makes the same few GitHub calls whatever the repository's label catalog holds", async () => {
  // A bulk label edit sends one change per selected issue, so each change's cost is paid up to a page of issues at a time.
  async function callsFor(labelCount) {
    const catalog = Array.from({ length: labelCount }, (_, index) => ({
      id: `LA_${index}`, name: `label-${String(index).padStart(4, "0")}`, color: "aabbcc", description: ""
    }));
    const wanted = catalog.at(-1);
    const calls = [];
    const options = { env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" }, async runCommand(request) {
      calls.push(request);
      const body = request.input ? JSON.parse(request.input) : {};
      const query = String(body.query || "");
      if (query.startsWith("mutation")) return success({ data: {} });
      if (query.includes("label(name:")) {
        const repository = { viewerPermission: "TRIAGE", issue: { id: issue.id } };
        for (const [key, value] of Object.entries(body.variables)) {
          const label = /^label\d+$/u.test(key) ? catalog.find((entry) => entry.name === value) : undefined;
          if (/^label\d+$/u.test(key)) repository[key] = label ? { id: label.id, name: label.name } : null;
        }
        return success({ data: { repository } });
      }
      // The issue read lists the issue's own labels too, so it is told apart by its issue first.
      if (query.includes("issue(number")) return success({ data: { repository: { viewerPermission: "TRIAGE", issue } } });
      if (query.includes("labels(first:100")) {
        const start = Number(body.variables.cursor || 0);
        const hasNextPage = start + 100 < catalog.length;
        return labelPage(catalog.slice(start, start + 100), "TRIAGE", { hasNextPage, endCursor: hasNextPage ? String(start + 100) : null });
      }
      throw new Error(`Unexpected GitHub request: ${query.slice(0, 80)}`);
    } };
    await githubIssues(project, { operation: "set-labels", number: 7, labels: [wanted.name], labelMode: "add", vibe64User: user }, options);
    assert.deepEqual(JSON.parse(calls.at(-1).input).variables, { input: { labelableId: issue.id, labelIds: [wanted.id] } });
    return calls.length;
  }
  const few = await callsFor(20);
  const many = await callsFor(500);
  assert.equal(many, few, `a 500-label catalog took ${many} GitHub calls against ${few} for 20 labels`);
});

test("invalid edit inputs and bulk label modes make no GitHub calls", async () => {
  const f = fixture([]);
  for (const [input, code] of [
    [{ operation: "edit", number: 7, title: " " }, "vibe64_issue_text_invalid"],
    [{ operation: "edit", number: 7, title: "Title only must not clear a description" }, "vibe64_issue_text_invalid"],
    [{ operation: "edit", number: 7, title: "a".repeat(257) }, "vibe64_issue_text_invalid"],
    [{ operation: "edit", number: 7, title: "Title", body: "a".repeat(65537) }, "vibe64_issue_text_invalid"],
    [{ operation: "edit-comment", number: 7, commentId: "", body: "Text" }, "vibe64_issue_comment_invalid"],
    [{ operation: "edit-comment", number: 7, commentId: "id", body: " " }, "vibe64_issue_input_invalid"],
    [{ operation: "edit-comment", number: 7, commentId: "id", body: "a".repeat(65537) }, "vibe64_issue_input_invalid"],
    [{ operation: "set-labels", number: 7, labelMode: "unknown", labels: [] }, "vibe64_issue_label_mode_invalid"]
  ]) await assert.rejects(githubIssues(project, { ...input, vibe64User: user }, f.options), { code });
  assert.equal(f.calls.length, 0);
});

test("issue label and mention reads optionally page and search their existing complete catalogues", async () => {
  const entries = Array.from({ length: 23 }, (_, i) => ({ name: `Entry ${i}`, login: `user-${i}`, color: "aabbcc", id: `L_${i}` }));
  for (const operation of ["labels", "mentions"]) {
    const key = operation === "labels" ? "labels" : "users";
    for (const [input, expectedLength, expectedTotal, nextOffset] of [
      [{ offset: 0, limit: 20 }, 20, 23, 20], [{ offset: 20, limit: 20 }, 3, 23, null],
      [{ search: "entry 22" }, 1, 1, null], [{ search: "no-match" }, 0, 0, null]
    ]) {
      const page = { nodes: entries, pageInfo: { hasNextPage: false } };
      const f = fixture([success({ data: { repository: { viewerPermission: "WRITE", [operation === "labels" ? "labels" : "collaborators"]: page } } })]);
      const result = await githubIssues(project, { operation, ...input, vibe64User: user }, f.options);
      assert.equal(result[key].length, expectedLength);
      assert.equal(result.total, expectedTotal);
      assert.equal(result.nextOffset, nextOffset);
      if (operation === "labels") assert.equal(result.canCreateLabels, true);
      assert.equal(f.calls.length, 1);
    }
    const invalid = fixture([]);
    for (const input of [{ offset: -1 }, { offset: 0.5 }, { limit: 21 }, { limit: 0 }]) {
      await assert.rejects(githubIssues(project, { operation, ...input, vibe64User: user }, invalid.options), { code: "vibe64_issue_catalogue_page_invalid" });
    }
    assert.equal(invalid.calls.length, 0);
  }
});

// GitHub answers a GraphQL lookup of a missing issue or comment as it really does: null where it would be, a NOT_FOUND
// error beside it, and gh's failed exit.
function graphqlNotFound(data, message) {
  return { ok: false, stdout: JSON.stringify({ data, errors: [{ type: "NOT_FOUND", path: Object.keys(data), message }] }),
    stderr: `gh: ${message}` };
}

test("an issue GitHub cannot find is refused as unavailable, before any write, for every issue action", async () => {
  const missing = () => graphqlNotFound({ repository: { viewerPermission: "WRITE", issue: null } },
    "Could not resolve to an Issue with the number of 9.");
  for (const input of [
    { operation: "read" }, { operation: "comment", body: "Thanks" }, { operation: "edit", title: "Title", body: "" },
    { operation: "state", state: "closed" }
  ]) {
    const f = fixture([missing()]);
    await assert.rejects(githubIssues(project, { ...input, number: 9, vibe64User: user }, f.options),
      { code: "vibe64_issue_not_found", message: "This issue is unavailable or you no longer have access." }, input.operation);
    assert.equal(f.calls.length, 1, `${input.operation} writes nothing`);
  }
  const labelled = fixture([graphqlNotFound({ repository: { viewerPermission: "TRIAGE", issue: null, label0: { id: bug.id, name: bug.name } } },
    "Could not resolve to an Issue with the number of 9.")]);
  await assert.rejects(githubIssues(project, { operation: "set-labels", number: 9, labels: ["bug"], vibe64User: user }, labelled.options),
    { code: "vibe64_issue_not_found" });
  assert.equal(labelled.calls.length, 1, "set-labels writes nothing");
  const comment = fixture([graphqlNotFound({ node: null }, "Could not resolve to a node with the global id of 'IC_gone'")]);
  await assert.rejects(githubIssues(project, { operation: "edit-comment", number: 7, commentId: "IC_gone", body: "Text", vibe64User: user },
    comment.options), { code: "vibe64_issue_comment_not_found" });
  // Any other GraphQL error is still GitHub's failure, never a missing issue.
  const failed = fixture([{ ok: false, stdout: JSON.stringify({ data: { repository: { issue: null } },
    errors: [{ type: "INTERNAL", message: "private details" }] }) }]);
  await assert.rejects(githubIssues(project, { operation: "read", number: 9, vibe64User: user }, failed.options),
    { code: "vibe64_github_issues_failed" });
});

test("a read that fails before a write is GitHub's ordinary failure, never a write that could not be confirmed", async () => {
  const boom = { ok: false, stderr: "upstream timeout" };
  for (const input of [
    { operation: "create", title: "New issue", labels: ["bug"] },
    { operation: "create-label", name: "Ready", color: "0075ca" },
    { operation: "comment", number: 7, body: "Thanks" }
  ]) {
    const f = fixture([boom]);
    await assert.rejects(githubIssues(project, { ...input, vibe64User: user }, f.options),
      { code: "vibe64_github_issues_failed", message: "GitHub could not complete this request. Refresh and try again." }, input.operation);
    assert.equal(f.calls.length, 1, `${input.operation} stops at its read`);
  }
});
