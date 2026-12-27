import { lstat, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { commandFailureMessage } from "@local/vibe64-core/server/commandFailureDetail";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { canonicalJson } from "./content.js";
import { declaredStepCheck, lessonHasSteps, validateContent } from "./contentSchemas.js";
import { codeStepOf, readDeclaredFiles, verifyStepAuthorship } from "./codeAuthorship.js";
import { trainingFailure } from "./errors.js";
import { pinnedLessonKey } from "./installedContent.js";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("./types.js").TrainingLearnerState} TrainingLearnerState */
/** @typedef {import("./types.js").InstalledTrainingContent} InstalledTrainingContent */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

const identity = {
  type: "string",
  required: true,
  noTrim: true,
  minLength: 1,
  maxLength: 128,
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$"
};
const uuid = {
  ...identity,
  maxLength: 36,
  pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"
};
// The lesson step whose automatic check runs.
const stepId = { ...identity, maxLength: 64, pattern: "^[a-zA-Z][a-zA-Z0-9-]{0,63}$" };
const inputSchema = createSchema({
  attemptId: { ...uuid, pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" },
  sessionId: identity,
  terminalId: identity,
  observationId: identity,
  instanceId: uuid,
  interactionId: uuid,
  requestId: uuid,
  stepId
});
const codeInputSchema = createSchema({
  attemptId: { ...uuid, pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" },
  sessionId: identity,
  observationId: identity,
  stepId
});
const DEFAULT_CODE_TIMEOUT_SECONDS = 15;
const DEFAULT_ORIENTATION_TIMEOUT_MS = 5000;

/**
 * A 409 check refusal. `fields` keeps what the execution's cleanup owner needs (its execution and private scratch
 * directory) on the error, out of the response.
 * @param {string} message
 * @param {string} code
 * @param {{ cause?: unknown, messageCode?: string, execution?: object, scratch?: string }} [fields]
 */
function failure(message, code, fields = {}) {
  const { cause, messageCode, ...retained } = fields;
  return Object.assign(trainingFailure(message, code, { statusCode: 409, cause, messageCode }), retained);
}

async function canonicalDirectory(directory) {
  if (!path.isAbsolute(directory || "") || !(await lstat(directory)).isDirectory() ||
      await realpath(directory) !== directory) {
    throw failure("The check requires the original canonical session artifact directory.", "VIBE64_TRAINING_CHECK_DIRECTORY_UNSAFE");
  }
}

function activeRun(status, session, input) {
  const terminal = status?.activeTerminal;
  const metadata = terminal?.metadata;
  const source = sessionSourcePath(session);
  if (!source || terminal?.id !== input.terminalId || terminal.status !== "running" || terminal.running !== true ||
      status.output?.state !== "ready" || status.output.targetId !== "app" || status.output.presentationKind !== "web" ||
      metadata?.sessionId !== input.sessionId || metadata.outputTargetId !== "app" ||
      metadata.sessionRoot !== session.sessionRoot || metadata.sessionSourceRoot !== source) {
    throw failure("Use the exact ready App run belonging to this prepared lesson session.", "VIBE64_TRAINING_CHECK_RUN_STALE");
  }
  const target = new URL(metadata.targetUrl);
  if (target.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(target.hostname) ||
      target.username || target.password || target.search || target.hash || !target.port ||
      Number(target.port) !== metadata.port) {
    throw failure("The App run has no valid allocated private loopback origin.", "VIBE64_TRAINING_CHECK_ORIGIN_INVALID");
  }
  const relative = path.relative(source, metadata.runRoot || "");
  if (!path.isAbsolute(metadata.runRoot || "") || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw failure("The App run no longer belongs to this lesson source.", "VIBE64_TRAINING_CHECK_RUN_SOURCE_CHANGED");
  }
  return {
    terminalId: terminal.id,
    origin: target.origin,
    source,
    sessionRoot: session.sessionRoot,
    runRoot: metadata.runRoot,
    port: metadata.port
  };
}

/**
 * The authenticated native observation owner supplies these identities. This
 * facility confirms a server observation, never learner origin or assessment pass.
 * @param {object} dependencies
 * @param {TrainingLearnerState} dependencies.learners
 * @param {InstalledTrainingContent} dependencies.content
 * @param {ProjectService} dependencies.project
 * @param {TerminalsService} dependencies.terminals
 * @param {typeof runVibe64Command} [dependencies.runCommand]
 * @param {number} [dependencies.orientationTimeoutMs] how long the orientation response check may run
 */
function createTrainingDeclaredCheckOwner({
  learners,
  content,
  project,
  terminals,
  runCommand = runVibe64Command,
  orientationTimeoutMs = DEFAULT_ORIENTATION_TIMEOUT_MS
}) {
  async function readAttempt(actor, input) {
    // Only the attempt is used: completion would verify the whole pinned topic again on every read.
    const state = await learners.readState({ actor });
    const attempt = state.progress.attempts.find(value => value.attemptId === state.progress.activeAttemptId);
    if (!attempt || attempt.attemptId !== input.attemptId || attempt.preparation?.phase !== "ready" ||
        attempt.preparation.initialSessionId !== input.sessionId) {
      throw failure("Use this learner's exact active prepared lesson attempt.", "VIBE64_TRAINING_CHECK_ATTEMPT_STALE");
    }
    return attempt;
  }

  async function runOrientationCheck({ actor, signal, ...submitted } = {}) {
    const input = validateContent(inputSchema, submitted, "Native response check identities");
    signal?.throwIfAborted();
    const attempt = await readAttempt(actor, input);
    const pin = pinnedLessonKey(attempt.pin);
    const lesson = await content.readLesson(pin);
    const checkId = responseStepCheck(lesson, input.stepId);
    const declared = await content.readCheck({ ...pin, checkId });
    return project.runInProjectContext(attempt.projectSlug, async () => {
      const runtime = await project.createRuntimeWithoutSource();
      const session = await runtime.getSessionWithoutSource(input.sessionId);
      if (!session || session.sessionId !== input.sessionId) {
        throw failure("The exact prepared lesson session is unavailable.", "VIBE64_TRAINING_CHECK_SESSION_UNAVAILABLE");
      }
      const run = activeRun(await terminals.outputTargetStatus(input.sessionId), session, input);
      const paths = runtime.store.paths(input.sessionId);
      if (paths.sessionRoot !== session.sessionRoot) {
        throw failure("The lesson session artifact identity changed.", "VIBE64_TRAINING_CHECK_SESSION_CHANGED");
      }
      await canonicalDirectory(paths.sessionRoot);
      await mkdir(paths.artifactsRoot, { recursive: true, mode: 0o700 });
      await canonicalDirectory(paths.artifactsRoot);
      const scratch = await mkdtemp(path.join(paths.artifactsRoot, "training-check-"));
      let cleanupSafe = true;
      try {
        for (const file of [declared.file, ...declared.assets]) {
          const relative = file.path.split("/");
          if (relative.some(part => !part || part === "." || part === ".." || part.includes("\\")) || path.isAbsolute(file.path)) {
            throw failure("The installed check has an unsafe file path.", "VIBE64_TRAINING_CHECK_PATH_UNSAFE");
          }
          const destination = path.join(scratch, ...relative);
          await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
          await writeFile(destination, file.bytes, { flag: "wx", mode: 0o400 });
        }
        signal?.throwIfAborted();
        const before = await readAttempt(actor, input);
        const beforeSession = await runtime.getSessionWithoutSource(input.sessionId);
        const beforeRun = activeRun(await terminals.outputTargetStatus(input.sessionId), beforeSession || {}, input);
        if (canonicalJson(before.pin) !== canonicalJson(attempt.pin) ||
            before.projectSlug !== attempt.projectSlug ||
            canonicalJson(beforeRun) !== canonicalJson(run)) {
          throw failure("The lesson or App run changed before check execution.", "VIBE64_TRAINING_CHECK_CHANGED_BEFORE_RUN");
        }
        cleanupSafe = false;
        const result = await runCommand({
          actor: "daemon",
          command: "node",
          args: [path.join(scratch, declared.file.path)],
          cwd: scratch,
          allowedRoots: [scratch],
          project: { slug: attempt.projectSlug },
          session,
          inheritProcessEnv: false,
          baseEnv: {},
          envPolicy: "project",
          purpose: "output",
          runtimes: ["node26"],
          mode: "capture",
          execution: {
            kind: "job",
            lifecycle: "finite",
            operationId: "training-check",
            ownerId: input.observationId,
            projectSlug: attempt.projectSlug,
            sessionId: input.sessionId
          },
          input: JSON.stringify({
            origin: run.origin,
            instanceId: input.instanceId,
            interactionId: input.interactionId,
            requestId: input.requestId
          }),
          timeout: orientationTimeoutMs,
          maxBuffer: 4096,
          signal
        });
        cleanupSafe = Boolean(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(result?.execution?.id || "") &&
          ["finished", "rejected"].includes(result.execution.state) &&
          !["vibe64_execution_drain_failed", "vibe64_execution_cleanup_required"].includes(result.code));
        if (!cleanupSafe) {
          throw failure(
            "The check execution scope could not be proven empty. Its private files are retained for the original execution cleanup owner.",
            "VIBE64_TRAINING_CHECK_CLEANUP_REQUIRED",
            { execution: result?.execution, scratch }
          );
        }
        signal?.throwIfAborted();
        const current = await readAttempt(actor, input);
        const freshSession = await runtime.getSessionWithoutSource(input.sessionId);
        const freshRun = activeRun(await terminals.outputTargetStatus(input.sessionId), freshSession || {}, input);
        if (canonicalJson(current.pin) !== canonicalJson(attempt.pin) ||
            current.projectSlug !== attempt.projectSlug ||
            canonicalJson(freshRun) !== canonicalJson(run)) {
          throw failure(
            "The lesson or App run changed while its check was executing. Repeat the actual application interaction.",
            "VIBE64_TRAINING_CHECK_CHANGED_DURING_RUN"
          );
        }
        const stdout = String(result.stdout ?? "");
        if (result.timedOut || result.signal || result.code || Buffer.byteLength(stdout) > 4096 || String(result.stderr || "").trim()) {
          throw failure(
            commandFailureMessage("The declared check did not return a bounded successful execution result.", result),
            result.code || "VIBE64_TRAINING_CHECK_FAILED"
          );
        }
        let row = null;
        try {
          row = JSON.parse(stdout.trim());
        } catch { /* Not one JSON row: refused below. */ }
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          throw failure(
            commandFailureMessage("The check result is not one JSON object.", result),
            "VIBE64_TRAINING_CHECK_RESULT_INVALID"
          );
        }
        if (result.exitCode === 1 &&
            result.ok === false &&
            canonicalJson(Object.keys(row).sort()) === canonicalJson(["check", "outcome", "reason"]) &&
            row.check === checkId && row.outcome === "incomplete" && typeof row.reason === "string" && row.reason.length <= 256) {
          return { checkResult: { check: checkId, observationId: input.observationId, outcome: "not-yet-passed" }, reason: row.reason };
        }
        if (result.exitCode !== 0 ||
            result.ok !== true ||
            canonicalJson(Object.keys(row).sort()) !== canonicalJson([
              "check",
              "instanceId",
              "interactionId",
              "message",
              "outcome",
              "requestId"
            ]) ||
            row.check !== checkId || row.outcome !== "verified" || row.instanceId !== input.instanceId || row.interactionId !== input.interactionId ||
            row.requestId !== input.requestId || typeof row.message !== "string" || !row.message || row.message.length > 256) {
          throw failure(
            commandFailureMessage("The check result does not match this exact server interaction.", result),
            "VIBE64_TRAINING_CHECK_RESULT_INVALID"
          );
        }
        return { checkResult: { check: checkId, observationId: input.observationId, outcome: "passed" } };
      } catch (error) {
        if (!cleanupSafe && error.code !== "VIBE64_TRAINING_CHECK_CLEANUP_REQUIRED") {
          throw failure(
            "The check execution did not return scope-empty proof. Its private files are retained for the original execution cleanup owner.",
            "VIBE64_TRAINING_CHECK_CLEANUP_REQUIRED",
            {
              cause: error,
              messageCode: "VIBE64_TRAINING_CHECK_SCOPE_PROOF_MISSING",
              scratch
            }
          );
        }
        throw error;
      } finally {
        if (cleanupSafe) await removeTree(scratch);
      }
    });
  }

  /**
   * A version 2 step's automatic response check: an exercise interaction check
   * (not a code check) declared by the exact pinned lesson.
   */
  function responseStepCheck(lesson, id) {
    const step = lessonHasSteps(lesson.lesson) ? lesson.lesson.steps?.find(value => value.id === id) : null;
    const check = declaredStepCheck(lesson.lesson, step);
    if (!check || check.kind === "code") {
      throw failure("This lesson step does not declare an exercise response check.", "VIBE64_TRAINING_RESPONSE_CHECK_UNDECLARED");
    }
    return check.id;
  }

  function safeRelative(file) {
    const relative = file.split("/");
    if (relative.some(part => !part || part === "." || part === ".." || part.includes("\\")) || path.isAbsolute(file)) {
      throw failure("The installed code check has an unsafe file path.", "VIBE64_TRAINING_CODE_CHECK_PATH_UNSAFE");
    }
    return relative;
  }

  /**
   * The step's own declared files; the ledger baseline is the entered step.
   */
  function openCodeStep(lesson, id) {
    const code = codeStepOf(lesson, id);
    if (!code) throw failure("This lesson step does not declare a code check.", "VIBE64_TRAINING_CODE_CHECK_UNDECLARED");
    return code;
  }

  /**
   * A code check runs the pinned check on a private copy: the pinned exercise
   * bytes, overlaid only by the learner's current bytes of the declared files.
   * Agent edits elsewhere cannot change the result; a broken authorship chain
   * in a declared file never runs and is an automatic not-yet-passed.
   */
  async function runCodeCheck({ actor, signal, ...submitted } = {}) {
    const input = validateContent(codeInputSchema, submitted, "Native code check identities");
    signal?.throwIfAborted();
    const attempt = await readAttempt(actor, input);
    const pin = pinnedLessonKey(attempt.pin);
    const lesson = await content.readLesson(pin);
    const { check, files: declaredFiles } = openCodeStep(lesson, input.stepId);
    const declared = await content.readCheck({ ...pin, checkId: check.id });
    const exercise = await content.readExercise(pin);
    const result = (outcome, extra = {}) => ({ checkResult: { check: check.id, observationId: input.observationId, outcome }, ...extra });
    const sameAttempt = current => canonicalJson(current.pin) === canonicalJson(attempt.pin) && current.projectSlug === attempt.projectSlug;
    return project.runInProjectContext(attempt.projectSlug, async () => {
      const runtime = await project.createRuntimeWithoutSource();
      const session = await runtime.getSessionWithoutSource(input.sessionId);
      if (!session || session.sessionId !== input.sessionId) {
        throw failure("The exact prepared lesson session is unavailable.", "VIBE64_TRAINING_CHECK_SESSION_UNAVAILABLE");
      }
      const paths = runtime.store.paths(input.sessionId);
      if (paths.sessionRoot !== session.sessionRoot) {
        throw failure("The lesson session artifact identity changed.", "VIBE64_TRAINING_CHECK_SESSION_CHANGED");
      }
      const files = await readDeclaredFiles(sessionSourcePath(session), declaredFiles);
      const checked = files.map(file => ({ path: file.path, sha256: file.sha256 }));
      const ledger = await learners.readCodeLedger({ actor, attemptId: attempt.attemptId });
      const authorship = verifyStepAuthorship(ledger, input.stepId, files);
      if (!authorship.intact) {
        return result("not-yet-passed", {
          authorship: "other",
          files: checked,
          reason: authorship.missingBaseline
            ? "needs an independent attempt: this step has no recorded starting files. Open the step again, then make your change."
            : authorship.unchanged
              ? `needs your own change: edit ${authorship.files.join(", ")} yourself in Dashboard → Files during this step, then press Check now`
              : `needs an independent attempt: other edits detected in ${authorship.files.join(", ")}`
        });
      }
      const filesHash = sha256Hex(canonicalJson(checked));
      await canonicalDirectory(paths.sessionRoot);
      await mkdir(paths.artifactsRoot, { recursive: true, mode: 0o700 });
      await canonicalDirectory(paths.artifactsRoot);
      const scratch = await mkdtemp(path.join(paths.artifactsRoot, "training-code-check-"));
      const exerciseRoot = exercise.sourcePath === "." ? "" : exercise.sourcePath;
      const exerciseRelative = file => exerciseRoot ? `${exerciseRoot}/${file}` : file;
      let cleanupSafe = true;
      try {
        const learnerBytes = new Map(files.map(file => [file.path, file.bytes]));
        const inputs = [...exercise.files.map(file => ({
          path: exerciseRelative(file.path),
          bytes: learnerBytes.get(file.path) ?? file.bytes
        })),
        declared.file, ...declared.assets];
        for (const file of inputs) {
          const destination = path.join(scratch, ...safeRelative(file.path));
          await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
          await writeFile(destination, file.bytes, { flag: "wx", mode: 0o600 });
        }
        signal?.throwIfAborted();
        if (!sameAttempt(await readAttempt(actor, input))) {
          throw failure("The lesson changed before its code check ran.", "VIBE64_TRAINING_CODE_CHECK_CHANGED_BEFORE_RUN");
        }
        const timeoutSeconds = check.timeoutSeconds || DEFAULT_CODE_TIMEOUT_SECONDS;
        const cwd = path.join(scratch, ...(exerciseRoot ? exerciseRoot.split("/") : []));
        cleanupSafe = false;
        const run = await runCommand({
          actor: "daemon",
          command: "node",
          args: [path.join(scratch, ...safeRelative(declared.file.path))],
          cwd,
          allowedRoots: [scratch],
          project: { slug: attempt.projectSlug },
          session,
          inheritProcessEnv: false,
          baseEnv: {},
          envPolicy: "project",
          purpose: "output",
          runtimes: ["node26"],
          mode: "capture",
          execution: {
            kind: "job",
            lifecycle: "finite",
            operationId: "training-code-check",
            ownerId: input.observationId,
            projectSlug: attempt.projectSlug,
            sessionId: input.sessionId
          },
          input: JSON.stringify({ check: check.id, filesHash, files: checked }),
          timeout: timeoutSeconds * 1000,
          maxBuffer: 4096,
          signal
        });
        cleanupSafe = Boolean(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(run?.execution?.id || "") &&
          ["finished", "rejected"].includes(run.execution.state) &&
          !["vibe64_execution_drain_failed", "vibe64_execution_cleanup_required"].includes(run.code));
        if (!cleanupSafe) {
          throw failure(
            "The check execution scope could not be proven empty. Its private files are retained for the original execution cleanup owner.",
            "VIBE64_TRAINING_CHECK_CLEANUP_REQUIRED",
            { execution: run?.execution, scratch }
          );
        }
        signal?.throwIfAborted();
        if (!sameAttempt(await readAttempt(actor, input))) {
          throw failure(
            "The lesson changed while its code check was running. Check your code again.",
            "VIBE64_TRAINING_CODE_CHECK_CHANGED_DURING_RUN"
          );
        }
        if (run.timedOut) {
          return result("not-yet-passed", {
            authorship: "learner",
            files: checked,
            reason: `The check stopped after ${timeoutSeconds} seconds. Your code may never finish, for example because of an endless loop.`
          });
        }
        const stdout = String(run.stdout ?? "");
        if (run.signal || run.code || Buffer.byteLength(stdout) > 4096) {
          throw failure(
            "The declared code check did not return a bounded execution result.",
            run.code || "VIBE64_TRAINING_CODE_CHECK_FAILED"
          );
        }
        let row = null;
        try {
          row = JSON.parse(stdout.trim());
        } catch { /* Learner code may crash the check before it reports. */ }
        const keys = row && typeof row === "object" && !Array.isArray(row) ? canonicalJson(Object.keys(row).sort()) : "";
        if (row && Object.hasOwn(row, "filesHash") && row.filesHash !== filesHash) {
          throw failure("The code check result does not belong to the files it was given.", "VIBE64_TRAINING_CODE_CHECK_RESULT_MISMATCH");
        }
        if (run.exitCode === 0 && run.ok === true && keys === canonicalJson(["check", "filesHash", "outcome"]) &&
            row.check === check.id && row.outcome === "verified") {
          return result("passed", { authorship: "learner", files: checked });
        }
        if (run.exitCode === 1 && keys === canonicalJson(["check", "filesHash", "outcome", "reason"]) && row.check === check.id &&
            row.outcome === "incomplete" && typeof row.reason === "string" && row.reason.trim() && row.reason.length <= 256) {
          return result("not-yet-passed", { authorship: "learner", files: checked, reason: row.reason });
        }
        if (run.exitCode !== 0 && !row) {
          return result("not-yet-passed", {
            authorship: "learner",
            files: checked,
            reason: "The check could not finish with your code: it stopped with an error before reporting a result."
          });
        }
        throw failure("The code check returned an unexpected result.", "VIBE64_TRAINING_CODE_CHECK_RESULT_INVALID");
      } catch (error) {
        if (!cleanupSafe && error.code !== "VIBE64_TRAINING_CHECK_CLEANUP_REQUIRED") {
          throw failure(
            "The check execution did not return scope-empty proof. Its private files are retained for the original execution cleanup owner.",
            "VIBE64_TRAINING_CHECK_CLEANUP_REQUIRED",
            {
              cause: error,
              messageCode: "VIBE64_TRAINING_CHECK_SCOPE_PROOF_MISSING",
              scratch
            }
          );
        }
        throw error;
      } finally {
        if (cleanupSafe) await removeTree(scratch);
      }
    });
  }

  return Object.freeze({
    runOrientationCheck,
    runCodeCheck
  });
}

export { createTrainingDeclaredCheckOwner };
