import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { practiceLearnerKey } from "@local/vibe64-core/server/learningSpace";
import { TRAINING_LESSON_IN_PROGRESS_CODE, TRAINING_PRACTICE_AI_REQUIRED_CODE } from "../shared/learnerContract.js";
import { lessonTitle } from "./learningSpace.js";
import { lessonAvailableTo } from "./lessonAvailability.js";
import { conflictFailure } from "./errors.js";
import { pinnedLessonKey } from "./installedContent.js";

/** @typedef {import("./types.js").InstalledTrainingCatalogue} InstalledTrainingCatalogue */
/** @typedef {import("./types.js").InstalledTrainingContent} InstalledTrainingContent */
/** @typedef {import("./types.js").TrainingLearnerState} TrainingLearnerState */
/** @typedef {import("./types.js").TrainingLearningSpace} TrainingLearningSpace */
/** @typedef {ReturnType<typeof import("@local/vibe64-project/server/managedRepository").createManagedProjectRepositoryService>} ManagedProjectRepositoryService */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-sessions/server/types").SessionsService} SessionsService */
/** @typedef {import("@local/vibe64-core/server/types").StudioProjectContext} StudioProjectContext */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

const revisionConflict = () => conflictFailure(
  "Learning state changed. Read the current revision and retry.",
  "VIBE64_TRAINING_STATE_REVISION_CONFLICT",
  409,
  { messageCode: "VIBE64_TRAINING_LESSON_REVISION_CHANGED" }
);
const missingAttempt = () => conflictFailure(
  "This is not your lesson in progress. Nothing was changed.",
  "VIBE64_TRAINING_ATTEMPT_MISSING",
  404,
  { messageCode: "VIBE64_TRAINING_LESSON_NOT_IN_PROGRESS" }
);

// The session owner's refusals for an actor with no usable AI yet (none
// connected, or no model routed). A practice session needs one, so the lesson
// asks the learner to set up their AI and continue the same saved lesson.
const AI_UNAVAILABLE_CODES = new Set(["vibe64_assistant_connection_unavailable", "vibe64_assistant_role_unconfigured"]);
const AI_REQUIRED_MESSAGE = "This lesson's practice project needs your AI, which isn't set up yet. Set up your AI, then press Continue lesson: your lesson waits where it is.";
const aiRequired = cause => conflictFailure(AI_REQUIRED_MESSAGE, TRAINING_PRACTICE_AI_REQUIRED_CODE, 409, { cause });

function requireSuccess(result) {
  if (result?.ok === false) {
    throw conflictFailure(
      result.error || "Exercise preparation failed. Resume the same attempt.",
      result.code || "VIBE64_TRAINING_PREPARATION_FAILED"
    );
  }
  return result;
}

/**
 * Internal orchestration, supplied with the existing owners. Authenticated
 * actions admit actors and pins; neither model input nor HTTP selects paths,
 * initializers, session identities or shell commands here.
 * @param {object} dependencies
 * @param {InstalledTrainingCatalogue} dependencies.catalogue
 * @param {InstalledTrainingContent} dependencies.content
 * @param {TrainingLearnerState} dependencies.learners
 * @param {TrainingLearningSpace} dependencies.learningSpace
 * @param {StudioProjectContext} dependencies.projectContext
 * @param {ManagedProjectRepositoryService} dependencies.projectRepositoryService
 * @param {ProjectService} dependencies.project
 * @param {SessionsService} dependencies.sessions
 * @param {TerminalsService} dependencies.terminals
 * @param {{ warn: (fields: object, message: string) => void }} [dependencies.logger] where a failed follow-up is logged
 * @param {number} [dependencies.followUpRetryMs] how long a follow-up waits before it retries a busy barrier
 */
function createTrainingService({
  catalogue,
  content,
  learners,
  learningSpace,
  projectContext,
  projectRepositoryService,
  project,
  sessions,
  terminals,
  logger = { warn() {} },
  followUpRetryMs = 250
}) {
  /**
   * A lesson starts only in the current lesson format and when this learner
   * can take every required step here (its places exist and are open to them).
   */
  async function requireStartable(actor, pin) {
    const taught = await content.readLesson(pinnedLessonKey(pin));
    if (taught.lesson.schemaVersion !== 3) {
      throw conflictFailure(
        "This lesson's course needs an update before it can start. Update the course in Courses, then start the lesson again.",
        "VIBE64_TRAINING_LESSON_RETIRED"
      );
    }
    if (!lessonAvailableTo(taught, actor)) {
      throw conflictFailure(
        "This lesson needs screens this Vibe64 does not have for you, so it cannot start here. Nothing was changed.",
        "VIBE64_TRAINING_LESSON_UNAVAILABLE_HERE",
        422
      );
    }
  }

  /**
   * One lesson in progress at a time. A different lesson in
   * progress refuses once with its title (the client's one confirmation);
   * archiveCurrent archives it first, under the same admitted revision.
   */
  async function startLesson({ actor, courseId, release, lessonCode, requestId, expectedRevision, archiveCurrent = false } = {}) {
    const approved = await catalogue.readCatalogue();
    const entry = approved.courses.find(value => value.course.courseId === courseId && value.course.release === release);
    if (!entry?.enabled) {
      throw conflictFailure(
        "This exact course release is not enabled on this server. Read the courses again and start from a listed release, or resume your saved lesson.",
        "VIBE64_TRAINING_COURSE_UNAVAILABLE"
      );
    }
    // A preview course is for the workspace owner to review before release;
    // its admitted attempt is otherwise an ordinary saved lesson.
    if (entry.course.status !== "released" && actor?.role !== "owner") {
      throw conflictFailure(
        "This preview course can be tried only by the workspace owner until it is released.",
        "VIBE64_TRAINING_COURSE_PREVIEW",
        403
      );
    }
    const topic = entry.lock.topics.find(value =>
      value.lessons.some(lesson => lesson.code === lessonCode && lesson.status === "published"));
    if (!topic) throw conflictFailure("Choose a published lesson in the approved course release.", "VIBE64_TRAINING_LESSON_UNAVAILABLE");
    const lesson = topic.lessons.find(value => value.code === lessonCode);
    const pin = {
      course: { courseId, release },
      topic: {
        schemaVersion: 1,
        topicId: topic.topicId,
        release: topic.release,
        repository: topic.repository,
        commit: topic.commit,
        topicHash: topic.manifestHash
      },
      lesson: { code: lesson.code, hash: lesson.hash }
    };
    let revision = expectedRevision;
    const saved = await learners.readState({ actor });
    if (!saved.progress.attempts.some(value => value.requestIds?.includes(requestId))) await requireStartable(actor, pin);
    const current = saved.progress.attempts.find(value => value.attemptId === saved.progress.activeAttemptId);
    // The same lesson in progress, or a replayed start, is the learner store's.
    const replay = saved.progress.attempts.some(value => value.requestIds?.includes(requestId));
    if (current && !replay && !isDeepStrictEqual(current.pin, pin)) {
      if (archiveCurrent !== true) {
        // An AppError: the HTTP error response carries only an AppError's details.
        throw new AppError(409, "Another lesson is in progress. Archive it to start this one, or continue it.", {
          code: TRAINING_LESSON_IN_PROGRESS_CODE,
          details: { attemptId: current.attemptId, lessonTitle: await lessonTitle(content, current.pin) }
        });
      }
      if (expectedRevision !== saved.revision) throw revisionConflict();
      await learningSpace.closeAttempt({ actor, attemptId: current.attemptId, archive: true, reason: "archived" });
      revision = (await learners.readState({ actor })).revision;
    }
    return reserveAndPrepare({ actor, requestId, expectedRevision: revision, pin });
  }

  async function reserveAndPrepare({ actor, requestId, expectedRevision, pin }) {
    const reserved = await learners.reserveAttempt({ actor, requestId, expectedRevision, pin });
    if (reserved.attempt.ended) return { ...reserved, previewReady: false };
    await learners.setLearningMode({ actor, on: true });
    return prepareLesson({ actor, attemptId: reserved.attempt.attemptId });
  }

  /**
   * Restart: archive this attempt, then a new attempt of the same pinned
   * lesson with a fresh project, teacher and results. A retry with the same
   * request finishes a stopped restart: the close is resumable and the
   * reservation replays. An archived attempt is restarted only as that retry:
   * the request's new attempt exists, or, when the restart stopped before
   * reserving it, the archived attempt is still the latest with none in
   * progress. Any new attempt is admitted like a start.
   */
  async function restartLesson({ actor, attemptId, requestId, expectedRevision } = {}) {
    const saved = await learners.readState({ actor });
    const { attempts, activeAttemptId } = saved.progress;
    const attempt = attempts.find(value => value.attemptId === attemptId);
    if (!attempt) throw missingAttempt();
    if (!attempt.ended && expectedRevision !== saved.revision) throw revisionConflict();
    const reserved = attempts.find(value => value.requestIds?.includes(requestId));
    if (attempt.ended && (attempt.ended.reason !== "archived" || (reserved
      ? activeAttemptId && reserved.attemptId !== activeAttemptId
      : activeAttemptId || attempts.at(-1) !== attempt))) {
      throw missingAttempt();
    }
    if (!attempt.ended || !reserved) await requireStartable(actor, attempt.pin);
    // For an attempt already archived this finishes a close that stopped part-way.
    await learningSpace.closeAttempt({ actor, attemptId, archive: true, reason: "archived" });
    return reserveAndPrepare({ actor, requestId, expectedRevision: (await learners.readState({ actor })).revision, pin: attempt.pin });
  }

  /**
   * Completing the lesson archives the attempt as one bundle; the
   * learner store keeps the completion. Refused unless every required step passed.
   */
  async function finishLesson({ actor, attemptId, expectedRevision } = {}) {
    const saved = await learners.readState({ actor, includeCompletion: true });
    const attempt = saved.progress.attempts.find(value => value.attemptId === attemptId);
    if (!attempt) throw missingAttempt();
    if (!attempt.ended) {
      if (expectedRevision !== saved.revision) throw revisionConflict();
      if (!(saved.completion && saved.completion.passed >= saved.completion.required)) {
        throw conflictFailure(
          "Pass every required step before finishing this lesson. Nothing was changed.",
          "VIBE64_TRAINING_LESSON_INCOMPLETE"
        );
      }
    }
    return learningSpace.closeAttempt({ actor, attemptId, archive: true, reason: "finished" });
  }

  /**
   * Delete: the project and the teacher conversation go, with no archive.
   */
  async function deleteLesson({ actor, attemptId } = {}) {
    return learningSpace.closeAttempt({ actor, attemptId, archive: false, reason: "deleted" });
  }

  // Creating the exercise session starts the asynchronous Workspace setup, so
  // the first preparation normally returns "preparing". When that exact setup
  // run finishes, recheck the same attempt through prepareLesson, as Resume
  // would; it records ready only when setup is proven.
  const setupFollowUps = new Map();
  function followSetup({ actor, attemptId, setupRun }) {
    if (setupFollowUps.has(attemptId)) return;
    const task = Promise.resolve(setupRun).catch(() => null).then(async () => {
      for (let tries = 1; ; tries++) {
        try {
          return await prepareLesson({ actor, attemptId });
        } catch (error) {
          // A concurrent learning write may briefly hold the preparation barrier: give it time to finish.
          if (error.code !== "VIBE64_TRAINING_PREPARATION_BUSY" || tries >= 3) throw error;
          await new Promise(resolve => setTimeout(resolve, followUpRetryMs * tries));
        }
      }
    }).catch(error => followUpFailed({ actor, attemptId, error })).finally(() => setupFollowUps.delete(attemptId));
    // Resume remains the explicit recovery when this follow-up cannot finish.
    setupFollowUps.set(attemptId, task);
  }

  // A follow-up that could not finish leaves the attempt saying so, so its lesson shows Resume rather than preparing for ever.
  async function followUpFailed({ actor, attemptId, error }) {
    logger.warn({ error, attemptId }, "The exercise's setup finished but its readiness follow-up could not; Resume recovers it.");
    try {
      const current = await learners.resumeAttempt({ actor, attemptId });
      const { phase, initialSessionId, failure } = current.attempt.preparation;
      const code = String(error?.code || "VIBE64_TRAINING_PREPARATION_FAILED").slice(0, 64);
      // The recheck itself already saved this failure, in its own words: they say what to do, so they stay.
      if (phase === "ready" || !initialSessionId || failure?.code === code) return null;
      await learners.recordPreparationFailure({
        actor,
        attemptId,
        expectedRevision: current.revision,
        initialSessionId,
        stage: "setup",
        code,
        message: "Workspace setup finished, but this lesson could not be rechecked. Press Resume to continue the same lesson."
      });
    } catch (cause) {
      logger.warn({ error: cause, attemptId }, "The failed readiness follow-up could not be recorded; Resume recovers it.");
    }
    return null;
  }

  async function prepareLesson({ actor, attemptId } = {}) {
    let setupRun = null;
    const prepared = await learners.runPreparationExclusive({ actor, attemptId }, async () => {
      let saved = await learners.resumeAttempt({ actor, attemptId });
      const lesson = await content.readLesson(pinnedLessonKey(saved.attempt.pin));
      if (!lesson.lesson.exercise) return { ...saved, previewReady: false };
      saved = await learners.beginPreparation({ actor, attemptId, expectedRevision: saved.revision });
      const { attempt } = saved;
      const initialSessionId = attempt.preparation.initialSessionId;
      let stage = "project";
      try {
        const exercise = await content.readExercise(pinnedLessonKey(attempt.pin));
        // The marker keeps its field name practiceId; its value is the attemptId.
        const training = {
          schemaVersion: 2,
          learnerKey: practiceLearnerKey(actor),
          practiceId: attemptId,
          pin: attempt.pin,
          exercise: { kind: "bundled", sourcePath: exercise.sourcePath }
        };
        const prepareExercise = async () => {
          const existing = await projectContext.readWorkspaceProjectState({ slug: attempt.projectSlug });
          let exists = false;
          try {
            await lstat(existing.projectContextRoot);
            exists = true;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (exists || Object.keys(existing.metadata).length) {
            if (!isDeepStrictEqual(existing.metadata.training, training) ||
                existing.metadata.deletion ||
                existing.metadata.repository?.mode !== "managed_git") {
              throw conflictFailure(
                "The reserved exercise project has different or missing ownership. Keep it intact and ask the owner to inspect it; no replacement was created.",
                "VIBE64_TRAINING_EXERCISE_OWNERSHIP_CONFLICT"
              );
            }
          } else {
            if (attempt.preparation.phase === "ready") {
              throw conflictFailure(
                "Your prepared exercise project is missing. Keep your progress and ask the owner to restore it; this attempt cannot silently adopt a replacement.",
                "VIBE64_TRAINING_PROJECT_MISSING"
              );
            }
            requireSuccess(await projectRepositoryService.createManagedGitProject({
              slug: attempt.projectSlug,
              name: `Practice: ${attempt.pin.lesson.code}`,
              training,
              vibe64User: actor
            }, {
              initializeProject: async ({ projectRoot }) => {
              // readExercise already verifies every byte against the installed pin.
              // The managed initializer keeps its Git commit and rollback.
                for (const file of exercise.files) {
                  const relative = file.path;
                  if (!relative ||
                    relative.includes("\\") ||
                    path.posix.isAbsolute(relative) ||
                    relative.split("/").some(part => !part || part === "." || part === ".." || part === ".git")) {
                    throw conflictFailure(
                      "The verified exercise contains an invalid source path. Ask the owner to inspect its content release.",
                      "VIBE64_TRAINING_EXERCISE_PATH_INVALID"
                    );
                  }
                  const destination = path.join(projectRoot, relative);
                  await mkdir(path.dirname(destination), { recursive: true });
                  await writeFile(destination, file.bytes, { flag: "wx" });
                }
              }
            }));
          }
          stage = "session";
          // The initial practice session is an ordinary project session with no
          // learning binding, prepared inside the learner's own practice scope.
          const session = await project.runInProjectContext(attempt.projectSlug, async () => {
            const runtime = await project.createRuntimeWithoutSource();
            let current;
            try {
              current = await runtime.getSessionWithoutSource(initialSessionId);
            } catch (error) {
              if (error.code !== "vibe64_session_not_found") throw error;
              if (attempt.preparation.phase === "ready") {
                throw conflictFailure(
                  "Your prepared exercise session is missing. Ask the owner to restore it; this attempt cannot silently create a replacement.",
                  "VIBE64_TRAINING_SESSION_MISSING"
                );
              }
              // Prove the exercise before the first session exists.
              const expectedCommit = (await projectRepositoryService.verifyTrainingProjectSource({
                slug: attempt.projectSlug,
                training
              }, { files: exercise.files })).commit;
              // The start commit an AI review reads the learner's changes against.
              await learners.recordPreparationStart({
                actor,
                attemptId,
                initialSessionId,
                startCommit: expectedCommit,
                expectedRevision: (await learners.resumeAttempt({ actor, attemptId })).revision
              });
              current = requireSuccess(await sessions.createSession({ vibe64User: actor }, {
                sessionId: initialSessionId,
                expectedCommit
              }));
            }
            if (current.sessionId !== initialSessionId || current.status === "archived" || current.closing) {
              throw conflictFailure(
                "The reserved exercise session is unavailable. Keep your progress and ask the owner to inspect it; no alternative session was selected.",
                "VIBE64_TRAINING_SESSION_CONFLICT"
              );
            }
            if (current.workspaceSetup?.status === "succeeded" && !await terminals.workspaceSetupIsPrepared(initialSessionId)) {
              throw conflictFailure(
                "Workspace setup no longer matches this exercise session. Use its existing setup recovery, then resume the same lesson; no replacement was created.",
                "VIBE64_TRAINING_SETUP_CHANGED"
              );
            }
            // The setup runner is keyed in this Project context.
            setupRun = current.workspaceSetup?.status === "succeeded" ? null : terminals.waitForWorkspaceSetup(initialSessionId) || null;
            return current;
          });
          stage = "setup";
          // Creating a session starts the asynchronous Workspace setup.
          // A pending/failed setup is not success, and prepared is not running Preview.
          if (session.workspaceSetup?.status !== "succeeded") {
            const current = await learners.resumeAttempt({ actor, attemptId });
            if (["failed", "ambiguous", "required", "unconfigured"].includes(session.workspaceSetup?.status)) {
              setupRun = null;
              if (attempt.preparation.phase === "ready") return { ...current, setup: session.workspaceSetup, previewReady: false };
              return {
                ...await learners.recordPreparationFailure({
                  actor,
                  attemptId,
                  expectedRevision: current.revision,
                  initialSessionId,
                  stage,
                  code: "VIBE64_TRAINING_SETUP_INCOMPLETE",
                  message: "Exercise Workspace setup is incomplete. Use the existing setup recovery, then resume this same lesson."
                }),
                previewReady: false
              };
            }
            return { ...current, setup: session.workspaceSetup || null, previewReady: false };
          }
          const current = await learners.resumeAttempt({ actor, attemptId });
          return {
            ...await learners.recordPreparationReady({ actor, attemptId, expectedRevision: current.revision, initialSessionId }),
            previewReady: false
          };
        };
        return await projectContext.runWithPracticeProjectScope({ actor, training, access: "create" }, prepareExercise);
      } catch (cause) {
        const error = AI_UNAVAILABLE_CODES.has(cause?.code) ? aiRequired(cause) : cause;
        // Preserve the original error even if recording its bounded diagnosis
        // fails. Retrying reads the same saved identities before any effect.
        try {
          const current = await learners.resumeAttempt({ actor, attemptId });
          if (attempt.preparation.phase !== "ready") {
            await learners.recordPreparationFailure({
              actor,
              attemptId,
              expectedRevision: current.revision,
              initialSessionId,
              stage,
              code: String(error.code || "VIBE64_TRAINING_PREPARATION_FAILED").slice(0, 64),
              // A refusal's own message says what to do next; anything unexpected gets the generic recovery text.
              message: error !== cause || (error.statusCode < 500 && /^VIBE64_TRAINING_/u.test(error.code || ""))
                ? error.message
                : "Exercise preparation could not finish. Resume the same lesson; if it still fails, ask the owner to inspect the project, session and setup diagnostics."
            });
          }
        } catch { /* Original failure remains authoritative. */ }
        setupRun = null;
        throw error;
      }
    });
    if (setupRun) followSetup({ actor, attemptId, setupRun });
    return prepared;
  }

  return Object.freeze({
    startLesson,
    prepareLesson,
    restartLesson,
    finishLesson,
    deleteLesson
  });
}

export { createTrainingService };
