# Review and publish session work

The existing session repository-state projection reads the session's work
inspection, whose `unsaved` and `updateAvailable` include its connected copies
and the pins Save would move in the connections lock, so a session whose only
work is in a copy, or is a pin, shows unsaved work. It reads the session's own
repository, its copies and the pin plan at the same time
(`inspectSessionWorkToSave`): each repository is read by its own process, so
the answer waits for the slowest read, not their sum. Reads that overlap share
one (`inspectSessionWork` in `@local/vibe64-sessions`' `sessionWork.js`, keyed by
the session's source and saved commits), and a read through the work action
(`vibe64.sessions.work.inspect`: every open page's, on each session change, and
Colleague's tool) also takes one that ended under 2 seconds ago; Save, a fix's
check and the host's callers read the files as they are now. A pin move is a change:
`sessionWorkChanges` (`@local/vibe64-terminals/shared/sessionWorkChanges`) is
the one count of a session's changes, the session's own changed files, each
copy's (`changedPathCount`) and each pin in `pinsToRecord`, and the one way to
say them (`1 change: the pin of <repository> from <commit> to <commit> in
vibe64.connections.lock.json`, `from none` before a first pin). The session
tab's label and hover text, the archive warning, Save's title and review, the
Changes page (`vibe64RepositoryStatusText.js`: its title, detail, empty state and
Review changes colour), Colleague's work tool (`changeCount`, `changes`) and
`vibe64-helper session status` (`repository.pinsToRecord` and `pinMoves`, from
the same `planCopyPins` plan Save uses) all read it, so none says "0 changes"
while Save would move a pin (`tests/server/sessionWorkChanges.unit.test.js`,
`tests/client/vibe64SessionWorkChanges.vitest.js`). Running operations and
failed/unknown inspections keep their existing precedence. The temporary action terminal
retains viewed completed details only when status, stage or output remains.

A session tab shows the projection's **All work is saved** tick in the success
colour only while that tab reports no assistant work. During its existing
`agentThinking` state, the same one that pulses the tab's dot, the tick uses the
theme's disabled grey and its label says the work was saved at the last check
while the assistant is still working, because the turn can still change source.
The projection, other states' colours and the archive warning are unchanged.

While a repository AI task (Fix Save, Fix Update) runs, the work inspection
carries `repositoryAiTask` (its title and the `vibe64_ai_task_active` refusal's
own words, from `runningRepositoryAiTask()`, which that refusal also uses), and
the tab shows **Being fixed with AI** (`fixing`) instead of needing help, after
a running Save or Update and before a stored failure. Save and Update are held
with that reason as their hint. The AI task host re-reads the session's work
when such a task starts or ends.

While a pass run is open in the session, as Genesis's status says it
(`createSessionPassRunOpen` in `masterPassRecord.js`, read through the injected
`passRunOpen`, Terminals' `sessionPassRunOpen` in `serviceSessionRecords.js`:
`genesis pass status` with no pass, asked only when the session keeps a pass
state folder; only Main chat runs passes), the AI's own `saveSessionWork` and
`updateSessionWork` (`requestedByAgent`) refuse with `vibe64_pass_run_open`
(`refuseDuringPassRun` in `sessionResults.js`): the run's steps keep commit ids
a Save or Update would rewrite. The refusal names the pass and says what
happens at its finish, from Main chat's Automatically save changes switch: with
it on, Vibe64 saves its work then; with it off, the person saves it with Save.
The AI's Save and Update answers are both `held`, telling it not to run them
again, and pass the refusal's own words through (`agentSessionSave.js`,
`agentSessionUpdate.js`). Automatic save waits too (`automaticSaveWait.js`,
whose `pass-run` wait comes first, read with the routing's own pass runs). The
person's own Save and Update are theirs to choose and never held: a run Stop
left open would otherwise hold them for good. Vibe64's own save after a pass's
finish (`assistantRoutingPlanFinish.js` `finishPass`, then `saveFinished`) runs
once Genesis has closed the run, so nothing holds it, and a queue's next pass
starts only once that save saved it (with Automatically save changes off, or a
save that didn't run or waited, the chat says the next pass doesn't start).

**Repository needs help** comes from one shared reading of the stored Save and
Update records, `sessionWorkProblem()` in the terminals package's shared code: a
failed Save (other than a required Update) or a failed Update, the later one
when both failed. It returns that operation's own recorded message and a next
step naming the existing controls (Review resolved conflicts for a reviewable
Update conflict, Create draft PR for a required PR, otherwise Fix it with AI or
trying again). The projection carries both, so the tab icon's tooltip, the tab's
accessible name and its info's **Why** and **Next** facts show them on desktop
and touch screens. For the selected session the info also offers **Show Update
notice** or **Show Save notice**, which brings back a dismissed notice in chat;
the Save header's hint repeats the notice's "needs attention" reason. The header
button is never inert while Save and Update cannot act (`saveWorkButtonPress()`):
it stays reachable, dimmed with `aria-disabled`, and a press shows the reason
(`saveWorkTitle`) in a tooltip beside it for six seconds, since a disabled button
takes no tap, hover or focus. The notice's **Review resolved conflicts** and
**Create draft PR** wait for the same reasons (and during a session renewal),
with the reason as text beside them (`saveWorkNoticeHeldReason()`). A stored
failure the notice mirrored leaves it once the record is no longer failed. The
same reading feeds the session assistant's `vibe64-helper session status`
(`repository`) and Colleague's work tool (`repositoryProblem`), so neither has
to guess. The failure does not disable Save: Save stays unavailable only when
there is nothing to save. A Save that starts and then finds nothing to save is
not a failure: it records a ready `save-no-changes` note (code
`vibe64_session_save_no_changes`, no `error`), so no tab flags it, and the view
shows the server's words as a note, as it does for the same refusal before Save
starts; callers such as automatic save and `vibe64-helper session save` still
receive the refusal.

For Genesis projects with declared generated artifacts, Save and Update
regenerate them on the proposed tree (`regenerateDerivedArtifactTree`). Genesis
never stops either operation: when regeneration fails, for example over a Stack
missing an operation contract, the tree keeps the artifacts it came with, the
result carries `derivedArtifactsKept` with Genesis's code and message, the
activity records a `derived-artifacts-kept` progress note and the server logs
`vibe64.session_work.derived_artifacts_kept`. Source is never silently migrated;
the next Save or Update after a repair regenerates the artifacts.

Successful Save completion clears the current task's diagnostic code, including
an earlier optional naming failure. Progress history retains the fallback notice;
the verified publication result owns the final outcome. Publication failures keep
their own diagnostic, and cache-maintenance warnings remain separately recorded.

People can deliberately publish the complete current session work to the
project's configured source authority without asking the coding agent to run
Git commands.

## Sources

- `src/components/studio/Vibe64DashboardShell.vue`

- `packages/vibe64-execution/src/server/gitTurnCheckpoint.js`
- `packages/vibe64-execution/src/server/gitUpkeep.js`
- `packages/vibe64-execution/src/server/repositoryStorage.js`
- `packages/vibe64-execution/src/server/env/gitRepositoryConfigCheck.js`
- `packages/vibe64-execution/src/server/env/gitRepositoryReadsKept.js`
- `packages/vibe64-terminals/src/server/sessionRepositoryUpkeep.js`

- `packages/vibe64-core/src/server/projectRepository.js`
- `packages/vibe64-project/src/server/repositoryBranches.js`
- `packages/vibe64-project/src/server/repositoryBranchCompare.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-project/src/server/registerRoutes.js`
- `packages/vibe64-terminals/src/server/sessionTurnCheckpoint.js`
- `src/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue`
- `src/components/studio/ProjectSettingsPanel.vue`
- `packages/vibe64-runtime/src/server/sessionStore.js`
- `packages/vibe64-runtime/src/server/sessionRecords.js`
- `packages/vibe64-runtime/src/server/agentWriteLock.js`
- `packages/vibe64-terminals/src/server/serviceSessionWork.js`
- `packages/vibe64-terminals/src/server/sessionPassRecords.js`
- `packages/vibe64-terminals/src/server/sessionAuthorityMove.js`
- `packages/vibe64-terminals/src/server/serviceSessionWorkInspection.js`
- `packages/vibe64-terminals/src/server/sessionSaveCommitMessage.js`
- `packages/vibe64-terminals/src/server/assistantHelperTurn.js`
- `packages/vibe64-terminals/src/server/sessionWorkOperationCommand.js`
- `packages/vibe64-terminals/src/server/sessionWorkOperations.js`
- Main: `packages/vibe64-terminals/src/server/sessionWorkSave.js`
- `packages/vibe64-terminals/src/server/sessionWorkInspection.js`
- `packages/vibe64-terminals/src/server/sessionWorkPublication.js`
- `packages/vibe64-terminals/src/server/sessionWorkSaveRecovery.js`
- `packages/vibe64-terminals/src/server/sessionGitCommandActor.js`
- `packages/vibe64-terminals/src/server/sessionWorkGit.js`
- `packages/vibe64-terminals/src/server/sessionWorktreeSwitch.js`
- `packages/vibe64-terminals/src/server/mainChatNote.js`
- `packages/vibe64-terminals/src/server/sessionWorkCommands.js`
- `packages/vibe64-terminals/src/server/githubTokenGit.js`
- `packages/vibe64-terminals/src/server/gitInvocation.js`
- `packages/vibe64-terminals/src/server/sessionWorkAuthority.js`
- `packages/vibe64-terminals/src/server/githubRemoteHeads.js`
- `packages/vibe64-terminals/src/server/sessionWorkUpdate.js`
- `packages/vibe64-terminals/src/server/sessionWorkUpdateRecovery.js`
- `packages/vibe64-terminals/src/shared/sessionWorkProblem.js`
- `packages/vibe64-terminals/src/shared/sessionWorkChanges.js`
- `packages/vibe64-terminals/src/server/agentSessionCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionStatus.js`
- `packages/vibe64-terminals/src/server/agentSessionCommandRun.js`
- `packages/vibe64-terminals/src/server/agentSessionUpdate.js`
- `packages/vibe64-terminals/src/server/agentSessionSave.js`
- `packages/vibe64-terminals/src/server/automaticSaveWait.js`
- `packages/vibe64-core/src/server/savedVersions.js`
- `tests/server/automaticSaveWait.unit.test.js`
- `tests/server/sessionMasterPassRunning.unit.test.js`
- `packages/vibe64-terminals/src/server/serviceHostSlots.js`
- `packages/vibe64-terminals/src/server/serviceCommandServices.js`
- `packages/vibe64-terminals/src/server/sessionConnectedCopies.js`
- `packages/vibe64-terminals/src/server/settledInOrder.js`
- `packages/vibe64-terminals/src/server/sessionConnectedRelease.js`
- `packages/vibe64-project/src/server/connectionsLock.js`
- `packages/vibe64-terminals/src/server/serviceSessionConnectedCopies.js`
- `packages/vibe64-terminals/src/server/sessionSource.js`
- `packages/vibe64-terminals/src/server/sessionSourceCommands.js`
- `packages/vibe64-project/src/server/localRepositoryRemote.js`
- `src/components/studio/repository/Vibe64LocalRemoteControls.vue`
- `src/components/studio/repository/Vibe64RepositoryWorkspace.vue`
- `packages/vibe64-sessions/src/server/sessionWork.js`
- `packages/vibe64-sessions/src/server/sessionWorkRecovery.js`
- `packages/vibe64-sessions/src/server/sessionRepositoryUpdates.js`
- `packages/vibe64-sessions/src/server/sessionWorkOperations.js`
- `packages/vibe64-sessions/src/server/repositoryUpdateProbe.js`
- `packages/vibe64-sessions/src/server/repositoryUpdates.js`
- `packages/vibe64-sessions/src/server/Vibe64SessionsFeature.js`
- `packages/vibe64-sessions/src/server/sessionActions.js`
- `packages/vibe64-sessions/src/server/inputSchemas.js`
- `packages/vibe64-sessions/src/server/assistantContracts.js`
- `src/components/studio/Vibe64TemporaryActionTerminal.vue`
- `src/components/studio/Vibe64TerminalSurface.vue`
- `src/composables/useVibe64TerminalMobileTakeover.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue`
- `src/composables/useVibe64AutopilotView.js`
- `src/composables/useVibe64ShortActionDismissals.js`
- `src/composables/useVibe64SessionSaveWork.js`
- `packages/vibe64-ai-tasks/src/server/kinds/save.js`
- `packages/vibe64-ai-tasks/src/server/kinds/update.js`
- `src/composables/useVibe64SessionPanel.js`
- `src/lib/vibe64SessionRepositoryWorkState.js`
- `src/lib/vibe64SessionSaveTarget.js`
- `src/components/studio/vibe64-session/Vibe64SessionSaveTarget.vue`
- `src/components/studio/vibe64-session/Vibe64SessionToolbar.vue`
- `src/composables/useVibe64SessionRepositoryStatusRegistry.js`
- `src/composables/useVibe64SessionRuntimeHost.js`

## Public contract

Save, Update, update checks, inspection and Save recovery reach each connected
copy (`sessionConnectedCopies.js`) through the same engine as the session's own
repository. `connectedCopyWork` presents the copy as a GitHub session of its
repository (`https://github.com/<owner>/<name>.git`) whose source is the copy,
whose branch is the repository's main and whose base and canonical commits are
the copy's record; its mirror is optional, so no mirror maintenance follows. Its
Git commands run as the session's recorded Git actor for that repository
(`connectedCopyActorSession`), recorded first on a write when the session has none.
The terminals service supplies those commands, the commit records and workspace
preparation's connected step from `serviceSessionConnectedCopies.js`.

The update check (`checkSessionUpdates` in `serviceSessionWorkInspection.js`)
checks the session's own repository and every copy (`checkConnectedCopies`) at
the same time, under one hold of the project source lock: each fetches a
repository of its own in its own process, so the check waits for its slowest
fetch rather than their sum, and no Save starts between them.

Prepare (`prepareConnectedCopies`) clones each missing copy from the repository's
default branch with the person's GitHub credentials, through `--reference` to a
registered project's verified GitHub mirror of the same repository when one
exists, then repacks and removes the alternates so the copy depends on nothing
else (`cloneCanonicalSource`). It checks out `vibe64/<sessionId>`, removes the
cloned default branch like any new source and records the copy at once. It never
fetches, resets or replaces an existing copy, and refuses the project's own
repository, an unrecorded folder at the copy's path and a recorded copy whose
folder is missing. Before anything changes, `refuseChangedRepositories` refuses a
recorded copy whose folder the list now gives to another repository of the same
name (`vibe64_connected_copy_repository_changed`, naming its work) and drops the
record of one whose folder is gone. A copy no longer listed is removed only when
`copyWork` finds no work: no uncommitted file or stash, no commit on HEAD or any
branch that its canonical commit, remote branches or observed canonical refs
lack, and no unfinished rebase, merge, cherry-pick or revert. Each repository
adds one line to the preparation output.

Save (`saveConnectedCopies`) first runs the update check for every copy: a copy
behind its main refuses with `vibe64_session_save_update_required` (details
`connectedRepository` and `updateRequired`), even when it has no work. Then
`beforePush`, given the copies about to push, runs the session's own check
(`refuseBehindSessionSave`, and the pull-request rule) when the session's own
Save will run: its repository has work, or Project's `planCompositionPins` says
the connections lock would change, or a composition copy is about to push. So a
behind repository refuses before anything is pushed. Each copy with unsaved work is then saved in list order through the
ordinary message preparation and native Save, recorded with Core's
`recordSessionConnectedCopyCommits` and its prepared ref retired, before the
next copy. A push refused because the main moved becomes
the same Update-first refusal; any other failure also stops there, before the
session's own Save. Copies always publish straight to their main; there is no
pull-request path for them. After the copies push, the connected release
(`sessionConnectedRelease.js`, planned by `planConnectedSave` before the push and
run only by a Save that saves something) records the connections in the session's own source:
each composition copy's recorded main commit and its tree (`connectedCopyPins`)
go to Project's `recordCompositionPins`, which writes the tracked
`vibe64.connections.lock.json` (`connectionsLock.js`, schema
`vibe64.connections-lock.v1`, one `{ name, repository, commit, tree }` per
composition in list order; a composition without a copy keeps its earlier pin;
none left removes the file); then, with the managed command of the workspace
recipe's runtimes (`connectedSaveRunner` / `connectedSaveCommand`), Project's
`bumpConnectedDependencies` moves the project's manifests and lockfiles to newly
published versions of typed dependencies (its failure is a line, never a
refusal), and the Stack's Connected development Save entries run in order (a
failed one refuses with `vibe64_connected_save_step_failed`). The session's own
Save then commits all of it with its work. A failure after any copy pushed is
rethrown by `savedCopiesPending` with its own fields, the copies saved, a message
saying the project's main does not name them yet, and `retryable`; the next Save
has nothing to push and records them. When only copies have work and nothing
changed in the source, Save returns their results without saving the session's
own repository. Before the session's own Update, `restoreUnsavedConnectionsLock`
puts back a lock an unfinished Save left changed, so it never conflicts and the
session takes its main's pins. Creating a pull request runs
the same copy Save before pushing the session's own work to its branch; one
whose own repository would save nothing (its work is only in copies) is refused
(`vibe64_session_pull_request_no_own_work`), since the pull request would hold
no commit and the session would record none (23 Dec 2026: it once wrote an empty
canonical and base commit). `createSessionPullRequest` refuses it from
`inspectSessionWorkToSave`'s `ownSaves` before it links the session to the pull
request or pushes its branch, so the Save the refusal advises still goes to the
session's main (23 Dec 2026: refused only inside its Save, it had already linked
the session and pushed the branch, and that Save went to the proposal branch);
its Save refuses it again before any copy pushes. A session with no work at all
is refused there too, before it is linked, with its Save's answer
(`vibe64_session_save_no_changes`, from `inspectSessionWorkToSave`'s `unsaved`;
`refusePullRequestWithoutOwnWork`), with copies or without.

A session behind its main, its own repository or a copy, is told one message
(`newerSavedMessage` in `@local/vibe64-core/shared`, from `newerSavedFacts`):
how many newer saved versions, when the latest was saved, which session saved
them, how many files they change, then the fix, Update and then Save (*Main has 1
newer saved version (8:11 AM, from the Passes session, 2 files). Update this
session to take it in (your unsaved work stays), then Save.*). The update check
reports the branch and `incomingFileCount` with its incoming versions
(`sessionNewerSaved.js` in Terminals); Save's refusal carries the same facts in
`details.newerSaved`; the session's work answer carries its stored check's as
`newerSaved` while that check read the same gap. The server says the time as
how long ago, the page in the person's own clock (`src/lib/vibe64NewerSavedText.js`),
for the Save button and its hover text, Save's answer, the Changes page and the
session's tab; the AI's work tools give it as `newerSavedMessage`, and its Save
command, prompt and tool descriptions name Update, never a merge. Each finished
Save records the versions it made, its own and each copy's, with the saving
session's id, name and time (`recordSessionSave` in Sessions'
`sessionNewerSaved.js`) in Core's saved versions record
(`<projectRuntimeRoot>/saved-versions.json`, `savedVersions.js`), under the
project source lock and before other sessions hear of the Save; the check and
the refusal name each version's session from it, by its current name. A version
Save did not record, such as one saved outside Vibe64 or by Save recovery, and a
record that cannot be read name nobody: the message keeps its time and file
count, and Save and Update go on. The session is never guessed from commits.
Nothing else reads a session's commits from it: a pass's ledger judges each read
against the file as it was then, never walking commits (Direct chat's Pass
ledgers; until 24 Dec 2026 the deep-run gate counted this record's commits as a
session's own changes).
Sources: `tests/server/vibe64NewerSavedVersions.unit.test.js`,
`tests/server/vibe64SavedVersionsLedger.unit.test.js`,
`tests/server/vibe64SessionNewerSaved.unit.test.js` and
`tests/client/vibe64NewerSavedText.vitest.js`.

Genesis's derived artifacts belong to a copy only when the copy is itself a
Genesis project, with a Blueprint (`copyDerivedArtifactPaths`). A plain
repository's inspection, Save and Update treat every path as its own work and
regenerate nothing, so they never require a Genesis Stack.

Update (`updateConnectedCopies`) runs the native Update for each copy before the
session's own. A copy that fails, for example with `vibe64_session_update_conflict`,
stays unchanged and is reported with its line, while the other copies and the
session's own Update proceed. Sessions records the session's own result and
prepares the workspace, then fails the Update task with that copy's problem
(`connectedUpdateFailure` in `packages/vibe64-sessions/src/server/sessionWork.js`),
a conflict before any other failure, recording `connectedRepository`. A copy's
conflict carries the native conflict recovery with its paths named from the
session's source (`../connected/<name>/<path>`), its repository in
`connectedRepository`, and `conflictMessage` naming that repository, so **Review
resolved conflicts** and the **Fix Update** AI task run unchanged. Rerunning with
the `reviewedConflictId` passes that recovery, with its own paths, to that copy
only (`conflictReviewFor`); the session's own repository gets none. Work
inspection's repaired-failure check reads that copy's checkout instead of the
session's (`inspectSessionUpdateFailure` with `connectedRepository`). Each copy's
prepared update is reported as `connectedUpdate` progress on the Update task until
it is recorded; interrupted Update recovery first recovers that copy with the
native recovery (`recoverConnectedCopyUpdate`) and records it, then recovers the
session's own repository, which stays retryable when it had not started.

Interrupted Save recovery (`recoverConnectedCopySaves`) first records, from each
copy's prepared-ref evidence for that operation, the copies whose push landed but
was not recorded, skipping a copy the Save never pushed
(`vibe64_session_save_interrupted_retryable`), then recovers the session's own
repository. A Save of copies alone prepares nothing in the session's own
repository; when that recovery finds nothing and neither the session's own
repository nor any copy holds unsaved work, the Save is complete
(`copiesOnlySaveRecovered`) and is recorded as recovered without a commit of the
session's own.

The update probe reads each copy's main head with the session heads, grouped by
repository and branch, and rechecks a session when any of them moved; the check
records each copy's observed main. Work inspection includes every copy
(`inspectConnectedCopies`), each with the main commit and base it was measured
against (`canonicalCommit`, `baseCommit`), and `vibe64-helper session status --json`
(`readAgentSessionStatus`) lists them
under `repository.connected` with `name`, `path`, `behind` and `unsaved`, and
each pin Save would move under `repository.pinsToRecord` (`fullName`, `from`,
`commit`) with `repository.pinMoves`, the sentence naming them. Each
outer assistant turn's checkpoint is also taken in every copy. The AI's managed
`git` decides by the repository a command acts on, not its working directory
alone (`placeGitCommand` in `codexGitCommandPlaces.js`): its working directory
with each `-C`, `--git-dir`, `--work-tree` and the `GIT_DIR` and `GIT_WORK_TREE`
the wrapper forwards (a work tree named with no git folder works on the
repository Git finds from the working directory, which counts too), the
repository `init` or `clone` makes and the one `clone` reads, each resolved as
the operating system resolves it. A command wholly in
the source keeps the source's rules; one wholly in a recorded copy runs Git's
local commands there with no credential, confined to that copy, and commands
that reach the remote, and `gh`, are refused there
(`vibe64_codex_git_command_connected_remote`), because Save pushes each copy to
its main and Update brings in their main. Before, only the working directory was checked, so
`git -C ../connected/<name> push` from the source pushed a copy with the
session's token and `-C` or `--git-dir` reached any repository; a command now
naming two of the session's repositories is refused
(`vibe64_codex_git_command_place_mixed`). The session's temporary folder
(`sessionTempPath`, `v64s-<12 hex>` in the editor's TMPDIR, made by
`prepareSessionTempFolder` on the AI's first shell command and its TMPDIR, and
counted only as a real folder this account made) gets plain local Git: a command
that changes only that folder and reads at most the source or one copy runs with
an empty `credential.helper` at command scope (none of Git's credential
helpers), the shell's own GIT_AUTHOR_* and GIT_COMMITTER_*, no user key or
session metadata, `GIT_CEILING_DIRECTORIES` at the session's folder and the
folder that holds the temporary folder and, while it reads the source or a copy,
`GIT_OPTIONAL_LOCKS=0`. A `rev-parse` probe, run by the editor with
`gitTransport: "anonymous"` and `gitIdentity: "none"`, follows what Git itself finds there
(a `.git` file or `core.worktree`) and the local remotes push and fetch reach;
the probe's answer is reused (`codexGitProbeCache.js`) only while everything Git's
discovery reads for it is unchanged by identity and content: each folder from the
start's real path to the first ceiling with its `.git`, `HEAD`, `objects`, `refs`
and `commondir` (device, inode, owner, mode), and the repository's `HEAD`, `config`
and `config.worktree` content; a `.git` file or link, a `commondir`, a config
naming an include or options other than `-C` are probed every call (on 7 Dec 2026
each probe was a gateway run of about half a second), and a `GIT_DIR` the command
names is keyed by that repository's own `HEAD`, `config` and folders (one with a
`commondir` is probed every call); on a managed host a `-C` under `/tmp` is
keyed by the session's temporary folder, where the probe runs, never the
editor's own `/tmp`. A check that runs out of the command's budget
refuses it (`vibe64_codex_git_command_place_timed_out`) rather than placing it as
if Git found nothing. For push, fetch, pull and ls-remote, a repository keeping
legacy remote files (`remotes/<name>`, `branches/<name>`, which `remote -v` never
lists) is refused (`vibe64_codex_git_command_remote_legacy`), so is one whose
`remote -v` fails (`vibe64_codex_git_command_remotes_unreadable`), and a relative
remote URL is checked from the command's folder, the work tree's top level and
the git folder, wherever Git could resolve it. A repository the command names
that is no listed remote (a URL or a path) is also checked where Git's
`url.<base>.insteadOf`, and a push's `pushInsteadOf`, rewrite it, as `git config
-z --get-regexp` lists them with the command's own options (a listing that
fails is refused as unreadable). The probe and both listings run with the
shell's own `HOME` and `XDG_CONFIG_HOME`, which the wrapper sends, so they read
the global config (`~/.gitconfig`, `$XDG_CONFIG_HOME/git/config`) that real Git
in the shell reads, not the editor's: an assistant's shell has a home of its own,
which the AI writes; a relative one is refused as unreadable. On a managed host the `remote -v`
answer is reused (`codexGitRemotesCache.js`, about 400 ms a gateway run on
17 Dec 2026) only while everything Git reads for it is unchanged: the probe's key,
the environment the gateway gives that Git (`resolveVibe64CommandEnvironment`, its
own resolver: `HOME`, `XDG_CONFIG_HOME`, `PATH`, every `GIT_*`), the Git binary it
runs and the system and global config files that Git names (`git var`, run
through the gateway once per program and environment), by identity and content; never off a managed host, nor for a Git that is not a binary, an
environment naming `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`,
`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_PARAMETERS` or `GIT_COMMON_DIR`, any config
naming an include, or a config file that is a link, not a regular file, over
64 KiB or unreadable; the checks above run on a reused answer too;
a change to the source or a copy from the temporary folder is refused
(`vibe64_codex_git_command_place_mixed`), except in a linked worktree the
source or a copy made there with `git worktree add` (its Git folder that
repository's `.git/worktrees/<name>`, naming this work tree back), which is
that repository's own: a write touching nothing but it runs by that
repository's rules, as if run there (`ownLinkedWorktree`; Genesis's
`genesis break run` makes its copy so, refused on 23 and 26 Dec 2026); when Git
finds a work tree there that borrows a Git folder no worktree of it made (its
own through a `.git` file, or another worktree's), the refusal says so and
names a repository of its own (`git clone --shared --no-checkout`) instead of
advising `git -C` into the source, which would change the session's own index
(`borrowedRepositoryFailure`), and anything outside the session
(another session or project, a shared temporary folder) is refused with a
message naming the session's temporary folder
(`vibe64_codex_git_command_place_invalid`, or
`vibe64_codex_git_command_cwd_invalid` for the working directory). Archive,
renewal and a failed source's archive remove the temporary folder
(`removeSessionTempFolder`). Sources:
`tests/server/vibe64ConnectedCopies.unit.test.js`,
`tests/server/codexGitCommand.unit.test.js`,
`tests/server/codexGitCommandTemporaryFolder.unit.test.js`,
`tests/server/codexGitCommandPlaces.unit.test.js`,
`tests/server/codexGitWorktreeCopies.unit.test.js`,
`tests/server/codexGitProbeCache.unit.test.js`,
`tests/server/codexGitRemotesCache.unit.test.js`,
`tests/server/vibe64RepositoryUpdateProbe.unit.test.js`,
`tests/server/codexOuterTurnCheckpoint.unit.test.js`,
`tests/server/sessionTempFolder.unit.test.js`,
`tests/server/vibe64SessionWorktreeArchive.unit.test.js` and
`tests/server/agentSessionCommand.unit.test.js`.

Every Git command of the AI's that carries no token (below) runs as real Git in
the session, as the account its shell runs as. The session's `git` (the native client or the
Node wrapper, below; `codexGitCommandWrappers.js`) sends the command with
`runsLocally: true` and reads no stdin for it; the editor places it, applies the planned restart's
pause, and answers with a plan (`localGitPlan` in `codexGitCommandLocal.js`):
the Git binary (the host's Git runtime pack, else the editor's own PATH, never
the agent's, whose guard may refuse Git), the place's environment with
`GIT_TERMINAL_PROMPT=0`, and config appended after the shell's own
`GIT_CONFIG_COUNT` entries: `safe.directory` for the place, and in the source
and its copies the identity of the person who last spoke, as `user.*`,
`author.*` and `committer.*`, with the shell's GIT_AUTHOR_* and GIT_COMMITTER_*
unset. That identity (`createSessionGitIdentities` in
`codexGitCommandIdentity.js`) is the session's recorded Git actor's. Where each
person has their own account (user account mode) it is their own Git name and
email, read as them in their own account as Save reads it
(`commitAuthorOptions`), or else a stand-in from their Vibe64 account
(`fallbackGitIdentity`: `<user> via Vibe64`, committed by `Vibe64`), never the
repository's config or the editor account's, which the AI can write; a read
that fails stops the command. On a single account (one person, the AI running
as them) it is that account's own Git config as Git reads it in the
repository, as Save's is, and the stand-in only where it names nobody. One answer serves 30 seconds, and every identity
handed out is remembered in the session's `session_git_identities` record, which
the store keeps in the editor's private state (`trustedSessionRecords.js`),
before the command runs. The client then replaces itself with Git (`execve`;
the Node wrapper's `process.execve`, or where Node lacks it a child with the
same stdio whose exit code or signal it mirrors), with `GIT_EDITOR=:` when
stdin is no terminal (the Node wrapper asks with `tty.isatty(0)`: opening
`process.stdin` would leave a pipe it shares with the shell non-blocking, which
Git, replacing the wrapper, would keep: Node puts the flag back only when it
exits). An
earlier wrapper, which sends the command to run in the editor, is refused with
`vibe64_agent_control_unavailable`, saying to reconnect the assistant. Before,
the editor ran every command and the wrapper read all of stdin first, so a
program running Git with stdin an open pipe (Node's async `execFile`) hung for
ever. A push that carries the token refuses `--no-verify` and runs with
`-c core.hooksPath=` Vibe64's own hook folder after every option of the AI's
(`gitPushCheckHooks/pre-push`, which runs `gitPushCheck.js` with the editor's
Node): Git runs it on exactly what it is about to send, after every refspec and
option is resolved. It refuses (`vibe64_codex_git_command_push_identity_refused`)
a line it cannot read, and every commit it would send, however many, whose
author or committer is not among the remembered people, unless the remote
already has it (as the remote itself lists its branches and tags with the
push's credential, fetching any it lists that the repository lacks, never the
repository's own remote-tracking refs) or it is the session's base or
canonical commit or their history (what the editor made or took: the session's
start, Save, Update). Commits from before the check are judged the same way.
Git lists them with no replacement object or graft in effect. The refusal names
them and the `git commit --amend --no-edit --reset-author` rewrite. A hook that
cannot run stops the push before it starts.
Sources: `tests/server/codexGitCommandIdentity.unit.test.js` and
`tests/server/codexGitCommandToken.unit.test.js`.

The session's `git` is a small native program, so a call no longer pays Node's
start, about 100 ms of the 160 to 280 ms each managed call cost against 12 to
45 ms for plain Git (22 Dec 2026). `codexGitCommandClient.c`, plain C99 and
POSIX, does step for step what the Node wrapper does as `git`, with the same
texts and exit codes, and the wrapper tests run every `git` case against both
clients. The editor builds it with the host's `cc` from that source and a
header it generates from the Node wrapper's own constants (the environment
names it forwards, the timeouts, the control file and the refusals), so no list
is kept twice. The build's key is the SHA-256 of the source and the header, which
the program prints for `--vibe64-client-version`; each editor process builds a
key at most once, in a folder made for that build and removed after it, and
holds the program in memory. It never runs or takes a program it finds where
sessions may write (the attachments root): one a session left there would run
outside any session and reach every session as its git (review, 22 Dec 2026).
Each session's folder gets its own copy as `git`. A session's prepare never waits for
the build (5 s on a fresh machine, which once moved a fresh editor's Preview
start into a host's release check, 22 Dec 2026): its `git` is the Node
script until the native client is ready, then the native one. That later write
is the session's to stop: a session's final close (`removeCodexGitCommandSession`)
takes its git writes off (from then on none starts in the folder, and one under
way is waited for) before it removes the folder whole (`removeWrappers`), so a
native client written as the session is archived can neither race its removal
nor give the removed session its `git` back (CI, 23 Dec 2026: `ENOTEMPTY`
removing the folder; `tests/server/sessionControlServer.unit.test.js`). Where there is no `cc` or the
build fails, `git` stays the Node script and the editor logs `Managed git uses
the Node client: <reason>` once; `gh` and `vibe64-github` are always the Node
script (`buildCodexGitCommandClient`, `nativeGitClient` and `writeWrappers` in
`codexGitCommandWrappers.js`). Once connected, both clients wait for the
editor's answer at most the command's budget plus a margin (30 s and
`CODEX_GIT_COMMAND_CLIENT_MARGIN_MS`, 5 s, in `codexGitCommandOperations.js`),
then report `vibe64_codex_git_command_transport_lost` and exit 1, so a stuck
editor cannot hold a call; the editor's own budget is unchanged. The editor's
handling of a call has one deadline, that budget plus a second
(`STEP_DEADLINE_GRACE_MS` in `codexGitCommand.js`): a step still waiting then on
something another operation of the session's holds (the session record read,
the place check, the identity read and its record in the session's mutation
queue) answers `vibe64_codex_git_command_step_timed_out`, naming the step, logged
as `vibe64.codex_git_command.finished` with it as its stage and
`commandSubmitted: false`, and nothing of the call starts afterwards, so the
client says the command was not submitted instead of losing the answer
(`tests/server/managedGitStepDeadline.unit.test.js`). A command already
submitted ends at the gateway's own budget, as before. The editor's part costs
the same whatever the source's size: for a 2-file add or commit it runs no Git
of its own in the source, a copy or with `-C`, and one probe from a worktree in
the temporary folder, at 600 files as at 6,000
(`tests/server/managedGitLargeCommit.unit.test.js`). The editor reads
the session for each call fresh, with nothing cached: its 12 metadata values
under one readability check (`readMetadataValues` in vibe64-runtime's
`sessionRecords.js`, called by `readGitCommandSession` in `codexGitCommand.js`)
and its source descriptor, where each value used to make its own check. What
stays managed stays because of what it reads or whose it is: the probes
(`rev-parse` discovery, `remote -v`, `git var`, `config --list`) read repository
config the AI controls, where an `include.path` run in the editor could pull in
files only the editor may read and Git may run programs the config names, so
they run as managed executions in the session's sandbox, and are cached and off
a read's path; the reads that run as the person's account (their Git identity,
`gh auth token`) and the command that carries the token stay managed; and the
caller check, which proves the call comes from the session's own units, runs on
every call. `tooling/measure/managed-git-latency.mjs`, run inside a session,
times the managed `git` against plain Git, idle or under load, and the session
control's health route, which skips the caller check. Sources:
`tests/server/codexGitCommandWrapper.unit.test.js`,
`tests/server/codexGitCommandNativeClient.unit.test.js` and
`tests/server/codexGitCommandLocal.unit.test.js`.

In a GitHub session's source the AI's `git clone`, `fetch`, `ls-remote`,
`pull`, `push` and `remote`, unless the repository they name is a path on this
computer, and every `gh` command carry the session's GitHub token
(`commandRequiresGithubToken` in `codexGitCommandToken.js`); every other Git
command runs without it, as real Git in the session, so `git credential fill`, a submodule
`foreach`, an alias or an external `git-*` program no longer get it. The token
is in the command's environment, where every program it starts can read it,
so a command that carries it runs no program the AI chose. It refuses, with
`vibe64_codex_git_command_token_refused` and a message saying what to do
instead, before reading the token: `-c` config that names a program, weakens
TLS or undoes what it switches off; `--config-env` and `--exec-path=`;
`--upload-pack`/`-u`, `--receive-pack`, `--exec`, `clone --template` and
`clone -c`, signing (`--signed`, `-S`, `--verify-signatures`), merge strategies
that are not Git's own, and `--recurse-submodules`, Git's abbreviations
included; the program-naming variables the wrapper reports from the shell
(`CODEX_GIT_COMMAND_PROGRAM_ENV_NAMES`), which never reach a command with the
token; and gh's
`auth`, `alias`, `config`, `extension` and `codespace` and any name that is
not one of gh's own commands. What it then shares with Save's Git follows.

Every Git that carries a session's GitHub credential, the AI's and Save's,
Update's and work inspection's (`saveCommand` in `sessionWorkCommands.js`,
for the `github-token` and `github-https` transports), runs no program the
repository's own config names (`githubTokenGit.js`). Just before it, a
plain-Git read with no credential (`git config --list --includes
--show-scope`, with a Git command's own `-C` and `--git-dir`) refuses one
whose local or worktree config, or a file it includes, sets
`core.alternateRefsCommand`, a config-defined hook, or `http.sslVerify=false`,
`sslCAInfo`, `sslCAPath` or `curloptResolve`, and, unless the command is a
`fetch`, `push`, `ls-remote` or `remote` that only talks to GitHub, a filter,
merge or diff driver, `diff.external`, a Git LFS program or a non-builtin
`pull.twohead` or `pull.octopus`. A `pull`, a gh command and Save's operation,
which check out, merge and diff, get every refusal. Global and system config
belong to the person and the host and are not read. The refusal names the
setting, its file and the `git config --local`, `--worktree` or `--file`
command that removes it, and, for a Git LFS setting (`filter.lfs.*` or a Git
LFS program; `gitConfigEnv.js`'s `advice`), that Vibe64's own Git never runs
Git LFS, that Save, Update and Genesis refuse it, and what a project that needs
Git LFS does (`git lfs uninstall --local` when it does not use it; else move
its files out of LFS with `git lfs migrate export`, or work outside Vibe64): the AI's command returns
`vibe64_codex_git_command_token_refused`, Save's and Update's
`vibe64_session_work_git_config_refused`, before anything runs with the token.
The command then runs with `GITHUB_TOKEN_COMMAND_ENV`, which every Git it
starts inherits, Save's operation process included: command-scope
`core.hooksPath=/dev/null` (no hook, from `.git/hooks` or a configured folder),
`core.fsmonitor=false`, an empty `core.askPass`, signing (so Save's commits
are unsigned whatever the person's own config asks) and submodule recursion
off, `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` `:`, and `GIT_ALLOW_PROTOCOL=https`,
which overrides every protocol setting, so no ssh, local, `ext::` or
remote-helper program runs; the token transport's empty `credential.helper`
before Vibe64's own clears every other helper (`gitConfigEnv.js`, for every
`github-token` command). Save's commands without a credential, as in a local
project, run as before. Every other Git command of the editor's own on a
project's or session's repository (purpose `source` or `github`: Update, a
checkpoint and its one job, a session source's making, history, packaging's and
training's Git) runs with the same command-scope `core.hooksPath=/dev/null` and
`core.fsmonitor=false` (`editorGitProgramsOffEnv`, `gitEnv.js`), so a hook or an
fsmonitor an AI planted in the repository's `.git` never runs with what the
editor's command holds; an AI's own Git (purpose `codex`) still runs the
session's hooks. Those commands read no global Git config a session can write
(`editorGitGlobalConfigEnv`): on a managed host (its host profile names a
privileged helper) every session runs as the editor's own account, so its Git
reads none at all (`GIT_CONFIG_GLOBAL=/dev/null`) and a filter, driver, ssh
command, include or credential helper planted in the daemon's `~/.gitconfig`
or `$XDG_CONFIG_HOME/git/config` never runs inside Save, Update or a
checkpoint; what they need comes at command scope (the Git name and email,
`safe.directory`, the transport). On a person's own
computer they read a global config only root or the editor's account can
write, the person's own. Sources: `tests/server/codexGitCommandToken.unit.test.js`,
`tests/server/sessionWorkGitToken.unit.test.js`,
`tests/server/codexGitCommand.unit.test.js` and
`tests/server/editorGitProgramsOff.unit.test.js`.

Before each of those editor-purpose Git commands, wherever it runs, the editor
reads the repository it would work on, with no global or system config and
none of the session's credential: the gateway for its own `git`
(`refuseEditorGitRepositoryConfig` in `gitRepositoryConfigCheck.js`), the editor's
own process for a program that runs Git itself, Save's operation child and a
shell (`refuseEditorProgramGitRepositoryConfig`, called by `saveCommand` for
every transport), and the operation child again before each `git` it runs
(`sessionWorkLocalCommand.js`), since the session's AI can write its config
while the operation runs. The config read refuses a local or worktree setting
that names a program the command could run (a filter, merge or diff driver, a
config-defined hook, `core.alternateRefsCommand`, `core.worktree`, weakened TLS
and the rest of `gitConfigEnv.js`'s table, narrowed to what a local or a
network-only command reaches). The layout read (`gitRepositoryLayout.js`) asks
Git where it found the repository (`rev-parse --path-format=absolute --git-dir
--git-common-dir --is-bare-repository --show-toplevel`) and accepts only the
folder's own: its top folder's real `.git`, a linked work tree the repository
itself registered for that top folder (the editor's own `git worktree add`), or
a bare repository or Git folder the command runs inside, with the command's
folder inside the top folder. A `.git` file or link, a `commondir` or a
`core.worktree` the session writes, which would send the editor's Git to another
repository's refs or another folder's files, is refused with
`vibe64_command_git_repository_config_refused` (Save's and Update's
`vibe64_session_work_git_config_refused`), and a checkpoint with
`vibe64_checkpoint_git_folder_refused`. A command that names its own repository
(`--git-dir`, `--work-tree`, `--bare`, `GIT_DIR`, `GIT_WORK_TREE`) is the editor's
choice and is not read. Both reads start Git, so what they printed is kept
(`gitRepositoryReadsKept.js`) and used again only while nothing that decides it
has changed. Sources:
`tests/server/editorGitRepositoryLayout.unit.test.js`,
`tests/server/editorGitRepositoryReadsKept.unit.test.js` and
`tests/server/sessionWorkChildGit.unit.test.js`.

Native Save confirms a lost push acknowledgement when the remote contains its
exact proposed commit, then uses the original reconciliation path. Recovery also
takes the Save as published when the branch has newer saved work built on that
commit: it records and reconciles the proposed commit and leaves the newer work
to Update; only a branch that no longer holds it is refused. An unreadable
post-push authority records `vibe64_session_save_publication_unknown` on the
existing Save task; its original operation ID and prepared Git refs remain
recovery evidence. Work inspection or an explicit retry resumes that verifier
after restart, without publishing again.
The open session view inspects work when it opens or changes session, when a Save
or Update starts, is replaced by another operation or ends, and on agent
checkpoints. Progress events of one running Save or Update update only the
displayed progress (`runtimeHostWorkInspectionRevision`), so a rebase costs one
inspection of each repository instead of one per event. Opening a session with
an interrupted running task still inspects it and therefore recovers it.
The view never reads its session's work itself: it asks the session panel's
repository status registry, which inspects every session's work, and receives
each of the registry's results for its session, including those the registry
started for a realtime change. The realtime event and the view's task revision
of one change therefore read the session's work once.
An unresolved unknown outcome cannot be overwritten by another Save.
Failed native publishing tasks also use that verifier before replacement, so a
post-push local write error cannot cause another publication. Proven unpublished
attempts retain their original rejection.
Within the native Save owner, a refusal before the first publication command
retires only that attempt's exact prepared ref while retaining its checkpoint.
This lets an unpublished first Save retry after its cause is fixed. Once push or
local baseline merge has been attempted, failure retains the prepared evidence;
remote absence cannot prove that a first push never succeeded or authorize
recreating a deleted branch.
A successful or recovered Save keeps its prepared ref only until the sessions
service has recorded the ready outcome; it then calls `retireSessionWorkSave`
to delete it, so no completed Save leaves evidence that later reads as a lost
publication. Retiring takes only the session's repository lock, which
serialises it with Save and recovery, and never the agent-write lock; it
deletes a Vibe64-internal ref without touching the worktree, so neither an
assistant turn started right after Save nor a message waits for it.
Development consumption must use the project's explicit Stack contract for its
toolchain, across every supported stack; the connection file is not a
package-manager prescription.

Each outer assistant turn owns one private Git checkpoint. Later failed,
cancelled or interrupted observations of the same session and turn validate
and reuse the first checkpoint's exact tree, commit and recorded outcome.
Outcome is an observation, not another identity. Confirmation projects that
recorded outcome into the existing background task and clears a failed retry's
warning; it does not replace source or move a newer latest ref backwards.
Validation still requires the complete canonical checkpoint message for that
session and turn and a supported recorded outcome. Foreign or malformed refs
remain errors.

Colleague can inspect work, Save, check for updates and apply an Update through
the same session actions as the UI. Its bounded results include changed-file
names, repository status, operation progress and exact destination/history
review identities, without file contents, diffs or internal recovery records.
Save requires the complete destination from a current inspection and the user's
instruction to publish there. The action validates its shape; the existing
repository owner checks its current identity under the publication lock.
Rewritten local history requires the exact reviewed commit/tree identities and
the user's instruction to reconcile them. Conflict repair is delegated to a
coding conversation and retains the existing conflict-review guard.
Colleague reports publication that still needs reconciliation separately from
a completed Save. After an uncertain result it inspects the saved operation
before retrying. Update does not publish work and may restart workspace
preparation; acceptance of either operation does not establish completion.
Save and Update retain their source coordination for assistant and repository
changes while saved temporary-chat history, an AI task's saved conversation and
plain draft text remain available through the short session-store path. An Update repair is an
[AI task](../conversation/ai-tasks.md) whose check records a request identity on the
existing background task, so a lost response or a restart recovers confirmed progress
without launching a duplicate Update. A Save repair is an AI task too: once the AI
finishes, its check runs Save to the destination a fresh inspection reports, which
pushes the work without another click. The check passes the task's identity, so the
repository-task refusal lets that one Save through. While either task runs, Save and
Update refuse to start.

Colleague can read saved branches and open a session on an existing branch or
create a new named branch through ordinary session creation. Branch discovery
returns at most ten exact names/commits with a continuation offset; an exact-name
query can find a choice beyond the first page. The ordinary unpaged UI keeps its
complete list. Pages are sorted by exact name, and session creation rechecks the
reviewed source commit, so a stale choice cannot silently use newer source.
Creation checks session capacity before creating a branch and never replaces an
existing target name. Its typed branch selection requires a name and source
commit; `fromBranch` distinguishes a new branch from an existing one. This starts
from saved repository source, without copying unsaved work or chat history.
Colleague must explain that source and cannot silently Save to include changes.
If later workspace creation fails, it inspects branches and sessions before retry.

File Save writes only that file in the session. The compact Save changes review
shows the changed-file count, View diff and captured destination, with a short
reminder to save open editor changes first.

The confirmation is Save for local and Vibe64 Git projects, or Commit & push for
GitHub, with the exact repository and branch shown once above the actions, in
the session tab's Saves to form (`Vibe64SessionSaveTarget`: short repository,
branch chip, marked when it is not the project's main branch). The review sent
back to the server stays the exact destination object.
GitHub also offers Create draft PR. The existing project `requirePullRequest`
setting makes it primary and disables direct publication until a session has
a numbered PR; otherwise Commit & push is primary. Project settings exposes
the same choice as Allow direct commits and pushes or Require pull requests.
This setting applies only to GitHub projects and never overrides GitHub rules.
A PR session names its head destination and base.
An explicit GitHub "Changes must be made through a pull request" rejection
returns `vibe64_pull_request_required` with the provider's reason and keeps the
session work intact. The failed Save offers Create draft PR through the existing
dialog when the session has no PR. Other branch-rule and credential errors
retain their original classification; a generic protected-branch error does
not establish that a PR will resolve it.
The PR form keeps its destination, title, description and draft choice, with
publication details collapsed. Repository automation is explained in those details.
The header Save icon is a floppy disk for local and Vibe64 Git destinations;
GitHub combines a floppy disk and Git commit symbol with partial transparency
so both remain visible. Update uses a branch-sync icon, distinct from the
pull-request icon used for Create/View PR.
The Save icon's hover hint includes the operation and the same Saves to text
alongside its current status. Update/rebase, status checks and unavailable
actions use their own status with "Saves to" and that text, without a save or
push label.
Update session labels name the session's bound branch. This action loads newer
commits from that same branch; bringing a PR's target branch into its source is
the separate Update branch action in PR details.
Ordinary sessions do not repeat this destination above chat;
PR sessions retain their separate PR context banner.
The browser retains the reviewed destination across refreshes; the server
rechecks session, mode, repository and branch before preparation and under the
publication lock. A stale review requires a new review. These commands do not
require an AI connection; server write admission still rejects active work.

The internal Save operation described below is this explicit publication action.
Save captures tracked, staged, unstaged, and relevant untracked session work,
asks the actor's effective Quick helper model to give that exact checkpoint a concise
commit subject, and publishes one ordinary commit to the exact configured
GitHub, managed-Git, or local-source authority. It refuses ambiguous authority,
changed session history, dirty local authority, or a moving canonical branch.
Assistant naming is optional: provider, account, invalid-title, or cleanup failures
produce a visible fallback notice and a deterministic checkpoint-based subject.
Code in the server's own process may name the commit itself: the sessions'
`saveSessionWork` takes `commitMessage`, one or more lines of at most 2000
characters once trimmed and without NUL (`callerCommitMessage` in
`sessionWork.js` refuses anything else with
`vibe64_session_save_commit_message_invalid` before Save starts). The commit
carries exactly that message and no Quick helper is asked. Save's action input,
which its route and the assistant's tool go through, has no such field and
refuses it.
The session's AI, which holds the story of the work, records the message
instead with `vibe64-helper session save-message` (stdin; `--show` answers the
recorded one), held in the session's `session_save_message` metadata
(`SESSION_SAVE_MESSAGE_METADATA`) as JSON with the work it describes: the
checkpoint tree Save would commit then in the session's own repository
(`OWN_REPOSITORY_TREE`) and in each connected copy by its name, captured by
Save's own checkpoint (`captureSessionWorkSaveWork` in `sessionWorkSave.js`,
which runs the session work child's `save-checkpoint`,
`captureSessionWorkSaveCheckpointDirect`, through the session's Git execution;
`recordSessionSaveMessage` in `serviceSessionWork.js`). `sessionSaveStory`
(`sessionSaveCommitMessage.js`) checks it before anything is recorded: a subject
held to the Quick helper's rules (at most 72 characters, no control characters,
not wrapped whole in quotes, though quoted words inside it are ordinary wording,
no list or heading mark or trailing full stop, generic wording refused with
`vibe64_session_save_message_generic`), each refusal naming its exact fault
(`subjectFault`: "is 81 characters; at most 72", "is wrapped in quotes").
A refused message is kept as its fault, plain text as every earlier release
reads it (`SESSION_SAVE_MESSAGE_REFUSED_METADATA`; a record `{ fault, id }` is
read as its fault too, so a later release may write that, a stored format
changing over two releases), with an id of its own beside it
(`SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA`), and drops any message recorded before it,
which is no longer the AI's last word on the work (23 Dec 2026: a valid message,
then a refused one, left the first to be committed and the refusal erased
without a word). The fault stays until a message is recorded after it or a Save
spends it (a refusal written while that Save ran stays for the next, even in the
same words: faults are a few fixed sentences, so the id, not the wording, tells
them apart); a Save that names its commit itself then reports
it, its result's `recordedMessageRefused` adding **Saved with a generated name: the commit
message recorded for this Save was refused: <fault>.** to Save's status line and
`vibe64-helper session save`'s answer (21 Dec 2026, Genesis 2268fc4: a refused
message and a Save run straight after it committed a generated subject without
a word), then optionally a blank line and a body
of at most 6000 characters whose only control characters are line breaks
(`vibe64_session_save_message_body_invalid`). Every Save, whether its button,
`vibe64-helper session save` or automatic save starts it, reads it when no
in-process caller named the commit, and uses it only for the work it was
recorded on (`sessionSaveMessage`): each copy's checkpoint tree as Save commits
it, and the session's own, which is its commit's checkpoint without copies and,
with them, is captured before any copy pushes, since Save then writes the
copies' pins into it, must equal the recorded one, over the same repositories.
While they do, Save commits it word for word in the session's own repository and
in each connected copy it saves, and asks no Quick helper. Once one differs, or
the record has no trees (one written before they were kept), the message is not
used: the Quick helper names each later commit, its progress says so, and the
result's `recordedMessageOlder` adds **The commit message recorded for this Save
was older than the work, so it was not used.** to Save's status line and a line
to `vibe64-helper session save`'s answer. No state or prompt is added. Once
saved, Save deletes the record unless a newer one replaced it while Save ran.
Without either message, each commit is named by the Quick helper as before. The
main chat's context tells the AI to record one covering all the work since the
last Save, with `Symptom:`, `Cause:`, `Class:` and `Guard:` for a fix
(`promptContext.js`). Sources: `tests/server/sessionSaveCommitMessage.unit.test.js`,
`tests/server/agentSessionSaveMessage.integration.test.js` and
`tests/server/vibe64ConnectedCopies.unit.test.js`.
Members can Save when the main chat's current connection is personal-only.
Repository Save and manual pull-request creation do not require AI access;
their source-operation and GitHub permissions still apply.
The chat-header Save control also remains usable after AI access is denied or
startup fails. It still waits while assistant activity is unknown or being
reconciled, while a message is being sent, and while a repository operation is
running.

Update and Save can run while the AI works; Save asks first because it includes
unfinished changes. Neither the header controls nor the server refuse during a
main-chat turn (`runSessionRepositoryWrite` in `serviceSessionWork.js` takes
`whileAssistantWorks` for both and for Save's recovery; Update's recovery and
source reads still wait). While the
main chat's turn is open the Save confirmation says "The AI is still working.
Save now, including its unfinished changes?" and its button reads Save now; that
confirmation is the only gate. The session's repository lock and the project
source lock still make each operation exclusive. Save, Update and their recoveries read the project
before they wait for its source lock, so each takes it through
`sourceExclusiveOnSessionAuthority` (`sessionAuthorityMove.js`): when the
project's repository moved meanwhile (a host's move from Vibe64 Git to GitHub,
which holds the same lock), the work is refused under the lock before any Git
reads the old repository ("This project's repository changed while this work
waited for it...", `vibe64_session_repository_moved`), and runs again on the new
one. The move itself points each open session at GitHub with
`moveOpenSessionsToGithub` in the same file: the session's `repository_mode`,
`source_remote_url` and cached update check, and its checkout's `origin`, put
back as they were if the host's move then fails.

Save, Update, their recoveries, pull-request creation, committed source reads
and the retirement of a Save's prepared ref hold the session's repository lock
(`session-repository-write`, `runVibe64SessionRepositoryExclusive` in
`agentWriteLock.js`, through `runSessionRepositoryWrite` in
`serviceSessionWork.js`) for their whole run. Workspace setup's start, a
session's archive and a renewal's confirmation, retry and quiescing take it too,
before their agent-write lock (`runVibe64RepositoryAndAgentWriteExclusive`),
and the idle Git upkeep takes both without waiting. The agent-write lock, which
every message and assistant operation takes, a repository write holds only for
its start check (no conversation replacement preparing, the session open, and
for all but Save, Update and Save's recovery no main-chat turn running):
milliseconds, so a message sent while a Save names, pushes or checks its commit
reaches the assistant at once (25 Dec 2026: a Save held it for minutes, and
messages meanwhile waited or were refused). A committed source read keeps the
agent-write lock for its whole run, so no turn starts and commits while it
reads. The repository lock always comes first; nothing takes it while holding
the agent-write lock. Busy, it refuses as the agent-write lock does (the same
retryable `vibe64_agent_write_mode_busy`, naming its holder: "This session is
being saved. Try again when Save finishes."), so every caller that waits and
retries on that refusal does the same. Since no repository write holds the
agent-write lock past its start check, the service state's
`writesWhileAssistantWorks` (`writesWhileAssistantWorks.js`), through which
routing let Stop and steers run beside a write holding it, no longer has a
write holding it (see Direct chat).

Nothing written while either runs is lost, because neither replaces the
session's files wholesale. Both move the worktree with Git's two-tree switch
(`switchSessionWorktree` in `sessionWorktreeSwitch.js`: read the starting tree into
an index of its own under the Git directory's `vibe64-checkpoints`, held open as
the checkpoint holds it (`openCheckpointFolder`, so a link the session leaves
there is removed, never followed), whose sweep of
stale temporary trees also removes one a crash leaves behind, refresh its file
stats, then `read-tree -m -u`), which changes only the paths that differ and refuses, changing
nothing, rather than overwrite a file that no longer matches its starting version.
Git takes a missing file for an unchanged one and replaces a file it ignores, so
the switch first refuses itself (`vibe64_session_worktree_written`) when a path it
changes was modified or deleted on disk (`git diff-files`) or a path it adds
already holds an untracked file, and refuses with
`vibe64_session_update_ignored_file`, naming the files, when that file is one Git
ignores (`git check-ignore --no-index`), since the checkpoint never captured it.
Its own index means the session's index, which the AI's git commands use, never
holds the checkpoint's untracked files; callers set it only once HEAD has moved.
Every session work Git command that finds the index lock held, as the AI's own
`git status` does for a moment, runs again for up to ten seconds (`git` in
`sessionWorkCommands.js`).

`switchSessionKeepingWrites` moves the files from one tree onto a commit while
keeping every file written since: the target is the commit plus those files as
they are now, so only paths nobody wrote change; a file written between reading
the session and switching it, or while its kept files are read, makes it read
again, three times at most; any other failure to read the kept files, with the
session's files still as read, stands. Save's
commit is its checkpoint; Save's reconcile (`reconcileSession` in
`sessionWorkPublication.js`) moves the session from that checkpoint onto the saved
commit this way, so a regenerated file the AI wrote or deleted meanwhile stays as
the AI left it, as an unsaved change, and HEAD moves to the saved commit even when
files kept changing. Files written after the checkpoint stay unsaved and Save's
notice counts them (`unsavedPathCount`); `refreshedPaths` lists the files Save
changed on disk. Only a commit made in the session while Save ran leaves it on
that commit with the result `published_needs_reconcile`; the files Save changed
that nobody wrote may by then already show the saved version. Save records the
session's HEAD from its checkpoint onward (the `checkpointed` and
`message-writing` progress), so its recovery, which can run during a turn, also
leaves the session on a commit made since that Save. Update switches only the
paths the merge changes, so edits elsewhere stay as unsaved work; when a path
Update changes is written, deleted or renamed before or after its switch, Update
stops with `vibe64_session_update_worktree_changed`, switches those paths back to
the checkpoint unless they were written since (`undoSessionUpdate`), moves HEAD
back and restores the index, and says a file changed while it ran. When files keep
changing through every attempt to switch back, the session stays updated and HEAD
moves to the saved commit its files show. HEAD is read first and checked after
each move: a commit made in the session while Update ran leaves every file as it
is, sets the index to that commit and stops with
`vibe64_session_update_head_moved`. Fix Update waits and tries again on the
worktree-changed and head-moved codes. A reviewed conflict's recovery survives
the stops that put the session back (the ignored-file stop, and a worktree change
whose details say `undone: true`) for the next repair check; a session that
stayed updated or is on a commit made meanwhile has no such conflicts left.

After a successful Update the main chat's AI is told which files changed
(the first twenty, with the full count), to re-read them before editing and
re-run checks that touch them; after a Save that moved the session onto its
commit, a working turn is told its work was saved as it was when Save started,
whether later changes stay unsaved, and which files Save regenerated, to re-read
them. The terminals' `noteMainChat` (`mainChatNote.js`) steers a running turn
through the ordinary routed steer (generated Junior work, so it never starts a
turn), marked `vibe64Note` so its turn is the app's (`actorId` "app") and the chat
shows it as a system row; a steer that may have reached the AI is never repeated,
and only one refused before sending (`not-sent`) falls back. Otherwise Update's
note waits in the session metadata `main_chat_note`, joined after any note still
waiting, and the main-chat dispatch puts it ahead of the next message sent there
(not a slash command), clearing it once that message is delivered. The chat keeps
showing what the person sent.

The session's AI runs this same Update itself with `vibe64-helper session update
[--resolved <review-id>] [--json]`, so it never has to ask the person to press
Update. The command's route (`/agent-session-command/update`) calls the
terminals' `sessionUpdate` host slot (`setSessionUpdate` in
`serviceHostSlots.js`), which the sessions feature fills with its own
`updateSessionWork` and clears on shutdown; while it is empty the command answers
`vibe64_session_update_unavailable`. It runs for the person the AI works for (the
routing request's `submittedBy`), so admission, the agent-write lock, connected
copies, recovery, the Update task record and its notice are the button's. Update
holds that lock only for its own write and admits itself while the assistant
works, so the AI's own turn gets the answer while it still runs, with its unsaved
work kept. With `requestedByAgent` the note never steers the running turn (the
answer already lists the files, and a steer would interrupt the command waiting
for it); it waits for the next main-chat message. What the Update moved
(`updateMoves`: this session's own commit, status and files, and each copy it
updated) is the answer's `updated`, and a copy's failure keeps it in
`details.updated`, because the answer's own `canonicalCommit` and `connected`
are the update check made afterwards. `agentSessionUpdateAnswer`
(`agentSessionUpdate.js`) turns the result into `updated` or `already_current`
(each repository with its saved commit, the changed files and
`preview.restart`, true when files changed and a Preview started before Update
still runs), `conflict` (the repository, its folder, files, saved and base
commits and review id, with the repair steps and the `--resolved` run, which
passes `reviewedConflictId` as **Review resolved conflicts** does), `held` for
`vibe64_pass_run_open` (an open pass run holds the AI's Update as it holds its
Save: Update's own reason, which says whether the pass's finish saves the work,
with the next step not to run Update again while the run is open), or `failed`
for every other refusal or failure: Update's own message, whose code it keeps,
with one next step (run it again in a moment when something else was running,
fix a cause in this session's files, or tell the person), so the terminals list
no other code of Update's.
The command exits 0 only when Update finished and allows 30 minutes; it never
Saves. Sources: `tests/server/agentSessionUpdate.unit.test.js` and
`tests/server/agentSessionUpdate.integration.test.js`.

**Where a session's work goes.** The session records Save and its Git commands
act on, `github_pull_request` (a pull request's head repository and branch,
where Save pushes), `source_remote_url` (the repository its Git fetches from and
whose sign-in it needs) and `connected_copies` (each connected copy's folder and
repository), are trusted records: the session store keeps them in the editor's
private state (`trustedSessionRecords.js`) and never reads one the session's AI
leaves in its own metadata folder, so an AI cannot point Save at another
repository. `20261224-session-repository-records` moved earlier ones there.
So are `repository_mode` and `github_repository` (whether its Git needs the
person's sign-in, and for which repository), and `source_recovery_remote_url`
and `connected_copies_recovery` (where recovery fetches from), which
`20261224-session-repository-authority` moved.
Sources: `tests/server/sessionRepositoryRecords.unit.test.js`.

**Bring in a branch.** A session saving to its own branch takes in another
branch of the project's repository through Update's own path: `updateSessionWork`
with `fromBranch` (the editor's **Bring in a branch…**, the Branches tab, the
session tab's **Bring in main**, and `vibe64-helper session update --from
<branch>`) runs the `update-bring-in-prepare` stage
(`prepareSessionWorkBringInDirect` in `sessionWorkUpdate.js`) in place of
`update-prepare`, then Update's own derived-artifact and apply stages, so its
checkpoint, file switch, Preview restart, conflict review and notice are
Update's. It needs the session's saved commit in HEAD and no unsaved work
(`vibe64_session_bring_in_update_first`, `vibe64_session_bring_in_save_first`),
refuses a local folder, the session's own branch, a name Git refuses and a
branch it cannot fetch, fetches the branch into an operation ref it deletes
afterwards, and merges its commit into HEAD's committed tree over their merge
base. The result is a merge commit `Merge branch '<from>' into <branch>` with
both parents; the session's saved commit stays its own branch's. A conflict
carries `fromBranch` in its recovery, so **Review resolved conflicts** and
`--resolved` repeat the same bring-in. Only the run of that review, with the
session's HEAD and index as the conflict found them, may hold unsaved changes,
and only in the conflicted files; if the branch has moved so the merge no longer
conflicts, it refuses with `vibe64_session_bring_in_save_first` rather than
switch the person's resolved files away. Connected copies are left alone. Save
and Update keep such merge commits as they keep pass records
(`keptSessionCommits` in `sessionPassRecords.js`): Save pushes each, with its
extra parents, to the session's branch (`saveSegments`, `createSaveCommit`), and
Update rebuilds it on a newer saved version with the same extra parents
(`createVirtualCommit`). The first rebuilt commit that conflicts ends the kept
commits, as for pass records, and its merge parentage is then lost. Sources:
`tests/server/sessionBringInBranch.unit.test.js`.

The update check of a session saving to another branch than the project's
(GitHub and Vibe64 Git, not a pull request's session) also fetches the
project's branch and counts the commits HEAD lacks (`mainBranchBehind`), kept
as `mainBehind { branch, behind }` in the cached check
(`normalizeRepositoryUpdateCheck`). The session context carries the project's
branch as `projectBranch` (`repositoryContext`, `sessionWorkOperationProject`),
since the session's own branch takes the project's place there. The work answer
gives `mainBehind` while the check read the same HEAD, and the session tab's
info says **Project branch: 3 commits behind main** with **Bring in main** for
the selected session (`Vibe64SessionToolbar.vue`, through the header's
`updateBeforeSave({ fromBranch })`). It is no Update: `updateAvailable` stays
the session's own branch's. The count is as fresh as that check: the 30-second
probe watches the session's own branch only, so a commit on the project's
branch shows at the next check (opening the session, **Check for updates**,
Update or Save). Sources: `tests/client/vibe64SessionBehindMain.vitest.js`.

The project's branches read (`repositoryBranchCompare.js`), read only, holding
no project source lock (like every branch read) and not an assistant tool: `GET
/repository/branches/overview` (`vibe64.project.repository.branches.overview`)
answers a page of at most 20 branches compared with a base (the project's
branch unless `base` names another), each with its last commit, author, date
and subject and how many commits it has that the base lacks (`ahead`) and the
base has that it lacks (`behind`), the base itself left out. GitHub answers in
one GraphQL request per page (`Ref.compare`, read from the listed branch's
side, so its counts are swapped), Vibe64 Git with `for-each-ref` and one
`rev-list --left-right --count` per row of the page. `GET
/repository/branches/compare` (`vibe64.project.repository.branches.compare`)
answers one branch's commits the base lacks, newest first, at most 50, and the
files it changes since their merge base, at most 300, each saying when more
were left out. Sources: `tests/server/repositoryBranchCompare.unit.test.js`.

While the main chat's Automatically save changes is on, the session's AI also
runs this session's Save itself with `vibe64-helper session save [--json]`, at
each finished and checked stage of a plan or finished piece of work, so the
project's other sessions can update onto it before a long plan ends. Every chat
of a session shares its command control, so the route
(`/agent-session-command/save`) decides whose command it is from the session's
own records before anything runs: `agentSessionSaveRefusal`
(`agentSessionSave.js`) answers `not_allowed` in a lesson (`learning_session`),
while a temporary chat (turn `starting` or `inProgress`) or an AI task
(`task.active`; Fix it with AI for the update, save, workspace-setup,
preview-identity, project-setup and session-archive kinds, `FIX_IT_KINDS`) is
at work, alone or beside the main chat, without a main chat turn
(`sessionAssistantWorking`), with the switch off (`savesAutomatically`), and
while a plan in the session is Checking, Waiting for you or Paused, as
automatic save waits then (`automaticSaveWait`;
`vibe64_agent_session_save_plan_unchecked`, saying how that plan goes on). The terminals' `sessionSave` host slot
(`setSessionSave`), which the sessions feature fills with
`saveToCurrentDestination` (`sessionWork.js`, automatic save's own path) and
clears on shutdown, then inspects the work, answers
`vibe64_session_save_no_changes` when nothing is unsaved, and runs the ordinary
Save to the destination the session has now, for the routing request's
`submittedBy`; while the slot is empty the command answers
`vibe64_session_save_unavailable`. Admission, the agent-write lock, checks,
backups, connected copies, recovery and the Save task record are therefore the
button's. Save admits itself while the assistant works and captures its
checkpoint as it starts, so the AI waiting for the answer saves its files as
they were at the command, and a file written meanwhile stays unsaved. With
`requestedByAgent` no main-chat note is written or steered, because the answer
says what was saved. `agentSessionSaveAnswer` turns the result into `saved` (each
repository with its saved commit, the files saved, a copy's as
`../connected/<name>/...` from `saveConnectedCopies`' `changedPaths`, the files
Save regenerated, the count left unsaved and whether the session is on the saved
version, then the next steps: re-read regenerated files, run Update when the
session is not on the saved version, and tell the other sessions with
`message-project`), `nothing_to_save`, `update_first` for
`vibe64_session_save_update_required` (run Update, then save again), `held` for
`vibe64_pass_run_open` ("Not saved:" and Save's own reason, which says whether
the pass's finish saves the work, with the next step not to run Save again
while the pass's run is open), or `failed`
with Save's own message and code and one next step. It runs no pass. The command
exits 0 only when Save saved and allows 30 minutes. Sources:
`tests/server/agentSessionSave.unit.test.js` and
`tests/server/agentSessionSave.integration.test.js`, where two sessions of a
managed Git project save through the command, find themselves behind and update
onto each other's work.
Naming resolves the actor's Quick helper (`commit_title`) before requesting
its bounded tool-free profile. Its scoped conversation never changes the main
chat's binding or history. Repository authorization and write admission still apply.
The existing Save task retains the helper scope, exact selection, connection
identity, native conversation/turn IDs and managed execution ID until deletion
is confirmed. A new Save preserves that reference across its task reset and
retries cleanup before another naming request; session close also retries it.
Failed cleanup does not prevent repository persistence. Git authority and
checkpoint checks still apply.
Worktree edits made after capture are left as unsaved work on top of the named
checkpoint. The non-force publication itself rejects a stale concurrent
publisher; Save does not inspect sibling worktrees first. Progress and bounded
command output remain visible across reloads. A verified publication advances
the session baseline and preserves any later session edits; an interrupted
Save is reconciled only when the canonical authority proves the privately
recorded prepared commit was already published. Disposable GitHub mirror
maintenance runs after Save completes and cannot change the Save result.

The shared terminal surface gives operation cards a subtle theme-aware background
in both compact and expanded states, separating them from the conversation.
While Save runs, the workspace shows one compact progress line. The output includes
only events with readable messages; helper lifecycle records stay in the stored
operation without producing timestamp-only lines. Opening its
details keeps the same card, heading, status and progress line, with controls
beside the description, and reveals
the bounded command progress; while work is active, Collapse
returns to the compact line and Dismiss is unavailable. After the operation
finishes, Dismiss removes it. The browser remembers a dismissal across reloads
for that exact Save or Update attempt without changing its result; a new attempt
is visible again. A successful Save disappears on
completion; a failed Save remains visible with its recovery actions until
dismissed. The selected session's icon-only Save or Update action stays in the
chat header beside the session it will affect, rather than occupying the
application-wide toolbar. A failed Save or Update retains the current incoming-
version requirement, so the header continues to offer Update until the session
actually includes the latest saved version.
After another session saves, its canonical-change notification immediately
switches sibling tabs and their header action to Update. The pending incoming
version survives older work inspections and canonical-check responses until an
inspection confirms the announced version. The header observes the same
pending state as the session tabs, including while follow-up checks run.
Selecting a session also shows Update as soon as the canonical check confirms
incoming work, without waiting for another full worktree inspection. The check's
HTTP response and realtime notification carry the same dated result; the shared
registry applies it once and schedules one background work inspection, unless the
session's latest work answer, or the one being read, already shows what the
check found: the same saved version, head and versions behind, with the newer
versions named, and for a current session the base the check moves there; and
each connected copy the check names the same: read against the main commit the
check found, as many versions behind, and when current, on the base the check
moves it to. The check's session change reads none of the
session's detail, list or AI access, which do not show the check; one that moved
the session's base reads its detail, which shows the base. Older
check results cannot replace a newer confirmation, and pending incoming work
survives an older work inspection until that inspection sees the announced
canonical commit. An initially unknown file-change list does not hide a
confirmed Update action.
Upstream changes that publish no Vibe64 event, such as a push from elsewhere or
a commit in a local project folder, are found by the server's update probe.
While a project is in use, meaning a browser page has it open, in a visible or a
background tab, or an agent turn runs in one of its sessions, the server reads
its open sessions' authority branch heads every 30 seconds with one read per
authority repository, shared by every session and viewer. A GitHub repository
is read by the server itself with one Git protocol v2 `ls-refs` request to
https://github.com, which starts no process and no managed job; a managed or
local authority with one `git ls-remote`. So is a GitHub repository when the
server runs behind a proxy its own requests would not use, where Git would
(`HTTPS_PROXY` without `NODE_USE_ENV_PROXY=1`, or only `ALL_PROXY`, in either
case); that choice is made before the read, never after a failure. Both list only the named branches and
fetch nothing. It runs the ordinary forced check, with its fetch under the
project source lock, only for a session whose head moved; that check's realtime
result reaches every viewer and notifies sibling sessions as above. A session's
read also covers each connected copy's main, so a session is checked again when
any of them moves. A probe never overlaps itself, and a tick that passes while one runs
is skipped. A failed probe appears once on the affected sessions' repository
status, is retried every 60 seconds, and is cleared by the check that follows
recovery. The first tick that finds no watching browser and no running turn
reads no Git and leaves no timer; a starting turn or a returning browser
resumes the probe without probing more often than every 30 seconds.
A browser page watches its project over its realtime connection for as long as
it has the project open, whether its tab is visible or hidden, so a person who
returns to a background tab finds its state already current; leaving the project
or the page, or disconnecting, releases the watch, and a reconnected page
watches again. The same watch delivers the project's session summaries, which
carry the probe's results (Direct chat's session change delivery). Returning to a visible tab immediately
repeats worktree fallback inspection; it requests no canonical check of its own.
Explicit source and canonical-change invalidations still force a fresh check.
Switching session chips reuses a recorded canonical check instead of requesting
it again. A session
without a confirmed check still gets its first check, which also records the
session's Git actor; the probe reads a GitHub authority only with an actor that
such a check recorded, and leaves a session without one to that first check.
The registry inspects at most two sessions at a time, the selected session first,
and each session has at most one inspection running and one requested. A change
reaches a session as a burst of realtime events (a turn's checkpoint and idle
state, observed file changes, check results) plus the open view's refresh of the
same task revision, and every tab receives it. Each such request waits until the
session's burst has been quiet for one second, and never more than five seconds
after the burst's first request, then the burst reads the session's work once.
A change that arrives while that read runs may predate it, so it leads to
exactly one further read, which settles the same way. A request that needs the
state now (opening a session, returning to a tab, a Save or Update request, an
explicit refresh, a check's HTTP result) starts at once and takes the settling
requests with it. A change that starts a forced canonical check
(`repository-canonical-changed`, a pull request, a failed Save or Update) reads
the work once, after that check's result; only when no check result asks for
that read (the check failed, or it joined a running check whose forced recheck
failed) does the change ask for it itself. Tabs that receive the same burst
settle on the same events and issue their reads close together, where the
server's shared worktree read below can serve them with one inspection.
Clicking the muted repository action explicitly forces a server update check through
the same registry and waits for the work inspection to settle. A visible
“Checking…” hint and busy state last for that request, with repeated clicks
suppressed. The refreshed state may enable Save or show Update, but checking
never invokes either operation. Archived sessions, suspended source access and
active repository operations retain their disabled controls.
Concurrent worktree reads for the same runtime, session, source path and recorded
base/canonical commits share one repository inspection. Each response rereads
durable Save/Update operation status after that inspection. Completed and failed
inspections are removed immediately, so a later read inspects current files;
different project roots and changed source metadata cannot join an older read.
The same authority check returns the verified source mode, repository, branch
ref and commit to session renewal, so handover creation uses the project
configuration that Git actually checked.
Missing configured branch or repository authority fails before Git runs;
legacy source metadata cannot supply a replacement canonical authority. GitHub
PR sessions instead use the server-resolved repository and head branch bound at
creation or PR publishing. Save, Update, history and renewal use that same
explicit authority. Canonical notifications reach only sessions on that source
branch. Fork sessions do not refresh the base project's clone cache.

Each Save or Update attempt starts a fresh visible transcript. Retrying after a
failure does not mix the earlier attempt's errors into the new operation.
That shared activity remains visible above an open temporary chat.
An Update or Save task's Progress view offers that operation's own transcript in
a collapsed section. Checking an Update task runs in that task; it never creates a
second task or conversation.

Review resolved conflicts is available on the Update error and in the AI task
window's footer when an Update task's check is stuck on a conflict review. It
snapshots the current conflict review ID and affected paths for the person's
explicit acknowledgement. A changed review or session invalidates the open
confirmation. Confirmation runs the existing Update operation and locks with that
reviewed ID, independently of any AI outcome, and sends nothing to the AI. It
never publishes. An Update task's own check runs Update with the conflict review
the task recorded, through the same Update operation.

Work inspection also settles a failed Update that the session repaired outside
Save or Update, for example its assistant or a person rebasing with Git. The
terminals' read-only `inspectSessionUpdateFailure()` reports, from the session
checkout: whether HEAD contains the saved version the Update was trying to
reach (its recorded `conflictRecovery.canonicalCommit`); whether Update still
has anything to apply, by the check's own rule (the observed canonical commit,
which the failed Update's canonical read remembered, is not in HEAD, or the
saved history was rewritten); any unfinished merge, rebase, cherry-pick or revert
(their Git-directory markers, as `git status` reads them); and any unmerged path.
The sessions service, next to the Save-superseded case, records the failure as
resolved only when the target is in HEAD or nothing is left to apply, with no
unfinished operation and no unmerged path. It appends an
`update-resolved-in-repository` event, clears the code and error, records
`resolvedAtCommit` and keeps the checkpoint and conflict evidence; the write is
guarded to the inspected failed operation. Unreadable evidence leaves the
failure, and its reason, unchanged.

Conflict recovery accepts a shrinking subset of the original conflict list only
while the base, canonical commit, HEAD and index identities remain unchanged.
Every still-conflicting authored file must have changed since the failed
checkpoint; changes to other originally conflicting files are allowed. Declared
derived artifacts are regenerated and do not invalidate that authored-file
comparison. Unreviewed conflicts, new conflicts, changed repository identities,
or unrelated authored edits refuse the recovery shortcut and retain source work
for another check. Application tests do not replace the actual Update check.

Save and Update use the mounted assistant connection's existing readiness state.
Reconnection is visible and disables both the header action and an already-open
Save confirmation. The server remains authoritative: a repository request waits
up to ten seconds for the session's repository lock and up to ten more for its
assistant-write start check before entering repository work;
Save and Update then run whether or not a main-chat turn is open. If preparation still owns the lock at
timeout, the failure identifies reconnection and offers a later retry. The lock
is never bypassed and the browser does not automatically resubmit publication.

The Save and Update buttons' requests (`POST .../save`, `POST .../updates/apply`)
run `vibe64.sessions.work.save.start` and `vibe64.sessions.updates.start`, which
answer `202` with `{ running: true, operationId, operation }` once the work has
recorded its start in its task (`startSessionWork` in `sessionWork.js`): a hosted
workspace's edge ends a request after about a minute, while a Save or Update of
several connected repositories runs for minutes, and on 24 Nov 2026 an Update
answered `504` while it went on at the server. A refusal before the start (an
AI task running, the repository or agent-write lock still held after its ten
seconds, a
superseded or unreadable publication) is still the answer, with the same code
and status. The work then runs to its end whatever happens to the request; no
signal ties it to the connection. A request while one of the same kind runs or
is starting gets that one's answer instead of a second run. Update sends the
event `session-update-progress` at each step, as Save sends `session-save-progress`.
The browser follows the task to its outcome (`workRequestOutcome` in
`useVibe64SessionRuntimeHost.js`, `vibe64SessionWorkOutcome.js`): the task that
leaves running with that operation id, or a later one of its kind, becomes the
result the request used to wait for, so the notice's progress, refusals,
conflict recovery and Save's update-first answer are unchanged. An answer lost
on the way (a dropped connection, an edge's 5xx without the server's code) is
followed through the operation `/work` then reports running, or a newer finished
one; with neither, the transport error is reported as before. Leaving the
session or the page ends only the browser's following. The server's shutdown
waits for a started Save or Update to record its outcome (`settleStartedWork`,
called by `stopSessionWork`), as it once waited for its request. The assistant's
`work.save` and `updates.apply` tools, `vibe64-helper` and an AI task's check still
wait for the outcome in process.

An AI task's Cancel passes Update an `AbortSignal`. It stops the checkpoint,
prepare and regeneration stages, whose child forwards the stop to its own Git
process groups, and every later stage; Update then fails with
`vibe64_session_update_cancelled` and leaves the session unchanged, keeping the
conflict evidence a reviewed run was resuming. The apply stage, which changes
the session's files, never receives the signal and rolls back on its own. A Cancel
before Update holds the repository write records nothing. A regeneration stopped
part way leaves its `.vibe64-derived-worktree-*` checkout; the next regeneration,
under the same source lock, removes it and prunes Git's worktree list first.
A drain failure keeps its own code, naming what is still running.

Before Update replaces source, including interrupted Update recovery, it
invalidates the session's workspace preparation. That durable write must
succeed before source changes; an unchanged setup recipe must run again for
the updated source. An already-current Update leaves preparation intact, and so
does an interrupted Update recovery that finds HEAD and the files already at its
prepared result (the same recovery run again after a restart).

An admission failure with no server operation identity is dismissed by clearing
that request's local error. It does not borrow an identity from older history.
Switching sessions retires pending local replies, including when the person
returns before the old request finishes. Normal data refreshes retain the
current request. Active work cannot be dismissed.

The shared short-action banner assigns explicit grid positions to its optional
status, message and controls. Its layout follows the available pane width;
narrow panes put actions on their own wrapping row. Errors wrap in full instead
of truncating the explanation, and recovery controls remain separately usable.

The current activity is causally bound to the Save or Update command the person
actually invoked. If admission fails before that command creates a durable
operation, the failure is shown without borrowing the label, icon, or transcript
of an older completed repository operation.

Assistant-write and repository lock diagnostics use the normal service logger. Acquisition,
release, contention and rejection name the requesting operation, project and
session, and a unique attempt ID. A blocked request records the holder's
operation, attempt ID, PID, process-identity status, acquisition time and lock
age, together with its own wait budget and elapsed wait. These log records
survive removal of the live lock directory. Named operations include Save,
Update, assistant verification, temporary chat, source editing and preparation.
Waiting emits one initial contention event and a final acquisition or rejection,
not an event for every poll. Prompts, file contents, credentials and the private
lock-release token are excluded. Diagnostics do not change admission or retries.
Contention and rejection are warnings, retained at the default log level;
acquisition and release are informational events. A caller that tries the lock
without waiting and always falls back or retries (temporary chats' saves and
reads) marks it `expectedRefusal`, and its rejection is informational too.

After a reload, current activity is restored only from the server's exact live
operation identity. Durable task status and timestamp order are not treated as
proof that an operation is still running; interrupted work is reconciled by the
server before it reports the session state. Completed task records remain
diagnostic history and are never selected as current activity.

After a successful reconciled Save, the chat offers a behavior-preserving
Deslop of that exact published commit. Accepting sends one ordinary visible
message through the session's existing assistant path; declining only hides the
offer and records no preference. A Save that still needs reconciliation does
not offer cleanup yet.
The offer uses the theme surface and a filled primary action so Deslop remains
readable when disabled during active assistant work.

For standalone local folders, Fetch checks the original project's configured
upstream and push destination; it never uses a session clone's internal origin.
The standalone project shell shows one branch dropdown beside the project name
and new-session button, with no separate Git row. A badge shows the total
incoming/outgoing count, or an error marker when a check fails. The button's
accessible name and hover title include the full branch and sync status; small
screens use a Git icon. The dropdown contains status, Switch branch, New branch,
Fetch, Pull and Push with
nonzero commit counts, full branch and remote names, the last check time, any
fetch error and Remote settings. Pull/Push close this menu before opening their
existing review dialog. Long branch names truncate in the header; details wrap.
Pending actions use stable labels.
The toolbar refreshes while visible, at most once per minute in the background,
and supports explicit Fetch. Each status answer carries only what the dropdown
shows (the local branches the Switch dialog offers among it): no remote-tracking
branch list and no working-tree status, which would grow with the remote's
branches and the folder's files inside the source lock
(`tests/server/localRepositoryRemote.unit.test.js`). Transport failures show unknown counts and retain
the last successful check time. Native branch upstream and push configuration,
including a separate push URL, determine the displayed destinations. Missing
or ambiguous destinations require Remote settings or terminal Git; the UI does
not guess a remote or branch. Settings change ordinary Git configuration.

Pull requires a clean original folder and a reviewed branch, HEAD, configuration
and remote commit. It fast-forwards or, after explicit review, merges divergent
history. Conflicts leave the working files untouched for terminal resolution.
Push publishes the original folder's saved commits to its exact reviewed push
branch, never force-pushes, and verifies the remote result. Save remains local;
unsaved session changes are not pushed. Existing session checks then offer
Update when the local baseline advances. The original-folder controls are
unavailable to catalogue projects, which choose a branch when opening a session.
Remote operations use the execution gateway and existing project source lock.
Logs identify action, project and attempt, without recording remote credentials.

A local history rewrite returns an explicit recovery review: old baseline,
current canonical commit, session HEAD, complete current tree and up to 100
changed paths. Reconcile rechecks those identities and applies only the session's
delta from its old baseline using an explicit merge base. Old baseline commits
are not replayed. Existing checkpoints, conflict repair, preparation invalidation
and interrupted Update recovery remain the owners of source changes. An explicit
repair check may reuse a reviewed conflict while its base, canonical version,
HEAD and index remain unchanged. A changed baseline requires a new review.
New local sessions remember their original project branch and refuse to retarget
when the opened folder switches branches. Legacy sessions without this marker
continue using verified project authority. Catalogue rewritten history is
rejected unless the session itself adopted it: its HEAD contains the new
canonical commit and no longer contains its old base. Check, Update and Save then
treat the session as current, and the base moves to the canonical commit.

Switch branch and New branch review the original folder's current branch, HEAD
and configuration, require a clean tree and no merge/rebase/sequencer in progress,
and use native non-forcing Git switch. Creation starts at the reviewed HEAD and
does not set an upstream or push. Older sessions keep their original binding.

Catalogue session creation can list or create branches through the existing project
owner. The dialog's Work on selector offers the project branch, a new branch,
or an existing branch without an advanced switch. Creating asks for the name
and source branch, rejects a name the list shows or an exact check finds, and
states where changes will be saved. Listing and selection both use the project service's configured
GitHub credential mode; neither silently substitutes the process environment.

A branch read answers what it shows, never the repository's whole branch list:
a page of at most 10 branches in name order (`offset`, `limit`, 10 when not
given), those whose names match `search` when given, with their count
(`total`) and the project branch's commit (`defaultCommit`, so the project
branch is chosen without being on the page), or one branch by its exact
`name`. A GitHub project's read is one GraphQL request of the repository (its
`refs` under `refs/heads/`, in alphabetical order with GitHub's own `query`
match and `totalCount`, and `ref(qualifiedName)` for named branches); a page
past the first 100 costs one more request each 100. A session's branch choice
reads only the branches it names in one request, then creates the new branch
with one REST call. Before, every read paged through the whole REST branch list
100 a request: at 1,000 branches 11 requests per read (12 to create), now 1
(2), and at 5 branches 1 either way (`tests/server/repositoryBranchReads.unit.test.js`
counts both against a stand-in GitHub, `tests/fixtures/githubBranchesStandIn.js`).
A Vibe64 Git project reads its refs locally and answers the same shapes, its
`search` matching any part of a name, ignoring case. The dialog reads the first
page when Work on leaves the project branch, a search once typing pauses
(300 ms), and a new branch's exact name the same way; the chosen branch stays
chosen while a search's page does not list it.
A selection carries its observed commit, which the server rechecks: under
the project source lock when it creates the branch, which is absent-only, and
without it when it opens an existing branch, which clones that branch's
verified commit. Reads, the Branches overview and a comparison hold no lock, so
they never wait behind a source operation. No current worktree is retargeted.
The optional `repository_branch` metadata explicitly overrides the project branch
for source inspection, publication, Update and renewal. Legacy sessions without
it retain their existing project authority. Notifications only affect sessions
sharing the same mode, repository and branch. Local sessions retain their
existing original-folder binding instead of using this catalogue override.

Codex, Claude and OpenCode observed writable session turns create private Git
recovery checkpoints on completion, interruption or failure. Temporary chats and
AI task conversations participate; scoped read-only helpers and naming profiles do not.
A Claude turn still running at server shutdown is checkpointed by the next
server's recovery, which interrupts it, not during shutdown, where the
checkpoint's managed job could outlast the shutdown deadline.
Checkpoints preserve the saveable files without advancing the project branch or
changing the index. A turn's ref and the latest pointer are published in one Git
transaction. If another writer advances latest, publication retries up to twice
with the same captured tree parented onto that checkpoint. Both turns remain
recoverable; unrelated Git failures stop immediately. The daemon runs a turn's
whole checkpoint as one command (one managed job under managed execution) under
its per-worktree lock, resolving the commit identity and disk budget before it
starts; each Git step keeps its 30-second limit and the job stops after two
minutes. A job the host refuses, kills or cannot drain fails the checkpoint with
the host's own message and code. A killed run's temporary index directory is
removed by the next checkpoint once it is 15 minutes old. A durable background-task
failure appears as a compact chat notice with collapsed, scrollable technical
details; the files remain but a successful recovery point is not claimed. This is not continuous
backup of arbitrary terminal edits, unsaved editor buffers or database contents.

GitHub project owners can require PR publication through
`settings/repository-workflow.json` in the project's private folder in the
editor's private state (`editor-private/projects/<key>/`, Core's
`trustedProjectRoot`, `repositoryWorkflowPath`), which every session, agent and
Preview has hidden. Until 24 Dec 2026 it was in the project's own
`projects/<key>/settings/`, below the state root, where any session's AI could
turn the requirement off; `20261224-repository-workflow-private` moved it, and a
file left or planted there is never read. Absence
means false and reads never create or rewrite a file. The owner-only command
atomically replaces the validated setting. Direct publication is rejected
unless the session has a numbered PR; server-owned PR creation may publish its
head first. This is checked again immediately before publication. Existing
session destinations are unchanged. Native GitHub rules remain the authority
for pushes made outside this workflow. Apart from that move, no historical data
upgrade is needed: the optional setting and branch binding have no historical
rewrite.
The Git workflow setting has its own Project settings section. Its existing
project event carries the changed boolean to open session reviews without a Git
inspection or account refresh. Work and Changes reads both carry the policy and
the complete reviewed repository/branch, including across the Git subprocess
boundary. Local Git operations can establish their local command identity
before any AI conversation has started.
A local-source session's Save and Update exchange work only with the local
folder, so its Git work, the agent's Git commands included, runs as the local
command actor without the GitHub actor or a `gh` login, even when that folder's
own upstream (and so the session clone's origin) is on GitHub. Fetch, Pull and
Push of that upstream stay with the original folder.

## Implementation map

- The internal `runSessionSourceReadExclusive(sessionId, operation)` facility
  admits a server-owned snapshot callback through the original repository
  admission owner and then the existing project source lock. It reloads the
  exact session and resolves its source through the original managed source
  authority. Active turns/native goals, unfinished replacement/rewind,
  routing/helper cleanup, temporary work, closing/renewal and running Workspace
  setup remain fenced by their existing owners. A persisted running setup is
  also refused until explicit recovery confirms completion. The callback may
  validate and install content elsewhere; it receives no model-supplied path
  and exposes no action, shell command, publication or preview control.
- `packages/vibe64-execution/src/server/gitTurnCheckpoint.js` captures private,
  non-advertised worktree checkpoints without changing the user's index. Each
  checkpoint retains the preceding checkpoint as recoverable history while its
  tree reflects the current saveable worktree, so a newly ignored local file is
  left on disk without remaining in later checkpoint trees. A created checkpoint
  answers the paths it changed from the preceding checkpoint (`changedPaths`,
  one `git diff-tree`), or null for a session's first checkpoint or more than 100.
- `packages/vibe64-project/src/server/projectSourceMutationLock.js` serializes
  canonical source mutations across processes.
- Git upkeep. Git starts `git maintenance run --auto` after a commit, fetch or
  push, detached by default, and Vibe64 ends what a command leaves running when
  the command ends. Git 2.54's geometric repack writes a whole-repository pack
  and then writes the multi-pack index; a run ended that way left
  `objects/pack/multi-pack-index.lock`, every later run failed on it before
  deleting the old packs, and each commit added a full pack (one workspace's
  repository reached 216 packs, 43 GB). So every repository Vibe64 makes or
  owns has `maintenance.auto=false` in its own config and no Git starts
  maintenance there, the AI's included: session sources and connected copies
  (`git clone --config` in `cloneCanonicalSource` and the local-source clone),
  a local folder Vibe64 itself runs `git init` in, the canonical repository and
  its `backups.git` (`canonicalRepositoryInitializeScript`), the GitHub mirror
  (its clone, and each refresh for one made before), and the initial project's
  temporary repository (`gitUpkeep.js`'s `GIT_CLONE_MAINTENANCE_OFF_ARGS` and
  `GIT_MAINTENANCE_OFF_CONFIG_ARGS`, the one place that names the setting).
  When no process holds the repository, the upkeep also removes what a killed
  repack left (`objects/pack/tmp_*`, `.tmp-*-pack*`, `objects/bitmap-ref-tips_*`
  an hour old) and prunes unreachable objects older than two weeks. Before
  its upkeep of `backups.git`, `pruneCanonicalBackups` (`repositoryStorage.js`)
  removes the backup refs nothing needs: a branch's backup whose commit the
  branch still contains (a fast-forward's old tip) at any age, and of the rest
  those past each ref's newest 50 that are older than 90 days, in one listing,
  one `name-rev` per branch and one `update-ref --stdin`.
  `upkeepIdleSessionRepositories` runs it for a session at a host's request
  when no agent run, Save or Update is going, with the plain local runner: its
  Git reaches no remote, so it needs no person's GitHub sign-in, and a session
  nobody has messaged yet is kept up too.
  Vibe64 runs the upkeep itself (`upkeepSessionRepositories` in
  `sessionRepositoryUpkeep.js`) once a Save, an Update, their recoveries or
  the pull-request Save has answered (`upkeepAfterSessionWork` in
  `serviceSessionWork.js`), and once a session's source is made, in the
  session's source, its connected copies, and the project's canonical
  repository with its backups or its GitHub mirror. The answer never waits for
  it: it is the editor's own tracked work (`createRepositoryUpkeep`, through
  `state.trackShutdownWork`), one run per repository at a time (a repository
  whose upkeep runs is skipped), and it takes no project lock, so no Save
  waits for it: Git's own locks keep maintenance safe beside other Git
  commands. The server's stop ends it at once: `close()` in
  `serviceShutdown.js` aborts `state.shutdownSignal` before it waits for the
  tracked work, and that signal stops upkeep's running Git (the command's
  `signal`) and the repositories not reached yet, so a planned restart or a
  release never waits for a repack; the lock a stopped Git leaves is cleared by
  the next upkeep, since nothing else maintains these repositories. For each repository `upkeepGitRepository` sets the
  setting again (so repositories made before get it), removes the pack locks
  and `gc.pid` a dead run left (`clearStaleGitLocks`) only while no process
  may hold them (`lockHolder`): none has a file inside the Git folder open, and
  no Git process (its `comm` or `exe` is `git` or `git-*`) works inside the Git
  folder or work tree. A shell, an AI, a Preview or the helper waiting for a
  Save, working in the work tree, holds no Git lock. `/proc` is injectable for
  tests; another account's processes are not readable and do not count. Then
  it runs `git -c maintenance.autoDetach=false maintenance run --auto` in the
  foreground, each Git command a finite job of the session whose capture waits
  for what it leaves running, bounded only against a hang while the server
  runs (an hour, `GIT_UPKEEP_HANG_MS`). While a lock stays, maintenance does
  not run, since it would write another whole pack it could not replace. A failure is logged
  (`vibe64.git_upkeep.failed`, or `vibe64.git_upkeep.locks_held` naming the
  process) and never reaches the work it followed; the next one tries again
  (`tests/server/gitUpkeep.unit.test.js`, `gitUpkeepSave.integration.test.js`,
  `vibe64SessionSourceGit.unit.test.js`, `repositoryStorage.unit.test.js`).
- `scopedSessionWorkCommand()` assigns one semantic operation identity plus
  project and session ownership to repository operations. Inspection and update
  checks enter the managed host once through `runSessionWorkOperation()`. Save
  uses one managed checkpoint-and-summary job before its temporary naming turn
  and one managed publish-and-reconcile transaction under the project source
  lock. A deterministic private prepared-commit ref supplies restart evidence;
  disposable mirror refresh is deferred until after Save.
- Save and Update refusals (`saveError()`) are AppErrors with their
  own code: a 409 conflict, or 400 for a bad request and 404 for a change that
  is gone. Git command and helper failures are 500s with
  their message shown. The repository helper process reports a refusal's
  status and message code, so `runSessionWorkOperation()` rethrows it unchanged.
- `codexGitCommand.js` reads a GitHub actor's token (`gh auth token`) as that
  person, a managed job, and keeps it in memory for five minutes per actor and
  tool home, so repeated session-work operations and the agent's GitHub Git
  commands reuse it. The update probe's GitHub head read uses it in this
  process, only as that request's Authorization header and only for
  https://github.com, the host Git's credential helper serves. A command or
  head read GitHub rejects as unauthenticated (401, failed authentication, bad
  credentials) drops that actor's token, so the next operation reads it again.
  It is never written to disk or logs; the actor authorization hook still runs
  for every operation.
- Writes that record commits (Save, Update and its recovery, in the session's
  own repository or a connected copy) ask `sessionWorkSaveContext()` with
  `createsCommits`; checks, probes and inspections do not and read nobody's Git
  identity. The author is a GitHub session's Git actor, whose credential
  publishes the commit, or for any other repository mode the person asking.
  Where each person has their own OS account (the user credential scope) these
  writes run as the workspace service, so the author's `user.name` and
  `user.email` are read as that person in their tool home every time such a
  write starts: Save Git identity applies to the next Save. Git's exit 1 (none
  set) leaves the gateway's stand-in, named after that person. A read that
  fails (a timeout on a busy host, any other error) uses that person's last
  answered read since the server started, kept in memory per person and tool
  home and replaced by every answer, "not set" included; with no answer yet the
  write is refused before a commit (`vibe64_session_git_author_unavailable`).
  Each failed read logs `vibe64.session_git_author.read_failed`, without the
  name or email. Where Vibe64 runs as the person, the gateway reads their Git
  config itself.
- `repositoryUpdateProbe.js` keeps one probe timer per project in use: a
  browser's realtime project watch, authorized as the `api`-only action
  `vibe64.sessions.project.watch` (a session watch starts no probe), or an
  agent turn that a
  turn-active session event announced and the probe still sees running. The
  sessions service's `probeRepositoryUpdates()` reads every open session's heads
  through the terminals' `readSessionAuthorityHeads()` (one head read per
  authority with a 20-second limit, made as a session's recorded Git actor
  without recording one: `githubRemoteHeads.js` posts one ls-refs request to a
  https://github.com remote with that actor's token unless
  `fetchReachesGithubAsGit()` finds a proxy the server's fetch would not use;
  any other authority, or that case, runs `git ls-remote`) and
  calls the ordinary forced `checkSessionUpdates()` for a moved head. It skips a
  session whose Save, Update or renewal is running. A failure publishes
  `session-repository-check-failed` with `repositoryUpdateCheckError` only when
  its message changes.
