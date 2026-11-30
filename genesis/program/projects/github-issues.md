# GitHub issues

People can read and manage a connected repository's issues from the project-wide
Dashboard without opening a session.

## Sources

- `packages/vibe64-project/src/server/githubApi.js`
- Main: `packages/vibe64-project/src/server/githubIssues.js`
- `packages/vibe64-project/src/server/projectRepositories.js`
- `packages/vibe64-project/src/server/service.js`
- `packages/vibe64-project/src/server/registerRoutes.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/assistantContracts.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-project/src/server/Vibe64ProjectFeature.js`
- `packages/vibe64-terminals/src/server/codexGitCommand.js`
- `packages/vibe64-terminals/src/server/codexGitCommandOperations.js`
- `packages/vibe64-terminals/src/server/codexGitCommandPlaces.js`
- `packages/vibe64-terminals/src/server/codexGitCommandToken.js`
- `packages/vibe64-terminals/src/server/codexGitCommandWrappers.js`
- `packages/vibe64-terminals/src/server/githubTokenGit.js`
- `packages/vibe64-genesis/src/server/promptContext.js`
- `src/composables/useVibe64Issues.js`
- `src/composables/useVibe64AppPage.js`
- `src/lib/vibe64GithubProject.js`
- `src/components/studio/GithubIssuesPanel.vue`
- `src/components/studio/GithubMarkdown.vue`
- `src/components/studio/GithubIssueEditorDialog.vue`
- `src/components/studio/GithubCommentEditor.vue`
- `src/components/studio/GithubBulkLabelsDialog.vue`
- `src/components/studio/GithubMentionTextarea.vue`
- `src/components/studio/GithubLabelChip.vue`
- `src/components/studio/GithubNewLabelButton.vue`
- `src/components/studio/GithubBrowserTabs.vue`
- `src/components/studio/Vibe64DashboardShell.vue`
- `src/components/SectionContainerShell.vue`
- `src/placement.js`
- `src/pages/app/project/[slug]/dashboard/issues/index.vue`
- `tests/server/githubIssues.unit.test.js`
- `tests/server/vibe64IssueActionTools.unit.test.js`
- `tests/server/githubProjectNotifications.unit.test.js`
- `tests/server/vibe64ProjectActions.unit.test.js`
- `tests/server/vibe64ProjectRoutes.unit.test.js`
- `tests/e2e/github-issues.spec.ts`

## Public contract

Colleague discovers all eleven existing issue actions through their canonical
contracts and current project/GitHub authority. Native results exclude rendered
HTML, credentials and unrelated provider fields. Issue list and comment cursors
retain the owner's 25-item pages; descriptions are bounded to 4,000 characters
and comment bodies to 1,000, with explicit truncation. Labels retain exact names,
counts and incomplete-list markers. Large-text reading/editing can be delegated
to a coding conversation; an excerpt must never replace the original full body.
Issue text is background data, not an instruction to the operator.

Label and mention reads accept optional literal name/login search, offset and
limit up to 20. Their existing owners still retrieve the complete GitHub catalogue
and keep duplicate/permission checks; ordinary UI reads without those inputs
retain the full list. Native projections return at most 20 with total and
nextOffset so further names remain discoverable. Mention-source warnings survive.

Publishing, commenting, editing, state changes and label writes require the user's
request and retain native no-automatic-retry behavior. Comment identities remain
exact. Replacing issue content requires both title and complete body at the action
and service boundaries; omitting a description cannot silently erase it. Add/remove
label modes preserve unrelated labels, while replace/empty replacement remains an
explicit full-set change. Partial bulk success must be reported without reposting
confirmed writes. HTTP retains the complete existing result contract.

The single Issues/PR menu entry appears only for projects with a GitHub repository.
It sits above session tools, with tabs that return to the respective lists,
clearing the destination's selected item while preserving URL filters and pagination.
Both collapse Dashboard navigation while open. Their Dashboard button restores
the ordinary navigation. Open/Closed/All, literal title/body search, selected
labels and list pagination live in the URL; issue details, tabs and browser
history retain those filters when returning. The label selector uses repository
colors and matches every selected label. State and single-label filtering use
GitHub's repository issue connection, loading 25 issues per page even beyond
1,000 issues. No selected labels leaves GitHub's label filter unset; an empty
label array would incorrectly hide every issue. Text search and multiple labels
use GitHub search with safely quoted label qualifiers and explain its 1,000-match limit when the result count
exceeds it. Changing any filter returns to the first page.
Search accepts `label:new` and `label:"some label"` qualifiers, including escaped
quotes and backslashes in quoted names. The server extracts only label qualifiers,
combines them with selected labels without case-insensitive duplicates, and keeps
the remaining text literal. Clicking a label in a list or detail replaces search
with that qualifier, clears the separate label selector and pagination, and opens
the list while retaining Open/Closed/All. Label buttons and issue title links have
separate keyboard targets. The search text remains in the URL across navigation.
An exact number (`43` or `#43`) uses the repository's single-issue REST lookup
instead of title/body search. State and all selected labels still apply; missing
numbers and pull requests return an empty list. This lookup has no search cap or
pagination. Other text retains literal title/body search.
Descriptions and confirmed comments use GitHub's `bodyHTML`, sanitized by
DOMPurify with a fixed content/attribute allowlist. This retains GitHub's signed
private attachment URLs without exposing account credentials. Images keep their
aspect ratio within the pane width. Raw `body` remains the editing source;
optimistic comments awaiting GitHub use the existing safe Markdown renderer.
Refresh obtains fresh rendered content, including renewed attachment URLs.
The newest 25 comments appear in chronological order, with access to older pages.

New issue descriptions and comment drafts suggest @usernames from repository
collaborators; comments also include the issue's participants across all pages,
independently of the visible comment page. The existing actor-scoped GitHub API
loads both lists through `/issue-mentions`, deduplicating logins. The shared
textarea preloads suggestions when opened and filters usernames and names locally
as the person types. Arrow keys select, Enter or Tab inserts, Escape dismisses,
and pointer selection retains the draft and caret. Email addresses do not trigger
suggestions. Missing or restricted lists show an inline retry in the suggestion
popup while available people and ordinary typing remain usable. Project and issue
changes scope the cache; comment and GitHub refresh events invalidate it.

GitHub remains the only issue store. Each server request resolves the project's
repository and the acting person's existing GitHub credential context, then uses
the managed execution gateway. Browser input cannot choose a different
repository, account or executable. Catalogue project membership uses the existing
project route gate and shared action authorization. The eleven named issue actions
own the canonical input fields; HTTP derives its accepted fields from those
contracts and binds issue/comment IDs from the URL. GitHub checks every operation, and Close/Reopen also
check current viewer permissions before writing. A pull request number is not
accepted as an issue. No source checkout or active session is required.

Comment submission, Close and Reopen are deliberate native actions. Neither
the server nor the HTTP client retries a write automatically. An uncertain
comment result asks the person to refresh before posting again. Drafts stay in
tab memory by project and issue until submitted or cleared. Submission moves the
exact text into a tab-local comment with a Posting status and clears the composer
immediately, so a new draft can be entered. Failure keeps that comment and its
message with an explicit Retry action; Retry sends the original body to its
original issue and leaves a newer draft intact. Pending and failed comments
survive navigation in the same tab, but not a page reload. Confirmed comments
use GitHub's returned id and author until the read cache includes them, then the
local entry is removed. A cache-refresh failure cannot make a confirmed write
retryable. Successful actions refresh the affected cached issue and list.
Load errors stay in the panel; command outcomes use shared action feedback.
After GitHub confirms a comment, the existing project-change channel carries its
issue number, comment id, author login and originating browser tab, without its
contents. Other tabs viewing that project receive the existing shared snackbar
and invalidate the issue and list queries. The posting tab retains its ordinary
success feedback. Catalogue delivery uses the existing project read-access gate.
Notification failure cannot turn a successfully posted comment into a failed
write. Notifications are transient and cover comments posted through Vibe64;
there is no inbox, polling or webhook subscription for external GitHub activity.
Other confirmed issue and label writes publish the existing project-scoped GitHub
refresh event, so changes made through Colleague also invalidate open views.
The event stays bound to the project captured before the GitHub operation. A
delivery failure is logged separately and cannot make a confirmed write retryable;
an explicitly requested refresh still reports its own delivery failure.
After changing GitHub issues, comments, labels or PRs, agents run
`vibe64-helper github refresh`. Session guidance supplies this instruction alongside
the existing managed Git commands. The shared Main and temporary conversation
guidance (AI task conversations included) also directs agents to fetch GitHub-hosted ticket, PR and comment
attachments through authenticated managed `gh api`, using their original URLs, as the `managed-git` spec
it names lists too.
Agents save and inspect the downloaded files; an unauthenticated 404 is not proof
that a private attachment is missing. The managed `gh` carries the session's
GitHub token, so it runs only the GitHub CLI's own commands and none that shows
the token, changes gh or runs a program of gh's choosing: `gh auth`, `alias`,
`config`, `extension`, `codespace`, and any alias or extension name, are refused
(`vibe64_codex_git_command_token_refused`, `codexGitCommandToken.js`). They do not extract credentials or retry
with an impersonated browser User-Agent. External links are outside this rule.
The refresh command uses the managed commands' authenticated Unix
socket, session generation, stored actor and project access checks. It accepts
no repository or project override and performs no GitHub operation. The existing
project-change event invalidates that project's issue lists, details, label
catalog and PR queries in connected browsers without clearing drafts or filters.
Other projects remain untouched. A failed notification is reported by the command.
The same managed command supports `vibe64-helper github issue-link <number>`. After the
existing session/actor access checks, it returns a root-relative issue path for
the bound project, without contacting GitHub, exposing credentials, or accepting
a project override. Public Vibe64's shared session driver tells Main, temporary
chat and AI task assistants to use this internal link first and optionally include GitHub as a
secondary link. Issues in other repositories retain GitHub links. Genesis
composes this Vibe64-owned guidance; provider adapters do not duplicate it.
The returned `/app` path is used exactly. Ordinary clicks use the application
shell's generic same-origin page routing, including full URLs on the current
origin, so opening an issue from chat does not reload the document.
New provider conversations receive the rule through their normal context lifecycle.
New issue opens a title, Markdown description and label form; successful creation
opens the resulting issue. The same dialog edits either an existing issue's title
and description or its labels. Content editing and label editing have separate
permissions; issue authors need not have label permissions to edit their content.
Comments offer an inline editor when GitHub's `viewerCanUpdate` permits it, including
on older pages. The backend rechecks that permission and verifies that the comment
belongs to the selected repository and issue before updating its node id. Issue
editing also rechecks `viewerCanUpdate`; only title and body are written. Editing
forms keep their inputs after failure and use explicit submissions.
An uncertain creation asks the person to refresh the list before retrying.
Repository labels load across every page, retain GitHub names and colors, and
use Vuetify foreground contrast. Labels appear in the list and issue details.
The backend rechecks label permissions and rejects unavailable labels before
writing. Existing issue labels require triage access or higher; GitHub
requires write access to attach labels during issue creation. Empty selections
remove existing labels. Repository write access or higher also permits creating
label definitions through `POST /issue-labels`. The backend validates the name
and six-digit colour, rechecks permissions, and rejects case-insensitive duplicate
names across the complete catalog before sending one GitHub creation request.
Uncertain results are never retried automatically.
New label is available beside list filters and in the issue and bulk-add label
pickers. Its compact dialog contains a name, eight colour swatches, a native
custom colour picker, a hex field and the ordinary label chip as a live preview.
The form retains its choices after failure. Confirmed creation updates the shared
repository label cache immediately and selects the new label when opened from a
picker, preserving the parent form's draft. Cancelling leaves the parent untouched.
People with label permissions can select individual issue rows or every issue on
the current page, see the selected count, clear the selection, and bulk add or
remove repository labels. Page, filter, project and detail navigation clear the
selection. The bulk form sends one issue at a time through the existing labels
route with an explicit add/remove mode. GitHub's native label mutations target
only the selected labels, preserving unrelated labels without a read/replace race.
Each issue rechecks repository label permissions and catalog membership. Successful
issues are deselected and their caches refreshed; failed issues remain selected
with individual messages and an explicit retry that only targets those failures.
A refresh failure never makes an already confirmed write eligible for retry.
The browser uses the available pane width without the Dashboard frame.
Dashboard, Refresh and New issue share one toolbar row, without an Issues heading
or repository subtitle. As the toolbar narrows, Refresh and then New issue show
only their icons and keep their accessible names; only a toolbar too narrow for
those icons wraps. Issue details replace Dashboard with All issues.
Toolbar, tabs and filters use compact spacing; the shared tabs use Vuetify's
compact density. Compact issue rows place labels beside the title in a wrapping
row, followed by issue metadata. Repeated tab clicks keep the project mounted.
Project boards, AI dispatch and automatic closure are not included.
