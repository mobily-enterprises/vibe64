// Colleague's MCP watches: wait_for_events's wait for a connection's next events ends when its tool call is cancelled;
// a watch source that publishes no change event is read again on Colleague's poll; a studio source is watched without
// a project; and a watch's readings run one at a time, its first one included.

import assert from "node:assert/strict";
import test from "node:test";
import { createMcpWatches } from "../../packages/vibe64-colleague/src/server/mcp/mcpWatches.js";
import { createWatchReading } from "../../packages/vibe64-colleague/src/server/watchReading.js";
import { createWatchSources } from "../../packages/vibe64-colleague/src/server/watchSources.js";

const watches = createMcpWatches({
  watchReading: { readsEvent: () => false },
  watchSources: {},
  events: { register() {} },
  personContext: async () => ({}),
  logger: { warn() {} }
});

const newConnection = () => ({ events: [], waiters: [], watchIds: new Set(), notify: async () => {} });
const ACCESS = { kind: "grant", id: "g1", person: { username: "ana" } };
/** Lets every reading the fake clock started run to its end. */
async function settle() {
  for (let round = 0; round < 10; round += 1) await new Promise(resolve => setImmediate(resolve));
}

/** MCP watches over Colleague's real watch reading, with `sources` registered and the change events in the test's hands. */
function mcpWatchesOf(sources) {
  const watchSources = createWatchSources();
  for (const source of sources) watchSources.register(source);
  let subscriber = null;
  const mcp = createMcpWatches({
    watchReading: createWatchReading({ actions: {}, watchSources }),
    watchSources: { list: () => watchSources.list() },
    events: { register(handler) { subscriber = handler; } },
    personContext: async access => ({ access }),
    logger: { warn() {} }
  });
  return {
    mcp,
    publish(event) {
      if (subscriber.matches(event)) subscriber.handle(event);
    }
  };
}

function releaseSource({ entity = "", read }) {
  return {
    id: "release",
    label: "Release",
    description: "A project's latest release.",
    input: { projectSlug: "The exact project slug." },
    conditions: { live: "The latest release is published.", changed: "Anything about it changed." },
    ...(entity ? { entity } : {}),
    read
  };
}

const releaseReading = status => ({ fingerprint: status, summary: `The release is ${status}.`, conditionsMet: status === "succeeded" ? ["live"] : [] });

test("a wait for events ends with none once its call is cancelled, before or while it waits", async () => {
  const connection = { events: [], waiters: [], watchIds: new Set() };
  // wait_for_events's longest wait: a call cancelled already must not hold it.
  assert.deepEqual(await watches.next(connection, { timeoutMs: 600_000, signal: AbortSignal.abort() }), []);
  assert.deepEqual(connection.waiters, []);
  const controller = new AbortController();
  const waiting = watches.next(connection, { timeoutMs: 600_000, signal: controller.signal });
  controller.abort();
  assert.deepEqual(await waiting, []);
  assert.deepEqual(connection.waiters, []);
});

// A source with no entity (public's publication) is never woken by a change event: the MCP door reads it again on
// Colleague's own poll, as Colleague's worker does, or its watch would never report.
test("a watch on a source that publishes no change event reads again on Colleague's poll and reports the change", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const release = { status: "running" };
  const reads = [];
  const { mcp } = mcpWatchesOf([releaseSource({
    read: async ({ projectSlug }) => {
      reads.push(projectSlug);
      return releaseReading(release.status);
    }
  })]);
  const connection = newConnection();
  const watch = await mcp.create(connection, ACCESS, { projectSlug: "shop", source: "release", condition: "live" });
  assert.deepEqual(reads, ["shop"]);
  assert.equal(watch.active, true);

  release.status = "succeeded";
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(reads.length, 1, "nothing reads again before the poll");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(reads.length, 2);
  assert.equal(connection.events.length, 1);
  assert.equal(connection.events[0].type, "vibe64.watch");
  assert.equal(connection.events[0].reason, "live");
  assert.equal(connection.events[0].summary, "The release is succeeded.");
  assert.deepEqual(mcp.list(connection), [], "a once watch ends with its report");

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(reads.length, 2, "an ended watch is not polled");
});

// A studio source (scope "studio") takes no projectSlug: the MCP door must not add one to its input, nor require one.
test("a studio watch source is watched with its own input and no project", async () => {
  const inputs = [];
  const { mcp } = mcpWatchesOf([{
    id: "machine",
    label: "Machine",
    description: "A machine request.",
    scope: "studio",
    input: { requestId: "The request's ID." },
    conditions: { done: "The request is done." },
    read: async input => {
      inputs.push(input);
      return { fingerprint: "done", summary: "The request is done.", conditionsMet: ["done"] };
    }
  }]);
  const connection = newConnection();
  const watch = await mcp.create(connection, ACCESS, { source: "machine", input: { requestId: "r1" }, condition: "done" });
  assert.deepEqual(inputs, [{ requestId: "r1" }]);
  assert.equal(watch.source, "machine");
  assert.equal(connection.events.length, 1, "a condition that already holds reports at once");
  assert.equal(connection.events[0].reason, "done");
  assert.equal(Object.hasOwn(connection.events[0], "projectSlug"), false, "a studio watch names no project");

  // Everything else still names its project.
  await assert.rejects(mcp.create(connection, ACCESS, { sessionId: "s1", condition: "reply" }), { statusCode: 422, message: /projectSlug/u });
});

// The first reading is the watch's reading like any other: an event during it waits for it, so readings never overlap.
test("an event during a new watch's first reading waits for it: one reading at a time", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reading = 0;
  let active = 0;
  let mostAtOnce = 0;
  let finishFirst = null;
  const { mcp, publish } = mcpWatchesOf([releaseSource({
    entity: "release",
    read: async () => {
      reading += 1;
      active += 1;
      mostAtOnce = Math.max(mostAtOnce, active);
      if (reading === 1) await new Promise(resolve => { finishFirst = resolve; });
      active -= 1;
      return releaseReading(reading === 1 ? "running" : "succeeded");
    }
  })]);
  const connection = newConnection();
  const created = mcp.create(connection, ACCESS, { projectSlug: "shop", source: "release", condition: "live" });
  await settle();
  assert.equal(reading, 1);

  publish({ type: "entity.changed", source: "app", entity: "release", entityId: "shop", realtime: { payload: { projectSlug: "shop" } } });
  t.mock.timers.tick(250);
  await settle();
  assert.equal(reading, 1, "the event's reading waits for the first one");

  finishFirst();
  const watch = await created;
  await settle();
  assert.equal(watch.condition, "live");
  assert.equal(reading, 2);
  assert.equal(mostAtOnce, 1);
  assert.equal(connection.events.length, 1);
  assert.equal(connection.events[0].reason, "live");
  assert.deepEqual(mcp.list(connection), []);
});

test("a watch that names too little, or a chat condition that does not exist, is refused before anything is read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [];
  const { mcp } = mcpWatchesOf([releaseSource({ read: async ({ projectSlug }) => { reads.push(projectSlug); return releaseReading("running"); } })]);
  t.after(() => mcp.close());
  const connection = newConnection();
  const refused = (args, message) => assert.rejects(mcp.create(connection, ACCESS, args), { statusCode: 422, code: "vibe64_colleague_mcp_watch", message });
  await refused({ condition: "reply", sessionId: "s1" }, /^Name the watch's project \(projectSlug\)/u);
  await refused({ source: "release", condition: "live" }, /^Name the watch's project \(projectSlug\)/u);
  await refused({ projectSlug: "shop", condition: "save" }, /^A save watch names its session \(sessionId\)\./u);
  await refused({ projectSlug: "shop", condition: "reply" }, /^A chat's watch names its session \(sessionId\)\./u);
  await refused({ projectSlug: "shop", sessionId: "s1", condition: "applause" }, /^A chat's watch reports reply, question, finished, failure or save\./u);
  await refused({ projectSlug: "shop", sessionId: "s1", condition: "" }, /^A chat's watch reports reply, question, finished, failure or save\./u);
  // Only the chat conditions the door names count, never a property every object has.
  for (const condition of ["constructor", "toString", "__proto__"]) {
    await refused({ projectSlug: "shop", sessionId: "s1", condition }, /^A chat's watch reports reply, question, finished, failure or save\./u);
  }
  assert.deepEqual(reads, []);
  assert.equal(connection.watchIds.size, 0);
  assert.deepEqual(mcp.list(connection), []);
});

test("a connection keeps at most 32 watches, and ending one makes room", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { mcp } = mcpWatchesOf([releaseSource({ read: async () => releaseReading("running") })]);
  t.after(() => mcp.close());
  const connection = newConnection();
  const watch = () => mcp.create(connection, ACCESS, { projectSlug: "shop", source: "release", condition: "live", once: false });
  const first = await watch();
  for (let index = 1; index < 32; index += 1) await watch();
  assert.equal(mcp.list(connection).length, 32);
  await assert.rejects(watch(), { statusCode: 409, code: "vibe64_colleague_mcp_watch", message: "End a watch first (unwatch): a connection keeps at most 32." });
  assert.equal(mcp.list(connection).length, 32);
  const other = newConnection();
  await mcp.create(other, ACCESS, { projectSlug: "shop", source: "release", condition: "live", once: false });
  assert.equal(mcp.list(other).length, 1, "the limit is each connection's own");
  assert.equal(mcp.cancel(connection, first.watchId), true);
  await watch();
  assert.equal(mcp.list(connection).length, 32);
});

test("only the connection that made a watch can end it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { mcp } = mcpWatchesOf([releaseSource({ read: async () => releaseReading("running") })]);
  t.after(() => mcp.close());
  const mine = newConnection();
  const theirs = newConnection();
  const own = await mcp.create(mine, ACCESS, { projectSlug: "shop", source: "release", condition: "live" });
  assert.equal(mcp.cancel(theirs, own.watchId), false, "another connection cannot end it");
  assert.equal(mcp.cancel(mine, "w_unknown"), false);
  assert.deepEqual(mcp.list(mine).map(item => item.watchId), [own.watchId]);
  assert.equal(mine.watchIds.has(own.watchId), true);
  assert.equal(mcp.cancel(mine, own.watchId), true);
  assert.deepEqual(mcp.list(mine), []);
  assert.equal(mcp.cancel(mine, own.watchId), false, "an ended watch is gone");
});
