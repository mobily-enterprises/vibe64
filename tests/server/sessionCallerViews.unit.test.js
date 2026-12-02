import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createPreviewAuthSecret, PREVIEW_IDENTITY_LOGOUT_OPERATION } from "../../packages/vibe64-core/src/server/previewAuth.js";
import { previewIdentityCommandRunnerForLaunchTerminal } from "../../packages/vibe64-terminals/src/server/launchPreviewAuth.js";
import { readLaunchContext } from "../../packages/vibe64-terminals/src/server/outputTargetLaunchContext.js";
import { createWorkspaceSetupExecution } from "../../packages/vibe64-terminals/src/server/workspaceSetupExecution.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

// Each of the editor's own callers that runs a session's code names its unit's view (sessionExecutionView.js): its
// session's folders, its managed resources' folders and what its own work writes, nothing else of the daemon's state.

const SOURCE = "/projects/shop/sessions/a/source";
const RESOURCES = { read: ["/services/voice/app/development/a"], write: ["/services/sqlite/shop"] };

/** A project whose Env answers as the project's session environment does (projectSessionEnvironment.js). */
function launchProject(asked, { session, environment = { DATABASE_FILE: "/services/sqlite/shop/shop.sqlite" } } = {}) {
  const answer = (input) => {
    asked.push(input);
    return input.includeResourceFolders === true || input.includeResourceConfiguration === true
      ? { environment, ...(input.includeResourceFolders === true ? { resourceFolders: RESOURCES } : {}) }
      : environment;
  };
  return {
    async createRuntime() {
      return { async getSession() { return session; }, store: {} };
    },
    currentProjectSlug: () => "shop",
    currentServiceDataRoot: () => "",
    currentTargetRoot: () => "/projects/shop",
    async projectExecutionEnvironment(input) { return answer(input); },
    async projectInspectionEnvironment(input) { return answer(input); },
    readPreviewApplicationIdentities: async () => ({ identities: [] }),
    runInProjectContext: (_slug, operation) => operation(),
    selectedProject: {}
  };
}

test("a launch's context carries its managed resources' folders, read with the Env its units get", async () => {
  const asked = [];
  const session = { metadata: {}, sessionId: "a" };
  const context = await readLaunchContext(launchProject(asked, { session }), "a");
  assert.deepEqual(context.projectEnvironment, { DATABASE_FILE: "/services/sqlite/shop/shop.sqlite" });
  assert.deepEqual(context.resourceFolders, RESOURCES);
  assert.equal(asked[0].includeResourceFolders, true);
});

/** The identity command's request, as a Preview's sign-in runs it, for a terminal of data mode `outputDataMode`. */
async function identityCommandRequest(root, outputDataMode) {
  const asked = [];
  const sessionRoot = path.join(root, "session");
  const terminalId = "terminal-identity";
  const secretPath = path.join(sessionRoot, "runtime", "preview-auth", terminalId, "exchange-secret");
  await mkdir(path.dirname(secretPath), { recursive: true });
  await writeFile(secretPath, `${createPreviewAuthSecret()}\n`);
  let request = null;
  const runner = previewIdentityCommandRunnerForLaunchTerminal({
    context: {
      project: launchProject(asked, { environment: { DATABASE_FILE: "/services/sqlite/shop/test.sqlite" } }),
      projectSlug: "shop",
      resourceFolders: { read: [], write: ["/services/sqlite/shop"] },
      session: { sessionId: "a" },
      sessionSourceRoot: SOURCE
    },
    runCommand: async (input) => {
      request = input;
      return { ok: false, exitCode: 1, stderr: "refused" };
    },
    targetHref: "http://127.0.0.1:4100/",
    terminal: {
      id: terminalId,
      metadata: {
        outputDataMode,
        previewAuth: "application-command",
        previewIdentity: { command: ["bin/identity"], runtimes: [], sourceRoot: SOURCE, timeoutMs: 1000 },
        sessionId: "a",
        sessionRoot
      }
    }
  });
  await assert.rejects(runner({ operation: PREVIEW_IDENTITY_LOGOUT_OPERATION }), { code: "vibe64_preview_identity_command_failed" });
  return { asked, request };
}

test("the identity command's unit sees the session's source and its managed resources' folders", async () => {
  await withTemporaryRoot(async (root) => {
    // A development Preview's command gets no Env of the project's, but the app's own .env names its database, which
    // the launch's context read with the Env the Preview runs with.
    const development = await identityCommandRequest(root, "development");
    assert.deepEqual(development.asked, []);
    assert.deepEqual(development.request.view, { hide: [], read: [], write: [SOURCE, "/services/sqlite/shop"] });
    // A test-data target's command gets the target's test database, and the folders of that Env's resources.
    const testData = await identityCommandRequest(path.join(root, "test"), "test");
    assert.deepEqual(testData.asked.map(({ browserSuiteData, includeResourceFolders }) => ({ browserSuiteData, includeResourceFolders })),
      [{ browserSuiteData: "test", includeResourceFolders: true }]);
    assert.deepEqual(testData.request.project.runtimeConfigEnv, { DATABASE_FILE: "/services/sqlite/shop/test.sqlite" });
    assert.deepEqual(testData.request.view, {
      hide: [],
      read: ["/services/voice/app/development/a"],
      write: [SOURCE, "/services/sqlite/shop"]
    });
  });
});

test("a Workspace setup step's unit sees its session's source and connected copies and its managed resources' folders", async () => {
  const asked = [];
  const requests = [];
  const execution = createWorkspaceSetupExecution({
    connectedPreparation: async () => {
      throw new Error("This recipe connects no repositories.");
    },
    finishWorkflow: async () => {},
    project: launchProject(asked),
    readInputs: async () => ({}),
    readTree: async () => null,
    runCommand: async (request) => {
      requests.push(request);
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
    runnerState: { activeRuns: new Map(), inspect: async () => ({ status: "ready", recipeHash: "recipe", stackHash: "stack" }) },
    startWorkflow: async () => ({ ok: true, workflow: { id: "workflow" } })
  });
  const state = await execution.execute({
    context: { renewal: false, transcript: "" },
    recipe: { recipeHash: "recipe", runtimes: ["nodejs"], steps: [{ argv: ["npm", "run", "db:migrate"], cwd: SOURCE, label: "Migrate" }] },
    runtime: { resolvePromptEnvironment: async () => ({}), store: { writeMetadataValue: async () => {} } },
    session: { sessionId: "a" },
    sourcePath: SOURCE,
    startedAt: new Date().toISOString()
  });
  assert.equal(state.status, "succeeded", state.diagnostic);
  // The Env it prepared, with the folders of the resources it names: a migration writes the database.
  assert.equal(asked[0].includeResourceFolders, true);
  assert.deepEqual(requests[0].project.runtimeConfigEnv, { DATABASE_FILE: "/services/sqlite/shop/shop.sqlite" });
  assert.deepEqual(requests.map((request) => request.view), [{ hide: [], read: RESOURCES.read, write: [SOURCE, ...RESOURCES.write] }]);
});
