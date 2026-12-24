import { createHash } from "node:crypto";
import path from "node:path";

import { pathInsideOrEqual } from "@local/vibe64-core/server/core";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { commandFailureStatus } from "@local/vibe64-core/server/commandFailureDetail";
import { createStreamingLogSanitizer, sanitizeOperationText } from "@local/vibe64-core/server/logging";
import { workspaceSetupTranscript } from "@local/vibe64-runtime/server/workspaceSetupState";

import { vibe64RuntimePacks } from "./vibe64OutputTargets.js";
import { terminalNamespace } from "./terminalShared.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const WORKSPACE_SETUP_COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const WORKSPACE_SETUP_RUN_NAMESPACE = "vibe64-workspace-setup";
const CONNECTED_PREPARATION_LABEL = "Preparing connected repositories";
// The step a preparation names when it stops at the connected repositories.
const CONNECTED_PREPARATION_STEP_LABEL = "Prepare connected repositories";
// A connected copy is missing, the session has no owner whose GitHub access
// can make it, and no person started this preparation: it waits for one.
const CONNECTED_PREPARATION_PERSON_REQUIRED = "vibe64_connected_copy_person_required";
const WORKSPACE_SETUP_DIAGNOSTIC_LENGTH = 1600;
const DIAGNOSTIC_OMISSION_MARKER = "\n[…]\n";

function diagnosticText(diagnostics = []) {
  return (Array.isArray(diagnostics) ? diagnostics : [])
    .map((diagnostic) => toText(
      typeof diagnostic === "string"
        ? diagnostic
        : diagnostic?.message || diagnostic?.code
    ))
    .find(Boolean) || "";
}

function diagnosticsInclude(diagnostics = [], code = "") {
  return (Array.isArray(diagnostics) ? diagnostics : [])
    .some((diagnostic) => toText(diagnostic?.code) === code);
}

function sha256(value) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/**
 * A recipe step as the runner runs it. A step that names its inputs also has the key its record is kept
 * under: a digest of its command, where and with what it runs, and the inputs it names.
 */
function setupStep(step = {}, index = 0, sourcePath = "") {
  const argv = Array.isArray(step.argv) ? step.argv.map((value) => String(value)) : [];
  if (!toText(argv[0])) {
    throw new Error(`Workspace preparation step ${index + 1} has no command.`);
  }
  const workdir = toText(step.workdir) || ".";
  const cwd = path.resolve(sourcePath, workdir);
  if (!pathInsideOrEqual(sourcePath, cwd)) {
    throw new Error(`Workspace preparation step ${index + 1} has a work directory outside the session source.`);
  }
  const runtimeRequirements = Array.isArray(step.runtimeRequirements) ? step.runtimeRequirements : [];
  const inputs = Array.isArray(step.inputs) && step.inputs.length ? step.inputs.map((input) => String(input)) : null;
  return {
    argv,
    cwd,
    label: toText(step.label) || `Workspace preparation step ${index + 1}`,
    runtimeRequirements,
    // A connected adapter's step: Vibe64 runs it itself, with the step's runtimes.
    ...(step.connectedAdapter ? { connectedAdapter: { ...step.connectedAdapter } } : {}),
    ...(inputs ? { inputs, recordKey: sha256(JSON.stringify({ argv, inputs, runtimeRequirements, workdir })) } : {})
  };
}

/** What a step's record holds: what its inputs held and the resources it ran on. */
function stepRecordValue(inputs = "", resources = "") {
  return sha256(`${inputs}\0${resources}`);
}

function preparedRecipe(setup = {}, sourcePath = "") {
  const recipeHash = toText(setup.recipeHash);
  if (!recipeHash) {
    throw new Error("Vibe64 produced a ready workspace preparation recipe without an identity.");
  }
  const steps = (Array.isArray(setup.steps) ? setup.steps : [])
    .map((step, index) => setupStep(step, index, sourcePath));
  if (steps.length < 1) {
    throw new Error("Vibe64 produced a ready workspace preparation recipe without any steps.");
  }
  const runtime = vibe64RuntimePacks([
    ...(Array.isArray(setup.runtimeRequirements) ? setup.runtimeRequirements : []),
    ...steps.flatMap((step) => step.runtimeRequirements)
  ]);
  if (!runtime.available) {
    throw new Error(runtime.disabledReason);
  }
  return {
    recipeHash,
    runtimes: runtime.runtimes,
    steps
  };
}

function operationRedactionSecrets(env = {}) {
  return [...new Set(Object.values(
    env && typeof env === "object" && !Array.isArray(env) ? env : {}
  ).map((value) => String(value ?? "")).filter((value) => value.length >= 4))];
}

function safeSetupLabel(value = "", secrets = []) {
  return sanitizeOperationText(toText(value), secrets)
    .replace(/\s+/gu, " ")
    .slice(0, 160);
}

function capturedCommandOutput(result = {}, secrets = []) {
  const combined = String(result.output ?? "");
  // A step stopped from outside ends its output with the runner's own line for it, which what it printed lacks.
  const stoppedLine = result.timedOut === true || toText(result.signal) ? toText(result.error) : "";
  const separate = () => [result.stdout, result.stderr, result.error]
    .map((value) => String(value ?? ""))
    .filter(Boolean)
    .join("\n");
  const raw = !combined ? separate()
    : stoppedLine && !combined.includes(stoppedLine) ? `${combined.trimEnd()}\n${stoppedLine}` : combined;
  if (!raw) {
    return "";
  }
  const sanitizer = createStreamingLogSanitizer({ secrets });
  return workspaceSetupTranscript(`${sanitizer.push(raw)}${sanitizer.flush()}`);
}

function appendWorkspaceSetupTranscript(transcript = "", ...entries) {
  return workspaceSetupTranscript([
    transcript,
    ...entries
  ].map((entry) => String(entry ?? "").trim()).filter(Boolean).join("\n"));
}

function stepStatus(label = "", status = "", secrets = []) {
  return `[${safeSetupLabel(label, secrets) || "Workspace preparation"}] ${status}.`;
}

/**
 * A long failure keeps its opening (where most tools state the error) and its
 * end, joined by a visible marker; the tail starts on a whole line, never
 * mid-word.
 */
function boundedDiagnostic(output = "", maxLength = WORKSPACE_SETUP_DIAGNOSTIC_LENGTH) {
  if (output.length <= maxLength) return output;
  const half = Math.floor((maxLength - DIAGNOSTIC_OMISSION_MARKER.length) / 2);
  const tail = output.slice(-half);
  const lineStart = tail.indexOf("\n");
  return `${output.slice(0, half).trimEnd()}${DIAGNOSTIC_OMISSION_MARKER}${
    lineStart >= 0 && lineStart < tail.length - 1 ? tail.slice(lineStart + 1) : tail}`;
}

// The migration tool's refusal (knex) when the database records migrations the session's code doesn't have.
const MISSING_MIGRATIONS = /The migration directory is corrupt, the following files are missing: ([^\n]+)/u;

/**
 * The migrations a step's diagnostic says the database has and the code lacks, or none.
 * @param {string} diagnostic
 */
function missingMigrations(diagnostic = "") {
  const listed = MISSING_MIGRATIONS.exec(String(diagnostic))?.[1] || "";
  return listed.split(",").map((name) => name.trim()).filter(Boolean);
}

/**
 * What a session reads when the database its project's sessions share has migrations its code lacks: another
 * session applied them, and the two ways out.
 * @param {string[]} files
 */
function sharedDatabaseMigrationsDiagnostic(files) {
  return `This project's sessions share one development database, and it has migrations this session's code doesn't `
    + `have: ${files.join(", ")}. Another session sharing this database applied them from work that isn't saved yet. `
    + "Save that session's work, then update this session and retry; or switch the project to a separate database "
    + "for each session in Project settings, then retry.";
}

/**
 * How a step was stopped from outside, its time limit or a signal, as a sentence; "" for a step that exited.
 * @param {object} result
 * @param {string} safeLabel
 */
function stoppedStep(result, safeLabel) {
  if (result.timedOut === true) return `${safeLabel} timed out after ${WORKSPACE_SETUP_COMMAND_TIMEOUT_MS / 60_000} minutes.`;
  return toText(result.signal) ? `${safeLabel} ${commandFailureStatus(result)}.` : "";
}

function commandDiagnostic(result = {}, label = "", secrets = []) {
  const output = toText(sanitizeOperationText(
    result.stderr || result.error || result.output,
    secrets
  ));
  // A program that isn't installed fails before it runs: say that, not "spawn x ENOENT".
  const absent = /\bspawn (\S+) ENOENT\b/u.exec(output)?.[1];
  if (absent) {
    return `Vibe64 couldn't find ${absent.split("/").pop()} on this computer, so this step couldn't run.`;
  }
  const safeLabel = safeSetupLabel(label, secrets) || "Workspace preparation";
  // A step stopped from outside says so first: what it printed before (a warning, say) is not why it ended.
  const stopped = stoppedStep(result, safeLabel);
  if (stopped) {
    return output ? boundedDiagnostic(`${stopped}\n${output}`) : stopped;
  }
  if (output) {
    return boundedDiagnostic(output);
  }
  return `${safeLabel} exited with code ${Number(result.exitCode) || 1}.`;
}

/**
 * The cached run still matches the host resources only when both name the same
 * resource preparation, or neither has one.
 */
function resourceIdentityMatches(state = {}, environmentStatus = {}) {
  return Object.hasOwn(environmentStatus, "resourcePreparation")
    ? Boolean(state.resourceIdentity && state.resourceIdentity === environmentStatus.resourcePreparation?.identity)
    : !state.resourceIdentity;
}

function inProjectContext(projectContext, callback) {
  return projectContext ? runWithProjectRequestContext(projectContext, callback) : callback();
}

function workspaceSetupRunKey(sessionId = "") {
  return terminalNamespace(WORKSPACE_SETUP_RUN_NAMESPACE, sessionId);
}

export {
  CONNECTED_PREPARATION_LABEL,
  CONNECTED_PREPARATION_PERSON_REQUIRED,
  CONNECTED_PREPARATION_STEP_LABEL,
  WORKSPACE_SETUP_COMMAND_TIMEOUT_MS,
  appendWorkspaceSetupTranscript,
  capturedCommandOutput,
  commandDiagnostic,
  diagnosticText,
  missingMigrations,
  sharedDatabaseMigrationsDiagnostic,
  diagnosticsInclude,
  inProjectContext,
  operationRedactionSecrets,
  preparedRecipe,
  resourceIdentityMatches,
  safeSetupLabel,
  setupStep,
  stepRecordValue,
  stepStatus,
  workspaceSetupRunKey
};
