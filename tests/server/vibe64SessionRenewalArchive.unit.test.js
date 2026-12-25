import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  pathExists
} from "@local/vibe64-core/server/core";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { checkpointRefRoot } from "@local/vibe64-execution/server";
import {
  VIBE64_SESSION_STATUS,
  createVibe64SessionStore
} from "@local/vibe64-runtime/server/sessionStore";
import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { renewalSourceStagePath, requireWorktreeGitFact } from "@local/vibe64-runtime/server/sessionWorktreeGit";
import {
  managedSessionSourceRoot,
  projectRuntimeRoot,
  sourceMetadata,
  sourcePath as sessionSourcePath,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";
import { swapFolderBeforeOpening } from "./swapBeforeOpening.js";

const execFileAsync = promisify(execFile);

async function git(cwd, args = []) {
  const result = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 1024 * 1024,
    timeout: 30_000
  });
  return String(result.stdout || "").trim();
}

async function writeProjectFile(root, relativePath, text = "") {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), {
    recursive: true
  });
  await writeFile(filePath, text, "utf8");
}

async function createGitProject(root, {
  withSubmodule = false
} = {}) {
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "vibe64@example.test"]);
  await git(root, ["config", "user.name", "Vibe64 Test"]);
  await Promise.all([
    writeProjectFile(root, ".gitignore", "node_modules/\ndist/\n"),
    writeProjectFile(root, "app.txt", "initial\n")
  ]);
  await git(root, ["add", ".gitignore", "app.txt"]);
  if (withSubmodule) {
    const submoduleRemote = path.join(path.dirname(root), "renewal-submodule.git");
    const submoduleSeed = path.join(path.dirname(root), "renewal-submodule-seed");
    await git(path.dirname(root), [
      "init",
      "--bare",
      "--initial-branch=main",
      submoduleRemote
    ]);
    await git(path.dirname(root), ["clone", submoduleRemote, submoduleSeed]);
    await git(submoduleSeed, ["config", "user.email", "vibe64@example.test"]);
    await git(submoduleSeed, ["config", "user.name", "Vibe64 Test"]);
    await writeProjectFile(submoduleSeed, "module.txt", "module initial\n");
    await git(submoduleSeed, ["add", "module.txt"]);
    await git(submoduleSeed, ["commit", "-m", "initial submodule"]);
    await git(submoduleSeed, ["push", "origin", "main"]);
    await git(root, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      submoduleRemote,
      "vendor/dependency"
    ]);
    await git(root, ["add", ".gitmodules", "vendor/dependency"]);
  }
  await git(root, ["commit", "-m", "initial"]);
  await git(root, ["branch", "-M", "main"]);
  return git(root, ["rev-parse", "--verify", "HEAD"]);
}

/** The project `createGitProject` makes, copied into `root` from `template` ({ root, commit }) instead of made again. */
async function cloneGitProject(root, template) {
  await git(path.dirname(root), ["clone", "--local", "--quiet", template.root, root]);
  await git(root, ["remote", "remove", "origin"]);
  await git(root, ["config", "user.email", "vibe64@example.test"]);
  await git(root, ["config", "user.name", "Vibe64 Test"]);
  return template.commit;
}

async function createRenewalFixture(targetRoot, {
  baseProject = null,
  connectedCopies = [],
  onRenewalArchiveCommitStep,
  renewalId = "renewal-archive-1",
  sourceSessionId = "renewal-source",
  successorSessionId = "renewal-successor",
  withSubmodule = false
} = {}) {
  const baseCommit = baseProject ? await cloneGitProject(targetRoot, baseProject) : await createGitProject(targetRoot, { withSubmodule });
  const runtimeRoot = projectRuntimeRoot(targetRoot);
  const store = createVibe64SessionStore({
    onRenewalArchiveCommitStep,
    projectContextRoot: targetRoot,
    projectRuntimeRoot: runtimeRoot,
    projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
  });
  const runtime = new Vibe64SessionRuntime({
    projectContextRoot: targetRoot,
    projectRuntimeRoot: runtimeRoot,
    projectSessionSourceRoot: managedSessionSourceRoot(targetRoot),
    store
  });
  const sourcePath = sessionSourcePath(targetRoot, sourceSessionId);
  const copyPath = (name) => path.join(path.dirname(sourcePath), "connected", name);
  await runtime.createSession({
    metadata: {
      base_branch: "main",
      base_commit: baseCommit,
      branch: `vibe64/${sourceSessionId}`,
      ...(connectedCopies.length
        ? {
            connected_copies: JSON.stringify(Object.fromEntries(connectedCopies.map((name) => [name, {
              repository: `example/${name}`, branch: "main", path: copyPath(name), baseCommit, canonicalCommit: baseCommit
            }])))
          }
        : {}),
      source_default_branch: "main",
      source_remote_url: targetRoot,
      ...sourceMetadata(targetRoot, sourceSessionId)
    },
    sessionId: sourceSessionId
  });
  await mkdir(path.dirname(sourcePath), {
    recursive: true
  });
  await git(path.dirname(sourcePath), ["clone", targetRoot, sourcePath]);
  await git(sourcePath, ["config", "user.email", "vibe64@example.test"]);
  await git(sourcePath, ["config", "user.name", "Vibe64 Test"]);
  await git(sourcePath, ["checkout", "-B", `vibe64/${sourceSessionId}`, baseCommit]);
  for (const name of connectedCopies) {
    await mkdir(path.dirname(copyPath(name)), { recursive: true });
    await git(path.dirname(copyPath(name)), ["clone", targetRoot, copyPath(name)]);
    await git(copyPath(name), ["checkout", "-B", `vibe64/${sourceSessionId}`, baseCommit]);
  }
  if (withSubmodule) {
    await git(sourcePath, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive"
    ]);
  }
  await runtime.quiesceSessionForRenewal({
    quiescedAt: "2026-08-24T01:00:30.000Z",
    renewalId,
    sourceSessionId
  });
  await runtime.store.createRenewalPendingSession({
    actorDisplayName: "Ada",
    actorId: "ada-owner",
    confirmedAt: "2026-08-24T01:01:00.000Z",
    renewalId,
    renewedFrom: sourceSessionId,
    runtimeKind: "genesis",
    sessionId: successorSessionId,
    startedAt: "2026-08-24T01:00:00.000Z"
  });
  return {
    renewalId,
    runtime,
    sourcePath,
    sourceSessionId,
    successorSessionId
  };
}

async function handoffAndFinalize(fixture) {
  await fixture.runtime.store.transitionRenewalSuccessor({
    actorDisplayName: "Ada",
    actorId: "ada-owner",
    acknowledgedAt: "2026-08-24T01:03:00.000Z",
    renewedAt: "2026-08-24T01:04:00.000Z",
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
}

async function activateSuccessor(fixture) {
  return fixture.runtime.store.activateRenewalSuccessor({
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
}

async function commitPreparedRenewal(fixture, {
  committedAt = "2026-08-24T01:06:00.000Z",
  finalizeArchive = true
} = {}) {
  const selectionPlan = await fixture.runtime.finalizeRenewalCurrentSession(fixture);
  await fixture.runtime.store.commitRenewalArchive(fixture);
  await fixture.runtime.store.commitRenewalSuccessor({
    committedAt,
    renewalId: fixture.renewalId,
    sourceSessionId: fixture.sourceSessionId,
    successorSessionId: fixture.successorSessionId
  });
  const selection = await fixture.runtime.store.commitRenewalCurrentSession(fixture);
  if (finalizeArchive) {
    await fixture.runtime.store.finalizeRenewalArchiveCommit(fixture);
  }
  return {
    selection,
    selectionPlan
  };
}

/** Every file of every archive below the project's runtime folder, as one text. */
async function archivedText(targetRoot) {
  const found = await execFileAsync("find", [projectRuntimeRoot(targetRoot), "-name", "*.tar.gz", "-type", "f"]);
  const archives = found.stdout.split("\n").filter(Boolean);
  assert.ok(archives.length > 0, "the renewal prepared an archive");
  const texts = await Promise.all(archives.map(async (archive) => (await execFileAsync("tar", ["-xzOf", archive], {
    maxBuffer: 16 * 1024 * 1024
  })).stdout));
  return texts.join("\n");
}

// First in this file: Node binds fs.cp's own file functions when a process first copies, so the swap below
// (swapBeforeOpening.js) can reach a copy made by fs.cp only before any other test here has prepared an archive.
test("a session folder swapped for a link while the renewal archive copies it puts nothing from outside the session in the archive", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.prepareSessionSourceForRenewal(fixture.sourceSessionId, { renewalId: fixture.renewalId });
    await handoffAndFinalize(fixture);
    const { artifactsRoot } = fixture.runtime.store.paths(fixture.sourceSessionId);
    const outside = path.join(path.dirname(targetRoot), "editor-private");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "editor.key"), "SECRET editor key\n");
    await mkdir(path.join(artifactsRoot, "notes"), { recursive: true });
    await writeFile(path.join(artifactsRoot, "notes", "kept.txt"), "the session's own note\n");
    await symlink("notes/kept.txt", path.join(artifactsRoot, "kept-link.txt"));
    const swapped = swapFolderBeforeOpening(t, {
      name: "notes", folder: path.join(artifactsRoot, "notes"), target: outside, aside: path.join(artifactsRoot, "notes-aside")
    });
    const failure = await fixture.runtime.store.prepareRenewalSessionArchive(fixture).then(() => null, (error) => error);
    assert.doesNotMatch(String(failure?.message), /SECRET/u);
    assert.equal(swapped(), true, String(failure?.stack || "prepared"));
    assert.doesNotMatch(await archivedText(targetRoot), /SECRET/u);
    assert.equal(await readFile(path.join(outside, "editor.key"), "utf8"), "SECRET editor key\n");
  });
});

test("renewal stages a clean source reversibly before committing removal", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await writeProjectFile(fixture.sourcePath, "saved.txt", "saved work\n");
    await git(fixture.sourcePath, ["add", "saved.txt"]);
    await git(fixture.sourcePath, ["commit", "-m", "saved work"]);
    await writeProjectFile(
      fixture.sourcePath,
      "node_modules/ignored-package/index.js",
      "ignored dependency\n"
    );

    const firstPreparation = await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    assert.equal(firstPreparation.changed, true);
    assert.equal(firstPreparation.prepared, true);
    assert.equal(firstPreparation.staged, false);
    assert.equal(await pathExists(fixture.sourcePath), true);
    assert.equal(await pathExists(firstPreparation.stagePath), false);
    assert.equal(
      (await fixture.runtime.listSessions()).some((session) => (
        session.sessionId === fixture.sourceSessionId
      )),
      true
    );
    const metadata = await fixture.runtime.store.readMetadata(fixture.sourceSessionId);
    assert.equal(metadata.source_recovery_saved, "yes");
    assert.equal(metadata.source_recovery_dirty, "no");
    assert.equal(metadata.source_recovery_bundle_artifact, "recovery/branch.bundle");

    const repeatedPreparation = await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    assert.equal(repeatedPreparation.changed, false);
    assert.equal(await pathExists(fixture.sourcePath), true);

    const firstStage = await fixture.runtime.stagePreparedSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    assert.equal(firstStage.changed, true);
    assert.equal(await pathExists(fixture.sourcePath), false);
    assert.equal(await pathExists(firstStage.stagePath), true);

    const restored = await fixture.runtime.restoreSessionSourceAfterRenewalFailure(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    assert.equal(restored.changed, true);
    assert.equal(await pathExists(fixture.sourcePath), true);
    assert.equal(await pathExists(firstStage.stagePath), false);

    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await fixture.runtime.stagePreparedSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await assert.rejects(
      () => fixture.runtime.commitRenewalSessionSourceRemoval(
        fixture.sourceSessionId,
        { renewalId: fixture.renewalId }
      ),
      { code: "vibe64_session_renewal_archive_required" }
    );
    assert.equal(await pathExists(firstStage.stagePath), true);
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    await activateSuccessor(fixture);
    assert.equal(
      (await fixture.runtime.store.listSessions())
        .some((session) => session.sessionId === fixture.successorSessionId),
      false
    );
    await assert.rejects(
      () => fixture.runtime.store.readSession(fixture.successorSessionId),
      { code: "vibe64_session_renewal_private" }
    );
    await commitPreparedRenewal(fixture);
    const committed = await fixture.runtime.commitRenewalSessionSourceRemoval(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    assert.equal(committed.changed, true);
    assert.equal(await pathExists(committed.stagePath), false);
    assert.equal((await fixture.runtime.store.readSession(fixture.sourceSessionId)).archived, true);
    assert.equal((await fixture.runtime.store.readSession(fixture.successorSessionId)).status, VIBE64_SESSION_STATUS.ACTIVE);
    assert.equal((await fixture.runtime.commitRenewalSessionSourceRemoval(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    )).changed, false);
  });
});

test("renewal stages the connected copies with the source, restores them on failure and removes them and the temporary folder once committed", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot, { connectedCopies: ["library", "tools"] });
    const options = { renewalId: fixture.renewalId };
    const connectedRoot = path.join(path.dirname(fixture.sourcePath), "connected");
    const stagedRoot = `${connectedRoot}.renewal-${fixture.renewalId}`;
    const libraryHead = await git(path.join(connectedRoot, "library"), ["rev-parse", "HEAD"]);

    // A copy with unsaved work refuses renewal, like the session's own source.
    await writeProjectFile(path.join(connectedRoot, "library"), "notes.md", "unsaved\n");
    await assert.rejects(
      () => fixture.runtime.prepareSessionSourceForRenewal(fixture.sourceSessionId, options),
      (error) => error.code === "vibe64_session_renewal_source_dirty" && /library has unsaved work/u.test(error.message)
    );
    await rm(path.join(connectedRoot, "library", "notes.md"));

    await fixture.runtime.prepareSessionSourceForRenewal(fixture.sourceSessionId, options);
    const recovery = JSON.parse((await fixture.runtime.store.readMetadata(fixture.sourceSessionId)).connected_copies_recovery);
    assert.deepEqual(Object.keys(recovery).sort(), ["library", "tools"]);
    assert.equal(recovery.library.head, libraryHead);

    await fixture.runtime.stagePreparedSessionSourceForRenewal(fixture.sourceSessionId, options);
    assert.equal(await pathExists(connectedRoot), false);
    assert.equal(await git(path.join(stagedRoot, "library"), ["rev-parse", "HEAD"]), libraryHead);

    await fixture.runtime.restoreSessionSourceAfterRenewalFailure(fixture.sourceSessionId, options);
    assert.equal(await pathExists(stagedRoot), false);
    assert.equal(await git(path.join(connectedRoot, "library"), ["rev-parse", "HEAD"]), libraryHead);
    assert.equal(await pathExists(path.join(connectedRoot, "tools", ".git")), true);

    await fixture.runtime.prepareSessionSourceForRenewal(fixture.sourceSessionId, options);
    // Work that reaches a copy, or the source, after their recovery was saved refuses the stage, and nothing moves: the
    // commit would delete what no recovery holds.
    const library = path.join(connectedRoot, "library");
    const stageRefused = async (code, pattern) => {
      await assert.rejects(
        () => fixture.runtime.stagePreparedSessionSourceForRenewal(fixture.sourceSessionId, options),
        (error) => error.code === code && pattern.test(error.message)
      );
      assert.equal(await pathExists(fixture.sourcePath), true);
      assert.equal(await pathExists(stagedRoot), false);
    };
    await writeProjectFile(library, "late.md", "written after the recovery\n");
    await stageRefused("vibe64_session_renewal_source_proof_dirty", /library has unsaved work/u);
    assert.equal(await readFile(path.join(library, "late.md"), "utf8"), "written after the recovery\n");
    await git(library, ["add", "late.md"]);
    await git(library, ["-c", "user.email=vibe64@example.test", "-c", "user.name=Vibe64 Test", "commit", "-m", "late"]);
    await stageRefused("vibe64_session_renewal_recovery_commit_mismatch", /library changed since its recovery was saved/u);
    await git(library, ["reset", "--hard", libraryHead]);
    await writeProjectFile(fixture.sourcePath, "late.md", "written after the recovery\n");
    await stageRefused("vibe64_session_renewal_source_proof_dirty", /exact clean source/u);
    await rm(path.join(fixture.sourcePath, "late.md"));
    await fixture.runtime.stagePreparedSessionSourceForRenewal(fixture.sourceSessionId, options);
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    await activateSuccessor(fixture);
    await commitPreparedRenewal(fixture);
    // A staged copy that changed since is kept, with the source, until it matches its recovery again.
    await writeProjectFile(path.join(stagedRoot, "library"), "late.md", "written in the stage\n");
    await assert.rejects(
      () => fixture.runtime.commitRenewalSessionSourceRemoval(fixture.sourceSessionId, options),
      (error) => error.code === "vibe64_session_renewal_source_proof_dirty" && /library has unsaved work/u.test(error.message)
    );
    assert.equal(await readFile(path.join(stagedRoot, "library", "late.md"), "utf8"), "written in the stage\n");
    assert.equal(await pathExists(renewalSourceStagePath(
      await fixture.runtime.store.readSession(fixture.sourceSessionId), fixture.renewalId
    )), true);
    await rm(path.join(stagedRoot, "library", "late.md"));
    // The predecessor's throwaway files end with it.
    const temp = sessionTempPath(fixture.sourcePath);
    try {
      await writeProjectFile(temp, "throwaway.txt", "test output\n");
      // A value a secret question holds: 0600 in a 0700 folder. The successor asks again if it needs it.
      await mkdir(path.join(temp, "secrets"), { mode: 0o700 });
      await writeFile(path.join(temp, "secrets", "API_TOKEN"), "value\n", { mode: 0o600 });
      await fixture.runtime.commitRenewalSessionSourceRemoval(fixture.sourceSessionId, options);
      assert.equal(await pathExists(stagedRoot), false);
      assert.equal(await pathExists(connectedRoot), false);
      assert.equal(await pathExists(path.dirname(fixture.sourcePath)), false);
      assert.equal(await pathExists(temp), false);
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  });
});

test("renewal preparation that finds the source's recovery already saved still reports a connected copy's failed checkpoint backup", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot, { connectedCopies: ["library"] });
    const options = { renewalId: fixture.renewalId };
    assert.equal((await fixture.runtime.prepareSessionSourceForRenewal(fixture.sourceSessionId, options)).changed, true);
    // The copy now has a turn checkpoint, which Project Backups cannot take.
    const library = path.join(path.dirname(fixture.sourcePath), "connected", "library");
    await git(library, ["update-ref", `${checkpointRefRoot(fixture.sourceSessionId)}/turn-1`, "HEAD"]);
    const { projectBackupsRoot } = fixture.runtime.store.paths();
    await rm(projectBackupsRoot, { force: true, recursive: true });
    await writeFile(projectBackupsRoot, "not a folder\n");
    const repeated = await fixture.runtime.prepareSessionSourceForRenewal(fixture.sourceSessionId, options);
    assert.equal(repeated.changed, false);
    assert.deepEqual(repeated.checkpointBackupFailures?.map(({ repository }) => repository), ["library"]);
    assert.ok(repeated.checkpointBackupFailures[0].error);
  });
});

test("renewal source preparation rejects dirty work and corrupt recovery evidence", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const dirtyProjectRoot = path.join(targetRoot, "dirty-project");
    const cleanProjectRoot = path.join(targetRoot, "clean-project");
    await Promise.all([
      mkdir(dirtyProjectRoot, { recursive: true }),
      mkdir(cleanProjectRoot, { recursive: true })
    ]);
    const dirtyFixture = await createRenewalFixture(dirtyProjectRoot, {
      renewalId: "renewal-dirty",
      sourceSessionId: "dirty-source",
      successorSessionId: "dirty-successor"
    });
    await writeProjectFile(dirtyFixture.sourcePath, "unsaved.txt", "not saved\n");
    await assert.rejects(
      () => dirtyFixture.runtime.prepareSessionSourceForRenewal(
        dirtyFixture.sourceSessionId,
        { renewalId: dirtyFixture.renewalId }
      ),
      { code: "vibe64_session_renewal_source_dirty" }
    );
    assert.equal(await pathExists(dirtyFixture.sourcePath), true);
    assert.equal(await pathExists(renewalSourceStagePath(
      await dirtyFixture.runtime.store.readSession(dirtyFixture.sourceSessionId),
      dirtyFixture.renewalId
    )), false);

    const cleanFixture = await createRenewalFixture(cleanProjectRoot, {
      renewalId: "renewal-corrupt",
      sourceSessionId: "corrupt-source",
      successorSessionId: "corrupt-successor"
    });
    await writeProjectFile(cleanFixture.sourcePath, "saved.txt", "saved\n");
    await git(cleanFixture.sourcePath, ["add", "saved.txt"]);
    await git(cleanFixture.sourcePath, ["commit", "-m", "saved"]);
    const stage = await cleanFixture.runtime.prepareSessionSourceForRenewal(
      cleanFixture.sourceSessionId,
      { renewalId: cleanFixture.renewalId }
    );
    const session = await cleanFixture.runtime.store.readSession(cleanFixture.sourceSessionId);
    await writeFile(
      path.join(session.artifactsRoot, "recovery/branch.bundle"),
      "not a git bundle",
      "utf8"
    );
    await assert.rejects(
      () => cleanFixture.runtime.prepareSessionSourceForRenewal(
        cleanFixture.sourceSessionId,
        { renewalId: cleanFixture.renewalId }
      ),
      { code: "vibe64_session_renewal_recovery_invalid" }
    );
    assert.equal(await pathExists(stage.stagePath), false);
    assert.equal(await pathExists(cleanFixture.sourcePath), true);
    await assert.rejects(
      () => cleanFixture.runtime.stagePreparedSessionSourceForRenewal(
        cleanFixture.sourceSessionId,
        { renewalId: cleanFixture.renewalId }
      ),
      { code: "vibe64_session_renewal_recovery_invalid" }
    );
    assert.equal(await pathExists(stage.stagePath), false);
    assert.equal(await pathExists(cleanFixture.sourcePath), true);
  });
});

test("renewal source proof rejects dirty submodules even when repository config hides them", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot, {
      renewalId: "renewal-dirty-submodule",
      sourceSessionId: "submodule-source",
      successorSessionId: "submodule-successor",
      withSubmodule: true
    });
    await git(fixture.sourcePath, ["config", "status.ignoreSubmodules", "all"]);
    await writeProjectFile(
      fixture.sourcePath,
      "node_modules/ignored-package/index.js",
      "ignored dependency\n"
    );
    await writeProjectFile(
      fixture.sourcePath,
      "vendor/dependency/module.txt",
      "dirty tracked submodule\n"
    );

    await assert.rejects(
      () => fixture.runtime.prepareSessionSourceForRenewal(
        fixture.sourceSessionId,
        { renewalId: fixture.renewalId }
      ),
      { code: "vibe64_session_renewal_source_dirty" }
    );
    assert.equal(await pathExists(fixture.sourcePath), true);
    assert.equal(await pathExists(renewalSourceStagePath(
      await fixture.runtime.store.readSession(fixture.sourceSessionId),
      fixture.renewalId
    )), false);
  });
});

test("renewal source proof rejects tracked changes hidden by assume-unchanged", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot, {
      renewalId: "renewal-assume-unchanged",
      sourceSessionId: "assume-unchanged-source",
      successorSessionId: "assume-unchanged-successor"
    });
    await git(fixture.sourcePath, [
      "update-index",
      "--assume-unchanged",
      "app.txt"
    ]);
    await writeProjectFile(
      fixture.sourcePath,
      "app.txt",
      "tracked work hidden from ordinary status\n"
    );
    assert.equal(await git(fixture.sourcePath, ["status", "--porcelain=v1"]), "");

    await assert.rejects(
      () => fixture.runtime.prepareSessionSourceForRenewal(
        fixture.sourceSessionId,
        { renewalId: fixture.renewalId }
      ),
      { code: "vibe64_session_renewal_source_dirty" }
    );
    assert.equal(await pathExists(fixture.sourcePath), true);
    assert.equal(await pathExists(renewalSourceStagePath(
      await fixture.runtime.store.readSession(fixture.sourceSessionId),
      fixture.renewalId
    )), false);
  });
});

test("renewal source proof rejects tracked changes hidden by skip-worktree", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot, {
      renewalId: "renewal-skip-worktree",
      sourceSessionId: "skip-worktree-source",
      successorSessionId: "skip-worktree-successor"
    });
    await git(fixture.sourcePath, [
      "update-index",
      "--skip-worktree",
      "app.txt"
    ]);
    await writeProjectFile(
      fixture.sourcePath,
      "app.txt",
      "tracked work hidden from ordinary status\n"
    );
    assert.equal(await git(fixture.sourcePath, ["status", "--porcelain=v1"]), "");

    await assert.rejects(
      () => fixture.runtime.prepareSessionSourceForRenewal(
        fixture.sourceSessionId,
        { renewalId: fixture.renewalId }
      ),
      { code: "vibe64_session_renewal_source_dirty" }
    );
    assert.equal(await pathExists(fixture.sourcePath), true);
    assert.equal(await pathExists(renewalSourceStagePath(
      await fixture.runtime.store.readSession(fixture.sourceSessionId),
      fixture.renewalId
    )), false);
  });
});

test("renewal source cleanup resumes an exact partially deleted tombstone", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    const prepared = await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await fixture.runtime.stagePreparedSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    await activateSuccessor(fixture);
    await commitPreparedRenewal(fixture);

    const deletionPath = `${prepared.stagePath}.deleting`;
    const unrelatedPath = `${prepared.stagePath}.unrelated`;
    await rename(prepared.stagePath, deletionPath);
    await Promise.all([
      rm(path.join(deletionPath, ".git"), { force: true, recursive: true }),
      writeProjectFile(unrelatedPath, "keep.txt", "keep\n")
    ]);

    const resumed = await fixture.runtime.commitRenewalSessionSourceRemoval(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    assert.equal(resumed.changed, true);
    assert.equal(resumed.deletionPath, deletionPath);
    assert.equal(await pathExists(deletionPath), false);
    assert.equal(await pathExists(unrelatedPath), true);
    assert.equal((await fixture.runtime.commitRenewalSessionSourceRemoval(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    )).changed, false);
  });
});

test("renewal completion selects the successor only when the archived predecessor was selected", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.store.updateCurrentSession(fixture.sourceSessionId);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    assert.equal(
      (await fixture.runtime.store.readCurrentSession()).sessionId,
      fixture.sourceSessionId
    );
    assert.deepEqual(
      await fixture.runtime.store.listSessionSummaries({ statusGroup: "archived" }),
      []
    );
    await activateSuccessor(fixture);

    const prepared = await fixture.runtime.finalizeRenewalCurrentSession(fixture);
    assert.equal(prepared.changed, false);
    assert.equal(prepared.selectedBeforeArchive, fixture.sourceSessionId);
    assert.equal(prepared.sessionId, fixture.sourceSessionId);
    assert.equal(prepared.successorWillBeSelected, true);
    assert.equal(
      (await fixture.runtime.store.readCurrentSession()).sessionId,
      fixture.sourceSessionId
    );

    const { selection: completed } = await commitPreparedRenewal(fixture);
    assert.equal(completed.changed, true);
    assert.equal(completed.selectedBeforeArchive, fixture.sourceSessionId);
    assert.equal(completed.sessionId, fixture.successorSessionId);
    assert.equal(
      (await fixture.runtime.store.readCurrentSession()).sessionId,
      fixture.successorSessionId
    );

    const repeated = await fixture.runtime.store.commitRenewalCurrentSession(fixture);
    assert.equal(repeated.changed, false);
    assert.equal(repeated.sessionId, fixture.successorSessionId);
  });
});

test("renewal completion never overwrites a selection made outside its exact archive transaction", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.store.createSession({
      runtimeKind: "genesis",
      sessionId: "other-session"
    });
    await fixture.runtime.store.updateCurrentSession(fixture.sourceSessionId);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    await activateSuccessor(fixture);
    await fixture.runtime.store.updateCurrentSession("other-session");

    const prepared = await fixture.runtime.finalizeRenewalCurrentSession(fixture);
    assert.equal(prepared.changed, false);
    assert.equal(prepared.selectedBeforeArchive, fixture.sourceSessionId);
    assert.equal(prepared.sessionId, "other-session");
    assert.equal(prepared.successorWillBeSelected, false);

    const { selection: completed } = await commitPreparedRenewal(fixture);
    assert.equal(completed.changed, false);
    assert.equal(completed.sessionId, "other-session");
    assert.equal(
      (await fixture.runtime.store.readCurrentSession()).sessionId,
      "other-session"
    );
  });
});

test("renewal completion preserves no-selection intent captured by the archive", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    await activateSuccessor(fixture);

    const prepared = await fixture.runtime.finalizeRenewalCurrentSession(fixture);
    assert.equal(prepared.changed, false);
    assert.equal(prepared.selectedBeforeArchive, "none");
    assert.equal(prepared.sessionId, "");
    assert.equal(prepared.successorWillBeSelected, false);

    const { selection: completed } = await commitPreparedRenewal(fixture);
    assert.equal(completed.changed, false);
    assert.equal(completed.sessionId, "");
    assert.equal(await fixture.runtime.store.readCurrentSession(), null);
  });
});

test("failed pre-commit renewal preparation stays private and restores without changing selection", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.store.updateCurrentSession(fixture.sourceSessionId);
    const stage = await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    const detached = await fixture.runtime.store.detachRenewedSessionForArchive(fixture);
    assert.equal(detached.detached, false);
    assert.equal(detached.prepared, true);
    assert.equal(await pathExists(fixture.runtime.store.paths(fixture.sourceSessionId).manifestPath), true);
    assert.equal(
      (await fixture.runtime.store.readCurrentSession()).sessionId,
      fixture.sourceSessionId
    );
    assert.deepEqual(
      await fixture.runtime.store.listSessionSummaries({ statusGroup: "archived" }),
      []
    );

    await assert.rejects(
      () => fixture.runtime.store.restoreRenewalClosingSession({
        ...fixture,
        renewalId: "another-renewal"
      }),
      { code: "vibe64_session_renewal_archive_status_invalid" }
    );
    const restored = await fixture.runtime.store.restoreRenewalClosingSession(fixture);
    assert.equal(restored.restored, true);
    assert.equal(restored.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal(
      (await fixture.runtime.store.readSessionForRenewal(fixture.sourceSessionId)).status,
      VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
    );
    assert.equal((await fixture.runtime.store.readCurrentSession()).sessionId, fixture.sourceSessionId);
    await fixture.runtime.restoreSessionSourceAfterRenewalFailure(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await fixture.runtime.restoreSessionAfterRenewalCancellation(fixture);
    assert.equal(await pathExists(fixture.sourcePath), true);
    assert.equal(await pathExists(stage.stagePath), false);
  });
});

test("renewal rollback accepts a failure before archive detachment records its selection marker", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.store.updateCurrentSession(fixture.sourceSessionId);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    assert.equal(
      (await fixture.runtime.store.readSessionForRenewal(fixture.sourceSessionId))
        .metadata.renewal_selected_before_archive,
      undefined
    );

    const restored = await fixture.runtime.store.restoreRenewalClosingSession(fixture);
    assert.equal(restored.restored, false);
    assert.equal(restored.selectedBeforeArchive, "none");
    assert.equal(restored.status, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
    assert.equal((await fixture.runtime.store.readCurrentSession()).sessionId, fixture.sourceSessionId);
    await fixture.runtime.restoreSessionSourceAfterRenewalFailure(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await fixture.runtime.restoreSessionAfterRenewalCancellation(fixture);
    assert.equal(await pathExists(fixture.sourcePath), true);
  });
});

test("renewal restoration never overwrites another selection or a published archive", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.store.createSession({
      runtimeKind: "genesis",
      sessionId: "other-session"
    });
    await fixture.runtime.store.updateCurrentSession("other-session");
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    await fixture.runtime.store.detachRenewedSessionForArchive(fixture);
    await fixture.runtime.store.restoreRenewalClosingSession(fixture);
    assert.equal((await fixture.runtime.store.readCurrentSession()).sessionId, "other-session");

    await fixture.runtime.restoreSessionSourceAfterRenewalFailure(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await fixture.runtime.restoreSessionAfterRenewalCancellation(fixture);
    await fixture.runtime.quiesceSessionForRenewal(fixture);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await fixture.runtime.store.transitionRenewalSuccessor({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      acknowledgedAt: "2026-08-24T01:03:00.000Z",
      renewalId: fixture.renewalId,
      sourceSessionId: fixture.sourceSessionId,
      successorSessionId: fixture.successorSessionId
    });
    await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    await fixture.runtime.store.activateRenewalSuccessor(fixture);
    await fixture.runtime.finalizeRenewalCurrentSession(fixture);
    await fixture.runtime.store.commitRenewalArchive(fixture);
    assert.equal((await fixture.runtime.store.readCurrentSession()).sessionId, "other-session");
    await assert.rejects(
      () => fixture.runtime.store.restoreRenewalClosingSession(fixture),
      { code: "vibe64_session_renewal_archive_published" }
    );
    await fixture.runtime.store.finalizeRenewalArchiveCommit(fixture);
  });
});

test("ordinary archiving refuses to bypass the renewal archive transaction", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    assert.deepEqual(
      await fixture.runtime.store.listSessionSummaries({ statusGroup: "archived" }),
      []
    );
    await assert.rejects(
      () => fixture.runtime.store.publishSessionArchive(fixture.sourceSessionId),
      { code: "vibe64_session_renewal_quiesced" }
    );
    assert.equal(await pathExists(fixture.runtime.store.paths(fixture.sourceSessionId).manifestPath), true);
  });
});

test("renewal archive retries clean only exact crash-owned packing paths", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const fixture = await createRenewalFixture(targetRoot);
    const archiveRoot = fixture.runtime.store.paths().archivedSessionsRoot;
    const buildRoot = path.join(
      archiveRoot,
      ".renewals",
      ".building",
      fixture.sourceSessionId
    );
    const unrelatedBuildRoot = path.join(
      archiveRoot,
      ".renewals",
      ".building",
      "another-session"
    );
    await Promise.all([
      writeProjectFile(buildRoot, "interrupted.tmp", "stale"),
      writeProjectFile(unrelatedBuildRoot, "keep.tmp", "keep")
    ]);
    await fixture.runtime.prepareSessionSourceForRenewal(
      fixture.sourceSessionId,
      { renewalId: fixture.renewalId }
    );
    await handoffAndFinalize(fixture);
    const prepared = await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
    assert.equal(await pathExists(buildRoot), false);
    assert.equal(await pathExists(path.join(unrelatedBuildRoot, "keep.tmp")), true);

    const publishingRoot = path.join(
      archiveRoot,
      ".renewals",
      ".publishing",
      fixture.sourceSessionId
    );
    const unrelatedPublishingRoot = path.join(
      archiveRoot,
      ".renewals",
      ".publishing",
      "another-session"
    );
    await Promise.all([
      writeProjectFile(publishingRoot, "interrupted.tmp", "stale"),
      writeProjectFile(unrelatedPublishingRoot, "keep.tmp", "keep")
    ]);
    const finalArchivePath = path.join(
      archiveRoot,
      `${fixture.sourceSessionId}.tar.gz`
    );
    await mkdir(path.dirname(finalArchivePath), { recursive: true });
    await copyFile(prepared.archivePath, finalArchivePath);
    await activateSuccessor(fixture);

    const committed = await fixture.runtime.store.commitRenewalArchive(fixture);

    assert.equal(committed.sessionId, fixture.sourceSessionId);
    assert.equal(await pathExists(publishingRoot), false);
    assert.equal(
      await pathExists(path.join(unrelatedPublishingRoot, "keep.tmp")),
      true
    );
    assert.equal(await pathExists(finalArchivePath), true);
    assert.equal(
      await pathExists(path.join(
        archiveRoot,
        `${fixture.sourceSessionId}.json`
      )),
      true
    );
  });
});

test("renewal archive publication resumes after every closing-tree write boundary", async (t) => {
  const metadataNames = [
    "renewal_acknowledged_at",
    "renewal_actor_display_name",
    "renewal_actor_id",
    "renewal_archived_at",
    "renewal_confirmed_at",
    "renewal_handover_delivered_at",
    "renewal_id",
    "renewal_started_at",
    "renewal_successor_created_at",
    "renewed_at",
    "renewed_to",
    "renewal_selected_before_archive"
  ];
  const scenarios = [
    { name: "closing rename", step: "closing-renamed" },
    ...metadataNames.map((metadataName) => ({
      metadataName,
      name: `${metadataName} write`,
      step: "closing-metadata-written"
    })),
    { name: "archived status write", step: "closing-status-written" }
  ];
  // Every scenario starts from the same committed project: made once, then cloned into each scenario's own root.
  const templateRoot = await mkdtemp(path.join(tmpdir(), "vibe64-renewal-template-"));
  t.after(() => rm(templateRoot, { force: true, recursive: true }));
  const baseProject = { root: templateRoot, commit: await createGitProject(templateRoot) };
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        let interrupted = false;
        const fixture = await createRenewalFixture(targetRoot, {
          baseProject,
          onRenewalArchiveCommitStep(input = {}) {
            if (
              !interrupted &&
              input.step === scenario.step &&
              (!scenario.metadataName || input.metadataName === scenario.metadataName)
            ) {
              interrupted = true;
              const error = new Error(`Interrupted after ${scenario.name}`);
              error.code = "simulated_renewal_archive_commit_interruption";
              throw error;
            }
          }
        });
        await fixture.runtime.store.updateCurrentSession(fixture.sourceSessionId);
        await fixture.runtime.prepareSessionSourceForRenewal(
          fixture.sourceSessionId,
          { renewalId: fixture.renewalId }
        );
        await handoffAndFinalize(fixture);
        await fixture.runtime.store.prepareRenewalSessionArchive(fixture);
        await activateSuccessor(fixture);
        await fixture.runtime.finalizeRenewalCurrentSession(fixture);

        await assert.rejects(
          () => fixture.runtime.store.commitRenewalArchive(fixture),
          { code: "simulated_renewal_archive_commit_interruption" }
        );
        assert.equal(interrupted, true);
        const interruptedPredecessor = await fixture.runtime.store.readSessionForRenewal(
          fixture.sourceSessionId
        );
        assert.equal(
          interruptedPredecessor.status,
          scenario.step === "closing-status-written"
            ? VIBE64_SESSION_STATUS.ARCHIVED
            : VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
        );
        const sourcePaths = fixture.runtime.store.paths(fixture.sourceSessionId);
        const closingRoot = path.join(
          sourcePaths.closingSessionsRoot,
          fixture.sourceSessionId
        );
        assert.equal(await pathExists(sourcePaths.manifestPath), false);
        assert.equal(await pathExists(path.join(closingRoot, "session.json")), true);

        const committed = await commitPreparedRenewal(fixture);
        assert.equal(committed.selection.sessionId, fixture.successorSessionId);
        assert.equal(
          (await fixture.runtime.store.readSessionForRenewal(
            fixture.sourceSessionId
          )).archived,
          true
        );
        assert.equal(
          (await fixture.runtime.store.readCurrentSession()).sessionId,
          fixture.successorSessionId
        );
        assert.equal(await pathExists(closingRoot), false);
        assert.equal(await pathExists(path.join(
          sourcePaths.archivedSessionsRoot,
          ".renewals",
          fixture.sourceSessionId
        )), false);
        assert.equal(await pathExists(path.join(
          sourcePaths.archivedSessionsRoot,
          ".renewals",
          ".publishing",
          fixture.sourceSessionId
        )), false);
      });
    });
  }
});

test("a git fact renewal could not read is a retryable refusal, never an empty fact that reads as a changed commit", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "vibe64-renewal-git-fact-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await assert.rejects(requireWorktreeGitFact(folder, ["rev-parse", "--verify", "HEAD"], "commit"), (error) => (
    error.code === "vibe64_worktree_git_fact_unreadable" &&
    error.retryable === true &&
    error.statusCode === 409 &&
    error.message === "Vibe64 could not read the repository's commit just now. Nothing was changed; try again."
  ));
});
