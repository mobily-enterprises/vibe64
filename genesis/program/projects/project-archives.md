# Project archives

A project can be archived into a validated recovery bundle and then removed, or,
when it is a practice project, removed without an archive. Both hosts use the one
lifecycle; a host adds only the project resources it owns.

## Sources

- Main: `packages/vibe64-project/src/server/projectArchive.js`
- `packages/vibe64-project/package.json`
- `packages/vibe64-core/src/server/studioProjectContext.js`
- `packages/vibe64-project/src/server/projectArchiveBundle.js`
- `packages/vibe64-core/src/server/projectDeletion.js`
- `packages/vibe64-core/src/server/workspaceProjectRecords.js`
- `packages/vibe64-execution/src/server/archiveProgress.js`
- `packages/vibe64-core/src/server/learningSpace.js`
- `packages/vibe64-runtime/src/server/sessionStore.js`
- `tests/server/projectArchive.unit.test.js`

## Public contract

`@local/vibe64-project/server/project-archive` exports
`createProjectArchiveService({projectContext, closeProjectRuntime, runCommand?,
clock?, removePath?, hostResources?, assertArchiveHeadroom?})`. It returns
`archiveProject({slug, archiveRoot?, checkHeadroom?, beforeRemove?})`,
`removeProject({slug, beforeRemove?})`, `canRemoveProject({slug})` and
`projectExists({slug})`. `beforeRemove({slug})` is the owner's own step: it
runs under the per-slug lock after every refusal (pinned session, headroom)
and before the deletion marker, also on a resumed run, so an owner's side
effect (Learning ends the lesson attempt) never follows a refusal.

**Archive.** Under a per-slug lock, the project is refused when a session source
is pinned ("Unpin session … before deleting this project.",
`vibe64_project_pinned`), before any deletion state changes. Otherwise a deletion
marker is written on the project record and these steps run once each, recorded
both on the marker and in the bundle's `lifecycle.json`, so an interrupted
archive resumes from the failed step: `runtime-closed`, `source-archived`,
`state-archived`, `resources-archived`, `bundle-validated`, `resources-removed`,
`source-removed`, `state-removal-started` and `state-removed`. `source-removed`
first removes each active session's temporary folder (its AI's TMPDIR, outside
the namespace, with the private values its secret questions hold), as archiving
one session does; nothing in it is archived. The namespace, the runtime state
and the project's private state are removed with execution's `removeTree`
(`removePath`'s default): a session's source can hold folders a tool left
read-only (a `.jskit` folder 0550, a Go module cache), in which a plain
recursive `rm` stops half way with EACCES and the deletion could never finish.

A deletion that fails keeps why on its marker, `deletion.failure` (`{code,
message, at}`: the error's code, the first three non-empty lines of its message, at
most 500 characters, never its output (`error.result`); `deletionFailure` in core's
`projectDeletion.js`, written by `recordWorkspaceProjectDeletionFailure`), and
the held work's timing line names a failed outcome's `error {code, message}`. A
Retry, which runs the same archive again, clears it when it begins
(`beginWorkspaceProjectDeletion`). Older releases drop the field when they
rewrite the record, losing only the reason, so it needs no state upgrade. Tar
creates, lists and validates each archive with no fixed time limit
(`projectArchiveBundle.js`): a pack runs while its archive keeps growing and is stopped only once it has not grown for
5 minutes (`vibe64_archive_stalled`), within an overall bound that grows with
the bytes it handles (execution's `archiveProgress.js`). Until 15 Dec 2026 each
tar run had a fixed 120 s, and a 9.6 GB project's deletion was cut off there on
every try.

The bundle is `<archiveRoot>/<slug>/<UTC>-<slug>/` (default archive root
`<systemRoot>/project-archives`), private to the daemon (0700, files 0600). A
catalogue project's bundle is built there, where the commands that write and list
its archives run, each in a unit that has the editor's private state hidden.
Before `state-archived` is recorded, the editor copies the project's own private
state (`privateProjectRoot`: its Development Env values) into the bundle's
private part, which waits in the editor's private state, in its building area
(`<systemRoot>/editor-private/project-archives-building/<slug>/<UTC>-<slug>.private-state/<key>/`),
and the removal of the project's state removes the original. A retry before
`state-archived` copies every file again, so a copy an earlier run stopped
inside is never kept torn. Once
`state-removed` is recorded the editor finishes the bundle into
`<systemRoot>/editor-private/project-archives/<slug>/<UTC>-<slug>/`
(`privateArchiveBundles.js`), which holds finished bundles alone and which no
session, agent or Preview reads, by three whole renames, never a copy: what was
built joins the building area, its private part goes inside it as
`private-state/`, and the finished bundle joins the kept ones. A replay finds
the bundle in one place and finishes the renames left; a bundle already in the
place a rename would take is refused
(`vibe64_project_archive_private_conflict`), never merged or replaced. A
practice project's bundle stays in the archive root its caller names, without its
private state. The bundle holds:

- `source.tgz`: the project namespace, tarred with `--acls --xattrs
  --numeric-owner` from the namespace's parent. Rebuildable dependencies are
  left out: `node_modules`, `dist`, `build`, `out`, `coverage`, `vendor`,
  `.next`, `.turbo`, `.jskit/cache` and `cmake-build-*`, at the root of every
  session source (`<slug>/sessions/*/*/source/<path>` and its contents); a
  directory of that name deeper in the source is kept. The project's setup
  cache (`<slug>/setup-cache`), which Workspace setup works without, is left
  out too (`PROJECT_NAMESPACE_DISPOSABLE_PATHS`).
- `runtime-state.tgz`: the runtime root (`<systemRoot>/projects/<slug>`), without
  session Drop Zones, usage recordings and architecture caches. The
  project-wide Project Dropzone (`<runtime>/drop-zone`) and Project Backups are
  kept.
- `resource-evidence.json` and `manifest.json` (`vibe64.project-archive-bundle`,
  schema 1): each artifact's bundle-relative path, size, SHA-256 and, for the
  tarballs, entry count and listing digest.

The manifest is validated again before anything live is removed, and any change
to an artifact refuses the archive (`vibe64_project_archive_artifact_changed`).
The manifest reuses the evidence the same run produced when it created each
tarball, and that run's `bundle-validated` result serves the removal steps; only
a resumed run validates again. One uninterrupted run therefore lists and hashes
each tarball twice: once when created and once when validated.
The record goes with the runtime state, which only the steps named below follow.
Archiving a project whose record is gone returns its
completed bundle again from the newest matching `lifecycle.json`, so a replay
after the final step changes nothing: a kept bundle in the private state first,
checked in the editor's process alone (each artifact's size and digest; no
command can read it there), then one whose finish stopped after its first rename (in the
building area), finished and returned from there; then one finished where it
was built (by an editor before 1 Dec 2026, or a finish that never began), which
is validated, finished into the private state and returned from there.
Since the record goes with the runtime state, what follows it (the project's
private state, a practice namespace's empty parent and the host's `forget`)
runs again on every replay that returns a completed bundle, so an archive that
stopped between them leaves no Env values for a later project of that name.

`checkHeadroom: true` calls the host's `assertArchiveHeadroom({slug,
projectContextRoot, projectRuntimeRoot, archiveRoot})` before a fresh archive
writes its marker; a resumed archive continues, because finishing it frees the
space. Without `checkHeadroom` (the normal Delete project), nothing is asked.

**Host resources.** `hostResources` is the one host contract:
`archive(ctx)` returns artifacts written inside `ctx.bundlePath`;
`remove(ctx)` runs at `resources-removed` (with the validated `ctx.manifest`, or
`null` for `removeProject`); `forget(ctx)` runs after the runtime state is gone,
and again on each replay that finds it gone (`ctx.metadata` is then `{}`), so it
is a no-op once done;
`artifactKinds[kind]` supplies `evidence(artifact, file)` and
`validate(artifact, file)` for the host's own artifact kinds. The archiver checks
that each artifact is inside the bundle, unique and non-empty, and records its
digest. The standalone default archives nothing and accepts no other kind; an
unknown kind in a manifest refuses validation.

**Practice projects.** Inside the matching practice scope
(`projectContext.currentPracticeProjectScope()`), a `training-<hex>` slug resolves
to its learning-space namespace under `projectContext.learningSpaceRoot`
(core `learningSpace.js`: `<managedSourceRoot>/.learning` locally, or the root
a host passes), and the archive's source parent is that
namespace's parent. The practice session source root is the namespace itself, so
the learner's code is in `source.tgz` and goes with the namespace; a scope whose
session sources lie outside its namespace is refused
(`vibe64_practice_session_source_outside_namespace`) before any marker. After the
namespace goes, its empty practice directory goes too. Outside its scope a
practice slug is refused with `vibe64_practice_scope_required` (409) before any
marker is written.

A catalogue project named `training-<hex>` without a practice marker (created
before the name was reserved) is archived, resumed and replayed as a normal
project. The record decides: a record without `training` is a catalogue project;
a record with it is refused. Once the record is gone (a completed archive), the
slug's own `lifecycle.json` under the archive root admits the replay; with
neither, the slug is refused. Whether the namespace still exists does not
matter, so an archive interrupted after `source-removed` resumes. Learning
decides who may archive or remove a practice project and ends its lesson attempt
in `beforeRemove`; the archiver only checks the structure.

**Light deletion.** `removeProject` is the archive lifecycle without its archive
steps, for practice projects only: a catalogue project is refused with
`vibe64_project_not_practice` (409, "Only practice projects can be deleted
without an archive. Use Delete project instead."), so a normal project keeps
archive-only deletion. A pinned session refuses it ("Unpin session … before
deleting this practice project."). `canRemoveProject` returns the same refusals
as `{ok: false, code, reason}` and writes nothing. `projectExists` is true while a
record or any storage remains, so an interrupted removal stays listed for the
retry; a completed removal replays as `{ok: true, removed: false}`, removing
again what follows the runtime state (the private state, the empty practice
directory and the host's `forget`), in case the removal stopped among them.

There is no restore operation. The bundle is private recovery evidence, not a
portable export.

## Host resources

A host keeps its own managed databases, resource profiles and resource policy
as `hostResources`, with their tests. The test that counted namespace inspections through a test-only
`readNamespaceDisposablePaths` hook now counts the namespace tar runs. The
practice tests run inside the practice scope and pass no actor: ownership and
the end of the lesson attempt belong to Learning.
