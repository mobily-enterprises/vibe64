import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { currentProjectRequestContext, currentProjectScopeKey, runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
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
// The project a server names as ProjectService.currentProjectSlug() does: the request's, else the one it holds ("" when
// it serves every project).
const projectNamed = (held = "") => () => String(currentProjectRequestContext()?.slug || held);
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
    project: { createRuntimeWithoutSource: async () => ({ store }), currentProjectSlug: projectNamed() },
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

// 25 Dec 2026: a server that holds one project keys a wake from outside any request (a turn
// that ended on its own, a timer) under that project, as its requests are; keyed "global", both ran a drive at once and
// a task's check (Save, Update, workspace preparation) ran twice.
test("AI tasks: a wake from outside any request joins the drive a request of the server's own project began", async () => {
  const listed = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let listing;
  const firstListed = new Promise((resolve) => { listing = resolve; });
  const store = {
    async listSessionConversations(sessionId) {
      listed.push(sessionId);
      if (listed.length === 1) {
        listing();
        await gate;
      }
      return [];
    }
  };
  const runner = createAiTaskRunner({
    kinds: {},
    logger: { warn() {}, info() {}, error() {} },
    project: { createRuntimeWithoutSource: async () => ({ store }), currentProjectSlug: projectNamed("project-a") },
    publishSessionChanged: async () => {},
    terminals: {},
    present: (record) => record
  });
  try {
    let requested;
    await inA(async () => { requested = runner.wake(SESSION); });
    await firstListed;
    // The outside wake asks the running drive to go again and waits for it: the same drive, not a second one.
    const outside = runner.wake(SESSION);
    assert.equal(outside, requested, "the outside wake began a second drive of the same session");
    release();
    await Promise.all([requested, outside]);
    assert.equal(listed.length, 2, "the drive read the tasks again for the outside wake");
  } finally {
    release();
    runner.close();
  }
});

test("AI tasks: a server that serves every project refuses a wake that names none, and reads nothing", async () => {
  const listed = [];
  const warnings = [];
  const runner = createAiTaskRunner({
    kinds: {},
    logger: { warn(entry) { warnings.push(entry); }, info() {}, error() {} },
    project: {
      createRuntimeWithoutSource: async () => ({ store: { async listSessionConversations(id) { listed.push(id); return []; } } }),
      currentProjectSlug: projectNamed()
    },
    publishSessionChanged: async () => {},
    terminals: {},
    present: (record) => record
  });
  try {
    await runner.wake(SESSION);
    assert.deepEqual(listed, []);
    assert.equal(warnings.length, 1);
    await inA(() => runner.wake(SESSION));
    assert.deepEqual(listed, [SESSION]);
  } finally {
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
