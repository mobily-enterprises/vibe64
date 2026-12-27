import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { runTrainingCli } from "../../packages/vibe64-training/src/server/cli.js";
import { validateTopic } from "../../packages/vibe64-training/src/server/content.js";
import { createInstalledTrainingContent, pinnedLessonKey } from "../../packages/vibe64-training/src/server/installedContent.js";
import { createTrainingLearnerState } from "../../packages/vibe64-training/src/server/learnerState.js";
import { createTrainingDeclaredCheckOwner } from "../../packages/vibe64-training/src/server/declaredCheck.js";
import { createTrainingCodeAuthorship } from "../../packages/vibe64-training/src/server/codeAuthorship.js";
import { createLearnerCodeLedgers } from "../../packages/vibe64-training/src/server/learnerCodeLedgers.js";
import { createTrainingStepChecks } from "../../packages/vibe64-training/src/server/stepChecks.js";
import { v2Content } from "./vibe64TrainingV2LessonStub.js";
import { createTrainingCodeSaveOwner } from "../../packages/vibe64-training/src/server/codeSaveOwner.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

// A fixture code lesson executed through the actual bounded native gateway.
// Project/session seams are explicit fixtures; the learner and agent writes are
// simulated file writes, and no real persisted Vibe64 state is touched.
const fixtureTopic = new URL("../fixtures/training/code-practical/", import.meta.url);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const solved = "export function isValidTitle(title) {\n  return title.trim().length > 0;\n}\n";

async function writeTopic(root, change) {
  const source = path.join(root, "topic");
  await cp(fixtureTopic, source, { recursive: true });
  if (change) await change(source);
  return source;
}

const codeStep = { id: "refuse-empty", title: "Refuse empty titles", body: "steps/refuse-empty.md",
  check: { kind: "auto", check: "notes-title-required", files: ["notes.mjs"] }, required: true };

// enter: start on the first step, as the learner's reader does, so its
// starting files are recorded.
async function fixture(t, { check, timeoutSeconds, steps = [codeStep], enter = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-code-practical-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await writeTopic(root, async topic => {
    if (check) await writeFile(path.join(topic, "checks/notes/title.mjs"), check);
    if (timeoutSeconds) {
      const lesson = JSON.parse(await readFile(path.join(topic, "lesson.json"), "utf8"));
      lesson.checks[0].timeoutSeconds = timeoutSeconds;
      await writeFile(path.join(topic, "lesson.json"), JSON.stringify(lesson));
    }
  });
  const systemRoot = path.join(root, "system");
  const commit = "c".repeat(40), snapshotRoot = path.join(systemRoot, "training/content/code", commit);
  await mkdir(path.dirname(snapshotRoot), { recursive: true });
  await runTrainingCli(["bundle", source, snapshotRoot], { write() {} });
  const bundle = JSON.parse(await readFile(path.join(snapshotRoot, "bundle.json"), "utf8"));
  const topic = { schemaVersion: 1, topicId: "code", release: "0.1.0", repository: "examples/learn-code-fixture", commit, topicHash: bundle.topicHash };
  await writeFile(path.join(snapshotRoot, "pin.json"), JSON.stringify(topic));
  const pin = { course: { courseId: "intro", release: "0.1.0" }, topic, lesson: { code: "CODE-ONE", hash: bundle.lessons[0].hash } };
  const installed = createInstalledTrainingContent({ systemRoot });
  const content = v2Content(installed, { steps });
  const learners = createTrainingLearnerState({ logger: silentLogger, systemRoot, content });
  const actor = { uid: 42, username: "alice" };
  const reserved = await learners.reserveAttempt({ actor, expectedRevision: 0, requestId: "start", pin });
  const attemptId = reserved.attempt.attemptId, sessionId = `training-${attemptId}`;
  await learners.beginPreparation({ actor, attemptId, expectedRevision: 1 });
  await learners.recordPreparationReady({ actor, attemptId, initialSessionId: sessionId, expectedRevision: 2 });
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime"),
    projectSessionSourceRoot: path.join(root, "managed") });
  const paths = store.paths(sessionId);
  const sourcePath = path.join(root, "managed/sessions/active", sessionId, "source");
  await mkdir(paths.sessionRoot, { recursive: true });
  await cp(path.join(source, "app"), sourcePath, { recursive: true });
  const session = { sessionId, sessionRoot: paths.sessionRoot,
    metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: sourcePath } };
  const project = { async runInProjectContext(slug, operation) { assert.equal(slug, reserved.attempt.projectSlug); return operation(); },
    async createRuntime() { return { store, async getSession(id) { assert.equal(id, sessionId); return session; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); } };
  const calls = [];
  const checks = runCommand => createTrainingDeclaredCheckOwner({ learners, content, project, terminals: { async outputTargetStatus() {} },
    runCommand: async command => { calls.push(command); return (runCommand || runVibe64Command)(command); } });
  const authorship = createTrainingCodeAuthorship({ learners, content, project });
  const learnerFile = path.join(sourcePath, "notes.mjs");
  if (enter) {
    await createTrainingStepChecks({ learners, content, checks: checks(), authorship })
      .enterStep({ actor, attemptId, stepId: steps[0].id });
  }
  // The lesson Code tab's save path with a stand-in for the generic editor's
  // baseHash-checked write; the real wrapper records the ledger entry.
  async function learnerSave(text, { baseHash } = {}) {
    const current = sha256(await readFile(learnerFile));
    const input = { sessionId, path: "notes.mjs", baseHash: baseHash || current, text };
    return authorship.saveLearnerFile({ actor, attemptId, input, async save() {
      if (sha256(await readFile(learnerFile)) !== input.baseHash) return { ok: false, code: "vibe64_source_editor_conflict" };
      await writeFile(learnerFile, text);
      return { ok: true, file: { path: "notes.mjs", hash: sha256(await readFile(learnerFile)) } };
    } });
  }
  const input = { actor, attemptId, sessionId, observationId: randomUUID(), stepId: steps[0].id };
  return { root, systemRoot, paths, actor, attemptId, sessionId, learners, content, checks, calls, authorship,
    learnerFile, learnerSave, input, project, projectSlug: reserved.attempt.projectSlug };
}

const entered = { enter: true };

test("an entered code step records its starting files and only the learner's own chained saves verify", async t => {
  const f = await fixture(t, entered);
  const ledger = await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId });
  assert.deepEqual(ledger.steps[0].baseline, [{ path: "notes.mjs", sha256: sha256(await readFile(f.learnerFile)) }]);
  assert.equal(ledger.steps[0].stepId, "refuse-empty");
  await f.learnerSave("export function isValidTitle(title) {\n  return title.length > 0;\n}\n");
  await f.learnerSave(solved);
  const saved = await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId });
  assert.equal(saved.entries.length, 1, "consecutive clean saves form one chain link");
  assert.equal(saved.entries[0].saves, 2);
  assert.equal(saved.entries[0].actorId, "42");
  const progress = await readFile(path.join(f.systemRoot, "editor-private/training/learners/NDI/progress.json"));
  const result = await f.checks().runCodeCheck(f.input);
  assert.deepEqual(result.checkResult, { check: "notes-title-required", observationId: f.input.observationId, outcome: "passed" });
  assert.equal(result.authorship, "learner");
  assert.deepEqual(result.files, [{ path: "notes.mjs", sha256: sha256(Buffer.from(solved)) }]);
  assert.deepEqual(await readFile(path.join(f.systemRoot, "editor-private/training/learners/NDI/progress.json")), progress, "checking never writes progress");
  const command = f.calls[0];
  assert.equal(command.execution.operationId, "training-code-check");
  assert.equal(command.timeout, 15000); assert.equal(command.maxBuffer, 4096);
  assert.equal(command.inheritProcessEnv, false); assert.deepEqual(command.baseEnv, {});
  assert.deepEqual(command.allowedRoots.length, 1);
  assert.equal(command.allowedRoots[0].startsWith(`${f.paths.artifactsRoot}/training-code-check-`), true);
  assert.equal(command.cwd, path.join(command.allowedRoots[0], "app"), "the check runs on a private copy, never the live source");
  assert.deepEqual(await readdir(f.paths.artifactsRoot), [], "scope-empty completion removes the scratch copy");
});

test("an incomplete learner attempt reports the check's own reason", async t => {
  const f = await fixture(t, entered);
  await f.learnerSave("export function isValidTitle(title) {\n  return title !== \"\";\n}\n");
  const result = await f.checks().runCodeCheck(f.input);
  assert.equal(result.checkResult.outcome, "not-yet-passed");
  assert.equal(result.authorship, "learner");
  assert.equal(result.reason, "Empty or blank titles are still accepted.");
});

test("another writer in a declared file breaks the chain: automatic not passed without running the check", async t => {
  for (const scenario of ["agent-only", "learner-after-agent", "agent-after-learner", "foreign-write-during-save"]) {
    const f = await fixture(t, entered);
    if (scenario === "agent-after-learner") await f.learnerSave(solved.replace("> 0", ">= 1"));
    if (scenario !== "foreign-write-during-save") await writeFile(f.learnerFile, solved);
    if (scenario === "learner-after-agent") await f.learnerSave(`${solved}\n`);
    if (scenario === "foreign-write-during-save") {
      await f.authorship.saveLearnerFile({ actor: f.actor, attemptId: f.attemptId,
        input: { sessionId: f.sessionId, path: "notes.mjs", baseHash: sha256(await readFile(f.learnerFile)), text: "export const x = 1;\n" },
        async save() { await writeFile(f.learnerFile, solved); return { ok: true, file: { path: "notes.mjs", hash: sha256(Buffer.from(solved)) } }; } });
    }
    const result = await f.checks().runCodeCheck(f.input);
    assert.equal(result.checkResult.outcome, "not-yet-passed", scenario);
    assert.equal(result.authorship, "other", scenario);
    assert.equal(result.reason, "needs an independent attempt: other edits detected in notes.mjs", scenario);
    assert.equal(f.calls.length, 0, `${scenario}: a broken chain never executes code`);
  }
});

test("a check result for other files is rejected", async t => {
  const f = await fixture(t, { ...entered, check: 'import { readFileSync } from "node:fs";\nconst input = JSON.parse(readFileSync(0, "utf8"));\n' +
    'console.log(JSON.stringify({ check: input.check, filesHash: "0".repeat(64), outcome: "verified" }));\n' });
  await f.learnerSave(solved);
  await assert.rejects(f.checks().runCodeCheck(f.input), { code: "VIBE64_TRAINING_CODE_CHECK_RESULT_MISMATCH" });
  assert.deepEqual(await readdir(f.paths.artifactsRoot), []);
});

test("a check that never finishes is not yet passed after its declared timeout", async t => {
  const f = await fixture(t, { ...entered, timeoutSeconds: 1 });
  await f.learnerSave("export function isValidTitle(title) {\n  for (;;) {}\n}\n");
  const result = await f.checks().runCodeCheck(f.input);
  assert.equal(f.calls[0].timeout, 1000);
  assert.equal(result.checkResult.outcome, "not-yet-passed");
  assert.match(result.reason, /stopped after 1 seconds/u);
  assert.deepEqual(await readdir(f.paths.artifactsRoot), []);
});

test("learner code that crashes the check is not yet passed, never an error pass", async t => {
  const f = await fixture(t, entered);
  await f.learnerSave("export function isValidTitle(title) {\n  throw new Error(\"boom\");\n}\n");
  const result = await f.checks().runCodeCheck(f.input);
  assert.equal(result.checkResult.outcome, "not-yet-passed");
  assert.match(result.reason, /stopped with an error/u);
});

test("bundling validates code questions, their files, check kind and timeout", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-code-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal((await validateTopic(await writeTopic(path.join(root, "valid")))).bundles.length, 1);
  const needs = /Code assessment require-note-title needs its declared exercise, files and a code check/u;
  const outside = /names a file outside its bundled exercise/u;
  const invalid = {
    "missing files": [lesson => { delete lesson.assessments[0].evidence.files; }, needs],
    "file outside exercise": [lesson => { lesson.assessments[0].evidence.files = ["../lesson.md"]; }, outside],
    "unbundled file": [lesson => { lesson.assessments[0].evidence.files = ["missing.mjs"]; }, outside],
    "repeated file": [lesson => { lesson.assessments[0].evidence.files = ["notes.mjs", "notes.mjs"]; }, /repeats a declared file/u],
    "response check": [lesson => { delete lesson.checks[0].kind; }, needs],
    "timeout too long": [lesson => { lesson.checks[0].timeoutSeconds = 61; }, /Schema validation failed/u],
    "timeout on response check": [lesson => { lesson.checks.push({ id: "other", file: "checks/notes/title.mjs", timeoutSeconds: 5 }); },
      /Only a code check declares a timeout/u],
    "files on another producer": [lesson => { lesson.assessments[0].evidence.producer = "exercise"; },
      /Only code evidence names edited files or runs a code check/u],
    "no exercise": [lesson => { delete lesson.exercise; }, needs]
  };
  for (const [name, [change, message]] of Object.entries(invalid)) {
    const topic = await writeTopic(path.join(root, name.replaceAll(" ", "-")), async source => {
      const lesson = JSON.parse(await readFile(path.join(source, "lesson.json"), "utf8"));
      change(lesson);
      await writeFile(path.join(source, "lesson.json"), JSON.stringify(lesson));
    });
    await assert.rejects(validateTopic(topic), { message }, name);
  }
});

test("the ordinary Files editor save in the learner's own active practice project is ledgered; every other save is plain", async t => {
  const f = await fixture(t, entered);
  const owner = createTrainingCodeSaveOwner({ authorship: f.authorship, learners: f.learners });
  let plainSaves = 0;
  const save = async text => {
    const current = sha256(await readFile(f.learnerFile));
    const input = { sessionId: f.sessionId, path: "notes.mjs", baseHash: current, text };
    return owner({ input, async save() {
      plainSaves++;
      await writeFile(f.learnerFile, text);
      return { ok: true, file: { path: "notes.mjs", hash: sha256(await readFile(f.learnerFile)) } };
    } });
  };
  const entries = async () => (await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId })).entries.length;
  const inProject = (slug, actor, operation) => runWithProjectRequestContext({ slug, vibe64User: actor }, operation);
  await inProject("alpha", f.actor, () => save("// another project\n"));
  await inProject(f.projectSlug, { uid: 43, username: "bob" }, () => save("// another person\n"));
  await save("// no project\n");
  assert.equal(plainSaves, 3);
  assert.equal(await entries(), 0, "saves outside the learner's own practice project are not lesson code");
  await inProject(f.projectSlug, f.actor, () => save(solved));
  assert.equal(plainSaves, 4, "the ledgered save still performs the editor's exact save");
  assert.equal(await entries(), 1, "the learner's own practice save records authorship");
  const current = await f.learners.resumeAttempt({ actor: f.actor, attemptId: f.attemptId });
  await f.learners.endAttempt({ actor: f.actor, attemptId: f.attemptId, expectedRevision: current.revision,
    requestId: "end-code-lesson", reason: "archived" });
  assert.equal(await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId }), null, "ending the attempt removes its ledger");
  await inProject(f.projectSlug, f.actor, () => save("// after the lesson\n"));
  assert.equal(plainSaves, 5, "the ended lesson's project keeps ordinary saves");
  assert.equal(await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId }), null);
});

test("a host with several learner stores selects the store holding the practice project's attempt for each save", async t => {
  const f = await fixture(t, entered);
  const selections = [];
  let selected = null;
  const owner = createTrainingCodeSaveOwner({ async selectOwners(input) { selections.push(input); return selected; } });
  let plainSaves = 0;
  const save = async text => owner({ input: { sessionId: f.sessionId, path: "notes.mjs", baseHash: sha256(await readFile(f.learnerFile)), text },
    async save() {
      plainSaves++;
      await writeFile(f.learnerFile, text);
      return { ok: true, file: { path: "notes.mjs", hash: sha256(await readFile(f.learnerFile)) } };
    } });
  const entries = async () => (await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId })).entries.length;
  const inPractice = operation => runWithProjectRequestContext({ slug: f.projectSlug, vibe64User: f.actor }, operation);
  await runWithProjectRequestContext({ slug: "alpha", vibe64User: f.actor }, () => save("// another project\n"));
  assert.deepEqual(selections, [], "only a practice project selects a learner store");
  await inPractice(() => save("// no store holds this attempt\n"));
  assert.equal(plainSaves, 2);
  assert.equal(await entries(), 0, "no selected store is a plain save");
  assert.deepEqual(selections, [{ actor: f.actor, attemptId: f.attemptId }], "the host selects the store by the slug's attempt");
  selected = { authorship: f.authorship, learners: f.learners };
  await inPractice(() => save(solved));
  assert.equal(plainSaves, 3);
  assert.equal(await entries(), 1, "the selected store's ledger records the learner's save");
});

test("a v2 code step keys its ledger by the entered step and only the learner's own Check records the pass", async t => {
  const f = await fixture(t);
  assert.equal(await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId }), null, "no baseline before the step is entered");
  const steps = createTrainingStepChecks({ learners: f.learners, content: f.content, checks: f.checks(), authorship: f.authorship });
  const entered = await steps.saveReader({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", scroll: 0 });
  assert.deepEqual(entered.baseline.step, { stepId: "refuse-empty", enteredRevision: 0 });
  const ledger = await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId });
  assert.equal(ledger.attemptId, f.attemptId, "the ledger belongs to the attempt");
  assert.equal(ledger.schemaVersion, 2);
  assert.deepEqual(ledger.steps, [{ stepId: "refuse-empty", enteredRevision: 0, entryStart: 0,
    baseline: [{ path: "notes.mjs", sha256: sha256(await readFile(f.learnerFile)) }] }]);
  await f.learnerSave(solved);
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty" });
  assert.equal((await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId })).entries.length, 1,
    "re-entering the same step keeps its baseline and the learner's saves");
  const { stepId: _stepId, ...withoutStep } = f.input;
  await assert.rejects(f.checks().runCodeCheck(withoutStep), /Schema validation failed/u, "a code check names its step");
  const direct = await f.checks().runCodeCheck(f.input);
  assert.deepEqual(direct.checkResult, { check: "notes-title-required", observationId: f.input.observationId, outcome: "passed" });
  assert.equal(direct.authorship, "learner");
  const stepProgress = path.join(f.systemRoot, "editor-private/training/learners/NDI/step-progress.json");
  const byAssistant = await steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId: "colleague-check",
    context: { channel: "automation" } });
  assert.equal(byAssistant.outcome, "passed");
  assert.equal(byAssistant.recorded, false, "an assistant-triggered check never writes a pass");
  await assert.rejects(readFile(stepProgress), { code: "ENOENT" });
  assert.equal((await f.learners.readState({ actor: f.actor, includeCompletion: true })).completion.completed, false);
  const byLearner = await steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId: "learner-check", context: { channel: "api" } });
  assert.deepEqual({ outcome: byLearner.outcome, recorded: byLearner.recorded }, { outcome: "passed", recorded: true });
  const saved = JSON.parse(await readFile(stepProgress, "utf8")).results[0];
  assert.equal(saved.origin, "check");
  assert.equal(saved.evidence.checkId, "notes-title-required");
  assert.equal(saved.evidence.filesHash, sha256(JSON.stringify([{ path: "notes.mjs", sha256: sha256(Buffer.from(solved)) }])));
  const completed = await f.learners.readState({ actor: f.actor, includeCompletion: true });
  assert.deepEqual(completed.completion, { lessonCode: "CODE-ONE", lessonHash: completed.progress.attempts[0].pin.lesson.hash,
    required: 1, passed: 1, completed: true });
});

test("another writer in a v2 step's file breaks its chain: an automatic not passed without running the check", async t => {
  const f = await fixture(t);
  const steps = createTrainingStepChecks({ learners: f.learners, content: f.content, checks: f.checks(), authorship: f.authorship });
  const missing = await f.checks().runCodeCheck(f.input);
  assert.equal(missing.checkResult.outcome, "not-yet-passed");
  assert.match(missing.reason, /this step has no recorded starting files/u);
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty" });
  await writeFile(f.learnerFile, solved);
  const result = await steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId: "learner-check", context: { channel: "api" } });
  assert.deepEqual({ outcome: result.outcome, recorded: result.recorded }, { outcome: "not-yet-passed", recorded: true });
  assert.equal(result.reason, "needs an independent attempt: other edits detected in notes.mjs");
  assert.equal(f.calls.length, 0, "a broken chain never executes code");
});

// Code already present when a code step is first entered (written by the
// coding agent, Colleague, Git or an earlier step) is the step's starting
// point, never the learner's work for it.
test("a v2 code step never passes on code written before it was entered; the learner must change each declared file", async t => {
  const f = await fixture(t);
  const steps = createTrainingStepChecks({ learners: f.learners, content: f.content, checks: f.checks(), authorship: f.authorship });
  await writeFile(f.learnerFile, solved);
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty" });
  const untouched = await steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId: "learner-check-1",
    context: { channel: "api" } });
  assert.deepEqual({ outcome: untouched.outcome, recorded: untouched.recorded }, { outcome: "not-yet-passed", recorded: true });
  assert.equal(untouched.reason, "needs your own change: edit notes.mjs yourself in Dashboard → Files during this step, then press Check now");
  assert.equal(f.calls.length, 0, "an unchanged file never executes code");
  await f.learnerSave(`${solved}// mine\n`);
  const changed = await steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId: "learner-check-2",
    context: { channel: "api" } });
  assert.deepEqual({ outcome: changed.outcome, recorded: changed.recorded }, { outcome: "passed", recorded: true });
});

test("each v2 code step keeps the baseline of its first entry when the learner moves between code steps", async t => {
  const second = { ...codeStep, id: "refuse-empty-again", title: "Again" };
  const f = await fixture(t, { steps: [codeStep, second] });
  const steps = createTrainingStepChecks({ learners: f.learners, content: f.content, checks: f.checks(), authorship: f.authorship });
  const start = sha256(await readFile(f.learnerFile));
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty" });
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty-again" });
  await writeFile(f.learnerFile, solved);
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty" });
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty-again" });
  const ledger = await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId });
  assert.deepEqual(ledger.steps.map(step => [step.stepId, step.baseline[0].sha256]), [["refuse-empty", start], ["refuse-empty-again", start]],
    "switching steps never adopts the intervening edit as a new start");
  for (const stepId of ["refuse-empty", "refuse-empty-again"]) {
    const result = await steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId, requestId: `check-${stepId}`, context: { channel: "api" } });
    assert.equal(result.outcome, "not-yet-passed");
    assert.equal(result.reason, "needs an independent attempt: other edits detected in notes.mjs");
  }
  assert.equal(f.calls.length, 0);
});

test("a v2 step entered after earlier learner saves starts at that point and counts only later saves", async t => {
  const second = { ...codeStep, id: "refuse-empty-again", title: "Again" };
  const f = await fixture(t, { steps: [codeStep, second] });
  const steps = createTrainingStepChecks({ learners: f.learners, content: f.content, checks: f.checks(), authorship: f.authorship });
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty" });
  await f.learnerSave(solved);
  await steps.enterStep({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty-again" });
  const learner = { context: { channel: "api" } };
  assert.equal((await steps.runCheck({ ...learner, actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId: "first" })).outcome, "passed");
  const again = await steps.runCheck({ ...learner, actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty-again", requestId: "second-1" });
  assert.match(again.reason, /needs your own change/u, "the first step's save is the second step's starting point");
  await f.learnerSave(`${solved}// again\n`);
  const ledger = await f.learners.readCodeLedger({ actor: f.actor, attemptId: f.attemptId });
  assert.equal(ledger.entries.length, 2, "a save after a later step entry never collapses into an earlier link");
  assert.equal((await steps.runCheck({ ...learner, actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty-again", requestId: "second-2" })).outcome, "passed");
});

test("a new attempt never counts code from an earlier one: its ledger ends with it and saves there become plain", async t => {
  const f = await fixture(t, entered);
  await f.learnerSave(solved);
  const state = await f.learners.readState({ actor: f.actor });
  const ended = await f.learners.endAttempt({ actor: f.actor, attemptId: f.attemptId, expectedRevision: state.revision,
    requestId: "restart-end", reason: "archived" });
  await assert.rejects(readFile(path.join(f.systemRoot, "editor-private/training/learners/NDI/code-ledgers", `${f.attemptId}.json`)), { code: "ENOENT" });
  assert.equal(await f.learners.activeAttemptForProject({ actor: f.actor, attemptId: f.attemptId }), null);
  await assert.rejects(f.learners.updateCodeLedger({ actor: f.actor, attemptId: f.attemptId }, async () => null),
    { code: "VIBE64_TRAINING_ATTEMPT_MISSING" });
  let plain = 0;
  await f.authorship.saveLearnerFile({ actor: f.actor, attemptId: f.attemptId, input: {}, async save() { plain++; return { ok: true }; } });
  assert.equal(plain, 1, "a save in the ended attempt's project is the editor's plain save");
  const redo = await f.learners.reserveAttempt({ actor: f.actor, expectedRevision: ended.revision, requestId: "redo", pin: state.progress.attempts[0].pin });
  assert.notEqual(redo.attempt.projectSlug, f.projectSlug, "a redo gets its own practice project");
  assert.deepEqual(await f.learners.activeAttemptForProject({ actor: f.actor, attemptId: redo.attempt.attemptId }), redo.attempt);
  assert.equal(await f.learners.readCodeLedger({ actor: f.actor, attemptId: redo.attempt.attemptId }), null, "and starts with no recorded code");
});

// A link of the save log: a learner save of one tracked file, as the ledger records it.
const ledgerLink = (filePath, actorId, hash) => ({ path: filePath, baseHash: hash, savedHash: hash, intendedHash: hash, actorId,
  at: new Date().toISOString(), saves: 1 });
const ledgerBytes = ledger => Buffer.byteLength(`${JSON.stringify(ledger, null, 2)}\n`);
const MAX_LEDGER_BYTES = 256 * 1024;

test("a full code ledger refuses only a save that needs an entry of its own; other files and extending saves still save", async t => {
  const f = await fixture(t, entered);
  const ids = { actor: f.actor, attemptId: f.attemptId };
  const start = sha256(await readFile(f.learnerFile));
  // 255 entries, the last the learner's own clean save of notes.mjs.
  await f.learners.updateCodeLedger(ids, async current => ({ ledger: { ...current,
    entries: [...Array.from({ length: 254 }, (_, index) => ledgerLink("notes.mjs", index % 2 ? "7" : "8", start)), ledgerLink("notes.mjs", "42", start)] } }));
  let plain = 0;
  const other = await f.authorship.saveLearnerFile({ ...ids, input: { sessionId: f.sessionId, path: "other.mjs", baseHash: "", text: "// mine\n" },
    async save() { plain++; return { ok: true, file: { path: "other.mjs", hash: sha256(Buffer.from("// mine\n")) } }; } });
  assert.equal(other.ok, true);
  assert.equal(plain, 1, "a file no step tracks saves as the editor's plain save");
  await f.learnerSave(solved);
  const ledger = await f.learners.readCodeLedger(ids);
  assert.equal(ledger.entries.length, 255);
  assert.deepEqual([ledger.entries.at(-1).saves, ledger.entries.at(-1).savedHash], [2, sha256(Buffer.from(solved))],
    "a save extending the last entry is recorded in it");
  await writeFile(f.learnerFile, `${solved}// another writer\n`);
  const before = await readFile(f.learnerFile);
  await assert.rejects(f.learnerSave(`${solved}// mine\n`), { code: "VIBE64_TRAINING_CODE_LEDGER_FULL" });
  assert.deepEqual(await readFile(f.learnerFile), before, "a refused save writes nothing");
});

test("a code ledger never grows past its byte bound: an oversized write is refused, and a save that needs one never writes", async t => {
  const f = await fixture(t, entered);
  const ids = { actor: f.actor, attemptId: f.attemptId };
  const start = sha256(await readFile(f.learnerFile));
  const current = await f.learners.readCodeLedger(ids);
  // 31 more steps tracking 8 long paths each (the schema allows 512 characters), and saves of them.
  const long = (step, file) => `${"d/".repeat(250)}${step}-${file}.mjs`;
  const steps = [...current.steps, ...Array.from({ length: 31 }, (_, step) => ({ stepId: `pad-${step}`, enteredRevision: 0, entryStart: 0,
    baseline: Array.from({ length: 8 }, (_, file) => ({ path: long(step, file), sha256: start })) }))];
  const ledger = { ...current, steps, entries: [] };
  const fits = link => ledgerBytes({ ...ledger, entries: [...ledger.entries, link] }) <= MAX_LEDGER_BYTES;
  for (let index = 0; fits(ledgerLink(long(index % 31, index % 8), "x", start)); index++) {
    ledger.entries.push(ledgerLink(long(index % 31, index % 8), "x", start));
  }
  while (fits(ledgerLink("notes.mjs", "x", start))) ledger.entries.push(ledgerLink("notes.mjs", "x", start));
  assert.ok(ledger.entries.length < 255, "the byte bound, not the entry count, is what is full");
  const oversized = { ...ledger, entries: [...ledger.entries, ledgerLink("notes.mjs", "x", start)] };
  await assert.rejects(f.learners.updateCodeLedger(ids, async () => ({ ledger: oversized })), { code: "VIBE64_TRAINING_CODE_LEDGER_FULL" });
  assert.deepEqual(await f.learners.readCodeLedger(ids), current, "the refused write leaves the saved ledger readable and unchanged");
  await f.learners.updateCodeLedger(ids, async () => ({ ledger }));
  const before = await readFile(f.learnerFile);
  await assert.rejects(f.learnerSave(solved), { code: "VIBE64_TRAINING_CODE_LEDGER_FULL" });
  assert.deepEqual(await readFile(f.learnerFile), before, "a save the ledger has no room for writes nothing");
  assert.equal((await f.learners.readCodeLedger(ids)).entries.length, ledger.entries.length);
});

test("a code ledger write checks under its lock that the attempt is still in progress", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-code-ledger-race-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const attemptId = randomUUID();
  const paths = { learner: { id: "42" }, codeLedgers: path.join(root, "code-ledgers"), codeLedgerLock: path.join(root, "code-ledger.lock") };
  let ended = false;
  const ledgers = createLearnerCodeLedgers({
    activeAttemptForProject: async () => ended ? null : { attemptId },
    // The attempt ends while the save is on its way to the ledger's lock.
    createNamespace: async () => { ended = true; },
    loadState: async () => ({}),
    userPaths: () => paths
  });
  const step = { stepId: "refuse-empty", enteredRevision: 0, entryStart: 0, baseline: [{ path: "notes.mjs", sha256: "a".repeat(64) }] };
  await assert.rejects(ledgers.updateCodeLedger({ actor: {}, attemptId }, async () => ({ ledger: { steps: [step], entries: [] } })),
    { code: "VIBE64_TRAINING_ATTEMPT_MISSING" });
  await assert.rejects(readFile(path.join(paths.codeLedgers, `${attemptId}.json`)), { code: "ENOENT" });
});

test("an attempt that ends while a save holds its ledger's lock keeps no ledger once that save finishes", async t => {
  const f = await fixture(t, entered);
  const ids = { actor: f.actor, attemptId: f.attemptId };
  let open, held;
  const gate = new Promise(resolve => { open = resolve; });
  const holding = new Promise(resolve => { held = resolve; });
  const saving = f.learners.updateCodeLedger(ids, async current => { held(); await gate; return { ledger: current }; });
  await holding;
  const { revision } = await f.learners.readState({ actor: f.actor });
  // The end cannot take the ledger's lock to forget it, so it leaves that to the save.
  await f.learners.endAttempt({ ...ids, expectedRevision: revision, requestId: "end-while-saving", reason: "archived" });
  open();
  await saving;
  await assert.rejects(readFile(path.join(f.systemRoot, "editor-private/training/learners/NDI/code-ledgers", `${f.attemptId}.json`)), { code: "ENOENT" });
});

// The code check's answer is trusted only when it is for this check and this exact observation, has an outcome the check
// can give, and names who wrote the code: work the learner did not write never records a pass.
test("a code step's Check records nothing unless the check confirms this exact observation, and never a pass for code the learner did not write", async t => {
  const f = await fixture(t, entered);
  await f.learnerSave(solved);
  const answers = [];
  const stub = { async runCodeCheck(input) { answers.push(input); return reply(input); } };
  let reply;
  const steps = createTrainingStepChecks({ learners: f.learners, content: f.content, checks: stub, authorship: f.authorship });
  const stepProgress = path.join(f.systemRoot, "training/users/NDI/step-progress.json");
  const run = requestId => steps.runCheck({ actor: f.actor, attemptId: f.attemptId, stepId: "refuse-empty", requestId, context: { channel: "api" } });
  const result = (input, change = {}) => ({ check: "notes-title-required", observationId: input.observationId, outcome: "passed", ...change });
  const refused = {
    "another check": input => ({ checkResult: result(input, { check: "other-check" }), authorship: "learner" }),
    "another observation": input => ({ checkResult: result(input, { observationId: randomUUID() }), authorship: "learner" }),
    "an outcome it cannot give": input => ({ checkResult: result(input, { outcome: "maybe" }), authorship: "learner" }),
    "an author it cannot name": input => ({ checkResult: result(input), authorship: "agent" }),
    "a pass for another's code": input => ({ checkResult: result(input), authorship: "other" }),
    "no answer": () => ({})
  };
  let count = 0;
  for (const [name, answer] of Object.entries(refused)) {
    reply = answer;
    await assert.rejects(run(`refused-${count += 1}`), error => error.code === "VIBE64_TRAINING_STEP_CODE_OBSERVATION_UNCONFIRMED"
      && error.statusCode === 409 && /did not confirm this exact native observation/u.test(error.message), name);
    await assert.rejects(readFile(stepProgress), { code: "ENOENT" }, `${name} recorded nothing`);
  }
  assert.equal(answers.length, Object.keys(refused).length);
  assert.ok(answers.every(input => input.attemptId === f.attemptId && input.sessionId === f.sessionId && input.stepId === "refuse-empty"));

  // Not passing is accepted for another's code: it is the honest answer, and records no pass.
  reply = input => ({ checkResult: result(input, { outcome: "not-yet-passed" }), authorship: "other", reason: "needs an independent attempt" });
  assert.deepEqual(await run("other-not-yet").then(value => ({ outcome: value.outcome, recorded: value.recorded })), { outcome: "not-yet-passed", recorded: true });
  reply = input => ({ checkResult: result(input), authorship: "learner" });
  assert.deepEqual(await run("learner-pass").then(value => ({ outcome: value.outcome, recorded: value.recorded })), { outcome: "passed", recorded: true });
});

// Each installed-content read verifies the whole pinned topic. A learner's editor saves, made while typing inside the
// ledger lock, read no lesson at all, and a Check verifies the topic only for the content it reads, never again for
// the learner-state reads around it.
test("a learner's saves verify no lesson content, and a Check verifies only the content it reads", async t => {
  const f = await fixture(t, entered);
  const realReadFile = fs.readFile;
  let verified = 0;
  const readMock = t.mock.method(fs, "readFile", async (...args) => {
    if (String(args[0]).endsWith(`${path.sep}bundle.json`)) verified += 1;
    return realReadFile(...args);
  });
  syncBuiltinESMExports();
  try {
    let edit = 0;
    const savesVerify = async count => {
      verified = 0;
      for (let index = 0; index < count; index += 1) {
        edit += 1;
        await f.learnerSave(`// edit ${edit}\n${solved}`);
      }
      return verified;
    };
    assert.deepEqual([await savesVerify(1), await savesVerify(6)], [0, 0], "a save reads no lesson, however many are made");
    const { progress } = await f.learners.readState({ actor: f.actor });
    const key = pinnedLessonKey(progress.attempts.find(value => value.attemptId === f.attemptId).pin);
    verified = 0;
    const lesson = await f.content.readLesson(key);
    await f.content.readCheck({ ...key, checkId: lesson.lesson.checks[0].id });
    await f.content.readExercise(key);
    const contentReads = verified;
    verified = 0;
    const result = await f.checks().runCodeCheck({ ...f.input, observationId: randomUUID() });
    assert.equal(result.checkResult.outcome, "passed");
    assert.equal(verified, contentReads, "the learner-state reads of a Check verify no lesson");
  } finally {
    readMock.mock.restore();
    syncBuiltinESMExports();
  }
});
