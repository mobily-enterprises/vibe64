import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTrainingOperations } from "../../packages/vibe64-training/src/server/trainingOperations.js";
import { conflictFailure } from "../../packages/vibe64-training/src/server/errors.js";

// What a learner reads when Training refuses or fails: a refusal's own words, one bad record not hiding the rest,
// and the catalogue read and the course install each saying what they did.

const buildCommand = fileURLToPath(new URL("../../packages/vibe64-usage-recording/runtime/php/build.mjs", import.meta.url));
const context = { channel: "automation", vibe64Action: { user: { uid: 42, username: "ada", role: "member" } } };
const input = { courseId: "intro", release: "0.1.0", lessonCode: "ONE", requestId: "start-1", expectedRevision: 0 };

function operations(owners = {}) {
  const warnings = [];
  const ops = createTrainingOperations({
    catalogue: {},
    learners: {},
    content: {},
    exercises: {},
    courseInstaller: {},
    learningSpace: {},
    publishLearnerChanged: async () => {},
    logger: { warn: (...args) => warnings.push(args), info() {}, error() {}, debug() {} },
    ...owners
  });
  return { ops, warnings };
}

test("a lesson start refused by the session or project owner reports that owner's own message", async () => {
  for (const code of ["VIBE64_TRAINING_PREPARATION_FAILED", "vibe64_session_limit_reached"]) {
    const message = `The workspace is full (${code}). Archive a session, then start again.`;
    const { ops } = operations({ exercises: { async startLesson() { throw conflictFailure(message, code); } } });
    await assert.rejects(ops.startLesson(input, context), { code, statusCode: 409, message });
  }
  const { ops } = operations({ exercises: { async startLesson() { throw Object.assign(new Error("Cannot read /PRIVATE/state.json"), { code: "ENOENT" }); } } });
  await assert.rejects(ops.startLesson(input, context), error => !/PRIVATE/u.test(error.message) && /training operation could not complete/u.test(error.message));
});

test("one lesson without a bounded title is listed by its code and does not hide the courses", async () => {
  const topic = { topicId: "basics", release: "0.1.0", commit: "a".repeat(40), manifestHash: "b".repeat(64), repository: "x/y",
    lessons: [{ code: "ONE", hash: "1".repeat(64), status: "published", required: true }, { code: "TWO", hash: "2".repeat(64), status: "published", required: true }] };
  const catalogue = { async readCatalogue() {
    return { revision: 3, courses: [{ enabled: true, course: { courseId: "intro", release: "0.1.0", title: "Intro", status: "released" }, lock: { topics: [topic] },
      topicTitles: [{ topicId: "basics", release: "0.1.0", title: "Basics" }],
      lessonTitles: [{ topicId: "basics", topicRelease: "0.1.0", code: "ONE", hash: "1".repeat(64), title: "First lesson" }] }] };
  } };
  const { ops, warnings } = operations({ catalogue, content: { async readLesson() { return { steps: [] }; } } });
  const listed = await ops.listCourses({}, context);
  assert.deepEqual(listed.courses[0].lessons.map(lesson => [lesson.code, lesson.title]), [["ONE", "First lesson"]]);
  assert.deepEqual(listed.courses[0].unusableLessons, [{ code: "TWO", title: "TWO" }]);
  assert.equal(warnings.length, 1, "the lesson without a title is logged for the owner");
});

test("a topic whose lessons all lack a bounded title is left out, its lessons named by code", async () => {
  const pin = { commit: "a".repeat(40), manifestHash: "b".repeat(64), repository: "x/y" };
  const basics = { ...pin, topicId: "basics", release: "0.1.0", lessons: [{ code: "ONE", hash: "1".repeat(64), status: "published", required: true }] };
  const extras = { ...pin, topicId: "extras", release: "0.1.0",
    lessons: [{ code: "TWO", hash: "2".repeat(64), status: "published", required: true }, { code: "THREE", hash: "3".repeat(64), status: "published", required: false }] };
  const catalogue = { async readCatalogue() {
    return { revision: 3, courses: [{ enabled: true, course: { courseId: "intro", release: "0.1.0", title: "Intro", status: "released" },
      lock: { topics: [basics, extras] },
      topicTitles: [{ topicId: "basics", release: "0.1.0", title: "Basics" }, { topicId: "extras", release: "0.1.0", title: "Extras" }],
      lessonTitles: [{ topicId: "basics", topicRelease: "0.1.0", code: "ONE", hash: "1".repeat(64), title: "First lesson" },
        { topicId: "extras", topicRelease: "0.1.0", code: "THREE", hash: "3".repeat(64), title: "" }] }] };
  } };
  const { ops } = operations({ catalogue, content: { async readLesson() { return { steps: [] }; } } });
  const [course] = (await ops.listCourses({}, context)).courses;
  assert.deepEqual(course.topics, [{ topicId: "basics", release: "0.1.0", title: "Basics" }]);
  assert.deepEqual(course.lessons.map(lesson => [lesson.topicId, lesson.code]), [["basics", "ONE"]]);
  assert.deepEqual(course.unusableLessons, [{ code: "TWO", title: "TWO" }, { code: "THREE", title: "THREE" }]);
});

test("a failed read of the available courses says the read failed, not that an install did", async () => {
  const cause = Object.assign(new Error("The catalogue host did not answer."), { code: "ECONNRESET", statusCode: 422 });
  const { ops } = operations({ courseInstaller: { async listAvailable() { throw cause; }, async installCourse() { throw cause; } } });
  await assert.rejects(ops.listAvailableCourses({}, context), error => error.statusCode === 422 &&
    error.message.startsWith("The available courses could not be read: The catalogue host did not answer. Nothing was installed. Retry") &&
    !/installed: |No course was enabled/u.test(error.message));
  await assert.rejects(ops.installCourse({ courseId: "intro", release: "0.1.0" }, context), error => error.statusCode === 422 &&
    error.message.startsWith("The course could not be installed: The catalogue host did not answer. No course was enabled. Retry") &&
    !error.message.includes(".."));
});

test("the PHP usage module build command refuses unknown options and accepts a separate php-config path", () => {
  const run = (...args) => spawnSync(process.execPath, [buildCommand, ...args], { encoding: "utf8", env: { ...process.env, PATH: path.dirname(process.execPath) } });
  const typo = run("--forse");
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /Unknown argument --forse\./u);
  assert.match(typo.stderr, /Usage: node build\.mjs/u);
  assert.equal(typo.stdout, "");
  const missing = run("--php-config");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--php-config needs the path of a php-config\./u);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node build\.mjs/u);
  assert.equal(help.stderr, "");
  // The separate form reaches the build, which reports the path it was given.
  const separate = run("--php-config", "/nonexistent/php-config8.3");
  assert.equal(separate.status, 1);
  assert.match(separate.stderr, /was not built/u);
  assert.doesNotMatch(separate.stderr, /Usage:|Unknown argument/u);
});
