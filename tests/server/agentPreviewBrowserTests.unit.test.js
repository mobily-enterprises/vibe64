import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentPreviewBrowserTests } from "../../packages/vibe64-terminals/src/server/agentPreviewBrowserTests.js";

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
  const browserTests = createAgentPreviewBrowserTests({
    state: { browserTestRuns: new Map(), browserWorkers: new Map() },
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
    running = browserTests.playwrightRun("session-1", { targetId: "test-app" });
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
  const browserTests = createAgentPreviewBrowserTests({
    state: { browserTestRuns: new Map(), browserWorkers: new Map() },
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
  try {
    running = browserTests.playwrightRun("session-1", { targetId: "test-app" });
  } finally {
    if (temporaryFolder === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporaryFolder;
  }
  const failed = await running;
  assert.match(failed.error, /could not make the browser test's own directory: operation not permitted/u);
  assert.deepEqual(await readdir(temporary), [], "the run's directory is removed as any run's is");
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
    return browserTests.playwrightRun("session-1", { targetId: "test-app" });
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

// What each run answers: one whose directory fails its mode never starts; one that ran has no browser worker here.
for (const { name, chmodFails, code } of [
  { name: "whose directory cannot take its mode", chmodFails: true, code: "vibe64_managed_playwright_run_failed" },
  { name: "that ran", chmodFails: false, code: "vibe64_managed_browser_not_registered" }
]) {
  test(`a browser test ${name} still ends when its directory cannot be removed: logged, unlisted, and the next run starts`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-tests-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const temporary = path.join(root, "tmp");
    await mkdir(temporary);
    const logger = quietLogger();
    const browserTests = createAgentPreviewBrowserTests({
      state: { browserTestRuns: new Map(), browserWorkers: new Map() },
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
