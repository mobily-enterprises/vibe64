// GitHub rejects issue, comment and pull request bodies longer than this.
const GITHUB_BODY_MAX_LENGTH = 65536;

function githubProjectRepositoryName(project) {
  return project?.githubRepository?.fullName || project?.repository?.github?.fullName || "";
}

function githubProjectAvailable(project) {
  return Boolean(githubProjectRepositoryName(project)) && project?.repositoryMode !== "managed_git";
}

// A project whose repository has branches: GitHub, or Vibe64's own Git; a local folder has none.
function projectRepositoryHasBranches(project) {
  return ["github", "managed_git"].includes(project?.repositoryMode || project?.repository?.mode);
}

// The project's GitHub API paths sit beside its scoped issues path.
function githubIssuesSiblingPath(issuesPath, name) {
  return issuesPath.replace(/\/issues$/u, `/${name}`);
}

function githubIssueLabelsPath(issuesPath) {
  return githubIssuesSiblingPath(issuesPath, "issue-labels");
}

function githubIssueMentionsPath(issuesPath) {
  return githubIssuesSiblingPath(issuesPath, "issue-mentions");
}

// The open view of one issue, with its comments.
function invalidateGithubIssueQuery(queryClient, issuePath) {
  return queryClient.invalidateQueries({ queryKey: ["vibe64.issue", issuePath] });
}

// The issue lists and mention suggestions that show any issue of basePath.
function invalidateGithubIssueListQueries(queryClient, basePath) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ["vibe64.issues", basePath] }),
    queryClient.invalidateQueries({ queryKey: ["vibe64.issueMentions", githubIssueMentionsPath(basePath)] })
  ]);
}

function invalidateGithubIssueQueries(queryClient, basePath, issuePath) {
  return Promise.all([
    invalidateGithubIssueQuery(queryClient, issuePath),
    invalidateGithubIssueListQueries(queryClient, basePath)
  ]);
}

// A GitHub refresh for the project: every GitHub list and item view rereads.
function invalidateGithubProjectQueries(queryClient, issuesPath) {
  const labelsPath = githubIssueLabelsPath(issuesPath);
  const mentionsPath = githubIssueMentionsPath(issuesPath);
  const prsPath = githubIssuesSiblingPath(issuesPath, "pull-requests");
  return queryClient.invalidateQueries({
    predicate: ({ queryKey }) => {
      if (!Array.isArray(queryKey)) return false;
      const [resource, path] = queryKey;
      return (resource === "vibe64.issues" && path === issuesPath) ||
        (resource === "vibe64.issue" && path?.startsWith(`${issuesPath}/`)) ||
        (resource === "vibe64.issueLabels" && path === labelsPath) ||
        (resource === "vibe64.issueMentions" && path === mentionsPath) ||
        (["vibe64.pullRequests", "vibe64.pullRequest"].includes(resource) && path === prsPath);
    }
  });
}

export {
  GITHUB_BODY_MAX_LENGTH,
  githubIssueLabelsPath,
  githubIssueMentionsPath,
  githubProjectAvailable,
  githubProjectRepositoryName,
  invalidateGithubIssueListQueries,
  invalidateGithubIssueQuery,
  invalidateGithubIssueQueries,
  invalidateGithubProjectQueries,
  projectRepositoryHasBranches
};
