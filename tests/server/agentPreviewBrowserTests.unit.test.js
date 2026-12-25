import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentPreviewBrowserTests } from "../../packages/vibe64-terminals/src/server/agentPreviewBrowserTests.js";
import { sessionTempPath } from "../../packages/vibe64-core/src/server/sessionSourcePath.js";

const SOCKET = "/sessions/session-1/browser.sock";

/**
 * Browser test state with session-1's browser registered, its source `<root>/sessions/active/session-1/source` (made),
 * as the editor registers it.
 */
async function registeredSession(root) {
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(source, { recursive: true });
  const state = {
    browserTestRuns: new Map(),
    browserWorkers: new Map([["session-1", new Map([[SOCKET, { socketPath: SOCKET, worktreePath: source }]])]])
  };
  return { source, state };
}

/** A logger that keeps what it is told: each level its own list of [fields, message]. */
function quietLogger() {
  const said = { info: [], warn: [], error: [] };
  return Object.assign({ said }, Object.fromEntries(Object.keys(said).map((level) => [level, (fields, message) => {
    said[level].push([fields, message]);
  }])));
}

test("a browser test whose own directory cannot be made still ends: a cancel waiting for it settles and the session is told", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const published = [];
  const { state } = await registeredSession(root);
  const browserTests = createAgentPreviewBrowserTests({
    state,
    workerRegistry: { sessionProjectSlug: () => "shop" },
    launchTarget: { previewTestRunAdmission: () => null },
    publishSessionChanged: async (sessionId, options) => {
      published.push([sessionId, options]);
    },
    resourceProvider: () => assert.fail("a run that never started asks for no resources"),
    stopManagedExecution: async () => assert.fail("a run that never started has nothing to stop"),
    logger: quietLogger()
  });

  // The run's directory is made in the temporary folder, which here does not exist; the run reads it as it starts.
  const temporaryFolder = process.env.TMPDIR;
  process.env.TMPDIR = path.join(root, "missing");
  let running;
  try {
    running = browserTests.playwrightRun("session-1", { targetId: "test-app", browserSocketPath: SOCKET });
  } finally {
    if (temporaryFolder === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporaryFolder;
  }
  // Status already lists the run, so it can be cancelled before its directory fails.
  const { run } = browserTests.playwrightStatus("session-1");
  const cancelled = browserTests.cancelPlaywrightRun("session-1", run.id);

  const failed = await running;
  assert.equal(failed.code, "vibe64_managed_playwright_run_failed");
  assert.match(failed.error, /could not make the browser test's own directory/u);
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), 2000);
  });
  const outcome = await Promise.race([cancelled.then(() => "settled"), bound]);
  clearTimeout(timer);
  assert.equal(outcome, "settled", "the cancel waits for a run that has already ended");
  assert.equal(browserTests.playwrightStatus("session-1").run, null);
  assert.deepEqual(published, [["session-1", { projectSlug: "shop" }]]);
});

test("a browser test whose own directory is made but cannot take its mode leaves no directory behind", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const temporary = path.join(root, "tmp");
  await mkdir(temporary);
  const { source, state } = await registeredSession(root);
  const browserTests = createAgentPreviewBrowserTests({
    state,
    workerRegistry: { sessionProjectSlug: () => "shop" },
    launchTarget: { previewTestRunAdmission: () => null },
    publishSessionChanged: async () => {},
    resourceProvider: () => assert.fail("a run that never started asks for no resources"),
    stopManagedExecution: async () => assert.fail("a run that never started has nothing to stop"),
    logger: quietLogger()
  });
  // A filesystem that refuses modes: the run's directory is made, and its chmod fails (EPERM).
  const chmod = fsPromises.chmod;
  const refused = t.mock.method(fsPromises, "chmod", async (target, mode) => {
    if (path.basename(String(target)).startsWith("vibe64-playwright-run-") && mode === 0o770) {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    }
    return chmod(target, mode);
  });
  syncBuiltinESMExports();
  t.after(() => { refused.mock.restore(); syncBuiltinESMExports(); });

  const temporaryFolder = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  let running;
  let sessionTemp;
  try {
    running = browserTests.playwrightRun("session-1", { targetId: "test-app", browserSocketPath: SOCKET });
    sessionTemp = sessionTempPath(source);
  } finally {
    if (temporaryFolder === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporaryFolder;
  }
  const failed = await running;
  assert.match(failed.error, /could not make the browser test's own directory: operation not permitted/u);
  assert.deepEqual(await readdir(sessionTemp), [], "the run's directory is removed as any run's is");
  assert.equal(browserTests.playwrightStatus("session-1").run, null);
});

/**
 * Makes the removal of every run's directory fail (EBUSY), and the chmod of its mode too when `chmodFails`, for this test
 * only: anything else is removed and changed as usual.
 */
function refuseRunDirectoryRemoval(t, { chmodFails = false } = {}) {
  const isRunDirectory = (target) => path.basename(String(target)).startsWith("vibe64-playwright-run-");
  const { rm: removeEntry, chmod } = fsPromises;
  const removals = t.mock.method(fsPromises, "rm", async (target, options) => {
    if (isRunDirectory(target)) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    return removeEntry(target, options);
  });
  const modes = t.mock.method(fsPromises, "chmod", async (target, mode) => {
    if (chmodFails && isRunDirectory(target) && mode === 0o770) {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    }
    return chmod(target, mode);
  });
  syncBuiltinESMExports();
  t.after(() => { removals.mock.restore(); modes.mock.restore(); syncBuiltinESMExports(); });
}

/** A run of the session's browser tests with TMPDIR at `temporary`, as it starts (the directory is made then). */
function startRun(browserTests, temporary) {
  const temporaryFolder = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  try {
    return browserTests.playwrightRun("session-1", { targetId: "test-app", browserSocketPath: SOCKET });
  } finally {
    if (temporaryFolder === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporaryFolder;
  }
}

/** Whether `promise` settles within two seconds. */
async function settlesSoon(promise) {
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), 2000);
  });
  const outcome = await Promise.race([Promise.resolve(promise).then(() => "settled", () => "settled"), bound]);
  clearTimeout(timer);
  return outcome === "settled";
}

// What each run answers: one whose directory fails its mode never starts; one that ran finds the session's browser
// registered (its directory is made in that session's folder, 800d6daca) but named with no runtime, so its command is
// refused as not the registered runtime's.
for (const { name, chmodFails, code } of [
  { name: "whose directory cannot take its mode", chmodFails: true, code: "vibe64_managed_playwright_run_failed" },
  { name: "that ran", chmodFails: false, code: "vibe64_managed_browser_runtime_invalid" }
]) {
  test(`a browser test ${name} still ends when its directory cannot be removed: logged, unlisted, and the next run starts`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const temporary = path.join(root, "tmp");
    await mkdir(temporary);
    const logger = quietLogger();
    const { state } = await registeredSession(root);
    const browserTests = createAgentPreviewBrowserTests({
      state,
      workerRegistry: { sessionProjectSlug: () => "shop" },
      launchTarget: { previewTestRunAdmission: () => null },
      publishSessionChanged: async () => {},
      resourceProvider: () => assert.fail("a run that never started asks for no resources"),
      stopManagedExecution: async () => assert.fail("a run that never started has nothing to stop"),
      logger
    });
    refuseRunDirectoryRemoval(t, { chmodFails });

    const running = startRun(browserTests, temporary);
    const { run } = browserTests.playwrightStatus("session-1");
    const cancelled = browserTests.cancelPlaywrightRun("session-1", run.id);
    const failed = await running;
    assert.equal(failed.ok, false, "the run answers its own failure, never the removal's");
    assert.equal(failed.code, code);
    if (chmodFails) assert.match(failed.error, /could not make the browser test's own directory: operation not permitted/u);
    else assert.doesNotMatch(String(failed.error), /resource busy or locked/u, "never the removal's error");
    assert.equal(await settlesSoon(cancelled), true, "a cancel waiting for the run settles");
    assert.equal(browserTests.playwrightStatus("session-1").run, null, "the run leaves the list");
    const [[fields]] = logger.said.warn;
    assert.equal(fields.event, "vibe64.agent_preview.browser_test_directory_kept");
    assert.match(String(fields.error), /resource busy or locked/u);

    const next = await startRun(browserTests, temporary);
    assert.equal(next.ok, false, "the next run starts, and fails on its own (this test starts no worker)");
    assert.equal(next.code, code, "the session's next browser test is not refused as busy");
    assert.doesNotMatch(String(next.error), /still owns this session|resource busy or locked/u);
  });
}

test("a browser test's own directory, which holds its Preview sign-in states, is in its session's temporary folder, never the workspace's", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const temporary = path.join(root, "tmp");
  await mkdir(temporary);
  const { source, state } = await registeredSession(root);
  const browserTests = createAgentPreviewBrowserTests({
    state,
    workerRegistry: { sessionProjectSlug: () => "shop" },
    launchTarget: { previewTestRunAdmission: () => null },
    publishSessionChanged: async () => {},
    resourceProvider: () => assert.fail("a run its browser check refuses asks for no resources"),
    stopManagedExecution: async () => assert.fail("a run its browser check refuses has nothing to stop"),
    logger: quietLogger()
  });
  // Where the run makes its directory, seen as it takes its mode.
  const made = [];
  const chmod = fsPromises.chmod;
  const modes = t.mock.method(fsPromises, "chmod", async (target, mode) => {
    if (path.basename(String(target)).startsWith("vibe64-playwright-run-")) made.push(String(target));
    return chmod(target, mode);
  });
  syncBuiltinESMExports();
  t.after(() => { modes.mock.restore(); syncBuiltinESMExports(); });

  const temporaryFolder = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  let running;
  let sessionTemp;
  try {
    running = browserTests.playwrightRun("session-1", { targetId: "test-app", browserSocketPath: SOCKET });
    sessionTemp = sessionTempPath(source);
  } finally {
    if (temporaryFolder === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporaryFolder;
  }
  await running;
  assert.equal(made.length, 1, "the run made its own directory");
  assert.equal(path.dirname(made[0]), sessionTemp, "in the session's own temporary folder");
  assert.deepEqual(await readdir(temporary), [path.basename(sessionTemp)],
    "nothing of the run's is listed in the workspace's temporary folder beside the sessions' own");
});

test("a browser test whose browser is not registered makes no directory in the workspace's temporary folder", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const temporary = path.join(root, "tmp");
  await mkdir(temporary);
  const browserTests = createAgentPreviewBrowserTests({
    state: { browserTestRuns: new Map(), browserWorkers: new Map() },
    workerRegistry: { sessionProjectSlug: () => "shop" },
    launchTarget: { previewTestRunAdmission: () => null },
    publishSessionChanged: async () => {},
    resourceProvider: () => assert.fail("a run that never started asks for no resources"),
    stopManagedExecution: async () => assert.fail("a run that never started has nothing to stop"),
    logger: quietLogger()
  });
  const failed = await startRun(browserTests, temporary);
  assert.equal(failed.code, "vibe64_managed_playwright_run_failed");
  assert.deepEqual(await readdir(temporary), []);
});

test("a browser test makes its directory only in its own project's session, never in another project's session of the same id", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const temporary = path.join(root, "tmp");
  await mkdir(temporary);
  const { state } = await registeredSession(root);
  // session-1's browser at SOCKET is blog's session-1; the run is shop's session-1.
  state.browserWorkers.get("session-1").get(SOCKET).project = { slug: "blog" };
  const browserTests = createAgentPreviewBrowserTests({
    state,
    workerRegistry: { sessionProjectSlug: () => "shop" },
    launchTarget: { previewTestRunAdmission: () => null },
    publishSessionChanged: async () => {},
    resourceProvider: () => assert.fail("a run that never started asks for no resources"),
    stopManagedExecution: async () => assert.fail("a run that never started has nothing to stop"),
    logger: quietLogger()
  });
  const failed = await startRun(browserTests, temporary);
  assert.equal(failed.code, "vibe64_managed_playwright_run_failed");
  assert.match(failed.error, /this session's browser is not registered/u);
  assert.deepEqual(await readdir(temporary), [], "no folder, blog's session-1's included, gets shop's run's directory");
});
