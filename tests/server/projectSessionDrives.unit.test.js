import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { currentProjectScopeKey, runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { createAiTaskRunner } from "../../packages/vibe64-ai-tasks/src/server/aiTaskRunner.js";
import {
  connectedSyncRunning,
  startConnectedSync,
  stopConnectedSync
} from "../../packages/vibe64-project/src/server/connectedAdapters/sync.js";

// 24 Dec 2026 (security pass, D13): one editor serves every project, and a session's id is unique only within its
// project. An AI task drive and a connected-sync watcher kept by session id alone let one project's session join or
// stop another project's session of the same id.
const inA = (operation) => runWithProjectRequestContext({ slug: "project-a" }, operation);
const inB = (operation) => runWithProjectRequestContext({ slug: "project-b" }, operation);
const SESSION = "2026-12-24_10-00-00";

test("AI tasks: a wake in one project runs its own drive while another project's session of the same id drives", async () => {
  const listed = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let aListing;
  const aListed = new Promise((resolve) => { aListing = resolve; });
  const store = {
    async listSessionConversations(sessionId) {
      const project = currentProjectScopeKey();
      listed.push(`${project}|${sessionId}`);
      if (project === "project:project-a" && listed.length === 1) {
        aListing();
        await gate;
      }
      return [];
    }
  };
  const runner = createAiTaskRunner({
    kinds: {},
    logger: { warn() {}, info() {}, error() {} },
    project: { createRuntimeWithoutSource: async () => ({ store }) },
    publishSessionChanged: async () => {},
    terminals: {},
    present: (record) => record
  });
  try {
    const a = inA(() => runner.wake(SESSION));
    await aListed;
    const b = inB(() => runner.wake(SESSION));
    release();
    await Promise.all([a, b]);
    assert.ok(listed.includes(`project:project-b|${SESSION}`), `project B's wake read its own tasks: ${listed.join(", ")}`);
  } finally {
    release();
    runner.close();
  }
});

test("connected sync: one project's session start and close leave another project's watcher of the same id alone", async (t) => {
  const roots = await Promise.all(["a", "b"].map((name) => mkdtemp(path.join(tmpdir(), `vibe64-sync-${name}-`))));
  t.after(async () => {
    await inA(() => stopConnectedSync(SESSION));
    await inB(() => stopConnectedSync(SESSION));
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });
  const start = (root) => startConnectedSync({
    sessionId: SESSION,
    sessionSourceRoot: root,
    watched: async () => new Map([[root, "https://github.com/example/lib"]]),
    sync: async () => 0,
    reapply: async () => {}
  });
  const a = await inA(() => start(roots[0]));
  const b = await inB(() => start(roots[1]));
  assert.equal(a.closed, false, "project B's start left project A's watcher running");
  await inA(() => stopConnectedSync(SESSION));
  assert.equal(a.closed, true);
  assert.equal(b.closed, false, "project A's close left project B's watcher running");
  assert.equal(await inB(() => connectedSyncRunning(SESSION)), true);
  assert.equal(await inA(() => connectedSyncRunning(SESSION)), false);
});
