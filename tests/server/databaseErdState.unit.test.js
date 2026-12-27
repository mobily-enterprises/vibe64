import assert from "node:assert/strict";
import test from "node:test";
import { actorKey, readErdLayout, readWorkspace, recordQueryHistory, saveErdLayout, saveSnippet } from "../../packages/vibe64-database-tools/src/server/sessionState.js";
import { createService } from "../../packages/vibe64-database-tools/src/server/service.js";
import { createDatabaseLayoutChangedPublisher } from "../../packages/vibe64-database-tools/src/server/events.js";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { dataOverviewSchema } from "../fixtures/dataOverviewSchema.js";
import { inspectErdLayout } from "../../packages/vibe64-database-tools/src/server/erdLayout.js";
import * as erdModel from "../../packages/vibe64-database-tools/src/shared/erdModel.js";

function stateStore() {
  const records = new Map();
  return {
    records,
    async readArtifact(session, path) { return records.get(`${session}:${path}`) || ""; },
    async writeJsonArtifact(session, path, value) { records.set(`${session}:${path}`, JSON.stringify(value)); }
  };
}
test("ERD positions, views, groups, pins and focus are shared across users, not sessions", async () => {
  const store = stateStore();
  const diagram = {
    nodes: [{ table: "public.orders", x: 240, y: 160, pinned: true, expanded: true, group: "sales" }],
    groups: [{ id: "sales", name: "Sales" }], columnMode: "all", focusTable: "public.orders", activeGroup: "sales",
    viewport: { x: -25, y: 15, zoom: 0.7 }
  };
  const saved = await saveErdLayout(store, "session", { ...diagram, views: [{ ...diagram, id: "overview", name: "Sales overview" }] });
  assert.deepEqual(await readErdLayout(store, "session"), saved);
  assert.equal(saved.nodes[0].pinned, true);
  assert.equal(saved.views[0].nodes[0].expanded, true);
  assert.equal(saved.views[0].groups[0].name, "Sales");
  assert.equal(saved.views[0].viewport.zoom, 0.7);
  assert.equal(saved.viewport, undefined, "the camera is each viewer's own: the shared layout keeps none");
  assert.equal(saved.revision, 1);
  assert.equal((await readErdLayout(store, "other-session")).nodes.length, 0);
});
test("ERD normalization bounds stored fields and uses keys mode for an empty workspace", async () => {
  const store = stateStore();
  assert.equal((await readErdLayout(store, "session")).columnMode, "keys");
  const saved = await saveErdLayout(store, "session", { nodes: [{ table: "t", x: Infinity, y: -Infinity }], views: [{ id: "a", name: "a", viewport: { zoom: 100 } }], columnMode: "invalid" });
  assert.equal(saved.nodes[0].x, 0);
  assert.equal(saved.nodes[0].y, 0);
  assert.equal(saved.views[0].viewport.zoom, 1.8);
  assert.equal(saved.columnMode, "keys");
  const longGroup = `erd-auto:${"schema_name.".repeat(10)}table`;
  assert.equal((await saveErdLayout(store, "session", { activeGroup: longGroup })).activeGroup, longGroup);
  await assert.rejects(saveErdLayout(store, "session", { nodes: Array.from({ length: 2001 }, () => ({ table: "t" })) }), { code: "vibe64_database_erd_layout_too_many_nodes" });
});

test("reading the ERD layout only reads the shared artifact and never writes", async () => {
  const store = stateStore();
  const alice = { username: "alice" };
  const bob = { username: "bob" };
  await store.writeJsonArtifact("session", `database/erd-layout-${actorKey(alice)}.json`, { nodes: [{ table: "orders", x: 100, y: 200 }] });
  let writes = 0;
  const write = store.writeJsonArtifact;
  store.writeJsonArtifact = async (...args) => { writes += 1; return write(...args); };
  const layout = await readErdLayout(store, "session");
  assert.deepEqual(layout.nodes, []);
  assert.equal(layout.revision, 0);
  assert.equal(writes, 0, "a per-user file is not promoted on read");
  await saveSnippet(store, "session", alice, { name: "Private SQL", sql: "SELECT 1" });
  assert.equal((await readWorkspace(store, "session", bob)).snippets.length, 0);
});

// A damaged layout holds a person's table positions, so it is refused rather than reset, and the refusal says how to
// start over; a save never writes over it.
test("a damaged ERD layout is refused with how to start over, and a save never replaces it", async () => {
  const store = stateStore();
  const damaged = "{\"nodes\": [{\"table\": \"public.orders\", \"x\": 24";
  store.records.set("session:database/erd-layout.json", damaged);
  const refusal = {
    code: "vibe64_database_session_state_invalid",
    message: "The database ERD layout is damaged and could not be read. Delete the session's database/erd-layout.json to start the layout over."
  };
  await assert.rejects(readErdLayout(store, "session"), refusal);
  await assert.rejects(saveErdLayout(store, "session", { nodes: [] }), refusal);
  assert.equal(store.records.get("session:database/erd-layout.json"), damaged);
});

// Every query rewrites a person's workspace file and every state read returns it whole, so its size has a bound
// whatever SQL is pasted: the newest history entries that fit, and saved queries refused past their own bound.
test("a person's database workspace stays within its bound however large the SQL they run or save", async () => {
  // History keeps its newest statements while their SQL fits 1 MiB; a saved query holds at most 512 KiB, the most a
  // statement may be to run, and all of a person's saved queries at most 4 MiB.
  const MiB = 1024 * 1024;
  const store = stateStore();
  const alice = { username: "alice" };
  const workspaceBytes = () => Buffer.byteLength(store.records.get(`session:database/workspace-${actorKey(alice)}.json`) || "");
  const large = (label) => `SELECT '${label}${"x".repeat(400 * 1024)}'`;
  for (const label of ["q0", "q1", "q2", "q3", "q4"]) {
    await recordQueryHistory(store, "session", alice, { sql: large(label) });
  }
  await recordQueryHistory(store, "session", alice, { sql: "SELECT 1" });
  const { history } = await readWorkspace(store, "session", alice);
  assert.deepEqual(history.map((entry) => entry.sql), ["SELECT 1", large("q4"), large("q3")], "the newest entries keep their whole SQL");
  // One statement larger than the whole bound is still kept, alone, as the newest entry.
  await recordQueryHistory(store, "session", alice, { sql: `SELECT '${"y".repeat(MiB)}'` });
  assert.equal((await readWorkspace(store, "session", alice)).history.length, 1);

  await assert.rejects(saveSnippet(store, "session", alice, { name: "Too large", sql: `SELECT '${"z".repeat(512 * 1024)}'` }),
    { code: "vibe64_database_snippet_too_large" });
  const snippet = `SELECT '${"s".repeat(500 * 1024)}'`;
  for (let index = 0; index < 8; index += 1) {
    await saveSnippet(store, "session", alice, { name: `s${index}`, sql: snippet });
  }
  await assert.rejects(saveSnippet(store, "session", alice, { name: "One more", sql: snippet }),
    { code: "vibe64_database_snippets_too_large" });
  // Replacing a saved query counts its new SQL instead of its old: at the bound, one replaced by another of the same
  // size fits (its old and new SQL counted together would be 4,608,081 bytes, past the 4 MiB), then by a smaller one.
  const [newest] = (await readWorkspace(store, "session", alice)).snippets;
  await saveSnippet(store, "session", alice, { id: newest.id, name: "Same size", sql: snippet });
  assert.deepEqual((await readWorkspace(store, "session", alice)).snippets.map((one) => one.name),
    ["Same size", "s6", "s5", "s4", "s3", "s2", "s1", "s0"]);
  await saveSnippet(store, "session", alice, { id: newest.id, name: "Smaller", sql: "SELECT 2" });
  assert.equal((await readWorkspace(store, "session", alice)).snippets.length, 8);
  assert.ok(workspaceBytes() <= 2 * MiB + 4 * MiB, `workspace is ${workspaceBytes()} bytes`);
});

// The Database guide says History keeps the 50 most recent statements: short ones stop at 50, not at the byte bound.
test("history keeps the 50 most recent statements however short they are", async () => {
  const store = stateStore();
  const alice = { username: "alice" };
  for (let index = 0; index < 60; index += 1) {
    await recordQueryHistory(store, "session", alice, { sql: `SELECT ${index}` });
  }
  const { history } = await readWorkspace(store, "session", alice);
  assert.equal(history.length, 50);
  assert.equal(history[0].sql, "SELECT 59");
  assert.equal(history.at(-1).sql, "SELECT 10");
});

test("shared saves serialize and assign revisions in persisted order", async () => {
  const store = stateStore();
  const layouts = await Promise.all([1, 2, 3].map((x) => saveErdLayout(store, "session", { nodes: [{ table: "orders", x, y: 0 }] })));
  assert.deepEqual(layouts.map((layout) => layout.revision), [1, 2, 3]);
  assert.deepEqual(await readErdLayout(store, "session"), layouts[2]);
});

test("agent ERD moves retain exact routed paths, reject stale batches and preserve unrelated state", async (t) => {
  const store = stateStore();
  const schema = dataOverviewSchema();
  await store.writeJsonArtifact("session", "database/schema.json", schema);
  store.readSession = async (sessionId) => ({ sessionId });
  const published = [];
  const service = createService({
    logger: { info() {}, warn() {} },
    sourceEditor: {},
    terminals: {},
    project: {
      createSessionStore: async () => store,
      localDatabaseServers: async () => ({ managed: true, databases: [] }),
      sessionDatabaseEnvironment: async () => ({ databaseToolEnvironment: {
        contract: "vibe64.database-tool-environment.v1", kind: "postgresql",
        read: { host: "127.0.0.1", port: 5432, database: schema.database, username: "reader" },
        write: { host: "127.0.0.1", port: 5432, database: schema.database, username: "writer" }
      } })
    },
    withKnex: () => assert.fail("Layout inspection and movement cannot query records"),
    publishLayoutChanged: async (id) => published.push(id)
  });
  t.after(() => service.close());
  const saved = await saveErdLayout(store, "session", {
    nodes: schema.tables.map((table, i) => ({ table: table.qualifiedName, x: i * 600, y: i * 100, pinned: i === 0 })),
    groups: [{ id: "bookkeeping", name: "Bookkeeping" }],
    views: [{ id: "original", name: "Original", nodes: [] }], viewport: { x: 20, y: 40, zoom: .6 }
  });
  const before = await service.readErd({ sessionId: "session" });
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.equal(before.connections.length, schema.relationships.length);
  assert.ok(before.connections.every((route) => route.points.length >= 2 && route.length > 0));
  assert.deepEqual(before.connections[0].parent, { table: "public.contacts", column: "id" });
  assert.equal(before.nodes[0].width, 296);
  assert.equal(before.nodes[0].pinned, true);
  const changes = { revision: before.revision, moves: [{ table: "public.addresses", x: 400, y: 0 }] };
  const moved = await service.moveErdTables({ sessionId: "session", changes });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.revision, before.revision + 1);
  assert.equal(moved.nodes[1].x, 400);
  assert.ok(moved.connections[0].length < before.connections[0].length);
  const current = await readErdLayout(store, "session");
  assert.deepEqual(current.views, saved.views);
  assert.deepEqual(current.groups, saved.groups);
  assert.equal(current.viewport, undefined);
  assert.equal(before.viewport, undefined, "an inspection shows no camera: each viewer has its own");
  assert.deepEqual(current.nodes[0], saved.nodes[0]);
  assert.deepEqual(inspectErdLayout(schema, current).inspection.connections, moved.connections);
  const reopened = await service.readErd({ sessionId: "session" });
  assert.deepEqual(reopened.connections, moved.connections);
  assert.equal((await service.moveErdTables({ sessionId: "session", changes })).code, "vibe64_database_erd_layout_conflict");
  assert.deepEqual(await readErdLayout(store, "session"), current);
  const pinned = await service.moveErdTables({ sessionId: "session", changes: {
    revision: moved.revision, moves: [{ table: "public.contacts", x: 200, y: 100 }]
  } });
  assert.equal(pinned.code, "vibe64_database_erd_table_pinned");
  const invalid = await service.moveErdTables({ sessionId: "session", changes: {
    revision: moved.revision, moves: [{ table: "public.addresses", x: 100, y: 100 }, { table: "other.missing", x: 0, y: 0 }]
  } });
  assert.equal(invalid.code, "vibe64_database_erd_move_entry_invalid");
  assert.deepEqual(await readErdLayout(store, "session"), current);
  assert.deepEqual((await service.readErd({ sessionId: "session", vibe64User: { role: "member" } })).connections, moved.connections);
  const undo = await service.moveErdTables({ sessionId: "session", changes: { revision: moved.revision, moves: moved.previousMoves } });
  assert.equal(undo.ok, true);
  assert.deepEqual((await readErdLayout(store, "session")).nodes, saved.nodes);
  assert.deepEqual(published, ["session", "session"]);
  assert.equal((await readErdLayout(store, "other-session")).nodes.length, 0);
});

test("revision checks happen inside the serialized layout write", async () => {
  const store = stateStore();
  const saved = await saveErdLayout(store, "session", { nodes: [] });
  const results = await Promise.allSettled([1, 2].map((x) => saveErdLayout(store, "session", {
    nodes: [{ table: "t", x, y: 0 }]
  }, { expectedRevision: saved.revision })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.find((result) => result.status === "rejected").reason.code, "vibe64_database_erd_layout_conflict");
});

// 7 Dec 2026: a viewer's save based on revision 1 was accepted after an agent's move had made it 2, and the move vanished.
// A save carrying the revision it was based on is refused once that is no longer the stored one; the stored layout stays.
test("a browser save based on a revision since replaced is refused, keeping the newer layout", async (t) => {
  const store = stateStore();
  store.readSession = async (sessionId) => ({ sessionId, projectSlug: "project" });
  const service = createService({
    logger: { info() {}, warn() {} },
    sourceEditor: {},
    terminals: {},
    project: {
      createSessionStore: async () => store,
      localDatabaseServers: async () => ({ managed: true, databases: [] }),
      sessionDatabaseEnvironment: async () => ({ databaseToolEnvironment: {
        contract: "vibe64.database-tool-environment.v1", kind: "postgresql",
        read: { host: "127.0.0.1", port: 5432, database: "test", username: "reader" },
        write: { host: "127.0.0.1", port: 5432, database: "test", username: "writer" }
      } })
    },
    withKnex: () => assert.fail("ERD persistence must not execute SQL"),
    publishLayoutChanged: async () => {}
  });
  t.after(() => service.close());
  const owner = { username: "alice", role: "owner" };
  const save = (layout) => runWithProjectRequestContext({ slug: "project" }, () => service.saveLayout({ sessionId: "session", vibe64User: owner, layout }));
  const first = await save({ nodes: [{ table: "orders", x: 450, y: 50 }], revision: 0 });
  assert.equal(first.layout.revision, 1);
  // The agent's move, on revision 1.
  await saveErdLayout(store, "session", { ...first.layout, nodes: [{ table: "orders", x: 750, y: 180 }] }, { expectedRevision: 1 });
  const stale = await save({ nodes: [{ table: "orders", x: 450, y: 50 }], revision: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "vibe64_database_erd_layout_conflict");
  assert.deepEqual((await readErdLayout(store, "session")).nodes.map(({ x, y }) => [x, y]), [[750, 180]], "the agent's move stays");
  const current = await save({ nodes: [{ table: "orders", x: 760, y: 190 }], revision: 2 });
  assert.equal(current.ok, true);
  assert.equal(current.layout.revision, 3);
  // A save that names no revision could be based on any of them, so it is refused too: it never overwrites unseen.
  for (const revision of [undefined, null, "3", -1, 1.5]) {
    const unnamed = await save({ nodes: [{ table: "orders", x: 1, y: 1 }], ...(revision === undefined ? {} : { revision }) });
    assert.equal(unnamed.ok, false, `revision ${String(revision)}`);
    assert.equal(unnamed.code, "vibe64_database_erd_layout_revision_required");
    assert.match(unnamed.error, /reload/iu);
  }
  assert.deepEqual((await readErdLayout(store, "session")).nodes.map(({ x, y }) => [x, y]), [[760, 190]], "nothing was overwritten");
});

test("service publishes a scoped hint only after a successful shared save, without executing SQL", async (t) => {
  const store = stateStore();
  store.readSession = async (sessionId) => ({ sessionId, projectSlug: "ignored-session-slug" });
  const events = [];
  const service = createService({
    logger: { info() {}, warn() {} },
    sourceEditor: {},
    terminals: {},
    project: {
      createSessionStore: async () => store,
      localDatabaseServers: async () => ({ managed: true, databases: [] }),
      sessionDatabaseEnvironment: async () => ({ databaseToolEnvironment: {
        contract: "vibe64.database-tool-environment.v1", kind: "postgresql",
        read: { host: "127.0.0.1", port: 5432, database: "test", username: "reader" },
        write: { host: "127.0.0.1", port: 5432, database: "test", username: "writer" }
      } })
    },
    withKnex: () => assert.fail("ERD persistence must not execute SQL"),
    publishLayoutChanged: createDatabaseLayoutChangedPublisher({ async publish(event) {
      assert.equal((await readErdLayout(store, "session")).nodes[0].x, 100);
      events.push(event);
    } })
  });
  t.after(() => service.close());
  const layout = { nodes: [{ table: "orders", x: 100, y: 200 }], revision: 0 };
  const result = await runWithProjectRequestContext({ slug: "project" }, () => service.saveLayout({
    sessionId: "session", vibe64User: { username: "alice", role: "owner" }, layout
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.layout.revision, 1);
  assert.deepEqual(events[0].realtime, {
    audience: "all_clients", event: "vibe64.database.layout.changed",
    payload: { projectSlug: "project", sessionId: "session" }
  });
  const memberSave = await runWithProjectRequestContext({ slug: "project" }, () => service.saveLayout({ sessionId: "session", vibe64User: { role: "member", username: "bob" }, layout: { ...layout, revision: 1 } }));
  assert.equal(memberSave.ok, true);
  assert.equal(memberSave.layout.revision, 2);
  store.writeJsonArtifact = async () => { throw new Error("disk unavailable"); };
  assert.equal((await service.saveLayout({ sessionId: "session", layout: { ...layout, revision: 2 } })).ok, false);
  assert.equal(events.length, 2);
});

// `database erd inspect` gave every table its bounds and fields, hidden ones too, and every routed path with its points:
// about 250 KB of an agent's context at 300 tables, and megabytes at 2,000 (27 Dec 2026 data pass). Hidden tables are
// named only, and above 300 visible tables so are the visible ones, with no paths and a notice asking for a smaller scope.
function wideSchema(count) {
  const name = (index) => `public.t${String(index).padStart(4, "0")}`;
  const relationships = Array.from({ length: Math.min(count - 1, 12) }, (_, index) => ({
    id: `fk_${index}`, constraintName: `fk_${index}`, columns: ["parent_id"], referencedColumns: ["id"],
    sourceTable: name(index + 1), referencedTable: name(index)
  }));
  return {
    engine: "postgresql", database: "erd_test", schemas: [{ name: "public" }], relationships,
    tables: Array.from({ length: count }, (_, index) => ({
      name: name(index).slice(7), schema: "public", qualifiedName: name(index), kind: "table",
      columns: [{ name: "id", nativeType: "integer", nullable: false }, { name: "parent_id", nativeType: "integer", nullable: true },
        ...Array.from({ length: 8 }, (_, field) => ({ name: `field_${field}`, nativeType: "text", nullable: true }))],
      keys: [{ name: `${name(index).slice(7)}_pkey`, columns: ["id"], primary: true }]
    }))
  };
}
const wideLayout = (schema, extra = {}) => ({
  revision: 1, focusTable: "", activeGroup: "", columnMode: "all", groups: [], routes: [],
  nodes: schema.tables.map((table, index) => ({ table: table.qualifiedName, x: (index % 40) * 400, y: Math.floor(index / 40) * 500 })),
  ...extra
});

test("an ERD inspection names hidden tables only, and above 300 visible tables names them all and lists no paths", () => {
  const focused = wideSchema(40);
  const { inspection } = inspectErdLayout(focused, wideLayout(focused, { focusTable: "public.t0005" }));
  const hidden = inspection.nodes.filter((node) => !node.visible);
  assert.equal(hidden.length, 37, "t0004, t0005 and t0006 stay in focus");
  assert.deepEqual(hidden[0], { table: "public.t0000", visible: false });
  assert.ok(hidden.every((node) => Object.keys(node).join() === "table,visible"), "a hidden table carries no fields or bounds");
  assert.deepEqual(inspection.nodes.find((node) => node.table === "public.t0005").fields.slice(0, 2), ["id", "parent_id"]);
  assert.equal(inspection.notice, undefined);

  const atLimit = wideSchema(300);
  const detailed = inspectErdLayout(atLimit, wideLayout(atLimit)).inspection;
  assert.equal(detailed.notice, undefined);
  assert.equal(detailed.connections.length, 12);
  assert.ok(detailed.nodes.every((node) => node.fields.length === 10 && Number.isFinite(node.width)));

  const sizes = [301, 1200].map((count) => {
    const schema = wideSchema(count);
    const named = inspectErdLayout(schema, wideLayout(schema)).inspection;
    assert.match(named.notice, new RegExp(`shows ${count} tables, more than the 300 .*focus a table or show one table group`));
    assert.deepEqual(named.connections, []);
    assert.ok(named.nodes.every((node) => Object.keys(node).join() === "table,visible" && node.visible));
    assert.deepEqual({ total: named.metrics.totalRelationships, routed: named.metrics.routedConnections }, { total: 12, routed: 12 },
      "the metrics still count every routed connection");
    return Buffer.byteLength(JSON.stringify(named.nodes)) / count;
  });
  assert.ok(Math.abs(sizes[1] - sizes[0]) < 1, `each table costs its name only: ${sizes.join(" vs ")} bytes per table`);
});

// A layout holds at most 2,000 tables, but the ERD placed every table of the schema, so a database of more could never
// save its layout (27 Dec 2026 data pass). The ERD places the schema's first 2,000 and says how many there are.
test("the ERD places at most 2,000 tables, which save, and says how many the schema has", async () => {
  const { buildErdNodes, tablesShownNotice } = erdModel;
  const store = stateStore();
  const few = wideSchema(40);
  assert.equal(buildErdNodes(few, { nodes: [] }).length, 40);
  assert.equal(tablesShownNotice(few.tables.length), "");
  const many = wideSchema(2345);
  const nodes = buildErdNodes(many, { nodes: [] });
  assert.equal(nodes.length, 2000);
  assert.deepEqual([nodes[0].id, nodes.at(-1).id], ["public.t0000", "public.t1999"], "the schema's first tables");
  const saved = await saveErdLayout(store, "session", { nodes: nodes.map((node, index) => ({ table: node.id, x: index, y: 0 })) });
  assert.equal(saved.nodes.length, 2000);
  assert.equal(tablesShownNotice(many.tables.length), "Showing 2,000 of 2,345 tables.");
});
