import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { captureProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { sanitizeOperationText } from "@local/vibe64-core/server/logging";
import { GENESIS_STACK_SECTION_AMBIGUOUS } from "@local/vibe64-genesis/server";
import { samePreparedTree, workspaceSetupState } from "@local/vibe64-runtime/server/workspaceSetupState";

import { loadProjectExecutionEnvRecords, projectExecutionEnvFromRecords } from "./projectExecutionEnv.js";
import { failed, persist, persistInspectedState } from "./workspaceSetupRecords.js";
import { listSessionPasses } from "./planPasses.js";
import { PASS_RECORD_CONVERSION_COMMIT_MESSAGE } from "./workspaceSetupMigration.js";
import {
  CONNECTED_PREPARATION_LABEL,
  CONNECTED_PREPARATION_PERSON_REQUIRED,
  CONNECTED_PREPARATION_STEP_LABEL,
  appendWorkspaceSetupTranscript,
  diagnosticText,
  diagnosticsInclude,
  inProjectContext,
  operationRedactionSecrets,
  preparedRecipe,
  resourceIdentityMatches,
  safeSetupLabel,
  stepStatus,
  workspaceSetupRunKey
} from "./workspaceSetupRules.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { refuseDuringPlannedRestart } from "@local/vibe64-core/server/plannedRestart";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").WorkspaceSetupRunnerState} WorkspaceSetupRunnerState */
/** @typedef {import("./types.js").WorkspaceSetupExecution} WorkspaceSetupExecution */
/** @typedef {ReturnType<typeof import("./workspaceSetupMigration.js").createWorkspaceSetupMigration>} WorkspaceSetupMigration */

// Genesis 1.12.0 refuses a pass record in the shape earlier Genesis wrote (genesis/passes-added.json, or an entry
// without its commit) until `genesis migrate` converts it once in the repository that holds it.
const PASS_RECORD_CONVERSION_REQUIRED = "PASS_RECORD_CONVERSION_REQUIRED";

/**
 * Starts a session's workspace setup: inspects its recipe, migrates a retried
 * outdated project, and any project whose pass record Genesis refuses as one to
 * convert, prepares connected repositories, reuses a run that still
 * matches, and otherwise records the new run and starts it.
 * @param {object} dependencies
 * @param {(request: object) => Promise<object>} dependencies.connectedPreparation
 * @param {typeof import("@local/vibe64-genesis/server").inspectGenesisProjectFormat} dependencies.inspectProjectFormat
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses
 * @param {ProjectService} dependencies.project
 * @param {WorkspaceSetupRunnerState} dependencies.runnerState
 * @param {WorkspaceSetupExecution} dependencies.setupExecution
 * @param {WorkspaceSetupMigration} dependencies.setupMigration
 */
function createWorkspaceSetupStart({
  connectedPreparation,
  inspectProjectFormat,
  listPasses,
  project,
  runnerState,
  setupExecution,
  setupMigration
}) {
  /**
   * Whether Genesis refuses the session's pass record until `genesis migrate` converts it. Any other answer, a refusal
   * included, is the Passes page's to show, never the preparation's. It is the session's own listing, with its
   * connected copies, as every listing of a session's passes is.
   */
  async function passRecordToConvert(session) {
    const refusal = await listSessionPasses(listPasses, session).then(() => null, (error) => error);
    return toText(refusal?.code) === PASS_RECORD_CONVERSION_REQUIRED;
  }

  /**
   * `rerunFailed` is an explicit start (Preview Start, ensure or restart): it
   * runs a failed recipe again instead of reporting the stored failure.
   * `vibe64User` is the person who started this preparation, if one did. A
   * connected repository this session does not have yet is copied with the
   * session owner's GitHub access, and with this person's only when the
   * session has no owner yet; a preparation no person started then copies as
   * the person who created the session, and waits as `required` for a person
   * only when it records no creator whose account is still on this machine.
   * `signal` stops the run this start begins (an AI task's Cancel).
   */
  async function start({
    renewal = false, rerunFailed = false, retry = false, runtime, session, signal = null, vibe64User = null
  } = {}) {
    const sessionId = toText(session?.sessionId);
    if (!sessionId || !runtime?.store) {
      throw new TypeError("Workspace preparation requires a stored Vibe64 session.");
    }
    const projectContext = captureProjectRequestContext();
    const runKey = workspaceSetupRunKey(sessionId);
    if (runnerState.activeRuns.has(runKey)) {
      return {
        completion: runnerState.activeRuns.get(runKey),
        state: workspaceSetupState(session.workspaceSetup)
      };
    }
    const sourcePath = sessionSourcePath(session);
    if (!sourcePath) {
      const state = await failed(runtime, sessionId, {
        diagnostic: "Workspace preparation requires an attached session source.",
        renewal
      });
      return { completion: null, state };
    }
    // A preparation (its installs, migrations and connected copies) waits out a planned restart's window; one already
    // running goes on, and a prepared session never reaches here (serviceWorkspacePreparation.js).
    refuseDuringPlannedRestart("workspace-preparation");
    const previous = workspaceSetupState(session.workspaceSetup);
    let stateBase = previous;
    let migrationStartedAt = "";
    let migrationTranscript = "";

    let setup;
    try {
      setup = await runnerState.inspect({
        session,
        environment: await runtime.resolvePromptEnvironment(),
        projectRoot: sourcePath
      });
    } catch (error) {
      if (toText(error?.code) === "STACK_REQUIRED") {
        const state = await persistInspectedState(runtime, sessionId, previous, {
          currentLabel: "",
          diagnostic: "",
          finishedAt: "",
          recipeHash: "",
          startedAt: "",
          status: "unconfigured"
        }, renewal);
        return { completion: null, state };
      }
      let projectFormat = null;
      if (retry === true) {
        try {
          projectFormat = await inspectProjectFormat({
            environment: await runtime.resolvePromptEnvironment(),
            projectRoot: sourcePath
          });
        } catch {
          projectFormat = null;
        }
      }
      if (
        retry !== true ||
        toText(projectFormat?.action) !== "migrate" ||
        !["outdated", "unversioned"].includes(toText(projectFormat?.status))
      ) {
        const state = await persistInspectedState(runtime, sessionId, previous, {
          currentLabel: "",
          diagnostic: toText(error?.message) || "Vibe64 could not inspect workspace preparation.",
          finishedAt: new Date().toISOString(),
          recipeHash: "",
          startedAt: "",
          // Genesis now rejects reads until the project authors one competing
          // section; keep the same "needs a choice" state its diagnostic used.
          status: toText(error?.code) === GENESIS_STACK_SECTION_AMBIGUOUS ? "ambiguous" : "failed"
        }, renewal);
        return { completion: null, state };
      }

      const migration = await setupMigration.runGenesisMigration({ runtime, session, sessionId, sourcePath, previous, renewal });
      if (Object.hasOwn(migration, "state")) return { completion: null, state: migration.state };
      ({ migrationStartedAt, migrationTranscript, setup, stateBase } = migration);
    }
    // The pass record converts once, in the session's tree, and Vibe64 commits what the conversion changed as a commit
    // of its own (PASS_RECORD_CONVERSION_COMMIT_MESSAGE), so no change nobody made is left uncommitted; the session's
    // next Save carries it like any commit.
    if (!migrationStartedAt && await passRecordToConvert(session)) {
      const migration = await setupMigration.runGenesisMigration({
        runtime,
        session,
        sessionId,
        sourcePath,
        previous,
        renewal,
        commitMessage: PASS_RECORD_CONVERSION_COMMIT_MESSAGE,
        why: "Genesis converts the project's pass record once, in this session's source, and Vibe64 commits the conversion as a commit of its own; the session's next Save carries it."
      });
      if (Object.hasOwn(migration, "state")) return { completion: null, state: migration.state };
      ({ migrationStartedAt, migrationTranscript, setup, stateBase } = migration);
    }

    const run = {
      migrationStartedAt,
      migrationTranscript,
      projectContext,
      renewal,
      rerunFailed,
      retry,
      runKey,
      runtime,
      session,
      sessionId,
      setup,
      signal,
      sourcePath,
      stateBase,
      vibe64User
    };
    if (runtime.learningScope || !setup?.connectedDevelopment || retry !== true) return startRecipe(run);
    // A requested run prepares connected repositories in the background: they
    // can take minutes, and the session shows each step while it runs.
    const startedAt = migrationStartedAt || new Date().toISOString();
    const currentLabel = CONNECTED_PREPARATION_LABEL;
    // The output starts this attempt at once, so an earlier attempt's last
    // line is never shown as this one's progress.
    const attemptBase = {
      ...stateBase,
      transcript: appendWorkspaceSetupTranscript(
        stateBase.transcript,
        migrationTranscript ? "" : stateBase.transcript ? "Workspace preparation retry started." : "Workspace preparation started.",
        stepStatus(currentLabel, "Running")
      )
    };
    const state = await persist(runtime, sessionId, {
      ...attemptBase,
      currentLabel,
      diagnostic: "",
      finishedAt: "",
      startedAt,
      status: "running"
    }, renewal);
    const begin = () => startRecipe({
      ...run,
      attemptStarted: true,
      stateBase: attemptBase,
      onProgress: label => persist(runtime, sessionId, {
        ...attemptBase,
        currentLabel: safeSetupLabel(label),
        diagnostic: "",
        finishedAt: "",
        startedAt,
        status: "running"
      }, renewal)
    }).then(next => next.completion || next.state);
    const completion = setupExecution.observe(sessionId, inProjectContext(projectContext, begin), {
      currentLabel,
      recipeHash: "",
      redactionSecrets: [],
      renewal,
      projectContext,
      runtime,
      runKey,
      startedAt,
      transcript: attemptBase.transcript
    });
    return { completion, state };
  }

  async function startRecipe({
    attemptStarted = false,
    migrationStartedAt,
    migrationTranscript,
    onProgress = doNothing,
    projectContext,
    renewal,
    rerunFailed = false,
    retry,
    runKey,
    runtime,
    session,
    sessionId,
    setup,
    signal,
    sourcePath,
    stateBase,
    vibe64User = null
  }) {
    let connectedUpdates = [];
    if (!runtime.learningScope && setup?.connectedDevelopment) {
      const preparedAt = Date.now();
      let connectedLogged = false;
      const logConnected = (phase, outcome) => {
        if (connectedLogged) return;
        connectedLogged = Boolean(outcome);
        setupExecution.logPreparation("vibe64.workspace_setup.step", sessionId, {
          phase,
          label: CONNECTED_PREPARATION_STEP_LABEL,
          ...(outcome ? { outcome, durationMs: Date.now() - preparedAt } : {})
        });
      };
      logConnected("started");
      try {
        const prepared = await connectedPreparation({ mode: "prepare", onProgress, runtime, session, vibe64User });
        logConnected("finished", "succeeded");
        connectedUpdates = prepared?.lines || [];
        await onProgress("Checking connected repositories");
        session = await runtime.getSessionWithoutSource(sessionId);
        setup = await runnerState.inspect({ session, projectRoot: sourcePath, environment: await runtime.resolvePromptEnvironment() });
        await setupExecution.connectedSourceRoots(setup, runtime, session);
      } catch (error) {
        logConnected("finished", "failed");
        // Git's output can name a URL with its credentials: kept in neither the diagnostic nor the output, a wait or a
        // failure alike.
        const reason = sanitizeOperationText(toText(error?.message));
        const status = toText(error?.code) === CONNECTED_PREPARATION_PERSON_REQUIRED ? "required" : "failed";
        // A start no person asked for (each message, Update, Preview) that meets the very stop already recorded
        // leaves it as it is, so the output never repeats it: compared as the state keeps it, cut to its length.
        if (!attemptStarted && stateBase.status === status && stateBase.currentLabel === CONNECTED_PREPARATION_STEP_LABEL &&
            stateBase.diagnostic === workspaceSetupState({ diagnostic: reason }).diagnostic) {
          return { completion: null, state: stateBase };
        }
        // The output keeps the earlier history and the reason, so Expand and the next attempt's history show why,
        // not only that this step stopped. No step ran, so what earlier runs prepared still holds: a wait keeps the
        // prepared tree and step records, a failure only the step records (a failed state never carries the tree).
        const transcript = appendWorkspaceSetupTranscript(stateBase.transcript, reason);
        const preparedSteps = stateBase.preparedSteps || [];
        if (status === "required") {
          // Nothing failed: Prepare workspace runs it again as the person who selects it.
          const state = await persist(runtime, sessionId, {
            currentLabel: CONNECTED_PREPARATION_STEP_LABEL,
            diagnostic: reason,
            finishedAt: "",
            preparedSteps,
            preparedTree: stateBase.preparedTree,
            recipeHash: "",
            resourceIdentity: stateBase.resourceIdentity,
            startedAt: "",
            status,
            transcript
          }, renewal);
          return { completion: null, state };
        }
        const state = await failed(runtime, sessionId, {
          currentLabel: CONNECTED_PREPARATION_STEP_LABEL,
          diagnostic: reason,
          preparedSteps,
          renewal,
          transcript
        });
        return { completion: null, state };
      }
    }

    if (toText(setup?.status) === "unconfigured") {
      const state = await persistInspectedState(runtime, sessionId, stateBase, {
        currentLabel: "",
        diagnostic: "",
        finishedAt: "",
        recipeHash: "",
        startedAt: "",
        status: "unconfigured"
      }, renewal);
      return { completion: null, state };
    }
    if (toText(setup?.status) !== "ready") {
      const ambiguous = diagnosticsInclude(
        setup?.diagnostics,
        GENESIS_STACK_SECTION_AMBIGUOUS
      );
      const state = await persistInspectedState(runtime, sessionId, stateBase, {
        currentLabel: "",
        diagnostic: diagnosticText(setup?.diagnostics) || "Vibe64 could not select one workspace preparation recipe.",
        finishedAt: new Date().toISOString(),
        recipeHash: "",
        startedAt: "",
        status: ambiguous ? "ambiguous" : "failed"
      }, renewal);
      return { completion: null, state };
    }

    let recipe;
    try {
      recipe = preparedRecipe(setup, sourcePath);
    } catch (error) {
      const state = await persistInspectedState(runtime, sessionId, stateBase, {
        currentLabel: "",
        diagnostic: toText(error?.message),
        finishedAt: new Date().toISOString(),
        recipeHash: "",
        startedAt: "",
        status: "failed"
      }, renewal);
      return { completion: null, state };
    }
    let preparedEnvironment;
    // A typed connected dependency no longer in effect runs the recipe again, whatever it last did.
    const connected = await setupExecution.connectedInEffect(setup, session);
    // Update marks preparation required before it changes the source. When it left the very tree a
    // successful preparation recorded (nothing came in, or it was undone), that preparation still holds:
    // only its resources are checked, as for any succeeded one.
    const samePrepared = connected.inEffect && !migrationTranscript && retry !== true && stateBase.status === "required" &&
      stateBase.preparedTree?.recipeHash === recipe.recipeHash &&
      samePreparedTree(await setupExecution.currentTree({ runtime, session, setup, sourcePath }), stateBase.preparedTree);
    if (samePrepared) stateBase = { ...stateBase, diagnostic: "", recipeHash: recipe.recipeHash, status: "succeeded" };
    const reused = async () => ({
      completion: null,
      state: samePrepared
        ? await persist(runtime, sessionId, {
          ...stateBase,
          finishedAt: new Date().toISOString(),
          transcript: appendWorkspaceSetupTranscript(stateBase.transcript, "This source is already prepared, so no step runs again.")
        }, renewal)
        : stateBase
    });
    if (
      !migrationTranscript &&
      retry !== true &&
      stateBase.recipeHash === recipe.recipeHash &&
      ((stateBase.status === "succeeded" && connected.inEffect) || (stateBase.status === "failed" && rerunFailed !== true))
    ) {
      if (stateBase.status === "failed") {
        return { completion: null, state: stateBase };
      }
      const environmentStatus = await project.projectEnvironmentStatus({ sessionId, session });
      const sameResources = resourceIdentityMatches(stateBase, environmentStatus);
      if (environmentStatus.status === "ready" && sameResources) return reused();
      if (sameResources && stateBase.resourceIdentity) {
        // Restore host resource readiness separately. Cached application setup
        // is reusable only when its exact resources existed before provisioning.
        try {
          preparedEnvironment = await loadProjectExecutionEnvRecords({
            prepare: true,
            reusePrepared: true,
            includeResourceConfiguration: true,
            project,
            session,
            target: "workspace-setup"
          });
          const restoredSetup = await runnerState.inspect({
            session,
            projectRoot: sourcePath,
            environment: await runtime.resolvePromptEnvironment()
          });
          if (restoredSetup?.status !== "ready" || restoredSetup.recipeHash !== recipe.recipeHash) {
            throw new Error("Workspace setup changed while preparing its environment. Retry preparation to run the current steps.");
          }
          const restored = await project.projectEnvironmentStatus({ sessionId, session });
          if (restored.status !== "ready") {
            throw new Error("Project environment is not ready. Correct its configuration and retry preparation.");
          }
          if (preparedEnvironment.resourcePreparation?.preserved === true &&
              preparedEnvironment.resourcePreparation.identity === stateBase.resourceIdentity &&
              restored.resourcePreparation?.identity === stateBase.resourceIdentity) {
            return reused();
          }
        } catch (error) {
          return {
            completion: null,
            state: await failed(runtime, sessionId, {
              currentLabel: "Prepare project environment",
              diagnostic: toText(error?.message),
              recipeHash: recipe.recipeHash,
              renewal,
              transcript: stateBase.transcript,
              redactionSecrets: operationRedactionSecrets(projectExecutionEnvFromRecords(preparedEnvironment || {})),
              resourceAdmissionId: error?.details?.admission?.id
            })
          };
        }
      }
    }
    const startedAt = migrationStartedAt || new Date().toISOString();
    const currentLabel = safeSetupLabel(recipe.steps[0].label);
    const startedAgain = !connected.inEffect && retry !== true && stateBase.recipeHash === recipe.recipeHash;
    const attemptLabel = migrationTranscript || attemptStarted
      ? ""
      : startedAgain
        ? `Workspace preparation started again. ${connected.reason}`
        : stateBase.transcript
          ? (retry === true || (rerunFailed === true && stateBase.status === "failed")
              ? "Workspace preparation retry started."
              : "Workspace preparation started for updated configuration.")
          : "Workspace preparation started.";
    const transcript = appendWorkspaceSetupTranscript(
      stateBase.transcript,
      attemptLabel,
      ...connectedUpdates,
      stepStatus(currentLabel, "Running")
    );
    const state = await persist(runtime, sessionId, {
      currentLabel,
      diagnostic: "",
      finishedAt: "",
      recipeHash: recipe.recipeHash,
      startedAt,
      status: "running",
      transcript
    }, renewal);
    const context = {
      currentLabel,
      recipeHash: recipe.recipeHash,
      redactionSecrets: [],
      renewal,
      projectContext,
      runtime,
      runKey,
      startedAt,
      transcript
    };
    const completion = setupExecution.observe(
      sessionId,
      inProjectContext(projectContext, () => setupExecution.execute({
        context,
        // An explicit retry (Prepare workspace) runs every step, as does the first run after a migration.
        preparedSteps: retry === true || migrationTranscript ? [] : stateBase.preparedSteps || [],
        recipe,
        runtime,
        session,
        signal,
        sourcePath,
        startedAt,
        preparedEnvironment
      })),
      context
    );
    return { completion, state };
  }

  return Object.freeze({
    start
  });
}

export {
  createWorkspaceSetupStart
};
