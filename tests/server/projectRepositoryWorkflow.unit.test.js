import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readProjectRepositoryWorkflow } from "../../packages/vibe64-core/src/server/projectRepository.js";
import { createProjectRepositories } from "../../packages/vibe64-project/src/server/projectRepositories.js";

// Saving the pull-request workflow answers what was saved: the announcement of the change that follows is a
// notification, and its failure is logged, never reported as a failed save that invites the person to save again.

test("a saved pull-request workflow is answered as saved when announcing the change fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-repository-workflow-save-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warnings = [];
  const repositories = createProjectRepositories({
    env: {},
    logger: { warn: (fields, message) => warnings.push({ fields, message }) },
    publishProjectChanged: async () => {
      throw new Error("The change stream is unavailable.");
    },
    selection: {
      currentProjectState: async () => ({ slug: "shop", repositoryMode: "github",
        repository: { mode: "github", defaultBranch: "main" },
        githubRepository: { fullName: "example/shop", cloneUrl: "https://github.com/example/shop.git" } }),
      selectedProjectRuntimeRoot: () => root
    }
  });

  const saved = await repositories.saveRepositoryWorkflow({ requirePullRequest: true });
  assert.deepEqual(saved, { ok: true, workflow: { requirePullRequest: true } });
  assert.deepEqual(await readProjectRepositoryWorkflow(root), { requirePullRequest: true });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].fields.error, /change stream is unavailable/u);
});
