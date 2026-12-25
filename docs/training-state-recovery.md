# Back up and restore private learning state

This explicit operator procedure covers the current learner store:
`progress.json` (schema version 2), its derived `active-lesson.json`, the
learner's Learn mode `learning-mode.json`, the code-authorship ledgers
`code-ledgers/`, the lesson records `step-progress.json` (schema version 3, step
results) and `reader.json` (last reader position), the review receipt
`review-helper.json`, and the learner's private teacher notes
`teacher-notes.json`, each learner's in their own folder of
`editor-private/training/learners/` in the editor's private state, which every
session, agent and Preview has hidden (until 24 Dec 2026 they were in
`training/users/`, below the state root, which any session could read and
rewrite; `20261224-learner-records-private` moved them). The review Helper's own
working folder, `training/users/<learner>/review-helpers/`, stays below the state
root, where its execution reaches it, and holds no record to restore.
Project archives and installed-content snapshots do not back up
`editor-private/training/learners`. Use trusted local checkpoint directories owned by the same OS
user as the state; do not import an archive or another installation's identities.
There is no automatic backup, retention or rollback service.

Stop the application and every independent reserve/resume, assessment, lesson checkpoint, preparation or maintenance writer.
Keep them stopped and exclude activation until verification finishes. A host
documents its own stopping and activation steps. User locks alone
cannot exclude a new learner directory or a noncooperating writer.

Run these Bash blocks in one shell as the state-owning OS user, with compatible
Node 26 and the reviewed Vibe64 packages installed. Set `system_root` to the
canonical installation state path, `application_root` to the directory providing
those packages, and `backup_root` to an existing private directory outside
`system_root`. Check actual ownership, 0700 backup permissions and canonical
paths first. These are operator-selected paths, never request parameters; do not
repair permissions recursively to make this procedure run.

```bash
set -euo pipefail
umask 077
refuse() { echo "Stopped, nothing was copied: $*" >&2; exit 1; }
: "${system_root:?}" "${application_root:?}" "${backup_root:?}"
test "$(realpath -e -- "$system_root")" = "$system_root" || refuse "system_root is not an existing canonical path: $system_root"
private_training="$system_root/editor-private/training"
if test -e "$private_training" || test -L "$private_training"; then
  test "$(realpath -e -- "$private_training")" = "$private_training" || refuse "$private_training is a link or not canonical"
fi
test "$(realpath -e -- "$backup_root")" = "$backup_root" || refuse "backup_root is not an existing canonical path: $backup_root"
case "$backup_root" in "$system_root"|"$system_root"/*) refuse "backup_root must be outside system_root: $backup_root" ;; esac
cd -- "$application_root"
learners="$private_training/learners"
test ! -L "$learners" || refuse "$learners is a link"
if test -e "$learners"; then
  test -d "$learners" || refuse "$learners is not a folder"
fi

# Hold existing persistent lock inodes; never create or unlink a state lock.
shopt -s nullglob dotglob
held_locks=()
for lock_file in "$learners"/*/state.lock "$learners"/*/preparation.lock "$learners"/*/step-progress.lock "$learners"/*/reader.lock "$learners"/*/teacher-notes.lock "$learners"/*/code-ledger.lock "$learners"/*/review.lock; do
  test ! -L "$(dirname -- "$lock_file")" || refuse "the learner folder of $lock_file is a link"
  test -f "$lock_file" || refuse "$lock_file is not a regular file"
  test ! -L "$lock_file" || refuse "$lock_file is a link"
  test ! -s "$lock_file" || refuse "$lock_file is not empty; investigate, do not delete it"
  exec {lock_fd}<"$lock_file"
  flock --exclusive --nonblock "$lock_fd" || refuse "$lock_file is held by a running process; try again when it ends"
  held_locks+=("$lock_fd")
done
```

Absent `editor-private/training` or `editor-private/training/learners` means no
learner state to copy (the next block says so). An unsafe or contended lock
stops the block with a message on stderr naming it: investigate without
deleting it. Malformed record bytes can
still be copied as evidence; copying does not declare them restorable.
The optional preparation lock spans project/session/setup effects between short
state writes. Holding only `state.lock` does not exclude that operation. Step
results, the reader position and the teacher notes have their own
`step-progress.lock`, `reader.lock` and `teacher-notes.lock`; code-ledger saves
(`code-ledgers/`) hold `code-ledger.lock`, and a review of the learner's work
(`review-helper.json`) holds `review.lock`. Every existing lock file must be canonical, empty and uncontended;
absent locks are not created by maintenance or validation.

Create a new checkpoint. `cp -a` preserves bytes and modes, including corrupt
records and links as evidence, without following those links. An interrupted copy
is incomplete: retain it for inspection and use a new checkpoint next time.
Never merge another copy into an existing checkpoint.

```bash
if test ! -d "$learners"; then
  echo 'No learner state to copy; no checkpoint created.'
  exit 0
fi
checkpoint="$(mktemp -d "$backup_root/learners.XXXXXXXX")"
mkdir -p -- "$checkpoint/editor-private/training"
cp -a -- "$learners" "$checkpoint/editor-private/training/learners"
printf 'Copy completed: %s\n' "$checkpoint"
```

For restore, deliberately select a known completed checkpoint. Re-establish the
same stopped-writer conditions and locks, then stage a copy on the live
filesystem, keeping the checkpoint unchanged.

```bash
: "${checkpoint:?}"
test "$(realpath -e -- "$checkpoint")" = "$checkpoint"
test -d "$checkpoint/editor-private/training/learners"
test ! -L "$checkpoint/editor-private/training/learners"
mkdir -p -- "$private_training"
test "$(realpath -e -- "$private_training")" = "$private_training"
stage="$(mktemp -d "$private_training/.learners-restore.XXXXXXXX")"
mkdir -p -- "$stage/editor-private/training"
cp -a -- "$checkpoint/editor-private/training/learners" "$stage/editor-private/training/learners"
```

Validate the candidate through the existing readers before touching live state.
The function also verifies every saved published topic/lesson pin and its saved
assessment/rubric/evidence and resume semantics, and every saved step result and
receipt against its pinned lesson step, against the live installed content,
including all ended attempts when no lesson is active. Of the Learn mode it
checks only that `learning-mode.json` is well formed and its learner's; it reads
no installed content for it. It creates no project, runs no check, repairs no summary
and prints no record bodies. It can assess a completed checkpoint too.

```bash
validate_copy() {
  node --input-type=module - "$1" "$system_root" <<'NODE'
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createTrainingLearnerState } from "@local/vibe64-training/server/learner-state";
const [copyRoot, liveRoot] = process.argv.slice(2);
const state = createTrainingLearnerState({ systemRoot: copyRoot, contentSystemRoot: liveRoot });
for (const key of await readdir(path.join(copyRoot, "editor-private/training/learners"))) {
  const identity = Buffer.from(key, "base64url").toString("utf8");
  if (Buffer.from(identity).toString("base64url") !== key) throw new Error("Noncanonical learner key; inspect the checkpoint.");
  await state.readState({ actor: { username: identity }, includeCompletion: true });
  await state.readReader({ actor: { username: identity } });
  await state.readTeacherNotes({ actor: { username: identity } });
  await state.readLearningMode({ actor: { username: identity } });
}
console.log("Reservation records and installed pins validated; no files changed.");
NODE
}
validate_copy "$stage"
```

Failure leaves the application stopped, with the checkpoint, stage and live
files preserved. Install a missing exact pinned revision through the explicit
owner workflow before retrying validation. Never substitute a newer release or
edit IDs, revisions, pins or malformed records to pass validation. Missing or
valid stale summaries remain unchanged; the next explicit reserve/resume may
reconcile them through the normal locked operation.

After successful validation, preserve the live tree and publish the candidate.
This is **two renames with a gap**, not an atomic directory exchange. Keep all
writers stopped. The quarantine destination must not already exist.

```bash
old_tree="$stage/previous-learners"
test ! -e "$old_tree"
test ! -L "$old_tree"
if test -e "$learners"; then
  mv -T -- "$learners" "$old_tree"
fi
mv -T -- "$stage/editor-private/training/learners" "$learners"
validate_copy "$system_root"
```

If interrupted after the first rename, `previous-learners` holds the original and
`stage/editor-private/training/learners` holds the candidate. Keep the service
stopped. Inspect those exact paths and revalidate before deliberately finishing
the second rename. To abandon an unpublished candidate, verify `learners` is
absent, then move `previous-learners` back to `learners`. If `learners` already
exists, stop: do not merge,
overwrite or delete either tree. A post-publication validation failure likewise
requires deliberate inspection with all copies preserved and writers stopped.

If live `learners` was already absent, restore publishes the validated candidate
without an original-tree rename; `previous-learners` remains absent. An interruption
before publication keeps the candidate in the stage and the live path absent.
Do not create empty progress to fill that gap. A symlink or non-directory live
path is refused by setup, not replaced. Backup of an absent namespace reports
no state and creates no checkpoint.

Retain the checkpoint and original according to the operator's private retention
policy. Close the maintenance shell to release its user locks. The host owner
releases activation exclusion and starts only the verified compatible application.
Copied empty lock files are safe only after all previous lock owners have stopped;
never unlink a live lock to clear contention.

This covers private learner reservation, preparation, assessment and resume state only. Off-host backups, power-loss durability and
coordinated restores of future project effects or assessments remain separate
owner responsibilities.

`progress.json` is schema version 2 only and holds no assessment submissions or
resume checkpoint: step results and receipts live in `step-progress.json` and the
last reader position in `reader.json`. A schema-version-1 record, or one carrying
an older `learning` field, is refused by validation, never converted; older
learner files are retired by the `20261022-learning-space-reset` upgrade, described in
[state-upgrades.md](state-upgrades.md) ("Learning space reset (Learning v2)").
Staged validation above reuses the original
content-aware learner validator, with state read from the staged copy and exact
pinned content read from the live installation. A valid-looking step result or
receipt that conflicts with its pinned lesson step blocks publication without
changing any records. Default state reads remain content-independent for backup inspection. Restoring
the complete learners tree preserves exact attempts, evidence references and revision
CAS. Do not selectively remove results, change a pass, replace a missing lesson
with a new version, or retry an uncertain save under a new submission identity.
The application must reread or retry the same identity after recovery. An old
checkpoint retry is supported only while it remains the current checkpoint.


The same private copy preserves ended-attempt history and the versioned empty
active summary; it never creates a replacement exercise or rebinds old practical
evidence. Missing or valid stale summaries remain recoverable only against their
retained attempt/end revision. Preserve every historical exact pin in the installed
content cache before restoring this state. A new reservation drops the
oldest ended attempts while more than 32 are retained or `progress.json` is over
128 KiB, and is never refused for space; a step result past 64 per attempt or
1 MiB of step results is refused, never pruned. A candidate supporting
these explicit writes must complete the `20261007-training-attempt-history` ledger
boundary before activation.
Learning v2 discards older learner attempt state instead of converting it: the
`20261022-learning-space-reset` upgrade retires these files (keeping
`teacher-notes.json`), and an older release refuses the newer ledger.
