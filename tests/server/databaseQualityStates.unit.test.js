import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { resolveDatabaseConnection, withSessionKnex } from "../../packages/vibe64-database-tools/src/server/connection.js";
import { createSessionDatabase } from "../../packages/vibe64-database-tools/src/server/sessionDatabase.js";
import { readSchemaSnapshot } from "../../packages/vibe64-database-tools/src/server/sessionState.js";
import { statementCommand, statementWrites } from "../../packages/vibe64-database-tools/src/shared/sqlStatement.js";

function artifactStore(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    async readArtifact(_session, artifact) { return records.get(artifact) || ""; },
    async writeJsonArtifact(_session, artifact, value) { records.set(artifact, JSON.stringify(value)); }
  };
}

async function sqliteFolder(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-quality-sqlite-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("a damaged schema snapshot is rebuilt from the database instead of blocking every read", async (t) => {
  const root = await sqliteFolder(t);
  const filename = path.join(root, "development.sqlite");
  const setup = new DatabaseSync(filename);
  setup.exec("CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  setup.close();
  const store = artifactStore({ "database/schema.json": "{\"engine\": \"sqlite\", \"tables\": [" });
  assert.equal(await readSchemaSnapshot(store, "session"), null, "an unreadable snapshot reads as a missing one");

  const endpoint = { kind: "sqlite", database: filename, readOnly: true };
  const quiet = { debug() {}, error() {}, info() {}, warn() {} };
  const sessionDatabase = createSessionDatabase({ logger: quiet, project: {}, withKnex: withSessionKnex });
  const connection = resolveDatabaseConnection(endpoint);
  const schema = await sessionDatabase.currentSchema({
    readConnection: connection,
    readEndpoint: endpoint,
    sessionId: "session",
    store,
    writeConnection: connection
  });
  assert.deepEqual(schema.tables.map((table) => table.name), ["teams"]);
  assert.equal(JSON.parse(store.records.get("database/schema.json")).tables[0].name, "teams", "the snapshot was written again");
});

test("a SQLite file that does not exist yet is explained, with no server path or errno", async (t) => {
  const root = await sqliteFolder(t);
  const filename = path.join(root, "not-created-yet.sqlite");
  await assert.rejects(
    withSessionKnex({ kind: "sqlite", database: filename, readOnly: true }, ({ knex }) => knex.raw("SELECT 1")),
    (error) => {
      assert.match(error.message, /doesn't exist yet/u);
      assert.match(error.message, /migrations/u);
      assert.doesNotMatch(error.message, /ENOENT|lstat/u);
      assert.equal(error.message.includes(root), false, "no host path reaches the person");
      return true;
    }
  );
});

test("a statement that leads with a # comment or parentheses is read for its verb, so a plain read does not ask", () => {
  assert.equal(statementCommand("# top customers\nSELECT * FROM customers"), "SELECT");
  assert.equal(statementCommand("(SELECT 1) UNION (SELECT 2)"), "SELECT");
  assert.equal(statementCommand("/* a */ # b\n -- c\n ((SELECT 1))"), "SELECT");
  assert.equal(statementCommand("# only a comment"), "COMMAND");
  for (const sql of ["# top customers\nSELECT * FROM customers", "(SELECT 1) UNION (SELECT 2)", "((SELECT 1))"]) {
    assert.equal(statementWrites(sql), false, sql);
  }
  for (const sql of ["# note\nDELETE FROM t", "(DELETE FROM t)", "(SELECT 1) INTO @v", "# only a comment",
    "# it's\nSELECT 1 INTO OUTFILE '/tmp/x'", "(WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a)"]) {
    assert.equal(statementWrites(sql), true, sql);
  }
});
