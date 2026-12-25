import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { changePersonalStar, personalStarsFile, readPersonalStars } from "@local/vibe64-core/server/personalStars";

const LIST = Object.freeze({
  field: "ids",
  limit: 3,
  overLimit: () => Object.assign(new Error("You can star up to 3."), { code: "test_star_limit", statusCode: 400 })
});

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vibe64-personal-stars-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return personalStarsFile(folder, { id: "person-one" });
}

test("a stars file that is damaged or over the limit is repaired by the next star or unstar instead of blocking both", async t => {
  const file = await fixture(t);
  await writeFile(file, "{ truncated");
  await assert.rejects(readPersonalStars(file, LIST), { code: "vibe64_personal_stars_invalid", statusCode: 400 });
  assert.deepEqual(await changePersonalStar(file, LIST, "a", true), ["a"], "a star works on a file that is not valid JSON");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ids: ["a"] });

  await writeFile(file, JSON.stringify({ ids: ["a", "b", 7, "c", "d", "e"] }));
  assert.deepEqual(await changePersonalStar(file, LIST, "b", false), ["a", "c"],
    "a file past the limit is trimmed to it, and what is kept stays in order");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ids: ["a", "c"] });
  await writeFile(file, JSON.stringify({ other: 1 }));
  assert.deepEqual(await changePersonalStar(file, LIST, "z", true), ["z"], "a file without the list reads as none starred");
});

test("a real over-limit add is still refused and leaves the stars as they were", async t => {
  const file = await fixture(t);
  for (const id of ["a", "b", "c"]) await changePersonalStar(file, LIST, id, true);
  await assert.rejects(changePersonalStar(file, LIST, "d", true), { code: "test_star_limit" });
  assert.deepEqual(await readPersonalStars(file, LIST), ["a", "b", "c"]);
});
