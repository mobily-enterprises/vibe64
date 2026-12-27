// The host's browser slots (browserRunSlots.js): how many browser-test runs a host's cores hold at once, the order the
// rest wait in, and the managed browser runner's runs taking them (agentPreviewBrowserTests.js).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentPreviewBrowserTests } from "../../packages/vibe64-terminals/src/server/agentPreviewBrowserTests.js";
import { browserRunsAtOnce, createBrowserRunSlots } from "../../packages/vibe64-terminals/src/server/browserRunSlots.js";

const SOCKET = "/sessions/session-1/browser.sock";

/** Whether `promise` has settled once the work already queued has run. */
async function settled(promise) {
  const pending = Symbol("pending");
  const answer = await Promise.race([promise, new Promise((resolve) => setImmediate(resolve, pending))]);
  return answer !== pending;
}

test("a host runs as many browser runs at once as its cores hold at JSKIT's default workers, never none", () => {
  // Cores -> runs: each run's workers are half the test budget (half the cores), each worker about two threads.
  const table = [[1, 1], [2, 1], [3, 1], [4, 2], [6, 3], [8, 2], [16, 2], [0, 1], [Number.NaN, 1]];
  assert.deepEqual(table.map(([cores]) => [cores, browserRunsAtOnce(cores)]), table);
});

test("on a 4-core host the third browser run waits, saying so, until one ends; the rest follow in order", async () => {
  const slots = createBrowserRunSlots({ atOnce: browserRunsAtOnce(4) });
  const first = await slots.take();
  const second = await slots.take();
  assert.equal(slots.running(), 2);
  const said = [];
  const third = slots.take({ onWait: (line) => said.push(["third", line]) });
  const fourth = slots.take({ onWait: (line) => said.push(["fourth", line]) });
  assert.equal(await settled(third), false, "the third waits while two run");
  assert.deepEqual(said, [
    ["third", "waiting for a browser slot on this host: 2 running (2 at once here)."],
    ["fourth", "waiting for a browser slot on this host: 2 running, 1 waiting ahead of this one (2 at once here)."]
  ]);
  assert.equal(slots.waiting(), 2);

  second();
  const freeThird = await third;
  assert.equal(typeof freeThird, "function", "the first to wait takes the slot that freed");
  assert.equal(await settled(fourth), false, "the fourth still waits: two run again");
  // A run freed twice frees one slot.
  second();
  assert.equal(await settled(fourth), false);
  first();
  const freeFourth = await fourth;
  assert.equal(slots.running(), 2);
  freeThird();
  freeFourth();
  assert.equal(slots.running(), 0);
});

test("a run stopped while it waits leaves the queue, and the next in line takes its turn", async () => {
  const slots = createBrowserRunSlots({ atOnce: 1 });
  const only = await slots.take();
  const stop = new AbortController();
  const stopped = slots.take({ signal: stop.signal });
  const after = slots.take();
  stop.abort();
  assert.equal(await stopped, null);
  assert.equal(slots.waiting(), 1);
  only();
  const freeAfter = await after;
  assert.equal(slots.running(), 1);
  // One already stopped never queues behind a run.
  assert.equal(await slots.take({ signal: AbortSignal.abort() }), null);
  assert.equal(slots.waiting(), 0);
  freeAfter();
  assert.equal(slots.running(), 0);
});

test("a session's browser test waits for the host's browser slot, shown in its output and status, and holds it to its end", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-slots-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(source, { recursive: true });
  const slots = createBrowserRunSlots({ atOnce: 1 });
  const browserTests = createAgentPreviewBrowserTests({
    state: {
      browserTestRuns: new Map(),
      browserWorkers: new Map([["session-1", new Map([[SOCKET, { socketPath: SOCKET, worktreePath: source }]])]])
    },
    workerRegistry: { sessionProjectSlug: () => "shop" },
    launchTarget: { previewTestRunAdmission: () => null },
    publishSessionChanged: async () => {},
    resourceProvider: () => assert.fail("a run without a target asks for no resources"),
    stopManagedExecution: async () => assert.fail("nothing ran to stop"),
    logger: { info() {}, warn() {}, error() {} },
    browserRunSlots: slots
  });
  // Another session's run holds the host's one slot.
  const other = await slots.take();
  const output = [];
  const waiting = browserTests.playwrightRun("session-1", { browserSocketPath: SOCKET }, { onOutput: (text) => output.push(text) });
  assert.equal(await settled(waiting), false, "it waits for the slot");
  assert.deepEqual(output, ["Vibe64 is waiting for a browser slot on this host: 1 running (1 at once here).\n"]);
  assert.equal(browserTests.playwrightStatus("session-1").run.state, "queued");

  // Stopped while it waits: it ends, saying so, its place in the queue gone.
  const { run } = browserTests.playwrightStatus("session-1");
  const cancelled = await browserTests.cancelPlaywrightRun("session-1", run.id);
  assert.equal(cancelled.cancelled, true);
  const ended = await waiting;
  assert.equal(ended.code, "vibe64_managed_playwright_run_cancelled");
  assert.match(ended.error, /stopped while it waited for a browser slot on this host\. Tests were not run\./u);
  assert.equal(slots.waiting(), 0);
  assert.equal(browserTests.playwrightStatus("session-1").run, null);

  // The next run starts once the slot frees, and frees it as it ends (here at once: this browser has no runtime).
  const next = browserTests.playwrightRun("session-1", { browserSocketPath: SOCKET });
  assert.equal(await settled(next), false);
  other();
  const result = await next;
  assert.equal(result.ok, false, "it ran, and failed on its own (this browser has no runtime)");
  assert.doesNotMatch(String(result.error), /browser slot/u);
  assert.equal(slots.running(), 0);
});
