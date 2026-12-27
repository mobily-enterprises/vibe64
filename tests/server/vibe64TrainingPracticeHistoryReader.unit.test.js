import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCourseLock, readPinnedTopic } from "../../packages/vibe64-training/src/server/catalogue.js";
import { createTrainingContentInstaller } from "../../packages/vibe64-training/src/server/contentInstaller.js";
import { createInstalledTrainingContent } from "../../packages/vibe64-training/src/server/installedContent.js";
import { createPracticeHistoryReader } from "../../packages/vibe64-training/src/server/practiceHistoryReader.js";
import { upgradeLearningPracticeHistory } from "../../packages/vibe64-training/src/server/practiceHistoryUpgrade.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { enterTrustedRecordsFormerPlace } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// The 20261008-learning-practice-history upgrade runs on state from before 20261203-trusted-records and
// 20261224-project-records-private, which kept a session's trusted records in its own folder and a project's record
// (project.json) in its runtime root: the upgrade command runs it so (inTrustedRecordsFormerPlace), and so does this file.
enterTrustedRecordsFormerPlace();

// The frozen reader of version 1 learner progress (vibe64 0.1.35 to Learning
// v2 Rev 3), used only by the published 20261008-learning-practice-history
// upgrade. Its records are written here as that release saved them; the live
// learner state no longer writes this format. Moved from the learner-state
// suite with the read paths themselves.
async function fixture(t, { noExercise = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-practice-history-reader-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "system");
  const sourceRoot = path.join(root, "source");
  await fs.mkdir(systemRoot, { mode: 0o700 });
  async function write(filename, value, base = sourceRoot) {
    const destination = path.join(base, filename);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
  }
  await write("package.json", { name: "learn-history-fixture", version: "0.1.0",
    repository: { type: "git", url: "https://github.com/examples/learn-history-fixture.git" },
    vibe64Training: { schemaVersion: 1, topicId: "intro-topic", domainId: "vibe64", title: "One introduction", status: "preview",
      outline: "training/outline.md", prerequisites: [],
      lessons: [{ code: "INTRO-01", descriptor: "training/lessons/INTRO-01/lesson.json", status: "published", required: true }] } });
  await write("training/outline.md", "# One introduction\n");
  await write("training/lessons/INTRO-01/lesson.json", { schemaVersion: 1, code: "INTRO-01", title: "Try the practice app", document: "lesson.md",
    prerequisites: [], estimatedMinutes: 10, visuals: [],
    ...(noExercise ? {} : { exercise: { kind: "bundled", source: "../../exercises/app", reuse: "attempt" } }),
    assessments: [{ id: "explain", kind: "answer", required: true, rubric: "lesson.md#explain" }] });
  await write("training/lessons/INTRO-01/lesson.md", '# Try the app\n<a id="explain"></a>\nExplain what you tried.\n');
  await write("training/exercises/app/package.json", { name: "history-practice-app", private: true, type: "module" });
  await write("training/exercises/app/server.mjs", "export {};\n");
  execFileSync("git", ["-C", sourceRoot, "init", "-b", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceRoot, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceRoot, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Training fixture",
    "-c", "user.email=training@example.invalid", "commit", "-m", "Pinned introduction"], { stdio: "ignore" });
  const sourcePin = await readPinnedTopic(sourceRoot);
  const topicPin = { schemaVersion: 1, topicId: sourcePin.topicId, release: sourcePin.release, repository: sourcePin.repository,
    commit: sourcePin.commit, topicHash: sourcePin.topicHash };
  await createTrainingContentInstaller({ systemRoot }).installTopic({ sourceRoot, pin: topicPin });
  const lock = createCourseLock({ schemaVersion: 1, courseId: "intro-course", title: "Introduction", release: "0.1.0", status: "preview",
    topics: [{ topicId: topicPin.topicId, release: topicPin.release }] }, [sourcePin]);
  const pin = { course: { courseId: lock.courseId, release: lock.release }, topic: topicPin,
    lesson: { code: lock.topics[0].lessons[0].code, hash: lock.topics[0].lessons[0].hash } };
  const actor = { uid: 42 };
  const userRoot = path.join(systemRoot, "training/users", Buffer.from("42").toString("base64url"));
  const installed = createInstalledTrainingContent({ systemRoot });
  const reader = createPracticeHistoryReader({ systemRoot, content: installed });

  // Saves version 1 progress and its derived summary as vibe64 0.1.35 did:
  // each attempt is one reservation, each end one more revision.
  async function saveV1(attempts) {
    let revision = 0;
    const saved = attempts.map(({ attemptId = randomUUID(), preparation = noExercise ? undefined : { phase: "reserved" }, reason, learning, practiceId }) => {
      revision++;
      const attempt = { attemptId, ...(practiceId ? { practiceId } : {}), requestIds: [`start-${revision}`], createdAt: "2026-10-01T00:00:00.000Z", pin,
        ...(preparation ? { projectSlug: `training-${(practiceId || attemptId).replaceAll("-", "")}`,
          preparation: typeof preparation === "function" ? preparation(attemptId) : preparation } : {}),
        ...(learning ? { learning: learning(attemptId) } : {}) };
      if (reason) attempt.ended = { requestId: `end-${revision}`, revision: ++revision, reason };
      return attempt;
    });
    const active = saved.find(attempt => !attempt.ended) || null;
    await write("progress.json", { schemaVersion: 1, learnerId: "42", revision, activeAttemptId: active?.attemptId ?? null, attempts: saved }, userRoot);
    await write("active-lesson.json", active
      ? { schemaVersion: 1, learnerId: "42", progressRevision: revision, attemptId: active.attemptId, ...(active.practiceId ? { practiceId: active.practiceId } : {}),
        pin, ...(active.preparation ? { projectSlug: active.projectSlug, preparation: active.preparation } : {}), ...(active.learning ? { learning: active.learning } : {}) }
      : { schemaVersion: 1, learnerId: "42", progressRevision: revision, attemptId: null }, userRoot);
    return saved;
  }
  return { root, systemRoot, pin, actor, userRoot, installed, reader, saveV1, write };
}

async function treeState(directory) {
  const result = [];
  async function visit(filename) {
    const stat = await fs.lstat(filename);
    const relative = path.relative(directory, filename);
    if (stat.isDirectory()) {
      result.push({ path: relative, directory: true, mode: stat.mode, mtime: stat.mtimeMs });
      for (const name of (await fs.readdir(filename)).sort()) await visit(path.join(filename, name));
    } else result.push({ path: relative, mode: stat.mode, mtime: stat.mtimeMs, hash: createHash("sha256").update(await fs.readFile(filename)).digest("hex") });
  }
  await visit(directory);
  return result;
}

const answered = attemptId => ({ submissions: [{ submissionId: "saved-answer", assessmentId: "explain", kind: "answer", rubric: "lesson.md#explain",
  rubricRevision: "", outcome: "passed", assistance: "none", explanation: "The saved answer met the rubric.",
  recordedAt: "2026-10-06T01:00:00.000Z", evidence: { kind: "answer", learnerId: "42", attemptId, messageId: "message-1",
    questionId: "question-1", text: "The browser asks and the server answers." } }] });

test("the frozen reader reads vibe64 0.1.35 progress, its retired learning records and exercise scopes without writes", async t => {
  const f = await fixture(t);
  const learning = attemptId => {
    const value = answered(attemptId);
    value.submissions[0].rubricRevision = f.pin.lesson.hash;
    return value;
  };
  const preparing = attemptId => ({ phase: "preparing", initialSessionId: `training-${attemptId}` });
  const [ended, active] = await f.saveV1([{ reason: "restart", preparation: preparing, learning }, { preparation: preparing }]);
  const before = await treeState(f.systemRoot);
  const state = await f.reader.readState({ actor: f.actor, includeCompletion: true });
  assert.deepEqual(state.progress.attempts, [ended, active]);
  assert.equal(state.activeSummaryCurrent, true);
  assert.deepEqual(state.lessonCompletions, [{ lessonCode: "INTRO-01", lessonHash: f.pin.lesson.hash, required: 1, passed: 1,
    completed: true, open: true }], "a retired format-1 pass counts toward completion at its exact pin");
  assert.equal(state.completion.completed, true);
  const scope = await f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: active.attemptId, access: "create" });
  assert.deepEqual(scope, { scope: { learnerId: "42", attemptId: active.attemptId, pin: f.pin, noExercise: false }, systemRoot: f.systemRoot,
    training: { schemaVersion: 1, learnerKey: "NDI", attemptId: active.attemptId, pin: f.pin,
      exercise: { kind: "bundled", sourcePath: "training/exercises/app" } },
    projectSlug: active.projectSlug, initialSessionId: `training-${active.attemptId}`, active: true, activeSummaryCurrent: true });
  const historical = await f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: ended.attemptId, access: "control" });
  assert.equal(historical.active, false);
  for (const access of ["write", "create"]) {
    await assert.rejects(() => f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: ended.attemptId, access }),
      { code: "VIBE64_TRAINING_ATTEMPT_NOT_RESUMED" });
  }
  await assert.rejects(() => f.reader.readExerciseProjectScope({ actor: { uid: 43 }, attemptId: active.attemptId }), { code: "VIBE64_TRAINING_ATTEMPT_MISSING" });
  await assert.rejects(() => f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: "../attempt" }));
  await assert.rejects(() => f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: active.attemptId, access: "all" }));
  assert.deepEqual(await treeState(f.systemRoot), before);
  assert.equal(Object.hasOwn(f.reader, "reserveAttempt"), false, "the reader has no writer");
});

test("the frozen reader keeps its refusals: invalid records, continued practice, changed content and missing exercises", async t => {
  const f = await fixture(t);
  const [first, continued] = await f.saveV1([{ reason: "left" }, { practiceId: undefined }]);
  const progressFile = path.join(f.userRoot, "progress.json");
  const progress = JSON.parse(await fs.readFile(progressFile, "utf8"));
  for (const invalid of [{ ...progress, schemaVersion: 2 }, { ...progress, learnerId: "43" },
    { ...progress, attempts: [{ ...first, ended: { ...first.ended, reason: "archived" } }, continued] }]) {
    await f.write("progress.json", invalid, f.userRoot);
    await assert.rejects(() => f.reader.readState({ actor: f.actor }), { code: "VIBE64_TRAINING_STATE_INVALID" });
  }
  // Rev 3 Continue lesson: an attempt in an earlier attempt's practice project.
  const [, inPractice] = await f.saveV1([{ reason: "left", attemptId: first.attemptId }, { practiceId: first.attemptId }]);
  await assert.rejects(() => f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: inPractice.attemptId }),
    { code: "VIBE64_TRAINING_ATTEMPT_CONFLICT" });
  const [active] = await f.saveV1([{}]);
  const input = { actor: f.actor, attemptId: active.attemptId, access: "create" };
  for (const changed of [{ pin: { ...f.pin.topic, release: "9.9.9" } }, { lessonCode: "OTHER" }, { lessonHash: "f".repeat(64) }]) {
    const mismatched = createPracticeHistoryReader({ systemRoot: f.systemRoot, content: { readLesson: f.installed.readLesson,
      async readExercise(value) { return { ...await f.installed.readExercise(value), ...changed }; } } });
    await assert.rejects(() => mismatched.readExerciseProjectScope(input), /installed topic differs from the admitted reservation pin/u);
  }
  const unavailable = createPracticeHistoryReader({ systemRoot: f.systemRoot, content: { readLesson: f.installed.readLesson } });
  await assert.rejects(() => unavailable.readExerciseProjectScope(input), { code: "VIBE64_TRAINING_EXERCISE_UNAVAILABLE" });
  const learning = answered(active.attemptId);
  learning.submissions[0].rubricRevision = f.pin.lesson.hash;
  learning.submissions[0].rubric = "lesson.md#other";
  await f.saveV1([{ attemptId: active.attemptId, learning: () => learning }]);
  await assert.rejects(() => f.reader.readState({ actor: f.actor, includeCompletion: true }), /exact pinned assessment/u);

  const absent = await fixture(t, { noExercise: true });
  const [lesson] = await absent.saveV1([{}]);
  await assert.rejects(() => absent.reader.readExerciseProjectScope({ actor: absent.actor, attemptId: lesson.attemptId }), {
    code: "VIBE64_TRAINING_EXERCISE_MISSING", statusCode: 409 });
});

test("the published practice-history upgrade checks 0.1.35 progress through the frozen reader", async t => {
  const f = await fixture(t);
  const backupRoot = path.join(f.systemRoot, "upgrades/backups/20261008-learning-practice-history");
  const run = async () => {
    const reports = [];
    await upgradeLearningPracticeHistory({ systemRoot: f.systemRoot, backupRoot, apply: false,
      report: (level, message) => reports.push({ level, message }) });
    return reports;
  };
  const preparing = attemptId => ({ phase: "preparing", initialSessionId: `training-${attemptId}` });
  const [, unprepared] = await f.saveV1([{ reason: "restart" }, { preparation: preparing }]);
  const before = await treeState(path.join(f.systemRoot, "training"));
  const reports = await run();
  assert.ok(reports.some(value => value.level === "warning" &&
    value.message === `Practice ${unprepared.projectSlug} has no initial project yet; preparing progress remains unchanged.`), JSON.stringify(reports));
  assert.deepEqual(await treeState(path.join(f.systemRoot, "training")), before, "checking changes no learner state");
  const ready = attemptId => ({ phase: "ready", initialSessionId: `training-${attemptId}`, observedAt: "2026-10-01T00:00:01.000Z" });
  const [prepared] = await f.saveV1([{ preparation: ready }]);
  await assert.rejects(run, new RegExp(`Prepared practice ${prepared.projectSlug} has no original runtime`, "u"));
});

// The published upgrade over a prepared practice: a project record that carries the learner's marker, and the initial
// session that the upgrade binds to its learner and pin. Every refusal stops it before any file is published.
async function upgradeFixture(t, { session = true, record = true } = {}) {
  const f = await fixture(t);
  const [ready] = await f.saveV1([{ preparation: attemptId => ({ phase: "ready", initialSessionId: `training-${attemptId}`,
    observedAt: "2026-10-01T00:00:01.000Z" }) }]);
  const source = await f.reader.readExerciseProjectScope({ actor: f.actor, attemptId: ready.attemptId });
  const runtimeRoot = path.join(f.systemRoot, "projects", source.projectSlug);
  await fs.mkdir(runtimeRoot, { recursive: true });
  const recordPath = path.join(runtimeRoot, "project.json");
  const writeRecord = value => fs.writeFile(recordPath, `${JSON.stringify(value)}\n`);
  if (record) await writeRecord({ training: source.training, repository: { mode: "managed_git" } });
  const managedRoot = path.join(f.root, "managed");
  const storeOptions = { projectContextRoot: runtimeRoot, projectRuntimeRoot: runtimeRoot };
  const sessionId = source.initialSessionId;
  if (session) {
    await createVibe64SessionStore(storeOptions).createSession({ sessionId, runtimeKind: "genesis", metadata: {
      source_kind: "session_clone", source_path_authority: "managed_session_source",
      source_path: path.join(managedRoot, "sessions", "active", sessionId, "source") } });
  }
  const backupRoot = path.join(f.systemRoot, "upgrades/backups/20261008-learning-practice-history");
  await fs.mkdir(backupRoot, { recursive: true });
  const upgrade = async ({ apply = false } = {}) => {
    const reports = [];
    await upgradeLearningPracticeHistory({ systemRoot: f.systemRoot, backupRoot, apply, report: (level, message) => reports.push({ level, message }) });
    return reports;
  };
  const writeManifest = value => fs.writeFile(path.join(backupRoot, "manifest.json"), typeof value === "string" ? value : JSON.stringify(value));
  const boundScope = async () => (await createVibe64SessionStore({ ...storeOptions, projectSessionSourceRoot: managedRoot, learningScope: source.scope })
    .readSessionNativeDescriptor(sessionId)).learning;
  return { ...f, ready, source, runtimeRoot, recordPath, writeRecord, sessionId, backupRoot, upgrade, writeManifest, boundScope };
}

test("the published practice-history upgrade stages and applies the binding of a prepared practice's initial session to its learner and pin", async t => {
  const f = await upgradeFixture(t);
  await assert.rejects(f.boundScope(), { code: "vibe64_learning_session_scope_mismatch" }, "the session is unbound before the upgrade");
  const checked = await f.upgrade();
  assert.ok(checked.some(value => value.level === "info" &&
    value.message === `Verified practice ${f.source.projectSlug}, initial session ${f.sessionId}; historical binding staged.`), JSON.stringify(checked));
  await assert.rejects(f.boundScope(), { code: "vibe64_learning_session_scope_mismatch" }, "checking publishes nothing");
  await f.upgrade({ apply: true });
  assert.deepEqual(await f.boundScope(), { schemaVersion: 1, ...f.source.scope, conversationId: f.sessionId });
  const again = await f.upgrade({ apply: true });
  assert.ok(again.some(value => /exact binding already current/u.test(value.message)), JSON.stringify(again));
});

test("the practice-history upgrade refuses a prepared practice whose initial session or project record is missing or does not match", async t => {
  const noSession = await upgradeFixture(t, { session: false });
  await assert.rejects(noSession.upgrade(), new RegExp(`Prepared practice ${noSession.source.projectSlug} has no exact saved initial session`, "u"));

  const noRecord = await upgradeFixture(t, { record: false });
  await assert.rejects(noRecord.upgrade(), new RegExp(`Practice ${noRecord.source.projectSlug} has no original project record`, "u"));

  const aliased = await upgradeFixture(t);
  await fs.link(aliased.recordPath, path.join(aliased.root, "project-record-alias.json"));
  await assert.rejects(aliased.upgrade(), new RegExp(`Practice ${aliased.source.projectSlug} has aliased project metadata`, "u"));

  const differing = await upgradeFixture(t);
  for (const record of [
    { training: { ...differing.source.training, attemptId: randomUUID() }, repository: { mode: "managed_git" } },
    { training: differing.source.training, repository: { mode: "local_source" } },
    { training: differing.source.training, repository: { mode: "managed_git" }, deletion: { requestedAt: "2026-10-01T00:00:00.000Z" } },
    {}
  ]) {
    await differing.writeRecord(record);
    await assert.rejects(differing.upgrade(), /differs from its saved Training marker or managed repository/u, JSON.stringify(record));
  }
});

test("the practice-history upgrade refuses one practice claimed by two learner namespaces", async t => {
  const f = await upgradeFixture(t);
  // The same saved attempt in the author-preview namespace names the same practice project.
  const previewUser = path.join(f.systemRoot, "author-preview/training/users", path.basename(f.userRoot));
  for (const name of ["progress.json", "active-lesson.json"]) {
    await fs.mkdir(previewUser, { recursive: true });
    await fs.copyFile(path.join(f.userRoot, name), path.join(previewUser, name));
  }
  await assert.rejects(f.upgrade(), new RegExp(`Practice ${f.source.projectSlug} is claimed by multiple saved learner namespaces or attempts`, "u"));
});

test("the practice-history upgrade refuses an invalid or unauthorized backup manifest before reading any learner", async t => {
  const f = await upgradeFixture(t);
  await f.writeManifest("{ not json");
  await assert.rejects(f.upgrade(), /backup manifest is invalid/u);
  for (const manifest of [
    { version: 2, files: [{ path: "projects/x/a" }] },
    { version: 1, files: [] },
    { version: 1, files: "projects" },
    { version: 1, files: [{ path: "projects/x/a" }, { path: "projects/x/a" }] }
  ]) {
    await f.writeManifest(manifest);
    await assert.rejects(f.upgrade(), /backup manifest is unsupported/u, JSON.stringify(manifest));
  }
  for (const owned of ["../outside.json", "upgrades/backups/other/manifest.json", path.join(f.systemRoot, "projects/x/a"), "projects/../projects/x/a", ""]) {
    await f.writeManifest({ version: 1, files: [{ path: owned }] });
    await assert.rejects(f.upgrade(), /backup has an invalid owned path/u, owned);
  }
  // A replacement that no saved preparation owns any more is not published, whether it lies in another project's state
  // or in the practice's own state beside the session files that preparation names.
  await f.writeManifest({ version: 1, files: [{ path: "projects/unclaimed-project/project.json" }] });
  await assert.rejects(f.upgrade(), /replacement no longer authorized by a saved preparation/u);
  await f.writeManifest({ version: 1, files: [{ path: `projects/${f.source.projectSlug}/unrelated.json` }] });
  await assert.rejects(f.upgrade(), /has an unrelated or duplicate frozen replacement/u);
  await assert.rejects(f.boundScope(), { code: "vibe64_learning_session_scope_mismatch" });
});

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): it decides on
// each learner's progress and each prepared practice's project record and initial session, so with the same learner
// its check and apply read, hold and take what a small workspace's do, whatever sits beside them: GBs of the practice
// session's own files, its project's other sessions, other projects' files and archives.
test("the practice-history upgrade reads, holds and takes the same with GBs and thousands of files beside the practice as without", IO_COUNTED, async t => {
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  const sparse = async (filePath, size) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "");
    await fs.truncate(filePath, size);
  };
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const f = await upgradeFixture(t);
    const store = createVibe64SessionStore({ projectContextRoot: f.runtimeRoot, projectRuntimeRoot: f.runtimeRoot });
    const scale = large ? { sessions: 30, beside: 3000, archives: 4 } : { sessions: 0, beside: 3, archives: 1 };
    if (large) {
      for (const file of ["big.bin", "transcript.jsonl"]) await sparse(path.join(store.paths(f.sessionId).artifactsRoot, file), 256 * MiB);
    }
    for (let index = 0; index < scale.sessions; index += 1) {
      await store.createSession({ sessionId: `later-${index}`, runtimeKind: "genesis" });
      await sparse(path.join(store.paths(`later-${index}`).artifactsRoot, "big.bin"), 64 * MiB);
    }
    for (let index = 0; index < scale.beside; index += 1) {
      await fs.mkdir(path.join(f.systemRoot, "projects/other/beside"), { recursive: true });
      await fs.writeFile(path.join(f.systemRoot, "projects/other/beside", `f${index}.json`), "{\"stays\":true}");
    }
    for (let index = 0; index < scale.archives; index += 1) {
      await sparse(path.join(f.systemRoot, `project-archives/p${index}/runtime-state.tgz`), large ? GiB : MiB);
    }
    const before = bytesRead();
    const started = performance.now();
    let checked = 0;
    let checkMs = 0;
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await f.upgrade();
      checked = bytesRead();
      checkMs = performance.now() - started;
      await f.upgrade({ apply: true });
    });
    runs[name] = { checkRead: checked - before, applyRead: bytesRead() - checked, checkMs: Math.round(checkMs),
      applyMs: Math.round(performance.now() - started - checkMs), rssGrowth };
    assert.deepEqual(await f.boundScope(), { schemaVersion: 1, ...f.source.scope, conversationId: f.sessionId });
  }
  const summary = JSON.stringify(runs);
  for (const phase of ["checkRead", "applyRead"]) {
    assert.ok(runs.large[phase] - runs.small[phase] < 2 * MiB, `${phase} grows: ${summary}`);
  }
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < 96 * MiB, `memory grows: ${summary}`);
  // The proof of "does not grow" is the bytes and memory above; the time is only relative, so a loaded machine slows
  // both runs alike.
  assert.ok(runs.large.applyMs < runs.small.applyMs * 4 + 2_000, `large apply time: ${summary}`);
  t.diagnostic(summary);
});
