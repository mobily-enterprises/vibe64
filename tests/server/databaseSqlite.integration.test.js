import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withSessionKnex } from "../../packages/vibe64-database-tools/src/server/connection.js";
import { inspectDatabaseSchema } from "../../packages/vibe64-database-tools/src/server/databaseDialect.js";
import { searchDatabaseLookup } from "../../packages/vibe64-database-tools/src/server/lookup.js";
import { cancelDatabaseQuery, executeDatabaseQuery, insertDatabaseRow, updateDatabaseCell, deleteDatabaseRow } from "../../packages/vibe64-database-tools/src/server/queryExecutor.js";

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
      for (const sql of ["DELETE FROM people", "PRAGMA query_only = OFF", "ATTACH DATABASE ':memory:' AS outside", "VACUUM INTO 'outside.sqlite'"]) {
        await assert.rejects(executeDatabaseQuery({ connection, knex, schema, sql }));
      }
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
      await assert.rejects(executeDatabaseQuery({ connection, knex, readOnly: false, sql: "ATTACH DATABASE ':memory:' AS outside" }));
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
