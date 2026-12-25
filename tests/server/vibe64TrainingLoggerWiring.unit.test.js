// Training's composition hands the runtime logger to the two owners that log a failure the learner only sees as
// "try again": the learning fact readers and the exercise preparation's setup follow-up. Each owner defaults to a
// silent logger, so a composition that forgets it still works and loses the cause; this reads the composition itself.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const server = new URL("../../packages/vibe64-training/src/server/", import.meta.url);

/** The text of the first call of `name`, from its opening parenthesis to the one that closes it. */
async function callOf(file, name) {
  const text = await readFile(new URL(file, server), "utf8");
  const start = text.indexOf(`${name}(`);
  assert.ok(start > -1, `${file} calls ${name}`);
  let depth = 0;
  for (let index = start + name.length; index < text.length; index++) {
    if (text[index] === "(") depth++;
    if (text[index] === ")" && --depth === 0) return text.slice(start, index + 1);
  }
  assert.fail(`${name}( in ${file} never closes`);
}

test("the Training Feature gives the learning fact readers the runtime logger", async () => {
  assert.match(await callOf("Vibe64TrainingFeature.js", "createLearningFacts"), /\],\s*\{\s*logger\s*\}\s*\)$/u);
});

test("the training runtime gives exercise preparation the runtime logger", async () => {
  assert.match(await callOf("trainingRuntime.js", "createTrainingService"), /\blogger\b/u);
});
