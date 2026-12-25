# Isolated work sessions

Each coding task can use a recoverable source workspace that is isolated from
the canonical project and from other sessions.

Main and temporary browser conversations request pages of ten real messages.
JSKIT's transcript reader counts a user request and an assistant answer separately;
reasoning and commentary remain visible without consuming this allowance. Its
opaque next-page cursor can split a stored turn, and browser page merging restores
that turn without dropping either half. No saved history is rewritten.

## Sources

- `packages/vibe64-sessions/src/server/sessionActions.js`
- `packages/vibe64-sessions/src/server/inputSchemas.js`
- `packages/vibe64-sessions/src/server/inputPatterns.js`
- `packages/vibe64-sessions/src/server/assistantContracts.js`
- `packages/vibe64-core/src/server/actionContext.js`
- `packages/vibe64-core/src/server/projectState.js`

- Main: `packages/vibe64-sessions/src/server/service.js`
- `packages/vibe64-sessions/src/server/sessionCatalogue.js`
- `packages/vibe64-sessions/src/server/sessionCreation.js`
- `packages/vibe64-sessions/src/server/sessionPolicySlots.js`
- `packages/vibe64-sessions/src/server/sessionArchive.js`
- `packages/vibe64-sessions/src/server/Vibe64SessionsFeature.js`
- `packages/vibe64-sessions/src/server/sessionStartupRecovery.js`
- `packages/vibe64-sessions/src/server/sessionResults.js`
- `packages/vibe64-sessions/src/server/sessionRenewal.js`
- `packages/vibe64-sessions/src/server/sessionRenewalWorkflow.js`
- `packages/vibe64-sessions/src/server/sessionRenewalScheduler.js`
- `packages/vibe64-sessions/src/server/sessionRenewalActors.js`
- `packages/vibe64-sessions/src/server/sessionRenewalAdmission.js`
- `packages/vibe64-sessions/src/server/sessionRenewalPredecessor.js`
- `packages/vibe64-sessions/src/server/sessionRenewalSuccessor.js`
- `packages/vibe64-sessions/src/server/sessionRenewalRestoration.js`
- `packages/vibe64-sessions/src/server/sessionRenewalCompletion.js`
- `packages/vibe64-sessions/src/server/sessionRenewalAccess.js`
- `packages/vibe64-sessions/src/server/sessionRenewalRules.js`
- `packages/vibe64-runtime/src/server/runtime.js`
- `packages/vibe64-runtime/src/server/sessionRuntimeRenewal.js`
- `packages/vibe64-runtime/src/server/sessionStore.js`
- `packages/vibe64-runtime/src/server/sessionRecords.js`
- `packages/vibe64-runtime/src/server/sessionRecordFiles.js`
- `tests/server/sessionMetadataReads.unit.test.js`
- `tests/server/sessionUnchangedWrites.unit.test.js`
- `packages/vibe64-runtime/src/server/agentRunStates.js`
- `packages/vibe64-runtime/src/server/workingTurns.js`
- `packages/vibe64-runtime/src/server/sessionCreation.js`
- `packages/vibe64-runtime/src/server/sessionListing.js`
- `packages/vibe64-runtime/src/server/sessionArchivePublishing.js`
- `packages/vibe64-runtime/src/server/sessionRenewalTransitions.js`
- `packages/vibe64-runtime/src/server/sessionRenewalArchives.js`
- `packages/vibe64-runtime/src/server/sessionSourceRecovery.js`
- `packages/vibe64-runtime/src/server/sourceCommand.js`
- `packages/vibe64-runtime/src/server/currentSessionRecords.js`
- `packages/vibe64-runtime/src/server/sessionLocks.js`
- `packages/vibe64-runtime/src/server/sessionWorktreeArchive.js`
- `packages/vibe64-runtime/src/server/sessionTempFolder.js`
- `packages/vibe64-runtime/src/server/unusedFiles.js`
- `packages/vibe64-runtime/src/server/connectedRepositoryCopiesUpgrade.js`
- `packages/vibe64-runtime/src/server/sessionTempFolderUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261124-session-temp-folders.js`
- `tests/server/sessionTempFolderUpgrade.unit.test.js`
- `packages/vibe64-runtime/src/server/sessionSecretsUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261203-session-secret-values.js`
- `tests/server/sessionSecretsUpgrade.unit.test.js`
- `tests/server/vibe64Runtime.unit.test.js`
- `tests/server/vibe64SessionStore.unit.test.js`
- `tests/server/assistantRoutingStateInventory.unit.test.js`
- `tests/server/vibe64SessionStorageLifecycle.unit.test.js`
- `tests/server/vibe64SessionArchiveFailures.unit.test.js`
- `packages/vibe64-terminals/src/server/sessionNaming.js`
- `packages/vibe64-terminals/src/server/agentHelperCommand.js`
- `server/lib/agentSpecCli.js`
- `packages/vibe64-genesis/src/server/agentSpecs.js`
- `packages/vibe64-terminals/src/server/agentSpecs.js`
- `packages/vibe64-source-editor/src/server/agentSpecs.js`
- `tests/server/vibe64AgentSpecs.unit.test.js`
- `packages/vibe64-terminals/src/server/assistantHelperTurn.js`
- `packages/vibe64-terminals/src/server/agentSessionCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionCommandRun.js`
- `packages/vibe64-execution/src/server/fileWake.js`
- `tests/server/fileWake.unit.test.js`
- `tests/server/sessionCommandResultWait.unit.test.js`
- `tests/server/shortPollRule.unit.test.js`
- `packages/vibe64-terminals/src/server/agentCommandDatabaseServers.js`
- `tests/server/agentCommandDatabaseServers.unit.test.js`
- `packages/vibe64-terminals/src/server/helperCommandGroups.js`
- `packages/vibe64-terminals/src/server/serviceHostSlots.js`
- `packages/vibe64-terminals/src/server/sessionCommandRuns.js`
- `tests/server/helperCommandGroups.unit.test.js`
- `tests/server/hostExtensionExports.unit.test.js`
- `tests/server/sessionNaming.unit.test.js`
- `tests/server/sessionRename.unit.test.js`
- `tests/e2e/session-naming.spec.ts`
- `src/components/studio/vibe64-session/Vibe64RenameSessionDialog.vue`
- `packages/vibe64-terminals/src/server/sessionSource.js`
- `packages/vibe64-terminals/src/server/sessionSourceCommands.js`
- `packages/vibe64-terminals/src/server/clonedDefaultBranchUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261030-cloned-default-branch.js`
- `tests/server/clonedDefaultBranchUpgrade.unit.test.js`
- `packages/vibe64-terminals/src/server/serviceSessionAccess.js`
- `packages/vibe64-terminals/src/server/serviceSessionTerminals.js`
- `packages/vibe64-terminals/src/server/sessionTerminalCleanup.js`
- `packages/vibe64-terminals/src/server/sessionGitCommandActor.js`
- `packages/vibe64-terminals/src/server/projectStackInspection.js`
- `src/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue`
- `src/components/studio/vibe64-session/Vibe64SessionToolbar.vue`
- `src/components/studio/vibe64-session/Vibe64SessionArchiveDialog.vue`
- `src/composables/useVibe64SessionPanel.js`
- `src/lib/vibe64SessionRepositoryWorkState.js`
- `src/lib/vibe64SessionPanelModel.js`
- `tests/client/vibe64SessionPanelModel.vitest.js`
- `tests/client/useVibe64SessionPanel.vitest.js`
- `src/composables/useVibe64SessionRuntimeHost.js`
- `src/components/studio/vibe64-session/Vibe64SessionRuntimeHost.vue`
- `src/components/studio/Vibe64SessionPanel.vue`
- `src/components/studio/Vibe64UnavailableSessions.vue`
- `src/lib/vibe64SessionInfo.js`
- `tests/client/vibe64SessionInfoPage.vitest.js`
- `src/lib/vibe64SessionSaveTarget.js`
- `src/components/studio/vibe64-session/Vibe64SessionSaveTarget.vue`
- `tests/client/vibe64SessionSaveTarget.vitest.js`
- `src/lib/vibe64SessionTooltip.js`
- `src/lib/vibe64SessionFocus.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue`
- `src/composables/useArchivedVibe64Sessions.js`
- `src/composables/useArchivedVibe64ConversationHistory.js`
- `src/composables/useVibe64SessionRenewal.js`
- `src/composables/useVibe64SessionRenewalZap.js`
- `packages/vibe64-terminals/src/shared/conversationZap.js`
- `src/components/studio/vibe64-session/Vibe64ContextZap.vue`
- `src/composables/useVibe64SessionRenewalDraft.js`
- `src/composables/useVibe64SessionRenewalPolling.js`
- `src/composables/useVibe64SessionRenewalSuccessor.js`
- `src/components/studio/vibe64-session/Vibe64RenewalAssistantSelector.vue`
- `src/composables/useVibe64RenewalAssistantChoice.js`
- `src/composables/useVibe64SessionRepositoryStatusRegistry.js`
- `src/composables/useVibe64SessionData.js`
- `src/composables/useVibe64SessionCreation.js`
- `src/composables/useVibe64SelectedSessionRenewal.js`
- `src/composables/useVibe64SessionAddress.js`
- `src/composables/useVibe64CurrentSessionPublication.js`
- `src/lib/vibe64SessionListLookup.js`
- `src/composables/useVibe64SessionDialogs.js`
- `src/lib/vibe64SessionArchiveState.js`
- `src/composables/useVibe64SessionSelection.js`
- `src/composables/useStoredSelection.js`
- `src/lib/vibe64CurrentSessionPublisher.js`
- `packages/vibe64-sessions/src/server/lastOpenedSession.js`
- `tests/server/lastOpenedSession.unit.test.js`
- `tests/client/vibe64SessionCreateUi.vitest.js`
- `tests/client/vibe64SessionSelection.vitest.js`
- `tests/client/vibe64SessionCreation.vitest.js`
- `tests/client/useVibe64SessionData.vitest.js`
- `tests/client/vibe64SessionAddress.vitest.js`
- `tests/e2e/session-address.spec.ts`
- `tests/client/useVibe64SessionDialogs.vitest.js`
- `tests/client/vibe64SessionArchiveState.vitest.js`

## Public contract

Zap context, the Renew dialog's other choice (`useVibe64SessionRenewalZap.js`), posts one operation id per dialog
opening to `POST /sessions/:sessionId/conversation/zap` (action `vibe64.sessions.conversation.zap`, project access,
no assistant tool; `sessionMessages.js` `zapSessionConversation`). The terminals' `zapAgentConversation`
(`serviceAgentConversations.js`) replaces the session's native conversation through the existing replacement, with
the one-line handover `zapHandover()` (`conversationZap.js`), with every replacement refusal. Like a replacement, it
asks the AI (access, its goal, its native work, its temporary chats) before taking the agent-write lock, so a message
sent meanwhile goes through, and holds the lock only for the switch, after checking again what a message or goal could
have changed meanwhile: a turn started while the goal was read refuses "Stop native work and close its terminal before
replacing context." A session with no native conversation answers `zapped: false`, a retry of the same
operation finishes or returns that replacement, and a zap while an earlier zap still waits for its first message (the
dialog reopened, a new operation) returns that waiting zap. A zap writes the chat's notice at that point,
`zapNotice()` worded from the handover's time, as a system message whose id is the zap's operation id
(`conversation-zap-<operationId>`), so a retry adds none and writes one a lost write left out, and publishes it to open
chats as an `upsert-turn` patch. Its turn keeps the time as `vibe64ContextZap: { at }`, which
`vibe64ConversationPresentation.js` hands to `Vibe64ContextZap.vue`: a tonal info box, like a turn interruption's, with
`zapNoticeText()` on the viewer's own clock. The fresh conversation's first message carries that line and none of
the chat: `mainConversationBinding.js` gives the catch-up a budget of JSKIT's empty envelope for a zap's handover, for
hosts without context usage (OpenCode) only while a zap awaits its first message, so their 30-message window is
otherwise unchanged. Other engines' and Codex providers' earlier conversations stay bound. Tests:
`vibe64TerminalSessionWorkAdmission.unit.test.js`, `conversationReplacementLock.unit.test.js`,
`claudeStreamJson.unit.test.js`, `assistantChangeover.unit.test.js`, `vibe64SessionsDirect.unit.test.js`,
`useVibe64SessionRenewal.vitest.js`, `vibe64SessionRenewalUi.vitest.js`, `vibe64ConversationPresentation.vitest.js`.

Source creation refuses any existing destination before preparing a Git baseline
or refreshing a mirror. An existing checkout, including one left unattached by
an interrupted attempt, is recovery work, not permission to reset its branch.
Calling source creation again cannot replace commits, staging or files.

Every new session source (ordinary, practice, PR, chosen-branch and renewal, from the local-source clone or the canonical clone with or without
the mirror reference) works only on `vibe64/<sessionId>`. Right after that
branch is checked out at the verified baseline, source creation deletes the
clone's local copy of the branch it cloned (`source_default_branch`) with
`git branch -d`, which also removes its `branch.<name>.*` configuration. Nothing
advanced that copy, so it misled people and assistants; the remote-tracking
`origin/<name>` and `origin/HEAD` refs stay. Deletion is local and needs Git
proof: HEAD is the session branch (not the cloned branch or detached) and every
commit on the copy is also on `origin/<name>` or the recorded baseline commit.
Otherwise the copy is kept. `source_default_branch_local` records `removed` or
the reason (`kept_head_on_default`, `kept_head_detached`,
`kept_session_branch_not_checked_out`, `kept_unpublished_commits`, `absent`,
`git_failed`). A failed step never fails creation. Save, Update and version
history read recorded commits and explicit remote refs, never that local branch.
Each connected copy gets the same treatment when it is made. Every session
source and connected copy is cloned with `maintenance.auto=false` in its own
config, so no Git there starts the detached maintenance whose ended runs left
locks behind; Vibe64 runs that upkeep itself when it makes the source and after
each Save and Update (Review and publish session work, Git upkeep).

Session sources created earlier still had that copy. The one-time
`20261030-cloned-default-branch` state upgrade gives them the same treatment:
Terminals' `clonedDefaultBranchUpgrade.js`, supplied by `bin/upgrade-state.js`,
walks every project's active sessions, takes each session clone's checkout from
Core's `sessionSourcePath` rule (wherever `source_path` points), and decides
with the same `clonedDefaultBranchProof` and `git branch -d`, using the
recorded `base_commit` and `branch`. It skips, and reports, sessions with a
recorded outcome, a status other than active or blocked, a missing checkout or
incomplete source metadata. Before each removal it writes and verifies a private
backup of the ref and its configuration; it then records the outcome in
`source_default_branch_local` through the session store, with the same values
as creation. A Git failure records `git_failed` for that session only.
`docs/state-upgrades.md` has its backup format, retry and recovery.

A session keeps its own copy of each repository its `vibe64.connections.json`
lists, at `<session>/connected/<name>`, beside `source` and outside its Git
worktree (Core's `sessionConnectedCopyPath`; the name is the lowercased last part
of `owner/name`). The `connected_copies` metadata records each copy as
`{ repository, branch, path, baseCommit, canonicalCommit }`. Core's
`sessionConnectedCopies` validates it and refuses an invalid record rather than
hide a copy's work, and `recordSessionConnectedCopyCommits` updates single
copies under the session lock so writers of different copies keep each other's
commits. Terminals makes the copies during workspace preparation and covers them
in Save, Update, update checks, inspection and turn checkpoints (see
`genesis/program/source/save-work.md`). No session of another project is created,
linked or changed for them.

Archiving saves each copy's recovery beside the source's: Runtime's
`saveConnectedCopiesRecovery` records `connected_copies_recovery`, with each
copy's branch bundle, worktree patch and untracked-file archive under
`recovery/connected/<name>/`, and its turn checkpoints in Project Backups (see
the checkpoint backup below), then removes the `connected` folder with the
source. Renewal requires every copy clean, saved and current, because the
renewal rules read the session's own inspection and update check, which include
the copies. It keeps their recovery, stages the `connected` folder beside the
source as `connected.renewal-<id>`, restores it when the renewal fails and
removes it once the predecessor's archive is published. The session's temporary
folder, `v64s-` and 12 hex digits of the session folder's path in the editor's
own TMPDIR (`sessionTempPath`, `sessionTempFolder.js`), is the TMPDIR of the
AI's commands, made on its first shell command. A managed host also binds it
at `/tmp` in every unit of the session (`BindPaths=<folder>:/tmp` in
`managedExecution.js`, TMPDIR keeping its real path), and the editor reads a
`/tmp` path such a session's process sends as that folder; with no units, as on
a person's own computer, `/tmp` stays the machine's own. Nothing in it outlives a day
unused, whatever made it (a compile cache, a build's scratch files):
`expireSessionTempFiles` applies `unusedFiles.js`'s `expireUnusedFiles`, the
rule a host's shared caches follow too: a regular file whose modification and
access times are both over a day old and which no process of the account holds
open goes, then empty folders, never following a link; a top-level folder
holding a program (an executable file) is one installation, kept whole while
anything in it was used and removed whole once nothing was; an npm cache (`_cacache`) that loses content loses its
whole index (`index-v5`) too, since npm fails on an index entry whose content went. A host runs it hourly. It is short whatever the
workspace, project and session are named, so a Unix socket a command makes
below it fits 107 bytes; a TMPDIR too long for that stops the AI at its start
and each command (`vibe64_session_temp_folder_too_long`), naming the longest
TMPDIR that fits, and is never shortened. It is never part of a recovery,
and archive, renewal's removal and the archive of a session whose source creation
failed remove it with `removeSessionTempFolder`. They then remove the
session's own folder around them with `removeEmptySessionSourceFolder`, a plain
`rmdir`: only once nothing is left in it, so anything else there stays. The
successor carries no `connected_copies`; its preparation copies the
repositories again from their mains.

The `20261106-connected-repository-copies` state upgrade retires the session
links copies replaced. Runtime's `connectedRepositoryCopiesUpgrade.js`, supplied
by `bin/upgrade-state.js`, removes `connected_sources`, `connected_contribution`,
`connected_submissions` and `connected_session_name`, with the cached
`repository_update_check`, from active and blocked sessions after writing and
verifying a private backup of every value it changes. For a former consumer it
also clears the stored preparation's `recipeHash`, so its next preparation makes
copies. Sessions in other states are skipped and reported. It moves no files and
uses no network. `docs/state-upgrades.md` has its backup format and recovery.
Sources: `packages/vibe64-core/src/server/projectRepository.js`,
`tests/server/vibe64SessionWorktreeArchive.unit.test.js`,
`tests/server/vibe64SessionRenewalArchive.unit.test.js` and
`tests/server/connectedRepositoryCopiesUpgrade.unit.test.js`.

The `20261124-session-temp-folders` state upgrade removes each session's old
temporary folder, `tmp` beside its recorded managed checkout, with what it
holds and no backup (throwaway files, which archive removes without a copy
too). Runtime's `sessionTempFolderUpgrade.js`, supplied by
`bin/upgrade-state.js`, leaves a link or file of that name, never following a
link, and reports a folder it cannot remove; without it the old folder would
keep the session's folder from being removed at archive. Sources:
`tests/server/sessionTempFolderUpgrade.unit.test.js` and
`tests/server/sessionTempFolder.unit.test.js`.

Removing a session's temporary folder (archive, renewal, project deletion) also
removes the session's folder of given values, `v64-session-secrets/<the
temporary folder's name>` beside it (`sessionSecretsPath`, which the secret
questions write). Sessions of different people are walled from one another,
and one person's sessions stay one another's (Execution's `sessionView.js`,
since the security pass of 24 Dec 2026): a unit of a session sees each
project's `sessions/active`, each folder of the session helpers (controls,
wrappers, uploads) and the sessions' secrets folder empty and read-only, with
only its own person's sessions' folders bound back, and every other session's
temporary folder there at its start hidden. So a session's given values are
seen only by the same person's sessions. The person is the session's trusted
`created_by` record (Terminals' `sessionViewResolver.js`, installed where
managed execution and the project catalog are on); a renewal's successor takes
its predecessor's, and the `20261224-session-creators` state upgrade fills it
for renewed sessions from the trusted renewal records. A session with no
recorded `created_by` is placed with the workspace owner's sessions but is
never an owner session (`ownerSession` is true only when the recorded
`created_by` is the owner), so it gets none of the owner's credentials
(`ownerCredentialLines`, the `editor-private/owner-credentials` bind only an
owner session receives). A unit of no session (the editor's own work) keeps
the whole view; a managed service sees the sessions' secrets folder as an
empty, read-only folder (`sessionSecretsLines`; [Secret
questions](../operations/secret-questions.md)). The shared engine runtimes
(Codex's app server, OpenCode's server) still serve every person's sessions,
so their own file tools are not walled (the owner's decision of 24 Dec 2026: no engine per person) (`docs/managed-session-filesystem-contract.md`). The
`20261203-session-secret-values` state upgrade renames each session's values
from `secrets` in its temporary folder, where release 22 kept them, into that
folder, whole and unread: it gave the values a folder of their own outside the
temporary folder, not secrecy from the workspace's other sessions. Runtime's
`sessionSecretsUpgrade.js`, supplied by `bin/upgrade-state.js`, leaves a link,
a file, or a folder others may enter of that name, never following a link, and
stops at values in both places or a sessions' secrets folder it did not make.
Sources: `tests/server/sessionSecretsUpgrade.unit.test.js` and
`tests/server/secretQuestions.unit.test.js`.

Archiving never Saves. The archive confirmation receives the archived session's
repository work state from the panel's session list. Unsaved work, such as an
applied starter, is named with its change count and the confirm action reads
Archive without saving; an unconfirmed state says the work is not known to be
saved. Either way that work stays only in the source-recovery artifacts, which
the archived-session view cannot restore to the project, and a new session
starts from saved canonical source.

No interrupted Close enters an archive. Before Archive session stops a session's
work (`sessionArchive.js`), and before renewal confirmation or a pre-acknowledgement
Retry freezes the predecessor (`sessionRenewalPredecessor.js`), the terminals'
`finishInterruptedClosesBeforeArchive` finishes each closing chat or AI task with
its native conversations; one that cannot finish stops the archive or renewal,
retryably, with the session open. The archive's lock and the renewal's
predecessor idleness check refuse a closing record that appeared meanwhile
([temporary assistance](../conversation/temporary-assistance.md)).

The Store retains its existing filesystem creation lock through Runtime source
initialization, outside the publication mutation queue so ordinary metadata
writes can finish. Session lists omit records whose creation lock still has a
live or unconfirmed owner. Success and recorded creation failure release the
lock and expose the original result; an abandoned lock does not hide a missing
checkout after interruption. No new persisted status or read-time repair is used.

Session URL selection initializes the current session and follows subsequent
navigation. Available-session reconciliation preserves a newer explicit tab
selection instead of repeatedly restoring the session from the earlier URL.

The address names the session on screen (`useVibe64SessionAddress.js`), so a
reload, a copied link or the address opened again shows it. The session
collection is the address's one writer of `?session=`: whenever its selection
moves to another listed session (a tab, a new session once listed, the session
before an archived one, the fallback for a session that has gone or belongs to
another project), an address naming a different session is replaced (never
pushed, as Colleague's write-back of the chat is) with the shown one, without
the previous session's `?conversation=` and `?chat=`; when
the page shows none, the address loses its session. A change still pending when
the page closes or the project changes is cancelled (a one-off `beforeResolve`
guard), so it cannot overwrite the newer address. An address that moves (a
link, Back, a navigation) leads instead and the selection follows it. An address
without a session keeps none: the project opens the last opened session. A host
that keeps the conversation in the address writes the shown session's
chat once the address names that session. A page's address
(`/app/project/<slug>/dashboard/pages/<page id>`) is the one it leaves alone:
a page belongs to the project, not to a session, so its address names the page
and nothing else, and a link to it opens in its receiver's own last opened
session. A session such an address was opened with (a refresh run's AI task)
stays.

Each person's last opened session per project is server state owned by Sessions
(`lastOpenedSession.js`): one small JSON record per person under the project's
runtime state (`last-opened-sessions/<sha256 of uid or username>.json`; the
standalone editor, which has no signed-in user, uses `local`). It is never stored
in a session. The existing current-session publication (`PUT /sessions/current`)
records the requested session after the runtime accepts it, also while another
session is pinned; it skips the write when the record already names that session,
serializes writes per record and never records an empty selection. The session
list reports `lastOpenedSessionId` for the acting person only while it names one
of the listed open sessions; a missing, damaged or unreadable record reports none.
The project page's session collection is the single owner of the choice: it
re-reads the list on every visit and keeps its initial loading state until that
read completes, because a cached list may carry a stale record. Without a session
in the address it then selects the remembered session, otherwise the last
listed session; an explicit `?session=` wins and is published, so it becomes the
remembered one. This tab's stored selection only mirrors the choice for other
readers in the tab (Env, preview identities); it no longer restores the project's
session, and no runtime mounts before the list names the selected session.

The session collection's existing completed-renewal reconciliation selects the
exact unique `renewed_from` successor. A renewal goes on with the same work in
its successor, so an address naming the renewed session, gone from the list,
hands over to the successor with its `?chat=` and `?conversation=` only once
the renewal confirms it (`selectionRenewalConfirmed` in
`useVibe64SelectedSessionRenewal.js`: completed, from the session the shown one
was renewed from, naming exactly the shown one, the list's only successor);
only a switch the person makes drops the chat. While the renewal is running or
failed, the selection, and so the address, keeps the predecessor; while it is
unconfirmed (none known, or naming another successor) the address keeps it even
when the collection's fallback selects the listed successor. The original
runtime-host renewal selection callback and controller fences are unchanged.

The mounted runtime respects an explicitly empty navigation projection in both
the session toolbar and dashboard. Only an omitted projection uses the full
session list. Navigation does not mutate the authoritative session collection,
cancel its work, or replace the runtime's exact selected-session identity.

The panel lists, retains and selects only the project's own sessions through its project-scoped sessions
API; one load error covers its hosts. Ordinary New session, renewal and archive
are not lesson operations.

Session and temporary-conversation actions resolve their project and acting user
through the shared action boundary. The acting user is trusted context, never
an action argument. HTTP URL selection and explicit action selection must agree;
automation enters the same project context as HTTP. Hosts recheck authentication
and project access before each execution. Ordinary product handlers must invoke
their owning action; custom transports may retain their transport adapter.
Session actions validate complete operation arguments in create mode after the
HTTP adapter has combined route IDs with body/query fields. Patch transport
validation cannot make a required action target or guard optional.
The assistant capability catalogue is the exception to project scope: it uses
current actor access and does not need a project or coding session. Both the
existing session picker and the global Colleague picker call that same action.

Session creation is available through that same action to the product operator.
Its result reports the actual session identity and workspace preparation state;
starting preparation does not claim that the session is ready. The ordinary
source, resource, database-policy and assistant-access checks still apply.
The creation dialog uses its existing pending state to prevent outside-click,
Escape, Close and Cancel dismissal until creation succeeds or fails. Success
closes the dialog; failure leaves the selection available for retry or dismissal.

The page's create (`POST /sessions`) runs `vibe64.sessions.create.start`, which
the assistant's tools do not offer, with a `requestId` the page makes for each
creation (`startSessionCreation` in `sessionCreation.js`, a held request from
`heldRequests.js`). It answers with the created session when that comes within
two seconds, and otherwise `{ ok: true, creating: true, requestId, waitingFor }`
while the creation goes on (`assistant`, `session-policy`, `source`, then
`workspace-setup`): a hosted workspace's edge ends a request after about a
minute, while making a large project's source and its connected copies takes
longer. The page (`useVibe64SessionCreation.js`, `followHeldRequest` in
`vibe64HeldRequest.js`) sends the same request again with `repeat: true`, which
joins the creation or reads its outcome for fifteen minutes after it ended and
never creates a second session, also after an answer that never came back
(status 0, or a 5xx without the server's code), and shows one outcome, never a
status code. A repeat this editor does not hold (it restarted, or the first
request never arrived) creates nothing and answers
`vibe64_session_creation_not_followed`, saying to check the session list. The
assistant's tool and the server's own creations run `createSession` and wait.
The `requestId` is optional on every held request (create, archive, Create pull
request, the database copilot's question): a request without one (a script,
the helper, a page cached before the release) runs and waits for its outcome as
before, is never joined, and a `repeat` without one starts nothing.

A session keeps one agent run per engine transport (`agent-runs/<transport>.json`)
for its whole life, and each run keeps the events of its last two turns: the
working turn and the one just ended, whose result-processed event a late result
of that turn still finds. A turn starts at an event in an active state after one
in an ended state. When a new turn starts, the store appends the events of the
turns before those two to the run's history, `agent-runs/<transport>.history.jsonl`
(one event per line, oldest first, synced before the run is published), which
no session read opens (`agentRunHistory.js`). The run's `eventHistoryBytes` says
how much of the history it wrote, so an append whose run never reached the disk
is cut off before the next one and each event is kept once. Opening or reloading
a session therefore reads, parses and returns two turns of each run, at one
stored turn as at a thousand, and a run event rewrites two turns, not the whole
history; the pages' session (`publicSession`) and Claude's turn updates carry
the runs' fields without their events, which no page reads. The
`20261125-agent-run-history` upgrade moved the earlier turns of runs that
earlier releases grew. Evidence: `tests/server/agentRunHistory.unit.test.js`
and `tests/server/agentRunHistoryUpgrade.unit.test.js`.

Pages and the assistant's tools also receive a session's metadata without the
values only the server reads (`sessionResults.js`): the session list and the
archived list through `publicSessionSummary`, a session's own read and every
answer built from a session through `publicSession`. The largest is
`assistant_changeover`, the record of what each AI engine has received of the
conversation, which holds a fingerprint for every message and so grows with the
conversation, past a megabyte for a session open for months; sent with every
list and session read, it made each refresh carry it (1.8 MB for a list of two
such sessions). The others are records that grow with use: a team's
`main_chat_approvals` (up to 200 messages with their texts, which pages read
from their own answer), the Preview's `output_target_restart_baseline` (every
changed server-side file with a digest of its content) and
`output_target_preview_restore`, the delivery records `held_agent_messages` and
`assistant_cancelled_messages`, `connected_copies` and
`connected_copies_recovery`, and `main_chat_note`. The server's readers keep
reading them from the store's session.
The same answers carry a session's workspace preparation without its record of
what it prepared, which only the next preparation reads, and the lists carry it
without its output, which a page shows only from the session's own read
(`genesis/program/execution/workspace-setup.md`).
Evidence: `tests/server/sessionPagePayload.unit.test.js`.

Each session read reuses the metadata values it read before while each value's
file keeps its identity (device, inode, size and modification time): every
writer, in the server or in another process, replaces a value by renaming a new
file over it or removes it, so a write makes the next read read back that one
file, not every value (93 on a session open for two months, 1.7 MB with its
changeover record), which an AI turn's frequent writes made every read do for
two seconds. A value whose file changed within the last two seconds is read on
each read until it settles: a timestamp step can be that coarse, and ext4 gives
a new file the inode a replaced one just freed, so two replacements within one
step can leave the identity a read saw. While the metadata folder is unchanged
since a read that found it settled, one stat of the folder stands in for every
value (`sessionRecordFiles.js`). Evidence:
`tests/server/sessionMetadataReads.unit.test.js`.

Session listing projects saved agent-run activity and its session revision into
`agentActivity`; unreadable activity remains unknown. The store remembers each
session's answer by its `agent-runs` folder (`readAgentRunActivity`) and reads
that session's runs again only after the store writes one of them or the folder
itself changes; a refresh reads no run files. The session limit's renewal
reservations come from session summaries (`listSessionsForRenewal`), which read
no runs or background tasks.
Session listing and inspection (`sessionCatalogue.js`) also carry `planChecking`:
whether the session's Main chat plan is Checking (its full test suite runs in the
background, paused or not, as Pause lets a running check finish), with
`planWaiting` (the wait's kind and why) while the plan waits for the person and
`planPaused` while the person paused it, from which `sessionWaitsForPerson`
reads whether the session needs them (a paused plan never does). All three are
read through the terminals service's `planState` from the plan's one small
record, one read per listed session beside its activity read, never the plan
text or history; an archived session, or a read that fails, has none
(`planChecking` `false`). The session tab reads it from the list item (refreshed by
`plan-state-changed`): it keeps the busy dot (with a still ring under reduced
motion), the tooltip "Waiting on background commands" and that phrase in the
tab's accessible name, while `agentThinking` keeps meaning an AI turn is at work.
Inspection also reports the chat's `fullTestSuiteEnabled` beside
`autoSaveEnabled`.
A tool that tells a host's work from outside the editor reads the same
answer with `readVibe64WorkingTurns({ systemRoot })` (`workingTurns.js`): each
project's active sessions whose Main chat is working, with when the turn
started (the first of the run's last events that are all active), and nothing
of a message or an error. It imports only Node and the run states
(`agentRunStates.js`, which `sessionRecordRules.js` validates by), opens runs
without following links, and counts a run over 4 MiB, which it does not read,
as working with its start unknown, so a tool deciding whether a restart would
interrupt a turn does not take it for ended. The same module's
`readVibe64ActivePlans({ systemRoot })` lists each active session whose Main
chat plan's Status is active, `{ projectSlug, sessionId, updatedAt }`, where
`updatedAt` is what the plan view says (its update record's time, or when the
plan was last saved without one; null when that record cannot be read). It
reads only Status lines and times, through no link, none of a plan over the
editor's 256 KiB plan limit, and remembers each file's answer until it changes
(as many as the runs). Evidence:
`tests/server/workingTurns.unit.test.js`.
The session-data owner
applies newer turn events to every listed session and refreshes on reconnect.
These project-scoped updates cannot be replaced by older responses or events.
Mounted runtimes still supply live conversation activity, and each toolbar
preserves other sessions' activity. Tabs therefore pulse even before being
visited and stop when their assistant finishes, without preparing unopened
chats or loading their conversation history.

The session inspection tool reports actual native turn activity and phase,
including its run identity and current routing status/mode. Main conversation
reading exposes up to six canonical turns per tool result, with bounded text,
explicit truncation and an older-page cursor. Neither result exposes private
provider bindings or raw session metadata. HTTP retains its existing full result
contract; these are action-owned assistant projections.
Open and archived session discovery expose sixty-item assistant pages using
`sessionOffset` and `nextSessionOffset`, with the complete session count and a
separate unavailable count. Native list order is preserved; new work or archives
can change pages between reads. Archived summaries include their archival time.
Ordinary action/HTTP results retain the full native lists. These are read-only
projections, with current project authority checked on every page.

Main Send/Steer and Stop are exposed through their existing named operations.
Send keeps the supplied message identity for normal retry behavior and returns
bounded admission/turn/routing facts; acceptance is not a completed response.
Stop affects that coding conversation, independently of Colleague and speech.
Required Main message and session identities are validated by the action's full
input contract, including for HTTP requests, before the service is entered.


Open-session and archive lists report unsupported runtime records, unexpectedly
missing open checkouts, and archived sessions they cannot open (one whose archive
could not be published, one whose archive record cannot be read) separately from
usable sessions. The existing summary reader can include these diagnostic entries
for presentation; operational lists retain only usable entries, and one unreadable
archive record never fails the whole list. Known source-creation failures and
in-progress archive operations keep their existing recovery paths. The UI retains
an attention notice with Check again and copyable project/session identifiers,
paths and recovery guidance for an administrator. A successful refreshed
inspection clears a resolved issue. Reads do not repair, migrate or delete
anything, with one exception: a list that includes archived sessions first
finishes publishing each session already archived but not yet packed into its
archive (`recoverSessionArchives`), as archiving itself would. One that still
cannot be published keeps its files where they are and is listed as unavailable,
and the next such list tries again. These unavailable records never become chat
or Preview targets through the notice.

`inspectCanonicalProjectStack` is a neutral saved-source inspection capability.
Its caller holds the existing project source lock. It reuses ordinary Add session
source selection, resolves the configured branch to an exact commit, and returns
normalized Stack components plus repository/branch/commit/check-time evidence.
GitHub is freshly checked through the existing credential and command boundary;
mirror objects never replace that authority. No assistant session or full working
checkout is created. Only ordinary current-format Genesis Stack inputs are
materialized, bounded to 128 files and 1 MiB, and removed in `finally`. Git object
transfers use the normal repository machinery and command timeouts; that input
limit is not a quota on Git pack downloads. A caller owns interrupted scratch
cleanup. This capability adds no automatic maintenance or retention policy to
standalone Vibe64.


Each session owns a `drop-zone` directory alongside its runtime records, outside
its repository. New sessions and renewal successors start with an empty exchange.
Ordinary session archives and prepared renewal snapshots omit it. Failed archive
publication retains the closing session's exchange; successful publication removes
it, including when the remaining closing tree is retained for lifecycle work.
Project archival also excludes these temporary exchanges. New mutations are
rejected once closing begins. An upload streams into the Drop Zone's incoming
folder without the mutation lease and takes it only to publish, so archival can
detach the session tree and remove the Drop Zone, staged item included, while an
upload is still streaming in; that upload's publish is then refused with
`vibe64_files_drop_zone_closing` and leaves nothing behind
(`tests/server/vibe64FileTransfers.unit.test.js`).


People can create, select, inspect, and archive sessions. A new session receives
its own Git source and stable identity. Creation starts main chat in Auto with
automatic save on (`resolveSessionStart`'s default mode and
`ASSISTANT_FINISHING_DEFAULTS`); a lesson starts in Junior with save off.
Colleague can also rename, archive and retry preparation through those same
session actions and their current access checks. Its result projection contains
bounded session identity, lifecycle and preparation status rather than private
paths, metadata or logs. Its archive tool directs it to inspect saved-work status
first and, when work is unsaved or unconfirmed, to report the count, offer Save
and archive only after the user confirms archiving without saving; this is
Colleague guidance, not a server guard. An accepted preparation retry does not mean it finished.
Retry consults the existing preparation owner's current readiness when the stored
attempt succeeded, allowing changed recipes or resources through the same admission
guard. A still-current or unconfirmed success cannot be rerun through that path.
The creation dialog names the main AI that main chat runs on, the owner setup's
Senior, with a separate **Change main AI for all sessions** link to AI setup;
without one it offers AI account management and creation stays disabled. It
reads saved assignments without live model discovery. For whoever manages AI
(the main view's `canConfigure`), **Change** opens the chat's Custom picker for
this one session and loads its choices only then; creation sends that applied
selection as `assistantSelection`, resolved against the same live catalogue as
Custom's Apply, and the new chat starts Custom. Applying main chat's own model,
**Use main AI** or reopening the dialog keeps the main AI. Accounts initializes only missing roles as part of explicit
creation. The central resolver chooses the owner's accessible Senior destination
before creating the workspace, and its credential identity is checked again.
A team member cannot choose main chat's model: outside a lesson their session
records main chat's starting model only, and nothing runs as them. Learning
requests Junior, and an unavailable destination fails before session creation,
preserving an already reserved lesson attempt for its existing Resume path.
There is no Training-specific routing fork. The optional catalogue branch choice is
independent of that AI choice and both survive creation. Opening a pull request
as a session uses the PR head, without offering a second branch destination.
Its conversation, source location,
agent activity, workspace preparation, and repository status remain available
across UI refreshes. Archiving stops active work, removes its active workspace,
and preserves the read-only history needed to recover its conversation and
understand what happened. Session History reads lightweight archive indexes and
shows the most recently archived session first.
If archiving fails after clearing the last selection, the original session is
selected again for recovery. A person already viewing another session keeps
that selection; the failed session's tab becomes available again.
Archived session detail reads the retained record and chat without asking a
native provider for live state; its source and native conversation can be gone.
Saved attachment reads likewise use the archive, without requiring a source
workspace. Expired payloads return 410 while their descriptions remain readable.

Routine session-detail refreshes read session and agent state without launching
Git source inspections. Source operations retain their explicit health checks;
chat updates do not need a new managed Git process to report activity.
When a source inspection does run, its unresolved-conflict listing is reused
until that session's `.git/index` file changes: Git records unmerged paths only
in the index and replaces that file on every write.
Both selected-session and toolbar work-status reads allow two minutes for the
sequential authenticated Git checks of connected repositories. Their existing
refresh queues and late-result guards remain authoritative; this per-request
deadline does not change the shared HTTP client's ordinary read timeout.
Already visited sessions keep their runtime hosts mounted under `v-show`.
Selecting one no longer reloads conversation history or unconditionally reconciles
its provider. Actor-scoped assistant-access and model-routing resources remain
subscribed while their host is hidden, so selection does not re-enable their
queries. Archive state and actor identity still govern those resources.
Confirmed repository checks are reused across selection; first checks, explicit
Refresh, source/canonical changes and bounded checks for out-of-band Git work
remain. The assistant connection owner separately prepares an unverified provider
after first loading, a real reconnection or an assistant-configuration change.
An admitted internal creator can supply a server-reserved session ID and optional
verified complete Git commit through the service's second options argument.
HTTP/action inputs cannot select that ID or internal commit. Every session
action names an existing session with one shared field (1 to 256 characters;
an optional one may be empty) and validates its complete input. A commit requires
the reserved ID and excludes caller branch/PR selections. Under the original
project policy lock, the store must prove creation state absent before any new
session metadata is written; missing authority or retained lifecycle evidence
refuses creation. The commit enters the existing source context, whose original
source owner materializes that exact object under its source lock after the
caller releases any earlier proof lock. The service still owns
actor, capacity, source preparation and publication policy. Setup or publication
failure does not falsify a session already saved. This seam alone adds no learner
start control or training operation.

The same `createSession` keeps a branch for a trusted server learning context
(a reserved internal ID, no raw source/branch/PR choices, Junior start and the
immutable binding created by Runtime/Store). No current route or Training
operation supplies that context: lesson preparation creates its practice
session through the ordinary source path with the ordinary Senior default, and
a lesson without an exercise creates no session. See
[Retained learning session binding](#retained-learning-session-binding).

Session text and metadata are replaced atomically and durably, like the store's
JSON records, through Core's atomic file writer. Concurrent readers see a
complete previous or next value during assistant changes; a failed replacement
or a power cut preserves the saved value. This does not make multiple
metadata files one transaction or change their saved format.

A session mutation raises the session's revision and rewrites its manifest
once, after its operation and every mutation nested in it, only when one of
them changed something (`sessionRecords.js`). A metadata value written as the
one already saved, a value removed that is not there, a name given only to an
unnamed session, a background task event its caller declines and a transcript
transaction that saved nothing (JSKIT writes the record only when a write
method ran; a message already saved is not written again) leave the revision,
the manifest and the value's file as they were; a transaction that changed only
an older turn kept in the chat's history, or a summary through one, saves after
JSKIT's own write and counts as a change (`sessionConversationStore.js`,
`chatHistorySegments.unit.test.js`). OpenCode's turn monitor writes
each completed answer again on every quarter-second poll, and each such write
took the session's lock and rewrote its manifest (three files replaced, two
disk syncs): a turn of six answers raised the revision 24 times a second, and
each raise made pages comparing revisions read the session again. A mutation
that gives no account of its changes still counts as one; one whose operation
writes only through the store's writers counts only theirs, as Codex's context
usage report (sent again, unchanged, when Codex replays a thread) and Claude's
and OpenCode's native metadata writes do. A mutation's answer that is the
session's names the revision that holds it either way, the raised one or the
one the session holds already, so a metadata write of the value already saved
answers the revision a change announcing it names, as any other write does
(`writeMetadataValue`). Evidence:
`tests/server/sessionUnchangedWrites.unit.test.js` and
`tests/server/vibe64SessionStore.unit.test.js`.

A session lock's owner record (`sessionLocks.js`) is published whole through
the same writer but never synced to disk (`durable: false`), and neither is its
release: after a power cut no process it names is running, and a lock whose
owner record is missing or unreadable counts as abandoned once its folder is
older than the two-second owner grace. A renewal takes some fifty locks, whose
owner records would otherwise be over a quarter of its disk syncs.

A scoped conversation write may supply captured turn metadata for a new
transcript block. Explicit message metadata and already saved block metadata
take precedence. Temporary native-history reconciliation uses this seam to retain
its request's answering AI and mode without changing the parent session or
rewriting historical attribution. The persisted metadata shape is unchanged.
Live OpenCode messages and turn activity, like Codex progress, do not reload the
project's session list. Routing progress refreshes the affected chat only. Durable
session changes and explicit list-refresh hints still update the session tabs and
creation policy.

Archive confirmation immediately selects the preceding available tab and leaves
the requested session gray and unavailable while its existing request runs.
Archive state and feedback belong to the project panel. With no selection, the
empty layout stays usable even when hidden runtimes are retained. Failure
restores the tab without stealing the current selection. A persistent line beneath
the tabs names each closing session, its last reported stage and elapsed time.
It starts immediately, survives reload through the stored operation, and does
not imply that elapsed time proves server activity. Completion removes the
progress line and the existing archive feedback announces the outcome.

Initial session loading stays visible until the session list resolves, including
when the remembered session's runtime mounts first. A mounted runtime alone does
not establish that session creation is unavailable.

Archive first checks pin and renewal protection under agent-write admission.
Pending Main and temporary routing is cancelled by its existing owner outside
that lock, so its own admission and completion callbacks can finish. The next
archive admission rechecks all guards; a newly replaced request requires Retry.
A stopped request retains its delivery evidence, but no longer blocks archive
once its routing helper and in-process task are cleaned up. Routing cleanup has
a 30-second response deadline; timeout preserves custody and the session for
retry. An already-closing temporary chat allows only routing-cancellation metadata
writes, without reopening it or admitting messages/selection changes.

The server records `session_archive_operation` before cleanup and uses the
closing marker to reject new work. Preview, active AI turns, and remaining tools
stop before resources and source are removed. Cleanup uses the saved session
context when interrupting its assistant,
including a cold manager after restart; cleanup must not default to another
engine merely because the conversation has not been opened in this process.
Terminals' session close runs every cleanup step even when an earlier one fails,
logs each failed step (`vibe64.session_close.step_failed`) and then reports one
error naming every failed step with its reason (a single failure keeps its own
code, status and `retryable`), so the stopping stage is retried
with the rest of the session already stopped. Archive's close also retires the
session's open temporary chat entries.
Durable stopping, resources, and source stages let startup resume interrupted
archives. An unreadable or unknown stage is refused with
`vibe64_session_archive_state_invalid` and kept as evidence; startup reports it
for that session and continues resuming the others. A failure retains its
stage and error for explicit retry; source recovery evidence keeps its protection
marker. Startup also finalizes interrupted archive publication from the immutable
closing tree, one session at a time: a session that cannot be published is
reported with its code while the others are published and open archives still
resume. Startup runs archive recovery and then renewal recovery inside the
selected project's context, so their session changes reach that project's pages
(`sessionStartupRecovery.js`), logs every
reported failure as the operational warning
`vibe64.sessions.recovery.session_failed` with its session and code, and stops
before the next step when the server shuts down. Archive tar work (check,
extraction and staging) keeps a refusal from the execution owner, such as a host
memory refusal, with its code and retryability; only tar's own failure reports
`vibe64_session_archive_invalid` for a check or
`vibe64_session_archive_read_failed` for an extraction. Each tar command is a
labelled managed execution: `session-archive-check` ("Checking a session
archive"), `session-archive-read` ("Opening an archived session") or
`session-archive-write` ("Writing a session archive"), so a host listing
executions can name it.
Start, each durable stage transition, completion, and failure publish a session
change with a list-refresh hint, which reaches the session's viewers and, as a
summary, every page with the project open. Reconnecting clients read persisted
state.

Archive lives in Sessions' archive module, one function per durable phase,
composed into the one session service, as renewal is.

The page's archive (`POST .../sessions/:sessionId/archive`) runs
`vibe64.sessions.archive.start`, which the assistant's tools do not offer, with
a `requestId` the page makes for each archive (`startSessionArchive`, a held
request from `heldRequests.js`). It answers with the archived session when that
comes within two seconds, and otherwise `{ ok: true, archiving: true, requestId,
waitingFor }` while it goes on (`session-write`, `stopping`, `preparing`,
`resources`, then `source`), as the hosted edge ends a request after about a
minute. The page (`useVibe64SessionDialogs.js`, `followHeldRequest`) repeats it
with `repeat: true`, which joins the archive or reads its outcome and never
archives again, also after an answer that never came back, and shows one
outcome in words. A repeat this editor does not hold answers
`vibe64_session_archive_not_followed`, saying to check the session list; startup
still resumes an archive whose stage it recorded. The tool and startup run
`archiveSession` and wait.

A host provides its preparation as the optional
`vibe64.sessions.archive-preparation` capability, resolved once when Sessions is
set up; it runs after terminal shutdown, under the existing agent-write lock and
before the next resource/source archive step. Every attempt invokes it, including
resumption at a later durable phase, so the callback must be idempotent and handle
already-removed source. Throwing or returning `ok: false` preserves the existing
archive failure/retry behavior. Without it an archive prepares nothing and does not
read the session for it; there is no maintenance policy.
A host may also provide the optional `vibe64.sessions.conversation-size`
capability (`SESSION_CONVERSATION_SIZE_TOKEN`, `conversationSize.js`): its
measure of one native conversation's bytes, from its own cache, which holds a
message at the conversation's 2 GB limit until Zap context (see the direct-chat
Program). Without it Sessions measures nothing (`measureNothing`).
Renewal invokes the same callback after predecessor shutdown and successor
acknowledgement, before source/archive preparation. It supplies `renewal: true`
and the existing renewal artifact reader/writer remains the persistence owner
for its quiesced predecessor. Callback failure uses the renewal rollback/retry
transaction. Successful committed maintenance publishes `session-archived` only
after removing the retained predecessor tree, making finalized archive access
available to embedding hosts.

The store's explicit `withArchivedSession(sessionId, operation)` serializes with
archive publication, rejects remaining active/closing trees, validates the
published archive and its archived status, and supplies full saved session
metadata plus temporary recovery paths. Extraction is removed after success or
failure. A scoped batch artifact publication capability copies verified regular
files into the extraction, validates and syncs a compressed replacement, and
publishes it atomically under the already-held archive lock. Hosts can preserve
native-only chat text in the canonical archive before provider retirement.
The archive's metadata, messages, index and original archival time stay unchanged.
An optional host callback checks capacity before extraction and replacement
compression under the archive lock; refusal preserves the published archive.
This is an archive access boundary,
not proof of native-provider ownership, writer shutdown, transcript completeness,
or permission to delete provider history. Consumers retain those responsibilities.
The API contract and retry constraints are in `docs/session-storage-lifecycle.md`.
Explicit attachment expiry uses that same finalized archive boundary. It builds
and validates a compressed replacement, keeps text, descriptions and other
artifacts, requires host confirmation, then publishes with one atomic rename.
The archive index and original archival date remain unchanged. No automatic
expiry policy or timer is installed.
Exact-path artifact expiry reuses the same publication owner and confirmation
boundary; hosts choose recovery files while retaining permanent text artifacts.
`withArchivedSession` also hands its operation both expiries
(`pruneArtifacts`, `pruneAttachments`) for its own extraction, so a host
publishes native artifacts and applies both expiries with one extraction; the
standalone prune operations open their own. Native inventory and retirement in
Terminals read the session summary to learn that it is archived, and retirement
accepts the host's already open archive (`archivedSession`) instead of
extracting it again. The archived session also carries its temporary chat and
AI task records (`conversations`): none continues after the archive, so their
native conversations are among its bindings, retired as the main chat's are,
while their records and saved history stay. Renewal carries none of them to the
fresh session, so the predecessor's archive covers all of theirs.

The chat header shares its available width among up to three session tabs,
reserving extra room for the selected tab's Archive action. The new-session
plus is hidden when those visible slots are full and returns when a slot opens.
The standalone shell places that same creation button beside the project name,
including with no open sessions. Only the selected runtime, or the empty state,
supplies it. Catalogue shells keep their existing placement. The relocation retains
creation permissions, pending feedback, the assistant dialog and the three-session
limit; compact Git controls leave space for the button on small screens.
Save sits directly beside the session actions so the tabs retain that space.
Session display names use the existing `label` metadata. After accepted delivery,
`createSessionNaming` checks the durable first user message, including rewound
turns, and claims the `session-name` background task once. The actor's Quick helper
receives only bounded first-message text through the tool-free `session_title`
profile. Its owned conversation and scratch directory are cleaned through the
same naming lifecycle used by Save. The task's record is the session's to
write, so the conversation the cleanup deletes and the AI it deletes with are
the ones the helper's own turn reported, kept as its owner in the project's
private folder beside its execution (`helperExecutions.js`,
`editor-private/projects/<key>/assistant-helpers/<id>/owner.json`); a record
with no kept owner closes with no native call. Every tool-less helper keeps
its owner the same way and closes only with it: a Save's commit subject, a
prompt hint, a database question, a source explanation and an OpenCode
progress summary in the project's private folder; a Colleague summary beside
its Colleague history and a lesson review beside the learner's records, both
in the editor's private state. A source explanation's ledger record that
names only a thread has no kept owner, so no thread of the session's own
agent is deleted for it. `20261224-helper-owners` (naming, Save, prompt
hints) and `20261225-helper-owners-other-kinds` (the rest) kept the owners of
helpers an earlier release left open. Failed cleanup stays recorded for session
close; closing a session waits for an in-flight naming task. Server shutdown
instead stops a running naming Helper turn through the Terminals shutdown signal
and closes its conversation, recording the task as failed. Subsequent messages and
restarts do not regenerate a name or backfill old chats. An unavailable Quick helper or
invalid output leaves the existing display name and ordinary chat usable.

Session details offer Rename on desktop and touch. `PATCH /sessions/:sessionId/name`
and `vibe64-helper session rename "Name"` use the store's label mutation and
publish a session-list refresh. The chat command uses the existing managed
session command listener with a separate, rename-only capability, checked against
its bound project, session, and listener generation. It cannot authorize shell
execution. Each session command reads only its own fields (`SESSION_COMMAND_FIELDS`:
`name` for rename, `projectSlug` and the rest for the cross-project commands,
`fromBranch` and `reviewedConflictId` for Update, `message` for
`session save-message`, none for status, setup retry and Save) and
refuses any other, and a missing one it needs, before acting; the client sends
each command only its own. Manual names may contain spaces and have a 120-character limit;
automatic names contain one word of up to 40 characters. The store checks for
an existing label under its mutation lock before applying an automatic name,
so a manual rename wins. IDs, directories, source branches and URLs never move.

A composed host may add its own `vibe64-helper` groups through the terminals
feature's optional `vibe64.terminals.helper-command-groups` token, a list of
`{ name, summary, help, run }` (`helperCommandGroups.js`, which a host imports as
`@local/vibe64-terminals/server/helperCommandGroups` for the token). Composition refuses a
name `vibe64-helper` already has, so a host adds groups and never replaces one;
without the token `vibe64-helper` lists and refuses exactly its own. A host's
groups follow its own in `vibe64-helper --help`, and `<group> --help` prints the
host's help without reaching it. Each call goes through the same session
control listener as the other session commands, authorized by its control
token, generation and bound project, then `refuseUnreadFields` (`group`, `args`,
`cwd`) and the session folder check, before `run` receives the session, project,
the person the current request acts for, that request's turn while it works,
the caller's words, its folder, the session's source and a signal. The host's
output streams back as NDJSON frames with no time limit of the listener's own;
the caller's SIGINT, SIGTERM or hangup, or the session closing
(`sessionCommandRuns.js`), aborts that signal and ends the call at once, without
waiting for a host that ignores it. The host answers `{ exit }`, with a status
from 0 to 255, which the caller exits with; any other answer fails the call.
The caller never starts a process of its own, so a group starts no process
outside managed execution: a host whose work needs one runs it through its own
managed execution.

Another public package can add one of `vibe64-helper`'s own groups, of the
same shape, with the terminals service's `registerBuiltInHelperCommandGroup`
(`serviceHostSlots.js`) at its setup; `vibe64-helper browser`, the browser
loan's, is one. Such a group's name must be in `VIBE64_HELPER_GROUPS`
(`agentHelperCommand.js`) and not `services`, which Terminals runs itself; it
needs its help and `run`, and is refused when registered twice. Built-in
groups run beside `services` before the host's, the runner reading them at
each request, and a host group reusing a built-in name is refused.

`vibe64-helper services` is one of `vibe64-helper`'s own groups that this same
listener serves (`agentServicesCommand.js`, which `serviceCommandServices.js`
gives `createHelperGroupRunner` before the host's groups, so
`prepareAgentHelperCommand` points it at the group client rather than a
`vibe64-services` executable, and without a session command it says it is
unavailable). It lets the session's AI control the servers a host runs for its
project, for its development or with `--staging` its Staging: `list`,
`logs <service> [--lines N]` (newest first, at most 2000),
`restart|stop|start <service>`, and on the session's own databases
`db sessions`, `db locks`, `db end <id>` and `db restart` (`--service` names the
database server when the project uses more than one), each output cut at
256 KiB. The AI never gets a database login: the host reads and ends
connections itself. Words it does not take are refused with its usage (exit 2)
before the host is asked; a host's refusal prints its message (exit 1). The
host's part is the terminals feature's optional
`vibe64.terminals.service-control` token (`serviceControl.js`: `listServices`,
`readServiceLogs`, `controlService`, `listDatabaseSessions`,
`listDatabaseLocks`, `endDatabaseConnection`, each given the session, project,
person, turn, source, target and signal), checked when it is received, which
the terminals feature hands `createService`. It acts only on the project's own
services and the session's own databases, runs each privileged step itself, and
records each action with the session, service and time where its people see
it. A server every project shares (`shared` in `list`, a database server) is
restarted or stopped only with `--reason "<why>"`: without one the group refuses
before asking the host; with one it first raises the restart or stop as a
problem through Report a problem's slot (`state.slots.problemReports`, its
`raise`, titled "Restart <server>, a server every project shares"), refuses
when that slot is unavailable or no host takes problems (the AI then asks the
person to do it, saying why), and gives the host's `controlService`
`problem: { reference }`; its answer tells the AI the problem's reference and
link to tell the person. Without a host, `NO_SERVICE_CONTROL` lists none and says why: Vibe64
runs no project server itself, a project's database server is the person's own,
and its App Services run in Preview. The session's instructions name the
command's help and its one safety rule; the help says when to use it (a lock
that never clears: find and end the holder; a restart only as the last resort),
as does `docs/colleague-usage/project-services.md`.
`tests/server/agentServicesCommand.unit.test.js` covers the group.

An agent's shell command runs at most `AGENT_SESSION_COMMAND_TIMEOUT_MS`, 30
minutes, which catches a hung command, and its stop ends every process it
started. So nothing long-lived runs through one: the session's database server
is the host's or the person's, outside commands, and database tests run on the
test databases the Stack declares (`TEST_DB_NAME`, `BROWSER_TEST_DB_NAME`),
where JSKIT gives each test file or browser worker its own copy from one schema
snapshot and drops it when the run ends; the app, its watchers and its workers
run in Preview. The session's instructions say so, and so does
`vibe64-helper database --help`. A command that reaches the limit answers with
what it wrote, then why it ended and where such work runs
(`sessionCommandTimeoutFailure`, exit 124). The editor waits for a command's
result on a watch of its run folder, reading `result.txt` when the runner
renames it into place, with a check every second only for a notification the
watch missed or could not set up (`createFileWake`, which the project source
lock's wait uses too, `tests/server/fileWake.unit.test.js`);
`tests/server/sessionCommandResultWait.unit.test.js` covers the wait, and
`tests/server/shortPollRule.unit.test.js` refuses an editor server check under
250 ms not listed with its reason, and a watched wait's fallback
(`*_FALLBACK_MS`) under a second. While a command runs, its
processes are read every 5 seconds (`agentCommandDatabaseServers.js`): its own
systemd unit's control group and the groups below it where a host gives each
command one, which setsid and a daemon's fork never leave, and otherwise its
process group, which is what its stop ends, read from the runner down through
each process's children (`/proc/<pid>/task/<tid>/children`), so a scan costs
the command's own processes, never the host's whole process table; a process
of the group that left the runner's tree is not found there, and a kernel that
lists no children is read whole. The runner writes its process ID for that. The first process whose executable (`/proc/<pid>/exe`) is `mariadbd`,
`mysqld` or `postgres` is told once: in the command's output at once, and to
the main chat as Vibe64's note (the command services' `noteAgent`, with
`nextTurn`), which steers a running turn and otherwise leads its next message. Neither the command's text nor any process's
environment, which holds secrets, is read.

`vibe64-helper spec [<name>]` prints the exact contracts a coding agent
implements: every Stack section Vibe64 interprets, the Preview identity command
protocol, the managed app identity list, how a session runs browser suites
(`browser-tests`) and managed Git (`managed-git`), what a check gets wherever a
host runs it and how the Stack's Verification declares the whole suite, part by
part (`checks`), tidying the main ERD and keeping `data-overview.json` current
(`database-diagrams`), the integration setup command and the teaching content format. The always-loaded session guidance
carries the browser-suite, managed-Git and Database diagram rules whole, the
same texts those specs list (`promptContext.js` owns them), and names a spec for
the rest. `tests/server/genesisHostContextRegistry.unit.test.js` requires every
capability combination to stay 2 KiB under Genesis's host-contribution bound
and leave 4 KiB more for the next rules. A rule that takes that room raises the
bound rather than moving detail out of the guidance: rules moved out only to
keep the room came back on 30 Nov 2026, when the owner chose richer guidance
over squeezing it. It runs the release's `vibe64 spec` command, which
`bin/run.js` routes to `server/lib/agentSpecCli.js`. That root module only joins
the specs owned by vibe64-genesis, vibe64-terminals and vibe64-source-editor; it
reads no session state and needs no control socket. Without a name it lists the
contracts; an unknown name prints the list and exits 2. Field lists come from the
parsers' own tables, and a focused test parses every printed example.

Each tab shows a basic-info tooltip after one second of hover or keyboard focus,
including its full name, status, assistant and model when available, save state,
where Save goes, identifier, session branch, and creation time. The tab's
repository work-state icon (`repositoryWorkStateIcon()`) shows on every device,
with no hover or pointer media query, and is the button that opens the same
tooltip by click, tap, Enter or Space without selecting or archiving the
session. Its accessible name is `Session info: <name>. <work state>`; it keeps
the icon's own box, so the tab is no wider, and stops Enter and Space at
itself, since the chip's own keys would select the session. Its touch target
starts at its own edge on the name's side, so a click or tap on a short tab, or
on its name, selects the session rather than opening its info. The selected tab's
Archive, which follows it in the next slot, stops its touch target at its own
start edge, as JSKIT stops a button that follows another, so a tap on the icon
never reaches Archive; Archive also takes its own Enter and Space.
Its Saves to row is always present. Its value is the destination the server
resolves for the session's work (`sessionRepositoryDestination`, the work
inspection's `destination`, which Save rechecks), carried by
`sessionRepositoryWorkState()` and said by `src/lib/vibe64SessionSaveTarget.js`:
the repository in short form (`owner/name` on GitHub, `host/path` elsewhere,
never credentials, a query or a local path, which reads Project repository) and
the branch as a chip. A branch other than the project's
`repository.defaultBranch`, or a fork's repository, is a filled warning chip
with a note such as "(not main)". Before the repository status registry's first
inspection it reads Checking…, and Unknown after a failed one. The Session
branch row is the session's own `vibe64/<session id>` branch. This uses the
loaded session data and the existing repository status inspection, and does not
fetch or poll for details.
Selecting a tab dismisses its tooltip and suppresses automatic hover/focus
opening until the pointer leaves and enters that tab again from outside. The
panel shares click suppression across its retained session toolbars; revealing
a toolbar under a stationary pointer does not reset it. Hidden toolbars dismiss
their details and cannot open pending tooltips. A new keyboard-visible focus also
reenables the tooltip, while mouse-induced focus does not, nor does the focus
`focusCreatedVibe64SessionTab` places on a new session's tab (it marks the tab
while it focuses it, and `vibe64SessionTooltip.js` holds that tab's details
closed, apart from hover suppression, until the pointer moves onto that tab or
the person moves keyboard focus to a tab, so a session created with Enter never
opens them over the chat's controls, even when the pointer leaves the panel
during the tooltip's delay); the explicit info
button still works. Closing the details with that button suppresses them the
same way, so the hover delay that began when the pointer (or a tap's emulated
mouse) reached the tab cannot reopen them a second later.

Renewal creates a fresh native assistant conversation. Its review step
initially selects main chat's Senior and can choose another model instead.
Confirmation resolves the destination for the confirming actor before stopping
the old session and saves that native selection with its routing preferences in
the durable renewal record. That record names the person the renewal acts and
resumes as, so the session store keeps it in the project's private folder,
`editor-private/projects/<key>/session-renewals/` (Core's
`trustedSessionRecords.js`), and never reads one a session leaves at its former
place below the state root; `20261224-session-renewal-records` moved the
earlier ones there. Successor creation and replacement retries retain
both values. A model other than main chat's own makes the successor's chat Custom. If the predecessor's model is
inaccessible or fails while preparing the draft, renewal presents the canonical editable
handover template so the person can still leave that provider. The fresh
provider history is the handover boundary: after it accepts the exact handover
prompt as its first turn, Vibe64 archives the predecessor and exposes the
successor even when authentication, quota, transport, or model execution
prevents an assistant reply. A failure before prompt admission, a reused
conversation, a changed source, or an unusable workspace still leaves the
predecessor available.

A session that has never acquired a Codex runtime can renew through the manual
handover without process-exit evidence for a nonexistent process. Closure still
requires verified shutdown when a cached provider, retained runtime owner,
recorded transport, or native thread exists; a failed stop cannot become an
unused session merely because its provider cache was closed.
After a restart removes runtime metadata, renewal can use the managed execution
owner's verified empty scope, as changeover does. Missing files or an incomplete
owner-drain result alone remain insufficient proof.

The Codex provider acquired for a hidden successor retains its exact renewal
reservation for internal authentication, control restoration and observation
checks. Those callbacks use the existing renewal reader only for that reservation;
normal requests still cannot read the hidden session. A different reservation or
an observation-loss barrier still rejects resume. Once the successor is public,
the callbacks return to ordinary session reads.
Post-commit proof release shares provider lifecycle serialization and retains a
runtime used by any remaining session, including the successor or Colleague.
Releasing the archived participant's proof never stops that shared process.
Hidden-successor cleanup reads and clears retained naming, prompt-suggestion and
database helpers through existing internal renewal store access. That access is
supplied only by validated renewal cleanup; ordinary session, background-task and
artifact reads remain private. Failed native deletion retains the helper's record
and working directory so Retry can finish cleanup without starting inference.

Every failed renewal exposes explicit Retry, including persisted failures whose
old error record says `retryable: false`. The renewal controller owns recovery
from the saved stage and rechecks its current prerequisites; an error flag does
not permanently remove that action. Unsaved or outdated source remains blocked
until Save or Update resolves it. A provider quota failure during generation
then reaches the existing editable manual handover and successor AI selection.
Every failed renewal also exposes **Cancel renewal**, through the same cancel
action as a handover under review; a failed renewal's cancel names only its
operation. Every failure precedes the forward-only commit, so the controller
always accepts it: a failed draft ends cancelled at once, and any other failure
records a `cancelling` stage that remembers the failed stage. Its workflow makes
the predecessor writable again as failure restoration does, discards the hidden
successor through the exact successor cleanup, then ends cancelled. A cleanup
failure keeps the accepted cancellation running and retries with bounded backoff;
it never returns the renewal to Retry. Running renewals and committed renewals
still cannot be cancelled. Cancel takes no agent-write lock, so it can be
accepted while a Retry is still checking eligibility: Retry writes only while
the renewal it read is still failed at the same stage, and otherwise refuses
with `vibe64_session_renewal_retry_withdrawn`, leaving the cancellation to end
cancelled.
Ordinary Archive checks private renewal reservations under the predecessor's
agent-write lock before stopping tools or releasing resources. A pending or
activating successor keeps its predecessor visible and refuses with a message
naming both ways out, Retry or Cancel renewal; once cancellation discards the
successor, Archive proceeds normally. Archiving cannot leave a hidden successor
as the project's only reserved session.
Archive and renewal back up the session's turn checkpoints to the project's
Project Backups, never to the session archive, and never wait or fail on them.
Runtime's `backUpCheckpoints` (`sessionSourceRecovery.js`) writes one Git bundle
per repository, `session-checkpoints-<session name>-<session id>.bundle` (a
connected copy's adds `-<copy name>`), holding only what the session's
`base_commit` history lacks (`git bundle create <checkpoint refs> --not <base>`),
so its time and size follow the checkpoints' own objects, not the repository's
history; the 60 s `SNAPSHOT_TIMEOUT_MS` that bounds the recovery snapshot's
Git commands bounds all of its commands together. The snapshot's tar of
untracked files has no fixed limit (15 Dec 2026): it runs while its archive
keeps growing, within a bound set by the files' size (execution's
`archiveProgress.js`). Before source removal it proves the bundle: a temporary bare repository
under the session's `recovery/` artifacts borrows the worktree's objects through
Git alternates, with the base commit as its one ref, fetches every checkpoint
ref from the bundle and compares each name and commit in one Git read; then,
with the alternates removed, it checks that the repository's own objects hold
every object `rev-list --objects <refs> --not <base>` names. A restore therefore
needs only a clone of the project, which has the base commit, and the bundle:
`git fetch <bundle> 'refs/vibe64/checkpoints/*:refs/vibe64/checkpoints/*'`. A
session without a usable base commit bundles its whole history, within the same
limit. Any failure removes the unproven bundle and records why in
`source_recovery_checkpoint_backup_error` (a copy's in its
`connected_copies_recovery` entry, as `checkpointBackupError`); the archive
removes the source and completes, its result lists the failures
(`checkpointBackupFailures`), Runtime logs each as
`vibe64.session_archive.checkpoint_backup_failed`, and the page's archive
success says the session was archived without its turn checkpoints, and why.
`source_recovery_checkpoint_backup` names the file that was written. Renewal's
recovery proof does not include the checkpoints: the successor starts from main
without them. Nothing restores them automatically; an archived session comes
back without its old turn checkpoints, and Project Backups deletes the file 14
days after it was written, like any backup. Archives made before this change
keep their `recovery/checkpoints.bundle` artifact and
`source_recovery_checkpoint_bundle_artifact`.

The repository authority check supplies the handover's source identity from
project configuration and the verified Git commit. Renewal does not infer it
from legacy predecessor metadata or default a missing authority to local source.
An optional catalogue `repository_branch` binding chooses a verified branch at
session creation. It survives renewal and archive indexing without changing
database ownership, preparation or session admission limits. Existing sessions
without it keep their current project authority; no cached source branch is
promoted into a new binding. PR metadata takes precedence over this binding.
The server-resolved PR source is an explicit session authority and survives
renewal and archive indexing. A new PR session clones its head commit and gives
the assistant the description as quoted background data on its opening turn.
Unchanged retries reuse the exact approved handover. When source identity or
conversation changes before confirmation or after a failure, renewal retains
the existing text, refreshes only its canonical source fields, and returns it
for review without another AI generation. A stale review cannot create a
successor until the person confirms the refreshed draft.

Colleague uses these same six renewal actions. Its inspection projection returns
the complete bounded handover and exact draft hash/revision; other operations
return concise status and guard values. Approval targets the reviewed draft and
AI choice, and a return to review requires renewed approval. The projection excludes
private renewal basis, provider bindings and actor metadata. Missing or empty
session IDs and missing optimistic guards fail at the canonical action boundary.
Cancel, confirm, retry and draft edits on a session with no renewal refuse as
not found (`vibe64_session_renewal_not_found`, 404).

Repository status uses realtime changes as its primary signal and a bounded
freshness check as fallback. The fallback does no work while the page is hidden
and refreshes immediately when the person returns. Session-renewal recovery
also slows its checks when maintenance needs operator attention rather than
retrying continuously.

## Retained learning session binding

Learning v2 has no learning-scoped sessions: Colleague teaches every lesson in
its own conversation, a lesson without an exercise creates no session, and a
practice lesson's sessions are ordinary sessions of its practice project. The
numbered `20261022-learning-space-reset` upgrade retires old practice projects
and source-less lesson stores.

The Runtime and Store still accept a constructor-only practice `learningScope`
(`learnerId`, `attemptId`, complete opaque `pin`, `noExercise: false`, with its
actual session source root; the source-less `noExercise: true` scope is
retired) and validate the
immutable `learning_session` metadata (`schemaVersion:1`, that scope,
`conversationId:sessionId`) exactly as before, failing closed on claimed,
corrupt, foreign or mixed-source bindings. This is kept only so that the
published offline upgrades (`20261008-learning-practice-sessions` and
`20261008-learning-practice-history`) can read and verify historical bindings; no current route or host constructs
such a scope, and Project's `createSessionStore()` keeps its ordinary
selected-root requirement for every other store. Sessions' create path keeps
its refusal of source, branch, pull-request and commit options for a
learning-scoped context, which no current request produces.
Sources: `packages/vibe64-runtime/src/server/runtime.js`,
`packages/vibe64-runtime/src/server/sessionRecordRules.js`,
`packages/vibe64-runtime/src/server/sessionStoreState.js`,
`packages/vibe64-sessions/src/server/sessionCreation.js`;
evidence: `tests/server/vibe64SessionStore.unit.test.js`,
`tests/server/stateUpgrades.unit.test.js`.

### Saved practice Learning admission

Learning v2 practice projects are ordinary projects and their sessions are
ordinary sessions: no host constructs a `noExercise:false` scope, and session
commands, Git, Preview and Database helpers run in the session's captured
ordinary project request context. The session store still accepts a `noExercise:false` scope with its actual
project session source root only so that the published
`20261008-learning-practice-history` readers and their tests can verify an
adopted historical binding; the store refuses that scope without a source root.
Sources: `packages/vibe64-terminals/src/server/agentSessionCommand.js`,
`packages/vibe64-runtime/src/server/sessionStoreState.js`.


### Offline historical practice binding

`SessionStore.prepareLearningSessionBindingUpgrade` is a typed offline staging
operation for the exact saved preparation initial session. It reuses the
original active/closing/archive inventory and original metadata reader body,
then applies the existing exact learning binding validator. Normal reads and
immutable binding writes retain their original refusal. The inventory's narrow
optional archive-record hook stages the matching original JSON index alongside
the tar; default existing upgrades are unchanged. Fully published archives
retain their original operation metadata, validated through the original
archive/status/identity boundary. Unfinished live archive or renewal state is
not a conversion shortcut.

The Training owner supplies durable learner/pin/project authority and validates
frozen after references; the original Core publisher verifies backups/hashes
and atomically publishes the prepared set. No ordinary source, native, history
or progress owner is replaced. Original Store and Learner companions preserve
ordinary writer refusal, source/native IDs, archived sidecar/history and actual
Preparation same-session resume; these are source-component proofs, not
multi-machine activation or all-provider acceptance.

The read-only runtime-root inventory and original project-slug validator are
owned by Core `projectState.js`;
`studioProjectContext.js` retains its existing export. Offline upgrades use that
small owner without loading live project execution or Genesis dependencies.


The session path contract also exposes `projectBackupsRoot` under the owning
project's runtime directory. This folder is shared across sessions, is excluded
from session archives by location, and is not removed by renewal or archival.
The Files owner manages its operations; scheduled maintenance applies retention.

## Pinned server-selected source

The session store owns one optional `sessions/pinned` symlink per source project,
using the existing relative active-session alias writer and conflict checks.
An absent pin keeps the original selection behavior; no existing records need
migration. Explicit pin writes update the existing `sessions/selected` source
link. Later browser selection publications retain the pinned target without
changing browser navigation. Session summaries project `pinnedSessionId` from
that single project record. Learning cannot create a source pin.

The existing alias mutation queue serializes pin changes, selection and project
close. Pinning requires an open project and active nonclosing, nonrenewing
session. Archive and renewal refuse the pinned source; moving a session to
closing checks again under the alias queue. Explicit project close holds the
same queue through shutdown and refuses any pin; idle cleanup skips pinned
projects. Idle cleanup reads every open session's goal and temporary-chat state
before closing; a session whose state cannot be read keeps the project open, is
named in the result, and is logged as the operational warning
`vibe64.project_runtime.dormant_close_failed` with the project and session IDs.
Idle cleanup decides and closes inside the project's open queue, so an open
requested meanwhile waits for that Close and then reopens the project instead
of being refused or undone. The page's open (`project-runtime.open`) runs as
held work (`heldProjectRuntimeOpen.js`, keyed by project): as a Close can
outlast the hosted edge's minute, it answers with the open's result within two
seconds, and otherwise `{ ok: true, opening: true, waitingFor: "project-close" }`.
The page's open command (`useVibe64AppPage.js`) sends it through a client that
repeats it with `followHeldRequest` while it is held and after an answer that
never came back, so the command sees only the outcome, and a failure the server
did not word reads "The project could not be opened. Try again." A read that finds the open marker missing (the
page's Preview status, agent reconciliation) closes what is still running in the
same queue, so it neither refuses nor undoes an open either. A Main send
(`sendAgentMessage` in `sessionMessages.js`) opens the project runtime through
that queue, with reason `chat-message`, before it waits for workspace setup and
delivers, so a message sent during or after idle cleanup reaches the reopened
project; an open that fails returns `ok: false` with the open's code, the
`messageId` and "The project could not open, so the message was not sent", and
the assistant is never called. A start someone asks for (Start, an AI's start, a
session command such as `vibe64-helper preview ensure` or `restart`, a
browser-test run) opens the project runtime through that queue too, with reason
`output-start` (`openProjectRuntimeForStart`, called by
`outputTargetLaunchStart.js` before the session's launch lock), so a project idle
cleanup closed, which nobody may have visited since, starts its services again:
before, only a visit or a message opened it, and a check a host ran in a
session of such a project had its Preview refused until the editor restarted. An automatic start (the restart after a workspace
preparation, the page's own start) never reopens a closed project. A Close waits
for the session's running commands, and such a start runs in one, so a start
never waits for a Close: one still waiting for its open when a Close begins, or
asked for during one, is refused with `vibe64_project_closing` and opens nothing,
and the same start after the Close opens the project. Typing presence records project activity through the
same queue by refreshing the open marker's `updatedAt`; it never reopens a closed
project. The open marker is replaced atomically, so no reader sees a partial one.
A session whose source was never created ran no assistant, so idle cleanup,
project Close and archive skip its assistant checks and shutdown. Daemon shutdown retains its original teardown path. Unpinning is
explicit and never saves or publishes work. Cross-project messages without `--session` still target
the server-selected session, which is the pinned source while pinned.

The Sessions action and route own authorized pin changes; the pin button beside
Save uses the existing endpoint resource and error feedback, and refreshes the
session after acknowledgement. Another session cannot replace the pin until the
current one is unpinned. Host update cleanliness/origin checks remain independent.
Pin changes take the existing renewal-state and session-mutation boundaries, not
the assistant write lock. Assistant preparation therefore cannot block a pin;
closing rechecks the pin under the same session-mutation boundary before teardown.

