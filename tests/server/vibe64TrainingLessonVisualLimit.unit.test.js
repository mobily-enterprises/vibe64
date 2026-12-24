import assert from "node:assert/strict";
import test from "node:test";
import { createTrainingLessonVisuals } from "../../packages/vibe64-training/src/server/lessonVisuals.js";

// A lesson diagram is returned whole with its pinned files, inside the transport limit (48 MiB once encoded), or not at all.

const ATTEMPT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const pin = {
  course: { courseId: "intro", release: "0.1.0" },
  topic: { topicId: "steps", release: "0.1.0", commit: "e".repeat(40), topicHash: "h".repeat(64) },
  lesson: { code: "STEPS-ONE", hash: "l".repeat(64) }
};
const context = { requestMeta: { request: { vibe64User: { uid: 42, username: "alice" } } } };

function visuals(controllerBytes) {
  const read = [];
  const resource = {
    pin: pin.topic,
    lessonCode: pin.lesson.code,
    lessonHash: pin.lesson.hash,
    id: "flow",
    descriptorPath: "visuals/flow/visual.json",
    visual: { id: "flow" },
    svg: { path: "visuals/flow/visual.svg", bytes: Buffer.from("<svg/>") },
    controller: { path: "visuals/flow/controller.js", bytes: controllerBytes },
    assets: []
  };
  return {
    read,
    owner: createTrainingLessonVisuals({
      learners: { readState: async () => ({ revision: 3, progress: { attempts: [{ attemptId: ATTEMPT, pin }] } }) },
      content: { readVisual: async input => { read.push(input); return resource; } }
    })
  };
}

test("a diagram within the transport limit is returned base64-encoded with its files", async () => {
  const { owner } = visuals(Buffer.from("export default {};"));
  const result = await owner.readLessonVisual({ attemptId: ATTEMPT, visualId: "flow" }, context);
  assert.equal(result.revision, 3);
  assert.deepEqual(result.svg, { path: "visuals/flow/visual.svg", encoding: "base64", bytes: Buffer.from("<svg/>").toString("base64") });
  assert.equal(Buffer.from(result.controller.bytes, "base64").toString(), "export default {};");
});

test("a diagram whose encoded files pass the transport limit is refused whole with a 413, never trimmed", async () => {
  // 40 MiB of controller bytes is 53.3 MiB in base64, over the 48 MiB limit though under a 48 MiB file limit.
  const { owner } = visuals(Buffer.alloc(40 * 1024 * 1024, 97));
  await assert.rejects(
    owner.readLessonVisual({ attemptId: ATTEMPT, visualId: "flow" }, context),
    error => error.code === "VIBE64_TRAINING_VISUAL_RESOURCE_TOO_LARGE" && error.statusCode === 413
      && /exceeds its transport limit.*no files were omitted/u.test(error.message)
  );
});
