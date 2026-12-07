import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  GENESIS_MANAGED_COPY_EXCLUDES,
  excludeAgentGuidanceFromPracticeHistory,
  excludeGenesisManagedCopies
} from "../../packages/vibe64-terminals/src/server/practiceAgentGuidance.js";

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

// E15g: after Update, Genesis's generated OpenCode plugin showed as the person's change: a project whose .gitignore
// block predates that line never ignores it, and only a practice clone excluded the guidance. Every session clone now
// excludes the copies Genesis writes, in its own .git/info/exclude, so a generated file is never the person's change.
test("an ordinary session clone excludes Genesis's generated copies once, so a generated plugin is no change of the person's", async () => {
  const run = promisify(execFile);
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-genesis-exclude-"));
  try {
    const projectRoot = path.join(base, "source");
    await mkdir(projectRoot);
    await run("git", ["init", "-q", projectRoot]);
    await mkdir(path.join(projectRoot, ".opencode", "plugins"), { recursive: true });
    await writeFile(path.join(projectRoot, ".opencode", "plugins", "genesis-project-guidance.js"), "export default {};\n");
    await mkdir(path.join(projectRoot, ".agents", "skills", "genesis-project"), { recursive: true });
    await writeFile(path.join(projectRoot, ".agents", "skills", "genesis-project", "SKILL.md"), "# Genesis\n");
    await writeFile(path.join(projectRoot, "app.js"), "export const app = 1;\n");
    assert.equal(await excludeGenesisManagedCopies(projectRoot), true);
    assert.equal(await excludeGenesisManagedCopies(projectRoot), false, "a second run adds nothing");
    const { stdout } = await run("git", ["-C", projectRoot, "status", "--porcelain", "--untracked-files=all"]);
    assert.deepEqual(stdout.trim().split("\n"), ["?? app.js"], "only the person's own file is a change");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the copies a session clone excludes are exactly the ones Genesis ignores", async () => {
  const genesis = await readFile(new URL("../../node_modules/genesis-compiler/src/index/agent-skills.js", import.meta.url), "utf8");
  const block = /MANAGED_COPIES_GITIGNORE_LINES = Object\.freeze\(\[([\s\S]*?)\]\)/u.exec(genesis)?.[1] || "";
  const resolved = block.replaceAll("${MANIFEST_PATH}", ".agents/skills/.genesis-managed.json")
    .replaceAll("${OPENCODE_PLUGIN_PATH}", ".opencode/plugins/genesis-project-guidance.js");
  const lines = [...resolved.matchAll(/['`](\/[^'`]+)['`]/gu)].map((match) => match[1]);
  assert.deepEqual([...GENESIS_MANAGED_COPY_EXCLUDES], lines);
});
