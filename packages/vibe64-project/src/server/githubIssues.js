import { vibe64Error } from "@local/vibe64-core/server/core";
import { githubApi, requireGithubRepository } from "./githubApi.js";

const ISSUE_FIELDS = `id number title body bodyHTML url state stateReason createdAt updatedAt
  author { login } viewerCanClose viewerCanReopen viewerCanUpdate locked
  labels(first:100) { totalCount nodes { name color description } }`;
const COMMENT_FIELDS = "id body bodyHTML createdAt author { login } viewerCanUpdate";
const ISSUE_LIST_FIELDS = `number title url state updatedAt author { login } comments { totalCount }
  labels(first:10) { totalCount nodes { name color description } }`;
const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const LABEL_WRITE_PERMISSIONS = ["ADMIN", "MAINTAIN", "WRITE"];
const LABEL_EDIT_PERMISSIONS = [...LABEL_WRITE_PERMISSIONS, "TRIAGE"];
const ISSUE_CREATION_UNCONFIRMED = "Issue creation could not be confirmed. Refresh the issue list before trying again.";
const LABEL_CREATION_UNCONFIRMED = "Label creation could not be confirmed. Refresh the labels before trying again.";
/** The refusal of each write whose result GitHub did not confirm. */
const UNCONFIRMED_WRITES = Object.freeze({
  comment: Object.freeze({
    message: "The comment could not be confirmed. Refresh the conversation before posting again.",
    code: "vibe64_github_issue_comment_unconfirmed"
  }),
  create: Object.freeze({
    message: ISSUE_CREATION_UNCONFIRMED,
    code: "vibe64_github_issue_creation_unconfirmed"
  }),
  "create-label": Object.freeze({
    message: LABEL_CREATION_UNCONFIRMED,
    code: "vibe64_github_issue_label_creation_unconfirmed"
  })
});
const NO_UNCONFIRMED_WRITE = Object.freeze({
  message: "",
  code: ""
});

function issueCataloguePage(result, key, input) {
  if (input.search == null && input.offset == null && input.limit == null) return result;
  const search = String(input.search || "").trim().toLowerCase();
  const entries = result[key].filter((entry) =>
    [entry.name, entry.login].some((value) => String(value || "").toLowerCase().includes(search)));
  const offset = input.offset ?? 0;
  const page = entries.slice(offset, offset + (input.limit ?? 20));
  return {
    ...result,
    [key]: page,
    total: entries.length,
    offset,
    nextOffset: offset + page.length < entries.length ? offset + page.length : null
  };
}

async function issueMentionUsers(api, owner, name, number) {
  const fields = `nodes { login name } ${PAGE_INFO}`;
  const users = new Map();
  const unavailable = [];
  let loaded = false;
  for (const source of number ? ["participants", "collaborators"] : ["collaborators"]) {
    const participants = source === "participants";
    const selection = participants
      ? `issue(number:$number) { participants(first:100, after:$cursor) { ${fields} } }`
      : `collaborators(first:100, after:$cursor, affiliation:ALL) { ${fields} }`;
    const query = `query($owner:String!, $name:String!, $cursor:String${participants ? ", $number:Int!" : ""}) {
      repository(owner:$owner, name:$name) { ${selection} }
    }`;
    let cursor = null;
    try {
      do {
        const result = await api("graphql", {
          query,
          variables: { owner, name, cursor, ...(participants ? { number } : {}) }
        });
        const repository = result.data?.repository;
        const page = participants ? repository?.issue?.participants : repository?.collaborators;
        if (!Array.isArray(page?.nodes) || !page.pageInfo ||
            (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor))) {
          throw vibe64Error("Mention suggestions could not load.", "vibe64_github_issue_mentions_unreadable");
        }
        for (const user of page.nodes) {
          if (user?.login) users.set(user.login.toLowerCase(), { login: user.login, name: user.name || "" });
        }
        loaded = true;
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor);
    } catch (error) {
      unavailable.push({ source, error });
    }
  }
  if (!loaded) throw unavailable[0].error;
  return {
    ok: true,
    users: [...users.values()],
    warning: unavailable.length
      ? `Some ${unavailable.map(({ source }) => source).join(" and ")} could not load. You can still type any @username.` : ""
  };
}

async function repositoryLabels(api, owner, name) {
  const labels = [];
  let cursor = null;
  let viewerPermission;
  do {
    const result = await api("graphql", {
      query: `query($owner:String!, $name:String!, $cursor:String) {
        repository(owner:$owner, name:$name) {
          viewerPermission labels(first:100, after:$cursor, orderBy:{field:NAME, direction:ASC}) {
            nodes { id name color description } ${PAGE_INFO}
          }
        }
      }`,
      variables: { owner, name, cursor }
    });
    const repository = result.data?.repository;
    const page = repository?.labels;
    if (!Array.isArray(page?.nodes) || !page.pageInfo ||
        (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor))) {
      throw vibe64Error("GitHub labels could not load. Refresh and try again.", "vibe64_github_issue_labels_unreadable");
    }
    labels.push(...page.nodes);
    viewerPermission = repository.viewerPermission;
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  const canWriteLabels = LABEL_WRITE_PERMISSIONS.includes(viewerPermission);
  return {
    labels,
    canCreateLabels: canWriteLabels,
    canCreateWithLabels: canWriteLabels,
    canEditLabels: LABEL_EDIT_PERMISSIONS.includes(viewerPermission)
  };
}

/**
 * A label change's one read: the viewer's permission, the issue's id and each named label, looked up by name, so its
 * cost is the same whatever the repository's label catalog holds. A missing issue or label is null.
 * @param {Function} api
 * @param {string} owner
 * @param {string} name
 * @param {number} number
 * @param {string[]} labelNames
 */
async function labelChangeTargets(api, owner, name, number, labelNames) {
  const aliases = labelNames.map((_, index) => `label${index}`);
  const result = await api("graphql", {
    query: `query($owner:String!, $name:String!, $number:Int!${aliases.map((alias) => `, $${alias}:String!`).join("")}) {
      repository(owner:$owner, name:$name) {
        viewerPermission issue(number:$number) { id }
        ${aliases.map((alias) => `${alias}: label(name:$${alias}) { id name }`).join(" ")}
      }
    }`,
    variables: { owner, name, number, ...Object.fromEntries(aliases.map((alias, index) => [alias, labelNames[index]])) }
  }, "POST", { allowNotFound: true });
  const repository = result.data?.repository;
  return repository ? { ...repository, labels: aliases.map((alias) => repository[alias] || null) } : null;
}

export async function githubIssues(project, input = {}, options = {}) {
  const fullName = requireGithubRepository(project, "Issues");
  const operation = input.operation || "list";
  if (!["list", "read", "comment", "edit-comment", "edit", "state", "create", "labels", "create-label", "set-labels", "mentions"].includes(
    operation
  )) {
    throw vibe64Error("Unknown issue action.", "vibe64_issue_operation_unknown");
  }
  const number = Number(input.number);
  if ((["read", "comment", "edit-comment", "edit", "state", "set-labels"].includes(operation) ||
      (operation === "mentions" && input.number != null)) &&
      (!Number.isSafeInteger(number) || number < 1)) {
    throw vibe64Error("Choose a valid issue number.", "vibe64_issue_number_invalid");
  }
  const state = input.state || "open";
  let search = String(input.search || "").trim();
  const cursor = input.cursor || null;
  if (["labels", "mentions"].includes(operation) &&
      ((input.offset != null && (!Number.isSafeInteger(input.offset) || input.offset < 0)) ||
       (input.limit != null && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 20)))) {
    throw vibe64Error("Choose a valid catalogue page of up to 20 entries.", "vibe64_issue_catalogue_page_invalid");
  }
  const refuseInput = (message) => vibe64Error(message, "vibe64_issue_input_invalid");
  if (!["open", "closed", "all"].includes(state)) throw refuseInput("Choose open, closed or all issues.");
  if (search.length > 200) throw refuseInput("Search for up to 200 characters.");
  if (cursor !== null && (typeof cursor !== "string" || cursor.length > 500)) {
    throw refuseInput("That page of issues is not valid. Refresh the list and try again.");
  }
  if (operation === "state" && !["open", "closed"].includes(input.state)) throw refuseInput("An issue can only be set to open or closed.");
  if (["comment", "edit-comment"].includes(operation)) {
    if (typeof input.body !== "string" || !input.body.trim()) throw refuseInput("Write a comment before posting.");
    if (input.body.length > 65536) throw refuseInput("A comment holds at most 65,536 characters. Shorten it and try again.");
  }
  if (["create", "edit"].includes(operation) && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 256 ||
      (operation === "edit" && typeof input.body !== "string") ||
      (input.body != null && (typeof input.body !== "string" || input.body.length > 65536)))) {
    throw vibe64Error("Enter an issue title and a description of up to 65,536 characters.", "vibe64_issue_text_invalid");
  }
  if (operation === "edit-comment" && (typeof input.commentId !== "string" || !input.commentId.trim() || input.commentId.length > 256)) {
    throw vibe64Error("Choose a valid comment.", "vibe64_issue_comment_invalid");
  }
  if (operation === "create-label") {
    if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 50 || /\p{Cc}/u.test(input.name)) {
      throw vibe64Error("Enter a label name of up to 50 characters.", "vibe64_issue_label_name_invalid");
    }
    if (typeof input.color !== "string" || !/^[a-f\d]{6}$/iu.test(input.color)) {
      throw vibe64Error("Choose a colour or enter a six-digit hex colour.", "vibe64_issue_label_color_invalid");
    }
  }
  const labelMode = input.labelMode ?? "replace";
  if (operation === "set-labels" && !["replace", "add", "remove"].includes(labelMode)) {
    throw vibe64Error("Choose whether to add, remove or replace labels.", "vibe64_issue_label_mode_invalid");
  }
  let selectedLabels = input.labels;
  if (["create", "list"].includes(operation)) selectedLabels ??= [];
  if (operation === "list" && typeof selectedLabels === "string") selectedLabels = [selectedLabels];
  if (operation === "list" && Array.isArray(selectedLabels)) {
    selectedLabels = [...selectedLabels];
    search = search.replace(
      /(?:^|\s)label:(?:"((?:\\.|[^"\\])*)"|([^\s"]+))(?=\s|$)/giu,
      (match, quoted, bare) => {
        const label = quoted === undefined ? bare : quoted.replace(/\\(["\\])/gu, "$1");
        if (!selectedLabels.some((selected) => typeof selected === "string" && selected.toLowerCase() === label.toLowerCase())) {
          selectedLabels.push(label);
        }
        return "";
      }
    ).trim();
  }
  if (["create", "set-labels", "list"].includes(operation) &&
      (!Array.isArray(selectedLabels) || selectedLabels.length > 100 ||
       selectedLabels.some((label) => typeof label !== "string" || !label.trim() ||
         (operation === "list" && /\p{Cc}/u.test(label))))) {
    throw vibe64Error("Choose up to 100 repository labels.", "vibe64_issue_labels_invalid");
  }
  const unconfirmedWrite = UNCONFIRMED_WRITES[operation] || NO_UNCONFIRMED_WRITE;
  const apiOptions = { ...options, feature: "Issues", failureCode: "vibe64_github_issues_failed" };
  const api = githubApi(input, apiOptions);
  // Only the write itself may be unconfirmed: a read before it that fails has written nothing.
  const write = githubApi(input, {
    ...apiOptions,
    uncertainWriteMessage: unconfirmedWrite.message,
    uncertainWriteCode: unconfirmedWrite.code
  });
  const [owner, name] = fullName.split("/");
  if (operation === "mentions") {
    return issueCataloguePage(await issueMentionUsers(api, owner, name, input.number == null ? null : number), "users", input);
  }
  if (operation === "set-labels") {
    const wanted = [...new Set(selectedLabels)];
    const targets = await labelChangeTargets(api, owner, name, number, wanted);
    if (!targets) throw vibe64Error("This issue is unavailable or you no longer have access.", "vibe64_issue_not_found");
    if (!LABEL_EDIT_PERMISSIONS.includes(targets.viewerPermission)) {
      throw vibe64Error("Your GitHub account cannot set labels for this issue.", "vibe64_issue_labels_denied");
    }
    // GitHub finds a label by name in any case; the change sets only the exact names the person chose.
    if (targets.labels.some((label, index) => label?.name !== wanted[index] || !label.id)) {
      throw vibe64Error("A selected label is no longer available. Reload the labels and try again.", "vibe64_issue_label_unavailable");
    }
    if (!targets.issue?.id) throw vibe64Error("This issue is unavailable or you no longer have access.", "vibe64_issue_not_found");
    if (labelMode === "replace") {
      await api(`repos/${fullName}/issues/${number}/labels`, { labels: selectedLabels }, "PUT");
    } else if (targets.labels.length) {
      const mutation = labelMode === "add" ? "addLabelsToLabelable" : "removeLabelsFromLabelable";
      const inputType = labelMode === "add" ? "AddLabelsToLabelableInput" : "RemoveLabelsFromLabelableInput";
      await api("graphql", {
        query: `mutation($input:${inputType}!) { ${mutation}(input:$input) { clientMutationId } }`,
        variables: { input: { labelableId: targets.issue.id, labelIds: targets.labels.map((label) => label.id) } }
      });
    }
    return { ok: true, issue: { number } };
  }
  if (["labels", "create-label"].includes(operation) || (operation === "create" && selectedLabels.length)) {
    const catalog = await repositoryLabels(api, owner, name);
    if (operation === "labels") return issueCataloguePage({ ok: true, ...catalog }, "labels", input);
    if (operation === "create-label") {
      if (!catalog.canCreateLabels) {
        throw vibe64Error("GitHub requires write access to create repository labels.", "vibe64_issue_label_creation_denied");
      }
      const labelName = input.name.trim();
      if (catalog.labels.some((label) => label.name.toLowerCase() === labelName.toLowerCase())) {
        throw vibe64Error("A label with this name already exists. Choose another name.", "vibe64_issue_label_exists");
      }
      const created = await write(`repos/${fullName}/labels`, { name: labelName, color: input.color.toLowerCase() });
      if (typeof created.name !== "string" || !created.name || !/^[a-f\d]{6}$/iu.test(created.color || "")) {
        throw vibe64Error(LABEL_CREATION_UNCONFIRMED, "vibe64_github_issue_label_creation_unconfirmed");
      }
      return { ok: true, label: { id: created.node_id, name: created.name, color: created.color, description: created.description || "" } };
    }
    if (!catalog.canCreateWithLabels) {
      throw vibe64Error("Your GitHub account cannot set labels for this issue.", "vibe64_issue_labels_denied");
    }
    const names = new Set(catalog.labels.map((label) => label.name));
    if (selectedLabels.some((label) => !names.has(label))) {
      throw vibe64Error("A selected label is no longer available. Reload the labels and try again.", "vibe64_issue_label_unavailable");
    }
  }
  if (operation === "create") {
    const created = await write(`repos/${fullName}/issues`, {
      title: input.title.trim(),
      body: input.body || "",
      labels: selectedLabels
    });
    if (!Number.isSafeInteger(created.number) || !created.html_url) {
      throw vibe64Error(ISSUE_CREATION_UNCONFIRMED, "vibe64_github_issue_creation_unconfirmed");
    }
    return { ok: true, issue: { number: created.number, url: created.html_url } };
  }
  if (operation === "list") {
    // A search that is only a number names an issue and is also ordinary text (a year, an error code): the
    // numbered issue comes first on the first page, then the issues whose title or body mention the number.
    let numbered = null;
    // GitHub's text search already counts the numbered issue when its own title or body mention the number.
    let numberedMentionsItself = false;
    // A number that cannot name an issue (0, or above 2^53) is searched as text only.
    const issueNumber = /^#?\d+$/u.test(search) ? Number(search.replace(/^#/u, "")) : 0;
    if (Number.isSafeInteger(issueNumber) && issueNumber >= 1) {
      const found = await api(`repos/${fullName}/issues/${issueNumber}`, undefined, "GET", { allowNotFound: true });
      const matches = found && !found.pull_request && (state === "all" || found.state === state) &&
        selectedLabels.every((label) => found.labels.some((item) => item.name.toLowerCase() === label.toLowerCase()));
      if (matches) {
        numbered = {
          number: found.number,
          title: found.title,
          url: found.html_url,
          state: found.state.toUpperCase(),
          updatedAt: found.updated_at,
          author: { login: found.user?.login || "" },
          comments: { totalCount: found.comments },
          labels: { totalCount: found.labels.length, nodes: found.labels }
        };
        numberedMentionsItself = new RegExp(`(?<![\\p{L}\\p{N}])${issueNumber}(?![\\p{L}\\p{N}])`, "u")
          .test(`${found.title || ""}\n${found.body || ""}`);
      }
    }
    // Search text is a literal phrase, never a user-supplied repository qualifier.
    const phrase = search.replace(/["\\\r\n]/gu, " ").trim();
    // The repository connection matches labels with OR; search provides ALL matching.
    const useSearch = Boolean(phrase) || selectedLabels.length > 1;
    let list;
    if (!useSearch) {
      const result = await api("graphql", {
        query: `query($owner:String!, $name:String!, $cursor:String, $states:[IssueState!], $labels:[String!]) {
          repository(owner:$owner, name:$name) {
            issues(first:25, after:$cursor, states:$states, labels:$labels, orderBy:{field:UPDATED_AT, direction:DESC}) {
              totalCount ${PAGE_INFO} nodes { ${ISSUE_LIST_FIELDS} }
            }
          }
        }`,
        variables: {
          owner,
          name,
          cursor,
          states: state === "all" ? null : [state.toUpperCase()],
          labels: selectedLabels.length ? selectedLabels : null
        }
      });
      list = result.data?.repository?.issues;
    } else {
      const labels = selectedLabels.map((label) => `label:${JSON.stringify(label)}`).join(" ");
      const query = [
        `repo:${fullName} is:issue`, state === "all" ? "" : `is:${state}`,
        phrase ? `"${phrase}" in:title,body` : "", labels, "sort:updated-desc"
      ].filter(Boolean).join(" ");
      const result = await api("graphql", {
        query: `query($search:String!, $cursor:String) {
          search(query:$search, type:ISSUE, first:25, after:$cursor) {
            issueCount ${PAGE_INFO} nodes { ... on Issue {
              ${ISSUE_LIST_FIELDS}
            } }
          }
        }`,
        variables: { search: query, cursor }
      });
      list = result.data?.search;
    }
    if (!Array.isArray(list?.nodes)) throw vibe64Error("GitHub returned an unreadable issue list.", "vibe64_github_issue_list_unreadable");
    const listed = list.nodes.filter((issue) => issue?.number);
    const matched = listed.filter((issue) => issue.number !== numbered?.number);
    const countedByGithub = numberedMentionsItself || matched.length < listed.length;
    return {
      ok: true,
      repository: fullName,
      issues: numbered && !cursor ? [numbered, ...matched] : matched,
      total: (useSearch ? list.issueCount : list.totalCount) + (numbered && !countedByGithub ? 1 : 0),
      pageInfo: list.pageInfo,
      searchLimit: useSearch ? 1000 : null
    };
  }
  if (operation === "edit-comment") {
    const result = await api("graphql", {
      query: `query($id:ID!) { node(id:$id) { ... on IssueComment {
        viewerCanUpdate issue { number repository { nameWithOwner } }
      } } }`,
      variables: { id: input.commentId }
    }, "POST", { allowNotFound: true });
    const comment = result.data?.node;
    if (comment?.issue?.number !== number || comment.issue.repository?.nameWithOwner?.toLowerCase() !== fullName.toLowerCase()) {
      throw vibe64Error("This comment is unavailable on this issue.", "vibe64_issue_comment_not_found");
    }
    if (!comment.viewerCanUpdate) {
      throw vibe64Error("Your GitHub account cannot edit this comment.", "vibe64_issue_comment_edit_denied");
    }
    const updated = await api("graphql", {
      query: `mutation($input:UpdateIssueCommentInput!) {
        updateIssueComment(input:$input) { issueComment { ${COMMENT_FIELDS} } }
      }`,
      variables: { input: { id: input.commentId, body: input.body } }
    });
    return { ok: true, comment: updated.data.updateIssueComment.issueComment };
  }
  const result = await api("graphql", {
    query: `query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
      repository(owner:$owner, name:$name) { viewerPermission issue(number:$number) {
        ${ISSUE_FIELDS} comments(last:25, before:$cursor) {
          totalCount pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT_FIELDS} }
        }
      } }
    }`,
    variables: { owner, name, number, cursor }
  }, "POST", { allowNotFound: true });
  const issue = result.data?.repository?.issue;
  if (!issue) throw vibe64Error("This issue is unavailable or you no longer have access.", "vibe64_issue_not_found");
  if (operation === "read") {
    const canEditLabels = LABEL_EDIT_PERMISSIONS.includes(result.data.repository.viewerPermission);
    return { ok: true, repository: fullName, issue: { ...issue, canEditLabels } };
  }
  if (operation === "edit") {
    if (!issue.viewerCanUpdate) {
      throw vibe64Error("Your GitHub account cannot edit this issue.", "vibe64_issue_permission_denied");
    }
    await api(`repos/${fullName}/issues/${number}`, { title: input.title.trim(), body: input.body || "" }, "PATCH");
    return { ok: true, issue: { number } };
  }
  if (operation === "state") {
    const allowed = input.state === "closed" ? issue.viewerCanClose : issue.viewerCanReopen;
    if (!allowed) throw vibe64Error("Your GitHub account cannot change this issue's state.", "vibe64_issue_state_change_denied");
    const updated = await api(`repos/${fullName}/issues/${number}`, {
      state: input.state,
      state_reason: input.state === "closed" ? "completed" : "reopened"
    }, "PATCH");
    return { ok: true, state: String(updated.state).toUpperCase(), stateReason: updated.state_reason };
  }
  const comment = await write(`repos/${fullName}/issues/${number}/comments`, { body: input.body });
  return {
    ok: true,
    comment: {
      id: String(comment.node_id),
      body: comment.body,
      createdAt: comment.created_at,
      author: { login: comment.user?.login || "" }
    }
  };
}
