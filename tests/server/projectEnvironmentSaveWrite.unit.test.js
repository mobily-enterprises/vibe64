import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createProjectEnvironment } from "../../packages/vibe64-project/src/server/projectEnvironment.js";
import { LOCAL_PROJECT_RESOURCES } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { NO_SAVED_ENV_VALUES } from "../../packages/vibe64-project/src/server/savedEnvValues.js";

// Saving Env stores the values first and writes the generated environment files after: when that second step fails,
// the person is told their values are safe, so they neither retype them nor take them for lost.
test("saving Env says the values were saved when the generated environment files could not be written", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-env-save-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sourceRoot = path.join(root, "source");
  const projectRuntimeRoot = path.join(root, "projects", "shop");
  // A source with no Git folder of its own: the environment files have nothing to be kept out of.
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(projectRuntimeRoot, { recursive: true });
  const projectEnvironment = createProjectEnvironment({
    env: {},
    inspectEnvironment: async () => ({
      components: [],
      environmentDefaults: [],
      files: [{ format: "dotenv", path: ".env" }],
      resources: []
    }),
    resourceEnvironmentProvider: LOCAL_PROJECT_RESOURCES,
    savedEnvValues: NO_SAVED_ENV_VALUES,
    selection: {
      currentProjectSlug: () => "shop",
      selectedProjectRuntimeRoot: () => projectRuntimeRoot,
      selectedTargetRoot: () => root,
      serviceDataRoot: () => root,
      sourceForInput: async () => ({ label: "Source", rootKind: "directory", sessionId: "", sourceRoot })
    }
  });

  await assert.rejects(projectEnvironment.saveEnvState({ values: { SHOP_NAME: { value: "Corner shop" } } }), (error) => {
    assert.equal(
      error.message,
      "Your values were saved, but the generated environment files could not be written: "
        + "Project environment files require an ordinary local Git directory."
    );
    assert.equal(error.code, "vibe64_environment_git_directory_required");
    return true;
  });
  const stored = (await projectEnvironment.userEnvRecords()).find((record) => record.key === "SHOP_NAME");
  assert.equal(stored?.value, "Corner shop", "the values really were saved");
});
