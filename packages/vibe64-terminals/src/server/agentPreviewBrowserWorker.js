// A session's registered Preview browser worker: starting, finding and stopping it with its process
// groups, and running the project's Playwright tests through it.

import crypto from "node:crypto";
import { access, readdir, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathInsideOrEqual, vibe64Error } from "@local/vibe64-core/server/core";
import { vibe64ErrorResponse } from "@local/vibe64-core/server/serverResponses";
import {
  LOCAL_PLAYWRIGHT_MESSAGE,
  computerPlaywrightModulePath,
  runVibe64Command,
  stopVibe64Execution,
  stopVibe64OwnedExecutions
} from "@local/vibe64-execution/server";
import { removeDeadUnixJsonCommandSocket, requestUnixJsonCommand, unixCommandSocketIsPresent } from "./unixJsonCommand.js";
import { isRecord, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { commandFailure } from "./commandFailure.js";
import { drainRegisteredProcessGroup } from "./agentPreviewBrowserProcessGroups.js";
import { playwrightWorkerTargets } from "./browserTestWorkers.js";
import { inspectVibe64BrowserSuites } from "@local/vibe64-genesis/server";
import { vibe64RuntimePacks } from "./vibe64OutputTargets.js";

const PROJECT_PLAYWRIGHT_MISSING_MESSAGE =
  "Browser checks need Playwright, and neither this project nor this computer has it. Report this and ask the person to install it on this computer (npm install -g playwright, then playwright install chromium). Do not add Playwright to a project that is not already a Node.js project just for these checks.";

const DEFAULT_PLAYWRIGHT_RUN_TIMEOUT_MS = 30 * 60 * 1000;


function normalizedBrowserProcessGroups(value = []) {
  const groups = new Map();
  for (const entry of Array.isArray(value) ? value : []) {
    const groupId = Number(entry?.groupId);
    const startTimeTicks = normalizeText(entry?.startTimeTicks);
    if (Number.isSafeInteger(groupId) && groupId > 1 && startTimeTicks) {
      groups.set(groupId, {
        groupId,
        startTimeTicks
      });
    }
  }
  return [...groups.values()].sort((left, right) => left.groupId - right.groupId);
}

function browserWorkerMetadataSignature(metadata = {}, token = "") {
  return crypto
    .createHash("sha256")
    .update([
      normalizeText(token),
      normalizeText(metadata.contractVersion),
      normalizeText(metadata.executionId),
      String(metadata.pid || ""),
      normalizeText(metadata.socketPath),
      normalizeText(metadata.startTimeTicks),
      normalizeText(metadata.startedAt),
      normalizeText(metadata.workerScriptPath),
      JSON.stringify(normalizedBrowserProcessGroups(metadata.browserProcessGroups))
    ].join("\n"))
    .digest("hex");
}

async function browserWorkerRequest({
  input = {},
  socketPath = "",
  token = "",
  timeoutMs = 2000
} = {}) {
  const response = await requestUnixJsonCommand({
    body: {
      ...input,
      token
    },
    path: "/command",
    socketPath,
    timeoutMs
  });
  return response.payload || commandFailure(
    "Managed browser returned an invalid response.",
    "vibe64_managed_browser_response_invalid"
  );
}

async function registeredWorkerMetadata(descriptor = {}) {
  try {
    const metadata = JSON.parse(await readFile(descriptor.metadataPath, "utf8"));
    const executionId = normalizeText(metadata?.executionId);
    if (
      !/^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,254}[A-Za-z0-9])?$/u.test(executionId) ||
      (normalizeText(descriptor.executionId) && executionId !== normalizeText(descriptor.executionId)) ||
      metadata?.socketPath !== descriptor.socketPath ||
      metadata?.workerScriptPath !== descriptor.workerScriptPath ||
      metadata?.contractVersion !== descriptor.contractVersion ||
      metadata?.signature !== browserWorkerMetadataSignature(metadata, descriptor.token)
    ) {
      return null;
    }
    return metadata;
  } catch {
    return null;
  }
}

// The reason a worker of this execution could not start, which it writes beside its metadata before it exits
// (agentPreviewBrowserWorkerSource): today, that it could not load Playwright.
async function registeredWorkerStartFailure(descriptor = {}) {
  const failure = await readFile(`${descriptor.metadataPath}.failed`, "utf8").then(JSON.parse).catch(() => null);
  return failure && normalizeText(failure.executionId) === normalizeText(descriptor.executionId)
    ? normalizeText(failure.reason) || "it gave no reason" : "";
}

function browserStartFailure(descriptor = {}, reason = "") {
  const message = descriptor.runtimeRoot
    ? `The managed browser could not load Playwright from this computer's Vibe64 browser runtime: ${reason}. ` +
      "This is a fault in Vibe64's installation here, not in the project, so do not install Playwright into the " +
      "project to work around it. Report it: Dashboard → Health → Playwright runtime shows the same fault, and " +
      "whoever runs this Vibe64 installation repairs its runtime packs."
    : `The managed browser could not load Playwright: ${reason}. Report this and ask the person to repair the ` +
      "project's own Playwright (reinstall its dependencies) or the one installed on this computer.";
  return commandFailure(message, "vibe64_managed_browser_playwright_unavailable");
}

async function registeredWorkerStatus(descriptor = {}) {
  try {
    const payload = await browserWorkerRequest({
      input: { command: "status" },
      socketPath: descriptor.socketPath,
      token: descriptor.token
    });
    return payload?.ok === true &&
      payload.value?.contractVersion === descriptor.contractVersion
      ? payload.value
      : null;
  } catch {
    return null;
  }
}

async function fileExists(filePath = "") {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

function browserCleanupFault(message = "The managed browser execution could not be proven empty.") {
  return commandFailure(message, "vibe64_execution_cleanup_required", {
    retryable: false
  });
}

async function stopRegisteredBrowserWorker(descriptor = {}, {
  reason = "browser-stop",
  skipStartWait = false,
  stopExecution = stopVibe64Execution,
  stopOwnedExecutions = stopVibe64OwnedExecutions
} = {}) {
  if (!skipStartWait && descriptor.startPromise) {
    await descriptor.startPromise.catch(() => null);
  }
  const retiredDescriptors = descriptor.retiredDescriptors || [];
  descriptor.retiredDescriptors = [];
  for (const [index, retired] of retiredDescriptors.entries()) {
    const retiredResult = await stopRegisteredBrowserWorker(retired, {
      reason: "browser-generation-replaced",
      stopExecution,
      stopOwnedExecutions
    });
    if (retiredResult.ok !== true) {
      // This generation and every one after it stay recorded, for the next start or stop to retry.
      descriptor.retiredDescriptors.unshift(...retiredDescriptors.slice(index));
      return retiredResult;
    }
  }
  const metadata = await registeredWorkerMetadata(descriptor);
  await browserWorkerRequest({
    input: {
      command: "close"
    },
    socketPath: descriptor.socketPath,
    token: descriptor.token
  }).catch(() => null);
  const executionIds = [...new Set([
    normalizeText(descriptor.executionId),
    normalizeText(metadata?.executionId)
  ].filter(Boolean))];
  if (executionIds.length === 0 && (
    await unixCommandSocketIsPresent(descriptor.socketPath) ||
    await fileExists(descriptor.metadataPath)
  )) {
    const cleanup = await stopOwnedExecutions({
      kind: "browser",
      ownerId: descriptor.sessionId,
      projectSlug: normalizeText(descriptor.project?.slug),
      sessionId: descriptor.sessionId
    }, { reason });
    if (cleanup?.supported !== true || cleanup?.scopeEmpty !== true) {
      return browserCleanupFault(
        cleanup?.error || "The managed browser has no valid execution ownership record; no replacement was started."
      );
    }
    try {
      await removeDeadUnixJsonCommandSocket(descriptor.socketPath);
    } catch {
      return browserCleanupFault(
        "The managed browser socket still has an unverified listener; no replacement was started."
      );
    }
  }
  for (const executionId of executionIds) {
    const stopped = await stopExecution(executionId, { reason });
    if (stopped?.scopeEmpty !== true) {
      return browserCleanupFault(stopped?.error);
    }
  }
  for (const group of normalizedBrowserProcessGroups(metadata?.browserProcessGroups)) {
    if (!await drainRegisteredProcessGroup(group)) {
      return browserCleanupFault(
        `Managed browser process group ${group.groupId} did not become empty.`
      );
    }
  }
  await Promise.all([
    rm(descriptor.socketPath, {
      force: true
    }),
    rm(descriptor.metadataPath, {
      force: true
    })
  ]).catch(() => null);
  descriptor.executionId = "";
  return {
    ok: true,
    scopeEmpty: true,
    stopped: executionIds.length > 0
  };
}

function registeredBrowserWorkerForInput(sessionId = "", input = {}, browserWorkers = new Map()) {
  const normalizedSessionId = normalizeText(sessionId);
  const socketPath = normalizeText(input.browserSocketPath);
  const descriptor = browserWorkers.get(normalizedSessionId)?.get(socketPath);
  if (!descriptor) {
    return {
      error: commandFailure(
        "The managed browser is not registered for this assistant session.",
        "vibe64_managed_browser_not_registered"
      )
    };
  }
  if (
    normalizeText(input.managedNodePath) !== descriptor.managedNodePath ||
    normalizeText(input.workerScriptPath) !== descriptor.workerScriptPath
  ) {
    return {
      error: commandFailure(
        "The managed browser command does not match the registered runtime.",
        "vibe64_managed_browser_runtime_invalid"
      )
    };
  }
  const worktreePath = path.resolve(descriptor.worktreePath);
  const cwd = path.resolve(normalizeText(input.cwd) || worktreePath);
  if (!pathInsideOrEqual(worktreePath, cwd)) {
    return {
      error: commandFailure(
        "The managed browser working directory is outside this session source.",
        "vibe64_managed_browser_cwd_invalid"
      )
    };
  }
  return { cwd, descriptor };
}

// The session source's Stack-declared browser suites (vibe64-genesis browserSuites.js), read as Genesis reads a session's
// own clone.
const readStackBrowserSuites = (projectRoot) => inspectVibe64BrowserSuites({ projectRoot, rootMode: "directory" });

async function executableFile(filePath = "") {
  try {
    await access(filePath, 1);
    return true;
  } catch {
    return false;
  }
}

// The Chromium revision the runtime's own Playwright drives, from its playwright-core's browsers.json (beside or inside
// the runtime's playwright package, as npm installed it), or "" when that cannot be read.
async function runtimeChromiumRevision(runtimePath = "") {
  const playwrightRoot = await realpath(path.join(runtimePath, "runtime", "lib", "node_modules", "playwright")).catch(() => "");
  for (const manifest of playwrightRoot ? [
    path.join(playwrightRoot, "node_modules", "playwright-core", "browsers.json"),
    path.join(path.dirname(playwrightRoot), "playwright-core", "browsers.json")
  ] : []) {
    const browsers = await readFile(manifest, "utf8").then((text) => JSON.parse(text).browsers, () => null);
    const chromium = Array.isArray(browsers) ? browsers.find((browser) => browser?.name === "chromium") : null;
    if (chromium?.revision) return String(chromium.revision);
  }
  return "";
}

/**
 * The browser files a suite in any language finds through its own ecosystem's variables: the Chromium the runtime's
 * Playwright drives (Playwright's `chromium-<revision>/chrome-linux64/chrome`, or `chrome-linux/chrome` before; the
 * newest there when its revision cannot be read), for CHROME_BIN and CHROME_PATH, and the chromedriver the runtime ships
 * beside its `playwright` command, if it has one. Vibe64 downloads neither.
 * @param {string} browsersPath the runtime's `browsers` folder (PLAYWRIGHT_BROWSERS_PATH)
 */
async function runtimeBrowserFiles(browsersPath = "") {
  const runtimePath = path.dirname(browsersPath);
  const own = await runtimeChromiumRevision(runtimePath);
  const revisions = (await readdir(browsersPath).catch(() => []))
    .map((name) => String(name).match(/^chromium-([0-9]+)$/u))
    .filter(Boolean)
    .map(([name, revision]) => ({ name, revision: Number(revision), own: revision === own }))
    .sort((left, right) => Number(right.own) - Number(left.own) || right.revision - left.revision);
  let chromium = "";
  for (const { name } of revisions) {
    for (const folder of ["chrome-linux64", "chrome-linux"]) {
      const candidate = path.join(browsersPath, name, folder, "chrome");
      if (!chromium && await executableFile(candidate)) chromium = candidate;
    }
  }
  const driver = path.join(runtimePath, "bin", "chromedriver");
  return { chromium, chromedriver: await executableFile(driver) ? driver : "", driverPath: driver };
}

/**
 * The Stack's suite a `suite <id>` command names, as the host reads it now: never what the agent's side says it is.
 * @param {object} descriptor the session's registered browser worker
 * @param {string} suiteId
 * @param {(projectRoot: string) => Promise<{ status: string, suites: object[] }>} readBrowserSuites
 */
async function declaredBrowserSuite(descriptor, suiteId, readBrowserSuites) {
  const refused = (message, code = "vibe64_browser_suite_invalid") => ({ error: commandFailure(message, code) });
  let inspection;
  try {
    inspection = await readBrowserSuites(descriptor.worktreePath);
  } catch (error) {
    return refused(`genesis/stack.md's ## Browser suites does not read: ${error.message}`);
  }
  const suites = Array.isArray(inspection?.suites) ? inspection.suites : [];
  const suite = suites.find(({ id }) => id === suiteId);
  if (!suite) {
    const declared = suites.map(({ id }) => id).join(", ") || "none";
    return refused(`genesis/stack.md declares no Browser suite ${suiteId || "(none named)"} (declared: ${declared}). ` +
      "Declare it under ## Browser suites (vibe64-helper spec browser-suites).", "vibe64_browser_suite_undeclared");
  }
  const cwd = path.resolve(descriptor.worktreePath, suite.workdir || ".");
  if (!pathInsideOrEqual(descriptor.worktreePath, cwd)) {
    return refused(`Browser suite ${suite.id}'s Workdir is outside this session source.`);
  }
  const packs = vibe64RuntimePacks(suite.runtimeRequirements);
  if (!packs.available) {
    return refused(`Browser suite ${suite.id}: ${packs.disabledReason}`, "vibe64_browser_suite_runtime_unavailable");
  }
  return { suite, cwd, runtimes: [...new Set([...packs.runtimes, "playwright", "git"])] };
}

/**
 * The package scripts the project's package.json declares now: none when the file is gone or cannot be read as JSON
 * (a run that waited for approval meets exactly that when the file was deleted or half-written meanwhile).
 * @param {string} cwd
 * @returns {Promise<Record<string, unknown>>}
 */
async function readPackageScripts(cwd) {
  try {
    const record = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
    return isRecord(record?.scripts) ? record.scripts : {};
  } catch {
    return {};
  }
}

/**
 * Runs a browser test command through the session's registered browser worker.
 * @param {string} sessionId
 * @param {object} input
 * @param {object} options
 * @param {Map<string, object>} options.browserWorkers
 * @param {(chunk: string) => void} [options.onOutput] optional operation: output streams only when the caller follows it
 * @param {AbortSignal} options.signal
 * @param {(request: object, options?: { servesItself?: boolean }) => Promise<object>} options.runCommand runs a request;
 *   servesItself: a Stack-declared suite that serves itself, whose process opens the browser-test database
 * @param {(targetId: string, operation: (testRunToken: string) => Promise<object>, validate: () => Promise<unknown>,
 *   overrides?: { workers?: number }) => Promise<object>} options.withTarget overrides: a declared suite's own worker count
 * @param {string} [options.stateDirectory] the run's own directory, which the daemon removes when the run ends: a run
 *   with a target makes its sign-in states there, and its suite may name only states there in PLAYWRIGHT_WORKER_TARGETS
 * @param {number} [options.appPort] for the own suite of a run on a test-data target, the port of the target's first
 *   app server ({port}); 0 for any other command
 * @param {(projectRoot: string) => Promise<object>} [options.readBrowserSuites] the session source's Browser suites
 */
async function runRegisteredPlaywrightCommand(sessionId, input, {
  browserWorkers,
  onOutput,
  signal,
  runCommand,
  withTarget,
  stateDirectory = "",
  appPort = 0,
  readBrowserSuites = readStackBrowserSuites
}) {
  const registered = registeredBrowserWorkerForInput(sessionId, input, browserWorkers);
  if (registered.error) {
    return registered.error;
  }
  const { descriptor } = registered;
  let { cwd } = registered;
  if (!descriptor.runtimeRoot) {
    return commandFailure(LOCAL_PLAYWRIGHT_MESSAGE, "vibe64_preview_playwright_local");
  }
  const parentExecutionId = normalizeText(input.parentExecutionId);
  if (!parentExecutionId) {
    return commandFailure(
      "Browser testing requires a live assistant execution owner.",
      "vibe64_managed_browser_parent_required"
    );
  }
  const runner = normalizeText(input.runner);
  const args = Array.isArray(input.args)
    ? input.args.map((value) => String(value ?? ""))
    : [];
  let command = "";
  let scriptText = "";
  let commandArgs = args;
  // A Stack-declared suite: its own command in its Workdir, with its Runtimes, where its Stack entry says it tests.
  let declared = null;
  if (runner === "suite") {
    declared = await declaredBrowserSuite(descriptor, normalizeText(args[0]), readBrowserSuites);
    if (declared.error) return declared.error;
    cwd = declared.cwd;
    command = declared.suite.argv[0];
    commandArgs = [...declared.suite.argv.slice(1), ...args.slice(1)];
    scriptText = JSON.stringify(declared.suite);
  } else if (runner === "node") {
    const cliPath = path.resolve(normalizeText(args[0]));
    const relativeCliPath = path.relative(path.resolve(descriptor.worktreePath), cliPath);
    if (
      !normalizeText(args[0]) ||
      !pathInsideOrEqual(descriptor.worktreePath, cliPath) ||
      !/node_modules\/(?:@playwright\/test|playwright)\/cli\.js$/u.test(relativeCliPath.split(path.sep).join("/"))
    ) {
      return commandFailure(
        "The browser-test command does not use this project's Playwright CLI.",
        "vibe64_managed_playwright_cli_invalid"
      );
    }
    command = descriptor.managedNodePath;
  } else if (runner === "npm") {
    const scriptName = normalizeText(args[1]);
    const declaredScripts = await readPackageScripts(cwd);
    const declaredScript = normalizeText(declaredScripts[scriptName]);
    if (
      args[0] !== "run" ||
      !scriptName ||
      !declaredScript ||
      (!scriptName.startsWith("test:playwright:") &&
        !declaredScript.includes("playwright"))
    ) {
      return commandFailure(
        "The requested package script is not a declared Playwright test script.",
        "vibe64_managed_playwright_script_invalid"
      );
    }
    command = descriptor.managedNpmPath;
    scriptText = declaredScripts[scriptName];
  } else {
    return commandFailure(
      "Browser testing requires the registered managed node or npm runner, or a Stack-declared suite.",
      "vibe64_managed_playwright_runner_invalid"
    );
  }

  const requestedEnv = isRecord(input.playwrightEnv) ? input.playwrightEnv : {};
  const requestedTarget = normalizeText(input.targetId);
  const suite = declared?.suite || null;
  // The suite's own run (its wrapper's, with the run's token) tests where its setup started; the agent's run tests where
  // the Stack says: on its declared test target, or on no target at all when it serves itself.
  const suiteRun = suite && !input.testRunToken;
  if (suiteRun && suite.servesItself && requestedTarget) {
    return commandFailure(`Browser suite ${suite.id} serves itself: it runs on no target. Run it without --target, or ` +
      "declare its Target in genesis/stack.md.", "vibe64_browser_suite_target_invalid");
  }
  if (suiteRun && suite.target && requestedTarget && requestedTarget !== suite.target) {
    return commandFailure(`Browser suite ${suite.id} runs on its declared test target ${suite.target}, not ` +
      `${requestedTarget}. Change its Target in genesis/stack.md to test elsewhere.`, "vibe64_browser_suite_target_invalid");
  }
  const servesItself = Boolean(suite?.servesItself);
  const targetId = suiteRun ? suite.target : requestedTarget;
  const scopedPreview = suiteRun ? Boolean(suite.target) : Boolean(targetId || input.restorePreview === true);
  if (targetId && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(targetId)) {
    return commandFailure("Choose an exact declared Preview target id.", "vibe64_preview_target_invalid");
  }
  if (servesItself && (normalizeText(requestedEnv.PLAYWRIGHT_BASE_URL) || normalizeText(requestedEnv.PLAYWRIGHT_STORAGE_STATE))) {
    return commandFailure(`Browser suite ${suite.id} serves itself, so it takes no base URL or signed-in state. ` +
      "Remove PLAYWRIGHT_BASE_URL and PLAYWRIGHT_STORAGE_STATE.", "vibe64_browser_suite_target_invalid");
  }
  let baseUrl = "";
  try {
    if (!scopedPreview && !servesItself) {
      const parsed = new URL(normalizeText(requestedEnv.PLAYWRIGHT_BASE_URL));
      if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new Error("Unsupported preview protocol.");
      }
      baseUrl = normalizeText(requestedEnv.PLAYWRIGHT_BASE_URL);
    }
  } catch {
    return commandFailure(
      "Browser testing requires a valid managed HTTP preview URL.",
      "vibe64_managed_playwright_base_url_invalid"
    );
  }
  const browsersPath = path.resolve(normalizeText(requestedEnv.PLAYWRIGHT_BROWSERS_PATH));
  const runtimeRoot = path.resolve(descriptor.runtimeRoot);
  if (
    !normalizeText(requestedEnv.PLAYWRIGHT_BROWSERS_PATH) ||
    !pathInsideOrEqual(runtimeRoot, browsersPath) ||
    path.basename(browsersPath) !== "browsers"
  ) {
    return commandFailure(
      "Browser testing requires a registered Vibe64 browser runtime.",
      "vibe64_managed_playwright_runtime_invalid"
    );
  }
  const browserFiles = await runtimeBrowserFiles(browsersPath);
  if (suite?.driver === "chromedriver" && !browserFiles.chromedriver) {
    return commandFailure(`Browser suite ${suite.id} declares \`- Driver: chromedriver\`, but this computer's browser ` +
      `runtime (${path.dirname(browsersPath)}) has no chromedriver (${browserFiles.driverPath}) for its Chromium ` +
      `(${browserFiles.chromium || "none found"}). Vibe64 downloads no browser or driver while a suite runs, so the suite ` +
      "was not started. Report this to whoever runs this Vibe64 installation: its browser runtime needs a chromedriver " +
      "matching that Chromium.", "vibe64_browser_suite_driver_missing");
  }
  const storageStatePath = normalizeText(requestedEnv.PLAYWRIGHT_STORAGE_STATE);
  if (storageStatePath && !path.isAbsolute(storageStatePath)) {
    return commandFailure(
      "The managed Playwright storage-state path must be absolute.",
      "vibe64_managed_playwright_storage_state_invalid"
    );
  }
  // Only a run's own suite, started by its wrapper with the run's token, gets the list of its app servers.
  const workerTargets = normalizeText(requestedEnv.PLAYWRIGHT_WORKER_TARGETS);
  const workerTargetList = workerTargets
    ? playwrightWorkerTargets(workerTargets, input.testRunToken ? stateDirectory : "")
    : null;
  if (workerTargetList?.error) return workerTargetList.error;
  const request = {
    actor: "daemon",
    allowedRoots: [descriptor.worktreePath],
    args: commandArgs,
    command,
    cwd,
    env: {
      PLAYWRIGHT_BASE_URL: baseUrl,
      PLAYWRIGHT_BROWSERS_PATH: browsersPath,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      VIBE64_MANAGED_PLAYWRIGHT_TEST: "1",
      // What a suite in any language reads, each optional: the address under test by a neutral name and by pytest's
      // (pytest-base-url), the signed-in state, the browsers by the names Selenium, Puppeteer and Karma read, and no
      // driver or browser download by Selenium Manager.
      ...(baseUrl ? { VIBE64_TEST_BASE_URL: baseUrl, PYTEST_BASE_URL: baseUrl } : {}),
      ...(browserFiles.chromium ? { CHROME_BIN: browserFiles.chromium, CHROME_PATH: browserFiles.chromium } : {}),
      ...(browserFiles.chromedriver ? { CHROMEDRIVER_PATH: browserFiles.chromedriver } : {}),
      SE_OFFLINE: "true",
      ...(storageStatePath ? {
        PLAYWRIGHT_STORAGE_STATE: storageStatePath,
        VIBE64_TEST_STORAGE_STATE: storageStatePath
      } : {}),
      ...(workerTargetList ? { PLAYWRIGHT_WORKER_TARGETS: workerTargets, VIBE64_TEST_WORKER_TARGETS: workerTargets } : {}),
      // The target's {port}: JSKIT finds worker i's own environment (its database copy) by it, in the file its
      // browser-test server writes for the servers on {port}+i.
      ...(appPort > 0 ? { PLAYWRIGHT_PORT: String(appPort) } : {})
    },
    envPolicy: "preview",
    execution: {
      controlGenerationId: descriptor.controlGenerationId,
      kind: "browser",
      label: "Browser testing",
      lifecycle: "finite",
      ownerId: descriptor.sessionId,
      parentExecutionId,
      projectSlug: descriptor.project?.slug,
      sessionId: descriptor.sessionId,
      // A host learns the suite's memory by what it runs (the runner, its script and arguments, where), for each count
      // of workers; a run of a test target tests on the target's test database.
      resourceProfile: {
        key: "browser-test",
        environment: input.testRunToken || servesItself ? "test" : "development",
        compatibilityKey: crypto.createHash("sha256").update(JSON.stringify({
          runner,
          args,
          script: scriptText || "",
          directory: path.relative(descriptor.worktreePath, cwd)
        })).digest("hex")
      },
      // A suite with several app servers drives a browser for each: hosts admit it as that many.
      ...(workerTargetList ? { workers: workerTargetList.length } : {})
    },
    maxBuffer: 32 * 1024 * 1024,
    mode: "capture",
    onOutput,
    signal,
    project: descriptor.project,
    purpose: "preview",
    runtimes: declared ? declared.runtimes : ["node26", "playwright", "git"],
    session: {
      sessionId: descriptor.sessionId
    },
    timeout: DEFAULT_PLAYWRIGHT_RUN_TIMEOUT_MS
  };
  // A suite that serves itself starts its own app servers in this unit, on the browser-test database.
  if (servesItself) return runCommand(request, { servesItself: true });
  if (!scopedPreview) return runCommand(request);
  if (requestedEnv.PLAYWRIGHT_BASE_URL || storageStatePath) {
    return commandFailure(
      "--target requires its own managed Preview URL and identity; do not supply an external URL or storage state.",
      "vibe64_preview_target_conflict"
    );
  }
  async function validate() {
    const current = registeredBrowserWorkerForInput(sessionId, input, browserWorkers);
    if (current.error || current.descriptor.token !== descriptor.token ||
        current.descriptor.controlGenerationId !== descriptor.controlGenerationId) {
      throw vibe64Error(
        "The original browser-test command generation has ended. Tests were not run.",
        "vibe64_test_approval_interrupted"
      );
    }
    if (runner === "npm") {
      if ((await readPackageScripts(cwd))[args[1]] !== scriptText) {
        throw vibe64Error(
          "The test script changed while awaiting approval. Run the new command explicitly.",
          "vibe64_test_script_changed"
        );
      }
    }
    if (suite) {
      const latest = await declaredBrowserSuite(descriptor, suite.id, readBrowserSuites);
      if (latest.error || JSON.stringify(latest.suite) !== scriptText) {
        throw vibe64Error(
          "The Browser suite's Stack entry changed while awaiting approval. Run the new command explicitly.",
          "vibe64_test_script_changed"
        );
      }
    }
    return current;
  }
  // The setup is the wrapper that signs the suite in and starts it, not the suite: it has no suite's resource profile.
  const { resourceProfile: _suiteProfile, ...setupExecution } = request.execution;
  const setupArgs = runner === "suite" ? ["suite", ...args]
    : runner === "node" ? ["test", ...args.slice(2)] : ["npm-run", ...args.slice(1)];
  return withTarget(targetId, (testRunToken) => runCommand({
    ...request,
    execution: { ...setupExecution, kind: "control", label: "Browser test setup" },
    command: descriptor.managedNodePath,
    // The setup is a Node wrapper whatever the suite's language.
    runtimes: [...new Set(["node26", ...request.runtimes])],
    args: [
      descriptor.playwrightWrapperPath,
      ...(input.identity ? ["--identity", String(input.identity)] : []),
      ...setupArgs
    ],
    env: {
      ...request.env,
      ...descriptor.env,
      VIBE64_PLAYWRIGHT_TARGET_RUN: testRunToken,
      VIBE64_PLAYWRIGHT_STATE_DIR: stateDirectory,
      PLAYWRIGHT_BASE_URL: "",
      PLAYWRIGHT_STORAGE_STATE: "",
      PLAYWRIGHT_WORKER_TARGETS: ""
    }
  }), validate, suite ? { workers: Number.isSafeInteger(input.workers) && input.workers > 0 ? input.workers : 1 } : {});
}

function projectHasPlaywright(worktreePath = "") {
  try {
    createRequire(path.join(worktreePath, "package.json")).resolve("playwright");
    return true;
  } catch {
    return false;
  }
}

async function startRegisteredBrowserWorker(sessionId = "", input = {}, {
  browserWorkers = new Map(),
  runCommand = runVibe64Command,
  stopExecution = stopVibe64Execution,
  stopOwnedExecutions = stopVibe64OwnedExecutions
} = {}) {
  const registered = registeredBrowserWorkerForInput(sessionId, input, browserWorkers);
  if (registered.error) {
    return registered.error;
  }
  const { cwd, descriptor } = registered;
  if (!descriptor.runtimeRoot && !projectHasPlaywright(descriptor.worktreePath) &&
      !computerPlaywrightModulePath(process.env.PATH)) {
    return commandFailure(PROJECT_PLAYWRIGHT_MISSING_MESSAGE, "vibe64_preview_playwright_missing");
  }
  if (descriptor.startPromise) {
    return descriptor.startPromise;
  }
  const startPromise = (async () => {
    for (const retired of descriptor.retiredDescriptors || []) {
      const retiredResult = await stopRegisteredBrowserWorker(retired, {
        reason: "browser-generation-replaced",
        stopExecution,
        stopOwnedExecutions
      });
      if (retiredResult.ok !== true) {
        return retiredResult;
      }
    }
    descriptor.retiredDescriptors = [];

    const existingStatus = await registeredWorkerStatus(descriptor);
    const existingMetadata = await registeredWorkerMetadata(descriptor);
    if (existingStatus && existingMetadata) {
      descriptor.executionId = existingMetadata.executionId;
      return {
        executionId: descriptor.executionId,
        ok: true,
        value: existingStatus
      };
    }
    if (
      existingMetadata || normalizeText(descriptor.executionId) ||
      await unixCommandSocketIsPresent(descriptor.socketPath) ||
      await fileExists(descriptor.metadataPath)
    ) {
      const drained = await stopRegisteredBrowserWorker(descriptor, {
        reason: "browser-restart",
        skipStartWait: true,
        stopExecution,
        stopOwnedExecutions
      });
      if (drained.ok !== true) {
        return drained;
      }
    }

    await rm(`${descriptor.metadataPath}.failed`, { force: true });
    const result = await runCommand({
      actor: "daemon",
      allowedRoots: [descriptor.worktreePath],
      args: [
        descriptor.workerScriptPath,
        descriptor.socketPath,
        descriptor.metadataPath,
        descriptor.controlSocketPath
      ],
      command: descriptor.managedNodePath,
      cwd,
      env: descriptor.env,
      envPolicy: "preview",
      execution: {
        controlGenerationId: descriptor.controlGenerationId,
        kind: "browser",
        label: "Managed browser",
        lifecycle: "service",
        ownerId: descriptor.sessionId,
        // The session control owns this reusable browser, not its first tool call.
        projectSlug: descriptor.project?.slug,
        sessionId: descriptor.sessionId
      },
      mode: "detached",
      project: descriptor.project,
      purpose: "preview",
      runtimes: ["node26", "playwright"],
      session: {
        sessionId: descriptor.sessionId
      }
    });
    if (result?.ok !== true) {
      return result;
    }
    descriptor.executionId = normalizeText(result.execution?.id);
    if (!descriptor.executionId) {
      return browserCleanupFault(
        "The managed browser started without an execution ownership record."
      );
    }
    let failure = "";
    for (let attempt = 0; attempt < 100 && !failure; attempt += 1) {
      const [status, metadata, startFailure] = await Promise.all([
        registeredWorkerStatus(descriptor),
        registeredWorkerMetadata(descriptor),
        registeredWorkerStartFailure(descriptor)
      ]);
      if (status && metadata?.executionId === descriptor.executionId) {
        return {
          executionId: descriptor.executionId,
          ok: true,
          value: status
        };
      }
      failure = startFailure;
      if (!failure) await delay(100);
    }
    await rm(`${descriptor.metadataPath}.failed`, { force: true });
    const drained = await stopRegisteredBrowserWorker(descriptor, {
      reason: failure ? "browser-start-failed" : "browser-readiness-timeout",
      skipStartWait: true,
      stopExecution,
      stopOwnedExecutions
    });
    if (drained.ok !== true) {
      return drained;
    }
    if (failure) {
      return browserStartFailure(descriptor, failure);
    }
    return commandFailure(
      "The managed browser worker did not become ready.",
      "vibe64_managed_browser_readiness_timeout"
    );
  })();
  descriptor.startPromise = startPromise;
  try {
    return await startPromise;
  } finally {
    if (descriptor.startPromise === startPromise) {
      descriptor.startPromise = null;
    }
  }
}

async function stopRegisteredBrowserWorkerForInput(sessionId = "", input = {}, {
  browserWorkers = new Map(),
  stopExecution = stopVibe64Execution,
  stopOwnedExecutions = stopVibe64OwnedExecutions
} = {}) {
  const normalizedSessionId = normalizeText(sessionId);
  const descriptor = browserWorkers
    .get(normalizedSessionId)
    ?.get(normalizeText(input.browserSocketPath));
  if (!descriptor) {
    return commandFailure(
      "The managed browser is not registered for this assistant session.",
      "vibe64_managed_browser_not_registered"
    );
  }
  return stopRegisteredBrowserWorker(descriptor, {
    reason: "browser-close",
    stopExecution,
    stopOwnedExecutions
  });
}

/**
 * Streams the browser-test output as NDJSON frames, ending with its result. The run is the project's whose control the
 * command came through (`projectSlug`): a session's id is unique only in its project.
 */
async function streamPlaywrightRun({ commandService, input, projectSlug = "", response, sessionId }) {
  const cancellation = new AbortController();
  response.once("close", () => {
    if (!response.writableEnded) cancellation.abort(new Error("Browser-test command was cancelled or disconnected."));
  });
  response.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8"
  });
  const writeFrame = (payload = {}) => {
    if (!response.destroyed && !response.writableEnded) {
      response.write(`${JSON.stringify(payload)}\n`);
    }
  };
  let payload;
  try {
    payload = await commandService.playwrightRun(sessionId, input, {
      projectSlug,
      signal: cancellation.signal,
      onOutput: (chunk) => writeFrame({
        data: Buffer.from(String(chunk || ""), "utf8").toString("base64"),
        type: "output"
      })
    });
  } catch (error) {
    payload = vibe64ErrorResponse(error, {
      fallbackCode: "vibe64_managed_playwright_run_failed",
      fallbackMessage: "Vibe64 browser-test execution failed."
    });
  }
  writeFrame({
    code: normalizeText(payload?.code),
    error: normalizeText(payload?.error || payload?.stderr),
    ...(isRecord(payload?.details?.admission) ? { details: { admission: payload.details.admission } } : {}),
    exitCode: Number.isInteger(payload?.exitCode) ? payload.exitCode : (payload?.ok === false ? 1 : 0),
    ok: payload?.ok !== false,
    timedOut: payload?.timedOut === true,
    type: "result"
  });
  response.end();
}

export {
  readPackageScripts,
  runRegisteredPlaywrightCommand,
  startRegisteredBrowserWorker,
  stopRegisteredBrowserWorker,
  stopRegisteredBrowserWorkerForInput,
  streamPlaywrightRun
};
