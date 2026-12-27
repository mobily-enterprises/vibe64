# Persisted state upgrades

Historical metadata repairs belong in versioned upgrade scripts, not account
reads, request handlers, project opening, or ordinary server startup. Normal
writes create the current format. Runtime code may validate that format and
report a useful error; it must not accumulate old-format repair branches.

This applies to Vibe64-owned application data as well as small metadata files:
message histories, conversation records and other saved formats need a numbered
upgrade when existing records must change. Ordinary new writes use the current
format; a format change must account for existing installations in the same
release. Customer application databases retain their own migration owner.

The owner is `packages/vibe64-core/src/server/stateUpgrades.js`. Its ordered
registry imports scripts from `stateUpgrades/`. The release builder includes
the standalone `bin/upgrade-state.js` command in every runtime package. The
operator of an installation stops its services, invokes this command, and
activates the candidate release. This command does not start or stop services itself.
The CLI supplies the routing feature's upgrade operation to the Core runner;
Core does not import Accounts or Runtime. Call the assembled CLI for deployment,
so every registered upgrade has its owning implementation.

## Implemented API and backup responsibility

The current script interface is `{ id, run }`, with an async
`run({ systemRoot, apply, backupRoot, report })`. The runner invokes it with
`apply: false` for inspection and `apply: true` for changes. It supplies a private
backup destination, but **the script must create and verify its own backups
before modifying existing data**. The runner owns ordering, locking and the
completion ledger; it neither discovers affected paths nor automatically copies
them. It does not sandbox a script's filesystem writes or provide automatic
rollback. Review and focused tests must establish backup coverage and retry
behavior for each upgrade.

There is no runner-level directory manifest, `prepare()` callback or `backupPaths`
return value today. Returning such an object from `run()` has no effect on backup
behavior. Follow the implemented API below when authoring an upgrade.

### Format changes and moves

A change to how stored data is written ships in two releases: the first reads
both formats and converts all of it on every receiver, archives and backups
included; a later release drops the old format. A change to where data is kept
is not a format change: one release, one move. The store's folder, or its single
file, is renamed into place on the same filesystem, then given its owner and
mode; nothing is copied and no old copy is kept, since once the move has begun
no earlier release can start on that state. Places on different filesystems are
refused, never copied. Two releases are kept for a location change only where
something that must keep working reads the old place and the ledger does not
hold it back (a component released on its own): the first release points it at
the new place, the second moves the data, still by rename.

What holds an earlier release back is the ledger. Before an upgrade's apply makes
its first change, the runner records it as begun: `{ id, begunAt }`, with no
`completedAt`, as the ledger's last entry, for the next upgrade in order. Every
earlier release refuses that ledger (releases 19 and 20 require a `completedAt`
on every entry), so none starts on state an apply has begun changing; the next
apply runs that upgrade again, keeping its `begunAt`, and records it completed.
A check changes nothing and records nothing, so a refused check leaves the
release before free to start. A check therefore refuses what its apply would
refuse. State in a format an earlier upgrade converts is left to that upgrade
only while it is still to run in the same apply: the runner gives each upgrade
the ids still pending (`pendingUpgrades`, this one's included), and a check that
finds such state with its converting upgrade already recorded refuses it,
naming it, as the apply does. Before the first change the check also refuses
an apply whose writes do not fit (`refuseShortSpace`): what each pending
upgrade's apply copies into its backups (every file it changes, before and
after; an archive a standalone check does not repack counts as big as the one
it replaces), what its publication then adds to the state (what each published
file grows by, all of a new one, and the largest copy it writes beside the file
it replaces before the rename frees that), and the most any one of them stages
again in its staging folder
when it prepares again in its apply, against the free space each filesystem
has. No tar run on a session archive has a fixed time limit, so an upgrade
that extracts, checks and repacks every archive is not stopped part way by a
big one: a repack runs while the archive it writes keeps growing, and one that
reads or checks an archive is bounded by its size (execution's
`archiveProgress.js`: stopped after 5 minutes without growth, within 10 minutes
plus a second per MiB). A host that puts a release back after a failed
start also reads its own forward-only mark, which the host's start writes before
the apply. Each upgrade's apply must
therefore resume from wherever an apply stopped: write each step so a rerun
finds it done or not done, never half done.

### The size rule

An upgrade's cost follows what it changes, never what is stored. It reads only
the files it changes or must decide on, at most once per run (its apply reuses
its check's plan, or decides from names, sizes and link counts), and never
hashes, copies or re-reads what it leaves unchanged. A change of place is a
rename. Every upgrade has a test at realistic size that runs its check and apply
on a small state and on one with GBs of archives and thousands of files, and
asserts that bytes read, wall time and peak memory do not grow with what it
leaves unchanged: `tests/server/privateStoresBounds.unit.test.js` is the
pattern (sparse files give GBs at no cost unless the code reads them, and
`/proc/self/io` counts what it read). Its section here states its cost per
changed item and the largest workspace's estimate against the host's start
limit (five minutes on a managed host, where the first start applies what is
pending). A script published before this rule is never changed for it: its
section states its cost and that it has no test at size (routing V2 and the
role names, say).

Release 20's `20261201-private-secret-stores` broke this rule: it copied each
store, read every byte about seven times and held about twice the store in page
cache, and on the largest workspace ran past the start limit. Its replacement
(below) renames.

## Operator workflow

Use the **candidate release's** executable and the actual installation's Vibe64
system directory, under the same OS identity that owns that state:

```sh
node /candidate/bin/upgrade-state.js --system-root=/absolute/vibe64/state --check
# Stop the service and every other writer to this state before applying.
node /candidate/bin/upgrade-state.js --system-root=/absolute/vibe64/state --apply
# Activate the candidate only after successful completion.
```

`--check` changes no state or metadata. What it extracts or prepares to inspect
(an archive's contents) goes in a scratch `state-upgrade-staging-*` folder in
the state's `editor-private` folder (`editor-private` itself made 0700 for the
run when missing), never the shared temporary folder, and the check removes
both again when it ends; for a state root that does not exist it makes
nothing. It inspects every
pending upgrade and prints INFO and WARNING diagnostics. It only reads
`apply.lock` (below), and refuses one that names no process it can check. `--apply` holds an
exclusive lock, checks pending work again, then applies it in order. It records
each completed script atomically and durably in
`<systemRoot>/editor-private/upgrades/applied.json`: the ledger's data and its
folder are synced to disk, so a power cut never leaves an empty ledger.
Completed entries are never run again during normal deployment.

The ledger and its lock are in the editor's private state (`editor-private`
below the state root, Execution's `editorPrivateState.js`), which every
session, agent and Preview has hidden on a managed host though each runs as the
editor's own account. So none can remove the ledger to make every upgrade run
again over current state, forge it to skip one, or leave a lock that stops
every apply. Each upgrade's backups are there too, in
`editor-private/upgrades/backups/` (since `20261201-private-secret-stores`,
which renames the whole `upgrades/backups/` folder there; until it has run, the
upgrades before it keep writing theirs in `upgrades/backups/`, as when they were
published). Editors before 1 Dec 2026 kept the ledger and lock in
`upgrades/`, where every session writes. The ledger is read only in the private
state. State that old can come back at any time (a restore of an archive or a
backup, a dev machine's state, a local installation's next start), so every
place that takes such state in converts it first, for good, with
`convertFormerLedger` (`stateUpgradeLedger.js`): the old ledger, byte for byte,
goes into the private state and leaves `upgrades/`, never over a private ledger
already there (one left in `upgrades/` beside it stays, unread), and only a
ledger moves. The editor's own start runs it before its baseline, and `--apply`
before anything else, with every writer stopped. Until it has run, `--check` and
`--baseline` refuse state whose only ledger is in `upgrades/`, naming it, and
read nothing there; with no ledger in the private state, they refuse what the
conversion refuses at `upgrades/` itself, a link or another kind of file,
whatever it leads to. Neither place
is read or written through a link: a link or another kind
of file where a folder on the way should be, or where the ledger should be a
plain file (a FIFO included, which is never waited on), is refused, naming it.

An apply reads the state an upgrade converts once, not once to check and again
to apply, when the upgrade names its inputs (below): its check keeps what it
prepared, and its apply publishes that while nothing below the inputs has
changed since. Each pending upgrade still gets its check before the first one
changes anything, so a record any of them refuses stops the apply with nothing
changed.

### Inputs: one read per apply

`publishStateUpgradeFiles` (Core's `stateUpgradeFiles.js`) takes `inputs`, an
async function giving the folders of the state the upgrade's preparation reads
and nothing outside them, and the runner gives each upgrade of an apply a
`plan`, the same for its check and its apply, in the context it passes `run`
(an owner that hands the context on, as `{ ...context }`, passes it on too).
Its check then keeps its preparation (the updates, their originals' digests and
the files it staged) with a fingerprint of the inputs: one `lstat` of each
entry below them, never following a link, its path, type and mode, device and
inode, size, and modification and change times to the nanosecond. Its apply
takes the fingerprint again. Unchanged, it publishes the check's preparation,
reporting `Publishing the N state file(s) the check prepared: nothing it read
has changed since.`; changed (an earlier upgrade of the same apply wrote
there), it discards it and prepares again (`What the check read has changed
since ...: preparing again.`). Either way the apply verifies each file it
changes against the digest the check read, backs it up and stages both sides
before the first change, as before. A preparation that accepted, for the check,
a state an apply refuses returns `{ updates, reusable: false }` instead of the
updates, and its apply prepares as an apply. Whatever the check kept goes when
its apply ends, or when the apply stops. A standalone `--check` keeps nothing.

`prepareUpdates(temporaryRoot, { stage })` is told whether what it prepares
may be published: `stage` is false only for a check that keeps nothing (a
standalone `--check`, such as a host's start step runs before its apply). Such
a check still reads and inspects every record an apply would, and refuses what
an apply refuses, but need not build a replacement it would only discard: the
session helper (`prepareSessionStateUpgrade`, `stage: false`) repacks no
archive and returns `{ filePath, unstaged: true }` for each archive that would
change, which the publisher counts in `N state file(s) to change` and refuses
in any preparation it publishes (`A state upgrade left a file unstaged for a
preparation that is published.`).

What a preparation holds follows the one record it converts, not the whole
state: an update may give `originalDigest` (the sha256 of what it read, null
for none) instead of `original`, and a `replacementPath` it staged instead of
`contents`; `stagedUpgradeFile` makes one (unstaged for a check that publishes
nothing). `20261124-chat-transcript-log` writes each chat's new file to `temporaryRoot`
as it makes it and keeps only digests, and converts each chat in a frame of its
own, so a chat is held as two parsed copies at most while it is converted and
not at all after. An archive is extracted to `temporaryRoot` by `tar`, its
chats are converted one at a time, each new file moves into the extracted copy,
and `tar` repacks it: what the upgrade holds follows the largest chat, not the
archive or the workspace. A standalone check (`stage: false`) extracts and
reads each archive but never repacks one. `20261125-agent-run-history` stages each run's new history and
run the same way. Everything an apply stages before its first change (each
replacement, each repacked archive) is in `temporaryRoot`, a fresh
`state-upgrade-staging-*` folder in the state's `editor-private` folder (made
0700 when missing, and removed again with everything staging made), never the
shared temporary folder, which a session's own processes can write. A state
root that is relative or the filesystem's root is refused before anything is
prepared, and a check that publishes nothing makes nothing in the state.

Each copy the publisher makes (each `before/` and `after/` backup, the
manifest, each published file) is synced to the disk before it is renamed into
place, and its folder after, with each folder made for it, so the backups an
apply relies on before its first change are on the disk, not only in the page
cache (`tests/server/stateUpgradeFiles.unit.test.js`).

`20261124-chat-transcript-log`, `20261125-agent-run-history`,
`20261129-chat-history-segments` and `20261130-chat-history-revisions` name
each project's sessions folder (`projectSessionRoots.js`); every other upgrade
prepares twice, as each did before. With them pending together, each after the first prepares again in the
apply, since an earlier one's apply has just written below the same folders; the
agent-run upgrade reads agent runs alone, seconds at most, and the history
upgrade's check, which runs before the chat upgrade's apply, counts the chats
that upgrade converts first and says its preparation is not the apply's. An
upgrade that reads every chat or session names its inputs.

## New installations: the baseline

A missing ledger reads as "nothing applied". That is right only for a legacy
installation that predates the ledger. State that a current release created is
already in the current format, and replaying history against it fails (an early
upgrade refuses data written in a later format). Every new installation
therefore records its baseline before any state exists:

```sh
node /release/bin/upgrade-state.js --system-root=/absolute/vibe64/state --baseline
```

`--baseline` (`recordStateUpgradeBaseline` in Core) records every upgrade known
to that release as completed, without running them, under the same
`editor-private/upgrades/apply.lock`, with the same private modes (directory `0700`, ledger
`0600`) and atomic publication as `--apply`. It accepts only a fresh state root:
one that is missing or holds nothing but empty directories. It refuses, writing
nothing, when:

- a ledger already exists (`state_upgrade_ledger_exists`): use `--check`/`--apply`;
- any file exists without a ledger (`state_upgrade_state_without_ledger`): the
  data may be current or legacy, and only inspection can tell. Neither a
  baseline nor a blind replay is safe.

The server records the same baseline on its first start of a fresh state root,
before writing any state, so a new local installation has its history. It
leaves existing state, with or without a ledger, untouched. An installer that
seeds state records the baseline itself, as the state owner, before seeding.

When `--check` or `--apply` fails on an installation without a ledger, the
error says so. If that state was created by a release that already included
the upgrades (for example, provisioning that skipped the baseline), its data is
current: after inspection, the operator writes the ledger listing the upgrades
that release contained, in registry order, as the state owner with the private
modes above, and then runs `--check`. Never do this for genuinely older data;
apply its upgrades instead.

An ERROR exits nonzero and must block activation. Earlier completed upgrades
remain recorded; a failing upgrade remains pending. Correct the reported cause
and retry with writers stopped. Scripts must tolerate interruption between their
own write and the ledger write. There is no automatic downgrade: never restart
an older executable against partly upgraded state without assessing schema
compatibility and restoring a consistent backup where necessary.

`editor-private/upgrades/apply.lock` excludes other apply processes. It names the process
that holds it (its pid and, on Linux, its boot id and start time), and the next
apply takes over a lock whose process is provably gone: one from an earlier
boot (a power cut), one whose pid names no process (a start step killed at its
time limit), or one whose pid a later process reused. A lock held by a running
process is refused, and so is one that names no process this release can check
(an older release's empty lock, or a damaged one): confirm its process and all
other writers have stopped before removing it. `--check` only reads the lock,
and takes over or removes none. It refuses one that names no process it can
check, which `--apply` refuses whatever runs. One a running process holds is
normal while the release before still runs (its backup retention, say), so
`--check` names it and its pid on an INFO line and passes: `--apply` takes it
over once that process has stopped, and refuses it otherwise, before its first
change.
Do not delete or edit `applied.json` to force a repair. Malformed, reordered,
unknown, or newer ledger history is an error requiring operator inspection.
Backups live below `editor-private/upgrades/backups/<upgrade-id>/`, with private
permissions; they are recovery evidence and are never overwritten silently.
Each catalogue entry below names its backups by the path below the private
state they keep: `upgrades/backups/<upgrade-id>/`. An upgrade before
`20261201-private-secret-stores` that runs on state the move has not reached
writes its backups in `upgrades/backups/<upgrade-id>/` below the state root,
which the move then renames into the private state with the rest.

## Adding an upgrade

1. Add a uniquely numbered, descriptive script and append it to the registry.
   Use the established date-based ID with an ordering suffix when needed.
   Published IDs, ordering and behavior are immutable. Add a new corrective
   script if a released upgrade needs fixing.
2. Export `{ id, run }`. `run({ systemRoot, apply, backupRoot, report, pendingUpgrades })`
   must inspect exact owned paths. With `apply: false`, inspect only; describe
   changes, skips and suspicious state. Check all relevant inputs before the
   first write. Preflight runs against the original installation, so accept
   documented input states that an earlier upgrade will transform while that
   upgrade is in `pendingUpgrades`, still to run in the same apply; once it is
   recorded, refuse them as the apply does.
3. Distinguish a supported old shape from corrupt or unsupported data. Throw on
   uncertainty that would risk data loss. Emit actionable warnings for supported
   unusual cases. Never include tokens, credentials, or full metadata in logs.
4. Apply only with writers stopped. Preserve an original backup before changing
   existing data; use atomic replacement (Core's `writeFileAtomic`, Vibe64's
   one writer; a hand-written temporary file and rename fails
   `tests/server/handWrittenAtomicWrites.unit.test.js`), private permissions
   and the correct OS owner. Preserve unrelated fields. Make retries safe after every write, without
   generating a second identity or repeating destructive work.
5. Add focused tests for old/current/fresh state, check-only behavior, warnings,
   malformed input, interruption/retry and failure. Update affected Blueprint and
   Program explanations, this catalog, and any host operation needed by the new
   state owner. Keep migration logic out of normal application paths.

Do not use this mechanism to rewrite provider-owned credentials or repair source
permissions opportunistically. Project-specific upgrades must explicitly
enumerate their canonical state through its owning subsystem and report each
affected project; never infer it from the current editor tab.

## Connected-project bindings

`20261015-connected-project-bindings` records the prospective boundary for
`connected_contribution` authority, `connected_sources` owner bindings and
`connected_submissions` revision bindings
in session metadata. Missing fields mean no recorded contribution or submission;
they do not trigger source discovery or an inferred repair. Explicit connected
operations establish new bindings, and renewal retains them. Core validates
present bindings and refuses malformed authority instead of falling back to main.
Existing files remain byte-for-byte unchanged, so this boundary needs no
application-file backups. The ordinary candidate upgrade records it once; an
older registry rejects the resulting ledger. This does not complete automatic
source allocation or connected-first Save, and has not been applied live.

The optional `connected_contribution.replaces` UUID is written only by explicit
replacement of a discarded contribution. Existing bindings without it remain
valid and unchanged; absence means an ordinary contribution. It identifies the
preserved predecessor for source creation, not permission to erase historical
submission requirements. No old source or metadata is transformed or backfilled,
so this additive new-write field needs no historical repair. Renewal's confirmed
source ref is passed through existing operation context, not a new persisted store.

## Temporary conversation draft identity

`20261014-conversation-draft-identity` records the new-write boundary for
temporary-chat draft and admitted-submission revisions. Older records have no
revision; their saved drafts remain readable and are not inferred to belong to
an in-flight native submission. The next draft save establishes a revision.
There is no historical conversion or backup because no reliable old submission
identity exists to derive. Live deployment must still apply the ordered ledger
with writers stopped before activating code that writes these fields.

## Colleague assignment records

Colleague's optional `assignments` list is created only by an explicit assignment
request. Existing schema-version-1 conversation records remain valid unchanged;
absence means no assignments, and no historical message is inferred to authorize
one. Assignment-linked watches and receipts are new writes in the existing private
conversation record. This addition needs no historical transformation or numbered
upgrade. Runtime interruption handling observes retained operation/message IDs;
it does not backfill assignments or repeat unconfirmed sends.
Optional communication links, dependency IDs and relay receipt references are
written only by new explicit coordination operations. Their absence means no
coordination authority or dependency; old assignments need no conversion.

## Example: changing saved message format

A message-format upgrade must discover the actual canonical stores through the
conversation subsystem, including archived conversations. Do not assume example
paths are the real storage layout or migrate only currently open projects.

During read-only inspection, identify supported old and current formats, report
affected stores and counts, and fail on unrecognised or corrupt data. During
apply, re-read inputs with writers stopped, back up affected stores, transform
into temporary files, validate the results, and replace originals atomically.
Preserve message IDs, timestamps, ordering, relationships and unrelated fields.
Large histories may be processed one conversation at a time. An interrupted
retry must recognise already-converted records without converting them twice,
and must retain the original backups rather than replace them with partly
converted data. Test mixed old/current stores and interruption between writes.

When exact resulting filenames are unpredictable, define a bounded owning
directory and back it up in full before changes. Do not follow links into
unrelated state or recursively copy the backup directory into itself. Database
stores need a consistent database backup/transaction strategy, not a blind copy
of live database files. Document the chosen recovery procedure in the upgrade's
catalog entry. These responsibilities currently belong to the script.

## Proposed backup declaration: not implemented

A discussed extension would split scripts into `prepare()` and `apply()`.
Preparation would discover affected paths and return a declaration such as:

```js
return {
  backupPaths: [
    "conversations/abc/messages",
    "conversations/xyz/messages"
  ]
};
```

These paths illustrate a proposal, not today's storage layout or supported API.
The intended entries are exact files or directories relative to `systemRoot`,
with directories backed up recursively by the runner before apply. A script
could declare a broader containing directory when it cannot predict individual
file changes; existing data would not need a different layout.

Implement and verify runner support before using this declaration. Such support
must define path validation, backup completion, interrupted retries and recovery;
a path declaration alone does not enforce a script's write scope. Until then,
the implemented script-owned backup contract above remains authoritative.

## Teaching pinned snapshots

The schema-version-1 cache under `training/content/<topicId>/<commit>/` is created
only by an explicit admitted owner installation. The new installer uses the
existing pin/bundle shape; no existing snapshot needs conversion or a numbered
historical repair. Readers never create or repair snapshots. Matching verified
retries remain unchanged, while corrupt or conflicting state requires deliberate
operator inspection. A future stored-format change needs a new numbered upgrade
and script-owned backup proof before modification.

Per-revision files under `training/.install-locks/` are persistent OS lock
identities; do not unlink them to clear contention. Interrupted private UUID
staging can be inspected and removed only after its writer is known to have
stopped. Installed content is reconstructible from its exact Git revision and
trusted course pin. This cache policy does not back up learner progress: durable
`training/users` state has a separate recovery requirement and is not yet provided
by this installation facility.

## Private lesson reservations

New schema-version-1 records under `training/users/<authenticated-user-key>/`
are created only by an explicit admitted reservation operation. No existing
application history is transformed and no numbered historical repair is needed
for this new namespace. `progress.json` owns reservation identity/revision;
`active-lesson.json` is a derived summary, not another progress authority.

Ordinary reads never write. Explicit reserve/resume can reconcile a missing or
semantically identical stale valid summary from durable progress under its
persistent user lock. This is operational recovery of the same reservation,
not historical backfill. Corrupt, newer, cross-learner or conflicting records fail
closed. Future stored-format changes still require the normal numbered offline
upgrade and script-owned backups. The store has no automatic backup service;
project archives do not cover this state. The explicit stopped-writer
[learning-state recovery procedure](training-state-recovery.md) preserves private
checkpoint bytes and validates a staged restore through these same readers.
Its focused proof covers filesystem interruption and persistent lock contention,
not actual multi-machine stopping, off-host retention or future coordinated project restores.

## Training provenance and preparation compatibility

`20261006-training-preparation` records the new-write release boundary for
optional immutable project `training` provenance and learner preparation's
saved initial session identity, `preparing`/`ready` phases and bounded failure
observations. Ordinary project records without provenance and untouched reserved
attempts remain valid and retain their exact bytes. Absence does not authorize
inferred identities, preparation or historical repair.

The script only reports this boundary. Check and apply convert no application
files, invoke no project/session operation and require no data backup. The
existing runner records its ordered completion once; interrupted or completed
retries make no application changes. A candidate whose registry predates this
entry refuses the newer ledger instead of accepting fields/phases it cannot read.
This is a compatibility boundary, not training activation or a permissions grant.
Use the candidate command's normal check, stopped-writer apply and successful
ledger completion before any future release activates these new training writes.
Learner-state backups remain the separate stopped-writer recovery procedure above.

## Catalog

`20260925-native-conversation-lifecycle` records the additive native replacement
journal release boundary. Existing `assistant_changeover` records and archives
remain valid without the optional `replacement` and `retiredConversations`
fields. Absence means no replacement; there is no historical conversion or lazy
backfill. Check and apply change no application/native files, so this script
needs no backups; the runner only appends its normal completion ledger entry.
Retries are no-ops. The ledger lets an older candidate detect newer state rather
than silently ignore a partially completed replacement. New explicit replacement
operations journal their own transitions through ordinary metadata writes.
Archive attachment expiry retains the existing archive/description format and
is an explicit host lifecycle operation, not a historical metadata repair.

`20260923-codex-login-id` adds a random local UUID to an existing connected
`auth/codex/status.json` marker that lacks `loginId`. It preserves an existing
valid ID, timestamps, unrelated fields and auth-transition state. Missing or
disconnected markers need no change. Unsupported versions, invalid JSON and an
invalid existing ID block activation. The warning explains that old temporary
assistant ownership will not transfer to the new identity.

This ID belongs to the Vibe64 installation's Codex connection. It is not an
OpenAI account ID and is never written to native `auth.json` or sent as an
OpenAI authentication field. All projects using that connection share it; this
upgrade does not rewrite canonical project source or project metadata. New
successful sign-ins create their ID through the ordinary login flow.

`20260923-routing-v2` upgrades `ai-connections/routing.json` to workflow profiles
with Plan, Code, Economy, Router and shared Backup. It preserves exact saved
choices and seeds Router from the former classifier's Economy assignment. It
records conflicting legacy helper destinations for owner review before retiring
the native helper preference files and per-connection `helperModelId` fields.
Unrelated connection fields and credentials are preserved. Missing routing on
an existing installation receives included OpenCode defaults; additional workflow
profiles use exact selections evidenced by saved sessions. A new installation
with no saved state remains a no-op and uses ordinary explicit setup.

Project and session owners enumerate closed projects, active/closing sessions,
temporary chats, archives and prepared renewal archives. It also inventories the
store's pending renewal records and backs up changed ones: an approved historical
successor retains its exact model as a Code override, with review off and its own
evidenced workflow. Completed and cancelled renewal records remain unchanged.
Routing metadata gains
workflow identity and captured Router references. Legacy direct conversations
retain their exact model and editing behavior; temporary native IDs and scoped
changeover state remain intact. Old unfinished requests retain their original
actor, messages and receipts and require new admission before another inference.
Conflicting unfinished workflow evidence or corrupt/incomplete archives block
apply with a recovery error. No provider calls or native-history rewriting occur.

This script owns `upgrades/backups/20260923-routing-v2/manifest.json`, plus `before/`
and `after/` copies using paths relative to the system directory. All original
and replacement files are prepared and checked before publication begins. The
manifest records their checksums; a null original means the upgrade creates a
new file, and a null replacement means it retires a preference file. The routing
configuration is published first, session files next, and retired preferences
last. Retries validate every backup and destination, accept only the original or
prepared bytes, and finish the same conversion without selecting models again.
The script's private manifest is recovery evidence, not a generic runner API or
automatic rollback mechanism. Do not delete it to force a fresh migration after
partial publication.

Cost: the routing, connections and helper preference files and each curated
provider's connection, read once; per open or closing session, its manifest,
metadata and each temporary chat's record, read once; per pending renewal, its
record; and every archived session's and prepared renewal's archive is
validated, extracted to the temporary folder and its records read, then
repacked only when one of them changes. It names no inputs, so an apply
prepares twice. Its time therefore grows with the archives' bytes, about twice
what extracting every archive once takes, each tar run bounded by its size
(`archiveProgress.js`, above) rather than by the start limit. It was published
before the size rule and, like every published script, is never changed, so it
has no test at size. A new installation records it in its baseline and a
workspace recorded past it never runs it again; one that still has it pending
with GBs of archives shows its time with `--check` before the start.

Focused evidence: `assistantRoutingConfigurationUpgrade.unit.test.js`,
`assistantRoutingStateInventory.unit.test.js`, `assistantRoutingStateUpgrade.unit.test.js`
and `stateUpgrades.unit.test.js`, including the packaged CLI and interrupted
publication before ledger commit.

## Known routing format compatibility

`20261006-routing-format-compatibility` corrects the upgrade owners' handling of
state already written by a newer supported routing format. Published numbered
scripts remain unchanged. The existing V2 and role-name delegates validate exact
known schema 3/4 configurations and captured routing instead of rejecting them
as legacy Plan/Code settings or downgrading their version. The Helper delegate
also accepts valid current Custom selections and retains its original walk of
owned Helper execution-profile fields. A legacy profile name still follows that
conversion; current format validation does not exempt it. Unknown versions,
unknown roles, invalid selections and incompatible captured configurations still
block preflight.

Schema 4 Senior, Junior, Auto and Custom records already using current routing
and profile names retain their original bytes, model, actor, messages, native
identity and delivery receipts.
They do not gain legacy fresh-admission flags. Actual older state still uses the
original conversions and recovery rules. A terminal `done`/`cancelled` request
with an explicit legacy schema 1/2 tag and no captured configuration retains
its status and receipts, but gains the existing `admissionRequired: true`
restriction after its legacy assignments are validated. The later role/Helper
conversions preserve that restriction when advancing the tag to 4. It is needed
to distinguish this original migration path from an incomplete native schema 4
record; it does not reopen the terminal work or invent a configuration. An
unrestricted native request with missing configuration still fails validation. Current settings that coexist with
retired helper preferences require inspection rather than guessing which choice
should replace the other. This is explicit stopped-service upgrade work; ordinary
reads and startup do not backfill state.

The correction runs read-only validation through all three existing routing
upgrade owners on both `check` and `apply`. It creates no application replacement
or backup; actual legacy conversion and interrupted publication remain owned by
the earlier, separately recorded numbered upgrades. Existing current records
retain their bytes, inode and modification time. Read-only `check` never records
completion; only successful explicit `apply` appends the validation boundary to
the ledger. Existing installations that already completed the old numbered
scripts still run this new validation boundary. An interruption before ledger
publication safely repeats the same read-only validation.

Focused evidence remains in the original routing configuration, routing state,
role-name, Helper and state-upgrade test files, including native pending/completed
receipts, Custom choices and corruption carrying a current version tag.

Cost: its check and its apply each run the three earlier owners' read-only
validation (routing V2's, the role names' and Helper's, each with `apply:
false`), and each of those reads what its own cost names: the routing file
(routing V2's and Helper's also the connections file, routing V2's the helper
preference files and Helper's each project's Helper ownership records); per open
or closing session, its manifest, metadata and each temporary chat's record (the
role names' and Helper's also each turn's metadata file, Helper's also its
background task and assistant artifact records); per pending renewal, its
record; and every archived session's and prepared renewal's archive, validated,
extracted to the temporary folder and those records read. It backs nothing up
and writes nothing but its ledger entry. An apply therefore extracts every
archive six times, three times in its check and three in its apply, and its time
grows with the archives' bytes and the turns kept, each tar run bounded by its
size (`archiveProgress.js`, above) rather than by the start limit. It was
published before the size rule and, like every published script, is never
changed, so it has no test at size. A new installation records it in its
baseline and a workspace recorded past it never runs it again; one that still
has it pending with GBs of archives shows its time with `--check` before the
start.

## Senior, Junior and Intern role names

`20260926-assistant-role-names` changes routing configuration and request snapshots
to schema 3. It renames the `plan`, `code` and `economy` model roles to `senior`,
`junior` and `intern`, and `planCodePair` to `seniorJuniorPair`. The actual Auto
working document remains `workPlan`; its return-to-planning continuation is
`planning`. Runtime parsing and APIs use only the new role names.

The upgrade preserves exact assignments and configuration revision. It visits
main/temporary preferences, request and goal snapshots, renewal successor settings
and transcript attribution in active, closing, archived and prepared sessions.
Message text, native histories, actor identity, pending delivery receipts and plan
documents stay intact. Existing V2 upgrades use their frozen validation and score
format, so an older installation first completes those published operations.

The script reuses the routing upgrade's verified before/after publication engine
with its own `upgrades/backups/20260926-assistant-role-names/manifest.json`.
Preflight is read-only; malformed or ambiguous role records and symlinks block
publication. Interrupted writes resume from the same verified replacements.
Focused evidence: `assistantRoleUpgrade.unit.test.js` and the packaged CLI in
`stateUpgrades.unit.test.js`.

Cost: the routing file, read once; per open or closing session, its manifest,
metadata, each temporary chat's record and each turn's metadata file in Main
chat and every temporary chat, read once; per pending renewal, its record; and
every archived session's and prepared renewal's archive is validated, extracted
to the temporary folder and those records read, then repacked only when one of
them changes. It names no inputs, so an apply prepares twice, and its time
grows with the turns kept and the archives' bytes, as routing V2's does (above).
It was published before the size rule and is never changed, so it has no test
at size. A new installation records it in its baseline and a workspace recorded
past it never runs it again; one that still has it pending with GBs of archives
shows its time with `--check` before the start.

## Conversation working plans

`20260928-completed-discussion-plan` repairs one verified completed-plan incident
that the old Auto discussion path reset to drafting. It matches the exact session,
request identity, plan checksum and display snapshot. Changed plans and later
requests are not reclassified; conflicting snapshots block repair. It restores
only the document status and matching snapshot/revision, preserving all plan
body text, messages, source and actor information. No inference is made from prose.
The existing routing publication engine backs up and verifies both files before
writing, and resumes interrupted publication from its before/after manifest under
`upgrades/backups/20260928-completed-discussion-plan/`. Apply requires stopped
writers. Other installations are no-ops. The runtime fix prevents recurrence;
ordinary reads do not perform historical repairs.

20260929-plan-history moves existing work-plan/plan.md into plans/current.md
inside each conversation runtime. Explicit implemented status becomes completed;
drafting, ready, blocked and paused become active. The document is authoritative:
a routing snapshot inferred from a successful turn never completes the plan.
Body text and messages remain unchanged. Display snapshots are reconciled from
the document, with old receipts and actor attribution preserved. Conflicting old
and new documents or malformed status fail preflight with an actionable error.

The upgrade uses the existing session inventory for active, closing, archived and
prepared-renewal state and temporary conversations. Verified before/after backups
live under upgrades/backups/20260929-plan-history; retries resume publication from
the same manifest, including an interruption between moving the current file and
removing the old path. Check is read-only; apply requires stopped writers. There
is no request-time conversion. New writes use only active/completed and managed
plan commands. New archive snapshots live in plans/archive and are retained by
the existing conversation/session lifecycle. Historical plans without checklists
remain readable; Senior reconciles their checklist on the next requested edit.

A newly admitted cleanup request can carry `task: "deslop"` in that same request
record, while its resolved model role stays Senior. Mixed Auto requests use the
existing failed/unsent state with a `mixed_deslop_request` reason and fixed
explanation. These are new request outcomes, not historical transformations;
no old requests are reclassified or backfilled.

Cost of `20260929-plan-history`: per open or closing session, its manifest,
metadata and each temporary chat's record, and for Main chat and each temporary
chat its old `work-plan/plan.md` and its `plans/current.md` where they exist,
read once; per pending renewal, its record; and every archived session's and
prepared renewal's archive is validated, extracted to the temporary folder and
those records read, then repacked only when one of them changes (a check repacks
a changed archive too, in its staging folder). It reads no transcript or native
history. Each file it changes is hashed, copied before and after into its
backups, and each copy read back. It names no inputs, so an apply prepares
twice. Its time therefore grows with the archives' bytes, about twice what
extracting every archive once takes, each tar run bounded by its size
(`archiveProgress.js`, above) rather than by the start limit, and never with the
chats' transcripts. It was published before the size rule and, like every
published script, is never changed, so it has no test at size. A new
installation records it in its baseline and a workspace recorded past it never
runs it again; one that still has it pending with GBs of archives shows its time
with `--check` before the start.

## Helper assignment and execution profile

`20260927-assistant-helper` advances routing configuration and request snapshots
to schema 4. The former `intern` assignment becomes `helper`, retaining the exact
model, thinking, scores and selection provenance. The retired direct-chat choice
becomes Junior for future requests. Already accepted requests and goals retain
their model, actor and receipt identity; historical transcript attribution becomes
Helper without rewriting authored text or native history.

The upgrade converts `economy` execution-profile identifiers, including the
incorrect `intern` classifier identifier, to `helper` in owned snapshots. It
visits active, closing and archived sessions and prepared renewal archives,
including temporary chats, background tasks and prompt-hint cleanup artifacts.
Codex ownership files move to `codex-helper-thread-ownership` with ownership
fingerprints and cleanup references retained. Provider defaults become
`defaultModelId`; those defaults do not select the workflow's Helper model.

The existing verified publication engine backs up every changed file before
publication under `upgrades/backups/20260927-assistant-helper/`. Read-only preflight
reports affected projects; corrupt or conflicting settings and symlinks block
apply. Interrupted publication resumes from the same checked replacements.
Earlier upgrades retain frozen validation, so upgrading from older releases
continues through the ordered ledger. Runtime readers accept only current names.

Focused evidence: `assistantHelperUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

Cost: the routing and connections files, read once; per project, each record in
its `codex-economy-thread-ownership` folder; and through the session store, as
`20260929-plan-history`'s cost (above) says but without the plans, each turn's
metadata file of Main chat and every temporary chat and every JSON record below
the session's background tasks and `artifacts/assistant` folders, each read
once, in open and closing sessions and in every archived session's and prepared
renewal's archive, which is extracted and repacked only when one of those
records changes. It names no inputs, so an apply prepares twice. Its time
therefore grows with the turns and helper records kept and with the archives'
bytes, about twice what extracting every archive once takes, and never with what
a turn's messages hold. It was published before the size rule and, like every
published script, is never changed, so it has no test at size. A new
installation records it in its baseline and a workspace recorded past it never
runs it again; one that still has it pending with GBs of archives shows its time
with `--check` before the start.

## Custom chat selection

`custom` is a new chat mode using the existing exact `override` selection in
`assistant_routing`. It is written only after an explicit Apply. Existing
Senior, Junior and Auto records and pending requests are unchanged, so this
addition requires no historical transformation or numbered upgrade. Custom
requests use the current request schema and the existing native context handoff.

## Independent native provider verification

`20260927-native-provider-readiness` records the release boundary for Claude-only
external connections. Existing saved keys already passed Codex verification and
retain their exact bytes and Claude readiness. New writes may set the optional
`codexDisabled` flag when the selected Claude check succeeds and the independent
Codex check fails. Absence means Codex is enabled. The script performs no
conversion, provider call or backup; ordinary reads never rewrite credentials.

## Mandatory Auto review

New Auto requests always capture the Senior review handoff. The existing
`assistant_routing.review` preference now controls only optional Deslop during
that review; the persisted shape is unchanged. Existing request records retain
their captured handoff decision and are not replayed or backfilled. This is a
new-request policy change and requires no historical transformation.

The optional `assistant_routing.uiPass` preference adds the UI pass to that
review. It is written only as `true`, while the owner has it on; an absent
field reads as off, so existing preferences load unchanged with it off. An
explicit UI pass is a new request with `task: "ui-pass"`, and its turns carry
the `ui_pass` resolved mode; neither changes an existing record. No upgrade was
needed then. `20261107-chat-finishing-steps` later gave every chat its own
review, Deslop, UI pass and save choices; see that section.

## Auto implementation continuation

`20260930-auto-implementation-continuation` records the additive release boundary
for new Auto requests' `autoExecution`, outcome and implementation-message fields
and pending/sending/uncertain continuation states. Only a new explicit request
creates this authority and its bounded counters. Existing requests, archives,
plans and native histories retain their exact bytes; absence means no automatic
implementation continuation. No historical conversion or lazy backfill occurs.
The script has read-only check/apply behavior and requires no backup because it
mutates no application files. The runner records the ordinary ordered ledger
entry, preventing older candidates from accepting this newer release boundary.
Retries are no-ops. Delivery and cleanup use the existing request/receipt owners.

## Colleague common conversation runtime

`20261002-colleague-conversation` changes private Colleague records from schema
version 1 to 2. It retains the canonical transcript, model choice, watches,
observations and assignments. The old native conversation/run identity and last
operation receipt move to `retiredConversation`. An executing operation becomes
unknown; interrupted work is not resumed. Native history files are untouched.

The Colleague package owns validation and conversion; the candidate CLI supplies
that operation to the ordered runner. Check is read-only. Apply requires all
services and native writers stopped. Every original `conversation.json` is backed
up under `upgrades/backups/20261002-colleague-conversation/<user-key>/` before the
first replacement. Conflicting backups, changed originals, invalid histories and
symlinked histories fail explicitly. Publication is atomic per record, and retry
keeps already upgraded records and original backups. The upgrade opens no native
conversation, sends no model request and changes no credentials.

Cost: per person with Colleague state, one record
(`colleague/<user-key>/conversation.json`), read once; each record it converts
is backed up and read once more just before its replacement. It names no
inputs, so an apply reads every record twice (its check, then its apply), and
its time grows with the size of the people's Colleague records, never with
sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.

## Colleague retained conversations

Since `20261227-colleague-archived-chats` (below) each kept chat is a file of its
own and the record keeps its index entry; this section describes the record as
it was.

`20261006-colleague-conversation-history` adds schema version 3 to the existing
private user record. It preserves the active public scope and its exact original
backend identity, transcript, native journal, selection, watches, observations,
assignments and unrelated fields. An empty previous-conversation list adds no
historical chat and starts no work. Only a later explicit Start fresh operation
creates a new chat identity and retains its predecessor; old native files remain
untouched. Older candidate readers must not run against the new format.

Check is read-only and accounts for the earlier schema/native upgrades still to
run in the same apply; once one is recorded, the check refuses what it converts,
as the apply does.
Apply requires all services and writers stopped. The owning Colleague operation
validates every record before publication and backs up each complete original
`conversation.json` under
`upgrades/backups/20261006-colleague-conversation-history/<user-key>/` before the
first atomic replacement. Retry retains the exact native identity and original
backup; conflicting backups (refused by the check too, before anything is
recorded begun), malformed active or archived records, links and changed
originals fail. Earlier published scripts remain immutable; their mutable
owners strictly recognize the known new format without rewriting it. No reader,
request or startup path performs the conversion.

Cost: as `20261002-colleague-conversation`'s (above): each person's record,
read once, and for each it converts, a backup left by an earlier attempt read
if there is one, a backup written and the record read once more just before
its replacement. It names no inputs, so an apply reads every record twice, and
its time grows with the size of the people's Colleague records, never with
sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.

## Native delivery journal

`20261003-conversation-native-journal` upgrades existing Colleague runtime
metadata from version 2 to 3 after the outer conversation-schema upgrade.
It preserves conversation identity, configuration, native bindings, predecessor
segments, written history and product data. The last delivered engine is derived
from accepted, nonsuperseded transcript turns. No engine starts during conversion.

An older pending native request has no saved rendered prompt. The upgrade marks
it inspection-only using its exact saved native identity. The runtime may inspect
native delivery evidence; it must not reconstruct or replay that request. Check
reports this condition as a warning. Missing identities, conflicting native fields,
unsupported versions and unfinished Undo operations fail preflight.

OpenCode bindings from an earlier development candidate that lack a saved
`databasePath` are not converted by this step. Their private native database must
be assessed and converted offline before this release can accept them. Preflight
blocks rather than guessing a database location, discarding history or opening a
replacement conversation. Do not remove the binding or edit the upgrade ledger
to bypass that failure. This candidate provides no private-database conversion.

JSKIT owns the pure metadata transformation; Colleague owns enumeration and file
publication. Check is read-only. With services and native writers stopped, apply
backs up every affected original `conversation.json` under
`upgrades/backups/20261003-conversation-native-journal/<user-key>/` before replacing
any record. Publication rereads the original bytes and uses an exclusive temporary
file and atomic rename. A retry retains already converted records and their
original backups. Invalid histories, symlinks, conflicting backups or a writer
changing a record cause an actionable failure. Native databases, credentials and
history files are never changed by this upgrade.

Cost: as `20261002-colleague-conversation`'s (above): each person's record,
read once, and for each it converts, a backup written and the record read once
more just before its replacement. It reads no native file. It names no inputs,
so an apply reads every record twice, and its time grows with the size of the people's Colleague records, never with
sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.

## Main and temporary conversation records

`20261002-session-conversations` converts each main and temporary chat to one
`conversation-log/transcript.json` record (which
`20261124-chat-transcript-log` later turns into the appended
`transcript.jsonl`). It preserves messages, timestamps,
message IDs, attachments, attribution, answering-model metadata and hidden rewind
turns. Native histories and application admission records are unchanged. Existing
integration setup decisions stay in their application-owned files.

Runtime owns conversion and session/archive inventory. Core's shared file
publisher retains the existing verified before/after manifest procedure. Check
is read-only; apply requires stopped services and native writers. Active, closing,
archived and prepared renewal histories are included. All originals are backed
up under `upgrades/backups/20261002-session-conversations/before/` before any
replacement. Archives are backed up and replaced as complete files. Old message,
attachment, metadata and derived index files are retired after the new record is
published; they remain available in the backup.

Retry validates the original and replacement copies and completes the same
prepared conversion. Conflicting data, invalid records and symlinks stop the
upgrade with an error. Restore damaged backup copies from the operator's backup
before retrying; do not delete the manifest or edit live histories to force an
upgrade. Runtime readers report that an offline upgrade is required when legacy
history remains. Opening a chat never performs historical conversion or sends a
model request as part of the upgrade.

New writes use JSKIT's shared transaction implementation under the existing
session lease. A failed callback or record replacement leaves messages and runtime
receipts unchanged together. This storage upgrade does not by itself migrate
main chat's engine orchestration to the common conversation runtime.

## Conversation Undo retirement

`20261003-conversation-undo-retirement` performs read-only inspection before the
release that removes conversation Undo. It uses the existing session inventory,
including temporary chats, closing sessions, archives and prepared renewal
archives. An unfinished or malformed `assistant_changeover.rewind` blocks the
upgrade before any pending upgrade is applied. Complete the unfinished operation
using the previous release, then stop services and retry the candidate's check.
Do not erase the marker to bypass the check: native and application history may
still disagree.

Completed historical markers, messages, receipts and native history are retained
unchanged. The step changes no application files and therefore needs no data
backup; successful apply only records its completion in the upgrade ledger.
The common runtime's separate native-journal preflight also refuses unfinished
historical Undo operations without replaying or changing them.

## Native speech output identity

New message writes may include JSKIT's optional `outputId` when the native owner
has observed the exact relationship between a live output and its saved message.
This presentation identity does not replace message IDs, turn IDs, native history
keys or delivery receipts. The canonical record stores it with that message so a
read during playback preserves the identity already being spoken.

Existing records remain valid and unchanged. No correspondence is inferred from
old text, no alias table is created, and reads do not backfill the field. Messages
without it retain the existing voice projection. This new-write-only addition
requires no historical transformation or numbered upgrade. Colleague's selected
`interimReply` is separate transient presentation and is never persisted.


## Personal assistant preference boundary

`20261006-personal-assistant-preferences` records a prospective compatibility
boundary for explicit personal avatar/voice writes. A per-person settings owner
uses `assistant-preferences/<authenticated-UID-base64url>/colleague.json` and
`coding.json`, each a schemaVersion1 envelope containing exactly avatar and voice.
Legacy `assistant-settings.json`, including its shared Colleague name, is retained
unchanged. Missing personal profiles use defaults without creating files; corrupt
or unsupported profiles fail closed in the original settings reader.

Apply this boundary through the candidate command with writers stopped before
activating personal writes. It changes only the ordered completion ledger and
requires no data backup: no existing application file is converted or repaired.
Retry is safe after interruption before ledger publication. An older registry
refuses the newer ledger, so do not remove completion entries to bypass downgrade
protection. Focused registry fixtures prove that refusal; they are not evidence
of a deployed old release or live host activation. Avatar/voice preferences do
not change conversation/session identity, microphone state or project access.

## Training assessment compatibility boundary

`20261006-training-assessments` is an appended prospective boundary for optional
schema-version-1 `learning` fields on the existing learner progress and active
summary. Admitted writes can retain pinned assessment evidence, immutable
submission references and the current lesson resume checkpoint. Existing records
without these fields remain valid. Check/apply uses the candidate's original
ordered registry with every learner-state writer stopped before activation.

The script changes only the completion ledger. It reads or converts no application
record, needs no data backup, and is safe to retry before ledger publication. The
prior registry refuses the newer ledger; do not remove ledger entries to enable a
downgrade. This is not a historical repair or proof of a running lesson. The
separate [learner-state backup/recovery procedure](training-state-recovery.md)
continues to preserve the complete private state tree. No request handler, normal
startup or project opening adds absent assessment fields.


## Training attempt-history compatibility boundary

`20261007-training-attempt-history` is appended after the assessment boundary for
explicit new schema-version-1 attempt retirement/history and the empty active
summary. Existing one-attempt reservations remain valid without an `ended` field;
no project or learning history is converted or adopted. Apply the coherent
candidate's complete ordered registry with every learner-state writer stopped
before activating these writes.

The script changes only the completion ledger. Check/apply reads or modifies no
application record, requires no application-data backup and safely retries before
ledger publication. A prior registry refuses the newer ledger; that focused proof
is registry-version refusal, not a deployed old executable or a live upgrade.
Keep the separate stopped-writer [private recovery procedure](training-state-recovery.md)
for ordinary progress protection. Do not drop history or ledger entries to enable
a downgrade. The boundary performs no Stop/archive/delete and activates no lesson
discard/restart control.


## Training question-admission compatibility boundary

`20261007-training-question-admission` is appended after attempt history. It
records the prospective new-write boundary for optional checkpoint
`pendingQuestion.assistance` and `issuedRevision`, native
`turn.metadata.trainingQuestionDelivery` in prepared/delivered phases, and
canonical user `data.trainingQuestion`. Delivered question metadata retains the
actual saved assistant `outputId`; an admitted user snapshot retains the exact
question and its delivery `conversationId`, `turnId` and `outputId`. These facts
associate an answer with a question; they do not grade it or prove a pass.

Configured Learning Main new writes also retain the accepted message and actual
native thread/turn/outer-turn tuple on this optional delivery metadata, together
with the original application-tool and retained Helper receipt formats in the
same canonical transcript. Server-bound Send preserves explicitly captured
`data.trainingQuestion` through ordinary admission and uncertain receipt repair.
These additions are prospective only: existing deliveries without the actual
tuple remain unconfirmed for Main, and absent user associations remain ungraded.
There is no historical reconstruction, replacement native history or lazy repair.

Apply the complete candidate registry with all learner and conversation writers
stopped before activating these writes. Check is read-only; this script reads or
converts no learner, message or turn record. Only the ordered ledger changes, so
no application-data backup is required for this step. Interrupted ledger
publication safely retries. Existing bytes, modes and identities remain intact;
missing historical provenance stays missing and ungraded. No request, account
read, project opening or startup backfills it.

The previous registry refuses the newer completed ledger. The focused test proves
registry-version refusal, not operation of a deployed older artifact or live host
activation. Keep normal stopped-writer backups for application-state protection;
do not delete ledger entries or invent old output associations to bypass the
boundary. This step starts no conversation, sends no message and enables no tool.

## Personal voice policy compatibility boundary

`20261008-personal-voice-policy` is appended after question admission. New explicit
personal preference writes may retain optional `readAloud` for Colleague and
coding assistants, and optional `vocalizeThinking`, `vocalizeInterimTurns` and
`thinkingSounds` booleans for coding assistants only. Existing schema-1
avatar/voice-only profiles remain valid and byte-identical until the person
explicitly saves a preference. Missing fields use the owning host's defaults;
reads, realtime hydration and ordinary startup create or repair no profile.

Apply the candidate registry with preference writers stopped before activation.
This prospective script reads and converts no application file and needs no
application-data backup. Check is read-only; apply changes only the original
ordered ledger. Interrupted publication safely retries, and the previous registry
refuses the newer ledger. The original tests preserve profile bytes, modes,
inodes and timestamps through check, interruption, retry and refusal; this is
registry-version proof, not a claim of live host activation. Published scripts
remain unchanged and the runner's normal backup/locking contract is unchanged.

## New source-less learning session bindings

Constructor-authorized new learning sessions can atomically write the optional
`learning_session` metadata field through the original session staging owner.
It retains schemaVersion1 plus the exact learner, attempt, opaque installed pin,
no-exercise purpose and conversation identity. It contains no absolute execution
path and cannot be changed through ordinary metadata writes. Archive summaries
retain that same binding through their existing metadata whitelist.

Working sessions without it keep their original bytes and behavior. No working
session, old Colleague teaching record, archived transcript or reservation is
inferred to be a learning session; no historical transformation or numbered
repair is needed for this new explicitly admitted namespace. Reads validate,
never create or repair, and refuse a claimed foreign or malformed scope. Future
format changes or adoption of existing history still require the numbered
stopped-writer upgrade procedure with script-owned backups. This prospective
format support alone activates neither a Main launcher nor a lesson.

## Optional learning Codex tool schema identity

An explicitly supplied learning Main tool configuration can write
`codex_conversation_tool_schema_identity`, a lowercase SHA256 hash, in the same
original metadata mutation as its native Codex thread/workdir identity. It
records that native binding's tool entry points, not permission to execute them.
The original binding replacement retires the optional field with its predecessor.
Ordinary unconfigured native identity writes do not add it.

Existing metadata and native histories remain unchanged. Reads validate the
matching native thread and workdir, never stamp a missing hash or reconstruct a
catalogue. A retained thread with absent or differing identity refuses a new
nonempty manifest through the shared native owner before resume. This is a
new-write-only attribute with no historical conversion or numbered repair;
authorized recovery and activation of actual lesson tools remain separate work.

## New source-bearing Learning session boundary

`20261008-learning-practice-sessions` follows personal voice policy. New trusted
constructor scopes can explicitly retain `noExercise:false` in the same immutable
`learning_session` binding, alongside the original real project source metadata.
The original source creator, source descriptor, Genesis environment, conversation
history, Git inspection and archive owners remain in use. A false scope without
its actual configured source namespace is refused; the private native directory
for no-exercise lessons is not a substitute checkout.

Apply the candidate registry with session and learner writers stopped before
activating these new writes. The script reads or converts no application file;
only the ordered ledger changes and no application-data backup is needed for
this prospective step. Check is read-only, interrupted publication safely retries
and the previous registry refuses its newer completed ledger. Existing Working
and no-exercise Learning bindings, metadata and progress are unchanged. There is
no historical adoption, inference or lazy repair. Full practice preparation,
teacher transport and installed learner acceptance require their own proofs.
Learning v2 retires the practice projects that carry this binding: see
`20261022-learning-space-reset`.


## Historical preparation-owned practice binding

`20261008-learning-practice-history` is appended after the unchanged prospective
practice boundary. The assembled candidate CLI supplies the Public Training
operation; Core retains registry/lock/ledger ownership. Check and apply require
the exact original saved learner, exercise attempt/pin, immutable managed-project
marker and preparation-owned initial session. Normal and isolated author-preview
state are inventoried separately; conflicting claims block activation. Preview
validation permits drafts only in that existing isolated owner, never for normal
learners. No model/browser path or account claim supplies upgrade authority.

This explicit historical policy adopts only that exact initial session as
source-bearing Learning. Older absence meant Working, so it does not convert every
session in a practice project or infer lesson intent from a name. Unrelated
Working sessions remain unchanged. Source files, Git commits, provider/native
identities, transcripts, learner progress, active summary and assessment receipts
are retained. Preparing does not become ready, ended does not become active,
and a missing ready session is never replaced. Missing preparing effects are
reported without manufacturing them. Corrupt pins/progress, incompatible markers,
multiple incarnations and unsafe aliases refuse the upgrade.

The original Runtime offline owner stages the immutable `learning_session` field;
ordinary reads/writers still refuse historical adoption. Archived initial sessions
require both the tar and its original JSON index. A successfully published
archive may retain the original running/source archive-operation marker; exact
published pair/status/identity supplies completion, not an invented cleared
marker. Active/closing unfinished archive operations and retained renewal state
require inspection through their original owner before conversion. This bounded
upgrade neither adopts a renewal successor nor interprets completion from its
raw marker.

Every changed file has original and replacement copies verified through the
existing upgrade-owned backup manifest before publication. Training revalidates
saved ownership against the frozen replacement binding/archive pair on every
retry, including when the publisher resumes a partly published pair without
calling its preparation callback. Changed authority, modified backup or current
bytes matching neither saved side blocks activation. Keep all writers stopped;
retry the same candidate with the same backup. Never edit the ledger, remove
history or restart an older release against partial state to bypass the error.
Existing native-tool compatibility/replacement recovery remains separate; this
upgrade changes neither installed tool manifests nor native histories.


## Paired Plan and Progress

`20261008-plan-progress` appends the paired work-plan format boundary. With all
session/plan writers stopped, the candidate command reuses Runtime's original
active/closing/scoped/archive/prepared-renewal walk and Core's verified before/after
backup publisher. It inventories exact current and history files, retains original
Markdown/status/inline evidence, legacy archive IDs and times, publishes immutable
plan documents and one atomic paired record, then retires the old path. Separate
progress is absent for old records; no historical evidence is inferred or split.

Check is read-only. Apply creates and verifies this script's before/after backups
under `upgrades/backups/20261008-plan-progress/` before any original is replaced.
The existing publisher's manifest resumes interrupted publication against exact
original/prepared bytes; conflicts, corrupt records, links and changed writers
block activation. Existing current paired records are validated and preserved.
Reads/startup never migrate data. A prior candidate must not run against the newer
ledger/layout. Fresh explicit new Plan writes create empty Progress; replacement
archives both old documents, and Make current restores the exact pair as Active.

The committed paired owner has focused lifecycle, reader, viewer and numbered-
upgrade backup/retry evidence. Those controlled checks do not establish activation
of an existing installation. Before activation, run the candidate's read-only
check, stop all writers, apply and verify the upgrade, and confirm the installed
Plan/Progress and native review lifecycle.

Cost of `20261008-plan-progress`: as `20260929-plan-history`'s (above), except
that for Main chat and each temporary chat it lists the `plans` folder and its
`plan`, `progress` and `archive` folders and reads every document there once. It
names no inputs, so an apply prepares twice. Its time therefore grows with the
plan documents kept and the archives' bytes, about twice what extracting every
archive once takes, and never with transcripts or native histories. It was
published before the size rule and, like every published script, is never
changed, so it has no test at size. A new installation records it in its
baseline and a workspace recorded past it never runs it again; one that still
has it pending with GBs of archives shows its time with `--check` before the
start.


## Independent provider credentials

`20261009-independent-provider-credentials` is an explicit reset boundary.
Run the candidate command's read-only check first;
stop all editor services and native terminal/helper writers before apply.

The new reset appends after the existing assistant-workflow boundary. An installation
that has already recorded that workflow keeps its complete ledger prefix and
runs only the new reset when all earlier entries are complete. Existing
ledger entries retain their exact published order; the date in a new ID does not
permit inserting it before an already published entry. The candidate command
checks all pending upgrades before applying any, and never rewrites old ledger
history to make a reordered registry fit.

The script clears DeepSeek, regular GLM API (`zai`) and GLM Coding Plan
(`zai-coding-plan`) from `ai-connections/codex/<provider>` and
`ai-connections/claude/<provider>` connection/config/auth-state files, and from
the existing OpenCode `ai-connections/connections.json`. It also clears target
entries in managed OpenCode `private-*/data/opencode/auth.json` and
`verify-<UUID>/data/opencode/auth.json` left by an interrupted key check, and target bearer
assignments in managed Codex `codex-app-server[-scope]/codex-home/config.toml`.
Trusted runtime roots come from the existing runtime owner, the daemon's standard
cache and its runtime directory; preflight names external locations explicitly.
The manifest accepts only those exact/structural owned targets, rejects links
and unfamiliar formats, and never uses provider/caller metadata as path authority.

This script creates its own private verified before/after backups under
`upgrades/backups/20261009-independent-provider-credentials/` before publication.
External paths are represented relative to the filesystem root in that private
manifest. Keep the same backup directory for retry; modified originals/backups
or unowned targets block progress. Backups contain secrets and must stay private.
No provider calls, key copying or provider-side revocation occur. Conversations,
history, subscription logins, unrelated providers and project files remain.
Saved routing and OpenCode's preferred destination remain selected but unavailable
until that exact orchestrator/provider is reconnected. Access controls are not
broadened; regular GLM and Coding Plan billing remain separate.

## Retained original native continuity

`20261009-colleague-native-continuity` follows the earlier Colleague schema and
native-delivery upgrades and appends after the locally committed Codex tool-policy
row. It does not depend on the provider-credential reset and never clears
credentials. Run the candidate command as the original daemon with its original
HOME/configuration; stop all services and native writers before apply.

Only a current, settled original supported native chat with unchanged
selection and no common runtime or fresh-chat transition is eligible. For Claude,
the application verifies its actor-private scope, original completed scoped
receipt, original account pins, original UUID, exact trusted physical HOME and
complete unambiguous native transcript. A newer user, partial tail, active goal,
foreign Colleague claim or unfinished effect blocks conversion. The existing
native reader supplies the original user ID/text and final carriers on explicit
stopped-inspection options; live read defaults are unchanged. A recorded
successful result qualifies its final; a recorded StructuredOutput tool input
is only a candidate, joined to the completed scoped receipt and exact final
reply. Recorded failures or conflicting candidates block conversion. Existing common
bindings and fresh-chat histories are retained. Curated external Claude histories
also require every original provider-key pin to match its current, already
verified Claude connection; the original identity owner translates those exact
pins to the shared native endpoint-aware format. Keys are read privately and
never copied, logged, checked upstream or saved by this upgrade. A removed or
changed original key blocks conversion.

An original OpenCode history requires the same private scope, native session and
exact last admitted input, with a completed native reply matching the written
product answer. Its prompt must retain the byte-exact frozen JSON-schema suffix;
the upgrade uses the original native formatter to recognize that historical
format, not a generic instruction-stripping rule. Its existing shared native history owner reads the native
session/message/part schema in a read-only fixed SQLite transaction. Native WAL,
SHM or journal files block inspection: stop and checkpoint through the ordinary
native owner first; this upgrade never checkpoints or removes them. The original
OpenCode store had no historical per-thread key digest, so conversion does not
invent one. The selected current connection is validated and pinned by the
existing fresh admission before new work. Original Codex histories require the exact original private scope, UUID and
completed native turn, the last authored words and final product reply, plus the
separate stopped native goal store. The original managed runtime context resolves
CODEX_HOME and CODEX_SQLITE_HOME; missing or live goal storage does not prove no
goal. Only absent, paused or complete goals permit conversion. Forked, rewound,
compressed, ambiguous or unsupported rollout formats remain retired;
no native file is rewritten. Original native compaction retains its raw rollout;
complete latest-run provenance is inspected directly without parsing replacement
history. Original native0.151/0.156/current0.159 row shapes are qualified; creation
version alone does not retire a compatible thread. Settled watched updates use
the exact original system marker and native autonomous-input/final provenance,
rather than pretending their old currentTurnId refers to a person reply.
Original schema1 had no account digest, so the
upgrade does not invent one. Fresh current account validation still precedes
continuation through the existing shared native server. Other unsupported native
formats stay retired with their written history unchanged. No model/auth request, native-history move or old
request replay occurs. Original receipts and all canonical messages remain.

Check accepts read-only an earlier outer schema, or runtime metadata, whose
upgrade is still to run in the same apply, and refuses it once that upgrade is
recorded; apply requires those earlier upgrades to have completed schema3. The original backup publisher creates
private verified before/after copies under
`upgrades/backups/20261009-colleague-native-continuity/` before replacing product
records. Native history and scoped receipts remain read-only and are not backed
up by that publisher. On retry, the owner reinspects native evidence against the
original backup and requires the full expected product to match the immutable
replacement, including UUID, account, paths and history cursor. Changed evidence,
backups or product bytes blocks retry. Resolve the reported cause; do not edit
the ledger, force a new account pin or start an older candidate against partial
state. Fresh native account validation still runs before subsequent work.

Cost: each person's Colleague record, read once and parsed; for each one that
qualifies (a settled Claude, Codex or OpenCode chat from before the common
runtime), its native evidence: for Claude, its scoped receipt, the provider
connections its pins name and its native transcript, read whole; for Codex, its
one rollout, streamed whole, and its thread's row in the goal store; for
OpenCode, its session's rows in the shared native database, opened read-only
(one with a stopped WAL is hashed and copied to a private snapshot first).
Before publishing it checks each native file again (its `lstat`, the goal row
read again). The publisher writes a before and an after copy of each record it
changes, and a retry reads its manifest and both copies of each record again.
It names no inputs, so an apply inspects twice. Its time grows with the
qualifying chats' native histories, never with sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.


## Known old Colleague Codex tool policy

`20261010-colleague-codex-completed-policy` appends to the published registry.
Neither the independent-credential reset nor native-Claude continuity is a
prerequisite. Review the candidate's complete ordered registry before any apply.
It is not a request-time repair.

Only a current Colleague binding with the exact original three-tool discovery
manifest is retired. Current empty/inert bindings, other engines and previous
chats remain unchanged. Missing or unfamiliar retained policies, foreign private
scope paths, pending delivery/replacement/Undo, active saved application turns and
uncertain effects block publication. Apply requires earlier outer-schema and
native-delivery upgrades. Check is read-only, creates no installation or backup,
and reports the affected actor without private message or credential contents.

Run the candidate command with every application, watch and independent product
writer stopped throughout publication. The existing host release mutex excludes
cooperating activation; the original runner's `apply.lock` excludes concurrent
upgrades. These are the established stopped-state upgrade contract, not a new
cross-process Colleague lock. Standalone operators must prevent independent
product writers and manual activation too. A concurrent product-file change
refuses publication; stopping only one writer is not sufficient.

This changes only the application metadata in `colleague/<owner>/conversation.json`.
The shared original `retireNative:true` builder retains the old native binding,
account pin, run/goal metadata and complete canonical history as its predecessor,
and creates an inert successor with the same selected model and trusted saved
paths. No native file, credential or goal is read, deleted, paused or changed;
no global native-writer/goal exclusion is claimed. The next explicit request
validates the current account, creates the empty-tool native binding and seeds
retained history under the original policy without replaying an old request.

The script-owned publisher verifies private before/after copies under
`upgrades/backups/20261010-colleague-codex-completed-policy/` before replacement.
Retries reconstruct the same transition from the verified original and immutable
prepared operation/successor IDs, and compare the entire expected replacement.
An already inert destination cannot skip that check. Modified original, backup,
manifest or product bytes refuse retry. Keep writers stopped, resolve the reported
cause and retry the same candidate and backup; never edit the ledger or start an
older executable against partially published state.

Cost: each person's Colleague record, read once; it reads no native file. The
publisher writes a before and an after copy of each record it retires, and a
retry reads its manifest and both copies of each prepared record again. It
names no inputs, so an apply prepares twice, and its time grows with the size of the people's Colleague records, never with
sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.


## Known empty imported Colleague instructions

`20261010-colleague-native-instructions` appends after the committed native
continuity and Codex tool-policy entries. It does not register or require the
separately proposed independent-provider credential reset. The normal candidate
command runs check and apply with every application/watch/product writer stopped;
no request handler or startup repairs state.

New native continuity imports use the existing Colleague `protocol.instructions`
base prompt. A previously prepared empty-prompt continuity backup remains exact
on retry; this separate numbered repair supplies its missing instructions after
the original entry completes. Do not edit the old backup or ledger.

Only a schema3 imported native runtime with the literal empty prompt, exact
selection-derived configuration, unchanged retired native ID/selection and no
predecessor, fresh-chat, pending request or replacement qualifies. Active or
uncertain application/native receipts block repair. Nonempty configurations are
unchanged. A settled failed message remains in history with its original error.
The repair changes only `runtime.configuration.systemPrompt`; it never sends a
request, revalidates/copies credentials, touches native files or changes the
binding, account, selection, seen cursor or transcript. Current native admission
still owns fresh account validation for a subsequent explicit request.

Check is read-only and creates no installation or backup. Apply uses the existing
verified private before/after publisher under
`upgrades/backups/20261010-colleague-native-instructions/`. Retry reconstructs the
exact repair from BEFORE and compares the complete prepared AFTER; changed
backup/product bytes or new eligible owners block retry. Keep writers stopped,
resolve the reported cause and retry the same candidate; never reset the ledger
or resend a failed message as part of maintenance.

Cost: as `20261010-colleague-codex-completed-policy`'s (above): each person's
record, read once, a before and an after copy of each record it repairs, and on
a retry the manifest and both copies again. It reads no native file. It names
no inputs, so an apply prepares twice, and its time grows with the size of the people's Colleague records, never with
sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.


## Simplified assistant workflow

The appended public `20261010-assistant-workflow` candidate converts supported
schema-three/four Main and temporary routing records to schema five: three
workflow states, retained stage and separate delivery state. It preserves actor,
account decision, thread/turn/message IDs and conversation data. Unfinished
scheduling becomes Waiting and requires explicit Resume workflow; uncertain
delivery still checks the original receipt. It never sends or completes a plan.

Use the existing candidate check/apply command with all application writers stopped.
Check is read-only. The script owns verified before/after backups under
`upgrades/backups/20261010-assistant-workflow/` and uses the existing staged publisher.
Unreadable or unsupported records block publication with an actionable error.
Resolve the cause and retry the same backup; changed original or prepared bytes
are refused. No opening, read handler or startup performs this conversion.

Cost: as `20260929-plan-history`'s (above), without the plans: per open or
closing session, its manifest, metadata and each temporary chat's record; per
pending renewal, its record; and every archived session's and prepared renewal's
archive extracted, and repacked only when one of those records changes. It names
no inputs, so an apply prepares twice. Its time therefore grows with the
archives' bytes, about twice what extracting every archive once takes, each tar
run bounded by its size (`archiveProgress.js`, above) rather than by the start
limit, and never with chat history. It was published before the size rule and,
like every published script, is never changed, so it has no test at size. A new
installation records it in its baseline and a workspace recorded past it never
runs it again; one that still has it pending with GBs of archives shows its time
with `--check` before the start.


## Completed retired Colleague operation receipts

`20261012-colleague-retired-operation-receipt` retains a stale completed legacy
Codex operation marker as `retiredConversation.completedOperationReceipt` and
removes only `retiredConversation.operation`. The complete marker, including its
original JSON-string arguments, result and timestamps, remains in the record.
Only a ready schema-three current legacy conversation with unchanged selection,
no common runtime or fresh-chat history and no active, pending or uncertain
application work qualifies. Unknown, unfinished, malformed or conflicting markers
refuse publication. Native history, canonical messages, account pins and native
files are not changed or replayed.

The published native continuity upgrade remains unchanged and still proves the
original native identity, completed request/final answer, private scope and account
custody. A completed application marker alone does not establish native continuity.
Because the runner checks every pending upgrade before applying any, an earlier
continuity refusal can require this explicit operator bootstrap first:

```sh
node /candidate/bin/upgrade-state.js --system-root=/absolute/vibe64/state --check --repair-colleague-retired-operation
# Stop the service and every other application/native writer before apply.
node /candidate/bin/upgrade-state.js --system-root=/absolute/vibe64/state --apply --repair-colleague-retired-operation
# Then run the ordinary full check/apply through the stopped-service owner.
```

Bootstrap uses the existing upgrade lock and validates the existing ledger without
changing it. The script owns verified before/after copies under
`upgrades/backups/20261012-colleague-retired-operation-receipt/before-continuity-bootstrap/`.
The later ordinary numbered entry uses its separate normal backup root, avoiding
collision with a full-record rewrite by native continuity. Retry verifies both
saved sides and reconstructs the exact expected replacement from the original
backup; changed product, backup or newly eligible owner refuses publication.
A missing marker after legitimate downstream conversion is a no-op for the later
numbered entry. Keep the same bootstrap backup for retries and do not edit the
upgrade ledger or the published continuity script. Failed continuity still blocks
activation; complete the candidate workflow or restore compatible state before
starting a service.

Both explicit repairs read Colleague's transcripts below the state root, where
they were before `20261201-private-secret-stores` moved them into the editor's
private state. On state whose ledger records that upgrade, applied or begun,
each repair is refused before it reads anything: that place then holds only what
a session wrote there, and the repairs only ever met state older than the move.

Cost: as `20261010-colleague-codex-completed-policy`'s (above): each person's
record, read once, a before and an after copy of each record it changes, and on
a retry the manifest and both copies again; the explicit bootstrap costs the
same once more. It reads no native file. It names no inputs, so an apply
prepares twice, and its time grows with the size of the people's Colleague records, never with
sessions, projects or archives.
It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.


## Original interactive Codex input protocol

`20261012-colleague-interactive-continuity` qualifies the original Colleague
interactive prompt from service source `31d4c318^`, which predates `autonomous`,
assignments and the configured assistant name. It reuses the same native inspector
and publication owner; the published earlier upgrade's default strict behavior
and numbered script are unchanged. Every admitted native input must match that
original field set and types, have `readOnly:false` and no watched observations.
The exact last authored ID/words, final product reply, saved/native run, original
private scope/provider/model, stopped native goal and unchanged rollout custody
remain mandatory. Modern, autonomous, uncertain or foreign formats are refused.
No native file, credentials, authored message or previous operation receipt is
rewritten, and no old request is sent.

If the earlier strict entry blocks this confirmed original format, use the same
stopped-writer procedure with the existing candidate CLI option
`--repair-colleague-interactive-continuity`, one explicit correction at a time.
Its bootstrap takes the ordinary apply lock without changing the ledger and owns
verified copies under the new ID's `before-continuity-bootstrap` directory.
Then run ordinary full candidate check/apply. The later numbered entry uses a
separate backup root and is a no-op for the already verified common binding.
Bootstrap retries re-inspect the original native evidence and exact prepared
replacement; changed native or product bytes refuse retry. Physical old native
history and the full written chat remain intact.

Cost: as `20261009-colleague-native-continuity`'s (above), for Codex chats
only: each person's record, read once, and for each qualifying Codex chat its
rollout, streamed whole, and its thread's goal row; the explicit bootstrap
costs the same once more. Its time grows with those chats' rollouts, never with
sessions, projects or archives. It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.


## Historical continuity applicability

`20261012-colleague-continuity-scope` records the correction to the shared
historical inspector's applicability. Explicit boolean autonomous inputs belong
to the original strict operation and are left byte-for-byte unchanged by the
historical correction. Their original strict completion and identity validation
still runs; an explicit mode never proves continuity by itself. Missing-mode
inputs still require the exact qualified historical producer and every native
proof. The original numbered script files are immutable and unchanged; this
separate appended entry records the shared-owner correction. No current binding,
message, account or native file is changed by the applicability no-op.

## Source explanation presentation

Optional informational function pseudocode is new cache data under
`source-editor/interpretations/` in private runtime state. Schema version 1 records
retain the source hash, prompt revision, actor/project/session scope, presentation
mode and verified Helper profile identity. Completed initial answers are saved
atomically; follow-up chats do not replace them. Reads report current/stale status
against actual saved source and guidance, without generation or historical
backfills. Missing records need no migration; invalid records give regeneration
guidance. No existing source, explanation history, cleanup ledger or Genesis
Program is transformed. These records remain informational and are excluded from
coding-agent context. Only explicit function Steps are durably cached; old optional
file/Description records remain untouched and are ignored by the new view.

New explicit interface requests may retain optional `sourceRange.presentation`
(`description` or `steps`) and its versioned prompt identity in the original
explanation record. Existing records without it remain valid and unchanged, with
their original prompt/body/range/profile and cache meaning. Reads never stamp the
field or regenerate historical answers. This additive new-write attribute needs
no historical transformation or numbered repair. `expectedHash` is an ephemeral
admission input, not authority to rewrite saved source or histories.
New symbol explanations also carry optional `sourceRange.symbolId`, resolved
against the current native index before generation. Existing explanation ranges
without it retain ordinary selection/whole-file behavior. Reads preserve a
present identity and do not infer one for old records. This additive attribute
requires no historical transformation; the existing ephemeral explanation and
durable cleanup lifetimes are unchanged.


## Upgrade backup retention

The registry's `maintainStateUpgradeBackups` operation provides read-only dry run
and cleanup under the same `editor-private/upgrades/apply.lock` used by upgrades and explicit
repairs. Scheduled daily maintenance may remove a known completed upgrade's backup
tree only after 14 days from both ledger completion and the latest filesystem
change anywhere in that tree. New repair copies extend that window. Invalid
ledgers, unknown or unfinished upgrades, symlinks and unverified ownership retain
the copies and report a reason. The applied ledger and original numbered scripts
are unchanged. These private workspace copies can contain credentials and several
projects' data; they never appear in the user-facing Project Backups folder.

### Optional source-session pin

`sessions/pinned` is a new optional relative symlink created only by an explicit
pin action. Absence means unpinned; existing session metadata and history are
unchanged. No historical upgrade or startup backfill is needed. The ordinary
alias owner validates and atomically replaces this new record.

## Claude input rejected before native write

`20261016-claude-rejected-input` repairs a retained Main routing request only
when the original exact `Claude has no active turn for this message.` guard,
interrupted native run and saved Claude binding identify the same attempted
message and thread. No native execution may remain. The existing strict native
history reader must find a complete transcript without that message's receipt
on its current branch. This is an additional conflict check; the exact original
pre-write guard and matching run/request/native IDs establish rejection, not
history absence alone. The reader retains its existing native rewind semantics.
Timeouts, missing history, changed identities and generic interruptions are not
nondelivery proof. Temporary chats remain unchanged. An archived session's Main
request is repaired too, as this upgrade was released: the archive owner reads
it in an extraction below the sessions folder, and the publisher backs up and
republishes its archive.

The repair retains the complete authored input, sender, history, native binding
and account pins. Only the failed routing receipt changes to Waiting/failed and
loses its attempted-message marker. Nothing is sent: the user must choose Retry.
This is an operator-maintenance correction, never a live read or startup repair.

Run the ordinary candidate `--check` and stopped-writer `--apply` as the original
daemon, with the original HOME and CLAUDE_CONFIG_DIR (if configured). Stop every
workspace/native writer through the normal host maintenance owner. There is no
per-chat live-apply exception. The script owns verified before/after copies under
`upgrades/backups/20261016-claude-rejected-input/`; retry rechecks native nondelivery
against the original backed-up request, then the existing publisher validates
immutable copies and destination bytes. New receipts, changed proof or changed
backups refuse recovery. Keep the same backup and all writers stopped while
resolving a refusal. Do not reset the ledger, delete the chat or resend a message
as part of the upgrade.


### `20261016-workspace-resource-identity`

Prospective boundary for optional `resourceIdentity` on newly successful
`workspace_setup` records. The existing setup owner writes it only after commands
succeed. It allows verified recovery of the same managed resources without rerunning
an unchanged recipe after daemon restart. This script neither reads nor rewrites
historical session setup; old records lack evidence and run the full recipe once.
Preflight reports that rule; apply records the boundary in the existing ledger,
and retry is a no-op. No application files change, so this boundary needs no backup.

Cost: as `20261010-assistant-workflow`'s (above), and for every session it also
finds its routing request's path and reads its agent runs through the session
store, which for an archived session extracts its archive again for each, so a
preparation extracts every archive three times. Only a Main request whose
delivery is uncertain and whose last Claude run failed with the original
pre-write guard is a candidate, and only a candidate's native Claude history is
read. It names no inputs, so an apply prepares twice. A rerun after an
interrupted apply also reads each session's backed-up request. Its time
therefore grows with the archives' bytes, about six times what extracting every
archive once takes, and with the candidates' native histories, never with any
other chat's. It was published before the size rule and, like every published
script, is never changed, so it has no test at size. A new installation records
it in its baseline and a workspace recorded past it never runs it again; one
that still has it pending with GBs of archives shows its time with `--check`
before the start.

## Goal continuation intent

`20261016-goal-continuation-intent` records the new-write boundary for Main
`assistant_goal_intent` session metadata. New Set/Resume controls record the
request to continue an exact native goal across daemon restarts, independently
of observed native status. Stop/Pause/Cancel clears intent. Existing goals remain
byte-for-byte unchanged: historical paused status cannot establish whether a
person requested Pause, so explicit Resume enrolls an older intended goal.
There is no historical backfill and no application-file backup is required.
Pending delivery still belongs to the canonical receipt owner. Startup only
continues newly recorded intent after authorization and verified native cleanup;
it does not run this upgrade or rewrite historical goals.


## Claude command-message provenance

`20261016-claude-command-messages` adds command-origin data to historical Main
and temporary assistant/commentary messages only when their exact message ID and
text match an explicitly identified native Claude local-command record. It uses
the session owner to inspect active, closing, archived and prepared-renewal
histories. Existing provenance, text, ordering, timestamps, receipts and native
history remain intact. Failed command output remains distinguishable from stdout.

The candidate CLI supplies the Terminals repair owner. Run its ordinary `--check`
before stopped-writer `--apply`; neither normal reads nor startup repair history.
Missing native history produces an actionable warning and leaves those messages
unchanged. Conflicting evidence, malformed records or unsafe paths block writes.
The existing publisher keeps immutable before/after files and archive replacements
under `upgrades/backups/20261016-claude-command-messages/`, verifies every destination
and resumes prepared bytes after interruption. Restore only through an assessed,
consistent backup recovery; never delete the ledger to rerun an applied entry.

Cost: per open or closing session, its manifest, metadata, each temporary chat's
`conversation.json` and each chat's saved transcript, read whole and parsed
once; and every archived session's and prepared renewal's archive is validated,
extracted to the temporary folder and the same files read, then repacked only
when a transcript in it changes. It reads no pending renewal. For a chat with a
candidate message (an assistant or commentary message whose ID is `claude_…_0`)
it reads the native Claude history of each Claude binding the chat names, once
per chat; a chat without one reads no native history. It names no inputs, so an
apply prepares twice. Its time therefore grows with the chats' transcripts, the
candidate chats' native histories and the archives' bytes, about twice what
extracting every archive once takes, and never with the native histories of
chats that hold no Claude command message. It was published before the size rule
and, like every published script, is never changed, so it has no test at size. A
new installation records it in its baseline and a workspace recorded past it
never runs it again; one that still has it pending with GBs of archives shows
its time with `--check` before the start.


## Retained Claude Pause

`20261017-claude-paused-goal` records the new-write boundary for optional
`pausedGoal` in existing Claude conversation records. Explicit Pause saves the
exact objective and native identity before stopping execution. New input first
clears Claude's native checker through its local command and verifies that receipt;
Resume reinstalls the retained objective, and Cancel removes it. Older records
remain byte-for-byte unchanged: process inactivity alone does not establish Pause.
There is no historical conversion or backup. The ordinary stopped-service upgrade
must record this boundary before activating the new writer.


## Retained Claude Block

`20261017-claude-blocked-goal` records the new-write boundary for optional
`blockedGoal` in existing Claude conversation records. Only an admitted Main
structured Block action saves the exact goal and a bounded external-blocker
reason; it is mutually exclusive with retained Pause. Ordinary chat disarms the
native checker and keeps this state, while Resume reinstalls the objective and
Cancel removes it. Startup recovery skips blocked goals without converting them
into human Pause. No historical prose or inactivity is interpreted, no existing
record is rewritten, and no application-file backup is necessary. Record the
boundary through the ordinary stopped-service upgrade before activating writes.

## Retired unpublished Learning boundaries

`20261020-training-step-progress` (a read-only learner-record preflight) and
`20261021-practice-sessions-ordinary` (practice-session unbinding) were
registered on main after the vibe64 0.1.35 release commit `a5266dcd` and are in
no npm release. No ledger holds them: a host's in-place update refuses any
candidate with a pending upgrade, so it never applies one; development parent
copies applied the 20261021 owners directly, without the ledger; and no normal
deployment ran after 0.1.35. A read-only check of the operator's local
workspace-daemon ledger (`<systemRoot>/upgrades/applied.json`) on 2026-10-20 found
neither ID. They were therefore removed from the registry with their owners and tests
instead of being kept as immutable history. This is not a precedent for any
published upgrade: an ID that any ledger may hold is never removed.

## Learning space reset (Learning v2)

`20261022-learning-space-reset` follows `20261017-claude-blocked-goal`. Practice
projects now live in their learner's learning space, and old Learning data is
disposable: there is no conversion. The candidate CLI supplies two owners, each
with its own backup root under this upgrade's (`training/` and `colleague/`);
Core keeps the registry, lock and ledger. `bin/upgrade-state.js` takes
`--projects-root=<absolute>` when a host keeps managed sources elsewhere;
without it the local managed source root is resolved as runtime resolves it.

- Training (`resetLearningForLearningSpace`) selects a practice project only
  when `projects/<slug>` is a real directory whose slug matches
  `^training-[a-f0-9]{32}$`, whose `project.json` parses with a schema 1
  `training` marker (canonical base64url `learnerKey`, UUID `attemptId` whose
  hex is the slug's, a `pin` object, `exercise.kind: "bundled"`) and
  `repository.mode: "managed_git"`. A Learning v2 practice project (a valid
  schema 2 marker whose `practiceId` is the slug's) is skipped silently. Any
  other look-alike gets a WARNING and is left unchanged; no other project is
  read beyond its name, so normal projects, their sessions, chats and code are
  never touched. Its old namespace is `<projectsRoot>/<slug>` (a project
  catalogue, with `--projects-root`) or `training/practice/<learnerKey>/<attemptId>/<slug>`
  plus the session source `<managedSourceRoot>/<slug>` (local). An interrupted
  deletion or archive removes the namespace before the runtime root, so a
  selected project without a namespace gets a WARNING and only its runtime root
  retires. For every learner in `training/users/` and
  `author-preview/training/users/` it also selects `progress.json`,
  `active-lesson.json`, `step-progress.json`, `reader.json`, `code-ledger.json`,
  `learning-mode.json`, the lock files that guard them (`state.lock`,
  `preparation.lock`, `step-progress.lock`, `reader.lock`, `code-ledger.lock`,
  `learning-mode.lock`), the per-practice `code-ledgers/` directory and the
  source-less `learning-sessions/` stores.
  `teacher-notes.json` and `teacher-notes.lock` (the learner's own notes) stay.
  Nothing new is written: absent learner files read as Develop mode with no
  lesson in progress.
  A v1 practice project archived as an ordinary project stays in
  `project-archives/<slug>/`; check lists those names. Practice archives are
  listed only from the learning space's own
  `training/practice-archives/<learnerKey>/<attemptId>/` by their
  `attempt.json`, so these bundles are never listed or opened as practice.
- Colleague (`retireColleagueLearningWatches`) removes every `learning-task`
  watch and its queued observations from `colleague/<owner>/conversation.json`
  through the backed-up publisher; history and other watches are kept. That
  file stays the person's Develop conversation; Learn threads
  (`colleague/<owner>/learn/`) start empty.

Training only moves; it deletes nothing. Apply first writes
`upgrades/backups/20261022-learning-space-reset/training/manifest.json` with
every source and destination, then moves catalogue namespaces to
`<projectsRoot>/.learning-reset-20261022/<slug>`, local session sources to
`<managedSourceRoot>/.learning-reset-20261022/<slug>`, and runtime roots,
learner files and local namespaces to
`training/retired/20261022-learning-space-reset/<original path>`, outside
`upgrades/backups/`, so backup retention never removes them. Namespaces move
before the runtime root that carries their marker. A rename across filesystems
copies, verifies the file list, types, sizes, SHA-256 and link targets, and only
then records the proof under `training/verified/` before it removes the
source. Retry finishes the same manifest: a move whose source is gone and whose
destination exists is complete; a copy with its proof has its (possibly
partial) source removed; a copy without it is verified first, and a copy that
differs from its source refuses. Check (`--check`) is
read-only; it lists every selected slug (learner key, lesson code) and every
learner file, warns that managed databases or resource profiles keyed by
those slugs are not removed (they become unreachable and never collide with new
practice slugs, which come from new UUIDs), and reports an ERROR for a symlink,
a non-directory, or a destination that exists without its manifest entry.

Cost: the names in `projects/`, `project-archives/` and each learner's folder,
each `training-<hex>` runtime root's `project.json` and each person's
`colleague/<owner>/conversation.json`, read once; one rename per selected item;
and the Colleague files it changes, through the backed-up publisher. An item
whose destination is on another filesystem is copied, and every byte of it is
read three times (the copy, then a SHA-256 of the source and of the copy)
before the source is removed. That copy breaks "Places on different
filesystems are refused, never copied" (**Format changes and moves**): the
script was published on 22 Oct 2026, before that rule and the size rule
(1 Dec 2026), and like every published script is never changed. Its time
therefore grows with the number of practice projects and learners, and with
the bytes of the items that cross filesystems; it has no test at size and no
estimate against the start limit. A new installation records it in its
baseline and a workspace recorded past it never runs it again; one that still
has it pending lists its items with `--check` before the start.

Removing the retired data is a manual, owner-confirmed step after the upgraded
installation has been verified: remove `<projectsRoot>/.learning-reset-20261022`
(catalogue) or `<managedSourceRoot>/.learning-reset-20261022` (local) and
`training/retired/20261022-learning-space-reset`. Vibe64 never removes them;
until then they count in "Project files". Because this upgrade is pending,
a host's in-place update refuses until its normal upgrade path has applied it. Keep
every writer stopped; never edit the ledger or start an older release against
partial state; the older registry refuses this newer ledger. Focused evidence:
`learningSpaceResetUpgrade.unit.test.js` (check-only, apply and interrupted
retry, the cross-filesystem copy and an interrupted source removal, a
tree-hash proof that normal projects, archives and the Colleague conversation
stay byte-identical, retired code ledgers, a
skipped learning-space project, kept teacher notes, a deleted namespace on
either host, refusals and a fresh install),
`stateUpgrades.unit.test.js` and `colleagueConversationUpgrade.unit.test.js`.

## Free model retirement (`20261022-free-model-retirement`)

Vibe64 no longer offers OpenCode Zen's free Big Pickle model, so saved choices
that name it (`engineId` `opencode`, `modelProviderId` `opencode`, `modelId`
`big-pickle`) are retired by this numbered upgrade rather than by read-time
repair. It runs after the learning-space reset and has two owners, each with its
own backup root under `upgrades/backups/20261022-free-model-retirement/`:

- Accounts (`retireFreeModelRouting`) deletes every Senior, Junior, Helper,
  Router and Shared backup role in `ai-connections/routing.json` that names the
  model, sets a Helper routing review's `proposed` to `null` when it names it,
  drops an orchestrator left with no roles, and increments `revision`. An
  explicitly disabled role (`null`) stays disabled. Unset roles are recommended
  again from connected AI on next use, as on first use.
- Colleague (`retireColleagueFreeModel`) keeps a `colleague/<owner>/conversation.json`
  chat whose `assistantSelection` names the model as a previous conversation,
  as Start fresh keeps it (an unfinished turn becomes `interrupted`), and
  starts a new chat with no model; the next send chooses a connected AI or
  asks the person to set one up. Watches, assignments and history are kept.
  Unlike Start fresh, it leaves the chat's compaction summary
  (`conversationSummary`) on the new chat rather than on the previous
  conversation. Nothing reads it there: JSKIT's runtime uses a summary only
  while the history holds the turn it covers (`throughTurnId`), which the new
  chat's never does, the chat's next compaction replaces it, and a previous
  conversation's summary is read by nothing. No repair upgrade moves it back
  (Review, 23 Dec 2026).

Both use the backed-up publisher; check is read-only and reports, as INFO, state
that earlier upgrades still to run in the same apply will prepare first, and
refuses it, as the apply does, once they are recorded. Session-level overrides that
name the model are not rewritten: such a session reports that its connection is
no longer recognised until another model is chosen. The historical routing V2
upgrade still interprets older state with the included row it was written for.
Focused evidence: `freeModelRetirementUpgrade.unit.test.js`,
`colleagueConversationUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

## Owner and team AI setups (`20261023-owner-team-ai-setups`)

Model routing stops being one block of roles per workflow tool. Schema 5 of
`ai-connections/routing.json` holds `owner` (Senior, Junior, Router, Colleague,
Fix it with AI, Explain & check, Quick helper) and `nonOwner` (the team setup:
Colleague, Fix it with AI, Explain & check, Quick helper). Main chat always
runs on the owner's setup; Shared backup is gone. This upgrade follows
`20261022-free-model-retirement` and has two owners, run in this order, each
with its own backup root under `upgrades/backups/20261023-owner-team-ai-setups/`:

- Terminals (`upgradeTeamSetupSessions`, `sessions/`) removes `workflowEngineId`
  from Main and temporary chat preferences and from a renewal's successor
  routing. A temporary chat opened by **Fix it with AI** for an Update conflict
  becomes mode `fix` with review off, unless it chose a Custom model, which it
  keeps. A retained routing request or goal keeps
  its delivery, stage, identities and `workflowEngineId`; its schema-4 snapshot
  becomes `{ revision, owner }` from the block of that tool, its `helper`
  assignment becomes `quickHelper`. Nothing is replayed.
- Accounts (`upgradeTeamSetupRouting`, `routing/`) picks the source block with
  Senior or Junior, preferring one with both, then Claude Code, Codex and
  OpenCode. It becomes `owner` with Helper renamed Quick helper, an explicit
  `null` kept off, a pending Helper review (which refused background helpers
  until a person chose) leaving Quick helper off with a warning, never applying
  its `proposed` choice, and
  Colleague, Fix it with AI and Explain & check following Senior, Junior and
  Quick helper. The Shared backup becomes the team's Colleague and Quick helper
  when it is Workspace use offline; a plan sign-in (Claude Code with Anthropic,
  Codex with OpenAI), a curated provider marked personal or an OpenCode
  connection saved for its owner is personal, leaving `nonOwner` empty with the
  warning "Team members will be asked to wait until the owner sets up team AI."
  Other blocks are reported as left in the backup. `revision` increments.

Both use the backed-up publisher with no provider call. Check is read-only and
reports, as INFO, routing that earlier upgrades still to run in the same apply
will prepare first, and refuses it, as the apply does, once
`20260927-assistant-helper` is recorded.
Schema 5 or an absent file is a no-op, so a retry after success changes
nothing. The live store and resolver refuse schema 4 and any `workflowEngineId`
preference with `vibe64_assistant_routing_upgrade_required` until this upgrade
runs. Focused evidence: `teamSetupUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Training learner notes (no upgrade)

Learner notes add, per learner under
`training/users/<key>/`, an optional `teacher-notes.json` (schema version 1: the
learner identity, a revision, Markdown text of at most 4000 characters,
`updatedAt`, `updatedBy` colleague or learner, and the latest 32 request IDs with
their text hashes for replay; 32 KiB bound; a later retry is refused by the
required expected revision) with its own `teacher-notes.lock`.
Only an explicit `learner-notes.update` or `learner-notes.clear` creates it. No
existing record changes and nothing is backfilled: a missing file means no notes.
A release without notes never opens the file, so it needs no compatibility
boundary and no numbered upgrade; its absence or presence cannot change attempts,
step results or completion. Readers validate the file and refuse an invalid,
oversized or another learner's record without repair. Focused evidence:
`vibe64TrainingLearnerNotes.unit.test.js`.

## Training learning mode (no upgrade)

Learn/Develop mode is one optional file per learner under
`training/users/<key>/`: `learning-mode.json` (schema version 2:
`{schemaVersion, learnerId, on}`, 1 KiB bound; version 1 was an earlier,
different shape and is refused). Only an explicit
`learning-mode.set` (the L button) writes it, last write wins; starting a
lesson also turns it on. The current lesson is not stored there: it is the one
attempt in progress in `progress.json`. A missing file means Develop, so no
backfill is needed; the `20261022-learning-space-reset` retires any earlier
Learning-mode file. Readers validate the file and refuse an invalid, oversized
or another learner's record without repair, and project admission treats a
failed read as Develop (fail open), so a damaged record never locks a learner
out of their projects. Focused evidence: `vibe64TrainingLearnerAttempts.unit.test.js`
and `vibe64TrainingLearningMode.unit.test.js`.

## Shared database session override

The optional project metadata boolean `allowSharedDatabaseSessions` is written
only by an explicit settings save. Absence retains the existing one-session
restriction for project database scope. Existing records and application data
need no transformation or request-time backfill. Disabling the override changes
future admission only; it never archives sessions or migrates database contents.

## Session state root (no upgrade)

Agent command helpers (`codex-git-command/<hash>/`: wrapper, runner, Git, Env,
Preview, Playwright, Helper commands and their run directories) and pending
uploads now live in `<system root>/attachments` instead of
`<os.tmpdir()>/vibe64-<uid>/attachments`, because a host may age temporary
space under a live agent. Nothing there is durable data: helpers are derived
files that every assistant start or reconnect rewrites, and a sent attachment is
already copied into its session's `artifacts/attachments/`. Only unsent uploads
are left behind in the old temporary root; the person attaches them again. So no
numbered upgrade moves anything and no request path repairs old locations.
After the release restarts the server, each assistant gets its helpers at the
new root when it next starts or reconnects; until then an assistant that is still
running keeps its old paths, as after any server restart. Focused evidence:
`sessionStateRoot.unit.test.js`.

## Retired tour preference (`20261023-retired-tour-preference`)

The Welcome tour that remembered `welcomeTourDone` in personal Colleague
preferences is retired: Take the tour now starts the course's orientation
lesson, whose own progress replaces the flag. This upgrade follows
`20261023-owner-team-ai-setups`. For each `assistant-preferences/<person>/colleague.json`
that holds `welcomeTourDone`, it removes that one field and keeps every other
preference as saved; profiles without it and every `coding.json` are not
touched. It uses the backed-up publisher (backups under
`upgrades/backups/20261023-retired-tour-preference/`); check is read-only, a
profile that is not a JSON object with `settings` stops the upgrade without
changes, and a retry after success changes nothing. Personal preference readers
refuse unknown fields, so a profile still holding the flag is unreadable until
this upgrade runs.

Cost: the names in `assistant-preferences/` and each person's `colleague.json`
(a few hundred bytes), read once; for each profile that holds the flag, one
backup and one atomic write. It reads nothing else, so its time grows with the
number of people and never with archives, sessions or projects: a workspace of
thousands of people reads a few MB, far inside the start limit. It was
published on 23 Oct 2026, before the size rule (1 Dec 2026), and like every
published script is never changed for it: it has no test at size. Focused
evidence: `retiredTourPreferenceUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Retired project bootstrap (`20261025-retired-project-bootstrap`)

Project records written before Genesis-first projects could hold a `bootstrap`
creation record that nothing has read since; project metadata validation now
refuses it instead of silently dropping it. This upgrade follows
`20261023-retired-tour-preference`. For each `projects/<slug>/project.json`
(the Core project-state inventory, including closed and deleting projects) that
holds `bootstrap`, it removes that one field and keeps every other field as
saved; records without it are not touched. It uses the backed-up publisher
(backups under `upgrades/backups/20261025-retired-project-bootstrap/`); check is
read-only, a record that is not a JSON object stops the upgrade without changes,
and a retry after success changes nothing. A record still holding the field is
unreadable until this upgrade runs.

Cost: the names in `projects/` and each project's `project.json` (a few KB),
read once; for each record that holds the field, one backup and one atomic
write. It reads nothing else in a project's folder (its sessions, repositories
and archives), so its time grows with the number of projects alone: a workspace
of thousands of projects reads a few MB, far inside the start limit. It was
published on 25 Oct 2026, before the size rule (1 Dec 2026), and like every
published script is never changed for it: it has no test at size. Focused
evidence: `retiredProjectBootstrapUpgrade.unit.test.js`,
`studioProjectContext.unit.test.js` and `stateUpgrades.unit.test.js`.

## Workspace assistant name only (`20261025-workspace-assistant-name-only`)

Workspace assistant settings (`assistant-settings.json`) now hold only the
shared Colleague name. Avatar, voice, talk mode, send mode and narration values
saved there are retired: each person's own assistant preferences hold avatar,
voice, read-aloud and narration choices, and nothing edits the retired values.
This upgrade follows `20261025-retired-project-bootstrap`. A file with other
fields is rewritten to `{ "colleagueName": ... }` when it holds a name, and
removed when it does not, so the default name applies; a name-only file and a
missing file are not touched. It uses the backed-up publisher (backups under
`upgrades/backups/20261025-workspace-assistant-name-only/`); check is read-only,
a file that is not a JSON object stops the upgrade without changes, and a retry
after success changes nothing. The settings reader refuses any other field, so a
file still holding one is unreadable until this upgrade runs. Focused evidence:
`workspaceAssistantNameOnlyUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

## Unused Codex caches (`20261029-codex-unused-caches`)

Every Codex process Vibe64 launches now runs with plugins and apps off, and
removing a Codex provider connection deletes that home's runtime-only data.
This upgrade follows `20261025-workspace-assistant-name-only` and removes what
earlier releases left behind. In the managed `~/.codex` of the OS user running
the command, and in every curated provider home
(`ai-connections/codex/<provider>/home/.codex`), it removes the plugin and app
caches that JSKIT's `codexHomeDisposablePaths` lists. A provider home without
`connection.json` also loses its diagnostic log database, `.tmp`, `cache` and
`tmp`. Auth, config, the catalogue, sessions and the state databases are kept.
The owner is Core's `codexCacheUpgrade.js`, supplied by the candidate CLI; the
script refuses to run without it. Nothing it removes is saved state, so it keeps
no backup. Check is read-only and reports each home with how many entries it
would remove, never their content. A home reached through a link is reported as
a warning and left alone, and a retry after success finds nothing. An entry the
apply cannot remove (a folder the OS user may not write) is reported as a
warning, named by its path in its home, and left: nothing reads it, so the
upgrade completes rather than stopping each apply after its first change. Run it as the
OS user that owns those homes, with Vibe64 and every Codex process using them
stopped. Focused evidence: `codexUnusedCachesUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

Cost: per Codex home, the managed one and one per curated provider (a fixed
few), the `lstat`s on its way and the names in the home and in its fixed plugin
and app folders. It reads no file's contents, so sessions, rollouts and the
state databases cost nothing whatever their size. The apply removes each entry
it listed, and that time grows with the files inside those caches. It names no
inputs: its check and its apply each list the homes. It was published before the size rule and, like every published script, is
never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending shows its time with `--check` before the start.

## Stale cloned branch in session checkouts (`20261030-cloned-default-branch`)

New sessions keep no local copy of the branch they cloned (usually `main`):
source creation removes it under Git's proof and records the outcome in
`source_default_branch_local`. This upgrade follows
`20261029-codex-unused-caches` and gives existing session checkouts the same
treatment. The owner is Terminals' `clonedDefaultBranchUpgrade.js`, supplied by
the candidate CLI; the script refuses to run without it. It decides with the
same `clonedDefaultBranchProof` and removes with the same `git branch -d` as
creation, so both report identically.

It visits every project's active sessions (`projects/<slug>/sessions/active/`)
whose `source_kind` is `session_clone`. The checkout is the one Core's
`sessionSourcePath` accepts from `source_path`, wherever that is; archived
sessions have none. A session is skipped, and reported, when it already records
an outcome (as every session created since creation began recording it does),
its status is not active or blocked (a renewal or archive owns it), or its
record lacks `source_default_branch`, `base_commit` or `branch`; a missing
checkout is a warning. The copy goes only when HEAD is the recorded session branch and every
commit on it is also on `origin/<branch>` or `base_commit`, and `git branch -d`
refuses again unless it is merged into its upstream or HEAD, so its commits stay
reachable. Each inspected session records `removed`, `kept_head_on_default`,
`kept_head_detached`, `kept_session_branch_not_checked_out`,
`kept_unpublished_commits`, `absent` or `git_failed` through the session store.
A Git failure, including a refused ownership check, stays with its session: it
records `git_failed`, reports a warning and the upgrade continues. Git runs as
the command's user through the session-source runner, which marks only that
checkout as safe through its environment; nothing is written to the user's or
the system's Git configuration.

A session that later opened a pull request records the pull request branch as
`source_default_branch`, so its record no longer names the cloned copy. The
upgrade skips it and reports why; it keeps its copy of the cloned branch.

Before removing a copy, apply writes
`upgrades/backups/20261030-cloned-default-branch/<project>/<session>.json`
(private): the project, session id, checkout path, branch name, object id and
the branch's `branch.<name>.*` configuration as `{ key, value }` entries. It
reads the file back and compares it before Git runs. A backup that cannot be
written or verified, or an earlier one that differs, stops the upgrade before
that copy is removed and leaves it pending. To recreate a copy, run
`git -C <sourcePath> update-ref refs/heads/<branch> <objectId>`, then
`git -C <sourcePath> config --add <key> <value>` for each configuration entry.

Check is read-only: it reports, per session, whether its copy would be removed,
why it stays or why the session is skipped, and writes no backup. A retry skips
sessions with a recorded outcome, reuses a matching backup, and records
`removed` for a session whose copy is gone and whose backup exists (an apply
interrupted after removal). Run it as the OS user that owns the session state,
with Vibe64 and every session process stopped. Focused evidence:
`clonedDefaultBranchUpgrade.unit.test.js`, `vibe64SessionSourceGit.unit.test.js`
and `stateUpgrades.unit.test.js`.

## Old repair chats removed (`20261104-temporary-repair-chats-removed`)

AI tasks replaced the temporary chats that repair flows opened (Fix it with AI,
Update and Save repairs, workspace setup and the other repairs). This upgrade
follows `20261030-cloned-default-branch` and deletes those repair chats, as Close
deletes one. The person's own temporary chats stay exactly as they were, with
their records, transcripts, attachments and native history, and so do the chats
Colleague created for them and its reviews.

A repair chat is a conversation record without a `task` field that has at least
one filled repair field: a non-empty `completionMessage`, `dedupeKey`,
`failureMessage`, `nextStepMessage`, `recoveryNotice`, `recoveryOperation`,
`recoveryConflictId`, `recoveryContext`, `recoveryOutcome`,
`recoveryOutcomeMessage`, `recoveryRequestId` or `runConflictId`, a non-empty
`recoveryRetryKeys`, or `recoveryAutoPaused: true`. Only the repair flows wrote
these fields (top level since 16 September 2026); a person's own chat saved them
empty or not at all, and Colleague's create tool never described them, though its
free-form `presentation` would have passed them through. Every Fix it with AI chat
since 26 September also saved its `recoveryContext`. The automatic Update retry
that fills `recoveryRetryKeys` and `recoveryAutoPaused` ran only for a chat whose
`recoveryOperation` was `update`. Records
with `task` are AI tasks and stay.

The owner is Terminals' `temporaryRepairChatsUpgrade.js`, supplied by the
candidate CLI; the script refuses to run without it. Runtime's session store
(`prepareTemporaryConversationRemoval`) inventories and stages the files, and
Core's `publishStateUpgradeFiles` backs them up and publishes them.

It visits every project's active and closing sessions and the archives a
renewal prepared (`sessions/archived/.renewals/`). Other archived sessions are
not visited and keep their repair chats. For each repair chat it deletes the
record's folder (`conversations/<id>/`: record, transcript and presentation),
the session attachments whose `attachment.json` names it, the session metadata
of its Claude binding (`claude_conversation_<nativeId>`) and Claude's native
history, through JSKIT's `retireClaudeConversationHistory` (the transcript and
its `file-history`, `image-cache` and `uploads` folders). That history is found
from the saved `nativeWorkdir`, else the session's managed source; one with
neither is reported as a warning and left. A prepared archive is repacked
without the deleted folders.

Codex threads and OpenCode sessions can be deleted only by their running
engine, so the upgrade hands a live repair chat that has one to Close instead of
deleting it. It rewrites only that chat's record into the record Close keeps
when it could not finish: `state: "closing"`, its Codex and OpenCode
conversations in `nativeBindings` (the current one included, so
`providerConversationId` names it until Close releases it) and an `error` that
says what will happen. Its Claude conversation, if any, still goes with the
upgrade, as above; its transcript and attachments stay for Close. Close then
deletes each conversation through its engine (stop, then delete), then the
chat's attachments, transcript and record, exactly as it does for a Close the
person retries. It runs by itself after a turn of that engine settles in the
same session (a Main chat turn, a temporary chat's or an AI task's), so no engine
starts only for it; locally and hosted alike. Until then the chat shows as
closing with that notice, and the person's own Close finishes it at once, as
does archiving or renewing its session, which finishes every closing record
first. A chat holding both Codex and OpenCode conversations is reported as a
warning and waits for the person's Close or the session's archive or renewal,
since no single engine's turn covers it. In a
prepared renewal archive no Close reaches the chat, so its Codex and OpenCode
conversations stay in the engine's own storage and the report counts them;
`20261110-archived-closing-chats` reads them from this upgrade's before copies
and records them for the archive's native-history retirement. The
engine upload copies of the attachments are not visited: offline their folder
cannot be named, and the server's startup sweep expires every copy after 30
minutes.

A record that cannot be read or whose identity does not match its folder, an
unreadable `task` or native binding of a repair chat, an unknown engine, a
Claude id that is not a UUID, or a repair chat's Claude, Codex or OpenCode
conversation shared with the session's main chat (current or retired), an AI
task or a kept chat stops the upgrade before anything changes.

Backups go under `upgrades/backups/20261104-temporary-repair-chats-removed/`.
`sessions/` is the publisher's manifest, with the before copy of every deleted
file and prepared archive and the after copy of each repacked archive; copy
`sessions/before/<path>` back to `<systemRoot>/<path>` to restore one. `claude/`
holds every deleted Claude file at its path inside Claude's storage, copied
privately and verified before deletion.

Check is read-only: per project it reports how many repair chats would be
deleted (in live sessions and prepared archives) with their attachments, how
many would be handed to Close, and how many temporary chats and AI task
conversations it keeps; then how many Claude conversations it deletes, how many
Codex and OpenCode conversations it hands to Close, and how many it leaves in
the engine's storage; then the number of state files to change. Apply deletes Claude's history first,
then publishes the record deletions, then removes the conversation and
attachment folders they emptied. A rerun before publication starts inventories
again, finding deleted Claude history absent; a rerun after it starts finishes
publication; a later run changes nothing. A Claude history that cannot be
deleted is reported as a warning and stays. Run it as the OS user that owns the
session state and Claude's storage (`CLAUDE_CONFIG_DIR` or `~/.claude`), with
Vibe64 and every session process stopped. A rerun finds a handed-over record
already in its closing form and leaves it unchanged. Focused evidence:
`temporaryRepairChatsUpgrade.unit.test.js`, the hand-over case in
`vibe64TemporaryConversations.unit.test.js` (the upgrade's record, then Close
after the engine's next turn) and `stateUpgrades.unit.test.js`.

This upgrade reached `main` on 5 November 2026 leaving Codex and OpenCode
conversations in the engine's storage. Before any release or deployment ran it
(the last release, 0.1.53, is from 3 November), it was amended under the same id
to hand them to Close.

## Connected repository copies (`20261106-connected-repository-copies`)

Connected repositories became per-session copies, beside each session's source
in `connected/<name>`, replacing the links between sessions of different
projects. This upgrade follows `20261104-temporary-repair-chats-removed` and
retires those links. The owner is Runtime's `connectedRepositoryCopiesUpgrade.js`,
supplied by the candidate CLI; the script refuses to run without it.

It visits every project's active sessions. A session that records any of
`connected_sources`, `connected_contribution`, `connected_submissions` or
`connected_session_name` loses them, together with its cached update check
(`repository_update_check`), which may still describe a linked session. A former
consumer, one with `connected_sources`, also has its stored preparation's
`recipeHash` cleared in `workspace_setup`, so it prepares its workspace again on
its next start and makes its own copies. A former receiving session keeps
everything else and is an ordinary session again: it saves to its project's
main. Sessions whose status is not active or blocked (a renewal or archive owns
them) are skipped and reported; their old records stay and nothing reads them.
Archived sessions are not visited. No file, commit or branch is moved or
deleted, nothing is fetched or pushed, and the former contribution branches stay
on GitHub.

Before changing a session, apply writes
`upgrades/backups/20261106-connected-repository-copies/<project>/<session>.json`
(private): `{ schemaVersion: 1, project, sessionId, metadata }`, where `metadata`
holds the exact value of every record it removes or rewrites. It reads the file
back and compares it first; an earlier backup that differs stops the upgrade
before that session changes, and the check, which writes no backup, refuses it
too, before anything is recorded begun. To restore a session, with Vibe64 stopped, write
each value back as the file of that name in the session's `metadata/` folder,
followed by a newline.

Check is read-only: it reports, per session, which records would go and whether
it would prepare again, and how many sessions it would change and skip. A rerun
finds nothing left to remove and keeps the first backup. Run it as the OS user
that owns the session state, with Vibe64 and every session process stopped.
Focused evidence: `connectedRepositoryCopiesUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

Cost: per project, one listing of its `sessions/active`; per active session,
its `connected_sources` file and its metadata (every metadata file and trusted
record), each read once, whether or not it has links; and per session with
links, its status, its backup (read, or written and read back) and at most six
metadata files removed or rewritten. It reads no closing or archived session,
archive, chat or transcript, so its time grows with the active sessions and
their small metadata files, never with archives or history: a few thousand
small reads for hundreds of active sessions, an estimate far inside a managed
host's five-minute start limit. It was published before the size rule and is
never changed, so it has no test at size. A new installation records it in its
baseline and a workspace recorded past it never runs it again.

## Each chat's own finishing steps (`20261107-chat-finishing-steps`)

The chat mode now chooses only who works. Review, Deslop, the UI pass and Save
are the four finishing steps of a piece of work, chosen per chat in every
main-chat mode, so `assistant_routing` saves `review`, `deslop`, `uiPass` and
`autoSave` as separate booleans. Before, `review` meant Auto's optional Deslop
(Auto's review was mandatory), `uiPass` was written only while on, and only Auto
ran any of them. The owner is Terminals' `chatFinishingStepsUpgrade.js`,
supplied by the candidate CLI; the script refuses to run without it.

Through the stopped session store, the same inventory and verified backup
publisher as `20261023-owner-team-ai-setups`, it converts every active, closing
and archived session's main chat preferences, each temporary chat's, and a
pending renewal's successor:

- Auto, Senior and Junior: `review: true`, `deslop` the old `review` (absent
  read as on), `uiPass` the old `uiPass` (absent read as off), `autoSave` the
  old `autoSave` (absent read as on), so Auto does exactly what it did. Senior
  and Junior chats saved those same choices for a return to Auto, so the
  person's choices carry over.
- Custom, which saved no choice: the defaults when this upgrade was published
  (`review`, `deslop` and `autoSave` on, `uiPass` off), frozen in the script.
- Temporary chats, Fix it with AI and lessons (a session with
  `learning_session` metadata, main chat and a pending successor alike): all
  four off; they run no finishing step. Deslop must never rewrite a learner's
  code, and a lesson teaches Save.

A value that already saves `deslop` is current and left alone, so a retry
changes nothing. An unreadable or unknown chat mode stops the upgrade before
anything is written. Saved routing requests and goals are untouched: a request
admitted before the change has no `finishing` record and is read as Auto's, with
its mandatory review and its captured Deslop, and nothing is replayed. New writes
always save all four booleans, so a saved chat mode without `deslop` missed this
upgrade: reading it refuses with `vibe64_assistant_routing_upgrade_required`
instead of reading it as the defaults. Focused evidence:
`chatFinishingStepsUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

Later, new chats started in Auto with all four steps on, the UI pass included.
That changed only `ASSISTANT_FINISHING_DEFAULTS` and the mode a new session
starts in, and needed no upgrade: since this one every saved chat holds its own
four choices and its mode, so existing chats keep theirs, and this script keeps
the defaults it was published with.

Cost: as `20261010-assistant-workflow`'s (above): per open or closing session,
its manifest, metadata and each temporary chat's record; per pending renewal,
its record; and every archived session's and prepared renewal's archive
extracted, and repacked only when one of those records changes (a check repacks
a changed archive too). It reads no transcript, plan or native history. It names
no inputs, so an apply prepares twice. Its time therefore grows with the
archives' bytes, about twice what extracting every archive once takes, each tar
run bounded by its size (`archiveProgress.js`, above) rather than by the start
limit, and never with chat history. It was published before the size rule and,
like every published script, is never changed, so it has no test at size. A new
installation records it in its baseline and a workspace recorded past it never
runs it again; one that still has it pending with GBs of archives shows its time
with `--check` before the start.

## Archived closing chats (`20261110-archived-closing-chats`)

No Close reaches a chat in an archive. Before Archive session and renewal
finished every interrupted Close first, a chat or AI task whose Close had not
finished (a closing record: one whose Close failed, or an old repair chat that
`20261104-temporary-repair-chats-removed` handed to Close) was packed into its
session's archive, and its native conversations stayed in the engine's storage.
So did the Codex threads and OpenCode sessions of the repair chats `20261104`
removed from prepared renewal archives. This upgrade follows
`20261107-chat-finishing-steps` and cleans both up. The owner is
Terminals' `archivedClosingChatsUpgrade.js`, supplied by the candidate CLI; the
script refuses to run without it. Runtime's session store
(`prepareTemporaryConversationRemoval` with `allArchives`, and
`readArchivedConversations`) inventories and stages the files, and Core's
`publishStateUpgradeFiles` backs them up and publishes them.

It visits every project's published archives and the archives a renewal
prepared (`sessions/archived/.renewals/`); live sessions are not changed, since
Close and archiving finish their closing records. In each archive it deletes
every closing record as Close deletes one: its folder (`conversations/<id>/`:
record, transcript and presentation), the session attachments whose
`attachment.json` names it, the session metadata of its Claude bindings
(`claude_conversation_<nativeId>`) and Claude's native history, offline through
JSKIT's `retireClaudeConversationHistory`, found from the saved `nativeWorkdir`,
else the session's managed source. The archive's other chats and AI tasks stay;
the archive's own native-history retirement covers theirs.

Codex threads and OpenCode sessions can be deleted only by their running engine.
Each one a deleted closing record names, and each one `20261104` left, is
recorded as a retired native binding of its archived session: an entry of
`retiredConversations` in its `assistant_changeover` metadata, `{ conversationId,
assistantSelection, workdir, modelProviderId }`, as an accepted replacement
records its predecessor. The host's retirement of archived native history then
deletes it through its engine, preserving any native-only text in the archive
first, as it does the main chat's. Its folder is the main chat's for that
engine, else the session's source path; its Codex home is the session's routing
home (`openai` when none is saved). One with no saved folder is reported as a
warning and left. The ids `20261104` left are read from its manifest
(`upgrades/backups/20261104-temporary-repair-chats-removed/sessions/manifest.json`):
each before copy of a prepared archive, verified against the manifest's digest,
names the repair chats it removed (records without `task` with a filled repair
field). They are recorded on that session's archive, published since or still
prepared; a session with no archive any more is reported as a warning. The
archive is repacked once, without the deleted folders and with the new
`assistant_changeover`.

A record that cannot be read or whose identity does not match its folder, an
unreadable native binding or `assistant_changeover`, an unknown engine, a Claude
id that is not a UUID, an unreadable or changed `20261104` before copy, or a
closing record's (or a `20261104` repair chat's) conversation shared with the
archive's main chat (current or retired), an AI task or a kept chat stops the
upgrade before anything changes.

Backups go under `upgrades/backups/20261110-archived-closing-chats/`.
`sessions/` is the publisher's manifest, with the before and after copy of every
repacked archive; copy `sessions/before/<path>` back to `<systemRoot>/<path>` to
restore one. `claude/` holds every deleted Claude file at its path inside
Claude's storage, copied privately and verified before deletion.

Check is read-only: per project it reports how many closing chats and AI tasks
it would delete (in published and prepared archives) with their attachments;
then how many Claude conversations it deletes, how many Codex and OpenCode
conversations it records for retirement (of these chats, and those `20261104`
left), and how many it leaves without a saved folder; then the number of state
files to change. Apply deletes Claude's history first, then publishes the
repacked archives. A rerun before publication starts inventories again, finding
deleted Claude history absent; a rerun after it starts finishes publication; a
later run changes nothing. A Claude
history that cannot be deleted is reported as a warning and stays. Run it as the
OS user that owns the session state and Claude's storage (`CLAUDE_CONFIG_DIR` or
`~/.claude`), with Vibe64 and every session process stopped. A host that records
an archive's native-history retirement as finished must retire it again for the
bindings this adds. Focused evidence: `archivedClosingChatsUpgrade.unit.test.js`
and `stateUpgrades.unit.test.js`.

Cost: the `20261104` manifest, read once, and each before copy of an archive it
names, hashed whole against that manifest and extracted to read its records;
then through the session store's inventory every published and prepared renewal
archive, validated, extracted to the temporary folder and its records read, and
repacked only when it holds a closing record or a binding `20261104` left. Only
the apply reads Claude's native history, the files of each closing record's
Claude conversation, each copied to its backup before deletion. It names no
inputs, so an apply prepares twice. Its time therefore grows with the bytes of
every archive and of the `20261104` before copies, about twice what extracting
them all once takes, each tar run bounded by its size (`archiveProgress.js`,
above) rather than by the start limit. It was published before the size rule
and, like every published script, is never changed, so it has no test at size. A
new installation records it in its baseline and a workspace recorded past it
never runs it again; one that still has it pending with GBs of archives shows
its time with `--check` before the start.

## Workspace prepared tree (`20261112-workspace-prepared-tree`)

Prospective boundary for optional `preparedTree` on `workspace_setup` records:
the recipe hash, the session source's commit and a digest of its uncommitted
changes, and the same for each connected repository by name, as a successful
preparation leaves them. An Update keeps the record while it marks preparation
`required`, so preparing the very same tree again runs no step; a failed,
cancelled or running record never keeps one. This script neither reads nor
rewrites historical session setup: a record without the field matches no tree,
so that session's next Update runs its declared recipe as before, and records
the tree from then on. Preflight reports that rule; apply records the boundary in the existing
ledger, and retry is a no-op. No application files change, so this boundary
needs no backup.

## Workspace prepared steps (`20261113-workspace-prepared-steps`)

Prospective boundary for optional `preparedSteps` on `workspace_setup` records:
for each Workspace setup step that names the files it reads (`from`), a digest
of its command (argv, working directory, runtimes and named inputs) and a
digest of what those files held when it last succeeded, with the identity of
the resources it ran on. Each step is recorded as it succeeds; a failed or
cancelled step, and every step after it, keep no record. An Update keeps the
records while it marks preparation `required`; any other invalidation drops
them. A preparation that is not an explicit Prepare workspace skips a recorded
step while both digests are unchanged and the resources were not created
again. This script neither reads nor rewrites historical session setup: a
record without the field matches no step, so that session's next preparation
runs every step as before, and records them from then on. Preflight reports
that rule; apply records the boundary in the existing ledger, and retry is a
no-op. No application files change, so this boundary needs no backup.

## Passes after a completed plan (`20261114-after-plan-passes`)

Passes now run automatically only when a plan is completed, never when a turn
ends and never on Save. Each chat saves the passes ticked to run after a
completed plan (Passes: After a plan) instead of the review, Deslop and UI pass
switches, so `assistant_routing` saves `afterPlan` (the ticked pass ids, in
Genesis's Master pass order), `afterPlanDeep` (those run deeply) and `autoSave`.
The owner is Terminals' `afterPlanPassesUpgrade.js`, supplied by the candidate
CLI; the script refuses to run without it.

Through the stopped session store, the same inventory and verified backup
publisher as `20261107-chat-finishing-steps`, it converts every active, closing
and archived session's main chat preferences, each temporary chat's, and a
pending renewal's successor:

- Every main-chat mode: `review` (Review stays ticked; it is mandatory now) and
  `security-pass` (also mandatory), `data-pass` and `quality-pass` ticked,
  `ui-pass` ticked exactly when `uiPass` was on (absent read as on), `deslop`
  ticked exactly when `deslop` was on; `speed-pass`, `ux-pass` and
  `identity-pass` unticked; `afterPlanDeep` empty; `autoSave` kept (absent
  read as on). The old `review` switch is dropped: Review can no longer be
  turned off.
- Temporary chats, Fix it with AI and lessons (a session with
  `learning_session` metadata, main chat and a pending successor alike): only
  the mandatory pair, which never runs there, and `autoSave` off.

It also moves every saved routing request (`assistant_routing_request`, main
chat's and each temporary chat's) from schema version 5 to 6: `finishing`,
`reviewMessage` and `unreviewed` are dropped and `afterPlan` is null, so a
request admitted before the upgrade never starts after-plan passes and nothing
is replayed. An unfinished request whose finishing turn had not reached the AI
(a direct chat's review stage, or Auto's prepared review follow-up that was
never delivered) is stopped with the reason and its follow-up removed, so a
Resume can never send the old finishing instructions; an uncertain or sending
delivery keeps its follow-up for its receipt check.

A chat mode that already lists `afterPlan`, and a request already at version 6,
are current and left alone, so a retry changes nothing. An unreadable or
unknown chat mode, one without the 20261107 `deslop` field, or a request at any
other version stops the upgrade before anything is written. New writes always
save `afterPlan`, so a saved chat mode without it missed this upgrade: reading
it refuses with `vibe64_assistant_routing_upgrade_required` instead of reading
it as the defaults, and a request at another version refuses with
`vibe64_assistant_workflow_upgrade_required`. There is no lazy backfill. The
session's `after_plan_base` metadata (the commit the next after-plan passes
start from) is new and optional: without it, passes start from the merge base
of the session's HEAD with the canonical commit it last saw, so no upgrade
writes one. Focused evidence: `afterPlanPassesUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

Cost: as `20261107-chat-finishing-steps`'s (above); its saved routing requests
are among the metadata it reads there. It names no inputs, so an apply prepares
twice. Its time therefore grows with the archives' bytes, about twice what
extracting every archive once takes, and never with chat history. It was
published before the size rule and, like every published script, is never
changed, so it has no test at size. A new installation records it in its
baseline and a workspace recorded past it never runs it again; one that still
has it pending with GBs of archives shows its time with `--check` before the
start.

## Staging Env scope (`20261114-staging-env-scope`)

The application a host publishes from the workspace is Staging, never
production, so the project-stored Env scope for it is `staging`, not `prod`.
Each project's Env values (`projects/<slug>/env/user-values.json`) keep their
scopes under `environments`; the script moves `environments.prod` to
`environments.staging` exactly as saved, with every other field and scope kept.
Files without `prod` are not touched, so a retry changes nothing. A file holding
both `prod` and `staging`, which no release wrote, or one that is not a JSON
object with an `environments` object stops the upgrade before anything is
written. It uses the verified backup publisher of
`20261025-retired-project-bootstrap`, so each original is kept under
`upgrades/backups/20261114-staging-env-scope/before/`.

Runtime config now refuses the `prod` scope, naming `staging`, so Env values
that missed this upgrade fail to read instead of being read as another scope;
`vibe64-helper env` refuses `prod` and `production` in the same way. There is no
lazy backfill. The exec helper's root-owned staging access files, and a host's
own deployment records, belong to the host and are not part of this upgrade.
Focused evidence: `stagingEnvScopeUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Staging folder names (`20261119-staging-folders`)

Staging names only the app a host runs on the workspace's own server, so the
folders whose names said "deployment" or "staging" for something else were
renamed. In each project state directory (`projects/<slug>`) the script moves:
`deployments`, the project's Staging records, to `staging`; Files' unfinished
items from `.vibe64-staging` to `.vibe64-incoming` in `drop-zone`, `backups` and
each active or closing session's `drop-zone`; and the archive packing folder
`sessions/archived/.staging` to `sessions/archived/.packing`. Each folder moves
whole with what it holds, by one rename, so nothing is copied or backed up.
Writers are stopped, so an item an upload or an archive left there moves as it
was: Files removes unfinished items after seven days and the session store
still refuses a session id whose packing leftover remains, as before.

A folder already moved is skipped, so a retry changes nothing. A project that
holds both names, an old name that is not a folder, or a symbolic link on the
way stops the upgrade before any folder moves. Files inside session archives
keep the names they were packed with, and Repo's unfinished items in a
checkout's Git directory (`vibe64-file-staging`) are not moved; neither is read
again. A host's own files inside `staging` are the host's, and move with it.

The same release stops naming staging when it refuses an old scope word:
runtime config refuses `prod`, and `vibe64-helper env` refuses `prod` and
`production`, as it refuses any unknown scope, because Production is now a
host's own Deploy to production and never another name for Staging. Env values
that missed `20261114-staging-env-scope` still fail to read.
Focused evidence: `stagingFoldersUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Passes in plans (`20261123-passes-in-plans`)

A plan's passes now live in the plan: its last section, `## Passes`, lists one
checklist item per pass (`- [ ] Security pass: the plan's changes`), written
when the plan is made from the chat's After a plan ticks, and passes the person
starts join it (or a small plan of their own). The plan's next pass is its
first unticked Passes item, read from the plan each time, so the routing
request no longer carries a list of passes: a pass turn's request holds only
`pass: {id, title, item, request}`. The owner is Terminals'
`passesInPlansUpgrade.js`, supplied by the candidate CLI; the script refuses to
run without it.

Through the stopped session store and the same verified backup publisher as
`20261114-after-plan-passes`, it moves every active, closing and archived
session's saved routing request (`assistant_routing_request`, main chat's and
each temporary chat's) from schema version 6 to 7: `passChain` is dropped, and
an Auto plan handoff's `draft` is dropped (Senior now writes the plan from the
request and the conversation). A request still at one of its after-plan passes
(`stage: "pass"`) is marked complete and stopped, with its follow-up and error
removed: its plan was completed before its passes ran, so it has no Passes
section to continue from, and nothing is replayed. The person can run any of
those passes from Passes. Plans are not changed: an active plan made before the
upgrade has no Passes section, so completing it runs no passes; the next plan
gets one.

A request already at version 7 is current and left alone, so a retry changes
nothing. An unreadable request, or one at any other version, stops the upgrade
before anything is written. A request at another version refuses with
`vibe64_assistant_workflow_upgrade_required`; there is no lazy backfill.
Focused evidence: `passesInPlansUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

Cost: per project, per open or closing session, its manifest, metadata and each
temporary chat's record, read once; per pending renewal, its record; and every
archived session's archive is validated, extracted to the temporary folder and
those records read, then repacked only when one of them changes. It reads no
chat history, transcript or plan of an open session. It names no inputs, so an
apply prepares twice: its check reads all of this, and its apply reads it
again. Its time therefore grows with the archives' bytes, about twice what
extracting every archive once takes, each tar run bounded by its size
(`archiveProgress.js`, above) rather than by the start limit. It was published
before the size rule and is never changed, so it has no test at size. A new
installation records it in its baseline and a workspace recorded past it never
runs it again; one that still has it pending with GBs of archives shows its
time with `--check` before the start.

## Session temporary folders (`20261124-session-temp-folders`)

A session's temporary folder, its AI commands' `TMPDIR`, moved from `tmp`
beside its source to `v64s-` and 12 hex digits in the editor's own temporary
folder (on a managed workspace, the workspace's temporary folder), so its path
is short whatever the workspace, project and session are named and a Unix
socket a command makes below it fits 107 bytes; beside the source it reached 146
bytes at the longest names. This upgrade follows `20261123-passes-in-plans` and
removes the old folders. The owner is Runtime's `sessionTempFolderUpgrade.js`,
supplied by the candidate CLI; the script refuses to run without it.

It visits every project's sessions in `sessions/active`, whatever their status,
and for each managed session checkout recorded in `source_path` (kept or
already removed) looks at `tmp` beside it. A real folder there is removed with
everything in it. Nothing is backed up: it held only throwaway files, which
archive and renewal also remove without a copy, and the new folder starts
empty. Anything else named `tmp` there (a link, a file) is not what Vibe64 made
and stays, with a warning, and a link is never followed; so does a folder that
cannot be removed, reported with what to do. Without this upgrade such a folder
would stay in the session's folder, and archive's final `rmdir` of that folder
would leave it behind.

Check is read-only: it reports each folder it would remove and how many. A
rerun finds nothing left to remove. Run it as the OS user that owns the session
state and checkouts, with Vibe64 and every session process stopped. Focused
evidence: `sessionTempFolderUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

A practice (learning) session's clone stops it, at check and apply alike: it
reads that session's metadata through a store admitted to no lesson, which
refuses it (`vibe64_learning_session_scope_mismatch`). Skipping practice
sessions would change this released upgrade, which is never changed, and no
later upgrade runs before it, so it stays as it is (the owner's data pass
question, 27 Dec 2026). It matters only to a workspace upgrading from before
20261124 that still holds practice sessions in `sessions/active`: finish them
on the release it runs before upgrading.

Its cost: for each session clone it reads the session's whole metadata, every
value file, to learn where the checkout is, and it does so at check and again at
apply. That is about 40 small files per session, so 1,000 sessions read about
40,000 files twice, and its bytes grow with values it never uses (40 sessions
holding twenty 8 KiB values each read about 6.6 MB more). The old folders it
removes are never read. It was published before the size rule and, like every
published script, is never changed, so it has no test at size.

## Appended chat transcripts (`20261124-chat-transcript-log`)

A chat's transcript was one record, `conversation-log/transcript.json`, which
every message replaced whole: 4 ms and 131 KB written at 50 turns, 49-85 ms
and the whole 11.8 MB file written again at 5,000 turns, and a crash during
that write was a crash during the chat's only copy. It is now
`conversation-log/transcript.jsonl`, which each saved change appends to as one
line, so a message writes the same 1.6 KB at 5,000 turns as at 50. Runtime's `sessionTranscriptLog.js` owns the format:

- The first line is the chat whole, a snapshot:
  `{"version":2,"metadata":{...},"rewound":[...],"turns":[[turnId,{messages,metadata}],...],"summary":{...}}`,
  the same fields the old record held.
- Each later line is one committed transaction's change and nothing else:
  `{"turns":[[turnId,{"keep":n,"messages":[...],"metadata":PATCH}]],"metadata":PATCH,"summary":{...}|null}`.
  A turn the chat lacks is added after the others; a turn it has keeps its
  first `keep` messages (all of them when `keep` is absent) and then gains
  `messages`, so a held message, an approval or an edited reply rewrites that
  turn's changed messages only. A PATCH is a list of edits to an object, each
  `[path, value]` (set) or `[path]` (remove), the empty path being the whole
  object, so a status change, a red interruption entry, a native receipt or
  the runtime's `seen` map costs its own bytes.
- A change no line can say (a turn removed or moved, rewind markers changed),
  and the change that would take the lines after the snapshot past 1/64 of
  it (64 KiB at least), saves the chat whole instead: one
  snapshot line, published in one atomic step. A load parses the record and at
  most that share more, and over many messages each one writes a bounded
  multiple of its own line, at 5,000 turns as at 50.

A crash can leave only the line being appended unfinished. Reading ignores the
bytes after the last newline, and a last line that is not JSON (blocks that
never reached the disk), and the next save cuts them off before it appends. A
line before the last that is not JSON, or a record that does not replay, is
damage: the chat is refused with `vibe64_invalid_conversation_storage` and
left as it is, never read without it. Each append is synced before the save
returns; a failed append is cut off again, so the file keeps whole records only.

This upgrade follows `20261124-session-temp-folders`. The owner is Runtime's
`chatTranscriptLogUpgrade.js`, supplied by the candidate CLI; the script refuses
to run without it. Through the stopped session store and Core's verified backup
publisher, it converts each main and temporary chat of every project's active
and closing sessions, archives and prepared renewal archives: the old record
becomes the new file's one snapshot line, unchanged. Before anything is staged
each conversion is read back through the new reader and compared with the old
record; an unreadable record or one with fields this upgrade does not know
stops it before anything changes. The new file is published first; only then
does the old one become a note, `{"version":2,"movedTo":"transcript.jsonl"}`,
which this release never reads. Both are kept under
`upgrades/backups/20261124-chat-transcript-log/` (`before/` holds the old
record, `after/` the new file and the note) until backup retention removes a
completed upgrade's backups, 14 days after it completed and after their newest
file changed. A chat still in the per-turn layout is
`20261002-session-conversations`'s, which runs first; once that upgrade is
recorded, such a chat is refused, by the check as by the apply.

Check is read-only and reports, per project, how many chats it would convert.
A standalone check converts and compares every chat, archived ones included,
but repacks no archive (`stage: false`, above); an apply's own check repacks
each archive that changes and keeps that preparation, which its apply
publishes while nothing in the projects' sessions folders has changed, so an
apply reads every chat once. A rerun after it finished changes nothing. Nothing reads or converts an old
record at run time: opening or writing an unconverted chat refuses with
`vibe64_conversation_upgrade_required`.

Putting the previous release back (a rollout's rollback, a live switch undone):

- After the upgrade is recorded, that release does not start: its start's
  check refuses the newer ledger, so it never reads a converted chat.
- After an apply that stopped part way (the start step's time limit, a
  power cut), nothing is recorded and that release starts. A converted chat's
  `transcript.json` is the note, whose version it refuses ("Conversation
  storage has an unsupported or damaged format"), so it never opens one as an
  empty chat or writes a second history beside it. The chats not converted yet
  are still its own: it reads and writes them, and starts new ones.
- A rerun of an apply the ledger records begun, which no earlier release
  starts after, resumes in the backup folder that apply marked with its begun
  time (`begun-at`, written before its first copy), keeping the copies it made.
  After a run with no such mark (one from before the ledger recorded begun
  entries), the next apply prepares again from what the chats hold, in a backup
  folder of its own (`retry-2/`, `retry-3/`, ... inside the upgrade's), rather
  than resuming the stopped run's prepared files, which those writes would make
  stale: it converts what the previous release wrote and the chats it started,
  and leaves converted chats alone. A chat whose new file was published just
  before the stop is converted again from its old file, the newer one: nothing
  appends to a new file before the upgrade is recorded.
- So an old record never replaces a newer appended file. Only this release
  appends, once the upgrade is recorded, and by then the previous release no
  longer starts. If an old record is put back by hand beside an appended file,
  this release reads the appended file and leaves the record where it is, and
  an apply that meets one refuses that chat and changes nothing, as it does a
  note whose new file is gone: an operator compares the record's turns with the
  appended file's (the backups hold both sides of the conversion) and keeps
  every message before the chat is opened again. Run it as the OS user that owns the
session state, with Vibe64 and every session process stopped. Converting a
5,040-turn (10 MB) chat took about 2 s to apply and under 1 s to check on a
busy test host. Focused evidence:
`chatTranscriptLog.unit.test.js` and `stateUpgrades.unit.test.js`.

The format this upgrade writes (version 2, the whole chat in one snapshot) is
the previous release's: `20261129-chat-history-segments` converts it next, and
this release refuses it until then.

Cost: per open, closing and archived session (each archive, a prepared renewal's
included, extracted to the temporary folder and repacked only when one of its
chats changes), each chat's log folder listed; a chat not yet converted has its
`transcript.json` read whole, parsed twice and converted, its new file read back
and compared; a converted chat has only the short note left in its old file
read. It names its inputs, the projects' sessions folders, so an apply publishes
what its check prepared when one `lstat` of each entry below them shows nothing
changed since. Its time therefore grows with the chats it converts and with the
archives' bytes, about what extracting every archive once takes, each tar run
bounded by its size (`archiveProgress.js`, above) rather than by the start
limit. It was published before the size rule and, like every published script,
is never changed, so it has no test at size. A new installation records it in
its baseline and a workspace recorded past it never runs it again; one that
still has it pending with GBs of archives shows its time with `--check` before
the start.

## Agent run history (`20261125-agent-run-history`)

A session keeps one agent run per engine transport,
`agent-runs/<transport>.json`, for its whole life, and each run kept every
event of every turn: Codex writes several a turn and one at each phase change,
so a long session's run reached megabytes. Each open or reload of the session
read, parsed and returned all of them, and each event rewrote them all. A run
now keeps the events of its last two turns, the working turn and the one just
ended (whose result-processed event a late result of that turn still finds).
A turn starts at an event in an active state after one in an ended state, as
`workingTurns.js` reads a working turn's start. When a new turn starts, the
session store appends the events of the turns before those two to the run's
history, `agent-runs/<transport>.history.jsonl`: one event per line, oldest
first, synced before the run is published. No session read opens it. The
run's `eventHistoryBytes` says how much of the history it wrote, so an append
whose run never reached the disk is cut off before the next one: each event is
in the run or its history, once. Runtime's `agentRunHistory.js` owns the format.
The pages' session (`publicSession`) and Claude's turn updates carry the runs'
fields without their events, which no page reads.

This upgrade follows `20261124-chat-transcript-log`. The owner is Runtime's
`agentRunHistoryUpgrade.js`, supplied by the candidate CLI; the script refuses
to run without it. Through the stopped session store and Core's verified backup
publisher, it splits each agent run of every project's active and closing
sessions that holds more than two turns, as its next new turn would: the run
keeps its last two turns, and the earlier ones' events go to its history, after
any the history already holds. A run that was working when the editor stopped
keeps its working turn whole and stays working; nothing but `events` and
`eventHistoryBytes` changes in any run. Archives and prepared renewal archives
are left unopened: an archive is read only by extracting it whole, and its runs
are never written again. A run that is not JSON stops the upgrade before
anything changes. The history is published before its run, so a stop between
the two leaves every event in the run. Both sides are kept under
`upgrades/backups/20261125-agent-run-history/` (`before/` holds the original run
and any earlier history, `after/` the new ones) until backup retention removes a
completed upgrade's backups.

It also ends a false answer: the working-turns reader (`workingTurns.js`,
which a tool outside the editor asks before restarting it) does not read a run
over 4 MiB and counts it as working, start unknown, so a session whose run had
grown that far always looked busy; split, the run is read and its ended turn
reads as ended.

Check is read-only and reports, per project, how many runs it would split and
how many events it would move. A run that holds two turns or fewer, as every
split run does, is left alone, so a rerun changes nothing. Nothing splits a run
at read time: a run the upgrade has not split is read whole until its next new
turn splits it.

Putting the previous release back (a rollout's rollback, a live switch undone):

- After the upgrade is recorded, that release does not start: its start's check
  refuses the newer ledger.
- After an apply that stopped part way, nothing is recorded and that release
  starts. A split run has the same shape with fewer events, which it reads and
  writes as any other (it keeps `eventHistoryBytes` and never moves events); a
  run whose history was published without it still holds every event. No event
  is lost either way: the ones a split run no longer holds are in its history.
- A rerun of an apply the ledger records begun resumes in the backup folder
  that apply marked with its begun time (`begun-at`), keeping its copies. After
  a run with no such mark, the next apply prepares again from what the runs
  hold, in a backup folder of its own (`retry-2/`, `retry-3/`, ... inside the
  upgrade's), rather than resuming the stopped run's prepared files, which
  those writes would make stale. A run whose history was published just before the stop is split again
  from the run, its history cut back to what the run records, so no event is
  written to the history twice.

Run it as the OS user that owns the session state, with Vibe64 and every
session process stopped; a run written while it prepares stops it before
anything changes ("Application state changed during preparation"). On a
4.1 MiB run (2,353 Codex turns, 23,530 events, pretty-printed as release 10
wrote it) and three smaller runs beside it, check took 178 ms and apply 431 ms
on a test host; the long run kept 20 events.

Cost: per open or closing session, one listing of its `agent-runs` folder and
one read of each run; per run it splits, one read of that run's history and
the new history and run written once. It decides from the run alone, so the
history of a run it leaves (one a write or an earlier apply already split,
which holds two turns beside all its earlier ones) is never opened, and no
archive is. Measured (`agentRunHistoryUpgrade.unit.test.js`): beside twelve
split runs with 1.5 GiB of histories and 4 GiB of archives, check and apply
read under 2 MiB more than on a small workspace (before this was fixed, a
retry read every split run's history in full: 3.2 GB there). A run is at most
the few MiB a long session's run reached, and the largest hosted workspace
has a few hundred open sessions, well inside the host's start limit.
Focused evidence: `agentRunHistory.unit.test.js`,
`agentRunHistoryUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

## Chat history segments (`20261129-chat-history-segments`)

A chat's `transcript.jsonl` held the whole chat in its snapshot line, so every
first read after another process wrote it (a restart, a helper's message, a
page after a receipt) read and parsed all of it: 22 MB at 12,000 turns, for a
turn count, a page of the newest turns, a receipt or a message alike. A chat now
keeps its newest turns, at most 64, in `transcript.jsonl` (version 3) and the
older ones in `conversation-log/history/` (Runtime's
`sessionTranscriptHistory.js` owns the format):

- `transcript.jsonl` is the current file, appended to as before. Its snapshot
  adds a fixed-size `history` header: `{"turns":n,"runs":[[first,count],...],
  "ids":n,"bits":n,"generation":n}`, the history's turn count, its turn ids as
  runs, how many message ids its shards hold, the shards' bits and the
  generation of its newest files. The write that would take it past 64 turns
  moves its oldest 48 to history, keeping at least 16.
- `segment-<position>-<generation>.json` holds 48 history turns in order,
  `{"version":3,"turns":[[turnId,turn],...]}`. Ordinary writes never change
  one; a change to an old turn saves its segment again under the next
  generation.
- `index-<generation>.json` is `{"version":3,"segments":[generation,...],
  "facts":"..."}`: each segment's generation, and one character per history
  turn (which roles its messages have, whether it is a completed envelope).
- `ids-<bits>-<shard>.jsonl` holds a `[messageId, turnId]` line for every
  message id in history, in 2^bits shards by the id's hash, doubling (rebuilt
  once) whenever they average more than 1,024 ids. Each hit is checked against
  its turn, so a duplicate or stale line never gives a wrong answer.

A change to history writes its new files first and publishes the current file
last, which is the commit; a stop before it leaves the chat as it was, and the
files no state names any more are removed at the next change to history. A
turn count, a page of the newest turns, a receipt, a status and a message read
the same bounded bytes at 500 turns as at 12,000 (about 90 KB:
`chatHistoryBounds.unit.test.js`). Reading every turn stays correct and reads
the whole chat (`readConversationLog`, and JSKIT's page by messages until it
chooses turns from `listTurnFacts`).

The upgrade follows `20261125-agent-run-history`. The owner is Runtime's
`chatTranscriptLogUpgrade.js` (`upgradeChatHistorySegments`), supplied by the
candidate CLI; the script refuses to run without it. Through the stopped session
store and Core's verified backup publisher, it converts each main and temporary
chat of every project's active and closing sessions, archives and prepared
renewal archives. Each chat's files are made from its record one at a time, and
each is read back as this release reads it and compared with the record before
it is staged (the turns, metadata, rewind markers and summary, the index's
facts, and every history message id in its shard and no other line); an
unreadable record stops it before anything changes. A chat of 64 turns or fewer
becomes a current file alone. History's files are published first and the
current file last, so a chat whose apply stopped between them is still the
whole record, which this release refuses with
`vibe64_conversation_upgrade_required` rather than reading it half converted.
The originals are kept under `upgrades/backups/20261129-chat-history-segments/`
until backup retention removes them.

Check is read-only and reports, per project, how many chats it would convert,
counting the chats the upgrades before it still have to convert in the same apply
(`transcript.json` that is not 20261124's note, or the per-turn layout), which an
apply refuses; once `20261124-chat-transcript-log` is recorded, the check refuses
them too. A
rerun after it finished changes nothing: a current file of version 3 is
converted already.

Putting the previous release back:

- After the upgrade is recorded, that release does not start (the ledger is
  newer).
- After an apply that stopped part way, it starts. A converted chat's
  `transcript.jsonl` is version 3, which it refuses ("Conversation storage has
  an unsupported or damaged format"), so it never opens a converted chat as a
  short one. A chat not converted yet is still its own whole record, which it
  reads and writes.
- A rerun of an apply the ledger records begun resumes in the backup folder
  that apply marked with its begun time (`begun-at`), keeping its copies. After
  a run with no such mark, the next apply prepares again from what the chats
  hold, in a backup folder of its own (`retry-2/`, ...). History files beside a
  whole record are what a
  stopped apply published before that chat's current file: each must be exactly
  what an earlier run published (its `after/` copy), and the conversion
  replaces them or removes the ones it no longer makes. Any other file there
  stops the upgrade before anything changes.

Run it as the OS user that owns the session state, with Vibe64 and every
session process stopped. On a 24.0 MB chat (12,437 turns, 41,664 messages) on a
test host, check took 0.8 s (1.1 s CPU, 274 MB peak resident memory against 112
MB before it started) and apply 2.0 s (2.6 s CPU, 311 MB peak); afterwards a
fresh process counted the chat's turns in 8 ms and wrote a message in 11 ms.
Focused evidence: `chatHistorySegmentsUpgrade.unit.test.js`,
`chatHistorySegments.unit.test.js`, `stateUpgradePlan.unit.test.js` and
`stateUpgrades.unit.test.js`.

The format this upgrade writes (version 3, with no revisions) is release 12's:
`20261130-chat-history-revisions` converts it next. The release after release 12
still reads it; see there.

Cost: as `20261124-chat-transcript-log`'s (above): every archive extracted, and
each chat's log folder listed; a chat not yet converted has its whole
`transcript.jsonl` read, parsed and split into its history, each new file
checked as it is made; a converted chat has its current file read, which then
holds only its current turns. It names its inputs, so an apply reuses its
check's preparation when nothing changed. Its time therefore grows with the
chats it converts and with the archives' bytes, about what extracting every
archive once takes, each tar run bounded by its size (`archiveProgress.js`,
above) rather than by the start limit. It was published before the size rule
and, like every published script, is never changed, so it has no test at size. A
new installation records it in its baseline and a workspace recorded past it
never runs it again; one that still has it pending with GBs of archives shows
its time with `--check` before the start.

## Chat history revisions (`20261130-chat-history-revisions`)

JSKIT's conversation storage gives a chat a revision: one more with each write
that changes a turn, stamped on what it changed (`transcriptRevision` on each
message, a turn's metadata and a dropped reply). An engine coming back to a chat
(an AI change, a temporary chat's engine, a delivery check after a lost answer)
needs only what changed after the revision it saw, which the changeover saves as
its `seenThrough`. Release 12's history (version 3) said nothing about its
turns' revisions, so finding the history turns changed after a revision meant
opening every segment: each send read the whole chat, more than once (71 MB in
1.1 s at 12,000 turns of a long-lived chat's size, about 22 MB of history; 229 KB
in 22 ms now). Version 4 keeps them:

- the current file's snapshot is version 4, and its `history` header adds
  `"revision":n`, the largest revision among its history's turns;
- `index-<generation>.json` is `{"version":4,"segments":[...],"revisions":[...],
  "facts":"..."}`, with each segment's largest revision beside its generation;
- segments and id shards are unchanged.

The chat's revision is the larger of the header's and its current turns'. A
history change saves its segment and the index with that segment's new revision,
so every write in one transaction takes the same next revision, and the changes
after a revision read the current file and only the segments whose revision is
above it. An engine's send, an AI change and a delivery check read the same
bounded bytes at 500 turns as at 12,000 (`chatChangeoverBounds.unit.test.js`).

The upgrade follows `20261129-chat-history-segments`. The owner is Runtime's
`chatTranscriptLogUpgrade.js` (`upgradeChatHistoryRevisions`), supplied by the
candidate CLI; the script refuses to run without it. Through the stopped session
store and Core's verified backup publisher, it converts each main and temporary
chat of every project's active and closing sessions, archives and prepared
renewal archives (`sessionHistoryRevisionsUpgrade.js`). For a chat with history
it reads the index and each segment once, checks each segment holds the turns
its header names, and writes a version 4 index under a generation none of the
chat's history files uses (one more than the largest it finds, a stopped write's
or a stopped apply's included); the current file then names that generation.
Each new file is read back as this release reads it and compared with what the
chat held (its record, the index's segments and facts, each segment's revision)
before it is staged; an unreadable chat or a missing or wrong segment stops it
before anything changes. The index is published before the current file, so a
chat whose apply stopped between them is still the version 3 chat it was, with
an index beside it that nothing names (the runtime removes it at the chat's next
history change); the next apply converts it under a newer generation. The
original current files are kept under
`upgrades/backups/20261130-chat-history-revisions/` until backup retention
removes them. A chat with 64 turns or fewer becomes a version 4 current file
alone.

Check is read-only and reports, per project, how many chats it would convert,
counting the chats the upgrades before it still have to convert in the same
apply, which an apply refuses; once `20261129-chat-history-segments` is
recorded, the check refuses them too. Before it counts a chat in a
`transcript.json` or a whole-chat `transcript.jsonl`, it converts it in memory
as `20261124-chat-transcript-log` and `20261129-chat-history-segments` will
(each file read back and compared, as their applies do) and then as this upgrade
will, staging nothing, so a chat this apply would refuse once they have run is
refused by the check, before anything changes, not by this apply after theirs.
That conversion holds one chat's files at a time. A chat still in per-turn
folders, which `20261002-session-conversations` converts through the session
store, is only counted. A rerun after it finished changes nothing:
a version 4 current file is
converted already.

This release reads both versions, so a workspace never depends on the order in
which its chats are converted, and a version 3 chat met later (one restored from
a backup, one an apply stopped before) is still read correctly. Every write saves
the current format: a version 3 chat's first write saves it as version 4 (a new
index with its segments' revisions, found by reading each segment once, or a
whole current file without history), and a read changes nothing. Until that
write, the changes after a revision in a version 3 chat read each of its
segments once per process, memoised per file identity, so its first send after
a restart costs what release 12's did, and every send after its first write is
bounded. Release 12 reads version 3 only: a chat this release has written is
refused there ("Conversation storage has an unsupported or damaged format"),
never misread.

Putting release 12 back:

- After the upgrade is recorded, it does not start (the ledger is newer).
- After an apply that stopped part way, it starts. A converted chat is version
  4, which it refuses; a chat not converted yet is version 3, which it reads and
  writes. A rerun of an apply the ledger records begun resumes in the backup
  folder that apply marked (`begun-at`); after a run with no such mark, the next
  apply converts what the chats hold then, in a backup folder of its own.

Run it as the OS user that owns the session state, with Vibe64 and every
session process stopped. On a 25.4 MB release 12 chat (12,437 turns, 41,664
messages, 258 segments) on a busy test host, check took 0.24 s (0.26 s CPU, 145
MB peak resident memory against 106 MB before it started) and apply 0.25 s (0.28
s CPU, 147 MB peak); afterwards a fresh process counted the chat's turns in 14 ms,
wrote a message in 15 ms and read the changes after the revision before it in
2 ms.
Focused evidence: `chatHistoryRevisionsUpgrade.unit.test.js`,
`chatHistorySegments.unit.test.js` (JSKIT's own storage and this one agree on
every transaction's revision and changes after a revision; version 3 and
version 4 chats read and write side by side), `chatChangeoverBounds.unit.test.js`,
`stateUpgradePlan.unit.test.js` and `stateUpgrades.unit.test.js`.

### What the release after this one removes

Reading version 3 is kept for one release, the one that ships this upgrade, at
the owner's request, so that every receiving workspace converts all its chats
while each reader accepts either version. The next release reads version 4 only.

Precondition, settled before that release ships: restoring a project from its
deletion bundle (`project-archives/<slug>/<bundle>/runtime-state.tgz`, and the
same bundle in a practice archive's
`training/practice-archives/<learnerKey>/<attemptId>/project/`) converts the
restored project's chats, as a step of the recovery procedure. No chat upgrade
converts inside a bundle, which its manifest's digests seal, so a bundle keeps
the chats of the release that made it: version 3, or an earlier layout for a
bundle made before `20261129-chat-history-segments` (`transcript.json`, or
version 2's whole-chat `transcript.jsonl`). The step runs on the restored,
stopped project, before anything opens it, and applies every chat upgrade it
needs in registry order, ending with this one, with their verification and
backups; the bundle itself stays as sealed. The ledger already records those
upgrades as applied, so the step is its own candidate command operation, scoped
to that project; that operation and a test that restores a version 3 bundle and
reads its chats afterwards exist before version 3 is dropped. Without them, a
project restored after that release has chats every read refuses
(`vibe64_conversation_upgrade_required`).

It removes, in Runtime:

- `sessionTranscriptLog.js`: `PREVIOUS_TRANSCRIPT_LOG_VERSION` from
  `READ_VERSIONS` (version 3 then refused like version 2), the
  `PREVIOUS_HISTORY_FIELDS` header shape in `validHistory`, and the
  `saved.version !== TRANSCRIPT_LOG_VERSION` condition in `writeTranscriptLog`
  that saves a version 3 file whole;
- `sessionTranscriptHistory.js`: `PREVIOUS_INDEX_VERSION` in `validIndex`, the
  version 3 branch of `savedRevisions` (each segment read for its revision) with
  its `previousRevisions` memo, and the `unrevised` condition in
  `writeConversationRecord` that converts a version 3 chat at its first write;
- the tests of that reading: the mixed-version test in
  `chatHistorySegments.unit.test.js` and the version 3 chat in
  `chatChangeoverBounds.unit.test.js`, which become a test that version 3 is
  refused with `vibe64_conversation_upgrade_required`.

It keeps `previousTranscriptLogContents`, `previousIndexContents` and
`conversationFiles(record, 3)`: `20261129-chat-history-segments` still publishes
version 3, which this upgrade converts. A version 3 chat restored after that
release (from a session backup) then needs this upgrade's conversion first,
as a project restored from its deletion bundle does (the precondition above).

Cost: as `20261129-chat-history-segments`'s (above): every archive extracted,
and each chat's current file read; a chat whose current file is version 4 is
left there, and one at version 3 has each history segment read once to find its
revisions, its new index and current file read back and compared. It names its
inputs, so an apply reuses its check's preparation when nothing changed. Its
time therefore grows with the converted chats' history and with the archives'
bytes, about what extracting every archive once takes, each tar run bounded by
its size (`archiveProgress.js`, above) rather than by the start limit. It was
published before the size rule and, like every published script, is never
changed, so it has no test at size. A new installation records it in its
baseline and a workspace recorded past it never runs it again; one that still
has it pending with GBs of archives shows its time with `--check` before the
start.

## Stores that may hold secrets, in the private state (`20261201-private-secret-stores`)

The stores that may hold secrets were below the state root, which every session,
agent and Preview reads and writes as the editor's own account. They move into
the editor's private state (`editor-private` below the state root), which every
one of them has hidden on a managed host. Each is a folder of its own there,
holding the paths it had below the state root (`privateStores.js` in Core owns
the list):

| Store | Below the state root | In the private state | How it moves |
|---|---|---|---|
| AI connections | `ai-connections/connections.json` (OpenCode's providers and their keys), `ai-connections/<engine>/<provider>/connection.json` (each Codex and Claude Code provider's key) | `ai-connections/` | gathered once, by rename |
| Development Env values | `projects/<key>/env/user-values.json` | `projects/` | gathered once, by rename |
| Colleague's transcripts | `colleague/<owner>/conversation.json`, `colleague/<learner>/learn/<thread>.json` | `colleague/` | gathered once, by rename |
| The upgrades' backups | `upgrades/backups/` | `upgrades/backups/` | one rename |
| Finished project archives | `project-archives/<slug>/<bundle>/` | `project-archives/<slug>/<bundle>/` | one rename each |

A store whose files sit beside what stays (the first three) is gathered once:
each file is renamed into a fixed-name folder in the private state
(`.<store>-gathering`, for example `.ai-connections-gathering`), which is then
renamed into place whole, so a store is there complete or not at all. What the
engines keep for their own use stays where they run, and so does what holds no
secret beside a store: a provider's engine home (Codex's `home/.codex/config.toml`
holds the key as the engine reads it) and sign-in status,
`ai-connections/routing.json` and each engine's helper model file, Colleague's
scope folders (`colleague/<owner>/colleague_<scope>/`,
`colleague/<learner>/learn/<thread>/`) and engine histories. A project archive
still being built stays where it is built (below); only finished bundles move.
Practice archives stay in `training/practice-archives/`, outside the private
state; a practice project's Env values are not kept in its archive. Their
teacher conversations move later, by `20261203-archived-learn-transcripts`.

Nothing is read, hashed or copied, and no old copy is kept: the runner records
this upgrade as begun before its first change, so no earlier release starts on
the state from then on. Before any rename, every path that moves is checked by
`lstat`: a link, a special file (a FIFO included), a plain file with a second
name (a session holding that name would reach the file once private) or a path
on another filesystem than `editor-private`, or on another mount of its
filesystem (a bind mount, which `st_dev` does not tell apart and `rename` cannot
cross either; `/proc/self/mountinfo` names each), is refused, naming each, and
nothing moves. A link where a folder would be is left where it is, named, never
followed. Each moved folder gets mode `0700` and each moved file `0600`; one
another account owns (a hand restore as root) keeps its owner and mode and is
named. Nothing is reported but paths and counts, never a value. Nothing is
changed in place, so no backup is needed. The check reports how many of each
store would move; the apply reuses the check's plan while nothing it read has
changed since (each folder it read and file it moves, by device, inode and
change time, and the backups' folder still missing where the check found none,
since an upgrade before this one in the same apply writes its backups there),
and plans again otherwise.

Cost: one `lstat` and at most one `rename` per entry that moves (the backups'
folder and each finished bundle count once, whatever they hold, though the check
walks a moving folder to refuse a link or a second name inside it), and one
small JSON read per finished bundle's lifecycle journal. It reads no file's
contents but those journals and release 20's record (below). On a workspace of
3,354 files and 2.6 GiB (`privateStoresBounds.unit.test.js`), the whole apply
read 99 KB and took 0.66 s; the largest workspace's estimate is well under a
second against the five-minute start limit.

Release 20 copied the stores instead (its `20261201`, which this one replaces
under the same id). On state its copy was stopped in (no record that it reached
every store, and the ledger without this upgrade, so release 19 kept using the
old place), the move first deletes what that copy left in the private state:
only what has the shape the copy writes there (each store's paths, and the
atomic writer's temporary files), and refuses anything else, naming each path
loudly in the start's output. Then it marks the move begun
(`editor-private/converted-stores.json` becomes `{ "version": 2, "moving": true }`),
so an apply stopped after that knows the private state holds moved stores, not
copies. On state its copy finished (a record naming every store, or the ledger
recording this upgrade), nothing moves here, and the next upgrade deletes the old
copies.

The editor's start applies this upgrade to a local installation whose ledger
records every upgrade before it and not it (or records it begun), as the
command's apply does, with the same begun and completed ledger entries
(`convertFormerStoresAtStart`), so its keys, Env values and transcripts are
there from its first start; state with an earlier upgrade pending is left to the
command, which applies them in order. Once the ledger records it, nothing in the
old place is taken in again: a session can write there, and a file it planted is
never read. State taken in from elsewhere (a restore of a backup, a moved state
root, a dev machine's state) brings its own ledger, and the receiver's apply
runs what that ledger lacks, this upgrade included.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `privateSecretStores.unit.test.js` (renames keeping
each inode, the refusals, an apply stopped after each step finished by the next
with each store whole or absent and release 19 refusing the begun ledger,
release 20's partial copy deleted by shape), `privateStoresBounds.unit.test.js`
(two sizes), `stateUpgradeFence.unit.test.js`, `stateUpgrades.unit.test.js`,
`codexProviderConnections.unit.test.js`, `vibe64Colleague.unit.test.js` and
`projectArchive.unit.test.js`.

### Project archives in the private state

A catalogue project's bundle is built where it always was, below the state
root's `project-archives/`, where the commands that write and list its archives
run (each in a unit that has the private state hidden). The project's own
private state (its Env values), which no such command can read, is copied by
the editor before the project's state is archived into the bundle's private
part, which waits in the private state's building area:
`project-archives-building/<slug>/<bundle>.private-state/<key>/`. Once the
project's state is removed, the bundle is finished by three renames, never a
copy: what was built joins the building area
(`project-archives-building/<slug>/<bundle>`), its private part goes inside it
as `private-state/`, and the finished bundle joins the kept ones in
`project-archives/<slug>/<bundle>`, which holds finished bundles alone. A replay
finds the bundle in one place and finishes the renames left; a bundle already in
the place a rename would take is refused
(`vibe64_project_archive_private_conflict`), naming it, never merged or
replaced. A kept bundle is checked in the editor's process alone (each
artifact's size and digest against its manifest). vibe64-project's
`privateArchiveBundles.js` owns this.

## Old copies of the stores that may hold secrets removed (`20261202-former-secret-stores-removed`)

Release 20's `20261201-private-secret-stores` copied each file of the stores
that may hold secrets into the editor's private state, recorded each copied file
in `editor-private/converted-stores.json`, and left the old copies below the
state root. On state its copy finished, this upgrade deletes each old copy that
record names, unread, with no digest: a file the person changed or a session
planted at that path since was never read by release 20 or after, and goes with
it. It removes the folders a store held
alone that this empties (a project's `env/`, `upgrades/backups/` and `upgrades/`
itself, a finished archive's folders below `project-archives/`), never an
engine's home, a Colleague scope folder or `project-archives/` itself. A file
below the state root the record does not name (one planted after the copy)
stays where it is, unread.

Release 20's archiver also kept finished bundles' private parts and moved
finished bundles entry by entry into `editor-private/project-archives/`, which
this release keeps for finished bundles alone. This upgrade gathers once, by
rename, what it left there: a bundle's private part kept while the bundle is
built goes to the building area
(`project-archives-building/<slug>/<bundle>.private-state`), and a bundle moved
part way (its lifecycle journal still where it was built) is assembled in the
building area from both halves and renamed into place whole. Its check refuses,
naming each path, what would stop one of those renames: an entry in both
halves, a link, a second name, an entry on another filesystem than
`editor-private` or another mount of it, or a bundle's place in the building
area already taken. The
next apply finishes one stopped part way, gathering each bundle from where it
stopped, its built half's folder gone or not. This release's archiver finishes
bundles in the building area too; one its editor left there part way (run
before this upgrade applied) is gathered the same way, its private part, still
waiting beside it, going inside it first, as the archiver's own finishing does,
so no bundle takes its place without it. One that holds a private part already,
with another beside it, is refused.

Then it deletes the record, or this release's mark of its move. On state this
release's move reached, there is no old copy, and only the mark goes. Nothing is
changed in place and every file it deletes is an old copy, so it keeps no
backup; a retry deletes what is left.

Cost: one `lstat` and one `unlink` per file the record names, and one small JSON
read (the record); it reads no old copy. On a workspace of 3,354 recorded files
and 2.6 GiB (`privateStoresBounds.unit.test.js`), it read 0.86 MB (the record)
and took 0.9 s.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `privateSecretStores.unit.test.js`,
`privateStoresBounds.unit.test.js` and `stateUpgrades.unit.test.js`.

Putting the release before back after this upgrade: it does not start (the
ledger is newer, or records this upgrade begun). Putting back a release before
`20261201` is not supported once either has begun.

## Archived Learn transcripts in the private state (`20261203-archived-learn-transcripts`)

Until this release, Training's learning space archived a lesson attempt's
teacher conversation in its practice archive bundle below the state root,
`training/practice-archives/<learnerKey>/<attemptId>/conversation.json`, where
every session, agent and Preview reads as the editor's own account. It now
keeps it at the same path in the editor's private state,
`editor-private/training/practice-archives/<learnerKey>/<attemptId>/conversation.json`;
the bundle's `attempt.json` and `project/` stay below the state root, and
deleting an archive removes both parts. This upgrade moves each conversation an
earlier release left in a bundle there, by rename, never by copy
(`moveArchivedLearnTranscripts`, `privateStores.js`).

Every path is checked by `lstat` before anything moves: a link, a special file,
a plain file with a second name, one on another filesystem than the editor's
private state or on another mount of its filesystem (a bind mount, which a
rename cannot cross either), or one whose place there is already taken refuses the move,
naming each, and nothing moves. A link where a learner's or an attempt's folder
should be is left where it is, never followed, and named. Each moved file gets
mode `0600` in a `0700` folder. Nothing is read or changed in place, so it keeps
no backup; the runner records it as begun before the first rename, so no earlier
release starts on the state, and a retry moves what is left. State without
practice archives has nothing to move and nothing is made.

Cost: one `lstat` per learner folder, attempt folder and conversation, and one
`rename` per conversation; it reads none. On a workspace of 500 archived
attempts beside 2.1 GiB of their projects and 3,000 files it leaves alone
(`privateStoresBounds.unit.test.js`), the whole apply from this upgrade on read
91 KB and took 0.54 s, about 1 ms per conversation; the largest workspace's estimate, a few thousand archived
attempts, is a few seconds against the five-minute start limit.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `archivedLearnTranscriptsUpgrade.unit.test.js`,
`privateStoresBounds.unit.test.js`, `vibe64TrainingLearningSpace.unit.test.js`
and `stateUpgrades.unit.test.js`.

## Sessions' given values (`20261203-session-secret-values`)

Release 22's secret questions kept each value a person gave a session in
`secrets`, a folder of the session's temporary folder. On a managed host every
session runs as the workspace's daemon, so every other session's commands,
Previews and agents could read it whatever its mode. This release keeps a
session's values in its own folder of the sessions' secrets folder,
`v64-session-secrets/<the session's temporary folder's name>`, beside the
sessions' temporary folders (Runtime's `sessionSecretsPath`), where the units
of sessions started by the same person read them and no other person's
sessions do (the session view, Execution's `sessionView.js`), and a managed
service's none (Execution's `sessionSecrets.js`).
This upgrade follows `20261203-archived-learn-transcripts` and moves each
session's folder of values there. The owner is Runtime's
`sessionSecretsUpgrade.js`, supplied by the candidate CLI; the script refuses to
run without it.

It visits every project's sessions in `sessions/active`, whatever their status,
and for each managed session checkout recorded in `source_path` looks at
`secrets` in its temporary folder (`sessionTempPath`, from the upgrade's own
`TMPDIR`, which must be the editor's: a managed host's upgrade runner sets it to
the workspace's temporary folder). A real folder of this account's that nobody
else enters, as release 22 made it, is renamed whole into place, on the same
filesystem, and kept exactly `0700`; the sessions' secrets folder is made `0700`
first where it is missing. Nothing is copied or read, so nothing is backed up.
Anything else named `secrets` there (a link, a file, another account's folder or
one others may enter) is not what Vibe64 made and stays, unread and never
followed, with a warning. A session whose values are in both places, a sessions'
secrets folder that is a link, another account's or one others may enter, or
the two places on different filesystems stop the check and the apply, naming
the paths, before anything moves; a rerun finds each moved session done.

The session's AI was told the old path when the value was given; afterwards
`vibe64-helper secret list` names the new one, and the old path holds nothing.

Cost: each session's `source_kind` recorded in `sessions/active`; for each
session clone, its metadata (every metadata file and trusted record, as the
session temporary folders' upgrade reads it) and one `lstat`; and one `rename`
per session with values; it reads no value and nothing in a temporary folder. With
40 sessions holding values, adding 5.6 GiB of sparse files and 5,000 files
beside them and in their values changed the bytes read by under 2 KB (14.5 KB in
all) and the apply took 63 ms (`sessionSecretsUpgrade.unit.test.js`), far
inside a managed host's five-minute start limit.

Run it as the OS user that owns the session state and temporary folders, with
Vibe64 and every session process stopped. Focused evidence:
`sessionSecretsUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

Putting the release before back after this upgrade: it does not start (the
ledger is newer, or records this upgrade begun).

## The publishing store in the private state (`20261203-publishing-private-store`)

Until this release, Publishing kept the person's publishing store below the
state root, in `publishing/`: `keys/keys.age` (their npm, PyPI and GitHub tokens
and Android install keys, sealed with their passphrase), its
`keys/keys-index.json` and `licences.json` (their Android SDK licence
acceptance). Every session, agent and Preview reads the state root as the
editor's own account, so any of them could copy the keys file and guess the
passphrase offline. This release keeps the store in the editor's private state,
`editor-private/publishing/` (`publishingRoots` in Publishing's `service.js`;
`VIBE64_PUBLISHING_HOME` still names another folder), and this upgrade, after
`20261203-session-secret-values`, moves an earlier release's store there whole,
by one rename on the same filesystem, never by copy (`movePublishingStore`,
`privateStores.js`).

Every path in the store is checked by `lstat` first: a link, a special file, a
plain file with a second name, an entry on another filesystem than the editor's
private state or on another mount of its filesystem (a mount point, which a
rename would carry along unmoved, or the store itself on a bind mount, which a
rename cannot cross), or
`editor-private/publishing` already there refuses the move, in the check and the
apply alike, naming each, and nothing changes. A link where `publishing` itself
or `editor-private` should be is refused, never followed. The apply then gives
each folder mode `0700` and each file `0600`, and renames the folder. An apply
stopped at any point leaves the store whole in one place: before the rename the
next apply gives the modes again and renames it; after it, the next finds
nothing left to move. Nothing is read, so it keeps no backup. State without a
publishing store has nothing to move, and nothing is made.

Cost: one `lstat` and one `chmod` per entry in the store (two folders and three
files as Publishing writes it) and one `rename`; it reads no file.
Measured (`privateStoresBounds.unit.test.js`): with a sparse 1 GiB keys file
beside 5,000 session files and GBs of archives that never move (2.9 GiB in
all), the check read 5,842 bytes and the apply 18,267, against 5,841 and 18,266
on a small workspace, writing nothing to disk, in 1 ms and 5 ms.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `publishingPrivateStoreUpgrade.unit.test.js`,
`privateStoresBounds.unit.test.js` and `stateUpgrades.unit.test.js`.

Putting the release before back after this upgrade: it does not start (the
ledger is newer, or records this upgrade begun).

The same release keeps the publishing toolchains (Java, the Android SDK and the
Python upload tools, which the editor runs itself with a token or an install key
at hand) in `editor-private/publishing-toolchains/`, and the throwaway homes
those tools get in `editor-private/publishing-tmp/`, rather than in
`~/.cache/vibe64/publishing/toolchains` and the process's `TMPDIR`, which every
session writes. Nothing moves them: the old
`~/.cache/vibe64/publishing/toolchains` folder is left where it is, nothing reads
it any more, and it can be deleted. The Packages page shows the Android build
tools and the Python tools as not set up until the person sets them up again,
which downloads them into the new place. `VIBE64_PUBLISHING_TOOLCHAINS` still
names another folder, and the build cache stays in
`~/.cache/vibe64/publishing/build-cache`.

## Trusted records in the private state (`20261203-trusted-records`)

Until this release, the editor kept below the state root records it trusts to
pick a person, a credential or a permission. Every session's AI, its commands
and its Preview run as the editor's own account and write there, so an AI could
name another person of the workspace as the session's GitHub actor and push with
their sign-in, make a routed request, a goal, an AI task or a page refresh act
as someone else, point a publishing target's registry at its own server and have
the person's token sent there, or change which model the team's setup takes.
This release keeps them in the editor's private state, which every unit has
hidden (Core's `trustedSessionRecords.js`):

- in `editor-private/projects/<key>/sessions/<id>/`, one file each, the session
  metadata values `session_git_command_actor_*`, `session_git_identities` (the
  people the session's commits may name, which its push check lets publish),
  `assistant_routing_request`,
  `assistant_routing_goal`, `assistant_goal_intent`, `assistant_selection`,
  `codex_routing_home_provider`, `created_by`, `main_chat_approvals` and
  `problem_consents`, and each temporary chat's and AI task's record (its
  `conversation.json`) as `conversations/<conversation id>.json`;
- in `editor-private/projects/<key>/`, the project's publishing records
  (`publishing/`: targets with their accounts and registries, confirmations,
  release history, checks and built artifacts) and each page's refresh
  (`pages/<page id>/refresh.json` and its `refresh/` script);
- `editor-private/ai-connections/routing.json`;
- `editor-private/auth/codex/sign-in.json`, the kind of the workspace's Codex
  sign-in (the owner's personal subscription, or an API key the team may use),
  which the editor records when the person signs in, from the way they signed
  in, and forgets when they sign out. Who the sign-in is open to was read from
  Codex's own `auth.json`, which Codex writes where a session's AI runs; nothing
  there can be trusted, so the upgrade derives nothing from it: a sign-in from
  before this release counts as the owner's alone until the owner signs in
  again, with an API key if the team should use it. The team may use the
  sign-in only when this record and `auth.json` both say it is an API key;
- the session record `opencode_turn_people`, the person behind each recent
  OpenCode turn, written when the editor sends the turn's message, which a turn
  restored after a restart acts as (never the person JSKIT's run record names).
  It is new, so nothing moves.

The editor reads and writes them there alone, and never reads one a session
leaves in the old place. The same release refuses a routing helper's cleanup
whose saved id is not a routing helper's own (`router_<uuid>`), which once named
a folder outside `assistant-helpers`.

This upgrade, after `20261203-publishing-private-store`, moves every one of
them an earlier release left below the state root into the private state as it
is, by rename, never by copy (`moveTrustedRecords`, `privateStores.js`): each
open or closing session's values above (and `git_identity`, the Git name and
email its Save commits as, where a session has one), each temporary chat's and
AI task's record, each project's `publishing/` folder whole, each page's
`refresh.json` and `refresh/` script, and `ai-connections/routing.json`. It
takes them as they are, the owner's choice of 3 December 2026: with no users
yet, none can have been forged. A page refresh keeps running as it was set, as
the person who set it.

Each file moves by one rename, each folder whole by one rename. An item that is
a link, a special file or a plain file with a second name, or a folder holding
one anywhere inside, is not moved or followed: it stays, unread, with a warning,
and the rest moves. Anything on another filesystem or another mount than the
editor's private state (a bind mount included), or a place there already taken,
refuses the move, in the check and the apply alike, naming each, before anything
moves. Right before each rename the item is checked again (the same file, still
of one name, or a folder that holds exactly what the check found), and a file's
link count once more after it; an item that changed is reported as an error and
left (or put back) where it was, unread, and the rest moves. Moved files are
`0600`, in folders `0700`. An apply stopped part way leaves each item in one
place or the other, and the next apply moves the rest. Nothing is read or
changed in place, so it keeps no backup. Upgrades ordered before this one run,
in the upgrade command, with these records where their time kept them
(`inTrustedRecordsFormerPlace`).

A session archived before this release keeps its old copy inside its archive,
which nothing reads: its GitHub actor shows as not selected, and its next
speaker records it again if it is renewed.

Cost: per open or closing session, one listing of its `metadata` and
`conversations` folders, and one `lstat` and one `rename` per record it holds;
per project, an `lstat` and a `chmod` of each entry of its `publishing/` folder
and one `rename`, and per page one or two `lstat`s; it reads no file.
Measured (`trustedSessionRecords.unit.test.js`): 200 sessions with GBs of
sparse session files and 5,000 values that stay move their 200 records reading
under 2 MiB more than a small workspace, in about a second. The largest hosted
workspace has a few hundred open sessions, well inside the host's start limit.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `trustedSessionRecords.unit.test.js`,
`trustedProjectRecords.unit.test.js`, `publishingProjectRecords.unit.test.js`,
`routingHelperCleanup.unit.test.js`, `stateUpgrades.unit.test.js`, and on a
managed host `sessionEscapesHost.unit.test.js`
(`tooling/proof/session-escapes/run.sh`).

Putting the release before back after this upgrade: it does not start (the
ledger is newer, or records this upgrade begun).

## A plan's one automatic step (`20261205-plan-review-only`)

Nothing runs by itself at the end of a turn now, and no pass ever does. A
plan's steps are Implementation, Review and Deslop, and Completed: once the
implementing turn reports every item built, Vibe64 starts the plan's Review and
Deslop, one Senior turn, and that is the only step it starts by itself. Chats
have no After a plan passes, plans have no `## Passes` section, and the plan
check and the `pass` stage are gone. The owner is Terminals'
`planReviewOnlyUpgrade.js`, supplied by the candidate CLI; the script refuses
to run without it.

Through the stopped session store and the same verified backup publisher as
`20261123-passes-in-plans`, it converts main chat's and each temporary chat's
saved preferences and routing request, and a pending renewal's successor. A
temporary chat's record is read where the store keeps it: with the session's
trusted records in the editor's private state once `20261203-trusted-records`
moved them, in the chat's own folder before (an archive from an earlier
release); its plan folder stays in the chat's own folder.

A session archived after that move keeps its trusted records (Main chat's
routing request and goal, each temporary chat's record) in the private state,
outside its archive. The session store stages only what lies inside an
archive's extracted copy there; a change to one of those records is returned
like an open session's, and the publisher backs it up and publishes it. Until
23 Dec 2026 the store wrote it in place while preparing, in the check as in
the apply, with no backup, and repacked the archive for it: the published
result was the same, but its earlier bytes were kept nowhere, and a check that
no apply followed had already converted it
(`archivedSessionRecordsUpgrade.unit.test.js`). The archive is now repacked
only when something inside it changes.

- Saved chat preferences (`assistant_routing`) lose `afterPlan` and
  `afterPlanDeep`; the mode, `autoSave` and a Custom model stay.
- Every saved routing request (`assistant_routing_request`) moves from schema
  version 7 to 8: `pass`, `reviewPass`, `passReply`, `planPassNote` and
  `planCheck` are dropped, and `afterPlan` becomes `reviewsPlan` (whether the
  request's turn may report its plan finished). Senior's review of a plan
  becomes the plan's Review and Deslop (`planReview: true`). A request at a
  plan's pass (`stage: "pass"`) is marked complete and stopped, its follow-up
  removed; any other unsent step that no longer exists (the plan check, a
  review prepared with its Review pass) is removed and the request waits for
  the person's Continue, which prepares the step anew. Outside a plan's pass,
  an uncertain or sending delivery keeps its follow-up for its receipt check. Nothing is replayed.
- The current plan, when active, loses its `## Passes` section (fenced code
  aside): the new plan document is written beside the old one and
  `current.json` points at it, Progress unchanged. Completed and archived plans
  stay exactly as they are. The new document has a new revision (its SHA-256),
  so the same chat's saved routing request follows it: every value in that
  request naming the old revision (`input.planRevision`, `workPlan.revision`,
  `followup.planRevision`, `outcome.planRevision`,
  `planAwaitsApproval.revision`) names the new one, written in the same
  backed-up change as the plan. Otherwise Continue on a waiting step would find
  the plan changed and refuse with "The retained plan changed". The session
  store runs the plan-folder transform before the routing transform and hands
  it each changed folder's changes (`planProgress`), from which the upgrade
  reads the old and new `current.json`. A revision of any other plan is left
  as saved. The request's `workPlan.text` is left as saved too, the plan as
  its turn found it with its `## Passes` section: a plan's Review and Deslop
  under way at the upgrade that then reports complete is refused once with
  `vibe64_assistant_workflow_plan_changed_in_review` (the plan's scope keeps
  every line that is not an item, so the removed section reads as a change),
  and its next report, continue, reviews the plan as it now stands. The
  upgrade is published, so this stays: no later upgrade rewrites that text.

A chat mode without the two fields, a request already at version 8 and a plan
without the section are current and left alone, so a retry changes nothing. An
unreadable or unknown chat mode, a request at any other version, or a current
plan whose document is missing, changed or over 256 KiB stops the upgrade
before anything is written. Without the upgrade, a saved chat mode still
holding `afterPlan` or `afterPlanDeep` refuses with
`vibe64_assistant_routing_upgrade_required` (a chat mode sent with them, with
`vibe64_assistant_after_plan_retired`), and a request at another version with
`vibe64_assistant_workflow_upgrade_required`; there is no lazy backfill. The session metadata `plan_review_coverage` (the
commit the plan's Review and Deslop started from, the clean commit it left or,
left unsaved, the tree of the files it left, and
which of Review and Deslop were already recorded from it, from which Vibe64
proves it may record Review and Deslop in Genesis; cleared once both are) is
new and optional: without it nothing is recorded, so no upgrade writes one.
Since 13 Dec 2026 Vibe64 neither writes nor reads it (a plan's Review and
Deslop never count as a pass); a value an earlier release left in a session's
metadata is ignored, and no upgrade removes it. Focused
evidence: `planReviewOnlyUpgrade.unit.test.js` and `stateUpgrades.unit.test.js`.

Cost: per open or closing session, its manifest, metadata and each chat's saved
preferences and routing request and, when active, its current plan document,
read once; per pending renewal, its record; and every archived session's archive
(`sessions/archived/`, an archive from an earlier release included) is
validated, extracted to the temporary folder and its records read, then repacked
only when one of them changes. It names no inputs, so an apply prepares twice:
its check reads all of this, and its apply reads it again. Its time therefore
grows with the archives' bytes, about twice what extracting every archive once
takes, each tar run bounded by its size (`archiveProgress.js`, above) rather
than by the start limit. It reads every archive because stored data is converted
on every receiver, archives included. Measured at size, with its real owner and the next routing upgrade, by
`privateStoresBounds.unit.test.js` ("the routing upgrades of 5 and 11 Dec"): beside two sessions
that change, GBs of other archives and backups, thousands of private records and 30 open
sessions that need no change add about 30 KB to the check's reads and 60 KB to the apply's
(about 0.7 and 1.3 MB in all, 90 and 250 ms on a test machine), and the test fails past 2 MB
more read, 96 MB more memory or 5 s. It does not bound what this section says grows: the
bytes of each archived session's own archive, opened by design. A workspace recorded past it
never runs it again, and one that still has it pending with GBs of archives shows its time
with `--check` before the start.

## A request never waits (`20261211-requests-never-wait`)

A chat has one status: its request runs or it ended, and only a plan waits,
in its own record (`plans/state.json`: building, checking or stopped, with
Retry and Fix it above the message box). A request no longer waits for the
person's Continue: a non-plan request that stops (the AI's wait or question,
an interruption, a turn ended without reporting, the person's Stop) ends with
its reason in its error, and the person's next message goes on; a plan's
request ends with the plan stopped. The owner is Terminals'
`requestsNeverWaitUpgrade.js`, supplied by the candidate CLI; the script
refuses to run without it.

Through the stopped session store and the same verified backup publisher as
`20261205-plan-review-only`, every saved routing request
(`assistant_routing_request`, main chat's and each temporary chat's) still at
`status: "waiting"` becomes `status: "complete"`, everything else kept: its
error says why it stopped, a question it asked stays `awaitingAnswer` (the
"Needs you" card), and an uncertain delivery keeps its follow-up for Check
delivery. Nothing is sent or replayed. A working or complete request is left
byte for byte, so a retry changes nothing; a request at another schema
version, or unreadable, stops the upgrade before anything is written. Without
the upgrade, a waiting request refuses at runtime with
`vibe64_assistant_workflow_invalid`; there is no lazy backfill. Earlier
upgrades that wrote `waiting` (`20261010-assistant-workflow`,
`20261114-after-plan-passes`, `20261205-plan-review-only`) stay as published;
this one ends what they left. Its check, while `20261205-plan-review-only`
is still to run in the same apply, leaves a version 7 request to that
upgrade, whose own check reads it, and the apply finds it at version 8; until
23 Dec 2026 that check refused any open session's version 7 request, so state
with both upgrades pending could not be applied. Focused evidence:
`requestsNeverWaitUpgrade.unit.test.js`, `archivedSessionRecordsUpgrade.unit.test.js`
(both upgrades run in order by the runner on an open and an archived session)
and `stateUpgrades.unit.test.js`.

Cost: per open or closing session, its manifest, metadata and each chat's saved
routing request, read once; per pending renewal, its record; and every archived
session's archive (`sessions/archived/`, an archive from an earlier release
included) is validated, extracted to the temporary folder and its records read,
then repacked only when one of them changes. It names no inputs, so an apply
prepares twice: its check reads all of this, and its apply reads it again. Its
time therefore grows with the archives' bytes, about twice what extracting every
archive once takes, each tar run bounded by its size (`archiveProgress.js`,
above) rather than by the start limit. It reads every archive because stored
data is converted on every receiver, archives included. Measured at size, with its real owner and the next routing upgrade, by
`privateStoresBounds.unit.test.js` ("the routing upgrades of 5 and 11 Dec"): beside two sessions
that change, GBs of other archives and backups, thousands of private records and 30 open
sessions that need no change add about 30 KB to the check's reads and 60 KB to the apply's
(about 0.7 and 1.3 MB in all, 90 and 250 ms on a test machine), and the test fails past 2 MB
more read, 96 MB more memory or 5 s. It does not bound what this section says grows: the
bytes of each archived session's own archive, opened by design. A workspace recorded past it
never runs it again, and one that still has it pending with GBs of archives shows its time
with `--check` before the start.

## A plan is on until paused (`20261215-plan-on-flag`)

A plan stays on until the person pauses it, and it has no Stopped state. Its
record (`plans/state.json`, Terminals' `assistantWorkPlan.js`) moves from
schema version 1 (`state`: building, checking or stopped, with a `stopped`
record) to 2: `{ on, phase, at, part?, waiting?, automaticFix? }`, the
person's on/off flag, Building or Checking, and, when the plan can't go on by
itself, why it waits for the person (`shared/planState.js`). This release
reads only version 2, and no longer reads an earlier editor's
`plans/verification.json`. The owner is Terminals' `planOnFlagUpgrade.js`,
supplied by the candidate CLI; the script refuses to run without it.

It visits every project's open and closing sessions, Main chat's `plans/` and
each temporary chat's (`conversations/<id>/plans/`), and publishes through the
same verified backup publisher as `20261211-requests-never-wait`. Each plan
keeps where it was:

- Building or Checking: `{ on: true, phase }`, with the check's part.
- Stopped by the person's Stop, or by their message (`reason` `stop` or
  `message`): Paused, `{ on: false, phase: stoppedIn }`. Stopped in its final
  check, it also gets `waiting: { kind: "check-stopped" }`, as Stop leaves a
  running check now: no check runs, and Paused Checking without `waiting` is a
  check still running (`planChecking`), which would read Checking for good.
- Stopped by the AI's wait for something outside the chat (`wait`): on, waiting
  for it in the AI's words, `waiting: { kind: "outside", why: summary, message }`.
- Any other stop (`question`, `ended`, `stalled`, `interrupted`,
  `check-failed`, `check-not-run`, `check-stopped`): on, waiting for the person,
  `waiting: { kind: reason, why }` with the reason's new words and the stop's
  facts (its message, a final check's part, first 20 error lines, check id and
  log, and what it still owes). A stop whose summary was the one after the
  automatic fix ("tests still failing after one fix") waits with "the final
  check still fails after one fix" and records `automaticFix: "used"`.
- An earlier editor's `verification.json` is removed. A failed one, in a folder
  with no `state.json` (the previous release read `state.json` first), becomes
  `{ on: true, phase: "checking", waiting: { kind: "check-failed", why } }`
  with the message, command, exit and check id the previous release showed.

A stop's message keeps its words, except how to go on: the previous release's
Retry wording ("Choose Retry to try again.", ": Retry runs it again.", "then
choose Retry.", its question and Review and Deslop messages) becomes this
release's ("Send a message to go on.", ": your next message runs it again."),
since the person reads it under the plan's line and the AI in its turn.
The texts are frozen in the owner as this release's `shared/planState.js`
gives them. A version 2 record is left byte for byte, so a retry changes
nothing. A record it can't read (not a regular file, not JSON, not an object,
over 1 MiB, an unknown schema version, state or stop reason, a version 2 record
without its flag or phase, a stop without its phase, a wait without what it
waits for), a `verification.json` that isn't version 1, and a symbolic link
among a project's sessions or a session's chats, or a `plans` that isn't a
folder, stop the upgrade before anything is written, naming the path. Without the
upgrade, this release reads a version 1 record as no running plan; there is no
lazy backfill. An archived session is left as it is: its plan never runs
again, and nothing reads its record.

Cost: per open or closing session, one listing of its `conversations` folder
and an `lstat` of each chat's `plans` folder and its two records; it reads
only `state.json` and `verification.json`, never a plan, its Progress or an
archive, and writes one file per record it changes. Measured
(`planStateV2Upgrade.unit.test.js`): 300 sessions with 4.8 GiB of sparse plans
and a 4 GiB archive read under 1 MiB more than a small workspace, the whole
test in about half a second. The largest hosted workspace has a few hundred
open sessions, well inside the host's start limit.

Run it as the OS user that owns the session state, with Vibe64 and every
session process stopped. Focused evidence: `planStateV2Upgrade.unit.test.js`
and `stateUpgrades.unit.test.js`.

## Pass ledgers (`20261224-pass-ledgers`)

A pass keeps its files in a ledger beside its plan (`plans/passes/<pass>/`:
`ledger.tsv`, `ticks.tsv`, `pass.json`, Terminals' `passLedger.js`), and its
plan holds only the work: no `Deep run:` line, no parts with `Files:` lines,
and no `deep-run.json`, the gate's record that every plan command rechecked.
The owner is Terminals' `passLedgerMoveUpgrade.js`, supplied by the candidate
CLI; the script refuses to run without it.

It visits every project's active sessions, Main chat's `plans/` and each
temporary chat's, and publishes through the same verified backup publisher as
`20261215-plan-on-flag`. A current plan that is active and has a `Deep run:`
line moves:

- The pass is the one the request names, in the words Genesis 1.10.66 gives
  each pass's runs (frozen in the owner), "deeply" and "since base commit"
  included; a run since a commit keeps that commit as its ledger's `since`.
- Its ledger lists the files of the ledger the session kept by hand in its
  source's `.git/genesis/passes/ledger/<pass>.tsv`, in either layout those
  sessions used: `# path\tstatus\ttime\tagent` (read or unread) with
  `<pass>.leftout.tsv` (`path\treason`) and `<pass>.json`
  (`{ pass, start, base }`), or `path\tstate\ttime\tagent_or_reason` (read,
  unread or left-out) with the start in `<pass>.start`. Each read file is
  ticked with its time and agent, each left-out file is left out with its
  reason, and a line in neither layout is reported and skipped. The hand files
  are only read. Without a hand ledger, the ledger lists the deep run's own
  inventory (`deep-run.json`'s `inventory`: whole files, or a run since a
  commit's `path:start-end` ranges as each line's ranges; a connected copy's
  entries are out of scope), with no ticks: `vibe64-helper pass tick` then
  counts the reads its agents made since the run started. Either way a file to
  read that the source no longer has is left out as `deleted`, so it never
  holds the pass open, and a file to read of a part the person accepted as it
  was (`deep-run.json`'s `accepted`: the part's title and the key of its files,
  which the plan's parts give again by the gate's own Files: matching, frozen
  in the owner) is left out as `accepted as it was: <their reason> (<who>)`;
  a file of a run since a commit only when every range of it was accepted. An
  acceptance no part of the plan matches any more is named in a warning, and
  its files stay to read. The upgrade runs no Genesis and no Git listing: the
  standalone command is bundled without Genesis, and both lists are what the
  run already worked from.
- `pass.json` takes its start and base from the hand ledger, else from
  `deep-run.json` (`startedAt`, `startCommit`), the base else the source's
  HEAD.
- The plan is written as a new document, without its `Deep run:` line and its
  parts' `Files:` lines: a part whose only lines are `Files:`, `Checked:` and
  `State:` (it only read) goes, one with other work (a finding, a fix, a nested
  item) stays a plain item; fenced code is left as it is. `current.json` names
  the new document with its Progress unchanged, and `deep-run.json` is
  removed. The ledger's files are published before `current.json`, its
  `pass.json` last of them.

A plan with no `Deep run:` line, a completed plan, and a closing or archived
session's plan (which never runs again) are left byte for byte, so a retry
changes nothing. A deep run it can't move (a request no pass's run, no source,
neither a hand ledger nor `deep-run.json`'s inventory, no start, a ledger
already there for the pass, or no item left once the reading parts go) is left
as it is with a warning naming the session. A current plan record or document
it can't read (not a regular file, over its size, not a pair record, a
document missing or changed) stops the upgrade before anything is written,
naming the path. A
saved routing request that names the plan's old revision (a follow-up
prepared before the release) finds the plan changed, as after any plan write,
and the person's next message carries the plan on. Without the upgrade, a
deep run's plan reads as an ordinary plan with lines nothing checks any more;
there is no lazy backfill.

Cost: per active session, its `conversations` listing and each chat's
`current.json` and current plan document (at most 256 KiB), read once; never
another plan, its Progress, a transcript or an archive. Per moved plan, the
session's metadata, its hand ledger (about 600 KB for 6,123 files) or its
`deep-run.json`, and one `lstat` of each file still to read (at most a few
thousand); it lists nothing in the source. It names no inputs (a move also
reads the session's source, outside the state), so an apply prepares twice:
its check, then its apply, each the same small reads. Measured (`passLedgerMove.unit.test.js`): 300 sessions with 14 GiB
of sparse plans and transcripts and a 4 GiB archive read under 1 MiB more than
a small workspace, well inside the host's start limit.

Run it as the OS user that owns the session state, with Vibe64 and every
session process stopped. Focused evidence: `passLedgerMove.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Session-renewal records in the private state (`20261224-session-renewal-records`)

A session renewal's workflow record (`session-renewals/<session id>.json`,
Runtime's `sessionStorePaths.js`) names the person the renewal acts and resumes
as. Until this release each project kept it below the state root, at
`projects/<key>/session-renewals/`, where every session's AI, its commands and
its Preview write as the editor's own account. This release keeps it in the
project's private folder, `editor-private/projects/<key>/session-renewals/`
(`0600`, in folders `0700`; Core's `trustedSessionRecords.js`,
`trustedSessionRenewalsRoot`), reads and writes it there alone, and never reads a
record a session leaves at the former place, nor lets one stop a session of its
id being made. A renewal that resumes still re-checks that its actor may open
the project.

This upgrade, after `20261224-pass-ledgers`, moves each project's
`session-renewals/` folder an earlier release left there into the private state
whole, as it is, by one rename (`moveLaterTrustedRecords`, `privateStores.js`):
the owner's choice of 24 December 2026. It looks at nothing else. A folder that
is a link, or holds a link, a special file or a file with a second name, stays,
unread, with a warning; another filesystem or mount, or a place already taken,
refuses the move, naming each, before anything moves; a folder that changed
since the check is reported as an error and left where it was. An apply stopped
part way leaves each project's folder in one place or the other, and the next
apply moves the rest. Nothing is read or changed in place, so it keeps no
backup. Upgrades ordered before this one run, in the upgrade command, with the
records at the former place (`inTrustedRecordsPlacesBefore`): the routing
upgrades that rewrite a pending renewal's record find it there.

Cost: one listing of the projects folder, and per project one `lstat` of its
`session-renewals/`, a walk of that folder alone (one entry per pending
renewal), one `chmod` per entry and one `rename`; it reads no file. Measured
(`sessionRenewalRecords.unit.test.js`): 200 projects with 2 GiB of sparse
session files and 5,000 metadata values that stay move their 200 folders
reading under 2 MiB more than a small workspace, in about a second, well inside
the host's start limit.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `sessionRenewalRecords.unit.test.js`,
`trustedRecordPlaces.unit.test.js`, `sessionRenewalState.unit.test.js` and
`stateUpgrades.unit.test.js`.

Putting the release before back after this upgrade: it does not start (the
ledger is newer, or records this upgrade begun).

## Where a session's work goes, in the private state (`20261224-session-repository-records`)

Three session metadata values say where a session's work goes:
`github_pull_request` (the pull request whose head repository and branch its
Save pushes to), `source_remote_url` (the repository its Git fetches from, and
whose GitHub sign-in it needs) and `connected_copies` (each connected copy's
folder and repository, which its Save and Git commands act on). Until this
release each session kept them in its own `metadata/` folder, which its AI
writes as the editor's own account, so an AI could point its Save at another
repository. This release keeps them with the session's trusted records in
`editor-private/projects/<key>/sessions/<id>/` (Core's
`trustedSessionRecords.js`), reads and writes them there alone, and never reads
one a session leaves in its own folder.

This upgrade, after `20261224-session-renewal-records`, moves each of the three
an earlier release left in an open or closing session's metadata folder there
as it is, by rename (`moveLaterTrustedRecords`, `privateStores.js`), with the
same checks, warnings and refusals as `20261203-trusted-records`, and looks at
nothing else: the owner's choice of 24 December 2026. Nothing is read or
changed in place, so it keeps no backup, and an apply stopped part way moves
the rest next time. Upgrades ordered before it run with the three values in the
session's own folder (`inTrustedRecordsPlacesBefore`), as their time kept them.
A session archived before this release keeps its copy inside its archive, which
nothing reads, as with the first move.

Cost: per open or closing session, one listing of its `metadata` folder and one
`lstat` and one `rename` per value it holds; it reads no file. Measured
(`sessionRepositoryRecords.unit.test.js`): 200 sessions with 2 GiB of sparse
session files and 5,000 values that stay move their 200 values reading under
2 MiB more than a small workspace, in about a second.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `sessionRepositoryRecords.unit.test.js`,
`trustedSessionRecords.unit.test.js`, `trustedRecordPlaces.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Helpers' owners in the private state (`20261224-helper-owners`)

A short tool-less helper (a session's name, a Save's commit subject, a prompt
hint; Terminals' `assistantHelperTurn.js`) keeps a record while it is open, in
the session's own folder (`background-tasks/session-name.json` and
`save-work.json`, `artifacts/assistant/prompt-hint-tasks/<key>.json`), which the
session's AI writes. Its cleanup deleted the native conversation the record
named, with the AI selection (so the credential) the record named. This release
keeps the helper's owner, the conversation, selection and execution profile its
own turn reported, in the project's private folder beside its execution
(`editor-private/projects/<key>/assistant-helpers/<helper id>/owner.json`,
`0600`; `helperExecutions.js`), and the cleanup reads them there alone: a
record's own `conversationId` and `selection` are never used, and a record with
no kept owner is closed with no native call, its folder removed.

A record names a helper only while it is open, which on a stopped host means a
helper whose cleanup failed and is retried. This upgrade, after
`20261224-session-repository-records`, keeps the owner of each such helper of an
open or closing session as its record names it, so its cleanup closes it as
before: the owner's choice of 24 December 2026. The values sit inside records
that keep the task's other state, so nothing can be moved whole by rename; the
upgrade writes only the new owner files and changes no record, so it keeps no
backup. A link, another kind of file or a record that does not parse is left,
unread. A helper whose owner is kept already is left, so a retry writes the
rest.

Cost: per open or closing session, a read of its two background task records
and a listing and read of its prompt hints' records (one per person who asked
for hints), and one small write per open helper; nothing else of the session.
Measured (`helperOwners.unit.test.js`): 100 sessions with 2 GiB of sparse
session files and 5,000 other files read under 2 MiB more than a small
workspace, in about a second.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `helperOwners.unit.test.js`,
`assistantHelperExecutionScope.unit.test.js`, `trustedRecordPlaces.unit.test.js`
and `stateUpgrades.unit.test.js`.


## A session's Git authority and recovery in the private state (`20261224-session-repository-authority`)

`repository_mode` and `github_repository` decide whether a session's Git needs
the person's GitHub sign-in, and for which repository;
`source_recovery_remote_url` and `connected_copies_recovery` are where a
recovered source and its connected copies fetch from. Until this release they
were in the session's own `metadata/` folder, which its AI writes. This release
keeps them with the session's trusted records and never reads one the session
leaves in its own folder. This upgrade, after
`20261224-helper-owners`, moves each value an earlier release left in
an open or closing session there as it is, by rename, with the same checks,
cost and former place for earlier upgrades as
`20261224-session-repository-records` (measured in
`sessionRepositoryAuthority.unit.test.js`). Focused evidence:
`sessionRepositoryAuthority.unit.test.js`, `trustedRecordPlaces.unit.test.js`
and `stateUpgrades.unit.test.js`.

An archived session's index (`sessions/archived/<id>.json`, Runtime's
`SESSION_ARCHIVE_INDEX_METADATA_NAMES`) keeps a copy of some of these values
(`github_pull_request`, `source_remote_url`, `repository_mode`,
`source_recovery_remote_url`, `renewal_actor_*`), below the state root. It
moves nowhere: it is read only to list archived sessions and their status, to
match a renewal's archive (`renewal_id`, `renewed_to`) and a Learning binding.
Everything that acts on these values (Save, Update, Git commands, a renewal's
successor, source recovery) reads the archived session itself, extracted, whose
trusted records the store reads from the editor's private state alone.
## A project's pull-request requirement in the private state (`20261224-repository-workflow-private`)

Whether a project's Save must open a pull request is the owner's choice, which
the publication gate trusts. Until this release it was below the state root, in
`projects/<key>/settings/repository-workflow.json`, where every session's AI,
its commands and its Preview write as the editor's own account, so any of them
could turn the requirement off. This release keeps it in the project's private
folder, `editor-private/projects/<key>/settings/repository-workflow.json`
(Core's `projectRepository.js`, `repositoryWorkflowPath`), and never reads one
left or planted in the old place. This upgrade moves each project's file there
as it is, by one rename, never by copy (`moveRecordsIntoPrivateState`,
`privateStores.js`), with the checks of `20261203-trusted-records`: a link, a
special file or a file with a second name stays, unread, with a warning;
another filesystem or mount, or a place already taken, refuses the move before
anything moves, naming each; a moved file is `0600` in folders `0700`. Nothing
is read or changed in place, so it keeps no backup; an apply stopped part way
leaves each file in one place or the other, and the next apply moves the rest.

Cost: a listing of `projects/`, then per project one `lstat` and, where the
file is, one `rename`; it reads no file.

## The planned restarts' records in the private state (`20261224-planned-restarts-private`)

Each planned restart's record (what the restart stopped, and the chats told
about it) leads the turns the editor resumes after it. Until this release they
were in `planned-restarts/<id>.json` below the state root, where a session
could plant a record that put its own words in another session's resumed turn.
This release keeps them in `editor-private/planned-restarts/` (Terminals'
`servicePlannedRestart.js`, `plannedRestartRecordsRoot`; written `0600` in a
`0700` folder), takes a saved record as still in force only when it names its
notice's boot id, and never reads one in the old place. This upgrade renames
the folder there whole, as `20261203-trusted-records` moves a folder: a folder
holding a link, a special file or a second name anywhere stays, unread, with a
warning. Nothing is read, so it keeps no backup.

Cost: one walk of the folder (the newest 20 records are kept) and one `rename`;
it reads no file.

## Learner records in the private state (`20261224-learner-records-private`)

Each learner's records (`progress.json`, `active-lesson.json`,
`step-progress.json`, `learning-mode.json`, `reader.json`,
`review-helper.json`, `teacher-notes.json` and `code-ledgers/`) were below the
state root, in `training/users/<learner key>/` (and an author preview's in
`author-preview/training/users/<learner key>/`), where any session could read
another learner's teacher notes or rewrite their step results. This release
keeps them in the store's folder in the editor's private state,
`editor-private/training/learners/<learner key>/` (and
`editor-private/author-preview/training/learners/<learner key>/`; Training's
`learnerState.js`), and never reads one in the old place. The review Helper's
own folder (`review-helpers/`), which its execution must reach, the learning
sessions' folders and the empty lock files stay where they are. This upgrade
moves each record file by one rename and the `code-ledgers/` folder whole, with
the same checks as above; nothing is read, so it keeps no backup. The operator's
[learning-state recovery procedure](training-state-recovery.md) copies and
restores the new folder.

Cost: a listing of each store's `users/` folder, then per learner seven
`lstat`s, a walk of its `code-ledgers/` and a `rename` per record found; it
reads no file.

## Assistant settings in the private state (`20261224-assistant-settings-private`)

The workspace's assistant settings (`assistant-settings.json`, the Colleague
name the owner sets for everyone) and each person's assistant preferences
(`assistant-preferences/<person>/<target>.json`), which a host keeps, were
directly below the state root, where any session could rename Colleague for
everyone, change another person's voice or avatar, or make every read fail with
an invalid file. Since this release the host keeps them in the editor's private
state, and this upgrade renames the file and the folder there, each whole, as
they are, with the same checks as above. Nothing is read, so it keeps no
backup.

Cost: one `lstat` of the file, one walk of the preferences folder (one folder
per person, a file per assistant) and at most two `rename`s; it reads no file.

Measured for all four (`trustedStateMoves.unit.test.js`): a workspace with GBs
of sparse session files and review Helper folders and 5,000 files that stay
moves the same 40-odd records as a small one, reading under 2 MiB more, in well
under a second, far inside the host's start limit. Run them as the OS user that
owns the state, with Vibe64 and every session process stopped. Putting the
release before back after one of them: it does not start (the ledger is newer,
or records the upgrade begun).

## A renewed session's creator (`20261224-session-creators`)

A session's trusted `created_by` (Core's `trustedSessionRecords.js`) names the
person who made it: its units see only that person's sessions, and only a
session whose `created_by` is the workspace owner (`VIBE64_WORKSPACE_OWNER`)
takes the owner's own credentials (Terminals' `sessionViewResolver.js`,
Execution's host `sessionSecrets.js`). Until 24 December 2026 a renewal's
successor never got its predecessor's `created_by`, so a member's renewed
session had none and was placed with the owner's sessions. Renewal now carries
it, and a session with none is never an owner session. This upgrade, after
`20261224-assistant-settings-private`, gives each open or closing session with
no `created_by` the one of the session it was renewed from, as the editor's own
records prove it: the project's renewal records
(`editor-private/projects/<key>/session-renewals/<predecessor>.json`, each
naming its successor) and the predecessor's trusted record, which an archived
session keeps; a predecessor with none is followed to the session it was
renewed from in turn. It never reads the session's own folder (its
`renewed_from` or `created_by` there are the session's AI's to write), nor a
renewal record below the state root. A session nothing proves (one made before
creation recorded `created_by`, a successor two records name, a record that
does not name its own session) stays without one, and the check says how many.
It writes only new `0600` files and changes no record, so it keeps no backup; a
session that has a `created_by` is left, so a retry writes the rest.

Cost: per open or closing session one `lstat`; per project with a session that
has no `created_by`, one listing and read of its renewal records (one small
file per renewal), and one small read per link of each chain; one small write
per session filled. Measured (`sessionCreatorsUpgrade.unit.test.js`): 200
sessions with 2 GiB of sparse session files and archives and 10,000 other files
read under 2 MiB more than a small workspace. Run it as the OS user that owns
the state, with Vibe64 and every session process stopped. Focused evidence:
`sessionCreatorsUpgrade.unit.test.js`, `sessionViewResolver.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Project records in the private state (`20261224-project-records-private`)

Each project's record, `project.json` (Core's `projectState.js`: its
repository, and so the GitHub repository whose access decides who may open the
project and where its Save pushes, a practice project's learner, its
development database and its deletion), was beside the project's runtime state,
in `projects/<key>/project.json`, where every session's AI, its commands and its
Preview write as the editor's own account, so any of them could point the
project at another repository or open it to every member. This release keeps it
in the project's private folder, `editor-private/projects/<key>/project.json`
(`resolveProjectRecordPath`, through `trustedSessionRecords.js`'s
`trustedProjectRecordRoot`), and never reads one left or planted in the old
place. This upgrade, after `20261224-session-creators`, moves each project's
record there as it is, by one rename, never by copy
(`moveRecordsIntoPrivateState`), with the checks above: a link, a special file
or a file with a second name stays, unread, with a warning; another filesystem
or mount, or a place already taken, refuses the move, in the check as in the
apply, before anything moves, naming each; a moved file is `0600` in folders
`0700`. Every upgrade ordered before it reads each record where its time kept
it (`PROJECT_RECORDS_MOVE` in `LATER_RECORD_MOVES`). Nothing is read or changed
in place, so it keeps no backup; an apply stopped part way leaves each record in
one place or the other, and the next apply moves the rest.

Cost: a listing of `projects/`, then per project one `lstat` and, where the
record is, one `rename`; it reads no file. Measured with the other moves
(`trustedStateMoves.unit.test.js`): the same records move on a workspace with
GBs of session files and 5,000 files that stay as on a small one, reading under
2 MiB more. Run it as the OS user that owns the state, with Vibe64 and every
session process stopped. Putting the release before back after it: it does not
start (the ledger is newer, or records the upgrade begun). Focused evidence:
`trustedStateMoves.unit.test.js`, `trustedRecordPlaces.unit.test.js`,
`studioProjectContext.unit.test.js` and `stateUpgrades.unit.test.js`.

## Crash records in the private state (`20261224-crash-records-private`)

The editor server's crash records (Core's `crashRecords.js`: one record per
abnormal end in `records/`, each running server's marker in `running/`, the
cap's count in `removed.json` and a host's `last-exit.json`) say which crash
stopped a turn, how many turns it stopped and who acknowledged it, and a marker
left behind makes the next start record a crash stopped without a trace. Until
this release they were in `crashes/` below the state root, where every
session's AI, its commands and its Preview write as the editor's own account,
so any of them could plant a crash in everyone's banner, acknowledge the real
ones, or leave a marker. This release keeps them in
`editor-private/crashes/` (`crashesRoot`; written `0600` in `0700` folders) and
never reads the old place; a host whose supervisor writes `last-exit.json`
writes it there. This upgrade, after `20261224-project-records-private`,
renames the folder there whole, as `20261224-planned-restarts-private` does,
with the same checks: a folder holding a link, a special file or a second name
anywhere stays, unread, with a warning; another filesystem or mount, or a place
already taken, refuses the move, in the check as in the apply, before anything
moves. Nothing is read, so it keeps no backup.

Cost: one walk of the folder (at most 100 records, one marker per editor server
and two small files) and one `rename`; it reads no file. Measured with the
other moves (`trustedStateMoves.unit.test.js`): the same records move on a
workspace with GBs of session files and 5,000 files that stay as on a small
one, reading under 2 MiB more. Run it as the OS user that owns the state, with
Vibe64 and every session process stopped. Putting the release before back
after it: it does not start (the ledger is newer, or records the upgrade
begun). Focused evidence: `trustedStateMoves.unit.test.js`,
`trustedRecordPlaces.unit.test.js` and `crashRecords.unit.test.js`.

## The personal AI profile in the private state (`20261224-personal-profile-private`)

A local installation's personal AI profile (Core's `personalAiProfile.js`: the
preferred name its person's chat messages are recorded and shown under, and
Vibe64's welcomes use) was below the state root, in `profile/personal.json`,
where every session's AI, its commands and its Preview write as the editor's
own account, so any of them could rename the person in every other chat. This
release keeps it in `editor-private/profile/personal.json` (written `0600` in a
`0700` folder) and never reads one left or planted in the old place. This
upgrade, after `20261224-crash-records-private`, renames the file there as it
is, with the same checks as the moves above: a link, a special file or a file
with a second name stays, unread, with a warning; another filesystem or mount,
or a place already taken, refuses the move, in the check as in the apply,
before anything moves. Nothing is read, so it keeps no backup. A hosted
workspace's people keep their preferred names in their accounts, not here.

Cost: one `lstat` and at most one `rename`; it reads no file. Measured with the
other moves (`trustedStateMoves.unit.test.js`), the same on a workspace with
GBs of session files and 5,000 files that stay as on a small one. Run it as the
OS user that owns the state, with Vibe64 and every session process stopped.
Putting the release before back after it: it does not start (the ledger is
newer, or records the upgrade begun). Focused evidence:
`trustedStateMoves.unit.test.js`, `trustedRecordPlaces.unit.test.js` and
`personalAiProfile.unit.test.js`.

## Prompt-suggestion settings in the private state (`20261224-prompt-hints-private`)

Whether Vibe64 offers a project's sessions next-message suggestions is the
project owner's choice (Core's `projectPromptHints.js`). Until this release it
was below the state root, in `projects/<key>/settings/prompt-hints.json`, where
every session's AI, its commands and its Preview write as the editor's own
account, so any of them could change the owner's choice or make every read of
the project's settings fail with an invalid file. This release keeps it in the
project's private folder,
`editor-private/projects/<key>/settings/prompt-hints.json` (written `0600` in
`0700` folders), and never reads one left or planted in the old place. This
upgrade, after `20261224-personal-profile-private`, moves each project's file
there as it is, by one rename, as `20261224-repository-workflow-private` moves
its neighbour, with the same checks: a link, a special file or a file with a
second name stays, unread, with a warning; another filesystem or mount, or a
place already taken, refuses the move, in the check as in the apply, before
anything moves. Nothing is read or changed in place, so it keeps no backup; an
apply stopped part way leaves each file in one place or the other, and the next
apply moves the rest.

Cost: a listing of `projects/`, then per project one `lstat` and, where the
file is, one `rename`; it reads no file. Measured with the other moves
(`trustedStateMoves.unit.test.js`): the same files move on a workspace with GBs
of session files and 5,000 files that stay as on a small one, reading under
2 MiB more. Run it as the OS user that owns the state, with Vibe64 and every
session process stopped. Putting the release before back after it: it does not
start (the ledger is newer, or records the upgrade begun). Focused evidence:
`trustedStateMoves.unit.test.js`, `trustedRecordPlaces.unit.test.js` and
`projectPromptHints.unit.test.js`.

## Other helpers' owners in the private state (`20261225-helper-owners-other-kinds`)

`20261224-helper-owners` covered a session's name, a Save's commit subject and
a prompt hint. Every other tool-less helper keeps a record of itself while it
is open, too, and its close deleted the native conversation the record named,
with the AI selection (so the credential) the record named: a database
question's receipt (`<session>/artifacts/database/assistant-tasks/<person>.json`)
and an OpenCode progress summary's (`reasoningSummaryHelper` in the session's
`agent-runs/opencode_server.json`), which the session's AI writes; a source
explanation's, in its cleanup ledger in the editor's temporary folder
(`vibe64-source-editor/<session key>/source-editor-explanation-cleanup.json`),
which every session can write; a Colleague summary's (`summaryHelper` in a
person's or a Learn thread's Colleague history) and a lesson review's (the
learner's `review-helper.json`), in the editor's private state. Since this
release each takes them only from the owner its own turn kept
(`helperExecutions.js`, `owner.json`): a project's helpers in
`editor-private/projects/<key>/assistant-helpers/<helper id>/`, a Colleague
summary beside its history (`editor-private/colleague/<person>/conversation-summaries/`,
and a Learn thread's `learn/<thread>-summaries/`), a lesson review beside the
learner's records (`editor-private/training/users/<learner>/review-helpers/`,
and the author preview's under `editor-private/author-preview/training/`). A
record with no kept owner closes with no native call; a source explanation's
ledger record that names only a thread, with no helper, has none, so the
session's own agent is never asked to delete a thread for it.

This upgrade, after `20261224-prompt-hints-private`, keeps the owner of each
such helper an earlier release left open (a helper whose close failed, retried
at the next one or at its session's close) as its record names it, so its close
deletes its conversation as before, exactly as the first upgrade did: the
owner's choice of 24 December 2026. It looks at the open and closing sessions'
records, each person's Colleague histories and each learner's review receipt.
A record is left, unread, when it is a link, another kind of file, over its
size or does not parse, and so is a helper of another kind or whose own folder
is not where its kind keeps it (the check each close makes before it acts). It
writes only the new `0600` owner files and changes no record, so it keeps no
backup; a helper whose owner is kept already is left, so a retry writes the
rest. The source explanations' ledgers are read from the upgrade command's own
temporary folder (`TMPDIR`), which is the editor's when the command runs as the
host runs it; a ledger it cannot see keeps its helpers without an owner, which
close with no native call and leave their conversations behind, as without
this upgrade.

Cost: per open or closing session, a listing and read of its database receipts
(one per person who asked), one read of its OpenCode run when it has one (the
events of its last two turns) and one of its source explanations' ledger; per
person, a read of their Colleague history and each Learn thread's, and per
learner one small read; one small write per open helper; nothing else. The
Colleague histories are the largest reads, each read whole as the editor reads
it when it opens the chat: on the largest workspace, a few MB per person, well
inside the host's start limit. Measured (`helperOwnersOtherKinds.unit.test.js`):
100 sessions with 2 GiB of sparse session files and Colleague folders and 7,500
other files read under 2 MiB more than a small workspace, in about a second.

Run it as the OS user that owns the state, with Vibe64 and every session
process stopped, with the editor's `TMPDIR`. Putting the release before back
after it: it does not start (the ledger is newer, or records the upgrade
begun). Focused evidence: `helperOwnersOtherKinds.unit.test.js`,
`assistantHelperExecutionScope.unit.test.js`, `vibe64Colleague.unit.test.js`
and `stateUpgrades.unit.test.js`.

## Pass ledgers in the private state (`20261225-pass-ledgers-private`)

A pass's ledger (Terminals' `passLedger.js`: the files a pass reads, the ticks
of the reads the editor saw, and who left a file out) decides when a pass's
plan may complete. `20261224-pass-ledgers` made them beside the session's plan,
`<session>/plans/passes/<pass>/` (and a routed conversation's
`<session>/conversations/<id>/plans/passes/<pass>/`), which the session's AI
writes as the editor's own account, so it could append the person's Leave out
or a tick by hand and complete its pass. Since this release they are kept with
the session's trusted records,
`editor-private/projects/<key>/sessions/<id>/plans/passes/` (a conversation's
in `conversations/<conversation id>/plans/passes/` there, removed with it), and
the session reads them only through `vibe64-helper pass` and the chat's
Passes; a ledger line beside the plan is never read.

This upgrade, after `20261225-helper-owners-other-kinds`, moves each open or
closing session's (and each of its conversations') `passes/` folder there whole,
as it is, by one rename, with the checks of the other private moves: a folder
that is a link or holds a link, a special file or a file with a second name
stays, unread, with a warning; another filesystem or mount, or a place already
taken, refuses the move, in the check as in the apply, before anything moves.
Nothing is read or changed in place, so it keeps no backup; an apply stopped
part way leaves each folder in one place or the other, and the next apply moves
the rest. A session archived before it keeps its ledgers inside its archive,
which nothing reads.

Cost: per project a listing of its active and closing sessions, then per session
an `lstat` of its `plans/passes/` and a listing of its `conversations/`, and
per ledger folder a walk of its few files and one `rename`; it reads no file.
Measured with the other moves (`trustedStateMoves.unit.test.js`): the same
ledgers move on a workspace with GBs of session files and 5,000 sessions that
stay as on a small one, reading under 2 MiB more. Run it as the OS user that
owns the state, with Vibe64 and every session process stopped. Putting the
release before back after it: it does not start (the ledger is newer, or
records the upgrade begun). Focused evidence: `trustedStateMoves.unit.test.js`,
`passLedgerPersonDecisions.unit.test.js` and `stateUpgrades.unit.test.js`.

## Pass runs out of plans (`20261226-pass-runs`)

Passes come out of plans: Genesis owns a pass's procedure and its state, one
run in the folder Vibe64 names (the Genesis-Vibe64 pass contract), and Vibe64
names its ledgers' folder in the editor's private state, `passes/` of
Terminals' `passLedgerDirectory` (the Genesis adapter's `stateDir`). Genesis
keeps a pass's open run in `<state dir>/<pass>/run/` and each ended run in
`<state dir>/<pass>/done/<runId>/`, so the ledgers `passLedger.js` kept
directly in `<state dir>/<pass>/` until this release move one level down. The
owner is Terminals' `passRunUpgrade.js`, supplied by the candidate CLI; the
script refuses to run without it.

For each active and closing session, its Main chat's and each routed
conversation's ledgers (as `20261225-pass-ledgers-private` left them):

- An open ledger (`pass.json`, no `ended.json`) of a pass this Vibe64's
  Genesis has (Genesis's own answer, `genesisHasPass`: a run of any other
  pass is one no Genesis command could end) becomes its open run in `run/`.
  Its ledger is written again from each path's state, never copied: Genesis
  reads every line, so a line a crash cut short or one in no state it knows
  would stay a path nothing settles, and a cut tail would glue Genesis's next
  line to it. One line per path, its last whole line winning; each left-out
  line that neither a declared rule nor the person settled (the AI's own
  leave-out, which waited for the person) is `waiting`, the contract's state
  for it. Each tick becomes `path\tat\thost:vibe64\t<blob>`: every tick was
  the editor's, from its read tracker, and the blob is the file's as the
  session's source has it now (`git hash-object --stdin-paths`, which writes
  nothing), so no file the run read counts as changed; a closing session's
  source is not read and its ticks keep no blob. `steps.jsonl` gets
  `started`, and `read` (at the last tick) when every line is ticked or left
  out and none waits. No `findings.jsonl` is written: the contract reads none
  as zero findings. `run.json` (schema `genesis.pass.v1`, Terminals'
  `genesisPassSchemas.js`) is written last, from `pass.json`: runId
  `<pass>-<UTC start>`, Genesis 1.10.67's title (the pass id for a pass it
  doesn't name), scope whole, or since the ledger's `since`, which is the
  pass's own since-last commit (`passLedgerStart.js`), so its finish still
  records; `startCommit` the ledger's base, its start and request, `queueId`
  null unless its Master pass becomes a queue (below). The ledger's old
  files, `pass.json` and `plan.json` are removed.
- The chat's pass started last (counting every ledger: one converted by an
  earlier apply, one left alone, one converted now) is the one its plan and
  its routing request were working. When that is a ledger converted now:
  - the chat's routing request (Main chat's `assistant_routing_request`, a
    routed chat's in its record's `routingMetadata`, schema 8) drives its run:
    its `passRun` is `{ pass, title, runId, startCommit, queueId, master }` and
    its task the pass, so the person's next message carries the run on
    (Terminals' `carriedPassRun`), as a pass request's does; its plan's part
    goes (`workPlan` null, `planInvolved` and `reviewsPlan` false, no
    `planReview`, `checkAfterAnswer` or `planVerification`), and a request
    still open ends as its plan does (`planEnd`). A chat with no request, or
    one this release can't read, is warned about: its run stays open;
  - a request that was a Master pass's (task `master-pass`) whose run-log
    status (`genesis.pass-run.v1`, which Genesis writes whole in the session
    source's Git folder, `genesis/passes/master-pass.json`) is still running
    this pass becomes Genesis's queue, `queue.json` in the
    chat's ledgers' folder (`genesis.pass-queue.v1`): the log's request, scope
    `since-last` when a pass ran since a commit and else `whole`, verify
    `end`, and an item per pass in the log's order: a settled one finished,
    its `recordCommit` the commit it had seen through, a skipped one
    abandoned, the converted one running with its runId, the rest queued;
    the run's `queueId` and the request's `passRun.queueId` name it, and
    `master` is true. A Master pass whose log can't be read (a closing
    session's, none logged, not running this pass, or a queue already there)
    is carried as the pass alone, with a warning naming the session;
  - the plan bound to it (the current plan its `plan.json` names, or any
    current plan without one) is archived: its pair is kept in the archive,
    and its current record and the current plan's records (mark, item checks,
    state, queued origin, first page) are removed, so nothing asks Genesis to
    record the pass. The plan's items are not converted to findings: the plan
    stays readable in Plan history.
- An ended ledger (`ended.json`) moves whole to `done/<runId>/`, by rename:
  first set aside beside it as `.moving-<runId>`, then into place.

Every changed file is backed up and published by the verified backup
publisher, `run.json` last. The upgrade names its inputs (each converting
chat's records, ledgers and plans), so an apply publishes what its check
prepared while nothing it read has changed; the sources it reads (the ticked
files' blobs, a Master pass's run log) are outside the state, and every writer
is stopped. The moves to `done/` are renames after the publication. A ledger
in a state it can't take (a link, a special file or a file with a second name,
a `pass.json` that is no pass's record, a pass Genesis has none such of, a
missing ledger file) stays as it is, with a warning naming the session; a
current plan record or document it can't read stops the upgrade before
anything is written. A converted run (its `run.json` in `run/`) is never
touched again, so a retry finishes the rest and a second run changes nothing.
It changes no file of a session's source and makes no record commit.

Cost: per session a listing of its ledgers' folder and its conversations';
per open ledger its `pass.json` (read once), `ledger.tsv` and `ticks.tsv`
(about 1 MB for 6,000 files), one `lstat` and one `git hash-object` read of
each ticked file, and for the chat's bound ledger its plan's pair record and
document, its routing request and, for a Master pass, its run log; never
another plan, a transcript or an archive. Measured
(`passRunsUpgrade.unit.test.js`): 300 sessions with 9 GiB of plans and
transcripts and a 4 GiB archive read under 1 MiB more than a small workspace.
Run it as the OS user that owns the state, with Vibe64 and every session
process stopped. Focused evidence: `passRunsUpgrade.unit.test.js` and
`stateUpgrades.unit.test.js`.

## Kept Colleague chats in files of their own (`20261227-colleague-archived-chats`)

Start fresh keeps the chat it rotates out as read-only history. Until this
release a Colleague record (`editor-private/colleague/<owner>/conversation.json`,
and a Learn thread's `learn/<thread>.json`) kept every such chat whole in its
`previousConversations`, so every save (after each JSKIT transaction and each
service change) rewrote all of them: about 46 MB per save for a person who kept
100 chats of 200 turns. Since this release each kept chat is a file of its own
beside the record, in the folder named after it (Core's `archivedChatsFolder`:
`conversation-previous/<scopeId>.json`, `learn/<thread>-previous/<scopeId>.json`),
written once, at Start fresh, before the record names it, with every kept chat's
message IDs in `message-ids.json` there, which a send reads once per thread to
refuse a kept chat's message. The record keeps only each kept chat's index entry
(Colleague's `archivedChatIndex`: `scopeId`, `runtimeId`, `assistantSelection`
when it had one, `archivedAt`, `freshOperation` and `unconfirmedCount`), which
the list of kept chats, a repeated Start fresh and the thread's runtime owners
read; a kept chat's page reads its one file. A save writes the record and
nothing else, so it no longer grows with the chats kept. Training moves a Learn
thread's folder with its file when it closes a lesson (into the archive's
private `conversation-previous/`, or away on delete). Colleague refuses a
record still keeping a chat whole, asking for the state upgrade.

This upgrade, Colleague's `moveColleagueArchivedChats` (supplied by the
candidate CLI), moves the chats records still keep whole. For each record
keeping one, it writes each kept chat's file with exactly the text the record
held for it, `message-ids.json`, and then the record, every other field as it
was and in its order, with an index entry per kept chat. A record it changes is
checked whole first (the format the released Colleague upgrades read) and must
give a record Colleague reads; a kept chat it cannot read, or a kept chat's file
already holding something else, stops the upgrade before anything changes,
naming the file. A record keeping no chat whole is read and left as it is; one
that is not a plain file or not JSON is left too, with a warning (Colleague
refuses it until it is restored). Archived lessons' records, which nothing
reads, stay as they are. Every changed file goes through the verified backup
publisher (`publishStateUpgradeFiles`): the record as it was is backed up, each
file is copied and verified before the first change and published in order,
the record last, so an apply stopped part way resumes from its manifest and
nothing is ever deleted. The upgrade names its input (Colleague's private
folder), so an apply publishes what its check prepared when nothing there has
changed. A moved record keeps no chat whole, so a rerun finds nothing to do.
The check reads and changes nothing else.

Cost: one listing of Colleague's private folder and each person's `learn/`;
per record one read (and a `JSON.parse`) to decide; per record it moves, about
four more reads of the record (the publisher's digests and its backup copy)
and three writes of each new file and the new record (staged, its verified
copy, published), about seven times the record's size read and four times
written. It never reads the engines' files, sessions, archives or archived
lessons. Measured (`colleagueArchivedChatsUpgrade.unit.test.js`): with 4 GiB of
session archives, 2 GiB of engine files, a 1 GiB archived lesson record and
2,000 session transcripts more, a check and apply read under 1 MiB more than a
small workspace, in the same memory. The largest workspace's estimate: a person
who kept 100 chats of 200 turns has a 45 MB record; `vibe64Colleague.unit.test.js`
writes one, moves it and sends a message in under 3.5 s on a 2-CPU test
machine, so even ten such people take well under a minute, far inside the
host's five-minute start limit.

Run it as the OS user that owns the state, with Vibe64 and every session process
stopped. Focused evidence: `colleagueArchivedChatsUpgrade.unit.test.js`,
`vibe64Colleague.unit.test.js` (a save's bytes at 2 and 100 kept chats, and
Start fresh's files), `vibe64TrainingLearningSpace.unit.test.js` and
`stateUpgrades.unit.test.js`.

Putting the release before back after this upgrade: it does not start (the
ledger is newer, or records this upgrade begun).

## Auto plan handoff (no upgrade; no longer written or read since 22 Dec 2026)

The saved Auto request (`assistant_routing_request`, schema version 8) could hold
an optional `planHandoff`: `{turnId, role, reason, operation}`, written when
Junior in Auto ran `vibe64-helper plan handoff` or was refused a plan change only
Senior could make, and `resumeImplementation`, set on Senior's planning turn
after a handoff while the plan was built. The owner decided on 22 Dec 2026 that a
level is only a choice of model, so every turn makes its own plan changes and
nothing writes either field. A record an earlier release saved with one keeps it
unread: the turn it names ends as any other turn of its request (a request at
Auto's former `planning` stage is no workflow, so its report is refused and its
turn's end ends it as a reply), and the next request replaces the whole record.
No upgrade is needed: the fields lived only for one running turn, and nothing
treats them as required. Focused evidence: `assistantWorkflow.test.js`,
`assistantPlanTurnRole.unit.test.js`.

## Auto act handoff and Router's reason (no upgrade; no longer written or read since 22 Dec 2026)

The saved routing request (`assistant_routing_request`, schema version 8) could
hold an optional `actHandoff`: `{turnId, role, reason}`, written when a running
turn that might only answer (reason `conversation`) or only plan (Auto's
`planning` stage) ran `vibe64-helper plan act`; its end made the same request an
implementation turn. Router also gave each Auto request a `reason` (conversation,
planning, implementation or review) that set its stage. The owner decided on
22 Dec 2026 that a level is only a choice of model: every turn acts itself, and
Router picks only the model, so nothing writes `actHandoff`, the `planning`
stage or Router's reasons. A record an earlier release saved with them keeps
them unread: its turn ends as any other (an unused `actHandoff` starts nothing),
and the next request replaces the whole record. A message's saved
`assistantRouting.reason` stays as it was written. No upgrade is needed: the
fields lived only for one running turn. Focused evidence:
`assistantConversationTurns.test.js`, `assistantPlanStart.test.js`,
`assistantRoutingPolicy.unit.test.js`.

## Owed automatic steps (no upgrade; no longer read since 7 Dec 2026)

A saved routing request's prepared follow-up (`assistant_routing_request`,
schema version 8, its `followup`) may hold two optional fields, both written
only by new writes. `lastUserMessageId` is the conversation's latest user
message when the step was prepared, after which any message is one the
conversation gained since. `owed: true` marks a step a planned restart paused,
a restart cut off or its AI account refused: the request waits with its step
unsent, and the server decides it again once, when the restart window ends, at
its recovery when an earlier server left it, or once an AI account the person
can use is set, never at a later turn's end (the former `assistantRoutingOwedSteps.js`). A
step any other turn or message came before is not owed: it waits for the
person's Continue.

Absence keeps the earlier behavior: a follow-up without `owed` is never started
by itself, and one without `lastUserMessageId` is held for the person's Continue
rather than decided automatically, since what came after it is not known. No
existing record is transformed or backfilled, so no numbered upgrade was
needed. A step that was attempted (`attemptedMessageId`) is never owed, so
nothing is sent twice.

Since 7 Dec 2026 (the owner's simple model: nothing that stops starts again by
itself) nothing writes or reads `owed`, `lastUserMessageId`, the follow-up's
`awaitsAccount`, an interruption's `awaitsAccount`, the request's `resumeAt` or
`accountSetDuringTurn`. A request an earlier editor saved with any of them is
already in the one state they now mean, waiting with its step prepared for the
person's Continue, so it reads as that with no conversion (the next step says
"Stopped at …" with Continue, and nothing starts it by itself); the leftover
fields are ignored, and its next follow-up or a new request leaves them behind. No numbered upgrade is needed. Focused
evidence: `assistantNextStep.unit.test.js` and
`assistantRoutingTurnResume.unit.test.js`.


## Held Main chat messages (no upgrade)

Session metadata `held_agent_messages` (`heldMessageRecords.js`) is
`{ schemaVersion: 1, entries: [{ messageId, status, at, error?, code? }] }`,
at most 50 entries, each kept a day. Only new writes produce it: a Main chat
send, or an approved message, that answers held while its delivery waits (for
the workspace preparation, for example) records the message as `waiting`
before that answer goes out, and the delivery's end removes the entry, or
keeps it as `not-sent` with its refusal. A quick delivery writes nothing.

Absence reads as nothing held, and so does a value that cannot be read: the
delivery check answers from routing's own records, as it always did. No
existing record is transformed or backfilled, and a session saved before the
key loads and sends unchanged, so no numbered upgrade was needed.

An entry left after a restart (still `waiting`: the editor stopped before the
message reached its assistant) is refused unsent: the delivery check answers
`not-sent` with `vibe64_agent_message_server_restarting`, "Vibe64 restarted
before this message reached the assistant. Send it again.", unless routing's
own records know the message, whose answer stands. Nothing resends it by
itself; only the person's Retry, after that check, sends it again. Focused
evidence: `vibe64AgentMessageHeld.unit.test.js`.
