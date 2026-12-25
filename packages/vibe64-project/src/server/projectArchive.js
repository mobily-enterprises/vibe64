import {
  chmod,
  mkdir,
  readdir,
  rmdir
} from "node:fs/promises";
import path from "node:path";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { removeSessionTempFolder } from "@local/vibe64-runtime/server/sessionTempFolder";
import {
  assertProjectDirectoryUsable,
  normalizeProjectSlug,
  resolveProjectContextRoot
} from "@local/vibe64-core/server/studioProjectContext";
import { pathExists, pathInsideOrEqual } from "@local/vibe64-core/server/core";
import { deletionFailure } from "@local/vibe64-core/server/projectDeletion";
// Practice project slugs (the learning space). Outside its practice scope such
// a slug resolves to catalogue paths while its record is shared, so the
// archiver refuses it before writing any deletion marker.
import { PRACTICE_SLUG_PATTERN } from "@local/vibe64-core/server/learningSpace";
import { PROJECT_SETUP_CACHE_FOLDER } from "@local/vibe64-core/server/sessionSourcePath";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import {
  createBundleManifest,
  createTarArchive,
  PROJECT_ARCHIVE_LIFECYCLE,
  PROJECT_ARCHIVE_LIFECYCLE_KIND,
  PROJECT_ARCHIVE_MANIFEST,
  PROJECT_ARCHIVE_SCHEMA_VERSION,
  PROJECT_NAMESPACE_ARCHIVE,
  PROJECT_RESOURCE_EVIDENCE,
  PROJECT_RESOURCE_EVIDENCE_KIND,
  PROJECT_STATE_ARCHIVE,
  readArchiveLifecycle,
  readJsonIfExists,
  resourceEvidenceForArtifacts,
  utcTimestamp,
  validateBundleManifest,
  validateTarArchive,
  writeArchiveLifecycle,
  writeJsonAtomic
} from "./projectArchiveBundle.js";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { sanitizeLogText } from "@local/vibe64-core/server/logging";
import { withCrucialOperation } from "@local/vibe64-core/server/plannedRestart";
import { privateProjectRoot } from "@local/vibe64-core/server/privateStores";
import {
  buildingArchiveRoot,
  finishBundleIntoPrivateState,
  finishedLifecycle,
  isPrivatePart,
  keepPrivateProjectState,
  PROJECT_ARCHIVE_ROOT,
  privateArchiveRoot
} from "./privateArchiveBundles.js";

/** @typedef {import("@local/vibe64-core/server/types").StudioProjectContext} StudioProjectContext */

// readable-check: allow no-process-state - per-process: orders this process's archive and removal of one project, one after another
const projectDeletionLocks = new Map();
const SESSION_SOURCE_DISPOSABLE_PATHS = Object.freeze([
  ".jskit/cache",
  ".next",
  ".turbo",
  "build",
  "cmake-build-*",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "vendor"
]);
// Rebuildable output at the root of every session source in the namespace, and the project's setup cache, which
// Workspace setup works without.
const PROJECT_NAMESPACE_DISPOSABLE_PATHS = Object.freeze([
  ...SESSION_SOURCE_DISPOSABLE_PATHS.map((entry) => `sessions/*/*/source/${entry}`),
  PROJECT_SETUP_CACHE_FOLDER
]);
const NO_HOST_RESOURCES = Object.freeze({
  archive: async () => [],
  remove: async () => {},
  artifactKinds: Object.freeze({})
});

/** Without a storage reserve to keep, every archive has headroom. */
async function assumeArchiveHeadroom() {}

/**
 * The project archive lifecycle shared by every host. A host with project
 * resources of its own (managed databases, resource profiles) supplies them
 * as hostResources:
 *   archive(ctx) -> artifacts written inside ctx.bundlePath,
 *   remove(ctx) after the bundle is validated (ctx.manifest is null for removeProject),
 *   forget(ctx) after the project's runtime state is gone, and again on each replay that finds it gone (ctx.metadata
 *     is then {}), so it must be a no-op once done,
 *   artifactKinds[kind] = { evidence(artifact, file), validate(artifact, file) }.
 * @param {object} dependencies
 * @param {(request: { archiveRoot: string, projectContextRoot: string, projectRuntimeRoot: string, slug: string }) => Promise<unknown>} [dependencies.assertArchiveHeadroom]
 * @param {(request: { slug: string, reason: string }) => Promise<object>} dependencies.closeProjectRuntime
 * @param {() => Date} [dependencies.clock]
 * @param {typeof NO_HOST_RESOURCES} [dependencies.hostResources]
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [dependencies.logger]
 *   hears a deletion failure whose reason could not be kept with the project
 * @param {StudioProjectContext} dependencies.projectContext
 * @param {typeof removeTree} [dependencies.removePath]
 *   removes the namespace, which holds every session's source, and the runtime state: trees a tool may have left
 *   read-only, which a plain recursive rm stops half way in
 * @param {typeof runVibe64Command} [dependencies.runCommand]
 * @param {{ now: () => number, setInterval: typeof setInterval, clearInterval: typeof clearInterval }} [dependencies.timers]
 *   what watches a pack's archive grow (runWhileGrowing); real timers unless a test drives them
 */
function createProjectArchiveService({
  assertArchiveHeadroom = assumeArchiveHeadroom,
  closeProjectRuntime,
  clock = () => new Date(),
  hostResources = NO_HOST_RESOURCES,
  logger = silentLogger,
  projectContext,
  removePath = removeTree,
  runCommand = runVibe64Command,
  timers = { now: Date.now, setInterval, clearInterval }
}) {
  const resources = { ...NO_HOST_RESOURCES, ...hostResources };
  const systemRoot = path.resolve(projectContext.systemRoot);
  // Where a catalogue project's bundle is built; once finished it is kept in the editor's private state
  // (privateArchiveBundles.js). A practice project's bundle stays in the archive root its caller names.
  const defaultArchiveRoot = path.join(systemRoot, PROJECT_ARCHIVE_ROOT);
  const keptArchiveRoot = privateArchiveRoot(systemRoot);
  const finishingArchiveRoot = buildingArchiveRoot(systemRoot);

  function readPinnedSessionId({ projectContextRoot, projectRuntimeRoot, slug }) {
    return createVibe64SessionStore({
      projectContextRoot,
      projectRuntimeRoot,
      projectSessionSourceRoot: projectContext.projectSessionSourceRootForSlug(slug)
    }).readPinnedSessionId();
  }

  /**
   * The namespace of a slug: the catalogue's, or inside the matching practice
   * scope the learning-space one. Everything else is refused before any write.
   */
  async function projectNamespace(slug, options = {}) {
    const { archiveRoot = defaultArchiveRoot } = options;
    const scope = projectContext.currentPracticeProjectScope();
    if (scope?.slug === slug) {
      const learningSpaceRoot = projectContext.learningSpaceRoot ? path.resolve(projectContext.learningSpaceRoot) : "";
      const projectContextRoot = path.resolve(scope.targetRoot);
      if (!PRACTICE_SLUG_PATTERN.test(slug) || !learningSpaceRoot ||
          projectContextRoot === learningSpaceRoot || !pathInsideOrEqual(learningSpaceRoot, projectContextRoot)) {
        throw practiceScopeRequired(slug);
      }
      // The archive holds and removes only the namespace, so the learner's
      // session sources must live inside it (one layout on both hosts).
      if (!pathInsideOrEqual(projectContextRoot, path.resolve(projectContext.projectSessionSourceRootForSlug(slug)))) {
        throw Object.assign(
          new Error(
            `Practice project ${slug} keeps its session sources outside its namespace; inspect it before retrying.`
          ),
          {
            code: "vibe64_practice_session_source_outside_namespace"
          }
        );
      }
      return { practice: true, projectContextRoot };
    }
    const projectsRoot = path.resolve(String(projectContext.projectsRoot || "/"));
    const projectContextRoot = resolveProjectContextRoot({ projectsRoot, slug });
    if (PRACTICE_SLUG_PATTERN.test(slug) && (!projectContext.projectsRoot ||
        !await catalogueProjectNamedLikePractice({ archiveRoot, slug }))) {
      throw practiceScopeRequired(slug);
    }
    if (!projectContext.projectsRoot || !pathInsideOrEqual(projectsRoot, projectContextRoot)) {
      throw new AppError(409, "Project folder must be inside the Vibe64 projects root.", { code: "vibe64_project_outside_projects_root" });
    }
    return { practice: false, projectContextRoot };
  }

  /**
   * A catalogue project named like a practice project (created before the
   * name was reserved) is still archived, resumed and replayed; a practice
   * record never is. The record decides; once it is gone (a completed
   * archive), the catalogue's own lifecycle journal for the slug does.
   */
  async function catalogueProjectNamedLikePractice({ archiveRoot, slug }) {
    const { metadata = {} } = await projectContext.readWorkspaceProjectState({ slug });
    if (Object.keys(metadata).length) return !metadata.training;
    for (const root of archiveRoot === defaultArchiveRoot ? [keptArchiveRoot, finishingArchiveRoot, archiveRoot] : [archiveRoot]) {
      const entries = await readdir(path.join(root, slug), { withFileTypes: true }).catch((error) => {
        if (error?.code === "ENOENT") return [];
        throw error;
      });
      for (const entry of entries.filter((value) => value.isDirectory())) {
        const lifecycle = await readJsonIfExists(path.join(root, slug, entry.name, PROJECT_ARCHIVE_LIFECYCLE));
        if (lifecycle?.kind === PROJECT_ARCHIVE_LIFECYCLE_KIND && lifecycle.slug === slug) return true;
      }
    }
    return false;
  }

  async function removeEmptyPracticeParent({ practice, projectContextRoot }) {
    if (!practice) return;
    // The practice namespace's own directory goes too; anything else stays.
    await rmdir(path.dirname(projectContextRoot)).catch((error) => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    });
  }

  /**
   * Removes each active session's temporary folder, its AI's TMPDIR in the editor's own temporary folder, outside the
   * namespace: with it go the private values its secret questions hold, as archiving one session removes them.
   */
  async function removeSessionTempFolders(projectContextRoot) {
    const activeRoot = path.join(projectContextRoot, "sessions", "active");
    const entries = await readdir(activeRoot, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries.filter((value) => value.isDirectory())) {
      await removeSessionTempFolder(path.join(activeRoot, entry.name, "source"));
    }
  }

  /**
   * The final deletion steps shared by archival and removeProject.
   */
  async function removeProjectNamespaceAndState({ completed, markComplete, namespace, projectRuntimeRoot, slug, metadata }) {
    const { projectContextRoot } = namespace;
    if (!completed("source-removed")) {
      await removeSessionTempFolders(projectContextRoot);
      if (await pathExists(projectContextRoot)) {
        await removePath(projectContextRoot, {
          force: true,
          recursive: true
        });
      }
      if (await pathExists(projectContextRoot)) {
        const error = new Error("Project namespace still exists after deletion.");
        error.code = "vibe64_project_namespace_delete_failed";
        throw error;
      }
      await markComplete("source-removed");
    }

    if (!completed("state-removal-started")) {
      await markComplete("state-removal-started");
    }
    if (await pathExists(projectRuntimeRoot)) {
      await removePath(projectRuntimeRoot, {
        force: true,
        recursive: true
      });
    }
    // The project's record, kept in its private folder since 24 Dec 2026 (Core's projectState.js), goes with its
    // runtime state, as it did while it was kept inside it: a replay that finds it gone finishes the remains below.
    await removePath(projectContext.projectRecordPathForSlug(slug), { force: true });
    if (await pathExists(projectRuntimeRoot)) {
      const error = new Error("Project runtime and session state still exists after deletion.");
      error.code = "vibe64_project_state_delete_failed";
      throw error;
    }
    await removeStateRemains({ metadata, namespace, projectRuntimeRoot, slug });
  }

  /**
   * What goes once the project's runtime state, and with it its record, is gone: its private state (its Development
   * Env values; an archive kept them in its bundle), the practice namespace's empty parent, and the host's resources'
   * memory of it. A replay that finds the record gone runs it again, since a stop inside it leaves no record to resume
   * from; each part is a no-op once done.
   */
  async function removeStateRemains({ metadata = {}, namespace, projectRuntimeRoot, slug }) {
    await removePath(privateProjectRoot(projectRuntimeRoot), { force: true, recursive: true });
    await removeEmptyPracticeParent(namespace);
    // readable-check: allow optional-call - optional operation: host resources without forget() keep nothing to forget
    await resources.forget?.({ metadata, projectContextRoot: namespace.projectContextRoot, projectRuntimeRoot, slug });
  }

  async function projectStorageRemains({ projectContextRoot, expectedProjectRuntimeRoot }) {
    return await pathExists(projectContextRoot) || Boolean(expectedProjectRuntimeRoot && await pathExists(expectedProjectRuntimeRoot));
  }

  async function archiveProject(input = {}) {
    const slug = normalizeProjectSlug(input.slug || input.projectSlug || "");
    const archiveRoot = input.archiveRoot ? path.resolve(input.archiveRoot) : defaultArchiveRoot;
    // Refused while a planned restart is near; a resumed archive goes on after it.
    return withCrucialOperation("project-archive", {}, () => withProjectDeletionLock(`${systemRoot}\0${slug}`, async () => {
      const namespace = await projectNamespace(slug, { archiveRoot });
      const { projectContextRoot } = namespace;
      const existingState = await projectContext.readWorkspaceProjectState({
        slug
      });
      if (!Object.keys(existingState.metadata || {}).length) {
        const completed = await completedArchiveWithoutProjectState({
          archiveRoot,
          keptArchiveRoot: archiveRoot === defaultArchiveRoot ? keptArchiveRoot : "",
          finishingArchiveRoot: archiveRoot === defaultArchiveRoot ? finishingArchiveRoot : "",
          projectContextRoot,
          runCommand,
          resources,
          slug
        });
        if (completed) {
          await removeStateRemains({ namespace, projectRuntimeRoot: projectContext.projectRuntimeRootForSlug(slug), slug });
          return completed;
        }
        const error = new Error(`Project state is missing for ${slug}.`);
        error.code = "vibe64_project_state_missing";
        throw error;
      }
      const projectRuntimeRoot = assertProjectRuntimeRoot({
        expectedProjectRuntimeRoot: projectContext.projectRuntimeRootForSlug(slug),
        projectRuntimeRoot: existingState.projectRuntimeRoot,
        systemRoot
      });
      const commandRoot = await pathExists(projectContextRoot)
        ? projectContextRoot
        : projectRuntimeRoot;
      const runArchiveCommand = (request = {}) => runCommand({
        ...request,
        allowedRoots: [...(request.allowedRoots || []), commandRoot],
        cwd: commandRoot
      });
      const pinnedSessionId = await readPinnedSessionId({ projectContextRoot, projectRuntimeRoot, slug });
      if (pinnedSessionId) {
        throw new AppError(409, `Unpin session ${pinnedSessionId} before deleting this project.`, {
          code: "vibe64_project_pinned",
          messageCode: "vibe64_project_archive_pinned",
          messageParams: {
            sessionId: pinnedSessionId
          }
        });
      }
      // A fresh archive may first ask the host for storage headroom; a resumed
      // one continues, because finishing it is what frees the space.
      if (input.checkHeadroom === true && !existingState.metadata.deletion) {
        await assertArchiveHeadroom({ archiveRoot, projectContextRoot, projectRuntimeRoot, slug });
      }
      // The owner's own step before removal, under the lock after every
      // refusal, so a refused archive changes nothing.
      // readable-check: allow method-probe - input validation: a caller's optional step before removal
      if (typeof input.beforeRemove === "function") await input.beforeRemove({ slug });
      const metadata = existingState.metadata;
      const started = await projectContext.beginWorkspaceProjectDeletion({
        startedAt: metadata.deletion?.startedAt || clock().toISOString(),
        slug
      });
      // A deletion that fails keeps its reason with the project (deletion.failure), which the Projects page shows
      // next to Retry deletion; a Retry clears it (beginWorkspaceProjectDeletion).
      try {
        const activeDeletion = started.metadata.deletion;
        const bundlePath = path.join(
          archiveRoot,
          slug,
          `${utcTimestamp(activeDeletion.startedAt)}-${slug}`
        );
        // A catalogue project's finished bundle is kept here, in the editor's private state, and assembled in its building
        // area, where its private part waits while it is built.
        const privateBundlePath = archiveRoot === defaultArchiveRoot
          ? path.join(keptArchiveRoot, slug, path.basename(bundlePath))
          : "";
        const buildingBundlePath = privateBundlePath ? path.join(finishingArchiveRoot, slug, path.basename(bundlePath)) : "";
        const namespaceArchivePath = path.join(bundlePath, PROJECT_NAMESPACE_ARCHIVE);
        const stateArchivePath = path.join(bundlePath, PROJECT_STATE_ARCHIVE);
        await mkdir(bundlePath, {
          mode: 0o700,
          recursive: true
        });
        await chmod(bundlePath, 0o700);
        const lifecycle = await readArchiveLifecycle(bundlePath, {
          createdAt: activeDeletion.startedAt,
          slug
        });
        let lifecycleChanged = false;
        for (const [step, value] of Object.entries(activeDeletion.steps || {})) {
          if (value && lifecycle.steps[step] !== true) {
            lifecycle.steps[step] = true;
            lifecycleChanged = true;
          }
        }
        if (lifecycleChanged) {
          lifecycle.updatedAt = clock().toISOString();
          await writeArchiveLifecycle(bundlePath, lifecycle);
        }
        const completed = (step) => Boolean(
          activeDeletion.steps?.[step] || lifecycle.steps?.[step]
        );
        const markComplete = async (step) => {
          const updated = await projectContext.completeWorkspaceProjectDeletionStep({
            slug,
            step
          });
          activeDeletion.steps = updated.metadata.deletion.steps;
          lifecycle.steps[step] = true;
          lifecycle.updatedAt = clock().toISOString();
          await writeArchiveLifecycle(bundlePath, lifecycle);
        };
        const resourceContext = { bundlePath, metadata, projectContextRoot, projectRuntimeRoot, slug };
        // Evidence this run already produced, so one uninterrupted run lists and
        // hashes each archive once when it is created and once when validated.
        let namespaceEvidence = null;
        let stateEvidence = null;
        let validatedManifest = null;

        if (!completed("runtime-closed")) {
          const closed = await closeProjectRuntime({
            reason: "project-delete",
            slug
          });
          if (closed?.ok === false) {
            const error = new Error("Project runtime could not be closed before archival.");
            error.code = "vibe64_project_runtime_close_failed";
            error.result = closed;
            throw error;
          }
          await markComplete("runtime-closed");
        }

        if (!completed("source-archived")) {
          await assertProjectDirectoryUsable(projectContextRoot);
          await createTarArchive({
            archivePath: namespaceArchivePath,
            disposablePaths: PROJECT_NAMESPACE_DISPOSABLE_PATHS,
            runCommand: runArchiveCommand,
            sourceName: slug,
            sourceParent: path.dirname(projectContextRoot),
            timers
          });
          namespaceEvidence = await validateTarArchive({
            archivePath: namespaceArchivePath,
            expectedPrefix: `${slug}/`,
            runCommand: runArchiveCommand
          });
          await markComplete("source-archived");
        }

        if (!completed("state-archived")) {
          await createTarArchive({
            archivePath: stateArchivePath,
            // Drop Zones and usage recordings belong to their session only;
            // architecture caches are rebuilt by the next inspection.
            excludePatterns: ["active", "closing"].flatMap((state) => ["drop-zone", "usage-recordings", "architecture-cache"]
              .map((name) => `${path.basename(projectRuntimeRoot)}/sessions/${state}/*/${name}`)),
            runCommand: runArchiveCommand,
            sourceName: path.basename(projectRuntimeRoot),
            sourceParent: path.dirname(projectRuntimeRoot),
            timers
          });
          stateEvidence = await validateTarArchive({
            archivePath: stateArchivePath,
            expectedPrefix: `${path.basename(projectRuntimeRoot)}/`,
            runCommand: runArchiveCommand
          });
          // What no command run in a unit reads, the project's private state, the editor copies itself.
          if (buildingBundlePath) await keepPrivateProjectState({ buildingBundlePath, projectRuntimeRoot });
          await markComplete("state-archived");
        }

        if (!completed("resources-archived")) {
          const evidence = await resourceEvidenceForArtifacts({
            artifacts: await resources.archive(resourceContext),
            artifactKinds: resources.artifactKinds,
            bundlePath,
            runCommand: runArchiveCommand
          });
          await writeJsonAtomic(path.join(bundlePath, PROJECT_RESOURCE_EVIDENCE), {
            artifacts: evidence,
            kind: PROJECT_RESOURCE_EVIDENCE_KIND,
            schemaVersion: PROJECT_ARCHIVE_SCHEMA_VERSION,
            slug
          });
          await markComplete("resources-archived");
        }

        if (!completed("bundle-validated")) {
          const manifest = await createBundleManifest({
            bundlePath,
            createdAt: activeDeletion.startedAt,
            runCommand: runArchiveCommand,
            slug,
            namespaceArchivePath,
            namespaceEvidence,
            stateArchivePath,
            stateEvidence
          });
          await writeJsonAtomic(path.join(bundlePath, PROJECT_ARCHIVE_MANIFEST), manifest);
          validatedManifest = await validateBundleManifest({
            artifactKinds: resources.artifactKinds,
            bundlePath,
            runCommand: runArchiveCommand,
            slug
          });
          await markComplete("bundle-validated");
        }

        // A resumed run validates the bundle an earlier run completed.
        const manifest = validatedManifest ?? await validateBundleManifest({
          artifactKinds: resources.artifactKinds,
          bundlePath,
          runCommand: runArchiveCommand,
          slug
        });

        if (!completed("resources-removed")) {
          await resources.remove({ ...resourceContext, manifest });
          await markComplete("resources-removed");
        }

        await removeProjectNamespaceAndState({ completed, markComplete, namespace, projectRuntimeRoot, slug, metadata });
        lifecycle.steps["state-removed"] = true;
        lifecycle.updatedAt = clock().toISOString();
        await writeArchiveLifecycle(bundlePath, lifecycle);
        if (privateBundlePath) await finishBundleIntoPrivateState({ bundlePath, buildingBundlePath, privateBundlePath });
        return archiveResult({
          bundlePath: privateBundlePath || bundlePath,
          manifest,
          slug
        });
      } catch (error) {
        const failure = deletionFailure(error, clock().toISOString());
        // The deletion's own error is what the caller hears; a reason that can't be stored is logged, not thrown.
        await projectContext.recordWorkspaceProjectDeletionFailure({ slug, failure }).catch((recordError) => {
          logger.warn({
            event: "vibe64.project.delete.failure-not-recorded",
            slug,
            code: recordError?.code,
            message: sanitizeLogText(String(recordError?.message || "").split(/\r?\n/u)[0]),
            failureCode: failure.code
          }, "A project deletion's failure could not be recorded.");
        });
        throw error;
      }
    }));
  }

  /**
   * The refusals of removeProject before any side effect: a completed removal
   * (missing record), a project outside its practice scope or not practice,
   * or a pinned session. Read-only; removeProject repeats it under the lock.
   */
  async function removalPreflight(input = {}) {
    const slug = normalizeProjectSlug(input.slug || input.projectSlug || "");
    if (!PRACTICE_SLUG_PATTERN.test(slug)) throw notPractice();
    const namespace = await projectNamespace(slug);
    if (!namespace.practice) throw notPractice();
    const { projectContextRoot } = namespace;
    const existingState = await projectContext.readWorkspaceProjectState({
      slug
    });
    const expectedProjectRuntimeRoot = projectContext.projectRuntimeRootForSlug(slug);
    if (!Object.keys(existingState.metadata || {}).length) {
      // The record goes with the runtime state, and only its remains follow it
      // (removeStateRemains, which removeProject runs again), so a missing
      // record with no project or runtime folder left is a removal done up to
      // those; anything else needs inspection.
      if (await projectStorageRemains({ projectContextRoot, expectedProjectRuntimeRoot })) {
        const error = new Error(`Project state is missing for ${slug}.`);
        error.code = "vibe64_project_state_missing";
        throw error;
      }
      return { ok: true, slug, removed: false, namespace, projectRuntimeRoot: expectedProjectRuntimeRoot };
    }
    if (!existingState.metadata.training) {
      throw notPractice();
    }
    const projectRuntimeRoot = assertProjectRuntimeRoot({
      expectedProjectRuntimeRoot,
      projectRuntimeRoot: existingState.projectRuntimeRoot,
      systemRoot
    });
    const pinnedSessionId = await readPinnedSessionId({ projectContextRoot, projectRuntimeRoot, slug });
    if (pinnedSessionId) {
      throw new AppError(409, `Unpin session ${pinnedSessionId} before deleting this practice project.`, {
        code: "vibe64_project_pinned",
        messageCode: "vibe64_practice_project_removal_pinned",
        messageParams: {
          sessionId: pinnedSessionId
        }
      });
    }
    return { slug, namespace, existingState, projectRuntimeRoot };
  }

  /**
   * Read-only presence check: a project whose removal completed (no record,
   * no storage) no longer exists; one whose removal stopped part-way keeps its
   * record and still exists for the retry.
   */
  async function projectExists(input = {}) {
    const slug = normalizeProjectSlug(input.slug || input.projectSlug || "");
    const existingState = await projectContext.readWorkspaceProjectState({ slug });
    if (Object.keys(existingState.metadata || {}).length) return true;
    return projectStorageRemains({
      projectContextRoot: (await projectNamespace(slug)).projectContextRoot,
      expectedProjectRuntimeRoot: projectContext.projectRuntimeRootForSlug(slug)
    });
  }

  async function canRemoveProject(input = {}) {
    try {
      await removalPreflight(input);
      return { ok: true };
    } catch (error) {
      if (error.statusCode < 500) return { ok: false, code: error.code, reason: error.message };
      throw error;
    }
  }

  /**
   * Light deletion of a practice project: the archive lifecycle above minus
   * its archive steps. It shares the per-slug lock, pinned-session refusal,
   * persisted deletion marker and resumable steps, then removes host
   * resources, namespace and runtime state exactly as archival does.
   */
  async function removeProject(input = {}) {
    const slug = normalizeProjectSlug(input.slug || input.projectSlug || "");
    return withCrucialOperation("project-archive", { label: "Removing a project" }, () => withProjectDeletionLock(`${systemRoot}\0${slug}`, async () => {
      const checked = await removalPreflight({ slug });
      if (checked.removed === false) {
        // A removal stopped once its record was gone finishes here.
        await removeStateRemains({ namespace: checked.namespace, projectRuntimeRoot: checked.projectRuntimeRoot, slug });
        return { ok: true, slug, removed: false };
      }
      // readable-check: allow method-probe - input validation: a caller's optional step before removal
      if (typeof input.beforeRemove === "function") await input.beforeRemove({ slug });
      const { namespace, existingState, projectRuntimeRoot } = checked;
      const metadata = existingState.metadata;
      const started = await projectContext.beginWorkspaceProjectDeletion({
        startedAt: metadata.deletion?.startedAt || clock().toISOString(),
        slug
      });
      const steps = { ...started.metadata.deletion?.steps };
      const completed = (step) => Boolean(steps[step]);
      const markComplete = async (step) => {
        const updated = await projectContext.completeWorkspaceProjectDeletionStep({
          slug,
          step
        });
        Object.assign(steps, updated.metadata.deletion.steps);
      };

      if (!completed("runtime-closed")) {
        const closed = await closeProjectRuntime({
          reason: "project-delete",
          slug
        });
        if (closed?.ok === false) {
          const error = new Error("Project runtime could not be closed before deletion.");
          error.code = "vibe64_project_runtime_close_failed";
          error.result = closed;
          throw error;
        }
        await markComplete("runtime-closed");
      }

      if (!completed("resources-removed")) {
        await resources.remove({
          manifest: null,
          metadata,
          projectContextRoot: namespace.projectContextRoot,
          projectRuntimeRoot,
          slug
        });
        await markComplete("resources-removed");
      }

      await removeProjectNamespaceAndState({ completed, markComplete, namespace, projectRuntimeRoot, slug, metadata });
      return { ok: true, slug, removed: true };
    }));
  }

  return Object.freeze({
    archiveProject,
    canRemoveProject,
    projectExists,
    removeProject
  });
}

function notPractice() {
  return new AppError(409, "Only practice projects can be deleted without an archive. Use Delete project instead.", { code: "vibe64_project_not_practice" });
}

function practiceScopeRequired(slug = "") {
  return new AppError(409, `Practice project ${slug} can be archived or deleted only from its learner's Practice list.`, { code: "vibe64_practice_scope_required" });
}

async function withProjectDeletionLock(key, operation) {
  const previous = projectDeletionLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  projectDeletionLocks.set(key, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (projectDeletionLocks.get(key) === queued) {
      projectDeletionLocks.delete(key);
    }
  }
}

async function bundleFolders(root, slug) {
  const projectArchiveRoot = path.join(root, slug);
  const entries = await readdir(projectArchiveRoot, {
    withFileTypes: true
  }).catch((error) => {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  return entries.filter((value) => value.isDirectory())
    .sort((left, right) => right.name.localeCompare(left.name))
    .map((entry) => path.join(projectArchiveRoot, entry.name));
}

/**
 * A finished archive whose project's state is gone: the one kept in the private state (keptArchiveRoot) as it is; one
 * whose finish into the private state stopped after its first rename (in finishingArchiveRoot), finished; or one where
 * it was built, validated, marked removed and, for a catalogue project, finished into the private state.
 */
async function completedArchiveWithoutProjectState({
  archiveRoot = "",
  keptArchiveRoot = "",
  finishingArchiveRoot = "",
  projectContextRoot = "",
  resources,
  runCommand = runVibe64Command,
  slug = ""
} = {}) {
  if (await pathExists(projectContextRoot)) {
    return null;
  }
  const keptResult = async (bundlePath) => archiveResult({
    bundlePath,
    manifest: await validateBundleManifest({ artifactKinds: resources.artifactKinds, bundlePath, inProcessOnly: true, slug }),
    slug
  });
  const places = (name) => ({
    bundlePath: path.join(archiveRoot, slug, name),
    buildingBundlePath: path.join(finishingArchiveRoot, slug, name),
    privateBundlePath: path.join(keptArchiveRoot, slug, name)
  });
  for (const bundlePath of keptArchiveRoot ? await bundleFolders(keptArchiveRoot, slug) : []) {
    const lifecycle = await readJsonIfExists(path.join(bundlePath, PROJECT_ARCHIVE_LIFECYCLE));
    if (finishedLifecycle(lifecycle, slug) && lifecycle.steps["state-removed"] === true) {
      return keptResult(bundlePath);
    }
  }
  for (const buildingBundlePath of finishingArchiveRoot ? await bundleFolders(finishingArchiveRoot, slug) : []) {
    if (isPrivatePart(buildingBundlePath)) continue;
    const lifecycle = await readJsonIfExists(path.join(buildingBundlePath, PROJECT_ARCHIVE_LIFECYCLE));
    if (!finishedLifecycle(lifecycle, slug) || lifecycle.steps["state-removed"] !== true) continue;
    const bundle = places(path.basename(buildingBundlePath));
    await finishBundleIntoPrivateState(bundle);
    return keptResult(bundle.privateBundlePath);
  }
  for (const bundlePath of await bundleFolders(archiveRoot, slug)) {
    const lifecycle = await readJsonIfExists(path.join(bundlePath, PROJECT_ARCHIVE_LIFECYCLE));
    if (!finishedLifecycle(lifecycle, slug)) {
      continue;
    }
    const manifest = await validateBundleManifest({
      artifactKinds: resources.artifactKinds,
      bundlePath,
      runCommand,
      slug
    });
    if (lifecycle.steps["state-removed"] !== true) {
      lifecycle.steps["state-removed"] = true;
      lifecycle.updatedAt = new Date().toISOString();
      await writeArchiveLifecycle(bundlePath, lifecycle);
    }
    if (keptArchiveRoot) {
      const bundle = places(path.basename(bundlePath));
      await finishBundleIntoPrivateState(bundle);
      return keptResult(bundle.privateBundlePath);
    }
    return archiveResult({ bundlePath, manifest, slug });
  }
  return null;
}

function archiveResult({ bundlePath = "", manifest = {}, slug = "" } = {}) {
  return {
    archivePath: bundlePath,
    artifacts: Array.isArray(manifest.artifacts) ? manifest.artifacts : [],
    bundlePath,
    manifestPath: path.join(bundlePath, PROJECT_ARCHIVE_MANIFEST),
    ok: true,
    slug
  };
}

function assertProjectRuntimeRoot({
  expectedProjectRuntimeRoot = "",
  projectRuntimeRoot = "",
  systemRoot = ""
} = {}) {
  const resolvedSystemRoot = path.resolve(String(systemRoot || "").trim());
  const resolvedExpectedProjectRuntimeRoot = path.resolve(String(expectedProjectRuntimeRoot || "").trim());
  const resolvedProjectRuntimeRoot = path.resolve(String(projectRuntimeRoot || "").trim());
  if (
    !String(systemRoot || "").trim() ||
    !String(expectedProjectRuntimeRoot || "").trim() ||
    resolvedProjectRuntimeRoot !== resolvedExpectedProjectRuntimeRoot ||
    resolvedProjectRuntimeRoot === resolvedSystemRoot ||
    !pathInsideOrEqual(resolvedSystemRoot, resolvedProjectRuntimeRoot)
  ) {
    const error = new Error("Project state folder does not match the project's Vibe64 runtime folder.");
    error.code = "vibe64_project_state_outside_system_root";
    throw error;
  }
  return resolvedProjectRuntimeRoot;
}

export { createProjectArchiveService };
