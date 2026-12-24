import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The two lesson fixtures each hold their own copy of the exercise app and its code check, because a lesson is loaded
// from a folder of its own. The copies must stay the same file: a check whose contract moves in one fixture only would
// leave the lessons' tests passing or failing for different reasons.
const SHARED_EXERCISE_FILES = ["app/notes.mjs", "app/package.json", "checks/notes/title.mjs"];

for (const file of SHARED_EXERCISE_FILES) {
  test(`the code-practical and steps-v3 lesson fixtures hold the same ${file}`, async () => {
    const read = (lesson) => readFile(new URL(`../fixtures/training/${lesson}/${file}`, import.meta.url), "utf8");
    assert.equal(await read("steps-v3"), await read("code-practical"));
  });
}
