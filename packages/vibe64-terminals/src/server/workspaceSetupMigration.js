import { sanitizeOperationText } from "@local/vibe64-core/server/logging";
import { withGenesisCommandShim } from "@local/vibe64-genesis/server";
import {
  workspaceSetupState,
  workspaceSetupTranscript
} from "@local/vibe64-runtime/server/workspaceSetupState";

import { commitVibe64Change, sourceChangedPaths } from "./agentGuidanceCommit.js";
import { withSessionSpeaker } from "./sessionCommitIdentityRecord.js";
import { vibe64RuntimePacks } from "./vibe64OutputTargets.js";
import { loadProjectExecutionEnv } from "./projectExecutionEnv.js";
import { failed, persist } from "./workspaceSetupRecords.js";
import {
  WORKSPACE_SETUP_COMMAND_TIMEOUT_MS,
  appendWorkspaceSetupTranscript,
  capturedCommandOutput,
  commandDiagnostic,
  operationRedactionSecrets,
  stepStatus
} from "./workspaceSetupRules.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").WorkspaceSetupRunnerState} WorkspaceSetupRunnerState */

// Where Genesis before 1.12.0 kept its pass record, the files `genesis migrate` converts once.
const PASS_RECORD_FILES = Object.freeze(["genesis/passes.json", "genesis/passes-added.json"]);

/** The project format version `genesis migrate` read, in its summary's words: "unversioned" when the project had none. */
function formatVersion(value) {
  return Number.isInteger(value) ? String(value) : "unversioned";
}

/**
 * The commit message for what `genesis migrate --json` answered it did, named from its own fields: the project format
 * it migrated (`fromVersion` → `toVersion`), the pass record it converted (a pass record file among `changedFiles`),
 * or both. A preparation commits it as Genesis's own record commits are made: a commit of its own on the session's
 * branch, holding only what the migration changed; the session's next Save carries it like any commit.
 */
function migrationCommitMessage(answer) {
  const changedFiles = Array.isArray(answer?.changedFiles) ? answer.changedFiles.map(String) : [];
  const formatMigrated = Number.isInteger(answer?.toVersion) && answer.fromVersion !== answer.toVersion;
  const format = formatMigrated ? `${formatVersion(answer.fromVersion)} → ${answer.toVersion}` : "";
  const passRecord = PASS_RECORD_FILES.some((file) => changedFiles.includes(file));
  const subject = format && passRecord
    ? `Genesis project format ${format} and 1.12 pass record`
    : format ? `Genesis project format ${format}`
      : passRecord ? "Genesis 1.12 pass record" : "Genesis project migration";
  const merged = changedFiles.includes(PASS_RECORD_FILES[1]) ? ` (${PASS_RECORD_FILES[1]} merged into ${PASS_RECORD_FILES[0]})` : "";
  const did = [
    format ? `migrated the project's Genesis format from ${formatVersion(answer.fromVersion)} to ${answer.toVersion}` : "",
    passRecord ? `converted the pass record to the form Genesis 1.12 reads${merged}` : "",
    changedFiles.includes(".gitignore") ? "added Genesis's ignores" : ""
  ].filter(Boolean);
  const done = did.length ? `${did.slice(0, -1).join(", ")}${did.length > 1 ? " and " : ""}${did.at(-1)}` : "updated Genesis's project files";
  return [
    subject,
    `\`genesis migrate\` ${done}. Vibe64 committed it while preparing the session's workspace, with only the files the `
      + "migration changed."
  ].join("\n\n");
}

/** A JSON object Genesis answered with, or null. */
function genesisAnswer(text) {
  try {
    const value = JSON.parse(String(text ?? "").trim());
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Genesis's `migrate --json` answer in the words its plain output uses: its summary, changed files and diagnostics. */
function migrationText(answer) {
  const changedFiles = Array.isArray(answer.changedFiles) ? answer.changedFiles.map(String) : [];
  const diagnostics = Array.isArray(answer.diagnostics) ? answer.diagnostics : [];
  return [
    toText(answer.summary),
    ...(changedFiles.length ? ["Changed files:", ...changedFiles.map((file) => `  - ${file}`)] : []),
    ...diagnostics.map((item) => [toText(item?.code), toText(item?.message)].filter(Boolean).join(": "))
  ].filter(Boolean).join("\n");
}

// Why commitVibe64Change made no commit, in a person's words.
const COMMIT_SKIPPED = Object.freeze({
  conflicts: "the session's source holds unresolved conflicts",
  "no-head": "the session's source has no commit yet",
  "operation-in-progress": "a rebase, merge, cherry-pick or revert is unfinished in the session's source"
});

/** The transcript's line for what committing the migration's changes, under `message`, did. */
function migrationCommitLine(message, { committed = [], commit = "", skipped = "", mixed = [] }) {
  if (commit) return `Committed "${message.split("\n")[0]}" (${commit.slice(0, 12)}): ${committed.join(", ")}.`;
  if (skipped === "changed-before") {
    return `Left the migration uncommitted: ${mixed.join(", ")} already held this session's own uncommitted changes, `
      + "and Vibe64 commits only its own. The session's next Save carries them with the rest.";
  }
  if (skipped) return `Left the migration uncommitted (${COMMIT_SKIPPED[skipped] || skipped}); the session's next Save carries it.`;
  return "";
}

/**
 * The Genesis migration a retried outdated project runs before its setup is
 * inspected again.
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {typeof import("@local/vibe64-execution/server").runVibe64Command} dependencies.runCommand
 * @param {WorkspaceSetupRunnerState} dependencies.runnerState
 */
function createWorkspaceSetupMigration({
  project,
  runCommand,
  runnerState
}) {
  /**
   * Runs `genesis migrate --json` for a retried outdated project, or a project
   * whose pass record Genesis converts once (`why`, the transcript's first
   * line), commits what it changed as a commit of its own (commitMigration),
   * then reinspects it. Returns { state } when the migration or reinspection
   * failed; a commit that could not be made never fails it.
   */
  async function runGenesisMigration({
    runtime, session, sessionId, sourcePath, previous, renewal, why = "Workspace preparation retry started."
  }) {
    const currentLabel = "Migrate Genesis project";
    const migrationStartedAt = new Date().toISOString();
    let migrationTranscript = appendWorkspaceSetupTranscript(
      previous.transcript,
      why,
      stepStatus(currentLabel, "Running")
    );
    await persist(runtime, sessionId, {
      currentLabel,
      diagnostic: "",
      finishedAt: "",
      recipeHash: "",
      startedAt: migrationStartedAt,
      status: "running",
      transcript: migrationTranscript
    }, renewal);

    let projectEnv = {};
    let redactionSecrets = [];
    try {
      projectEnv = await loadProjectExecutionEnv({
        prepare: true,
        project,
        session,
        target: "workspace-setup"
      });
      redactionSecrets = operationRedactionSecrets(projectEnv);
      migrationTranscript = workspaceSetupTranscript(sanitizeOperationText(
        migrationTranscript,
        redactionSecrets
      ));
      const migrationRuntime = vibe64RuntimePacks(["nodejs", "git"]);
      if (!migrationRuntime.available) {
        throw new Error(migrationRuntime.disabledReason);
      }
      const changedBefore = await sourceChangedPaths(sourcePath).catch(() => null);
      const result = await runCommand({
        actor: "app",
        allowedRoots: [sourcePath],
        args: ["migrate", "--json"],
        baseEnv: await runtime.resolvePromptEnvironment(),
        command: "genesis",
        cwd: sourcePath,
        envPolicy: "project",
        gitSafeDirectories: [sourcePath],
        mode: "capture",
        project: {
          runtimeConfigEnv: projectEnv
        },
        purpose: "source",
        runtimes: migrationRuntime.runtimes,
        shimDirs: withGenesisCommandShim(),
        timeout: WORKSPACE_SETUP_COMMAND_TIMEOUT_MS
      });
      const answer = result?.ok === true ? genesisAnswer(result.stdout) : null;
      migrationTranscript = appendWorkspaceSetupTranscript(
        migrationTranscript,
        capturedCommandOutput(answer ? { output: migrationText(answer) } : result, redactionSecrets)
      );
      if (result?.ok !== true) {
        const state = await failed(runtime, sessionId, {
          currentLabel,
          diagnostic: commandDiagnostic(result, currentLabel, redactionSecrets),
          redactionSecrets,
          renewal,
          startedAt: migrationStartedAt,
          transcript: migrationTranscript
        });
        return { state };
      }
      migrationTranscript = appendWorkspaceSetupTranscript(
        migrationTranscript,
        sanitizeOperationText(await commitMigration({ answer, changedBefore, session, sourcePath }), redactionSecrets)
      );
      migrationTranscript = appendWorkspaceSetupTranscript(
        migrationTranscript,
        stepStatus(currentLabel, "Succeeded", redactionSecrets)
      );
    } catch (migrationError) {
      const state = await failed(runtime, sessionId, {
        currentLabel,
        diagnostic: toText(migrationError?.message) || "Genesis project migration failed.",
        redactionSecrets,
        renewal,
        startedAt: migrationStartedAt,
        transcript: migrationTranscript
      });
      return { state };
    }

    let setup;
    try {
      setup = await runnerState.inspect({
        session,
        environment: await runtime.resolvePromptEnvironment(),
        projectRoot: sourcePath
      });
    } catch (inspectionError) {
      const state = await persist(runtime, sessionId, {
        currentLabel: "",
        diagnostic: sanitizeOperationText(
          toText(inspectionError?.message) || "Vibe64 could not inspect the migrated workspace preparation.",
          redactionSecrets
        ),
        finishedAt: new Date().toISOString(),
        recipeHash: "",
        startedAt: migrationStartedAt,
        status: "failed",
        transcript: migrationTranscript
      }, renewal);
      return { state };
    }
    return {
      migrationStartedAt,
      migrationTranscript,
      setup,
      stateBase: workspaceSetupState({
        ...previous,
        currentLabel: "",
        diagnostic: "",
        finishedAt: "",
        startedAt: migrationStartedAt,
        status: "running",
        transcript: migrationTranscript
      })
    };
  }

  /**
   * Commits the files `genesis migrate` reports it changed, as the session's speaker, under the message naming what it
   * did (migrationCommitMessage), and says what it did: never a path that held the session's own changes before it ran
   * (`changedBefore`, unread when null), never one it did not report. One that cannot be committed stays as the
   * migration left it, and the preparation goes on.
   */
  async function commitMigration({ answer, changedBefore, session, sourcePath }) {
    if (!answer) return migrationCommitLine("", { skipped: "Genesis's answer named no changed files" });
    if (!changedBefore) {
      return migrationCommitLine("", { skipped: "Vibe64 could not read the session's changes before it ran" });
    }
    const message = migrationCommitMessage(answer);
    try {
      const changedFiles = Array.isArray(answer.changedFiles) ? answer.changedFiles.map(String) : [];
      return migrationCommitLine(message, await withSessionSpeaker(session, () => commitVibe64Change(sourcePath, changedFiles, {
        changedBefore,
        includeNew: true,
        message
      })));
    } catch (error) {
      return migrationCommitLine(message, { skipped: toText(error?.message) || "Git refused the commit" });
    }
  }

  return Object.freeze({
    runGenesisMigration
  });
}

export {
  createWorkspaceSetupMigration
};
