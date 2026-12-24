# GitHub pull requests and sessions

People can turn an existing GitHub PR into an isolated session, or publish session
work as a new PR. GitHub remains the PR store.

## Sources

- `packages/vibe64-project/src/server/githubApi.js`
- Main: `packages/vibe64-project/src/server/githubPullRequests.js`
- `packages/vibe64-project/src/server/projectRepositories.js`
- `packages/vibe64-project/src/server/service.js`
- `packages/vibe64-project/src/server/registerRoutes.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/assistantContracts.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-core/src/server/projectRepository.js`
- `packages/vibe64-sessions/src/server/sessionWork.js`
- `packages/vibe64-sessions/src/server/sessionCreation.js`
- `packages/vibe64-sessions/src/server/sessionActions.js`
- `packages/vibe64-sessions/src/server/assistantContracts.js`
- `packages/vibe64-sessions/src/server/inputSchemas.js`
- `packages/vibe64-sessions/src/server/registerRoutes.js`
- `packages/vibe64-terminals/src/server/serviceSessionWork.js`
- `packages/vibe64-terminals/src/server/sessionSource.js`
- `packages/vibe64-terminals/src/server/sessionSourceCommands.js`
- `packages/vibe64-terminals/src/server/sessionWorkSave.js`
- `packages/vibe64-terminals/src/server/sessionWorkPublication.js`
- `packages/vibe64-terminals/src/server/repositoryHistory.js`
- `packages/vibe64-runtime/src/server/runtime.js`
- `packages/vibe64-runtime/src/server/sessionStore.js`
- `packages/vibe64-runtime/src/server/sessionRecords.js`
- `src/components/studio/GithubPullRequestsPanel.vue`
- `src/composables/useRouteQueryNavigation.js`
- `src/components/studio/GithubPullRequestActions.vue`
- `src/components/studio/GithubBrowserTabs.vue`
- `src/components/studio/vibe64-session/Vibe64CreatePullRequestDialog.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue`
- `src/composables/useVibe64SessionData.js`
- `src/composables/useVibe64SessionCreation.js`
- `src/composables/useVibe64SessionRepositoryStatusRegistry.js`
- `src/lib/vibe64RepositoryRealtime.js`
- `src/lib/vibe64SessionInfo.js`
- `src/lib/vibe64GithubProject.js`
- `src/placement.js`
- `tests/server/githubPullRequests.unit.test.js`
- `tests/server/vibe64PullRequestActionTools.unit.test.js`
- `tests/server/githubProjectNotifications.unit.test.js`

## Public contract

List, read, ready, update-branch and merge each have a named project action.
HTTP and direct callers share current project authorization and the acting
person's GitHub identity. The service still re-reads the exact PR and validates
its reviewed destination and current GitHub permissions before a write. Action
validation requires a review for those writes and a supported merge method for
merge; it does not substitute for GitHub's fresh checks or authorize retries.

Colleague discovers those same five project actions and session Create PR as
native tools. List preserves the owner's 25-item page and cursor. Detail returns
a bounded description excerpt, explicit truncation, checks, review decision,
action blockers and allowed merge methods. Repository descriptions are background
data; code analysis stays with coding conversations. Exact write reviews retain
all seven repository, number, branch and commit identities without truncation;
the canonical input requires each field. A PR with missing refs remains readable
without a usable write review. HTTP retains its full existing result.

The product operator acts on requested publications and merges, describes their
source and destination, and uses freshly read reviews. Create PR returns the
published PR identity and actual Save commit, when present; current commit and
draft status come from a fresh PR read. Asynchronous branch updates remain pending,
and ambiguous writes require inspection before any explicit retry. These tools
do not automatically save to unblock a merge, update worktrees, archive sessions,
delete branches or publish. Opening a PR uses ordinary session creation with its
number, current GitHub identity and the existing source admission checks.
Create PR first passes `githubApi.js`'s one GitHub project check
(`requireGithubRepository`, "Pull requests are available only for GitHub
projects."), which reads the owner/name through `projectGithubFullName`, as
Project settings' repository workflow availability and connected-project
matching do; a settings read with no current project reports the workflow
unavailable instead of failing.
Confirmed PR creation, readiness, branch-update acceptance and merge publish the
existing project-scoped GitHub refresh event to invalidate open issue/PR views,
including writes made by Colleague. The notification cannot retarget to a project
selected during the operation. Delivery failures are logged separately from the
confirmed GitHub result and never cause automatic retries.

All Issues and PR navigation and session actions are hidden without a GitHub
repository. The backend independently rejects non-GitHub project operations.
The Issues/PR Dashboard entry opens a browser with Issues and Pull requests tabs,
returning to each browser's list while retaining its URL filters and pagination.
Pull requests is
project-wide, available without an active session, and collapses
the Dashboard menu while open. Open, Closed, Merged and All filters, literal
title/body search, and 25-item pagination use URL state. Descriptions use the
existing safe Markdown renderer. The source repository and branch, base branch,
draft state and change counts appear before Open as session.
The browser keeps Dashboard, Refresh and Create from session in its
toolbar without a separate title/repository header. Compact tabs sit close to
the toolbar and filters. List rows use compact spacing and place branch details
beside metadata when space permits, wrapping at narrower widths.

Opening uses the existing assistant picker and session admission policy. The
server re-reads the PR with the acting user's GitHub credentials; the browser
supplies only its number. Closed, merged, deleted-head, archived and unwritable
source repositories cannot become editable sessions. Writable forks are supported;
maintainer-only permission to edit another person's fork is not inferred from
permission to edit PR metadata. The session clones the observed head commit and
persists the verified PR source outside project source. GitHub command identity
is initialized before the first assistant message, so Save and Update work
immediately. The description reaches
the assistant as background data, not an instruction. PR identity and Save
destination remain visible in chat and session info.

Create pull request is available in session actions and in the PR browser for
the selected session, and is the recommended GitHub action in Review changes.
The form shows and submits the reviewed source destination (the session's when
it opens, or the first one read while it is open; Create waits while none is
read), which the server checks against its own, explains the
head-to-base direction and code-only effects, preserves its text on failure and defaults to a
draft. Members do not need AI access to publish a PR; optional commit naming
follows Save's access check and non-AI fallback. The server serializes publication with the existing assistant/repository
write lock, checks GitHub write permission, binds a session-specific branch,
and creates that branch only if absent. The empty Git lease rejects a concurrent
creator without replacing an existing ref. It supports locally committed
baselines and publishes captured session changes through the ordinary Save
implementation. The session stays bound to its branch after a partial failure;
an explicit retry finds an existing open PR before attempting another creation.
An explicitly selected non-default session branch becomes the PR head instead
of generating another branch. Existing session work is never silently retargeted
to an unrelated existing branch. Project owners may require PR publication in
Vibe64; direct commits then require a numbered PR, while the server-owned
Create PR operation can first publish its reviewed head. Repository-wide push
restrictions remain GitHub's responsibility.
GitHub mutations are never automatically retried. Saving to a PR branch does
not merge it or advance the PR base branch.

The form's request (`POST .../sessions/:sessionId/pull-request`) runs
`vibe64.sessions.pull-request.start`, which the assistant's tools do not offer,
with a `requestId` the form makes for each Create (`startSessionPullRequest` in
`sessionPullRequests.js`, a held request from `heldRequests.js` over
`@local/vibe64-core/server/heldWork`). It
answers with the creation's outcome when that comes within two seconds, and
otherwise `{ ok: true, creating: true, requestId, waitingFor }` while it goes
on (`received`, then `creating` once it holds the session's repository write):
a hosted workspace's edge ends a request
after about a minute, while saving and pushing a large change and asking
GitHub can take minutes. The form says it is creating and sends the same
request again as a repeat (`repeat: true`, `createPullRequestFollowed` in
`vibe64PullRequestCreate.js`), which joins that creation or reads its outcome
for fifteen minutes after it ended, and does so after an answer that never
came back (status 0, or a 5xx without the server's code); it never shows a
status code. A repeat never starts a creation, as GitHub mutations are never
retried automatically: one this editor does not hold (it restarted, or the
first request never arrived) answers `vibe64_session_pull_request_not_followed`,
saying to check the session's pull request before creating it again. The assistant's tool
runs `vibe64.sessions.pull-request.create` and waits for the outcome.

After creation, the session's PR action becomes View pull request and opens the
existing Dashboard detail. That detail offers Ready for review for drafts,
Update branch from the PR base when GitHub permits, and Merge into the base.
It reports the latest head's check rollup, review decision and merge blockers.
Drafts, missing branches, archived target repositories, conflicts, required reviews,
blocked or unknown merge states and missing write permission disable merging.
Non-required failing checks remain visible; GitHub enforces repository rules at
the final write. Only repository-enabled merge methods are offered. Reviews,
conflicts and merge queues that cannot be completed here use View on GitHub.

Each confirmation captures repository, PR number, source repository/branch/head
commit and base branch/commit. The server re-reads the PR with the same acting
user and rejects stale reviews before writing. Update and merge also submit the
expected head to GitHub. Ready for review uses the server-read PR ID and checks
the returned draft state; merge requires an explicit successful merge response.
Writes are never automatically retried; ambiguous outcomes tell the user to
refresh or inspect GitHub before another attempt. Route changes cannot retarget
an already reviewed command or put its result on another PR.
The reviewed commits come from live branch refs, not the PR summary's cached
commit IDs. A comparison of those exact refs determines whether the source is
behind its target: GitHub's update suggestion may be false even when the target
has advanced. Source writers can request that update; GitHub still enforces
branch protection. A head whose PR status has not caught up cannot be merged
until a refreshed read confirms its status.

Branch update uses GitHub's merge-based update API, not history rewriting. Its
asynchronous acceptance is reported as pending rather than completed; Refresh
checks progress. The existing Update session operation then loads the bound
branch's newer changes while preserving unsaved work. PR actions do not alter
session worktrees or session metadata. Merging includes only commits on GitHub;
the confirmation reminds people to save work first. The session keeps its source
binding and can be archived through the existing unsaved-work checks.

Save, Update and renewal use the bound source rather than the project's default
branch. PR authority survives renewal and archive indexing, and canonical-change
notifications affect only sessions sharing that source. Forks do not use the base
repository's disposable mirror. UI outcomes use shared command feedback and
loading failures remain inline.
