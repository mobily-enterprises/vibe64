import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { excludeAgentGuidanceFromPracticeHistory } from "../../packages/vibe64-terminals/src/server/practiceAgentGuidance.js";

// A practice session's clone keeps the agent guidance out of its history
// through its own .git/info/exclude, which the editor reads and writes back.
// The session can write its .git folder, so a link there, in the file's place
// or its folder's, must not get the editor to read a file of its own (or
// another project's) and write it back.
async function withClone(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-practice-exclude-"));
  try {
    const projectRoot = path.join(base, "source");
    const outside = path.join(base, "editor-private");
    await Promise.all([mkdir(path.join(projectRoot, ".git"), { recursive: true }), mkdir(outside)]);
    await writeFile(path.join(outside, "exclude"), "SECRET editor key\n");
    return await callback({ outside, projectRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function refusedLink(error) {
  assert.doesNotMatch(String(error.message), /SECRET/u);
  assert.equal(error.code, "vibe64_path_link");
  return true;
}

test("a practice clone's exclude file that is a link is neither read nor written through", async () => {
  await withClone(async ({ outside, projectRoot }) => {
    await mkdir(path.join(projectRoot, ".git", "info"));
    await symlink(path.join(outside, "exclude"), path.join(projectRoot, ".git", "info", "exclude"));
    await assert.rejects(excludeAgentGuidanceFromPracticeHistory(projectRoot), refusedLink);
    assert.equal(await readFile(path.join(outside, "exclude"), "utf8"), "SECRET editor key\n");
  });
});

test("a practice clone's info folder that is a link is neither read nor written through", async () => {
  await withClone(async ({ outside, projectRoot }) => {
    await symlink(outside, path.join(projectRoot, ".git", "info"));
    await assert.rejects(excludeAgentGuidanceFromPracticeHistory(projectRoot), refusedLink);
    assert.equal(await readFile(path.join(outside, "exclude"), "utf8"), "SECRET editor key\n");
  });
});

test("a practice clone's own exclude file still gets the guidance patterns, once", async () => {
  await withClone(async ({ projectRoot }) => {
    assert.equal(await excludeAgentGuidanceFromPracticeHistory(projectRoot), true);
    const written = await readFile(path.join(projectRoot, ".git", "info", "exclude"), "utf8");
    assert.match(written, /^# Vibe64 agent guidance stays out of practice history\.\n\.agents\/\n/u);
    assert.equal(await excludeAgentGuidanceFromPracticeHistory(projectRoot), false);
  });
});
