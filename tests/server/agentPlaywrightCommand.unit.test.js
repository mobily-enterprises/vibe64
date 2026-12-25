import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  __testables,
  createAgentPreviewCommandService,
  prepareAgentPreviewCommand
} from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";
import {
  agentPlaywrightCommandSource,
  configureVibe64Host
} from "../../packages/vibe64-execution/src/server/index.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { playwrightChildEnvironment } from "./playwrightChildEnvironment.js";

const { AGENT_PLAYWRIGHT_COMMAND_NAME } = __testables;

const execFileAsync = promisify(execFile);
test.afterEach(() => configureVibe64Host(null));

async function writeExecutable(filePath, source) {
  await mkdir(path.dirname(filePath), {
    recursive: true
  });
  await writeFile(filePath, source, "utf8");
  await chmod(filePath, 0o755);
}

async function createRuntime(runtimeRoot, version, {
  current = false
} = {}) {
  const runtimePath = current
    ? path.join(runtimeRoot, "playwright")
    : path.join(runtimeRoot, "playwright-versions", version);
  await mkdir(path.join(runtimePath, "browsers"), {
    recursive: true
  });
  await writeExecutable(path.join(runtimePath, "bin", "playwright"), "#!/bin/sh\nexit 0\n");
  await writeFile(path.join(runtimePath, "runtime.env"), `playwright_version=${version}\n`, "utf8");
  return runtimePath;
}

async function createProject(projectRoot, version) {
  const packageRoot = path.join(projectRoot, "node_modules", "@playwright", "test");
  await mkdir(packageRoot, {
    recursive: true
  });
  await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({
    devDependencies: {
      "@playwright/test": version
    },
    scripts: {
      e2e: "playwright test"
    }
  }), "utf8");
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
    version
  }), "utf8");
  await writeFile(path.join(packageRoot, "cli.js"), [
    "const { existsSync, readFileSync } = require(\"node:fs\");",
    "const storageStatePath = process.env.PLAYWRIGHT_STORAGE_STATE || \"\";",
    "process.stdout.write(JSON.stringify({",
    "  args: process.argv.slice(2),",
    "  baseUrl: process.env.PLAYWRIGHT_BASE_URL,",
    "  browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH,",
    "  managed: process.env.VIBE64_MANAGED_PLAYWRIGHT_TEST,",
    "  skipDownload: process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD,",
    "  storageState: storageStatePath && existsSync(storageStatePath)",
    "    ? JSON.parse(readFileSync(storageStatePath, \"utf8\"))",
    "    : null,",
    "  storageStateExists: Boolean(storageStatePath && existsSync(storageStatePath)),",
    "  storageStatePath,",
    "  workerTargets: process.env.PLAYWRIGHT_WORKER_TARGETS || \"\",",
    "  workerStates: JSON.parse(process.env.PLAYWRIGHT_WORKER_TARGETS || \"[]\")",
    "    .map((target) => JSON.parse(readFileSync(target.storageState, \"utf8\"))),",
    "  workers: process.env.VIBE64_PLAYWRIGHT_WORKERS,",
    "  settings: Object.keys(process.env).filter((name) => /^(?:PLAYWRIGHT_|JSKIT_BROWSER_)/u.test(name)).sort()",
    "}));"
  ].join("\n") + "\n", "utf8");
}

// What the Preview identity exchange writes: the login state stamped for the proxy's host, with the
// proxy's own cookie beside the application's.
function proxyStorageState(identity = "default") {
  const proxyHost = "v64preview-0123456789ab.example.test";
  return {
    cookies: [{
      domain: proxyHost,
      expires: -1,
      httpOnly: true,
      name: "__Host-vibe64_preview",
      path: "/",
      sameSite: "Lax",
      secure: true,
      value: "proxy"
    }, {
      domain: proxyHost,
      expires: -1,
      httpOnly: true,
      name: "app_session",
      path: "/",
      sameSite: "Lax",
      secure: true,
      value: identity
    }, {
      // An HTTPS Preview's cookie, partitioned for the editor's cross-site Preview pane, as
      // Playwright's storageState writes it.
      _crHasCrossSiteAncestor: false,
      domain: proxyHost,
      expires: -1,
      httpOnly: false,
      name: "app_csrf",
      partitionKey: "https://example.test",
      path: "/",
      sameSite: "None",
      secure: true,
      value: identity + "-csrf"
    }],
    origins: [{
      localStorage: [{ name: "app_identity", value: identity }],
      origin: "https://" + proxyHost
    }]
  };
}

// What the suite receives for the direct application endpoint http://127.0.0.1:4104, or another worker's.
function authenticatedStorageState(identity = "default", origin = "http://127.0.0.1:4104") {
  return {
    cookies: [{
      domain: "127.0.0.1",
      expires: -1,
      httpOnly: true,
      name: "app_session",
      path: "/",
      sameSite: "Lax",
      secure: false,
      value: identity
    }, {
      domain: "127.0.0.1",
      expires: -1,
      httpOnly: false,
      name: "app_csrf",
      path: "/",
      sameSite: "Lax",
      secure: false,
      value: identity + "-csrf"
    }],
    origins: [{
      localStorage: [{ name: "app_identity", value: identity }],
      origin
    }]
  };
}

async function writeAuthenticatedPreviewWrapper(wrapperPath, previewUrl, managedNpmPath, {
  identityTypes = ["email"],
  testWorkers = []
} = {}) {
  await writeExecutable(wrapperPath, [
    "#!/usr/bin/env node",
    "const { spawnSync } = require(\"node:child_process\");",
    "const { writeFileSync } = require(\"node:fs\");",
    `const previewUrl = ${JSON.stringify(previewUrl)};`,
    `const managedNpmPath = ${JSON.stringify(managedNpmPath)};`,
    "const args = process.argv.slice(2);",
    "if (args[0] === \"playwright-run\" && [\"node\", \"npm\"].includes(args[1])) {",
    "  const command = args[1] === \"node\" ? process.execPath : managedNpmPath;",
    "  const result = spawnSync(command, args.slice(2), { cwd: process.cwd(), env: process.env, stdio: \"inherit\" });",
    "  process.exit(Number.isInteger(result.status) ? result.status : 1);",
    "}",
    "if ([\"ensure\", \"status\"].includes(args[0])) {",
    "  process.stdout.write(JSON.stringify({",
    `    diagnostics: { directApplicationEndpoint: { url: previewUrl }${testWorkers.length
      ? `, testWorkers: ${JSON.stringify(testWorkers.map((url, index) => ({ index, url })))}` : ""} },`,
    `    identityTypes: ${JSON.stringify(identityTypes)},`,
    "    ready: true",
    "  }));",
    "  process.exit(0);",
    "}",
    "if (args[0] === \"browser\" && args[1] === \"storage-state\" && args[2]) {",
    "  const workerIndex = args.indexOf(\"--worker\");",
    "  const identity = args[2] + (workerIndex >= 0 ? \"@\" + args[workerIndex + 1] : \"\");",
    `  const storageState = ${proxyStorageState.toString()}(identity);`,
    "  const outputIndex = args.indexOf(\"--output\");",
    "  const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : \"\";",
    "  if (!outputPath) process.exit(64);",
    "  writeFileSync(outputPath, JSON.stringify(storageState) + \"\\n\", { flag: \"wx\", mode: 0o600 });",
    "  process.stdout.write(JSON.stringify({ outputPath }));",
    "  process.exit(0);",
    "}",
    "process.exit(64);"
  ].join("\n") + "\n");
}

async function prepareFixture(root, projectVersion, runtimeVersion = projectVersion, {
  onEnsurePreview = null,
  previewFailure = "",
  previewUrl = "http://127.0.0.1:4104/home",
  withPreviewTarget = null,
  launchStatus,
  resourceProvider,
  publishSessionChanged = async () => null,
  browserFailure,
  readBrowserSuites,
  projectInspectionEnvironment = async () => ({})
} = {}) {
  const runtimeRoot = path.join(root, "runtime-packs");
  const projectRoot = path.join(root, "project");
  await createProject(projectRoot, projectVersion);
  await createRuntime(runtimeRoot, runtimeVersion);
  await createRuntime(runtimeRoot, runtimeVersion, {
    current: true
  });
  await writeExecutable(
    path.join(runtimeRoot, "node26", "bin", "node"),
    `#!/bin/sh\nexec ${process.execPath} "$@"\n`
  );
  await writeExecutable(
    path.join(runtimeRoot, "node26", "bin", "npm"),
    [
      "#!/usr/bin/env node",
      "const { existsSync, readFileSync } = require(\"node:fs\");",
      "const storageStatePath = process.env.PLAYWRIGHT_STORAGE_STATE || \"\";",
      "process.stdout.write(JSON.stringify({",
      "  args: process.argv.slice(2),",
      "  baseUrl: process.env.PLAYWRIGHT_BASE_URL,",
      "  browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH,",
      "  managed: process.env.VIBE64_MANAGED_PLAYWRIGHT_TEST,",
      "  skipDownload: process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD,",
      "  storageState: storageStatePath && existsSync(storageStatePath)",
      "    ? JSON.parse(readFileSync(storageStatePath, \"utf8\"))",
      "    : null,",
      "  storageStateExists: Boolean(storageStatePath && existsSync(storageStatePath)),",
      "  storageStatePath,",
      "  workerTargets: process.env.PLAYWRIGHT_WORKER_TARGETS || \"\",",
      "  workerStates: JSON.parse(process.env.PLAYWRIGHT_WORKER_TARGETS || \"[]\")",
      "    .map((target) => JSON.parse(readFileSync(target.storageState, \"utf8\"))),",
      "  workers: process.env.VIBE64_PLAYWRIGHT_WORKERS",
      "}));"
    ].join("\n") + "\n"
  );
  const commandService = createAgentPreviewCommandService({ logger: silentLogger,
    project: {
      runInProjectContext: (_slug, operation) => operation(),
      projectInspectionEnvironment
    },
    readBrowserSuites,
    resourceProvider,
    publishSessionChanged,
    launchTarget: {
      withPreviewTarget: withPreviewTarget || async function (_sessionId, _targetId, operation, { waitUntilReady }) {
        const started = await this.ensurePreview();
        if (started.ok === false) throw new Error(started.error);
        await waitUntilReady(started);
        return operation("fixture-target-run");
      },
      previewTestRunAdmission() { return null; },
      async ensurePreview() {
        onEnsurePreview?.();
        return previewFailure
          ? {
              error: previewFailure,
              ok: false
            }
          : {
              id: "managed-preview-terminal"
            };
      },
      launchStatus: launchStatus || async function () {
        return {
          activeTerminal: {
            id: "managed-preview-terminal",
            running: true,
            status: "running"
          },
          lastOutputTarget: {
            agentHref: previewUrl,
            id: "dev"
          },
          previewTarget: {
            available: true,
            href: previewUrl
          }
        };
      }
    },
    readSessionUiState: () => null,
    runManagedCommand(input = {}) {
      managedCommands.push(input);
      if (browserFailure && input.execution?.kind === "browser") {
        input.onOutput?.("Playwright: locator.click timed out\n");
        return Promise.resolve(browserFailure);
      }
      return new Promise((resolve, reject) => {
        const child = spawn(input.command, input.args, {
          cwd: input.cwd,
          // As a managed host runs it: none of the server's own Playwright settings, then the command's.
          env: playwrightChildEnvironment({
            ...input.env,
            VIBE64_EXECUTION_ID: "fixture-child-execution"
          }),
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          input.onOutput?.(chunk);
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
          input.onOutput?.(chunk);
        });
        child.once("error", reject);
        child.once("close", (exitCode, signal) => resolve({
          error: exitCode === 0 ? "" : stderr,
          execution: input.execution,
          exitCode: Number.isInteger(exitCode) ? exitCode : 1,
          ok: exitCode === 0 && !signal,
          output: stdout + stderr,
          signal,
          stderr,
          stdout
        }));
      });
    }
  });
  configureVibe64Host({ runtimePackRoot: runtimeRoot });
  const managedCommands = [];
  const prepared = await prepareAgentPreviewCommand({
    env: process.env,
    commandService,
    project: {
      slug: "example"
    },
    sessionId: `playwright-${projectVersion}`,
    worktreePath: projectRoot,
    wrapperHostDir: path.join(root, "commands")
  });
  prepared.env.VIBE64_EXECUTION_ID = "assistant-execution";
  return {
    commandService,
    managedCommands,
    prepared,
    projectRoot,
    runtimeRoot
  };
}

test("browser task-denial diagnostics survive the real wrappers and target restoration", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-task-denial-"));
  const message = "The kernel refused new processes or threads during this activity. Configured browser limit: 512 processes/threads. Open Resources for incident browser-failure. Inspect task demand before retrying.";
  let restored = 0;
  const fixture = await prepareFixture(root, "1.61.1", "1.61.1", {
    browserFailure: { ok: false, exitCode: 1, code: "vibe64_execution_tasks_denied", error: message, stderr: message },
    async withPreviewTarget(sessionId, targetId, operation) {
      try { return await operation("fixture-target-run"); }
      finally { restored += 1; }
    }
  });
  t.after(async () => {
    await fixture.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { recursive: true, force: true });
  });
  for (const args of [["test"], ["--target", "test-app", "test"]]) {
    await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, {
      cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env)
    }), (error) => {
      assert.equal(error.code, 1);
      const output = error.stdout + error.stderr;
      assert.match(output, /Playwright: locator.click timed out/u);
      assert.ok(output.includes(message), "The caller receives the host diagnostic after the test output.");
      return true;
    });
  }
  assert.equal(restored, 2, "Both default and explicit targets restore the original Preview after resource failure.");
});

test("Preview Stop preserves the assistant registration for the next managed test", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-stop-registration-"));
  const fixture = await prepareFixture(root, "1.61.1");
  t.after(async () => {
    await fixture.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { recursive: true, force: true });
  });
  const options = { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) };
  await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], options);
  assert.equal((await fixture.commandService.stopBrowsersForSession("playwright-1.61.1")).ok, true);
  const result = await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], options);
  assert.equal(JSON.parse(result.stdout).managed, "1");
});

test("the Playwright settings this test process carries, a test host lane's or an outer suite's, never reach the suite it starts", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-outer-settings-"));
  const fixture = await prepareFixture(root, "1.61.1");
  const outer = {
    PLAYWRIGHT_PORT: "4173",
    PLAYWRIGHT_WORKER_TARGETS: JSON.stringify([{ baseURL: "http://127.0.0.1:4173" }]),
    PLAYWRIGHT_FUTURE_X: "1",
    JSKIT_BROWSER_FUTURE_X: "1"
  };
  const before = Object.fromEntries(Object.keys(outer).map((name) => [name, process.env[name]]));
  Object.assign(process.env, outer);
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fixture.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { recursive: true, force: true });
  });
  const result = JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
    cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env)
  })).stdout);
  assert.equal(result.managed, "1");
  assert.deepEqual(result.settings.filter((name) => Object.hasOwn(outer, name)), []);
});

// A Stack-declared suite in another language: its own command, run unchanged in its workdir with its runtimes, on the
// test target its Stack entry names, or serving itself on the browser-test database, never the person's Preview.
test("a Stack-declared browser suite runs its own command in any language on its declared test target, or serving itself", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-suite-"));
  const selected = [];
  const suiteData = [];
  const suites = [
    { id: "e2e", label: "E2E", workdir: "py", runtimeRequirements: ["python"], argv: ["tools/pytest", "tests/e2e"],
      target: "test-app", servesItself: false, driver: "" },
    { id: "dusk", label: "Dusk", workdir: "py", runtimeRequirements: ["php"], argv: ["tools/pytest", "dusk"],
      target: "", servesItself: true, driver: "" },
    { id: "selenium", label: "Selenium", workdir: "py", runtimeRequirements: ["java"], argv: ["tools/pytest"],
      target: "test-app", servesItself: false, driver: "chromedriver" }
  ];
  const fixture = await prepareFixture(root, "1.61.1", "1.61.1", {
    readBrowserSuites: async (projectRoot) => {
      assert.equal(projectRoot, path.join(root, "project"));
      return { status: "ready", suites };
    },
    projectInspectionEnvironment: async (input) => {
      suiteData.push(input.browserSuiteData);
      return {};
    },
    async withPreviewTarget(_sessionId, targetId, operation, { waitUntilReady, workers }) {
      selected.push({ targetId, workers });
      await waitUntilReady({ id: "managed-preview-terminal" });
      return operation("fixture-target-run", { testData: true });
    }
  });
  t.after(async () => {
    await fixture.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { recursive: true, force: true });
  });
  // A Python project: no package.json, no Node Playwright; the suite's command prints what it got.
  await rm(path.join(fixture.projectRoot, "package.json"));
  await rm(path.join(fixture.projectRoot, "node_modules"), { recursive: true });
  const chromium = path.join(fixture.runtimeRoot, "playwright", "browsers", "chromium-1255", "chrome-linux64", "chrome");
  await writeExecutable(chromium, "#!/bin/sh\nexit 0\n");
  await writeExecutable(path.join(fixture.projectRoot, "py", "tools", "pytest"), [
    "#!/usr/bin/env node",
    "const names = [\"PLAYWRIGHT_BASE_URL\", \"VIBE64_TEST_BASE_URL\", \"PYTEST_BASE_URL\", \"PLAYWRIGHT_BROWSERS_PATH\",",
    "  \"CHROME_BIN\", \"CHROME_PATH\", \"SE_OFFLINE\", \"PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD\", \"VIBE64_TEST_STORAGE_STATE\"];",
    "process.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),",
    "  env: Object.fromEntries(names.map((name) => [name, process.env[name] ?? null])) }));"
  ].join("\n") + "\n");
  const options = { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) };
  const run = async (args) => JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, options)).stdout);

  const onTarget = await run(["suite", "e2e", "-k", "checkout"]);
  assert.deepEqual(onTarget.args, ["tests/e2e", "-k", "checkout"]);
  assert.equal(onTarget.cwd, path.join(fixture.projectRoot, "py"));
  assert.deepEqual(onTarget.env, {
    PLAYWRIGHT_BASE_URL: "http://127.0.0.1:4104",
    VIBE64_TEST_BASE_URL: "http://127.0.0.1:4104",
    PYTEST_BASE_URL: "http://127.0.0.1:4104",
    PLAYWRIGHT_BROWSERS_PATH: path.join(fixture.runtimeRoot, "playwright", "browsers"),
    CHROME_BIN: chromium,
    CHROME_PATH: chromium,
    SE_OFFLINE: "true",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    VIBE64_TEST_STORAGE_STATE: null
  });
  assert.deepEqual(selected, [{ targetId: "test-app", workers: 1 }], "the Stack's target, one app server unless asked");
  const [setup, suite] = fixture.managedCommands;
  assert.equal(setup.execution.kind, "control");
  assert.deepEqual(setup.runtimes, ["node26", "python", "playwright", "git"]);
  assert.equal(suite.execution.kind, "browser");
  assert.equal(suite.command, "tools/pytest");
  assert.deepEqual(suite.runtimes, ["python", "playwright", "git"]);
  assert.deepEqual(suiteData, ["development", "test"], "the setup opens no database; the suite its target's test one");

  // --workers asks the declared target for more app servers; --target may only repeat the declared one.
  await run(["--workers", "2", "--target", "test-app", "suite", "e2e"]);
  assert.deepEqual(selected.at(-1), { targetId: "test-app", workers: 2 });

  // A suite that serves itself starts no target, gets no base URL, and opens only the browser-test database.
  const selfServing = await run(["suite", "dusk"]);
  assert.deepEqual(selfServing.args, ["dusk"]);
  assert.equal(selfServing.env.VIBE64_TEST_BASE_URL, null);
  assert.equal(selfServing.env.PYTEST_BASE_URL, null);
  assert.equal(selfServing.env.PLAYWRIGHT_BASE_URL, "");
  assert.equal(selfServing.env.CHROME_BIN, chromium);
  assert.equal(selected.length, 2, "no target for a suite that serves itself");
  assert.equal(fixture.managedCommands.at(-1).execution.kind, "browser");
  assert.deepEqual(fixture.managedCommands.at(-1).runtimes, ["php", "playwright", "git"]);
  assert.equal(suiteData.at(-1), "test");

  const commands = fixture.managedCommands.length;
  for (const [args, message] of [
    [["--target", "app", "suite", "e2e"], /Browser suite e2e runs on its declared test target test-app, not app/u],
    [["suite", "missing"], /genesis\/stack\.md declares no Browser suite missing \(declared: e2e, dusk, selenium\)/u],
    [["suite", "selenium"], /declares `- Driver: chromedriver`, but this computer's browser runtime .* has no chromedriver/u],
    [["--target", "test-app", "suite", "dusk"], /Browser suite dusk serves itself: it runs on no target/u],
    [["suite"], /A Browser suite id is required/u]
  ]) {
    await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, options), (error) => {
      assert.match(error.stderr, message, args.join(" "));
      return true;
    });
  }
  assert.equal(fixture.managedCommands.length, commands, "a refused suite starts nothing");
  assert.equal(selected.length, 2, "a refused suite selects no target");
});

test("managed Playwright target selection crosses the real wrapper/socket boundary before test preparation", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-target-"));
  let active = false;
  const selected = [];
  const askedWorkers = [];
  const fixture = await prepareFixture(root, "1.61.1", "1.61.1", {
    onEnsurePreview() { assert.fail("A scoped target has already completed startup."); },
    async withPreviewTarget(sessionId, targetId, operation, { waitUntilReady, workers }) {
      assert.equal(sessionId, "playwright-1.61.1");
      assert.equal(active, false);
      selected.push(targetId);
      askedWorkers.push(workers);
      active = true;
      try {
        await waitUntilReady({ id: "managed-preview-terminal" });
        return await operation("fixture-target-run");
      } finally {
        active = false;
      }
    }
  });
  t.after(async () => {
    await fixture.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { recursive: true, force: true });
  });
  const options = { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) };
  for (const args of [
    ["--target", "test-app", "test", "--grep", "checkout"],
    ["--target=test-app", "npm-run", "e2e", "--", "--grep", "checkout"]
  ]) {
    const result = JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, options)).stdout);
    assert.equal(result.baseUrl, "http://127.0.0.1:4104");
    assert.equal(active, false);
  }
  assert.deepEqual(selected, ["test-app", "test-app"]);
  assert.deepEqual(askedWorkers, [0, 0], "a run that asks for no count gets the target's default");
  assert.deepEqual(fixture.managedCommands.map((request) => request.execution.kind), ["control", "browser", "control", "browser"]);
  assert.equal(fixture.managedCommands[0].command, fixture.managedCommands[1].command);
  assert.equal(fixture.managedCommands[0].args[0], fixture.prepared.hostPlaywrightWrapperPath);
  assert.equal(fixture.managedCommands[1].env.PLAYWRIGHT_BASE_URL, "http://127.0.0.1:4104");
  for (const request of fixture.managedCommands) {
    assert.deepEqual(request.runtimes, ["node26", "playwright", "git"],
      "Both test setup and the suite need Git for repository fixtures");
  }

  // Each refused form is refused for its own reason, not by whatever fails first.
  for (const [args, code, message] of [
    [["--target", "test-app", "--target", "app", "test"], 64, /^Specify --target only once\.$/mu],
    [["--target", "../app", "test"], 64, /^--target requires an exact declared Preview target id\.$/mu],
    [["--target", "test"], 64, /^Specify test, npm-run or suite after --target, --identity and --workers options\.$/mu],
    [["--target", "test-app", "status"], 64, /^--identity, --target and --workers apply only to test and npm-run commands\.$/mu],
    [["--target", "test-app", "install"], 64, /^Unsupported managed Playwright command: install\. Use test, npm-run, suite, status, readiness or cancel\. Browser installation is never permitted\.$/mu],
    [["--target", "test-app", "npm-run", "missing"], 1, /The requested package script is not a declared Playwright test script\./u]
  ]) {
    await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, options), (error) => {
      assert.equal(error.code, code, args.join(" "));
      assert.match(error.stderr, message, args.join(" "));
      return true;
    });
  }
  await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--target", "test-app", "test"], {
    ...options, env: { ...options.env, PLAYWRIGHT_BASE_URL: "https://production.example" }
  }), /own managed Preview URL/u);
  assert.deepEqual(selected, ["test-app", "test-app"]);

  // --workers asks the target run for that many app servers, across the same boundary.
  await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--target", "test-app", "--workers", "3", "test"], options);
  await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--workers=2", "--target=test-app", "test"], options);
  assert.deepEqual(askedWorkers.slice(2), [3, 2]);
  for (const [args, message] of [
    [["--workers", "2", "test"], /--workers needs --target/u],
    [["--target", "test-app", "--workers", "0", "test"], /--workers requires a whole number of app servers from 1 to 99/u],
    [["--target", "test-app", "--workers", "100", "test"], /from 1 to 99/u],
    [["--target", "test-app", "--workers", "2", "--workers", "3", "test"], /--workers only once/u],
    [["--target", "test-app", "test", "--workers", "2"], /not Playwright's --workers or -j/u],
    [["--target", "test-app", "test", "--workers=2"], /not Playwright's --workers or -j/u],
    [["--target", "test-app", "npm-run", "e2e", "--", "-j", "2"], /not Playwright's --workers or -j/u],
    [["--target", "test-app", "--workers", "2", "status"], /apply only to test and npm-run/u]
  ]) {
    await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, options), (error) => {
      assert.equal(error.code, 64, args.join(" "));
      assert.match(error.stderr, message);
      return true;
    });
  }
  assert.equal(selected.length, 4, "a refused command selects no target");
});

test("managed browser startup and restoration can outlast the launch probe without waiting forever", async (t) => {
  for (const outcome of ["ready", "timeout", "exited"]) {
    await t.test(outcome, async (t) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-slow-"));
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      let polling = false;
      let polls = 0;
      let restored = false;
      const fixture = await prepareFixture(root, "1.61.1", "1.61.1", {
        async launchStatus() {
          if (polling) {
            polls += 1;
            now += 105_000;
          }
          return {
            activeTerminal: { id: "managed-preview-terminal", status: outcome === "exited" ? "exited" : "running" },
            lastOutputTarget: { agentHref: "http://127.0.0.1:4104", id: "test-app" },
            previewTarget: { available: !polling || (outcome === "ready" && polls >= 3), href: "http://127.0.0.1:4104" }
          };
        },
        async withPreviewTarget(_sessionId, _targetId, operation, { waitUntilReady }) {
          polling = true;
          try {
            await waitUntilReady({ id: "managed-preview-terminal" });
            polling = false;
            const result = await operation("slow-target-run");
            polling = true;
            polls = 0;
            await waitUntilReady({ id: "managed-preview-terminal" }, { restoring: true });
            restored = true;
            return result;
          } finally {
            polling = false;
          }
        }
      });
      t.after(async () => {
        await fixture.commandService.closeAllForSession("playwright-1.61.1");
        await rm(root, { recursive: true, force: true });
      });
      const completion = execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--target", "test-app", "test"], {
        cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env), timeout: 10_000
      });
      if (outcome === "ready") {
        assert.equal(JSON.parse((await completion).stdout).baseUrl, "http://127.0.0.1:4104");
        assert.equal(restored, true);
      } else {
        await assert.rejects(completion, outcome === "timeout" ? /Timed out waiting for Preview readiness/u : /Preview failed to become ready/u);
        assert.equal(fixture.managedCommands.length, 0, "Tests must not execute against an unready application");
      }
    });
  }
});

function approvalCommand(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const completion = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ ok: code === 0 && !signal, stdout, stderr, code, signal }));
  });
  return { child, completion };
}

test("memory approval retains the original live command across the real wrapper/socket boundary", async (t) => {
  for (const action of ["accept", "start-failure", "cancel", "expire", "disconnect", "script-change", "session-close", "control-release", "release-during-resume", "generation-change"]) {
    await t.test(action, async (t) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-approval-"));
      const admissionId = randomUUID();
      const waiting = Promise.withResolvers();
      const authorizing = Promise.withResolvers();
      const authorizeGate = Promise.withResolvers();
      const ended = [];
      const selected = [];
      let approvals = 0;
      let fixture;
      fixture = await prepareFixture(root, "1.61.1", "1.61.1", {
        resourceProvider: () => ({
          async beginWorkflowApprovalWait(input) {
            assert.equal(input.admissionId, admissionId);
            assert.equal(input.parentExecutionId, "assistant-execution");
            assert.match(input.controlGenerationId, /^[a-f0-9-]{36}$/u);
            assert.equal(selected.length, 1, "wait begins after the first target attempt returns");
            return { expiresAt: new Date(Date.now() + (action === "expire" ? 100 : 300_000)).toISOString() };
          },
          async endWorkflowApprovalWait(input) { ended.push(input); }
        }),
        async publishSessionChanged(sessionId) {
          if (fixture?.commandService.testApprovalStatus(sessionId)?.state === "waiting") waiting.resolve();
        },
        async withPreviewTarget(sessionId, targetId, operation, { startTarget = (start) => start() }) {
          selected.push(targetId);
          if (selected.length === 1) return { ok: false, code: "vibe64_capacity_rejected", error: "Resources unavailable.",
            details: { admission: { id: admissionId, outcome: "unavailable", actions: ["recheck"] } } };
          await startTarget(() => { approvals += 1; });
          if (action === "start-failure") return { ok: false, exitCode: 1,
            code: "vibe64_command_failed", error: "The approved test target failed to start." };
          return operation("fixture-approved-run");
        }
      });
      const sessionId = "playwright-1.61.1";
      t.after(async () => {
        await fixture.commandService.closeAllForSession(sessionId);
        await rm(root, { recursive: true, force: true });
      });
      const command = approvalCommand(fixture.prepared.hostPlaywrightWrapperPath, ["--target", "test-app", "npm-run", "e2e"], {
        cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env)
      });
      const completion = command.completion;
      await Promise.race([
        waiting.promise,
        completion.then((result) => assert.fail(`Command ended before memory approval: ${result.stderr || result.stdout}`))
      ]);
      assert.equal(fixture.managedCommands.length, 0, "no test preparation or browser starts while waiting");
      const identity = { projectSlug: "example", sessionId, admissionId };
      const wrong = await fixture.commandService.resumeTestApproval({ ...identity, projectSlug: "other" }, () => assert.fail());
      assert.equal(wrong.ok, false);
      assert.equal(fixture.commandService.testApprovalStatus(sessionId).state, "waiting");
      if (["accept", "start-failure", "script-change", "release-during-resume"].includes(action)) {
        if (action === "script-change") await writeFile(path.join(fixture.projectRoot, "package.json"), JSON.stringify({ scripts: { e2e: "playwright test changed" } }));
        let authorized = 0;
        const authorize = async (start) => {
          authorized += 1;
          if (action === "release-during-resume") {
            authorizing.resolve();
            await authorizeGate.promise;
          }
          return start();
        };
        const accepted = await Promise.all([
          fixture.commandService.resumeTestApproval(identity, authorize),
          fixture.commandService.resumeTestApproval(identity, authorize)
        ]);
        assert.ok(accepted.every((result) => result.accepted));
        if (action === "release-during-resume") {
          await authorizing.promise;
          assert.equal(fixture.commandService.testApprovalStatus(sessionId).state, "resuming");
          const released = fixture.commandService.releaseControlForSession(sessionId);
          authorizeGate.resolve();
          await released;
        }
        const result = await completion;
        assert.equal(result.ok, action === "accept");
        assert.equal(authorized, action === "script-change" ? 0 : 1);
        if (action === "accept") assert.match(result.stdout, /"managed":"1"/u);
        else if (action === "start-failure") {
          assert.match(result.stdout, /Waiting for resources/u);
          assert.match(result.stderr, /The approved test target failed to start\./u);
          assert.equal(fixture.managedCommands.length, 0, "failed target startup must not run tests");
        }
        else if (action === "script-change") assert.match(result.stderr, /script changed/u);
      } else if (action === "cancel") {
        assert.equal(fixture.commandService.cancelTestApproval(identity).ok, true);
      } else if (action === "disconnect") process.kill(-command.child.pid, "SIGTERM");
      else if (action === "session-close") await fixture.commandService.closeAllForSession(sessionId);
      else if (action === "control-release") await fixture.commandService.releaseControlForSession(sessionId);
      else if (action === "generation-change") fixture.commandService.registerBrowserWorker(sessionId, {
        socketPath: fixture.prepared.hostBrowserSocketPath,
        metadataPath: fixture.prepared.hostBrowserMetadataPath,
        worktreePath: fixture.projectRoot,
        controlGenerationId: randomUUID(), token: randomUUID()
      });
      const result = await completion;
      // A disconnected shell can exit before the server has observed its socket
      // closure. Closing this exact session drains that original command too.
      if (action === "disconnect") await fixture.commandService.closeAllForSession(sessionId);
      assert.equal(result.ok, action === "accept");
      assert.equal(approvals, ["accept", "start-failure"].includes(action) ? 1 : 0);
      assert.equal(fixture.commandService.testApprovalStatus(sessionId), null);
      assert.equal(ended.length, 1);
      assert.equal(ended[0].outcome, ["accept", "start-failure"].includes(action) ? "resumed" : action === "cancel" ? "cancelled" : action === "expire" ? "expired" : "interrupted");
      assert.equal((await fixture.commandService.resumeTestApproval(identity, () => assert.fail())).ok, false, "finished requests cannot replay");
    });
  }
});

test("managed Playwright test command uses the exact versioned browser runtime without downloads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-command-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1");
    assert.equal(path.basename(fixture.prepared.hostPlaywrightWrapperPath), AGENT_PLAYWRIGHT_COMMAND_NAME);
    const status = JSON.parse((await execFileAsync(
      fixture.prepared.hostPlaywrightWrapperPath,
      ["status"],
      {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env,
          PLAYWRIGHT_BROWSERS_PATH: "/tmp/project-override"
        })
      }
    )).stdout);
    assert.deepEqual(status, { ok: true, run: null });

    const executed = JSON.parse((await execFileAsync(
      fixture.prepared.hostPlaywrightWrapperPath,
      ["test", "--grep", "checkout"],
      {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env,
          PLAYWRIGHT_BROWSERS_PATH: "/tmp/project-override",
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "0",
          PLAYWRIGHT_STORAGE_STATE: "/tmp/stale-managed-state.json"
        })
      }
    )).stdout);
    assert.deepEqual(executed.args, ["test", "--grep", "checkout"]);
    assert.equal(executed.baseUrl, "http://127.0.0.1:4104");
    assert.equal(
      executed.browsersPath,
      path.join(fixture.runtimeRoot, "playwright-versions", "1.61.1", "browsers")
    );
    assert.equal(executed.managed, "1");
    assert.equal(executed.skipDownload, "1");
    assert.equal(executed.storageStatePath, "");

    const npmRun = JSON.parse((await execFileAsync(
      fixture.prepared.hostPlaywrightWrapperPath,
      ["npm-run", "e2e", "--", "--grep", "settings"],
      {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env
        })
      }
    )).stdout);
    assert.deepEqual(npmRun.args, ["run", "e2e", "--", "--grep", "settings"]);
    assert.equal(npmRun.baseUrl, "http://127.0.0.1:4104");

    assert.equal(fixture.managedCommands.filter(request => request.execution.kind === "control").length, 2);
    const browserRequests = fixture.managedCommands.filter(request => request.execution.kind === "browser");
    assert.equal(browserRequests.length, 2);
    for (const request of browserRequests) {
      assert.equal(request.execution.kind, "browser");
      assert.equal(request.execution.label, "Browser testing");
      assert.equal(request.execution.lifecycle, "finite");
      assert.equal(request.execution.parentExecutionId, "fixture-child-execution");
      assert.equal(request.execution.projectSlug, "example");
      assert.equal(request.execution.sessionId, "playwright-1.61.1");
      assert.equal(request.timeout, 30 * 60 * 1000);
    }
    const explicit = JSON.parse((await execFileAsync(
      fixture.prepared.hostPlaywrightWrapperPath,
      ["test", "--grep", "override"],
      {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env,
          PLAYWRIGHT_BASE_URL: "http://127.0.0.1:6200/custom",
          PLAYWRIGHT_STORAGE_STATE: "/tmp/explicit-state.json"
        })
      }
    )).stdout);
    assert.equal(explicit.baseUrl, "http://127.0.0.1:6200/custom");
    assert.equal(explicit.storageStatePath, "/tmp/explicit-state.json");

    await assert.rejects(
      execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, [
        "--identity",
        "books-owner@example.com",
        "test"
      ], {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          PLAYWRIGHT_BASE_URL: "http://127.0.0.1:6200/custom"
        })
      }),
      /Explicit Playwright application identity requires the Vibe64-managed preview/iu
    );
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed Playwright supplies authenticated browser state in the run's own directory, and refuses a run without one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-auth-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1");
    await writeAuthenticatedPreviewWrapper(
      fixture.prepared.hostWrapperPath,
      "http://127.0.0.1:4104/home",
      path.join(fixture.runtimeRoot, "node26", "bin", "npm")
    );
    // As the daemon runs a target run's setup: in a directory of its own, which it removes when the run ends.
    const run = async (args) => {
      const directory = await mkdtemp(path.join(root, "run-"));
      const result = JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env,
          VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
          VIBE64_PLAYWRIGHT_STATE_DIR: directory
        })
      })).stdout);
      assert.equal(path.dirname(result.storageStatePath), directory);
      // One app server: the suite's environment is the one it always had.
      assert.equal(result.workerTargets, "");
      return result;
    };

    const executed = await run(["test", "--grep", "authenticated"]);
    assert.equal(executed.storageStateExists, true);
    assert.deepEqual(executed.storageState, authenticatedStorageState("default"));

    const explicitIdentity = "admin";
    const explicit = await run(["--identity", explicitIdentity, "test", "--grep", "expanded jobs"]);
    assert.deepEqual(explicit.args, ["test", "--grep", "expanded jobs"]);
    assert.deepEqual(explicit.storageState, authenticatedStorageState(explicitIdentity));

    const npmRun = await run(["--identity=app-user-42", "npm-run", "e2e"]);
    assert.equal(npmRun.storageStateExists, true);
    assert.deepEqual(npmRun.storageState, authenticatedStorageState("app-user-42"));
    assert.notEqual(npmRun.storageStatePath, executed.storageStatePath);

    await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
      cwd: fixture.projectRoot,
      env: playwrightChildEnvironment({ ...fixture.prepared.env, VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run" })
    }), /did not give this browser test its own directory for the signed-in state\. Project tests were not started\./u);
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("a target run with several app servers signs each worker in on its own and lists them in PLAYWRIGHT_WORKER_TARGETS", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-workers-"));
  const fixture = await prepareFixture(root, "1.61.1");
  t.after(async () => {
    await fixture.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { force: true, recursive: true });
  });
  const workerUrls = ["http://127.0.0.1:4104/home", "http://127.0.0.1:4105/home", "http://127.0.0.1:4106/home"];
  await writeAuthenticatedPreviewWrapper(
    fixture.prepared.hostWrapperPath,
    workerUrls[0],
    path.join(fixture.runtimeRoot, "node26", "bin", "npm"),
    { testWorkers: workerUrls }
  );
  const directory = await mkdtemp(path.join(root, "run-"));
  await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"),
    "export default { use: { baseURL: process.env.PLAYWRIGHT_BASE_URL, storageState: process.env.PLAYWRIGHT_STORAGE_STATE } };\n" +
    "export const targets = process.env.PLAYWRIGHT_WORKER_TARGETS;\n");
  const executed = await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--identity", "admin", "test"], {
    cwd: fixture.projectRoot,
    env: playwrightChildEnvironment({
      ...fixture.prepared.env,
      VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
      VIBE64_PLAYWRIGHT_STATE_DIR: directory
    })
  });
  const result = JSON.parse(executed.stdout);
  const origins = workerUrls.map((url) => new URL(url).origin);
  assert.deepEqual(JSON.parse(result.workerTargets), origins.map((baseURL, worker) => ({
    baseURL,
    storageState: path.join(directory, `storage-state-${worker}.json`)
  })));
  // Worker i signs in on its own server (--worker i), and its state moves to that server's origin.
  assert.deepEqual(result.workerStates, origins.map((origin, worker) => (
    authenticatedStorageState(worker === 0 ? "admin" : `admin@${worker}`, origin)
  )));
  // Worker 0's server and state are also the single-server variables, as a run with one has them.
  assert.equal(result.baseUrl, origins[0]);
  assert.equal(result.storageStatePath, path.join(directory, "storage-state-0.json"));
  assert.match(executed.stderr, /runs this suite on 3 app servers, one per Playwright worker/u);
  assert.doesNotMatch(executed.stderr, /never reads it/u);

  // JSKIT's harness before 0.2.113 gives every worker the first server's test database: the run is refused, naming the
  // update, before any test starts; from 0.2.113 each worker gets its own and the run goes ahead.
  await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"),
    "import { browserTestConfig } from \"@jskit-ai/jskit-catalog/browser-tests\";\nexport default browserTestConfig();\n");
  const catalog = path.join(fixture.projectRoot, "node_modules", "@jskit-ai", "jskit-catalog");
  await mkdir(catalog, { recursive: true });
  t.after(() => rm(catalog, { force: true, recursive: true }));
  const harnessRun = async (version) => {
    await writeFile(path.join(catalog, "package.json"), JSON.stringify({ name: "@jskit-ai/jskit-catalog", version }));
    return execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--identity", "admin", "test"], {
      cwd: fixture.projectRoot,
      env: playwrightChildEnvironment({
        ...fixture.prepared.env,
        VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
        VIBE64_PLAYWRIGHT_STATE_DIR: await mkdtemp(path.join(root, "run-"))
      })
    });
  };
  for (const version of ["0.2.112", "0.1.900"]) {
    await assert.rejects(harnessRun(version), (error) => {
      assert.match(error.stderr, new RegExp(`refused to run this suite on 3 app servers: this app's JSKIT ` +
        `\\(@jskit-ai/jskit-catalog ${version.replaceAll(".", "\\.")}\\) gives every Playwright worker the first ` +
        "server's test database.*Run npm run jskit:update, or run with --workers 1\\. Project tests were not started", "u"));
      assert.equal(error.stdout, "", "no test ran");
      return true;
    }, version);
  }
  // Every name Playwright loads a config by is judged, a playwright.config.mts too.
  await rename(path.join(fixture.projectRoot, "playwright.config.mjs"), path.join(fixture.projectRoot, "playwright.config.mts"));
  await assert.rejects(harnessRun("0.2.112"), /refused to run this suite on 3 app servers: this app's JSKIT/u, "playwright.config.mts");
  await rename(path.join(fixture.projectRoot, "playwright.config.mts"), path.join(fixture.projectRoot, "playwright.config.mjs"));
  for (const version of ["0.2.113", "0.3.0", "1.0.0"]) {
    const current = await harnessRun(version);
    assert.match(current.stderr, /runs this suite on 3 app servers, one per Playwright worker/u, version);
    assert.equal(JSON.parse(current.stdout).baseUrl, origins[0], version);
  }
  await rm(catalog, { force: true, recursive: true });

  // A config that never reads the list is told every worker would share the first server.
  await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"),
    "export default { use: { baseURL: process.env.PLAYWRIGHT_BASE_URL, storageState: process.env.PLAYWRIGHT_STORAGE_STATE } };\n");
  const unread = await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--identity", "admin", "test"], {
    cwd: fixture.projectRoot,
    env: playwrightChildEnvironment({
      ...fixture.prepared.env,
      VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
      VIBE64_PLAYWRIGHT_STATE_DIR: await mkdtemp(path.join(root, "run-"))
    })
  });
  assert.match(unread.stderr, /playwright\.config\.mjs never reads it, so every worker uses the first server and its database/u);
  // A config that reads a worker's state file itself tampers with the supplied login, as with the single state.
  await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"),
    "import { readFileSync } from 'node:fs';\n" +
    "const first = JSON.parse(process.env.PLAYWRIGHT_WORKER_TARGETS)[0];\n" +
    "export default { use: { storageState: JSON.parse(readFileSync(first.storageState, 'utf8')) } };\n");
  await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--identity", "admin", "test"], {
    cwd: fixture.projectRoot,
    env: playwrightChildEnvironment({
      ...fixture.prepared.env,
      VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
      VIBE64_PLAYWRIGHT_STATE_DIR: await mkdtemp(path.join(root, "run-"))
    })
  }), /playwright\.config\.mjs reads or changes the signed-in browser state in PLAYWRIGHT_STORAGE_STATE or PLAYWRIGHT_WORKER_TARGETS/u);
});

test("managed Playwright test command reports a managed-preview blocker before starting tests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-preview-blocker-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1", "1.61.1", {
      previewFailure: "managed preview did not become ready"
    });
    await assert.rejects(
      execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env
        })
      }),
      /managed preview did not become ready/isu
    );
    assert.equal(fixture.managedCommands.length, 0, "Unready Preview never runs a test");
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed Playwright warns when the project's config never reads the supplied login", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-unread-login-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1");
    await writeAuthenticatedPreviewWrapper(
      fixture.prepared.hostWrapperPath,
      "http://127.0.0.1:4104/home",
      path.join(fixture.runtimeRoot, "node26", "bin", "npm")
    );
    const configPath = path.join(fixture.projectRoot, "playwright.config.mjs");
    // As the daemon runs a target run's setup: in a directory of its own.
    const run = async () => execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
      cwd: fixture.projectRoot,
      env: playwrightChildEnvironment({
        ...fixture.prepared.env,
        VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
        VIBE64_PLAYWRIGHT_STATE_DIR: await mkdtemp(path.join(root, "run-"))
      })
    });

    await writeFile(configPath, "export default { use: { storageState: process.env.PLAYWRIGHT_STORAGE_STATE } };\n");
    const reading = await run();
    assert.doesNotMatch(reading.stderr, /never reads it/u);

    // JSKIT's browser-test harness passes the supplied login to use.storageState itself.
    await writeFile(configPath, [
      "import { defineConfig } from \"@playwright/test\";",
      "import { browserTestConfig } from \"@jskit-ai/jskit-catalog/browser-tests\";",
      "export default defineConfig(browserTestConfig({ testDir: \"./tests/e2e\" }));"
    ].join("\n") + "\n");
    const harness = await run();
    assert.doesNotMatch(harness.stderr, /never reads it/u);

    await writeFile(configPath, "export default { use: { storageState: process.env.APP_LOGIN_STATE } };\n");
    const ignoring = await run();
    assert.match(ignoring.stderr, /playwright\.config\.mjs never reads it, so these tests run signed out/u);
    assert.equal(JSON.parse(ignoring.stdout).storageStateExists, true, "The tests still run with the login supplied");

    // A comment that names the variable reads nothing.
    await writeFile(configPath, "// Pass PLAYWRIGHT_STORAGE_STATE on one day.\nexport default { use: {} };\n");
    const commented = await run();
    assert.match(commented.stderr, /playwright\.config\.mjs never reads it, so these tests run signed out/u);
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// The patch a project made while the host's login was scoped to the Preview proxy: the config reads the supplied
// file, drops the proxy cookie and moves the others to the tested host itself.
const COOKIE_PATCH_CONFIG = [
  "import { readFileSync } from \"node:fs\";",
  "import { defineConfig } from \"@playwright/test\";",
  "const storageStatePath = String(process.env.PLAYWRIGHT_STORAGE_STATE || \"\").trim();",
  "function storageStateForBaseUrl(path) {",
  "  const state = JSON.parse(readFileSync(path, \"utf8\"));",
  "  return { ...state, cookies: state.cookies.filter((cookie) => !cookie.name.startsWith(\"__Host-\")) };",
  "}",
  "const storageState = storageStatePath ? storageStateForBaseUrl(storageStatePath) : null;",
  "export default defineConfig({ use: { ...(storageState ? { storageState } : {}) } });"
].join("\n") + "\n";

// A config that only reads the supplied file, through a variable holding its path.
const STATE_READING_CONFIG = [
  "import fs from \"node:fs\";",
  "const statePath = process.env.PLAYWRIGHT_STORAGE_STATE;",
  "export default { use: { storageState: statePath ? JSON.parse(fs.readFileSync(statePath, \"utf8\")) : undefined } };"
].join("\n") + "\n";

// The starters' pass-through; its comment about cookies is prose, not code.
const PASS_THROUGH_CONFIG = [
  "import { defineConfig } from \"@playwright/test\";",
  "// The host fits the login's cookies to the tested site; this config only hands the file on.",
  "const storageState = String(process.env.PLAYWRIGHT_STORAGE_STATE || \"\").trim();",
  "export default defineConfig({ use: { ...(storageState ? { storageState } : {}) } });"
].join("\n") + "\n";

test("managed Playwright refuses a config that reads or edits the supplied login before any test starts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-login-tamper-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1");
    const wrapper = (identityTypes) => writeAuthenticatedPreviewWrapper(
      fixture.prepared.hostWrapperPath,
      "http://127.0.0.1:4104/home",
      path.join(fixture.runtimeRoot, "node26", "bin", "npm"),
      { identityTypes }
    );
    // As the daemon runs a target run's setup: in a directory of its own.
    const run = async () => execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
      cwd: fixture.projectRoot,
      env: playwrightChildEnvironment({
        ...fixture.prepared.env,
        VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
        VIBE64_PLAYWRIGHT_STATE_DIR: await mkdtemp(path.join(root, "run-"))
      })
    });
    const refusal = (configName, reason) => (error) => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, "", "Playwright never starts");
      assert.match(error.stderr, new RegExp(`refused to run these browser tests: ${configName.replaceAll(".", "\\.")} reads or changes`, "u"));
      assert.match(error.stderr, reason);
      assert.match(error.stderr, /The login state belongs to the host\./u);
      assert.match(error.stderr, /Pass process\.env\.PLAYWRIGHT_STORAGE_STATE unchanged to use\.storageState\./u);
      assert.match(error.stderr, /If tests run signed out with it, that is a host defect: report it with the evidence; do not work around it\./u);
      return true;
    };
    await wrapper(["email"]);

    await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"), COOKIE_PATCH_CONFIG);
    await assert.rejects(run(), refusal("playwright.config.mjs", /works on the state's cookies or origins/u));

    // Every root config is checked, so a second config selected by a script cannot carry the patch either.
    await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"), PASS_THROUGH_CONFIG);
    await writeFile(path.join(fixture.projectRoot, "playwright.local.config.mjs"), STATE_READING_CONFIG);
    await assert.rejects(run(), refusal("playwright.local.config.mjs", /it reads the state file/u));

    // Negative control: the same fixture runs a pass-through config with the login supplied.
    await rm(path.join(fixture.projectRoot, "playwright.local.config.mjs"));
    const passing = await run();
    assert.doesNotMatch(passing.stderr, /refused/u);
    assert.equal(JSON.parse(passing.stdout).storageStateExists, true);

    // Without a login there is nothing to tamper with, so even the patched config runs.
    await writeFile(path.join(fixture.projectRoot, "playwright.config.mjs"), COOKIE_PATCH_CONFIG);
    await wrapper([]);
    const signedOut = await run();
    assert.doesNotMatch(signedOut.stderr, /refused/u);
    assert.equal(JSON.parse(signedOut.stdout).storageStatePath, "");
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed Playwright preserves browser startup diagnostics without claiming an authentication failure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-browser-blocker-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1");
    await writeExecutable(fixture.prepared.hostWrapperPath, `#!/usr/bin/env node
if (["ensure", "status"].includes(process.argv[2])) {
  console.log(JSON.stringify({
    ready: true,
    diagnostics: { directApplicationEndpoint: { url: "http://127.0.0.1:4104/home" } },
    identityTypes: ["email"]
  }));
} else {
  console.error("The managed browser socket still has an unverified listener; no replacement was started.");
  process.exit(1);
}
`);
    await assert.rejects(execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
      cwd: fixture.projectRoot,
      env: playwrightChildEnvironment({
        ...fixture.prepared.env,
        VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run",
        VIBE64_PLAYWRIGHT_STATE_DIR: await mkdtemp(path.join(root, "run-"))
      })
    }), (error) => {
      assert.match(error.stderr, /could not prepare the managed browser and application identity/iu);
      assert.match(error.stderr, /unverified listener/iu);
      assert.doesNotMatch(error.stderr, /could not authenticate/iu);
      return true;
    });
    assert.equal(fixture.managedCommands.length, 0);
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { force: true, recursive: true });
  }
});

test("managed Playwright test command refuses mismatched runtimes and browser installation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-mismatch-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.62.0", "1.61.1");
    const readiness = JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath,
      ["readiness"], { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) })).stdout);
    assert.equal(readiness.status, "unsupported-runtime");
    assert.equal(readiness.installedVersion, "1.62.0");
    // The agent is told the host's single version to pin, not to ask for another runtime.
    assert.equal(readiness.platformVersion, "1.61.1");
    assert.match(readiness.recovery, /Pin the project's @playwright\/test dependency to exactly 1\.61\.1/u);
    assert.doesNotMatch(readiness.recovery, /platform operator/u);
    assert.equal(fixture.managedCommands.length, 0);
    await assert.rejects(
      execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
        cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env)
      }),
      /requires Playwright 1\.62\.0.*does not provide its matching managed browser runtime.*Pin .* to exactly 1\.61\.1/isu
    );

    await createRuntime(fixture.runtimeRoot, "1.62.0");
    assert.equal(JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath,
      ["readiness"], { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) })).stdout).status, "ready");
    await assert.rejects(
      execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["install", "chromium"], {
        cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env)
      }),
      /Browser installation is never permitted/iu
    );
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.62.0");
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("a misspelled managed Playwright command is named as unsupported before any dependency or runtime refusal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-typo-"));
  let fixture;
  try {
    // The project's Playwright (1.62.0) has no matching managed runtime (1.61.1): `test` is refused for that.
    fixture = await prepareFixture(root, "1.62.0", "1.61.1");
    await assert.rejects(
      execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["tset"], {
        cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env)
      }),
      (error) => {
        assert.equal(error.code, 64);
        assert.match(error.stderr, /^Unsupported managed Playwright command: tset\. Use test, npm-run, suite, status, readiness or cancel\./u);
        assert.doesNotMatch(error.stderr, /requires Playwright|declared and installed/u);
        return true;
      }
    );
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.62.0");
    await rm(root, { force: true, recursive: true });
  }
});

test("a managed browser sign-in that runs out of time says so instead of giving no reason", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-signin-timeout-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.61.1");
    await writeExecutable(fixture.prepared.hostWrapperPath, [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "if ([\"ensure\", \"status\"].includes(args[0])) {",
      "  process.stdout.write(JSON.stringify({",
      "    diagnostics: { directApplicationEndpoint: { url: \"http://127.0.0.1:4104/home\" } },",
      "    identityTypes: [\"email\"],",
      "    ready: true",
      "  }));",
      "  process.exit(0);",
      "}",
      "if (args[0] === \"browser\" && args[1] === \"storage-state\") {",
      "  setInterval(() => {}, 1000);",
      "} else {",
      "  process.exit(64);",
      "}"
    ].join("\n") + "\n");
    const directory = await mkdtemp(path.join(root, "run-"));
    await assert.rejects(
      execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["test"], {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment({
          ...fixture.prepared.env,
          VIBE64_PLAYWRIGHT_SIGN_IN_TIMEOUT_MS: "300",
          VIBE64_PLAYWRIGHT_STATE_DIR: directory,
          VIBE64_PLAYWRIGHT_TARGET_RUN: "fixture-parent-run"
        })
      }),
      (error) => {
        assert.match(error.stderr, /could not prepare the managed browser and application identity for Playwright/u);
        assert.match(error.stderr, /Signing in took longer than 1 s, so Vibe64 stopped it\./u);
        return true;
      }
    );
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.61.1");
    await rm(root, { force: true, recursive: true });
  }
});

test("an existing project keeps its retained browser runtime instead of the platform default", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-retained-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.50.1", "1.61.1");
    await createRuntime(fixture.runtimeRoot, "1.50.1");
    const options = { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) };
    const readiness = JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath,
      ["readiness"], options)).stdout);
    assert.equal(readiness.status, "ready");
    assert.equal(readiness.declaredVersion, "1.50.1");
    assert.equal(readiness.installedVersion, "1.50.1");
    assert.equal(readiness.runtimeVersion, "1.50.1");
    const executed = JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath,
      ["test"], options)).stdout);
    assert.equal(executed.browsersPath,
      path.join(fixture.runtimeRoot, "playwright-versions", "1.50.1", "browsers"));
    assert.equal(executed.skipDownload, "1");
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.50.1");
    await rm(root, { force: true, recursive: true });
  }
});

test("managed Playwright help works without matching runtimes or an installed project and starts no browser", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-help-"));
  let fixture;
  try {
    fixture = await prepareFixture(root, "1.62.0", "1.61.1", {
      onEnsurePreview() { assert.fail("Help must not start Preview."); }
    });
    for (const args of [["--help"], ["help"], ["-h"], []]) {
      const result = await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, args, {
        cwd: fixture.projectRoot,
        env: playwrightChildEnvironment(fixture.prepared.env)
      });
      assert.match(result.stdout, /vibe64-helper playwright.*test/u);
      assert.equal(result.stderr, "");
    }
    await rm(path.join(fixture.projectRoot, "node_modules"), { recursive: true });
    assert.equal(JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath,
      ["readiness"], { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) })).stdout).status, "dependencies-not-prepared");
    await rm(path.join(fixture.projectRoot, "package.json"));
    assert.equal(JSON.parse((await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath,
      ["readiness"], { cwd: fixture.projectRoot, env: playwrightChildEnvironment(fixture.prepared.env) })).stdout).status, "not-configured");
    const result = await execFileAsync(fixture.prepared.hostPlaywrightWrapperPath, ["--help"], {
      cwd: fixture.projectRoot,
      env: playwrightChildEnvironment(fixture.prepared.env)
    });
    assert.match(result.stdout, /Usage:/u);
    // A target is the project's own test server, not a bypass of its harness: an agent that read PLAYWRIGHT_BASE_URL
    // as one fell back to a manual check.
    for (const words of [
      "each target is a test server the project's genesis/stack.md Outputs declare",
      "the project's own Run command and its own disposable data",
      "PLAYWRIGHT_BASE_URL points the specs at it, so the project's own harness is what runs",
      "A spec that needs data creates it in its fixtures.",
      "Tests that write never use the person's own development target"
    ]) assert.ok(result.stdout.includes(words), words);
    assert.equal(result.stderr, "");
    assert.equal(fixture.managedCommands.length, 0);
  } finally {
    await fixture?.commandService.closeAllForSession("playwright-1.62.0");
    await rm(root, { force: true, recursive: true });
  }
});

test("without a managed runtime the project's own Playwright runs and browser install waits for the person", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-playwright-local-"));
  try {
    const commandPath = path.join(root, "vibe64-playwright");
    await writeFile(commandPath, agentPlaywrightCommandSource({}));
    await writeFile(path.join(root, "package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "1.50.1" } }));
    await mkdir(path.join(root, "node_modules/@playwright/test"), { recursive: true });
    await writeFile(path.join(root, "node_modules/@playwright/test/package.json"), '{"version":"1.50.1"}');
    await writeFile(path.join(root, "node_modules/@playwright/test/cli.js"), "");
    const readiness = JSON.parse((await execFileAsync(process.execPath, [commandPath, "readiness"], { cwd: root, env: playwrightChildEnvironment() })).stdout);
    assert.equal(readiness.status, "unsupported-runtime");
    assert.match(readiness.recovery, /Run the project's own Playwright instead: npx playwright test\./u);
    assert.match(readiness.recovery, /ask the person before running npx playwright install chromium/u);
    await assert.rejects(
      execFileAsync(process.execPath, [commandPath, "test"], { cwd: root, env: playwrightChildEnvironment() }),
      /If its browser is missing, report that and ask the person/u
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
