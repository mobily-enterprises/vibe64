import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { projectSlugFromInput } from "../../packages/vibe64-core/src/server/studioProjectRecords.js";

test("a project name that leaves no usable slug is refused in the name's words, with the same code", () => {
  const refusals = new Map([
    ["日本語", "Project names need at least one letter or number (a-z, 0-9)."],
    ["!!!", "Project names need at least one letter or number (a-z, 0-9)."],
    ["_notes", "Project names must start with a letter or number (a-z, 0-9)."],
    ["a".repeat(49), "Project names must be 48 characters or fewer."]
  ]);
  for (const [name, message] of refusals) {
    assert.throws(() => projectSlugFromInput({ name }), { code: "vibe64_invalid_project_slug", message }, name);
  }
  assert.equal(projectSlugFromInput({ name: "My Shop 2" }), "my-shop-2");
  assert.throws(() => projectSlugFromInput({ slug: "_notes" }), { code: "vibe64_invalid_project_slug", message: /^Project slug must start/u },
    "a slug the caller typed itself keeps the slug rule's own words");
});

// Root removes a folder whatever its parent's mode, so there the cleanup cannot be made to fail.
test("a creation that fails keeps its own error when the cleanup after it fails too", { skip: process.getuid?.() === 0 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-create-failure-"));
  const context = configureStudioProjectContext({ explicitProjectsRoot: root, env: {}, home: root });
  const warnings = [];
  t.mock.method(console, "warn", warning => warnings.push(warning));
  let projectsFolder = "";
  t.after(async () => {
    if (projectsFolder) await chmod(projectsFolder, 0o700);
    await rm(root, { recursive: true, force: true });
  });
  await assert.rejects(context.createWorkspaceProjectRecord({ slug: "broken" }, {
    prepare: async ({ projectContextRoot }) => {
      // The project's folder can no longer be removed from its parent, so the cleanup fails.
      projectsFolder = path.dirname(projectContextRoot);
      await chmod(projectsFolder, 0o500);
      throw Object.assign(new Error("The starting files could not be prepared."), { code: "vibe64_prepare_failed" });
    }
  }), { code: "vibe64_prepare_failed", message: "The starting files could not be prepared." });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not clean up a project that failed to create/u);
});
