import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createTrainingActions } from "../../packages/vibe64-training/src/server/trainingActions.js";
import { createTrainingOperations } from "../../packages/vibe64-training/src/server/trainingOperations.js";
import { runTrainingCli } from "../../packages/vibe64-training/src/server/cli.js";
import { createCourseLock } from "../../packages/vibe64-training/src/server/catalogue.js";
import { createInstalledTrainingContent } from "../../packages/vibe64-training/src/server/installedContent.js";
import { createInstalledTrainingCatalogue } from "../../packages/vibe64-training/src/server/installedCatalogue.js";
import { createTrainingLearnerState } from "../../packages/vibe64-training/src/server/learnerState.js";
import { createTrainingService } from "../../packages/vibe64-training/src/server/preparation.js";
import { conflictFailure } from "../../packages/vibe64-training/src/server/errors.js";
import { underActionPolicy } from "./vibe64TestHelpers.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

async function fixture(t, { presentation = false, released = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-training-actions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "system");
  const source = path.join(root, "source");
  await mkdir(systemRoot);
  async function write(base, filename, value) {
    const destination = path.join(base, filename);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
  }
  await write(source, "package.json", { name: "learn-action-fixture", version: "0.1.0", repository: { type: "git", url: "https://github.com/examples/learn-action-fixture.git" },
    vibe64Training: { schemaVersion: 1, topicId: "action-fixture", domainId: "vibe64", title: "Action fixture", status: released ? "released" : "preview", outline: "training/outline.md", prerequisites: [],
      lessons: [{ code: "USE-ONE", descriptor: "training/lessons/USE-ONE/lesson.json", status: "published", required: true }] } });
  await write(source, "training/outline.md", "# One lesson\nTry the application.\n");
  await write(source, "training/lessons/USE-ONE/lesson.json", { schemaVersion: 3, code: "USE-ONE", title: "Try the application", stage: "studio", prerequisites: [], estimatedMinutes: 5,
    visuals: [{ id: "request", descriptor: "../../visuals/request/visual.json" }],
    steps: [{ id: "explain", title: "Explain it", body: "explain.md", check: { kind: "self" }, required: true }] });
  await write(source, "training/lessons/USE-ONE/explain.md", "Explain what you tried in your own words.\n");
  await write(source, "training/visuals/request/visual.json", { schemaVersion: 1, id: "request", title: "One request", svg: "diagram.svg", controller: "controller.js",
    initialState: "overview", states: ["overview"], description: "A display-only request.", commands: presentation
      ? [{ name: "show", description: "Show one request.", completionState: "overview", parameters: [{ name: "label", required: true, maxLength: 16 }] }] : [] });
  await write(source, "training/visuals/request/diagram.svg", '<svg xmlns="http://www.w3.org/2000/svg"><title>SVG_SOURCE_ONLY</title></svg>');
  await write(source, "training/visuals/request/controller.js", 'throw new Error("CONTROLLER_SOURCE_MUST_NOT_RUN");\n');
  const commit = "a".repeat(40);
  const snapshot = path.join(systemRoot, "training/content/action-fixture", commit);
  await mkdir(path.dirname(snapshot), { recursive: true });
  await runTrainingCli(["bundle", source, snapshot], { write() {} });
  const bundle = JSON.parse(await readFile(path.join(snapshot, "bundle.json")));
  const topic = { schemaVersion: 1, topicId: "action-fixture", release: "0.1.0", repository: "examples/learn-action-fixture", commit, topicHash: bundle.topicHash };
  await write(snapshot, "pin.json", topic);
  const content = createInstalledTrainingContent({ systemRoot });
  const installed = await content.readTopic(topic);
  const course = { schemaVersion: 1, courseId: "introduction", title: "One introduction", release: "0.1.0", status: released ? "released" : "preview", topics: [{ topicId: topic.topicId, release: topic.release }] };
  const lock = createCourseLock(course, [{ topicId: topic.topicId, release: topic.release, repository: topic.repository, commit,
    topicManifest: installed.topicManifest, topicHash: installed.topicHash }]);
  const catalogue = createInstalledTrainingCatalogue({ systemRoot });
  await catalogue.enableCourse({ course, lock, expectedRevision: 0 });
  const learners = createTrainingLearnerState({ logger: silentLogger, systemRoot });
  const pin = { course: { courseId: course.courseId, release: course.release }, topic, lesson: { code: "USE-ONE", hash: bundle.lessons[0].hash } };
  const auth = { user: { uid: 42, username: "member", role: "member" } };
  const reserve = () => learners.reserveAttempt({ actor: auth.user, requestId: "start-one", expectedRevision: 0, pin });
  const input = { courseId: "introduction", release: "0.1.0", lessonCode: "USE-ONE", requestId: "start-one", expectedRevision: 0 };
  const calls = [];
  const exercises = {
    async startLesson(value) {
      calls.push({ operation: "start", value });
      return { ...await learners.reserveAttempt({ actor: value.actor, requestId: value.requestId, expectedRevision: value.expectedRevision, pin }), sourceRoot: "/PRIVATE_SOURCE", previewReady: true };
    },
    async prepareLesson(value) {
      calls.push({ operation: "resume", value });
      return { ...await learners.resumeAttempt(value), sourceRoot: "/PRIVATE_SOURCE", setup: { status: "pending", command: "PRIVATE_SHELL" }, previewReady: true };
    },
    // Stands in for the learning space's close (an archive), which the
    // learning space and preparation tests cover.
    async finishLesson(value) {
      calls.push({ operation: "finish", value });
      const { revision } = await learners.readState({ actor: value.actor });
      await learners.runPreparationExclusive(value, () => learners.endAttempt({ actor: value.actor, attemptId: value.attemptId,
        requestId: `close-${value.attemptId}`, expectedRevision: revision, reason: "archived" }));
      return { ok: true, attemptId: value.attemptId, closed: true };
    },
    async restartLesson(value) {
      calls.push({ operation: "restart", value });
      return { ...await learners.resumeAttempt(value), sourceRoot: "/PRIVATE_SOURCE", previewReady: true };
    }
  };
  function register(host = exercises, replacements = {}) {
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
    const operations = createTrainingOperations({
      logger: silentLogger,
      catalogue,
      learners,
      content,
      exercises: host,
      publishLearnerChanged: async () => {},
      ...replacements
    });
    const definitions = createTrainingActions({ operations });
    actions.register({ contributorId: "training", domain: "training", actions: definitions.map(definition => ({ ...definition, channels: ["api", "automation"], surfaces: ["app"] })) });
    registerVibe64ActionContext(actions, { resolveUser: async () => auth.user,
      authorizeProject() { throw new Error("Learning actions must not require a selected project."); } });
    const tools = createServiceToolCatalog(actions, { maxDirectTools: 100 });
    const context = { channel: "automation", surface: "app" };
    const toolSet = tools.resolveToolSet(context);
    const execute = (name, value = {}, channel = "api", extra = {}) => actions.execute({ actionId: `vibe64.training.${name}`, input: value,
      context: { channel, surface: "app", ...extra } });
    const tool = (name, value = {}) => {
      const definition = toolSet.tools.find(item => item.actionId === `vibe64.training.${name}`);
      assert.ok(definition);
      assert.doesNotThrow(() => tools.toOpenAiToolSchema(definition));
      return tools.executeToolCall({ toolName: definition.name, toolSet, context, argumentsText: JSON.stringify(value) });
    };
    return { actions, definitions, toolSet, execute, tool };
  }
  return { root, systemRoot, snapshot, auth, catalogue, content, learners, pin, reserve, input, calls, exercises, register };
}

async function inventory(root) {
  const records = [];
  async function visit(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else records.push({ path: path.relative(root, filename), hash: createHash("sha256").update(await readFile(filename)).digest("hex") });
    }
  }
  await visit(root);
  return records;
}

const excluded = /PRIVATE_SOURCE|PRIVATE_SHELL|SVG_SOURCE_ONLY|CONTROLLER_SOURCE_MUST_NOT_RUN|sourceRoot|repository|controller\.js|diagram\.svg|lesson\.md#|learnerId/u;

test("training queries share API/tool catalogue contracts and fresh member authority without project or writes", async t => {
  const f = await fixture(t);
  const c = f.register();
  assert.deepEqual(c.toolSet.tools.map(value => value.actionId ?? value.name).sort(), ["assistant_result_read", ...["courses.list", "courses.create", "available.list", "course.install", "learning.read", "lesson.start", "lesson.resume", "lesson.restart", "lesson.finish",
    "learning-mode.read", "learning-mode.set"].map(value => `vibe64.training.${value}`)].sort());
  let before = await inventory(f.systemRoot);
  for (const name of ["courses.list", "learning.read"]) {
    const { learnerId, ...api } = await c.execute(name);
    const tool = await c.tool(name);
    assert.equal(tool.ok, true, JSON.stringify(tool));
    // L binds its lesson requests to the browser reader's own learner identity; the tool result never carries it.
    assert.equal(learnerId, name === "learning.read" ? "42" : undefined);
    assert.deepEqual(tool.result, api);
    assert.doesNotMatch(JSON.stringify(tool.result), excluded);
    assert.doesNotMatch(JSON.stringify(api), excluded);
  }
  assert.deepEqual(await inventory(f.systemRoot), before);
  const reserved = await f.reserve();
  await rm(path.join(f.systemRoot, "editor-private/training/learners/NDI/active-lesson.json"));
  before = await inventory(f.systemRoot);
  const input = { attemptId: reserved.attempt.attemptId };
  const current = await c.execute("learning.read");
  assert.equal(current.activeSummaryCurrent, false);
  assert.equal(current.active.attemptId, input.attemptId);
  assert.deepEqual(await inventory(f.systemRoot), before);
});

test("host start and resume receive exact admitted IDs and same actor while projections exclude private preparation fields", async t => {
  const f = await fixture(t);
  const c = f.register(f.exercises);
  const api = await c.execute("lesson.start", f.input);
  const viaTool = await c.tool("lesson.start", f.input);
  assert.equal(viaTool.ok, true, JSON.stringify(viaTool));
  assert.deepEqual(viaTool.result, api);
  assert.equal(api.previewReady, false);
  // The fixture lesson declares no exercise, so its attempt names no practice project.
  assert.equal(Object.hasOwn(api.active, "preparation") || Object.hasOwn(api.active, "projectSlug"), false);
  assert.deepEqual(f.calls[0].value, { actor: f.auth.user, ...f.input });
  assert.equal(f.calls[0].value.actor, f.auth.user);
  assert.equal(f.calls[1].value.actor, f.auth.user);
  const request = { attemptId: api.active.attemptId };
  const resumed = await c.tool("lesson.resume", request);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.result.setupStatus, "pending");
  assert.equal(resumed.result.previewReady, false);
  assert.deepEqual(f.calls.at(-1).value, { actor: f.auth.user, ...request });
  assert.doesNotMatch(JSON.stringify(resumed), excluded);
  assert.equal((await f.learners.readState({ actor: f.auth.user })).progress.attempts.length, 1);
});

test("all training actions reject spoofed actor/paths and re-resolve login for retained native tools", async t => {
  const f = await fixture(t);
  const c = f.register(f.exercises);
  const reserved = await f.reserve();
  const inputs = { "courses.list": {}, "learning.read": {},
    "lesson.start": f.input, "lesson.resume": { attemptId: reserved.attempt.attemptId },
    "lesson.restart": { attemptId: reserved.attempt.attemptId, requestId: "restart-one", expectedRevision: reserved.revision },
    "lesson.finish": { attemptId: reserved.attempt.attemptId, expectedRevision: reserved.revision } };
  for (const [name, input] of Object.entries(inputs)) {
    for (const extra of [{ vibe64User: { role: "owner" } }, { actor: { uid: 42 } }, { userId: 42 }, { path: "/tmp/source" }, { projectSlug: "arbitrary" }, { command: "node" }]) {
      await assert.rejects(() => c.execute(name, { ...input, ...extra }), { code: "ACTION_VALIDATION_FAILED" });
    }
    await assert.rejects(() => c.execute(name, input, "api", { vibe64Action: { user: { uid: 42 } } }), { code: "vibe64_action_context_reserved" });
  }
  assert.equal(f.calls.length, 0);
  f.auth.user = { uid: 43, username: "another-member", role: "member" };
  assert.equal((await c.tool("learning.read")).result.active, null);
  f.auth.user = null;
  for (const [name, input] of Object.entries(inputs)) assert.equal((await c.tool(name, input)).ok, false);
  assert.equal(f.calls.length, 0);
  for (const definition of c.definitions) {
    // Owner-only creation refuses before resolving any login.
    await assert.rejects(() => underActionPolicy(definition).execute({ vibe64User: { uid: 42 }, ...inputs[definition.id.replace("vibe64.training.", "")] }, { actor: { id: "42" } }),
      { statusCode: definition.extensions.vibe64.ownerRequired ? 403 : 401 });
  }
});

test("invalid exact identities and revisions fail before exercise admission", async t => {
  const f = await fixture(t);
  const c = f.register(f.exercises);
  for (const change of [{ courseId: "../course" }, { release: "latest" }, { lessonCode: "../USE-ONE" }, { requestId: "x".repeat(65) },
    { expectedRevision: -1 }, { expectedRevision: 1.5 }, { expectedRevision: Number.MAX_SAFE_INTEGER + 1 }]) {
    await assert.rejects(() => c.execute("lesson.start", { ...f.input, ...change }), { code: "ACTION_VALIDATION_FAILED" });
  }
  for (const attemptId of ["", "../attempt", "aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa", "x".repeat(37)]) {
    await assert.rejects(() => c.execute("lesson.resume", { attemptId }), { code: "ACTION_VALIDATION_FAILED" });
  }
  assert.equal(f.calls.length, 0);
});

test("a refused preview start reports its owner-only admission message", async t => {
  const f = await fixture(t);
  const refusal = "This preview course can be tried only by the workspace owner until it is released.";
  const c = f.register({ async startLesson() {
    throw Object.assign(new Error(refusal), { code: "VIBE64_TRAINING_COURSE_PREVIEW", statusCode: 403 });
  } });
  await assert.rejects(() => c.execute("lesson.start", f.input), { code: "VIBE64_TRAINING_COURSE_PREVIEW", statusCode: 403, message: refusal });
});

test("a lesson refusal that says what to do next reaches the learner in its own words", async t => {
  const f = await fixture(t);
  // The real service, over a course disabled after the learner read the list.
  const service = createTrainingService({ catalogue: { async readCatalogue() {
    return { courses: [{ enabled: false, course: { courseId: "introduction", release: "0.1.0", status: "released" } }] };
  } } });
  await assert.rejects(() => f.register(service).execute("lesson.start", f.input),
    { code: "VIBE64_TRAINING_COURSE_UNAVAILABLE", statusCode: 409, message: /not enabled on this server\. Read the courses again/u });
  const saved = await f.reserve();
  for (const code of ["VIBE64_TRAINING_SETUP_CHANGED", "VIBE64_TRAINING_SESSION_MISSING", "VIBE64_TRAINING_SESSION_CONFLICT",
    "VIBE64_TRAINING_PROJECT_MISSING", "VIBE64_TRAINING_EXERCISE_OWNERSHIP_CONFLICT", "VIBE64_TRAINING_REQUEST_CONFLICT",
    "VIBE64_TRAINING_REQUEST_ENDED_ATTEMPT"]) {
    const message = `${code}: this exact recovery step.`;
    const c = f.register({ async prepareLesson() { throw conflictFailure(message, code); } });
    await assert.rejects(() => c.execute("lesson.resume", { attemptId: saved.attempt.attemptId }), { code, statusCode: 409, message });
  }
});

test("oversized projections and native failures remain bounded, truthful and source-free", async t => {
  const f = await fixture(t);
  const saved = await f.reserve();
  // The retired teaching brief was this bound's largest reader; an oversized
  // catalogue projection now proves the same shared result bound.
  const large = f.register(f.exercises, { catalogue: { ...f.catalogue, async readCatalogue() {
    return { revision: 1, courses: [{ enabled: true, lock: { topics: [] },
      course: { courseId: "large", release: "0.1.0", title: "x".repeat(128 * 1024), status: "released" } }] };
  } } });
  await assert.rejects(() => large.execute("courses.list"), { code: "VIBE64_TRAINING_ACTION_RESULT_TOO_LARGE" });
  const failure = f.register({ async startLesson() {
    throw Object.assign(new Error("Cannot rename /PRIVATE_SOURCE/progress.json"), { code: "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED", statusCode: 409 });
  }, async prepareLesson() { return { ok: false, error: "PRIVATE_SOURCE" }; } });
  const result = await failure.tool("lesson.start", f.input);
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), excluded);
  await assert.rejects(() => failure.execute("lesson.start", f.input), error => error.code === "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED" && error.statusCode === 409 && /same request\/attempt/u.test(error.message) && error.cause.message.includes("PRIVATE_SOURCE"));
  const resumed = await failure.tool("lesson.resume", { attemptId: saved.attempt.attemptId });
  assert.equal(resumed.ok, false);
  assert.doesNotMatch(JSON.stringify(resumed), excluded);
});

test("known preparation contention retains the same attempt and gives a safe specific retry instruction", async t => {
  const f = await fixture(t);
  const saved = await f.reserve();
  const c = f.register({ async prepareLesson() {
    throw Object.assign(new Error("busy /PRIVATE_SOURCE"), { code: "VIBE64_TRAINING_PREPARATION_BUSY", statusCode: 409 });
  } });
  await assert.rejects(() => c.execute("lesson.resume", { attemptId: saved.attempt.attemptId }), error => {
    assert.equal(error.code, "VIBE64_TRAINING_PREPARATION_BUSY");
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /retry the same attempt/u);
    assert.doesNotMatch(error.message, excluded);
    return true;
  });
});

// A start prepares the practice project and a finish archives it, which can outlast the hosted edge's minute.
test("the learner's own lesson start and finish answer within two seconds while they go on, and a repeat joins them", async t => {
  const f = await fixture(t);
  const preparation = Promise.withResolvers();
  const archive = Promise.withResolvers();
  const c = f.register({ ...f.exercises,
    async startLesson(value) { await preparation.promise; return f.exercises.startLesson(value); },
    async finishLesson(value) { await archive.promise; return f.exercises.finishLesson(value); } });
  // A request that waits for its work fails here instead of hanging the file.
  const answered = async (request, waitedFor) => {
    const timer = Promise.withResolvers();
    const timeout = setTimeout(() => timer.resolve(waitedFor), 2_900);
    const answer = await Promise.race([request, timer.promise]).finally(() => clearTimeout(timeout));
    if (answer !== waitedFor) return answer;
    preparation.resolve();
    archive.resolve();
    return assert.fail(waitedFor);
  };
  const held = await answered(c.execute("lesson.start", f.input), "The start waited for its preparation");
  assert.deepEqual(held, { ok: true, preparing: true, requestId: "start-one", waitingFor: "preparing" });
  const repeat = c.execute("lesson.start", f.input);
  preparation.resolve();
  const started = await repeat;
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(f.calls.filter(call => call.operation === "start").length, 1, "The repeat joined the running start");
  const input = { attemptId: started.active.attemptId, expectedRevision: started.revision };
  assert.deepEqual(await answered(c.execute("lesson.finish", input), "The finish waited for its archive"),
    { ok: true, finishing: true, attemptId: input.attemptId, waitingFor: "finishing" });
  const finishing = c.execute("lesson.finish", input);
  archive.resolve();
  assert.deepEqual(await finishing, { ok: true, available: true, changed: true });
  assert.equal(f.calls.filter(call => call.operation === "finish").length, 1, "The repeat joined the running finish");
});

test("finish and ended-start replay expose the original target and actual active state without project effects", async t => {
  const f = await fixture(t);
  const c = f.register(f.exercises);
  const first = await c.execute("lesson.start", f.input);
  const input = { attemptId: first.active.attemptId, expectedRevision: first.revision };
  assert.deepEqual(await c.execute("lesson.finish", input), { ok: true, available: true, changed: true });
  assert.deepEqual(f.calls.at(-1), { operation: "finish", value: { actor: f.auth.user, attemptId: input.attemptId, expectedRevision: input.expectedRevision } });
  assert.equal(f.calls.at(-1).value.actor, f.auth.user);
  const definition = c.definitions.find(value => value.id === "vibe64.training.lesson.finish");
  assert.equal(Object.hasOwn(definition, "idempotency"), false);
  assert.match(definition.extensions.assistant.description, /archived as one bundle/u);
  const { revision } = await f.learners.readState({ actor: f.auth.user });
  const start = await c.execute("lesson.start", { ...f.input, requestId: "start-second", expectedRevision: revision });
  assert.notEqual(start.active.attemptId, input.attemptId);
  const before = await inventory(f.systemRoot);
  const oldStart = await c.tool("lesson.start", f.input);
  assert.equal(oldStart.ok, true);
  assert.equal(oldStart.result.attempt.attemptId, input.attemptId);
  assert.equal(oldStart.result.attempt.ended.reason, "archived");
  assert.equal(oldStart.result.active.attemptId, start.active.attemptId);
  assert.equal(oldStart.result.completion, null);
  assert.equal(oldStart.result.previewReady, false);
  assert.equal(oldStart.result.replayed, true);
  assert.doesNotMatch(JSON.stringify(oldStart.result), excluded);
  assert.deepEqual(await inventory(f.systemRoot), before);
  assert.equal((await f.learners.readState({ actor: f.auth.user })).active.attemptId, start.active.attemptId);
  await assert.rejects(readFile(path.join(f.systemRoot, "projects")), { code: "ENOENT" });
});

test("restart and finish reject malformed or unauthorized input before effects", async t => {
  const f = await fixture(t);
  const saved = await f.reserve();
  const input = { attemptId: saved.attempt.attemptId, requestId: "close-one", expectedRevision: saved.revision };
  const inputs = { "lesson.restart": input, "lesson.finish": { attemptId: input.attemptId, expectedRevision: input.expectedRevision } };
  const c = f.register(f.exercises);
  for (const name of ["lesson.restart", "lesson.finish"]) {
    for (const change of [{ attemptId: "../attempt" }, { requestId: " " }, { expectedRevision: -1 }, { reason: "deleted" }, { archive: true }]) {
      await assert.rejects(() => c.execute(name, { ...inputs[name], ...change }), { code: "ACTION_VALIDATION_FAILED" });
    }
  }
  assert.equal(f.calls.length, 0);
  f.auth.user = null;
  assert.equal((await c.tool("lesson.finish", inputs["lesson.finish"])).ok, false);
  assert.equal(f.calls.length, 0);
  f.auth.user = { uid: 42, username: "member", role: "member" };
  const failed = f.register({ async restartLesson() {
    throw Object.assign(new Error("Cannot write /PRIVATE_SOURCE"), { code: "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED", statusCode: 409 });
  }, async finishLesson() {
    throw Object.assign(new Error("Pass every required step before finishing this lesson. Nothing was changed."), { code: "VIBE64_TRAINING_LESSON_INCOMPLETE", statusCode: 409 });
  } });
  const result = await failed.tool("lesson.restart", { ...input, confirmed: true });
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), excluded);
  await assert.rejects(() => failed.execute("lesson.restart", input), error => error.code === "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED" &&
    error.statusCode === 409 && /same request\/attempt/u.test(error.message));
  await assert.rejects(() => failed.execute("lesson.finish", inputs["lesson.finish"]), { code: "VIBE64_TRAINING_LESSON_INCOMPLETE",
    message: "Pass every required step before finishing this lesson. Nothing was changed." }, "a lesson refusal keeps its own message");
  assert.equal((await f.learners.readState({ actor: f.auth.user })).active.attemptId, input.attemptId);
});

test("Colleague restarts a lesson only with the person's confirmation; the learner's own button needs none", async t => {
  const f = await fixture(t);
  const saved = await f.reserve();
  const input = { attemptId: saved.attempt.attemptId, requestId: "restart-one", expectedRevision: saved.revision };
  const c = f.register(f.exercises);
  for (const value of [input, { ...input, confirmed: false }]) {
    await assert.rejects(() => c.execute("lesson.restart", value, "automation"), error =>
      error.code === "VIBE64_TRAINING_LESSON_UNCONFIRMED" && /confirmed: true/u.test(error.message));
    const refused = await c.tool("lesson.restart", value);
    assert.equal(refused.ok, false);
  }
  assert.equal(f.calls.length, 0, "an unconfirmed restart reaches no exercise owner");
  assert.equal((await c.tool("lesson.restart", { ...input, confirmed: true })).ok, true);
  await c.execute("lesson.restart", input);
  assert.deepEqual(f.calls.map(call => call.operation), ["restart", "restart"]);
});

test("a lesson action that fails still tells every tab to reread, since it may already have changed the lesson", async t => {
  const f = await fixture(t);
  const published = [];
  const failing = { async startLesson() {
    throw Object.assign(new Error("setup failed"), { code: "VIBE64_TRAINING_PREPARATION_FAILED", statusCode: 409 });
  }, async restartLesson() {
    throw Object.assign(new Error("busy"), { code: "VIBE64_TRAINING_PREPARATION_BUSY", statusCode: 409 });
  } };
  const c = f.register(failing, { async publishLearnerChanged(event) { published.push(event); } });
  const attemptId = "11111111-1111-4111-8111-111111111111";
  await assert.rejects(() => c.execute("lesson.start", f.input), { code: "VIBE64_TRAINING_PREPARATION_FAILED" });
  await assert.rejects(() => c.execute("lesson.restart", { attemptId, requestId: "restart-one", expectedRevision: 0 }),
    { code: "VIBE64_TRAINING_PREPARATION_BUSY" });
  assert.deepEqual(published.map(event => [event.attemptId, event.reason]), [["", "lesson"], [attemptId, "lesson"]]);
});

test("history tool projections preserve original provenance without leaking identities or executable sources", async t => {
  const f = await fixture(t);
  const c = f.register(f.exercises);
  const reserved = await f.reserve();
  const { attemptId } = reserved.attempt;
  const ended = await f.learners.endAttempt({ actor: f.auth.user, attemptId, requestId: "retire-one", expectedRevision: reserved.revision, reason: "deleted" });
  const next = await c.execute("lesson.start", { ...f.input, requestId: "start-two", expectedRevision: ended.revision });
  const before = await inventory(f.systemRoot);
  const { learnerId, ...read } = await c.execute("learning.read");
  const toolRead = await c.tool("learning.read");
  assert.equal(learnerId, "42", "only the browser reader receives its own learner identity");
  assert.deepEqual(toolRead.result, read);
  assert.equal(read.history.length, 1);
  assert.equal(read.history[0].attemptId, attemptId);
  assert.equal(read.history[0].ended.reason, "deleted");
  assert.deepEqual(read.lessonProgress.map(value => [value.lessonCode, value.open]), [["USE-ONE", true]],
    "one per-lesson summary joins the ended attempt and the open successor");
  assert.equal(read.active.attemptId, next.active.attemptId);
  assert.doesNotMatch(JSON.stringify(read), excluded);
  assert.deepEqual(await inventory(f.systemRoot), before);
  f.auth.user = { uid: 43, username: "other", role: "member" };
  assert.equal((await c.tool("learning.read")).result.history.length, 0);
});

// learning.read returns the newest 20 ended attempts in history, oldest first, and counts the older ones in
// historyOlder: the history grows by one entry per ended lesson, and a read past 128 KiB is refused, never trimmed.
test("learning.read returns the newest 20 ended attempts and counts the older ones", async t => {
  const f = await fixture(t);
  const c = f.register(f.exercises);
  const endMany = async count => {
    const ids = [];
    let revision = (await f.learners.readState({ actor: f.auth.user })).revision;
    for (let index = 0; index < count; index += 1) {
      const reserved = await f.learners.reserveAttempt({ actor: f.auth.user, requestId: `start-${ids.length + index}`, expectedRevision: revision, pin: f.pin });
      const ended = await f.learners.endAttempt({ actor: f.auth.user, attemptId: reserved.attempt.attemptId, requestId: `end-${ids.length + index}`,
        expectedRevision: reserved.revision, reason: "deleted" });
      revision = ended.revision;
      ids.push(reserved.attempt.attemptId);
    }
    return ids;
  };
  const few = await endMany(3);
  const read = await c.execute("learning.read");
  assert.deepEqual([read.history.map(value => value.attemptId), read.historyOlder], [few, 0]);
  const more = [...few, ...await endMany(25)];
  // The store keeps the newest ended attempts its count and byte bounds allow: the read shows the newest 20 of those.
  const retained = (await f.learners.readState({ actor: f.auth.user })).progress.attempts.filter(value => value.ended)
    .map(value => value.attemptId);
  assert.ok(retained.length > 20, `${retained.length} ended attempts retained`);
  assert.deepEqual(retained, more.slice(-retained.length));
  const reread = await c.execute("learning.read");
  assert.deepEqual([reread.history.map(value => value.attemptId), reread.historyOlder], [more.slice(-20), retained.length - 20]);
  assert.deepEqual((await c.tool("learning.read")).result.historyOlder, retained.length - 20);
});

// These appended cases compose the real original installed/learning/preparation
// owners. They do not launch a native teacher, provision an exercise or prove UI.
test("standalone Training Feature uses actual OS-owner authority only for trusted learning transports", async t => {
  const f = await fixture(t);
  const [{ Vibe64TrainingFeature }, { configureStudioProjectContext }, { currentOsUser },
    { WORKSPACE_OPERATION }, { createSchema }, { default: Fastify }] = await Promise.all([
    import("../../packages/vibe64-training/src/server/Vibe64TrainingFeature.js"),
    import("@local/vibe64-core/server/studioProjectContext"), import("@local/vibe64-core/server/osUserIdentity"),
    import("@local/vibe64-core/server/actionContext"), import("@jskit-ai/kernel/shared/validators"), import("fastify")
  ]);
  configureStudioProjectContext({ env: process.env, explicitSystemRoot: f.systemRoot, explicitTargetRoot: f.root,
    explicitManagedSourceRoot: path.join(f.systemRoot, "managed-source") });
  t.after(() => configureStudioProjectContext({ env: process.env }));
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const server = Fastify();
  t.after(() => server.close());
  server.decorateRequest("executeAction", function ({ actionId, input }) {
    return actions.execute({ actionId, input, context: { channel: "api", surface: this.routeOptions.config.surface,
      requestMeta: { request: this } } });
  });
  const registered = [];
  const http = { router: { register(method, url, options, handler) {
    registered.push({ method, url });
    server.route({ method, url, config: { surface: options.surface }, handler });
  } } };
  const unexpected = () => assert.fail("no-exercise preparation must not invoke source, setup or native session effects");
  const fileSaveOwners = [];
  const sourceEditor = { setFileSaveOwner(owner) { fileSaveOwners.push(owner); } };
  const { training } = await Vibe64TrainingFeature.setup({ actionCatalogue: actions, http,
    env: {},
    events: { async publish() {} },
    logger: { warn() {} },
    project: { createRuntime: unexpected, createRuntimeWithoutSource: unexpected, runInProjectContext: unexpected },
    sessions: { createSession: unexpected, inspectSession: unexpected },
    sourceEditor,
    terminals: { outputTargetStatus: unexpected, closeProjectRuntime: unexpected }, trainingHost: null });
  // A failed assertion still releases the process-wide core readers setup registered.
  let shutDown = false;
  const shutdownFeature = () => {
    if (shutDown) return;
    shutDown = true;
    Vibe64TrainingFeature.shutdown({ sourceEditor, trainingHost: null }, { outputs: { training } });
  };
  t.after(shutdownFeature);
  assert.deepEqual(fileSaveOwners.map(owner => typeof owner), ["function"], "the learner's Files saves record their code authorship");
  // Learner-scoped realtime notices go through the runtime events.
  assert.deepEqual(Vibe64TrainingFeature.optional, {
    colleague: "vibe64.colleague",
    learningFacts: "vibe64.training.learning-facts",
    trainingHost: "vibe64.training.host"
  });
  assert.equal(Vibe64TrainingFeature.requires.events, "runtime.events");
  assert.equal(Vibe64TrainingFeature.requires.sourceEditor, "vibe64.source-editor");
  assert.equal(typeof training.checks.runOrientationCheck, "function");
  assert.equal(typeof training.checks.runCodeCheck, "function");
  assert.deepEqual(Object.keys(training).filter(key => key !== "checks").sort(), ["catalogue", "codeAuthorship", "content", "courseInstaller", "exercises",
    "learnerNotes", "learners", "learningSpace", "lessonVisuals", "operations", "publishLearnerChanged", "stepOperations", "steps"]);
  // Rev 4 C2: the standalone learning space lists and closes attempts with
  // the shared project archive service.
  assert.deepEqual(Object.keys(training.learningSpace).sort(), ["closeAttempt", "deleteArchive", "exists", "list"]);
  assert.deepEqual(Object.keys(training.exercises).sort(), ["deleteLesson", "finishLesson", "prepareLesson", "restartLesson", "startLesson"]);
  // Learning v2 phase 2 retired the source-less Main teacher and its lesson-scoped routes.
  assert.equal(registered.some(route => route.url.startsWith("/api/learning/")), false);
  assert.equal(new Set(registered.map(route => `${route.method} ${route.url}`)).size, registered.length);
  const observed = [];
  actions.register({ contributorId: "original-local-scopes", domain: "test", actions: ["vibe64.working.fixture", "vibe64.colleague.fixture"].map(id =>
    Object.freeze({ extensions: { vibe64: WORKSPACE_OPERATION }, id, kind: "query", channels: ["api"], surfaces: ["app"],
      input: { mode: "create", schema: createSchema({}) }, execute(input, context) {
        observed.push({ input, context }); return { ok: true };
      } })) });
  const courses = await server.inject({ method: "GET", url: "/api/vibe64/training/courses" });
  assert.equal(courses.statusCode, 200, courses.body);
  assert.equal(courses.json().courses[0].lessons[0].code, f.input.lessonCode);
  const initial = await server.inject({ method: "GET", url: "/api/vibe64/training/learning" });
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal(initial.json().revision, 0);
  const osActor = currentOsUser();
  // Another account than the one running the test, whatever its uid (a test machine's account made by
  // `useradd --system` is often 999).
  const forged = { uid: osActor.uid + 1, username: "forged" };
  const started = await server.inject({ method: "POST", url: "/api/vibe64/training/lessons/start", payload: {
    ...f.input, actor: forged, vibe64User: { uid: forged.uid, role: "owner" }
  } });
  assert.equal(started.statusCode, 200, started.body);
  const id = started.json().active.attemptId;
  const state = await training.learners.readState({ actor: osActor });
  assert.equal(state.progress.learnerId, String(osActor.uid));
  assert.equal(state.active.attemptId, id);
  assert.equal(Object.hasOwn(state.active, "preparation") || Object.hasOwn(state.active, "projectSlug"), false);
  assert.equal((await training.learners.readState({ actor: forged })).progress.attempts.length, 0);
  const resumed = await server.inject({ method: "POST", url: `/api/vibe64/training/attempts/${id}/resume`, payload: {
    attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  } });
  assert.equal(resumed.statusCode, 200, resumed.body);
  assert.equal(resumed.json().active.attemptId, id, "the saved path attempt wins over a conflicting body");
  assert.equal((await training.learners.readLearningMode({ actor: osActor })).on, true, "a start switches to Learn mode");
  const develop = await server.inject({ method: "POST", url: "/api/vibe64/training/learning-mode", payload: { on: false } });
  assert.equal(develop.statusCode, 200, develop.body);
  assert.deepEqual([develop.json().learningMode.on, develop.json().learningMode.currentAttemptId], [false, id], "the lesson stays in progress");
  const finished = await server.inject({ method: "POST", url: `/api/vibe64/training/attempts/${id}/finish`, payload: {
    expectedRevision: (await training.learners.readState({ actor: osActor })).revision
  } });
  assert.equal(finished.statusCode, 409, finished.body);
  assert.equal(finished.json().code, "VIBE64_TRAINING_LESSON_INCOMPLETE");
  const deleted = await server.inject({ method: "POST", url: `/api/vibe64/training/attempts/${id}/delete`, payload: {} });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json(), { ok: true, available: true, attemptId: id, changed: true });
  assert.equal((await training.learners.readState({ actor: osActor })).active, null);
  const listed = await server.inject({ method: "GET", url: "/api/vibe64/training/practice" });
  assert.deepEqual(listed.json(), { ok: true, available: true, current: null, archived: [] }, "a delete keeps no archive");
  const inheritedRemoteRequest = Object.create({
    get ip() { return "198.51.100.7"; }, get headers() { return { host: "untrusted.example" }; },
    vibe64User: { uid: osActor.uid, username: osActor.username, role: "owner" }
  });
  for (const request of [undefined, inheritedRemoteRequest, { ip: "198.51.100.7", headers: { host: "untrusted.example" },
    vibe64User: { uid: osActor.uid, username: osActor.username, role: "owner" } }]) {
    await assert.rejects(actions.execute({ actionId: "vibe64.training.learning.read", input: {},
      context: { channel: "internal", surface: "app", requestMeta: { request } } }), { code: "vibe64_auth_required" });
  }
  for (const actionId of ["vibe64.working.fixture", "vibe64.colleague.fixture"]) {
    await actions.execute({ actionId, input: {}, context: { channel: "api", surface: "app",
      requestMeta: { request: { ip: "127.0.0.1", headers: { host: "localhost" } } } } });
  }
  assert.equal(observed.length, 2);
  for (const result of observed) {
    assert.equal(result.input.vibe64User, undefined);
    assert.equal(result.context.vibe64Action, undefined, "Working/Colleague do not acquire OS-owner authority");
  }
  // Shutdown releases the core readers setup registered and clears the save owner it filled.
  shutdownFeature();
  assert.deepEqual(fileSaveOwners.slice(1), [null]);
});

test("a host's Training Feature shuts down without releasing core slots it never registered", async t => {
  const f = await fixture(t);
  const { Vibe64TrainingFeature } = await import("../../packages/vibe64-training/src/server/Vibe64TrainingFeature.js");
  const trainingHost = Object.freeze({ catalogue: f.catalogue, content: f.content, learners: f.learners,
    exercises: f.exercises });
  const outputs = await Vibe64TrainingFeature.setup({ actionCatalogue: {
    register() { assert.fail("a host's training registers no actions"); },
    registerContextContributor() { assert.fail("a host's training registers no authority"); }
  }, env: {}, http: { router: { register() {} } }, project: {}, sessions: {}, terminals: {}, trainingHost });
  assert.doesNotThrow(() => Vibe64TrainingFeature.shutdown({ trainingHost }, { outputs }));
});

test("catalogue Training Feature retains exact supplied owners and registers no second actions, authority or lesson routes", async t => {
  const f = await fixture(t);
  const { Vibe64TrainingFeature } = await import("../../packages/vibe64-training/src/server/Vibe64TrainingFeature.js");
  const registered = [];
  const trainingHost = Object.freeze({ catalogue: f.catalogue, content: f.content, learners: f.learners,
    exercises: f.exercises });
  const outputs = await Vibe64TrainingFeature.setup({ actionCatalogue: {
    register() { assert.fail("the hosted original action catalogue must not be registered twice"); },
    registerContextContributor() { assert.fail("the hosted original authority must not be registered twice"); }
  }, http: { router: { register(method, url, options, handler) { registered.push({ method, url, options, handler }); } } },
    env: {}, project: {}, sessions: {}, terminals: {}, trainingHost });
  assert.equal(outputs.training, trainingHost);
  // Learning v2 phase 2 retired the Main teacher's presentation, practical,
  // brief, visual checkpoint and lesson-scoped visual routes.
  const originalRoutes = registered;
  // Learning v2 adds the lesson reader, step, reader-position, lesson lifecycle
  // and archive routes, the learner's own teacher notes (contract C7) and Learn mode.
  assert.equal(originalRoutes.length, 26);
  assert.equal(registered.every(route => route.options.surface === "app"), true);
  assert.equal(registered.some(route => route.url.startsWith("/api/learning/")), false);
  assert.equal(new Set(registered.map(route => `${route.method} ${route.url}`)).size, registered.length);
  assert.deepEqual(originalRoutes.map(route => [route.method, route.url]), [
    ["GET", "/api/vibe64/training/courses"], ["POST", "/api/vibe64/training/courses"],
    ["GET", "/api/vibe64/training/available"], ["POST", "/api/vibe64/training/courses/install"], ["GET", "/api/vibe64/training/learning"],
    ["POST", "/api/vibe64/training/lessons/start"],
    ["POST", "/api/vibe64/training/attempts/:attemptId/resume"], ["POST", "/api/vibe64/training/attempts/:attemptId/restart"],
    ["POST", "/api/vibe64/training/attempts/:attemptId/finish"], ["POST", "/api/vibe64/training/attempts/:attemptId/delete"],
    ["GET", "/api/vibe64/training/lesson"], ["GET", "/api/vibe64/training/attempts/:attemptId/lesson"],
    ["POST", "/api/vibe64/training/attempts/:attemptId/steps/observe"], ["POST", "/api/vibe64/training/attempts/:attemptId/steps/check"],
    ["POST", "/api/vibe64/training/attempts/:attemptId/steps/answer"], ["POST", "/api/vibe64/training/attempts/:attemptId/steps/done"],
    ["POST", "/api/vibe64/training/attempts/:attemptId/steps/review"], ["POST", "/api/vibe64/training/attempts/:attemptId/reader"],
    ["GET", "/api/vibe64/training/practice"], ["POST", "/api/vibe64/training/archives/:attemptId/delete"],
    ["GET", "/api/vibe64/training/learning-mode"], ["POST", "/api/vibe64/training/learning-mode"],
    ["GET", "/api/vibe64/training/teacher-notes"], ["POST", "/api/vibe64/training/teacher-notes"],
    ["POST", "/api/vibe64/training/teacher-notes/clear"],
    ["GET", "/api/vibe64/training/attempts/:attemptId/visuals/:visualId"]
  ]);
});

test("owner custom course pins installed released topics through the original catalogue owner", async t => {
  const f = await fixture(t, { released: true });
  const c = f.register();
  const listed = await c.execute("courses.list");
  assert.equal(listed.canCreateCourses, false);
  assert.equal(listed.canTryPreviews, false);
  assert.deepEqual(listed.courses[0].topics, [{ topicId: "action-fixture", release: "0.1.0", title: "Action fixture" }]);
  const input = { title: " My path ", topics: [{ topicId: "action-fixture", release: "0.1.0" }], expectedRevision: listed.revision };
  const before = await inventory(f.systemRoot);
  await assert.rejects(c.execute("courses.create", input), { code: "vibe64_owner_required" });
  assert.deepEqual(await inventory(f.systemRoot), before, "a member cannot change the catalogue");
  f.auth.user = { ...f.auth.user, role: "owner" };
  assert.equal((await c.execute("courses.list")).canCreateCourses, true);
  assert.equal((await c.execute("courses.list")).canTryPreviews, true);
  const created = await c.execute("courses.create", input);
  assert.deepEqual(created.course, { courseId: "custom-my-path", release: "1.0.0", title: "My path", status: "released", enabled: true });
  const catalogue = await f.catalogue.readCatalogue();
  const [original, custom] = catalogue.courses;
  assert.equal(custom.enabled, true);
  assert.deepEqual(custom.lock.topics, original.lock.topics, "the custom course reuses the exact installed topic pins");
  const courses = (await c.execute("courses.list")).courses;
  assert.deepEqual(courses[1].lessons, courses[0].lessons, "lesson identities are shared, so saved progress counts in both");
  for (const extra of [{ vibe64User: { role: "owner" } }, { courseId: "introduction" }, { path: "/tmp/source" }]) {
    await assert.rejects(() => c.execute("courses.create", { ...input, ...extra }), { code: "ACTION_VALIDATION_FAILED" });
  }
  const replay = await c.execute("courses.create", { ...input, expectedRevision: created.revision });
  assert.equal(replay.revision, created.revision, "an identical retry changes nothing");
  await assert.rejects(c.execute("courses.create", { ...input, title: "My path!", expectedRevision: created.revision }), { code: "VIBE64_TRAINING_COURSE_EXISTS" });
  await assert.rejects(c.execute("courses.create", { ...input, title: "Twice", topics: [...input.topics, ...input.topics], expectedRevision: created.revision }),
    { code: "VIBE64_TRAINING_COURSE_TOPICS_INVALID" });
  await assert.rejects(c.execute("courses.create", { ...input, title: "Missing", topics: [{ topicId: "missing", release: "0.1.0" }], expectedRevision: created.revision }),
    { code: "VIBE64_TRAINING_COURSE_TOPIC_UNAVAILABLE" });
  await assert.rejects(c.execute("courses.create", { ...input, title: "Stale", expectedRevision: 0 }), { code: "VIBE64_TRAINING_CATALOGUE_REVISION_CONFLICT" });
  await f.catalogue.disableCourse({ courseId: "introduction", release: "0.1.0", expectedRevision: created.revision });
  await f.catalogue.disableCourse({ courseId: "custom-my-path", release: "1.0.0", expectedRevision: created.revision + 1 });
  await assert.rejects(c.execute("courses.create", { ...input, title: "Disabled source", expectedRevision: created.revision + 2 }),
    { code: "VIBE64_TRAINING_COURSE_TOPIC_UNAVAILABLE" }, "custom courses use only topics from enabled released courses");
  assert.equal((await f.catalogue.readCatalogue()).courses.length, 2);
});
