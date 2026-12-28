# Workspace preparation

Vibe64 can prepare a fresh session source using its exact Workspace setup
contract transported by the project's Stack.

## Sources

- Main: `packages/vibe64-terminals/src/server/workspaceSetup.js`
- `packages/vibe64-terminals/src/server/workspaceSetupStart.js`
- `packages/vibe64-terminals/src/server/workspaceSetupExecution.js`
- `packages/vibe64-terminals/src/server/workspaceSetupMigration.js`
- `packages/vibe64-terminals/src/server/workspaceSetupStatus.js`
- `packages/vibe64-terminals/src/server/workspaceSetupRecords.js`
- `packages/vibe64-terminals/src/server/workspaceSetupRunnerState.js`
- `packages/vibe64-terminals/src/server/workspaceSetupRules.js`
- `packages/vibe64-terminals/src/server/workspaceSetupTree.js`
- `packages/vibe64-terminals/src/server/resourceWorkflow.js`
- `packages/vibe64-terminals/src/server/serviceWorkspacePreparation.js`
- `packages/vibe64-runtime/src/server/workspaceSetupState.js`
- `packages/vibe64-sessions/src/server/sessionWorkspaceSetup.js`
- `packages/vibe64-genesis/bin/genesis`
- `packages/vibe64-genesis/src/server/index.js`
- `packages/vibe64-genesis/src/server/workspaceSetup.js`
- `packages/vibe64-genesis/src/server/connectedDevelopment.js`
- `packages/vibe64-genesis/src/server/stackOperation.js`
- `packages/vibe64-genesis/src/server/agentSpecs.js`
- `src/components/studio/Vibe64TemporaryActionTerminal.vue`
- `src/components/studio/Vibe64TerminalSurface.vue`
- `src/composables/useVibe64TerminalMobileTakeover.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue`
- `src/composables/useVibe64AutopilotView.js`
- `src/composables/useVibe64WorkspaceSetupActivity.js`
- `packages/vibe64-ai-tasks/src/server/kinds/workspaceSetup.js`
- `packages/vibe64-ai-tasks/src/client/Vibe64AiTaskButton.vue`

## Public contract

Agents read the exact Workspace setup, Outputs, Connected development and other
section grammars with `vibe64-helper spec <name>`. Every Vibe64 section parser
error ends with `Exact grammar: vibe64-helper spec <name>.`, added from one map
in `stackOperation.js`; an unknown entry also lists the valid entry forms from the
same tables the spec prints.

The Genesis boundary also inspects `## Connected development` as
`vibe64.connected-development.v1`. This is a separate development recipe, not
an alternative connection list. Repository identities belong only in the
project's `vibe64.connections.json`; Stack owns generic treatment. Optional
`Default package type` declares one type from the shared connected-project
vocabulary (`npm`, `composer`, `pip`, `bundler`, `gomod`, `cargo`, `maven`,
`gradle`, `nuget` or `custom`), independently of command runtimes or the
project's other technologies; a multi-language project declares one default. A connection's explicit type
wins; an omitted type requires this declared default. The resulting source map
contains the effective type for each repository, and changing that selection
invalidates preparation. A default-only section is ready: Vibe64's own adapter
steps certify each typed dependency. A custom connection supplies a
safe project-relative `script`; `Custom runner` declares the interpreter argv
and runtimes using the existing setup grammar. The runner appends the resolved
script and `--phase`, `--source-root`, `--project-root`, `--sources-file` and
`--repository` arguments. Prepare runs before Verify; both phases must succeed.
The script receives `prepare` or `verify` as its phase. Missing runners or
scripts, symbolic-link escapes, and non-custom connections carrying a script fail.
One optional `Sources file`
declares the project-relative input location; Prepare and Verify entries and a
Custom runner require it. Ordered `Prepare` and `Verify`
entries and the Custom runner reuse the Workspace setup argv, runtime and
working-directory grammar through one command parser in `stackOperation.js`;
their errors name the Connected development entry and its own form.
Optional `Save` entries come last; Save runs them (not preparation) through the
recipe's runtimes, after the connected copies are saved and pinned and before
the project's own commit (`connectedDevelopment.saveSteps`, run by
`connectedSaveCommand`). They join the recipe identity only when declared.
Prepare entries precede verification. A non-custom composition requires a
Verify entry (`vibe64_connected_verification_required`), because the project
assembles it; custom-only recipes may use the Custom runner's verification phase.
Conditions are rejected so missing files cannot silently skip a consumption
check. Exactly `- Nothing.` or an absent section is unconfigured. Invalid or
blocked sections cannot yield a ready recipe identity.

Inspection preserves the selected toolchain's commands without language or
repository switches. Its identity covers the source-map location, steps and
runtimes. Genesis transports the opaque section; inspection neither creates
that file nor runs commands. A ready inspection only means the declaration is
valid. Preparation with connected development first makes the session's
missing connected repository copies (`prepareConnectedRepositories` in
`serviceSessionConnectedCopies.js`) and then asks Project to write the declared
Sources file pointing at those copies, and takes back what an adapter generated
for a connection that left the list (`restoreDisconnected`). That step runs
even once the last connection is gone, while the session still records a copy
(`inspectConnectedWorkspaceSetup`); with no connection left and no Connected
development in the Stack, Project only takes back what adapters changed
(`prepareConnectedDevelopmentInputs` in `projectRepositories.js`). npm's
restore says `Put back the published <package> at <path> in place of the
removed connection's copy.`, and once no typed dependency remains, preparation
stops the sync that kept the swaps in step (`ensureConnectedSync`). Project reports
`inputs-prepared`; it does not run the recipe. Preparation then executes
ordinary setup and the connected Prepare commands, with one adapter keep step
per typed dependency after each of those Prepare steps but the last, then one
adapter apply step per typed dependency, the Verify commands and one adapter
proof step per typed dependency, through the existing managed runner
(`inspectConnectedWorkspaceSetup` in `vibe64-project/src/server/connectedDevelopment.js`).
A keep step reads the adapter's proof without the toolchain, as session status
does, and applies again only when it fails: a step before it undid the
connection (an install puts the published package back), and the next one may
run the project (a database preparation migrates with it). A keep that finds
the connection unused says nothing, since a later step may install it; the
apply step does the whole work every time and says so. Adapter steps
(`connectedAdapterSteps` in `vibe64-project/src/server/connectedAdapters/index.js`)
carry `connectedAdapter: { action, type, repository }`, the action `keep`,
`apply` or `proof`; the runner hands them
to `project.runConnectedAdapterStep`, which runs the type's adapter with a
managed command function, so the adapter's commands stay inside the session's
trees and runtimes. Each adapter (`connectedAdapters/<type>.js`) implements
`apply`, `proof` and optionally `restore`, writes only untracked files kept out
of Git, and refuses a tracked target. npm swaps every installed copy across the
session source and the connected copies with the connected package's packlist,
installs missing dependencies with `--no-save`, records its swaps in
`node_modules/.vibe64-connected/npm-swaps.json` and keeps them in step through a
per-session watcher (`connectedAdapters/sync.js`), started after a succeeded
preparation and on a prepared Preview start, stopped when the session closes.
`isPrepared` and cached-success reuse also require every typed connection's
proof to pass (`connectedInEffect`); a failed proof starts preparation again
with its reason, and session status reports each copy's `inEffect`.
Project's combined inspection includes both recipe identities and the exact
source map. Before each command and before accepting a cached success, setup
reads the Sources file back and refuses when its inputs changed since
preparation. The copies' roots enter the existing execution request; the map
itself grants no filesystem authority. npm consumption has a focused real
npm/import proof; each other type's example proof runs its adapter with the
real toolchain in the opt-in toolchain proof run.

A requested run (session creation, Prepare or Retry) with connected development
first saves a running `Preparing connected repositories` state and returns;
making the copies and the rest of the recipe continue in the observed background
run, so creating a session does not wait for every clone. Each repository adds
one `[Connected]` line to the output. An unrequested start keeps cached-success
reuse and runs the same preparation inline. A retry that an AI task's check runs
prepares as the person who started the task, so a missing copy is cloned with
their GitHub account.

Working-session preparation and explicit Prepare/Retry consume the existing
project connection file. They never create that file or import connections from
Stack. Settings or ordinary source editing owns changes to the connection list.

Required workspace preparation is a neutral, dismissible action notice. The
existing terminal summary shows the declared setup diagnostic once and keeps
Prepare workspace available without error styling or a duplicate error panel.
Earlier setup output remains in the expandable log, not the required notice's summary.
Failed/ambiguous preparation and failures to start it retain error diagnostics,
retry and repair controls. A step the migration tool refused because the
database records migrations this tree lacks ("The migration directory is
corrupt, the following files are missing: …") reads, when the project's sessions
share one development database (`developmentDatabasePolicy` scope `project`), as
that plain cause: another session sharing it applied those files from unsaved
work, with the two ways out (save that work and update this session, or switch
to a database per session), `sharedDatabaseMigrationsDiagnostic` in
`workspaceSetupRules.js`; with a database of its own the tool's words stay. A
step stopped from outside, by its 15-minute limit or a signal, says so before
what it printed ("Install dependencies timed out after 15 minutes.", "… ended by
SIGKILL."; `commandDiagnostic`), and its output ends with the command runner's
own line for it (`capturedCommandOutput`): a warning it printed first is not why
it ended. Running output and terminal expansion are unchanged.
The session header and compact Session actions menu retain Prepare workspace
after success or notice dismissal. An explicit request reruns the complete current
recipe through the same managed runner and admission, including an unchanged
successful recipe; running or archived sessions remain unavailable. Cached success
records earlier execution, not freshness of custom build outputs after source or
script edits. Those changes can use this explicit rerun without a separate cache
ledger or automatic custom rebuild watcher.

`vibe64.workspace-setup.v1` is the only accepted schema. Its source is strict,
readable Markdown: each `Prepare` entry declares a label, the files it reads
after an optional `from`, runtimes, optional working directory and path
condition, then separate backticked argv values. Those inputs are canonical
project-relative paths or globs (`*` within a segment, `**` across segments; a
folder covers every file below it), checked by the same `isProjectGlob` rule as
Deployment's Recreate on restore paths, or a connected repository's, named
where the session keeps its copy beside the source: `../connected/<name>/` and
such a glob (`connectedSetupInput`).
An entry written `Prepare database` prepares development's database (its
migrations or seed data) and normalizes with `database: true`: a session runs
it with the other steps, and Staging never runs it, since Staging's database
belongs to `## Staging data` and the Deployment's Migrate.
Vibe64 parses that opaque Stack section mechanically and runs the normalized
argv with the project's resolved environment. It runs once for a fresh recipe,
records progress and exact recipe identity, waits before dependent work, and
exposes explicit rerun after success or failure. Missing or ambiguous declarations remain explicit;
Vibe64 never guesses an installer or reads a retired grammar.

When managed workflow accounting is available, the full declared preparation
sequence shares one accounting group. The runner supplies its exact runtime
and dependency identity plus optional normalized Stack resource estimates.
Success and failure both finalize that workflow through the provider; missing
optional estimates do not block old projects. This adds no commands and does
not reorder setup, database seeding, imports or migrations. Shared environment
provisioning remains separately owned.

After environment preparation, the runner re-inspects the current setup before
requesting admission. Changed or removed steps fail with a direct Retry message
before any setup command or workflow is started. Estimate-only changes use the
fresh optional hints, including their missing/invalid fallback, without repeating
environment provisioning. After admission returns, another inspection verifies
the recipe and Stack still match the admitted snapshot. A change while waiting
releases the unused workflow through ordinary finalization and runs no command.
Explicit Retry reads the new recipe; the runner never silently switches commands
inside an already-started preparation attempt.

Before Update or its interrupted-operation recovery replaces session source,
the terminal service invalidates preparation durably. The `required` state
clears the successful recipe identity and retains the earlier transcript with
the reason for invalidation. A start that stops at the connected repositories
before any step ran appends its reason to that transcript and keeps what
earlier runs prepared, since nothing it describes changed: while it waits for a
person (`required`) it keeps the prepared tree and step records, so the next
start still skips what is unchanged; after a copy failed (`failed`, which never
carries the tree, below) only the step records, so the next start skips only
each step that names its inputs and whose inputs are unchanged; the same
stop met again by a start no person asked for leaves the record as it is
(`workspaceSetupStart.js`). Its reason is kept sanitised in both cases (Git's
output can name a URL with its credentials), and the stop already recorded is
compared as the state keeps it, cut to 1600 characters, so a long reason or one
that named credentials is recorded once too. An unchanged installer command cannot certify
dependencies for updated source. A no-op Update retains preparation. The next
preparation uses the existing managed execution and admission path; Update
does not run installers itself.

A successful run records `preparedTree` (`workspaceSetupTree.js`): the recipe
hash, the session source's commit with a digest of its uncommitted changes, and
the same for each connected repository by name, read after the steps ran so what
they rewrote counts as prepared. Each repository costs one
`git status --porcelain=v2 -z --untracked-files=all` plus a hash of only the
files it lists (ignored ones excluded); more than a thousand listed files, or a
repository without a commit, records nothing. Update's invalidation keeps that
record (a missing Agent Skill's does not). The next start that is not an explicit
retry compares the current tree, and on a match restores `succeeded` and checks
only resources, as for any reused success; any difference runs every step.
Failed, cancelled and running states never carry the record, and a session
without one runs its steps after its next Update
(`20261112-workspace-prepared-tree`).

When the tree differs, a step that names its inputs runs only when they changed.
Its record (`preparedSteps`) is kept under a digest of its argv, runtimes, working
directory and inputs, and holds a digest of what those inputs held, read before
the step ran, with the identity of the resources it ran on. `readStepInputs`
reads that with one `git ls-files --stage` and one `git status` over the inputs'
`:(glob)` pathspecs, hashing only the files status lists, as Git blobs, so a
file reads the same committed, staged or not; ignored files are excluded and
more than a thousand listed files records nothing. A connected repository's
inputs are read the same way in the session's copy of it; a copy it lacks
records nothing. A matching step adds
`[label] Skipped: what it reads and runs is unchanged since it last succeeded.`
and runs nothing; a step without `from` runs whenever preparation runs. A step
never runs beside the AI's own commands in the same tree, and is never run again
for one: an agent shell command (`agentSessionCommand.js` `run`, every command
the session's AI runs) that starts while the session's preparation runs waits
for it (`waitForWorkspaceSetup`), failed or not, and its cancel refuses it unrun
(22 Dec 2026: `npm ci` failed EUSAGE "not in sync" while the AI's `npm run
jskit:update` rewrote the lockfile). A failed
or cancelled step drops its record and every later step's; records of steps no
longer in the recipe are dropped. An explicit retry, the first run after a
Genesis migration and resources that were not preserved (`preserved !== true`)
run every step. Update's invalidation keeps the records; another reason drops
them (`20261113-workspace-prepared-steps`). Each step answers only for its own
inputs, so a step that depends on another step's result names that step's
inputs too.

Only preparation reads these records. Pages and the assistant's tools receive a
session's `workspaceSetup` without `preparedTree`, `preparedSteps`, `recipeHash`
and `resourceIdentity` (`sessionResults.js`, in the session list, the archived
list, a session's read and every answer built from a session), and the server's
own session reads keep them. The session list and the archived list also leave
out each session's `transcript`, up to 32 KB of what its steps printed: a page
shows it only for the session it shows (its preparation card and the
`workspace-setup` AI task), from that session's own read, which keeps it.
Evidence: `tests/server/sessionPagePayload.unit.test.js`.

Update waits inside its admission for a preparation already running, reporting
the running step as Update progress, so that run never records the updated source
as the one it prepared; Cancel ends the wait and leaves the session unchanged, and
a run still going after twenty minutes refuses the Update, naming it. No other
preparation can start meanwhile, because starting one needs the same admission.
A refused admission names its holder's recorded operation for preparation,
Update, Save and their recoveries (`agentWriteLock.js`); other holders keep the
generic refusal. The required-state banner offers Prepare
workspace directly, without requiring AI. Its message remains accurate after
Update finishes instead of claiming source is still changing. The server accepts
that explicit request in the required state and runs the full declared recipe,
not merely an inferred package install. A command run independently in chat
cannot certify that recipe. An explicit preparation retry at the runner seam
reruns even a previously successful recipe, allowing repair of removed installed
files. The public Prepare workspace action also permits this explicit rerun
after success, including when the prior success notice was dismissed.

Preview and the end of a turn ask `ensureWorkspacePrepared`: a running preparation
is watched without assistant-write admission, and a session whose current recipe
already succeeded needs nothing. Otherwise it starts preparation under that
admission, which it holds only while the run starts; a second trigger then finds
the run and joins it, so one session never runs two preparations. Preview awaits
the run's completion outside admission, so an Update or a message is not held
back by its commands. A busy admission result prevents the preview from
continuing with an unprepared recipe.

A run that ends, succeeded or failed, while the session's managed Preview is
running restarts that Preview, so it runs on what the run installed: a development
server such as Vite
keeps what it resolved while its dependencies were missing or being replaced, and
only a new process serves the prepared workspace. `serviceWorkspacePreparation.js`
follows each run it starts, so every path that runs setup again is covered: Update
and its recovery, the end of a turn, Prepare workspace and Retry, an AI task's
check, a Preview start, a starter and renewal. It calls the Preview's
`restartPreviewAfterWorkspaceSetup` in `outputTargetLaunchRequests.js`, which, in
the Preview's launch queue, restarts it through the ordinary restart only when its
process started before the run finished. An agent's or a tab's restart asked for
while it waits is satisfied by the run it starts, so the run's Prepare steps are
not cut. A Preview started after the run, including
one whose own start ran it, is therefore not restarted twice. A stopped Preview
stays stopped, and other outputs and a Preview that browser tests own are left
alone. A failed or cancelled run keeps its diagnostic, and its restart is refused,
since Preview cannot start on a failed preparation. That refusal, or any other,
stops the Preview process the run left (`restartPreviewAfterWorkspaceSetup` in
`outputTargetTerminal.js`) and records why in its stop state, which Preview shows
until a Start runs it again; a session whose terminals are frozen or closing keeps
its process.

If an explicit retry finds that Genesis recognizes the project as unversioned
or outdated and prescribes migration, Vibe64 runs its bundled `genesis migrate`
command (`genesis migrate --json`) through the same locked managed-source
execution boundary. That command declares both its Node and Git runtimes and
receives the exact session source as a Git-safe directory, so the managed daemon
identity can inspect the session-owned worktree without weakening Git policy
elsewhere. Vibe64 records Genesis's summary and changed files, commits them as
below, re-inspects the resulting Stack contract, and then runs the declared
preparation recipe. It does not migrate a current, newer, invalid, or
otherwise unrecognized project merely because setup inspection failed.

Any preparation also runs the same migration once when Genesis refuses the
session's pass record as one written before Genesis 1.12
(`PASS_RECORD_CONVERSION_REQUIRED`). Either way, one path
(`runGenesisMigration`) commits what `genesis migrate --json` changed as a commit
of its own on the session's branch, never pushed, named from Genesis's answer
(`migrationCommitMessage`): `Genesis project format <from> → <to>` for a format
migration, `Genesis 1.12 pass record` for a pass record conversion, and
`Genesis project format <from> → <to> and 1.12 pass record` for a run that did
both. It names the session's speaker as every commit in the session's source
does (`agentGuidanceCommit.js`'s `commitVibe64Change`): only the files Genesis
reports changed that Git shows changed, never the session's own work. When one
of those files already held uncommitted changes of the session's before the
migration, or a rebase, merge or conflicts are unfinished, nothing is committed
and the transcript says why; a commit that cannot be made never fails the
preparation. The next Save folds the commit
into its work commit, as it does every commit but a pass record or a bring-in
merge.

Preparation uses the shared terminal surface's subtle theme-aware background in
both compact and expanded states, separating the operation from the conversation.
During preparation, the workspace shows one compact progress line. Opening its
details keeps the same card, heading, status and progress line, with controls
beside the description, and reveals
the bounded transcript; while work is active, Collapse returns
to the compact line and Dismiss is unavailable. After the operation finishes,
Dismiss removes it. An opened transcript remains available after completion
until dismissed. The browser remembers that dismissal across reloads for the
exact preparation attempt without changing its result; a new attempt is visible
again. A successful preparation left compact disappears when it finishes; a
failure remains visible with direct Retry and Fix it with AI actions until
dismissed, without requiring the person to expand terminal details. Fix it with
AI starts the `workspace-setup` [AI task](../conversation/ai-tasks.md), which
reads the current diagnostic and bounded transcript on the server. Retry is
hidden while an AI task is open. While Update is failed the task refuses to
start: Update prepares the workspace again itself, so its fix comes first.
The shared action banner fits its containing pane, wraps failure messages, and
keeps Retry, details, Dismiss and Fix it with AI independently usable. Narrow
panes give actions their own wrapping row; the repair control can wrap its label
when magnification leaves less room than its usual width.

When the repair turn completes, the task's check—not the assistant—runs the
deterministic preparation retry on the server as a person's Prepare would, waits
for it and reads its result. Success ends the task Done; another failure returns
to the same conversation, and a choice only a person can make stops at
`needs_you`. The task's Cancel passes the run an `AbortSignal`: the running
step's command is stopped, no later step runs, the workflow finishes `stopped`
and the state is recorded failed with the cancelled diagnostic and the step
marked Cancelled, so the next preparation runs every step. Connected preparation
and the Genesis migration run to their end first; a step whose processes could
not be drained keeps that failure. The retry is refused to everyone else while the task changes the
repository.

Every run is in the server's log at warn, so the default level keeps it
(`workspaceSetupExecution.js`, `logPreparation`): `vibe64.workspace_setup.run`
when the recipe's run starts (with its step count) and finishes (with its
outcome and `durationMs`), and `vibe64.workspace_setup.step` for each step's
start, its finish (outcome, `durationMs`, the exit code, a timeout) or its skip
by its prepared record, each with the session id, step index and redacted
label; connected preparation logs its own step the same way
(`workspaceSetupStart.js`). No Env value or command output is logged. On 24 Nov
2026 a hosted session's preparation after a restart ran for minutes while a
message waited for it, and the log had no line about it.


Successful setup may record the resource provider's opaque identity in its existing
`workspace_setup` metadata. Only the completed command recipe establishes that
identity; failed or historical states do not. After a daemon restart, an unchanged
successful recipe can use the existing project environment preparation owner to
restore readiness. Reuse requires matching recorded/current/prepared identities,
verified preservation of existing databases, and fresh unchanged recipe/readiness
checks. Created, changed or unknown resources run the full recipe using the already
prepared environment. Missing historical identity runs setup once; explicit Retry
always runs it. Providers without this optional evidence retain ordinary readiness
checks and gain no cold-recovery reuse. The prospective numbered state upgrade
records this new-write boundary without inferring any historical resource identity.
