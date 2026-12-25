// A project, 25 Dec 2026: every managed browser run ended before its first test with "Preview identity grant has
// expired". The wrapper asked for the sign-in's grant, which lives 60 s from issue, and only then did the browser
// worker wait for the run's freshly started test app to answer, which took longer. The grant is now asked for once
// the Preview answers, so a test app slower than the grant's life still signs in; a grant keeps its 60 s, its single
// use and its binding to the Preview that issued it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/index.js";
import {
  APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
  PREVIEW_IDENTITY_CONTROL_PATH,
  PREVIEW_IDENTITY_LOGIN_OPERATION,
  createPreviewIdentityGrant
} from "../../packages/vibe64-core/src/server/previewAuth.js";
import { createPreviewIdentityGrantConsumer } from "../../packages/vibe64-terminals/src/server/launchPreviewIdentity.js";
import {
  createAgentPreviewCommandService,
  prepareAgentPreviewCommand
} from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";

const execFileAsync = promisify(execFile);
const TEST_APP_START_MS = 90_000;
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

function previewCommandService({ previewUrl, selectPreviewIdentity }) {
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
      selectPreviewIdentity
    }
  });
}

test("a run's sign-in still signs in when its test app takes longer than the grant's 60 s to answer", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-grant-slow-start-"));
  const sessionId = "grant-slow-start-session";
  const outputPath = path.join(root, "storage-state.json");
  const previewAuth = previewAuthFor();
  // The editor's clock, in milliseconds: the test app's first answer takes 90 s of it.
  let clockMs = 1_000_000_000;
  const consume = createPreviewIdentityGrantConsumer(previewAuth, { now: () => clockMs });
  let started = false;
  const issuedAt = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") {
      if (!started) {
        started = true;
        clockMs += TEST_APP_START_MS;
      }
      response.writeHead(200, { "Set-Cookie": "preview_session=host; Path=/; HttpOnly" });
      response.end("ok");
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    try {
      assert.equal(request.url, PREVIEW_IDENTITY_CONTROL_PATH);
      consume(JSON.parse(body).grant);
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "app_session=ada; Path=/; HttpOnly; SameSite=Lax"
      });
      response.end(JSON.stringify({ ok: true }));
    } catch (error) {
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ code: error.code, error: error.message, ok: false }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previewUrl = `http://127.0.0.1:${server.address().port}/home?vibe64_preview_token=test`;
  const commandService = previewCommandService({
    previewUrl,
    async selectPreviewIdentity() {
      issuedAt.push(clockMs);
      const nowSeconds = Math.floor(clockMs / 1000);
      return { grant: createPreviewIdentityGrant(previewAuth, SELECTION, { nowSeconds }), ok: true };
    }
  });
  try {
    await createRequestOnlyRuntime(path.join(root, "runtime-packs"));
    const prepared = await prepareAgentPreviewCommand({
      commandService, env: {}, sessionId, wrapperHostDir: path.join(root, "commands")
    });
    await execFileAsync(prepared.hostWrapperPath, ["browser", "storage-state", "default", "--output", outputPath], {
      env: { ...process.env, ...prepared.env }
    });
    const state = JSON.parse(await readFile(outputPath, "utf8"));
    assert.deepEqual(state.cookies.map(({ name, value }) => ({ name, value })), [
      { name: "preview_session", value: "host" },
      { name: "app_session", value: "ada" }
    ]);
    assert.deepEqual(issuedAt, [1_000_000_000 + TEST_APP_START_MS], "the grant is issued once the test app answers");
  } finally {
    await commandService.closeAllForSession(sessionId);
    await new Promise((resolve) => server.close(resolve));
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
  assert.deepEqual(consume(grant).selection, SELECTION);
  assert.throws(() => consume(grant), { code: "vibe64_preview_identity_grant_replayed" });

  const unused = createPreviewIdentityGrant(previewAuthFor(), SELECTION, { nowSeconds });
  clockMs = (nowSeconds + 60) * 1000;
  assert.throws(() => consume(unused), { code: "vibe64_preview_identity_grant_expired" });
});
