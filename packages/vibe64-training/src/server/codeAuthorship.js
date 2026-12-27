import { realpath } from "node:fs/promises";
import path from "node:path";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { isBeneathRefusal, readFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { declaredStepCheck, lessonHasSteps } from "./contentSchemas.js";
import { conflictFailure } from "./errors.js";
import { pinnedLessonKey } from "./installedContent.js";
import { byteSize, MAX_CODE_LEDGER_BYTES } from "./learnerRecords.js";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";

/** @typedef {import("./types.js").TrainingLearnerState} TrainingLearnerState */
/** @typedef {import("./types.js").InstalledTrainingContent} InstalledTrainingContent */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

const MAX_FILE_BYTES = 1024 * 1024;
// Code steps share one save log per attempt (the ledger holds 256); one slot
// stays free so a save expected to extend the previous entry, which turns out
// not to (another writer changed the file meanwhile), still fits.
const MAX_SEPARATE_ENTRIES = 255;

// The practice project is the learner's session's to change: a declared file is read as itself, never through a link
// or a folder swapped for one after a check (filesBeneath, links: "none").
const DECLARED_FILES = Object.freeze({ links: "none", area: "your practice project", maxBytes: MAX_FILE_BYTES });
const NOT_ORDINARY = new Set(["EFBIG", "EISDIR", "vibe64_path_changed"]);

/**
 * Reads the bytes of declared exercise-relative files from the live session
 * source. Paths come from the pinned lesson, never from a request.
 */
async function readDeclaredFiles(source, files) {
  if (!path.isAbsolute(source || "") || await realpath(source) !== source) {
    throw conflictFailure("The lesson session source is not its original canonical directory.", "VIBE64_TRAINING_CODE_SOURCE_UNSAFE");
  }
  const result = [];
  for (const file of files) {
    let bytes;
    try {
      bytes = await readFileBeneath(source, file, DECLARED_FILES);
    } catch (error) {
      if (error.code === "ENOENT") {
        throw conflictFailure(`The lesson file ${file} is missing from your practice project.`, "VIBE64_TRAINING_CODE_FILE_MISSING");
      }
      if (isBeneathRefusal(error) || NOT_ORDINARY.has(error.code)) {
        throw conflictFailure(`The lesson file ${file} is not an ordinary file of at most 1 MiB.`, "VIBE64_TRAINING_CODE_FILE_UNSAFE");
      }
      throw error;
    }
    result.push({ path: file, sha256: sha256Hex(bytes), bytes });
  }
  return result;
}

/**
 * A declared file counts as the learner's only when every byte change since the
 * entered step's baseline arrived through this learner's own editor saves, and
 * those saves changed every declared file after the step was first entered:
 * code already present at entry (from the coding agent, Colleague, Git or an
 * earlier step) is the starting point, never the learner's work for this step.
 */
function verifyStepAuthorship(ledger, stepId, files) {
  const step = ledger?.steps?.find(value => value.stepId === stepId);
  const verified = verifyLedgerChain(step?.baseline, ledger?.entries.slice(step?.entryStart), files);
  if (!verified.intact) return verified;
  const unchanged = files.filter(file => step.baseline.find(value => value.path === file.path).sha256 === file.sha256)
    .map(file => file.path);
  return unchanged.length ? { intact: false, files: unchanged, unchanged: true } : verified;
}

function verifyLedgerChain(baselineFiles, entries, files) {
  if (!baselineFiles) {
    return { intact: false, files: files.map(file => file.path), missingBaseline: true };
  }
  const broken = [];
  for (const file of files) {
    const baseline = baselineFiles.find(value => value.path === file.path);
    let current = baseline?.sha256;
    let intact = Boolean(baseline);
    for (const entry of entries.filter(value => value.path === file.path)) {
      if (entry.baseHash !== current || entry.savedHash !== entry.intendedHash) intact = false;
      current = entry.savedHash;
    }
    if (!intact || current !== file.sha256) broken.push(file.path);
  }
  return { intact: broken.length === 0, files: broken };
}

/**
 * Paths whose saves the ledger records: the files of every code step entered
 * so far in this attempt.
 */
function trackedPaths(ledger) {
  return new Set(ledger.steps.flatMap(step => step.baseline).map(file => file.path));
}

/**
 * The relative path the source editor saves for its input path, normalized as
 * the editor does (sourceEditorPaths.js), so a save is known before it writes.
 */
function editorPath(value) {
  return path.posix.normalize(String(value ?? "").trim().replaceAll("\\", "/")).replace(/^\.\/+/u, "");
}

/**
 * Consecutive clean saves of one file collapse into one link of the chain,
 * never across a later step entry (which starts at the next save).
 */
function extendsLastEntry(ledger, entry) {
  const last = ledger.entries.at(-1);
  const sealed = Math.max(0, ...ledger.steps.map(step => step.entryStart));
  return Boolean(last && ledger.entries.length > sealed && last.path === entry.path && last.actorId === entry.actorId &&
    last.savedHash === last.intendedHash && entry.baseHash === last.savedHash && entry.savedHash === entry.intendedHash);
}

/**
 * The code step of a step lesson: an automatic step whose declared check is a
 * code check. Its files are the step's declared exercise-relative files.
 */
function codeStepOf(lesson, stepId) {
  if (!lessonHasSteps(lesson?.lesson)) return null;
  const step = lesson.lesson.steps?.find(value => value.id === stepId);
  const check = declaredStepCheck(lesson.lesson, step);
  if (check?.kind !== "code" || !step.check.files?.length) return null;
  return { step, check, files: step.check.files };
}

/**
 * Training owns the authorship baseline and the save ledger for code steps.
 * The generic source editor still performs every save; this owner only
 * records it. The ledger belongs to the attempt in progress, whose practice
 * project is training-<attemptId>.
 * @param {object} dependencies
 * @param {TrainingLearnerState} dependencies.learners
 * @param {InstalledTrainingContent} dependencies.content
 * @param {ProjectService} dependencies.project
 */
function createTrainingCodeAuthorship({
  learners,
  content,
  project
}) {
  async function liveFiles(attempt, files) {
    return project.runInProjectContext(attempt.projectSlug, async () => {
      const runtime = await project.createRuntimeWithoutSource();
      const session = await runtime.getSessionWithoutSource(attempt.preparation.initialSessionId);
      if (!session || session.sessionId !== attempt.preparation.initialSessionId) {
        throw conflictFailure("The prepared lesson session is unavailable.", "VIBE64_TRAINING_CODE_SESSION_STALE");
      }
      return readDeclaredFiles(sessionSourcePath(session), files);
    });
  }

  async function openCodeStep(attempt, stepId) {
    if (attempt?.preparation?.phase !== "ready") return null;
    const lesson = await content.readLesson(pinnedLessonKey(attempt.pin));
    const code = codeStepOf(lesson, stepId);
    return code ? { attempt, lesson, ...code } : null;
  }

  /**
   * Called when the learner enters a code step. Each code step keeps the
   * baseline of its first entry in this attempt: returning to it or moving
   * between code steps never adopts intervening edits as its start.
   */
  async function recordStepBaseline({ actor, attemptId, stepId } = {}) {
    const { progress } = await learners.readState({ actor });
    const active = progress.attempts.find(value => value.attemptId === progress.activeAttemptId);
    const open = active?.attemptId === attemptId ? await openCodeStep(active, stepId) : null;
    if (!open) return { recorded: false };
    const { revision } = await learners.readStepProgress({ actor, attemptId });
    const { ledger } = await learners.updateCodeLedger({ actor, attemptId }, async current => {
      if (current?.steps.some(step => step.stepId === stepId)) return null;
      const files = await liveFiles(open.attempt, open.files);
      const entries = current?.entries || [];
      return {
        ledger: {
          steps: [...(current?.steps || []), {
            stepId,
            enteredRevision: revision,
            entryStart: entries.length,
            baseline: files.map(file => ({ path: file.path, sha256: file.sha256 }))
          }],
          entries
        }
      };
    });
    // No ledger: the attempt ended while its baseline was being read.
    const step = ledger?.steps.find(value => value.stepId === stepId);
    if (!step) return { recorded: false };
    return { recorded: true, step: { stepId, enteredRevision: step.enteredRevision }, baseline: structuredClone(step.baseline) };
  }

  /**
   * The admitted learning save in an attempt's practice project. `save` is the
   * generic editor save already bound to this learner's practice session; it
   * enforces baseHash itself. Unless that attempt is in progress, it is a plain save.
   */
  async function saveLearnerFile({ actor, attemptId, input, save } = {}) {
    if (typeof save !== "function") throw new TypeError("A learner code save requires the original editor save.");
    if (!await learners.activeAttemptForProject({ actor, attemptId })) return save();
    const result = await learners.updateCodeLedger({ actor, attemptId }, async (current, { learnerId, attempt }) => {
      // A ledger exists only once a code step of this attempt's pinned lesson was entered (recordStepBaseline), and a
      // pinned lesson never changes, so a save reads no lesson: only a prepared attempt's ledger records saves.
      const tracking = Boolean(current && attempt?.preparation?.phase === "ready");
      const intendedHash = sha256Hex(Buffer.from(String(input?.text ?? ""), "utf8"));
      const entryFor = (filePath, savedHash) => ({
        path: filePath,
        baseHash: String(input?.baseHash || ""),
        savedHash,
        intendedHash,
        actorId: learnerId,
        at: new Date().toISOString(),
        saves: 1
      });
      // Only a save of a tracked file the ledger cannot record is refused, before it writes; any other file, and a
      // save that extends the last entry, takes no new slot.
      const target = editorPath(input?.path);
      if (tracking && trackedPaths(current).has(target)) {
        const expected = entryFor(target, intendedHash);
        const slots = extendsLastEntry(current, expected) ? MAX_SEPARATE_ENTRIES + 1 : MAX_SEPARATE_ENTRIES;
        if (current.entries.length >= slots || byteSize({ ...current, entries: [...current.entries, expected] }) > MAX_CODE_LEDGER_BYTES) {
          throw conflictFailure(
            "This code step recorded too many separate edits. Ask the lesson owner to review it.",
            "VIBE64_TRAINING_CODE_LEDGER_FULL"
          );
        }
      }
      const saved = await save();
      const savedPath = saved?.file?.path;
      if (saved?.ok === false || !tracking || !trackedPaths(current).has(savedPath)) return { value: saved };
      const entry = entryFor(savedPath, String(saved.file.hash || ""));
      const entries = current.entries;
      const last = entries.at(-1);
      if (extendsLastEntry(current, entry)) {
        Object.assign(last, { savedHash: entry.savedHash, intendedHash: entry.intendedHash, at: entry.at, saves: last.saves + 1 });
      } else {
        entries.push(entry);
      }
      return { ledger: { ...current, entries }, value: saved };
    });
    return result.value;
  }

  return Object.freeze({
    recordStepBaseline,
    saveLearnerFile
  });
}

export { codeStepOf, createTrainingCodeAuthorship, readDeclaredFiles, verifyStepAuthorship };
