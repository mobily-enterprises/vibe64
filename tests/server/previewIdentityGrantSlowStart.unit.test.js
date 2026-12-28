// A project, 25 Dec 2026 (ticket 157): every managed browser run ended before its first test with "Preview identity grant
// has expired". The wrapper asked for the sign-in's grant, which lives 60 s from issue, and only then did the browser
// worker wait for the run's freshly started test app to answer, which took longer. A browser test's sign-in now asks for
// no grant at all: once its target printed its own ready line the editor signs in on the app server itself
// (previewSignIn.js), so nothing can expire while a test app comes up. The interactive browser's grant keeps its 60 s,
// its single use and its binding to the Preview that issued it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/index.js";
import {
  APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
  PREVIEW_IDENTITY_LOGIN_OPERATION,
  createPreviewIdentityGrant
} from "../../packages/vibe64-core/src/server/previewAuth.js";
import { createPreviewIdentityGrantConsumer } from "../../packages/vibe64-terminals/src/server/launchPreviewIdentity.js";
import {
  createAgentPreviewCommandService,
  prepareAgentPreviewCommand
} from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";

const execFileAsync = promisify(execFile);
const SELECTION = Object.freeze({
  operation: PREVIEW_IDENTITY_LOGIN_OPERATION,
  selector: { type: "email", value: "ada@example.com" }
});

test.afterEach(() => configureVibe64Host(null));

function previewAuthFor(terminalSessionId = "test-target-terminal") {
  return {
    identityTypes: ["email"],
    kind: APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
    projectScope: "project:shop",
    sessionId: "grant-slow-start-session",
    sessionSourceRoot: "/tmp/grant-slow-start",
    targetHref: "http://127.0.0.1:4102/home",
    terminalSessionId
  };
}

async function writeExecutable(filePath, source) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, source, "utf8");
  await chmod(filePath, 0o755);
}

// A managed runtime whose Playwright request contexts are real and whose Chromium must not start.
async function createRequestOnlyRuntime(runtimeRoot) {
  const playwrightRoot = path.join(runtimeRoot, "playwright");
  const playwrightModule = path.join(playwrightRoot, "runtime", "lib", "node_modules", "playwright");
  await writeExecutable(path.join(runtimeRoot, "node26", "bin", "node"), `#!/bin/sh\nexec ${process.execPath} "$@"\n`);
  await writeExecutable(path.join(runtimeRoot, "node26", "bin", "npm"), "#!/bin/sh\nexit 0\n");
  await writeExecutable(path.join(playwrightRoot, "bin", "playwright"), "#!/bin/sh\nexit 0\n");
  await mkdir(path.join(playwrightRoot, "browsers"), { recursive: true });
  await mkdir(playwrightModule, { recursive: true });
  await writeFile(path.join(playwrightRoot, "runtime.env"), "playwright_version=1.50.1\n", "utf8");
  await writeFile(path.join(playwrightModule, "package.json"), JSON.stringify({ name: "playwright", main: "index.js" }));
  await writeFile(path.join(playwrightModule, "index.js"), `
exports.request = require(${JSON.stringify(createRequire(import.meta.url).resolve("playwright"))}).request;
exports.chromium = { launch() { throw new Error("Storage state must not start Chromium."); } };
`, "utf8");
  configureVibe64Host({ runtimePackRoot: runtimeRoot });
}

function previewCommandService({ previewUrl, selectPreviewIdentity, signedInState }) {
  return createAgentPreviewCommandService({
    logger: silentLogger,
    publishSessionChanged: async () => null,
    project: {
      runInProjectContext: (_slug, operation) => operation(),
      projectInspectionEnvironment: async () => ({})
    },
    launchTarget: {
      previewTestRunAdmission() { return null; },
      async ensurePreview() { return { id: "test-target-terminal", ok: true }; },
      async launchStatus() {
        return {
          activeTerminal: { id: "test-target-terminal", running: true, status: "running" },
          lastOutputTarget: { id: "dev" },
          previewTarget: { available: true, href: previewUrl }
        };
      },
      selectPreviewIdentity,
      signedInState
    }
  });
}

test("a run's sign-in asks for no grant: the editor's signed-in state for the app server is written as it is", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-grant-slow-start-"));
  const sessionId = "grant-slow-start-session";
  const outputPath = path.join(root, "storage-state.json");
  const storageState = {
    cookies: [{
      name: "app_session", value: "ada", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax"
    }],
    origins: []
  };
  const asked = [];
  const commandService = previewCommandService({
    previewUrl: "http://127.0.0.1:4102/home?vibe64_preview_token=test",
    async selectPreviewIdentity() {
      throw new Error("A browser test's sign-in asks for no grant.");
    },
    async signedInState(receivedSessionId, input) {
      asked.push([receivedSessionId, input]);
      return { ok: true, storageState };
    }
  });
  try {
    await createRequestOnlyRuntime(path.join(root, "runtime-packs"));
    const prepared = await prepareAgentPreviewCommand({
      commandService, env: {}, sessionId, wrapperHostDir: path.join(root, "commands")
    });
    await execFileAsync(prepared.hostWrapperPath, ["browser", "storage-state", "default", "--output", outputPath, "--worker", "1"], {
      env: { ...process.env, ...prepared.env }
    });
    assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), storageState);
    assert.equal((await stat(outputPath)).mode & 0o777, 0o600);
    assert.deepEqual(asked, [[sessionId, { identityName: "default", mode: "identity", worker: 1 }]]);
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { recursive: true, force: true });
  }
});

test("a grant is used once, only on its own Preview, and expires 60 s after issue", () => {
  let clockMs = 2_000_000_000;
  const nowSeconds = Math.floor(clockMs / 1000);
  const consume = createPreviewIdentityGrantConsumer(previewAuthFor(), { now: () => clockMs });
  const anotherRun = createPreviewIdentityGrantConsumer(previewAuthFor("another-run-terminal"), { now: () => clockMs });

  const grant = createPreviewIdentityGrant(previewAuthFor(), SELECTION, { nowSeconds });
  assert.throws(() => anotherRun(grant), { code: "vibe64_preview_identity_grant_scope_mismatch" });
  clockMs += 59_000;
  assert.deepEqual(consume(grant), SELECTION);
  assert.throws(() => consume(grant), { code: "vibe64_preview_identity_grant_replayed" });

  const unused = createPreviewIdentityGrant(previewAuthFor(), SELECTION, { nowSeconds });
  clockMs = (nowSeconds + 60) * 1000;
  assert.throws(() => consume(unused), { code: "vibe64_preview_identity_grant_expired" });
});
