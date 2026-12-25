// What `vibe64-helper session status --json` reports for one bound session:
// its environment, workspace preparation and repository state, with the helper
// commands that repair them. The session command service runs it in the
// session's bound project.
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { REPOSITORY_UPDATE_CHECK_METADATA, sessionUpdateFirst } from "@local/vibe64-core/shared";
import { GENESIS_DERIVED_ARTIFACT_PATHS, genesisProjectContractNeedsAttention } from "@local/vibe64-genesis/server";
import {
  WORKSPACE_SETUP_METADATA_NAME,
  workspaceSetupStateFromMetadata
} from "@local/vibe64-runtime/server/workspaceSetupState";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { sessionWorkChanges } from "../shared/sessionWorkChanges.js";
import { sessionWorkProblem } from "../shared/sessionWorkProblem.js";
import { inspectConnectedCopies } from "./sessionConnectedCopies.js";
import { planCopyPins } from "./sessionConnectedRelease.js";
import { SESSION_SAVE_TASK_ID, SESSION_UPDATE_TASK_ID } from "./sessionWorkTasks.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

/**
 * The read-only Git questions a typed connection's `locked` asks of a connected copy (whether it differs from what was
 * published), as the editor's own Git on a tree the session writes: purpose source, as workspace setup's connected
 * command runs them, so it runs no program the copy's .git names.
 * @param {{ command: string, args: string[], cwd: string, timeout?: number }} request
 */
function connectedStatusGit({ command, args, cwd, timeout }) {
  return runVibe64Command({
    actor: "app",
    allowedRoots: [cwd],
    args,
    command,
    cwd,
    gitSafeDirectories: [cwd],
    mode: "capture",
    purpose: "source",
    runtimes: ["git"],
    timeout
  });
}
/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

/**
 * @param {object} input
 * @param {object} input.descriptor the session's source descriptor
 * @param {ProjectService} input.project
 * @param {object} input.projectRecord the bound project
 * @param {string} input.sessionId
 * @param {string} input.sourceRoot the session's source
 * @param {Vibe64SessionStore} input.store
 */
async function readAgentSessionStatus({ descriptor, project, projectRecord, sessionId, sourceRoot, store }) {
  const environment = await project.projectEnvironmentStatus({
    sessionId,
    session: { ...descriptor, sessionId }
  });
  const session = await (await project.createRuntimeWithoutSource()).getSessionWithoutSource(sessionId);
  let setup;
  try {
    setup = await project.inspectWorkspaceSetup({ projectRoot: sourceRoot, session });
  } catch (error) {
    // The agent repairing or deciding a project contract still needs status;
    // report Genesis's actionable message instead of failing the command.
    if (!genesisProjectContractNeedsAttention(error)) throw error;
    setup = { status: "blocked", steps: [], diagnostics: [{ code: error.code, message: toText(error.message) }] };
  }
  const state = workspaceSetupStateFromMetadata({
    [WORKSPACE_SETUP_METADATA_NAME]: await store.readMetadataValue(sessionId, WORKSPACE_SETUP_METADATA_NAME)
  });
  // The stored Save or Update failure behind the editor's "Repository needs
  // help", so the assistant reports its recorded reason instead of guessing.
  const [saveOperation, updateOperation] = await Promise.all([SESSION_SAVE_TASK_ID, SESSION_UPDATE_TASK_ID]
    .map((taskId) => store.readBackgroundTask(sessionId, taskId)));
  const repositoryProblem = sessionWorkProblem({ operation: saveOperation, updateOperation });
  // Whether this session is behind its saved version, with the incoming
  // versions, so a repair checks them before redoing their work.
  const updateFirst = sessionUpdateFirst({
    updateCheck: await store.readMetadataValue(sessionId, REPOSITORY_UPDATE_CHECK_METADATA),
    updateOperation
  });
  // This session's own copies of its connected repositories, with whether each has unsaved work or is behind its main.
  const [connectedCopies, recordedSourcePath] = await Promise.all([
    store.readMetadataValue(sessionId, "connected_copies"),
    store.readMetadataValue(sessionId, "source_path")
  ]);
  const copies = sessionConnectedCopies({ metadata: { connected_copies: connectedCopies, source_path: recordedSourcePath } });
  // Whether Vibe64 has each typed dependency in effect in this session's trees, or why not.
  const proofs = copies.length
    // Git answers whether a copy differs from what was published at the locked version.
    ? await project.inspectConnectedAdapters({ session, runCommand: connectedStatusGit })
      .catch((error) => ({ error: toText(error?.message) }))
    : [];
  const connected = (await inspectConnectedCopies({
    copies,
    derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
    project: projectRecord,
    session: { sessionId }
  })).map(({ behind, name, path: copyPath, unsaved }) => {
    const proof = Array.isArray(proofs) ? proofs.find(entry => entry.sourceRoot === copyPath) : null;
    return {
      name,
      path: copyPath,
      behind,
      unsaved,
      ...(proof
        ? {
            type: proof.type,
            inEffect: proof.inEffect,
            // Connected, but nothing in the session installs it: the reason says to remove or install it.
            ...(proof.unused ? { unused: true } : {}),
            ...(proof.inEffect ? {} : { reason: proof.reason }),
            // What Staging and Production use instead: the published versions the project's lockfiles name.
            ...(proof.published?.length ? { published: proof.published } : {}),
            // Or why that could not be read, so a gap is never hidden by an unreadable lockfile.
            ...(proof.publishedError ? { publishedError: proof.publishedError } : {})
          }
        : {}),
      ...(!Array.isArray(proofs) ? { inEffect: false, reason: proofs.error || "Vibe64 could not check it." } : {})
    };
  });
  // Each pin Save would move in the connections lock, Save's own plan from the copies' commits: a change to save that
  // Git shows in no file, named from which commit to which as the session's tab names it.
  const planned = await planCopyPins({ copies, project, session }).catch((error) => ({ error: toText(error?.message) }));
  const { pinMoves, pins } = sessionWorkChanges(planned);
  const pinsToSave = planned.error
    ? { pinMoves: `Vibe64 could not read which pins Save would move: ${planned.error}` }
    : pins.length ? { pinsToRecord: pins, pinMoves: `Save moves ${pinMoves}: a change to save, though no file shows it.` } : {};
  return {
    ok: true,
    sessionId,
    project: toText(projectRecord.slug || projectRecord.name),
    environment,
    repository: {
      ...(repositoryProblem ? { needsHelp: true, ...repositoryProblem } : { needsHelp: false }),
      ...(updateFirst ? { updateFirst } : {}),
      ...(connected.length ? { connected } : {}),
      ...pinsToSave
    },
    workspaceSetup: {
      status: state.status,
      inspectionStatus: setup.status,
      diagnostic: state.diagnostic,
      steps: setup.steps.map(({ label, argv }) => ({ label, argv })),
      diagnostics: setup.diagnostics
    },
    tools: {
      update: "vibe64-helper session update",
      save: "vibe64-helper session save",
      environment: "vibe64-helper env status development",
      setupRetry: "vibe64-helper session setup retry",
      preview: "vibe64-helper preview status",
      browser: "vibe64-helper preview browser eval (Playwright code on stdin)",
      browserTests: "vibe64-helper playwright status",
      browserTestReadiness: "vibe64-helper playwright readiness",
      database: "vibe64-helper database refresh"
    },
    recovery: state.status === "failed"
      ? "Workspace setup failed. Fix its cause, then run vibe64-helper session setup retry (a deliberate preview ensure also reruns it) and read this status again."
      : environment.status === "not-prepared"
      // The assistant reads this mid-turn; starting Preview prepares the
      // workspace, so stale "not prepared" advice must not reach the person.
        ? "Run vibe64-helper preview ensure --wait: starting Preview prepares the workspace and its managed resources. Read this status again before reporting preparation to the person. If preparation fails, fix the cause; the person can use Retry on its card."
        : environment.status === "missing-configuration"
          ? "Supply the missing application resource configuration through Development Env."
          : environment.status === "unavailable"
            ? "Correct the project environment declaration and retry."
            : ""
  };
}

export { connectedStatusGit, readAgentSessionStatus };
