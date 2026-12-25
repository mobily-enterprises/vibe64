import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tryAcquireExclusiveFileLock } from "@jskit-ai/kernel/server/support";
import { runTrainingCli } from "../../packages/vibe64-training/src/server/cli.js";
import { createTrainingCodeAuthorship } from "../../packages/vibe64-training/src/server/codeAuthorship.js";
import { createInstalledTrainingContent } from "../../packages/vibe64-training/src/server/installedContent.js";
import { createTrainingLearnerState } from "../../packages/vibe64-training/src/server/learnerState.js";
import { createTrainingStepChecks } from "../../packages/vibe64-training/src/server/stepChecks.js";
import { v2Content } from "./vibe64TrainingV2LessonStub.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

// Learner state: step-progress.json (the attempt in progress), reader.json and the pass rules.
// Lesson content is the real bundled code-practical fixture projected through
// the contract C1 readLesson shape (stub); checks and actions are explicit
// fixtures here. The real check gateway is covered by DeclaredCheck and
// CodePracticals.
const fixtureTopic = new URL("../fixtures/training/code-practical/", import.meta.url);
const steps = [
  { id: "read-intro", title: "Read", body: "steps/read.md", check: { kind: "none" }, required: false },
  { id: "pick-answer", title: "Pick", body: "steps/pick.md", required: true,
    check: { kind: "choice", question: "Which one?", options: ["a", "b", "c"], answer: [1] } },
  { id: "try-it", title: "Try it", body: "steps/try.md", check: { kind: "self" }, required: true },
  { id: "press-app", title: "Press", body: "steps/press.md", check: { kind: "auto", check: "press-response", files: [] }, required: true }
];

async function fixture(t, { lessonVersion = 2 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-step-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "topic");
  await cp(fixtureTopic, source, { recursive: true });
  const systemRoot = path.join(root, "system");
  const commit = "d".repeat(40), snapshotRoot = path.join(systemRoot, "training/content/code", commit);
  await mkdir(path.dirname(snapshotRoot), { recursive: true });
  await runTrainingCli(["bundle", source, snapshotRoot], { write() {} });
  const bundle = JSON.parse(await readFile(path.join(snapshotRoot, "bundle.json"), "utf8"));
  const topic = { schemaVersion: 1, topicId: "code", release: "0.1.0", repository: "examples/learn-code-fixture", commit, topicHash: bundle.topicHash };
  await writeFile(path.join(snapshotRoot, "pin.json"), JSON.stringify(topic));
  const pin = { course: { courseId: "intro", release: "0.1.0" }, topic, lesson: { code: "CODE-ONE", hash: bundle.lessons[0].hash } };
  const installed = createInstalledTrainingContent({ systemRoot });
  const content = lessonVersion === 2 ? v2Content(installed, { steps,
    checks: [...(await installed.readLesson({ ...topic, lessonCode: "CODE-ONE", lessonHash: pin.lesson.hash })).lesson.checks,
      { id: "press-response", file: "checks/notes/title.mjs", kind: "response" }] }) : installed;
  const learners = createTrainingLearnerState({ logger: silentLogger, systemRoot, content });
  const actor = { uid: 42, username: "alice" };
  let revision = 0;
  async function start(requestId = "start") {
    const reserved = await learners.reserveAttempt({ actor, expectedRevision: revision, requestId, pin });
    const attemptId = reserved.attempt.attemptId;
    const begun = await learners.beginPreparation({ actor, attemptId, expectedRevision: reserved.revision });
    const sessionId = begun.attempt.preparation.initialSessionId;
    const ready = await learners.recordPreparationReady({ actor, attemptId, initialSessionId: sessionId, expectedRevision: begun.revision });
    revision = ready.revision;
    return { attemptId, projectSlug: reserved.attempt.projectSlug, sessionId };
  }
  async function end(attemptId, requestId = "end", reason = "archived") {
    revision = (await learners.endAttempt({ actor, attemptId, requestId, expectedRevision: revision, reason })).revision;
  }
  const checkCalls = [];
  const actionCalls = [];
  let outcome = "passed";
  const checks = {
    async runOrientationCheck(input) { checkCalls.push(input); return { checkResult: { check: "press-response", observationId: input.observationId, outcome } }; },
    async runCodeCheck() { throw new Error("no code step in this fixture"); }
  };
  const actions = { async execute({ actionId, input }) {
    actionCalls.push({ actionId, input });
    return actionId === "vibe64.terminals.outputs.read" ? { ok: true, activeTerminal: { id: "terminal-1" } } : { ok: true };
  } };
  const project = { runInProjectContext() { throw new Error("no code step in this fixture"); } };
  const authorship = createTrainingCodeAuthorship({ learners, content, project });
  const owner = createTrainingStepChecks({ learners, content, checks, authorship, actions });
  const userRoot = path.join(systemRoot, "editor-private/training/learners/NDI");
  const files = { stepProgress: path.join(userRoot, "step-progress.json"), reader: path.join(userRoot, "reader.json"),
    progress: path.join(userRoot, "progress.json"), stepLock: path.join(userRoot, "step-progress.lock") };
  return { systemRoot, actor, learners, content, owner, start, end, files, checkCalls, actionCalls,
    set outcome(value) { outcome = value; } };
}

// The admitted action channels: the learner's browser (api) and Colleague's
// tools (automation).
const api = { context: { channel: "api" } };
const automation = { context: { channel: "automation" } };

const observation = (attempt, exercise = {}) => ({ control: "exercise-response",
  exercise: { instanceId: randomUUID(), interactionId: randomUUID(), requestId: randomUUID(), ...exercise },
  workspace: { projectSlug: attempt.projectSlug, sessionId: attempt.sessionId, projectVisible: true, pane: "preview", ready: true } });

test("choice and self steps record learner-origin results that replay by request ID and never reveal the answer", async t => {
  const f = await fixture(t);
  const attempt = await f.start();
  const progressBefore = await readFile(f.files.progress);
  const wrong = await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [0], requestId: "answer-1" });
  assert.deepEqual(wrong, { ok: true, stepId: "pick-answer", outcome: "not-yet-passed", recorded: true, replayed: false });
  const replay = await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [0], requestId: "answer-1" });
  assert.equal(replay.replayed, true);
  await assert.rejects(f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" }),
    { code: "VIBE64_TRAINING_STEP_REQUEST_REUSED" });
  for (const selected of [[], [3], [1, 1], ["1"], [0, 1, 2, 0]]) {
    await assert.rejects(f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected, requestId: "answer-bad" }),
      { code: "ACTION_VALIDATION_FAILED" });
  }
  assert.equal((await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-2" })).outcome, "passed");
  const after = await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [2], requestId: "answer-3" });
  assert.deepEqual({ outcome: after.outcome, recorded: after.recorded, alreadyPassed: after.alreadyPassed }, { outcome: "passed", recorded: false, alreadyPassed: true });
  await assert.rejects(f.owner.done({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", requestId: "done-x" }), { code: "VIBE64_TRAINING_CHECK_NOT_SELF" });
  await assert.rejects(f.owner.done({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "press-app", requestId: "done-x" }), { code: "VIBE64_TRAINING_CHECK_NOT_SELF" },
    "an automatic step is proven only by its check");
  assert.equal((await f.owner.done({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "try-it", requestId: "done-1" })).outcome, "passed");
  // A reading step (check none) can be marked done too: a learner-origin "read" pass.
  assert.equal((await f.owner.done({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "read-intro", requestId: "read-1" })).outcome, "passed");
  const saved = JSON.parse(await readFile(f.files.stepProgress, "utf8"));
  assert.equal(saved.schemaVersion, 3);
  assert.equal(saved.learnerId, "42");
  assert.equal(saved.revision, 4);
  assert.equal(saved.attemptId, attempt.attemptId, "results belong to the attempt in progress");
  assert.deepEqual(saved.lesson, (await f.learners.readState({ actor: f.actor })).progress.attempts[0].pin.lesson);
  assert.deepEqual(saved.results.map(value => [value.stepId, value.kind, value.outcome, value.origin, value.requestId]), [
    ["pick-answer", "choice", "not-yet-passed", "learner", "answer-1"], ["pick-answer", "choice", "passed", "learner", "answer-2"],
    ["try-it", "self", "passed", "learner", "done-1"], ["read-intro", "read", "passed", "learner", "read-1"]]);
  assert.deepEqual(saved.results[1].evidence, { selected: [1] });
  assert.deepEqual(saved.results[2].evidence, {});
  assert.deepEqual(saved.receipts, []);
  assert.deepEqual(await readFile(f.files.progress), progressBefore, "step results never advance progress.json");
  const read = await f.owner.read({ actor: f.actor, attemptId: attempt.attemptId });
  assert.deepEqual(read.passedStepIds, ["read-intro", "pick-answer", "try-it"]);
  assert.deepEqual({ required: read.completion.required, passed: read.completion.passed, completed: read.completion.completed }, { required: 3, passed: 2, completed: false },
    "an optional reading step never counts toward completion");
});

test("assistant-triggered checks never write a pass; learner-origin App receipts and the learner's own Check do", async t => {
  const f = await fixture(t);
  const attempt = await f.start();
  const base = { actor: f.actor, attemptId: attempt.attemptId, stepId: "press-app", ...api };
  const none = await f.owner.runCheck({ ...base, requestId: "check-0", ...api });
  assert.deepEqual({ outcome: none.outcome, recorded: none.recorded }, { outcome: "not-yet-passed", recorded: false });
  assert.equal(f.checkCalls.length, 0, "no learner interaction means nothing to verify");
  await assert.rejects(f.owner.runCheck({ ...base, requestId: "check x" }), { code: "ACTION_VALIDATION_FAILED" });
  await assert.rejects(f.owner.observe({ ...base, ...automation, observation: observation(attempt) }), { code: "VIBE64_TRAINING_LEARNER_ONLY" },
    "only the learner's own browser records an App interaction");
  for (const workspace of [{ pane: "files" }, { projectVisible: false }, { ready: false }, { sessionId: "training-other" }]) {
    const input = observation(attempt);
    await assert.rejects(f.owner.observe({ ...base, observation: { ...input, workspace: { ...input.workspace, ...workspace } } }));
  }
  await assert.rejects(f.owner.observe({ ...base, observation: { ...observation(attempt), control: "code-submit" } }));
  f.outcome = "not-yet-passed";
  const first = observation(attempt);
  assert.equal((await f.owner.observe({ ...base, observation: first })).outcome, "not-yet-passed");
  assert.deepEqual(f.actionCalls.map(call => call.actionId), ["vibe64.sessions.inspect", "vibe64.terminals.outputs.read"]);
  assert.deepEqual(f.actionCalls[0].input, { projectSlug: attempt.projectSlug, sessionId: attempt.sessionId });
  assert.equal(f.checkCalls[0].stepId, "press-app");
  assert.equal(f.checkCalls[0].requestId, first.exercise.requestId);
  assert.equal((await f.owner.observe({ ...base, observation: first })).replayed, true, "the same App interaction replays");
  assert.equal(f.checkCalls.length, 1);
  f.outcome = "passed";
  const byAssistant = await f.owner.runCheck({ ...base, ...automation, requestId: "colleague-1", trigger: "learner" });
  assert.deepEqual({ outcome: byAssistant.outcome, recorded: byAssistant.recorded }, { outcome: "passed", recorded: false });
  assert.match(byAssistant.diagnostic, /Only the learner's own Check/u, "a caller-supplied trigger never overrides the admitted channel");
  for (const context of [{}, { channel: "internal" }, { channel: "automation", trigger: "learner" }]) {
    assert.equal((await f.owner.runCheck({ ...base, context, requestId: "colleague-x" })).recorded, false, "only the api channel is the learner");
  }
  assert.equal(f.checkCalls.at(-1).interactionId, first.exercise.interactionId, "a re-check verifies the saved learner receipt");
  assert.notEqual(f.checkCalls.at(-1).observationId, f.checkCalls[0].observationId);
  f.outcome = "not-yet-passed";
  const failedByAssistant = await f.owner.runCheck({ ...base, ...automation, requestId: "colleague-2" });
  assert.deepEqual({ outcome: failedByAssistant.outcome, recorded: failedByAssistant.recorded }, { outcome: "not-yet-passed", recorded: false },
    "an assistant-triggered check is a diagnostic only and never uses the learner's result budget");
  f.outcome = "passed";
  assert.equal((await f.learners.readState({ actor: f.actor, includeCompletion: true })).completion.passed, 0);
  const byLearner = await f.owner.runCheck({ ...base, requestId: "learner-1", ...api });
  assert.deepEqual({ outcome: byLearner.outcome, recorded: byLearner.recorded }, { outcome: "passed", recorded: true });
  const saved = JSON.parse(await readFile(f.files.stepProgress, "utf8"));
  assert.deepEqual(saved.results.map(value => [value.requestId, value.outcome, value.origin]), [
    [first.exercise.requestId, "not-yet-passed", "check"], ["learner-1", "passed", "check"]]);
  assert.deepEqual(Object.keys(saved.results[1].evidence).sort(), ["checkId", "observationId"]);
  assert.equal(saved.receipts.length, 1);
  assert.equal(saved.receipts[0].requestId, first.exercise.requestId);
  await assert.rejects(f.owner.observe({ ...base, stepId: "try-it", observation: observation(attempt) }), { code: "VIBE64_TRAINING_CHECK_UNDECLARED" });
});

test("the choice answer never reaches readLesson; only the server comparator reads it", async t => {
  const f = await fixture(t);
  const attempt = await f.start();
  const state = await f.learners.readState({ actor: f.actor });
  const pin = state.progress.attempts[0].pin;
  const lesson = await f.content.readLesson({ ...pin.topic, lessonCode: pin.lesson.code, lessonHash: pin.lesson.hash });
  const projected = lesson.lesson.steps.find(step => step.id === "pick-answer");
  assert.equal(Object.hasOwn(projected.check, "answer"), false, "readLesson must not contain the answer (contract C1)");
  assert.equal(JSON.stringify(lesson).includes("\"answer\""), false);
  const reads = [];
  const content = { ...f.content, async readChoiceAnswer(input) { reads.push(input); return f.content.readChoiceAnswer(input); } };
  const owner = createTrainingStepChecks({ learners: f.learners, content, checks: {}, actions: {} });
  assert.equal((await owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" })).outcome, "passed");
  assert.deepEqual(reads, [{ ...pin.topic, lessonCode: pin.lesson.code, lessonHash: pin.lesson.hash, stepId: "pick-answer" }]);
  await assert.rejects(owner.answer({ ...automation, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-2" }),
    { code: "VIBE64_TRAINING_LEARNER_ONLY" });
  await assert.rejects(owner.done({ ...automation, actor: f.actor, attemptId: attempt.attemptId, stepId: "try-it", requestId: "done-2" }),
    { code: "VIBE64_TRAINING_LEARNER_ONLY" });
});

test("saved App receipts bound only the session ID format, so practice-session naming can change", async t => {
  const f = await fixture(t);
  const attempt = await f.start();
  await f.owner.observe({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "press-app", observation: observation(attempt) });
  const saved = JSON.parse(await readFile(f.files.stepProgress, "utf8"));
  saved.receipts[0].sessionId = "ordinary-session-1";
  await writeFile(f.files.stepProgress, `${JSON.stringify(saved)}\n`);
  assert.equal((await f.learners.readState({ actor: f.actor, includeCompletion: true })).completion.required, 3, "the record stays readable");
  const stale = await f.owner.runCheck({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "press-app", requestId: "check-1" });
  assert.deepEqual({ outcome: stale.outcome, recorded: stale.recorded }, { outcome: "not-yet-passed", recorded: false },
    "a receipt from another session is never verified against this attempt");
  saved.receipts[0].sessionId = "../escape";
  await writeFile(f.files.stepProgress, `${JSON.stringify(saved)}\n`);
  await assert.rejects(f.learners.readState({ actor: f.actor, includeCompletion: true }), { code: "VIBE64_TRAINING_STEP_STATE_INVALID" });
});

test("results belong to one attempt: ending removes them and a new attempt starts fresh", async t => {
  const f = await fixture(t);
  const first = await f.start();
  for (const [stepId, call] of [["pick-answer", "answer"], ["try-it", "done"]]) {
    await f.owner[call]({ ...api, actor: f.actor, attemptId: first.attemptId, stepId, selected: [1], requestId: `${stepId}-1` });
  }
  assert.equal((await f.learners.readAttemptRecord({ actor: f.actor, attemptId: first.attemptId })).stepProgress.results.length, 2,
    "the archive bundle reads them before the attempt ends");
  await f.end(first.attemptId);
  await assert.rejects(readFile(f.files.stepProgress), { code: "ENOENT" });
  await assert.rejects(f.owner.done({ ...api, actor: f.actor, attemptId: first.attemptId, stepId: "try-it", requestId: "late" }),
    { code: "VIBE64_TRAINING_ATTEMPT_INACTIVE" });
  assert.equal((await f.owner.read({ actor: f.actor, attemptId: first.attemptId })).results.length, 0);
  const second = await f.start("start-2");
  assert.deepEqual((await f.owner.read({ actor: f.actor, attemptId: second.attemptId })).passedStepIds, [], "a redo starts with fresh results");
  await f.owner.observe({ ...api, actor: f.actor, attemptId: second.attemptId, stepId: "press-app", observation: observation(second) });
  const state = await f.learners.readState({ actor: f.actor, includeCompletion: true });
  assert.deepEqual({ required: state.completion.required, passed: state.completion.passed, completed: state.completion.completed },
    { required: 3, passed: 1, completed: false });
  assert.deepEqual(state.lessonCompletions.map(value => [value.passed, value.completed, value.open]), [[1, false, true]]);
  assert.equal((await f.learners.resumeAttempt({ actor: f.actor, attemptId: second.attemptId })).completion.passed, 1);
});

test("finishing needs every required pass, keeps completion across redo and pruning, and removes the results", async t => {
  const f = await fixture(t);
  const first = await f.start();
  await assert.rejects(f.end(first.attemptId, "finish-early", "finished"), { code: "VIBE64_TRAINING_LESSON_END_INCOMPLETE" });
  await f.owner.answer({ ...api, actor: f.actor, attemptId: first.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" });
  await f.owner.done({ ...api, actor: f.actor, attemptId: first.attemptId, stepId: "try-it", requestId: "done-1" });
  await f.owner.observe({ ...api, actor: f.actor, attemptId: first.attemptId, stepId: "press-app", observation: observation(first) });
  await f.end(first.attemptId, "finish-1", "finished");
  await assert.rejects(readFile(f.files.stepProgress), { code: "ENOENT" });
  const finished = await f.learners.readState({ actor: f.actor, includeCompletion: true });
  assert.equal(finished.progress.attempts[0].ended.reason, "finished");
  assert.deepEqual(finished.progress.completedLessons.map(value => [value.code, value.hash]), [[finished.progress.attempts[0].pin.lesson.code,
    finished.progress.attempts[0].pin.lesson.hash]]);
  assert.deepEqual(finished.lessonCompletions.map(value => [value.completed, value.open]), [[true, false]]);
  const redo = await f.start("redo");
  const reading = await f.learners.readState({ actor: f.actor, includeCompletion: true });
  assert.deepEqual({ passed: reading.completion.passed, completed: reading.completion.completed }, { passed: 0, completed: false },
    "the redo's own results are fresh");
  assert.deepEqual(reading.lessonCompletions.map(value => [value.passed, value.completed, value.open]), [[0, true, true]],
    "the course list still shows the lesson completed");
  await f.end(redo.attemptId, "archive-redo");
  for (let index = 0; index < 33; index++) await f.end((await f.start(`again-${index}`)).attemptId, `end-${index}`);
  const pruned = await f.learners.readState({ actor: f.actor, includeCompletion: true });
  assert.equal(pruned.progress.attempts.length, 32);
  assert.equal(pruned.progress.attempts.some(value => value.attemptId === first.attemptId), false);
  assert.equal(pruned.lessonCompletions[0].completed, true, "pruning never un-completes a lesson");
});

test("a record an earlier attempt left behind is never read as the new attempt's and its first result replaces it", async t => {
  const f = await fixture(t);
  const first = await f.start();
  await f.owner.done({ ...api, actor: f.actor, attemptId: first.attemptId, stepId: "try-it", requestId: "done-1" });
  const left = await readFile(f.files.stepProgress);
  await f.end(first.attemptId);
  await writeFile(f.files.stepProgress, left);
  const second = await f.start("start-2");
  assert.deepEqual((await f.owner.read({ actor: f.actor, attemptId: second.attemptId })).results, []);
  assert.equal((await f.owner.done({ ...api, actor: f.actor, attemptId: second.attemptId, stepId: "try-it", requestId: "done-1" })).replayed, false,
    "request IDs of the earlier attempt never replay");
  const saved = JSON.parse(await readFile(f.files.stepProgress, "utf8"));
  assert.deepEqual([saved.attemptId, saved.revision, saved.results.length], [second.attemptId, 1, 1]);
});

test("reader.json keeps the last position for any retained attempt and refuses undeclared steps", async t => {
  const f = await fixture(t);
  const first = await f.start();
  assert.equal(await f.learners.readReader({ actor: f.actor }), null);
  await f.owner.saveReader({ actor: f.actor, attemptId: first.attemptId, stepId: "read-intro", scroll: 120.5 });
  const saved = await f.owner.saveReader({ actor: f.actor, attemptId: first.attemptId, stepId: "pick-answer", scroll: 0 });
  assert.deepEqual(saved.reader, { attemptId: first.attemptId, stepId: "pick-answer", scroll: 0 });
  assert.deepEqual(saved.baseline, { recorded: false }, "no code step, no baseline");
  assert.deepEqual(await f.learners.readReader({ actor: f.actor }), saved.reader);
  assert.deepEqual(JSON.parse(await readFile(f.files.reader, "utf8")),
    { schemaVersion: 1, learnerId: "42", attemptId: first.attemptId, stepId: "pick-answer", scroll: 0 });
  await f.end(first.attemptId);
  assert.equal((await f.owner.saveReader({ actor: f.actor, attemptId: first.attemptId, stepId: "try-it", scroll: 3 })).reader.stepId, "try-it",
    "an ended attempt can still be read again");
  await assert.rejects(f.learners.saveReader({ actor: f.actor, attemptId: first.attemptId, stepId: "not-a-step", scroll: 0 }), { code: "VIBE64_TRAINING_STEP_MISSING" });
  await assert.rejects(f.learners.saveReader({ actor: f.actor, attemptId: randomUUID(), stepId: "try-it", scroll: 0 }), { code: "VIBE64_TRAINING_ATTEMPT_MISSING" });
  for (const scroll of [-1, Number.NaN, Infinity, "1", 10_000_001]) {
    await assert.rejects(f.learners.saveReader({ actor: f.actor, attemptId: first.attemptId, stepId: "try-it", scroll }));
  }
  assert.equal(await f.learners.readReader({ actor: { uid: 43 } }), null, "another learner has its own reader record");
});

test("invalid, cross-attempt or full step records fail closed without writes; a held lock reports busy", async t => {
  const f = await fixture(t);
  const attempt = await f.start();
  await f.owner.done({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "try-it", requestId: "done-1" });
  const valid = JSON.parse(await readFile(f.files.stepProgress, "utf8"));
  const recordedAt = valid.results[0].recordedAt;
  const invalids = [
    { ...valid, learnerId: "43" },
    { ...valid, attemptId: "not-an-attempt" },
    { ...valid, lesson: { ...valid.lesson, hash: "not-a-hash" } },
    { ...valid, lesson: { ...valid.lesson, code: "OTHER-ONE" } },
    { ...valid, results: [{ ...valid.results[0], origin: "check" }] },
    { ...valid, results: [{ ...valid.results[0], stepId: "pick-answer" }] },
    { ...valid, results: [{ ...valid.results[0], evidence: { selected: [1] } }] },
    // A reading step records "read", a self-check step "self"; neither stands in for the other.
    { ...valid, results: [{ ...valid.results[0], kind: "read" }] },
    { ...valid, results: [{ ...valid.results[0], stepId: "read-intro" }] },
    { ...valid, results: [{ ...valid.results[0], stepId: "read-intro", kind: "read", origin: "check" }] },
    { ...valid, results: [valid.results[0], valid.results[0]] },
    { ...valid, schemaVersion: 2 }
  ];
  for (const record of invalids) {
    await writeFile(f.files.stepProgress, `${JSON.stringify(record)}\n`);
    const before = await readFile(f.files.stepProgress);
    await assert.rejects(f.learners.readState({ actor: f.actor, includeCompletion: true }), { code: "VIBE64_TRAINING_STEP_STATE_INVALID" });
    await assert.rejects(f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" }),
      { code: "VIBE64_TRAINING_STEP_STATE_INVALID" });
    assert.deepEqual(await readFile(f.files.stepProgress), before);
  }
  assert.equal((await f.learners.readState({ actor: f.actor })).progress.attempts.length, 1, "progress reads stay content- and step-independent");
  const full = { ...valid, results: Array.from({ length: 64 }, (_, index) => ({
    stepId: "pick-answer", kind: "choice", outcome: "not-yet-passed", evidence: { selected: [0] }, origin: "learner",
    requestId: `answer-${index}`, recordedAt })) };
  await writeFile(f.files.stepProgress, `${JSON.stringify(full)}\n`);
  // A record already at the bound (never produced now that passes are reserved) still fails closed.
  await assert.rejects(f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-65" }),
    { code: "VIBE64_TRAINING_STEP_RESULTS_FULL" });
  assert.equal((await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [0], requestId: "answer-3" })).replayed, true);
  await writeFile(f.files.stepProgress, `${JSON.stringify(valid)}\n`);
  // Capacity for one pass of every step not yet passed (reading steps too) is reserved.
  const nearlyFull = { ...valid, results: Array.from({ length: 60 }, (_, index) => ({
    stepId: "pick-answer", kind: "choice", outcome: "not-yet-passed", evidence: { selected: [0] }, origin: "learner",
    requestId: `retry-${index}`, recordedAt })) };
  await writeFile(f.files.stepProgress, `${JSON.stringify(nearlyFull)}\n`);
  const unsaved = await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [2], requestId: "retry-60" });
  assert.deepEqual({ outcome: unsaved.outcome, recorded: unsaved.recorded }, { outcome: "not-yet-passed", recorded: false },
    "a retry that would use a reserved slot is returned but not saved");
  assert.match(unsaved.diagnostic, /keeps its remaining history for passes/u);
  for (const [call, stepId, extra] of [["answer", "pick-answer", { selected: [1] }], ["done", "try-it", {}], ["done", "read-intro", {}]]) {
    const passed = await f.owner[call]({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId, requestId: `final-${stepId}`, ...extra });
    assert.deepEqual({ outcome: passed.outcome, recorded: passed.recorded }, { outcome: "passed", recorded: true }, "a full budget still accepts the learner's passes");
  }
  assert.equal(JSON.parse(await readFile(f.files.stepProgress, "utf8")).results.length, 63);
  await writeFile(f.files.stepProgress, `${JSON.stringify(valid)}\n`);
  const release = await tryAcquireExclusiveFileLock(f.files.stepLock);
  try {
    await assert.rejects(f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" }),
      { code: "VIBE64_TRAINING_STEP_PROGRESS_BUSY" });
  } finally { await release(); }
  assert.equal((await stat(f.files.stepLock)).size, 0);
  assert.equal((await f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" })).outcome, "passed");
});

test("a step record at its last revision refuses a new result with a 409 the learner reads, writing nothing", async t => {
  const f = await fixture(t);
  const attempt = await f.start();
  await f.owner.done({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "try-it", requestId: "done-1" });
  const valid = JSON.parse(await readFile(f.files.stepProgress, "utf8"));
  await writeFile(f.files.stepProgress, `${JSON.stringify({ ...valid, revision: Number.MAX_SAFE_INTEGER })}\n`);
  const before = await readFile(f.files.stepProgress);
  await assert.rejects(f.owner.answer({ ...api, actor: f.actor, attemptId: attempt.attemptId, stepId: "pick-answer", selected: [1], requestId: "answer-1" }), {
    code: "VIBE64_TRAINING_STEP_REVISION_LIMIT", statusCode: 409,
    message: "Step progress reached its revision limit. No result was written."
  });
  assert.deepEqual(await readFile(f.files.stepProgress), before);
});

test("a lesson in the retired version 1 format cannot be started", async t => {
  const v1 = await fixture(t, { lessonVersion: 1 });
  await assert.rejects(v1.start(), { code: "VIBE64_TRAINING_LESSON_VERSION" });
  assert.equal((await v1.learners.readState({ actor: v1.actor })).revision, 0);
});
