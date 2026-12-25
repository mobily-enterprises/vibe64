import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withSessionKnex } from "../../packages/vibe64-database-tools/src/server/connection.js";
import { databaseDialect, inspectDatabaseSchema } from "../../packages/vibe64-database-tools/src/server/databaseDialect.js";
import { searchDatabaseLookup } from "../../packages/vibe64-database-tools/src/server/lookup.js";
import { __testables as queryExecutorTestables, cancelDatabaseQuery, executeDatabaseQuery, insertDatabaseRow, updateDatabaseCell, deleteDatabaseRow } from "../../packages/vibe64-database-tools/src/server/queryExecutor.js";

test("SQLite schema, results, edits, read isolation and cancellation use real databases", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-sqlite-"));
  const filename = path.join(root, "development.sqlite");
  const setup = new DatabaseSync(filename);
  setup.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
    CREATE TABLE people (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES teams(id), name TEXT NOT NULL,
      label TEXT GENERATED ALWAYS AS (upper(name)) STORED, data BLOB, visits INTEGER DEFAULT 5);
    CREATE UNIQUE INDEX person_name ON people(name) WHERE team_id IS NOT NULL;
    CREATE VIEW names AS SELECT name FROM people;
    CREATE TABLE locales (language TEXT, code TEXT, PRIMARY KEY (language, code));
    CREATE TABLE translations (language TEXT, code TEXT, FOREIGN KEY (language, code) REFERENCES locales);
    INSERT INTO teams(name) VALUES ('Editors');
    INSERT INTO people(team_id, name, data) VALUES (1, 'Alice', X'0102');
  `);
  setup.close();
  try {
    let schema;
    await withSessionKnex({ kind: "sqlite", database: filename, readOnly: true }, async ({ connection, knex }) => {
      schema = await inspectDatabaseSchema({ connection, knex });
      assert.equal(schema.engine, "sqlite");
      const people = schema.tables.find((table) => table.name === "people");
      assert.deepEqual(people.keys.map((key) => key.columns), [["id"]]);
      assert.equal(people.columns.find((column) => column.name === "label").immutable, true);
      assert.equal(schema.tables.find((table) => table.name === "names").updatable, false);
      assert.equal(schema.relationships[0].referencedTable, "main.teams");
      assert.deepEqual(schema.relationships.find((relation) => relation.sourceTable === "main.translations").referencedColumns, ["language", "code"]);
      const result = await executeDatabaseQuery({ connection, knex, schema, sql: "SELECT id, name, data FROM people" });
      assert.equal(result.kind, "result-set");
      assert.equal(result.rows[0][1], "Alice");
      assert.equal(result.rows[0][2].base64, "AQI=");
      assert.equal(result.columns[1].origin.table, "people");
      const quoted = await executeDatabaseQuery({ connection, knex, schema, sql: "SELECT name AS [name;label] FROM people" });
      assert.equal(quoted.rows[0][0], "Alice");
      const bounded = await executeDatabaseQuery({ connection, knex, schema, sql:
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) SELECT x FROM n" });
      assert.equal(bounded.rows.length, 500);
      assert.equal(bounded.truncated, true);
      assert.equal(bounded.fullRowCount, null, "a capped SQLite result does not know its full row count");
      assert.equal(bounded.rowCountMoreThan, 500);
      const complete = await executeDatabaseQuery({ connection, knex, schema, sql:
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<300) SELECT x FROM n" });
      assert.equal(complete.fullRowCount, 300);
      assert.equal(complete.truncated, false);
      assert.equal("rowCountMoreThan" in complete, false);
      const teamRelationship = schema.relationships.find((relation) => relation.sourceTable === "main.people");
      const lookup = await searchDatabaseLookup({ engine: "sqlite", knex, relationshipId: teamRelationship.id, schema, search: "edit" });
      assert.deepEqual(lookup, {
        items: [{ display: "Editors — 1", keys: { id: "1" } }],
        ok: true,
        relationshipId: teamRelationship.id,
        truncated: false
      });
      assert.doesNotThrow(() => JSON.stringify(lookup), "SQLite integer keys must reach HTTP as JSON");
      // A read-only run refuses a statement that may write before it reaches the database. Past that refusal, the
      // worker's authorizer refuses a write, a pragma that changes a setting and an ATTACH; a VACUUM INTO, which writes
      // a file, cannot start inside the read-only transaction every read runs in.
      for (const [sql, refusal] of [["DELETE FROM people", /not authorized/u], ["PRAGMA query_only = OFF", /not authorized/u],
        ["ATTACH DATABASE ':memory:' AS outside", /not authorized/u], ["VACUUM INTO 'outside.sqlite'", /cannot VACUUM from within a transaction/u]]) {
        await assert.rejects(executeDatabaseQuery({ connection, knex, schema, sql }), { code: "vibe64_database_read_only_statement_writes" }, sql);
        const raw = await knex.client.acquireConnection();
        try {
          await databaseDialect("sqlite").beginReadOnly(knex, raw);
          await assert.rejects(queryExecutorTestables.sendStatement(knex, raw, "sqlite", sql), { message: refusal }, sql);
        } finally {
          await knex.raw("ROLLBACK").connection(raw).catch(() => null);
          await knex.client.releaseConnection(raw);
        }
      }
      // None of them changed what the connection holds: only the database itself, with its one person.
      const held = await executeDatabaseQuery({ connection, knex, schema, sql: "PRAGMA database_list" });
      assert.deepEqual(held.rows.map((row) => row[1]), ["main"], "no database was attached");
      const kept = await executeDatabaseQuery({ connection, knex, schema, sql: "SELECT count(*) FROM people" });
      assert.deepEqual(kept.rows, [["1"]], "the refused DELETE removed nothing");
    });
    await withSessionKnex({ kind: "sqlite", database: filename, readOnly: false }, async ({ connection, knex }) => {
      await updateDatabaseCell({ knex, schema, edit: {
        table: { schema: "main", name: "people" }, column: "name", key: { columns: [{ column: "id", value: "1" }] }, originalValue: "Alice"
      }, value: "Alicia" });
      // An object value is refused before any SQL, so it cannot write the row's other columns.
      await assert.rejects(updateDatabaseCell({ knex, schema, edit: {
        table: { schema: "main", name: "people" }, column: "name", key: { columns: [{ column: "id", value: "1" }] }, originalValue: "Alicia"
      }, value: { name: "Mallory", visits: 99 } }), { code: "vibe64_database_value_invalid" });
      await insertDatabaseRow({ knex, schema, table: { schema: "main", name: "people" }, values: {
        name: "Bob", team_id: 1, visits: { useDefault: true }
      } });
      const result = await executeDatabaseQuery({ connection, knex, schema, readOnly: false, sql: "SELECT name, visits FROM people ORDER BY id" });
      assert.deepEqual(result.rows, [["Alicia", "5"], ["Bob", "5"]]);
      assert.equal(result.command, "SELECT");
      const returning = await executeDatabaseQuery({ connection, knex, schema, readOnly: false,
        sql: "-- add a team\nINSERT INTO teams(name) VALUES ('Writers') RETURNING id" });
      assert.equal(returning.kind, "result-set");
      assert.equal(returning.command, "INSERT");
      const writingWith = await executeDatabaseQuery({ connection, knex, schema, readOnly: false,
        sql: "WITH named(name) AS (VALUES ('Readers')) INSERT INTO teams(name) SELECT name FROM named RETURNING id" });
      assert.equal(writingWith.command, "INSERT");
      await deleteDatabaseRow({ knex, schema, table: { schema: "main", name: "people" }, key: { columns: [{ column: "id", value: "2" }] }, confirmed: true });
      await assert.rejects(executeDatabaseQuery({ connection, knex, schema, readOnly: false, sql: "ATTACH DATABASE ':memory:' AS outside" }),
        { message: /not authorized/u }, "a write connection refuses ATTACH too");
      const writeHeld = await executeDatabaseQuery({ connection, knex, schema, readOnly: false, sql: "PRAGMA database_list" });
      assert.deepEqual(writeHeld.rows.map((row) => row[1]), ["main"], "no database was attached to the write connection");
      // Past the editor's own count, the driver runs one statement: SQLite prepares the first and leaves the rest.
      const raw = await knex.client.acquireConnection();
      try {
        await queryExecutorTestables.sendStatement(knex, raw, "sqlite", "SELECT 1; DELETE FROM people");
      } finally {
        await knex.client.releaseConnection(raw);
      }
      const left = await executeDatabaseQuery({ connection, knex, schema, readOnly: false, sql: "SELECT count(*) FROM people" });
      assert.deepEqual(left.rows, [["1"]], "the DELETE after the first statement never ran");
    });
    await withSessionKnex({ kind: "sqlite", database: filename, readOnly: true }, async ({ connection, knex }) => {
      const activeQueries = new Map();
      // knex reports each statement as it hands it to the connection process, so the cancel below meets the slow
      // statement under way there.
      const slowSent = new Promise((resolve) => knex.on("query", (query) => {
        if (/WITH RECURSIVE n/u.test(query.sql)) resolve();
      }));
      const promise = executeDatabaseQuery({ connection, knex, activeQueries, queryId: "slow", sql:
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n" });
      const rejected = assert.rejects(promise, /cancelled|closed|interrupt/iu);
      await slowSent;
      assert.equal((await cancelDatabaseQuery(activeQueries, "slow")).cancelled, true);
      await rejected;
      assert.equal(activeQueries.size, 0);
    });
    const check = new DatabaseSync(filename, { readOnly: true });
    assert.equal(check.prepare("SELECT count(*) AS count FROM people").get().count, 1);
    check.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Only SQLite's own sqlite_ names are its internal tables; in LIKE an unescaped _ matches any character.
test("SQLite inspection lists a project's tables whose names merely start with sqlite", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-sqlite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "development.sqlite");
  const setup = new DatabaseSync(filename);
  setup.exec(`CREATE TABLE sqlitelog (id INTEGER PRIMARY KEY, line TEXT UNIQUE);
    CREATE TABLE sqlite3_stats (id INTEGER PRIMARY KEY, log_id INTEGER REFERENCES sqlitelog(id));
    CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);`);
  setup.close();
  await withSessionKnex({ kind: "sqlite", database: filename, readOnly: true }, async ({ connection, knex }) => {
    const schema = await inspectDatabaseSchema({ connection, knex });
    // AUTOINCREMENT makes SQLite's own sqlite_sequence, which stays out.
    assert.deepEqual(schema.tables.map((table) => table.name), ["notes", "sqlite3_stats", "sqlitelog"]);
    const log = schema.tables.find((table) => table.name === "sqlitelog");
    assert.deepEqual(log.columns.map((column) => column.name), ["id", "line"]);
    assert.deepEqual(log.indexes.map((index) => index.columns), [["line"]]);
    assert.deepEqual(schema.relationships.map((relation) => [relation.sourceTable, relation.referencedTable]),
      [["main.sqlite3_stats", "main.sqlitelog"]]);
  });
});

// A key the schema snapshot names may no longer be unique (an index dropped since the refresh): the change it matched
// on several rows is undone, so "refused" is true.
test("a cell edit or row delete whose key matches several rows changes none of them", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-sqlite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "development.sqlite");
  const setup = new DatabaseSync(filename);
  setup.exec(`CREATE TABLE people (id INTEGER PRIMARY KEY, team TEXT, visits INTEGER);
    INSERT INTO people(team, visits) VALUES ('red', 5), ('red', 5), ('blue', 5);`);
  setup.close();
  await withSessionKnex({ kind: "sqlite", database: filename, readOnly: false }, async ({ connection, knex }) => {
    const inspected = await inspectDatabaseSchema({ connection, knex });
    const schema = { ...inspected, tables: inspected.tables.map((table) => ({ ...table,
      keys: [...table.keys, { columns: ["team"], name: "people_team_dropped", primary: false }] })) };
    const key = { columns: [{ column: "team", value: "red" }] };
    const table = { schema: "main", name: "people" };
    await assert.rejects(updateDatabaseCell({ knex, schema, edit: { table, column: "visits", key, originalValue: "5" }, value: "9" }),
      { code: "vibe64_database_edit_ambiguous" });
    await assert.rejects(deleteDatabaseRow({ knex, schema, table, key, confirmed: true }), { code: "vibe64_database_delete_ambiguous" });
  });
  const check = new DatabaseSync(filename, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT team, visits FROM people ORDER BY id").all().map((row) => [row.team, row.visits]),
    [["red", 5], ["red", 5], ["blue", 5]]);
  check.close();
});

// The session chooses the SQLite file, and the editor's own process opens it: a file outside the session's roots, by
// an absolute path, "..", or a folder linked out of the session, is never opened, read or written.
test("a SQLite file the session chose opens only inside the session's roots", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-sqlite-roots-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const session = path.join(base, "session");
  const elsewhere = path.join(base, "editor-private");
  await mkdir(session);
  await mkdir(elsewhere);
  const inside = path.join(session, "development.sqlite");
  const outside = path.join(elsewhere, "secrets.sqlite");
  for (const filename of [inside, outside]) {
    const setup = new DatabaseSync(filename);
    setup.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES ('kept');");
    setup.close();
  }
  await symlink(elsewhere, path.join(session, "linked"));
  const roots = [session];
  for (const database of [outside, path.join(session, "..", "editor-private", "secrets.sqlite"), path.join(session, "linked", "secrets.sqlite")]) {
    for (const readOnly of [true, false]) {
      await assert.rejects(
        withSessionKnex({ kind: "sqlite", database, readOnly, roots }, ({ knex }) => knex.raw("DELETE FROM notes")),
        /inside the session/u,
        `${database} (${readOnly ? "read" : "write"})`
      );
    }
  }
  const check = new DatabaseSync(outside, { readOnly: true });
  assert.equal(check.prepare("SELECT count(*) AS count FROM notes").get().count, 1);
  check.close();
  const rows = await withSessionKnex({ kind: "sqlite", database: inside, readOnly: true, roots }, ({ knex }) => knex.raw("SELECT body FROM notes"));
  assert.deepEqual(rows.rows.map((row) => row.body), ["kept"]);
});

test("SQLite schema reading asks the same few queries however many tables and indexes there are", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-sqlite-"));
  try {
    async function inspect(tableCount) {
      const filename = path.join(root, `tables-${tableCount}.sqlite`);
      const setup = new DatabaseSync(filename);
      setup.exec("CREATE TABLE owners (id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
      for (let index = 0; index < tableCount; index += 1) {
        setup.exec(`CREATE TABLE items_${index} (id INTEGER PRIMARY KEY, owner_id INTEGER REFERENCES owners(id), code TEXT, size INTEGER);
          CREATE INDEX items_${index}_code ON items_${index}(code, size);`);
      }
      setup.close();
      let queries = 0;
      let schema;
      await withSessionKnex({ kind: "sqlite", database: filename, readOnly: true }, async ({ connection, knex }) => {
        const counted = { raw: (...input) => { queries += 1; return knex.raw(...input); } };
        schema = await inspectDatabaseSchema({ connection, knex: counted });
      });
      return { queries, schema };
    }
    const one = await inspect(1);
    const many = await inspect(12);
    assert.equal(many.queries, one.queries);
    assert.equal(many.schema.tables.length, 13);
    const last = many.schema.tables.find((table) => table.name === "items_11");
    assert.deepEqual(last.columns.map((column) => column.name), ["id", "owner_id", "code", "size"]);
    assert.deepEqual(last.indexes.map((index) => [index.name, index.columns]), [["items_11_code", ["code", "size"]]]);
    assert.match(last.indexes[0].definition, /CREATE INDEX items_11_code/);
    assert.equal(many.schema.relationships.filter((relation) => relation.referencedTable === "main.owners").length, 12);
    const owners = many.schema.tables.find((table) => table.name === "owners");
    assert.deepEqual(owners.indexes.map((index) => [index.columns, index.unique]), [[["name"], true]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
