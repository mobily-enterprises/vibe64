import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { databaseControlTool } from "../../packages/vibe64-database-tools/src/server/assistantContracts.js";
import { __testables as assistantTestables } from "../../packages/vibe64-database-tools/src/server/assistant.js";
import { resolveDatabaseConnection, withSessionKnex } from "../../packages/vibe64-database-tools/src/server/connection.js";
import { readDataOverview } from "../../packages/vibe64-database-tools/src/server/dataOverview.js";
import { moveErdLayoutTables as moveErdTables } from "../../packages/vibe64-database-tools/src/server/erdLayout.js";
import { searchDatabaseLookup } from "../../packages/vibe64-database-tools/src/server/lookup.js";
import { __testables as serverCheckTestables } from "../../packages/vibe64-database-tools/src/server/serverCheck.js";
import { DATA_OVERVIEW_PATH } from "../../packages/vibe64-database-tools/src/shared/dataOverview.js";
import { dataOverviewSchema } from "../fixtures/dataOverviewSchema.js";

const { contextLimitError } = assistantTestables;
const { describeFailure } = serverCheckTestables;

async function refusal(operation) {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  return assert.fail("The operation was expected to refuse.");
}

test("the assistant's tool result keeps the server's own refusal message and code", () => {
  const { transformResult } = databaseControlTool("schema.refresh");
  const refused = transformResult({ ok: false, code: "vibe64_database_unreachable", error: "Nothing is answering at db.internal:5432." });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "vibe64_database_unreachable");
  assert.equal(refused.error, "Nothing is answering at db.internal:5432.");
  assert.equal(transformResult({ ok: false, code: "vibe64_database_schema_refresh_required", error: "y".repeat(2_000) }).error.length, 512);
  assert.match(transformResult({ ok: false, code: "x" }).error, /Open Database for details/u, "no message keeps the generic sentence");
});

test("the assistant's tool result keeps a driver's own words out, with the generic sentence and its bounded code", () => {
  const generic = "The database operation failed. Open Database for details, or ask a coding agent to investigate.";
  const { transformResult } = databaseControlTool("state.read");
  for (const [code, error] of [
    ["ER_ACCESS_DENIED_ERROR", "Access denied for user 'shop'@'10.0.0.7' (using password: YES)"],
    ["42P01", "select \"secret_col\" from \"payroll\" - relation \"payroll\" does not exist"],
    // An uncoded failure takes the module's fallback code, but its words are still the driver's.
    ["vibe64_database_operation_failed", "Knex: Timeout acquiring a connection to db.internal:5432"]
  ]) {
    assert.deepEqual(transformResult({ ok: false, code, error }), { ok: false, code, error: generic }, code);
  }
  assert.equal(transformResult({ ok: false, code: "E".repeat(2_000), error: "x" }).code.length, 512);
});

test("only a real too-long conversation is told to start a shorter one", () => {
  assert.equal(contextLimitError({ code: "agent_session_context_missing", message: "No session context." }), false);
  assert.equal(contextLimitError({ code: "terminal_context_unavailable" }), false);
  assert.equal(contextLimitError({ code: "x_execution_input_too_large" }), true);
  assert.equal(contextLimitError({ code: "context_length_exceeded" }), true);
  assert.equal(contextLimitError({ message: "Error: maximum context length is 8192 tokens" }), true);
});

test("a database connection refusal names what is missing and where to set it, without internal wording", async () => {
  const complete = { kind: "mysql", host: "127.0.0.1", port: 3306, database: "shop", username: "shop", password: "" };
  assert.equal(resolveDatabaseConnection(complete).database, "shop");
  for (const [field, word] of [["host", /host/u], ["database", /database name/u], ["username", /user/u], ["port", /port/u]]) {
    const error = await refusal(() => resolveDatabaseConnection({ ...complete, [field]: field === "port" ? 0 : "" }));
    // A blank database name is refused earlier, by its own check.
    assert.equal(error.code, field === "database" ? "vibe64_session_database_name_missing" : "vibe64_session_database_configuration_incomplete");
    assert.match(error.message, word);
    assert.match(error.message, /Env/u);
    assert.doesNotMatch(error.message, /canonical|database-tool|session database configuration/iu);
  }
  const several = await refusal(() => resolveDatabaseConnection({ ...complete, host: "", username: "" }));
  assert.match(several.message, /host/u);
  assert.match(several.message, /user/u);
  for (const [endpoint, code] of [
    [{ kind: "mysql", url: "postgres://u:p@h/db" }, "vibe64_session_database_url_kind_mismatch"],
    [{ ...complete, extra: "x" }, "vibe64_session_database_connection_invalid"],
    [{ kind: "mysql", url: "mysql://u:p@h/" }, "vibe64_session_database_name_missing"]
  ]) {
    const error = await refusal(() => resolveDatabaseConnection(endpoint));
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /canonical|database-tool/iu, error.message);
    assert.match(error.message, /Env|settings/u, error.message);
  }
});

async function overviewFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-overview-q24-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "s1", "source");
  await mkdir(path.dirname(path.join(source, DATA_OVERVIEW_PATH)), { recursive: true });
  const session = {
    sessionId: "s1",
    metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" }
  };
  return { file: path.join(source, DATA_OVERVIEW_PATH), root, session };
}

test("a broken data overview file is named and explained, not shown as a parser or errno message", async (t) => {
  const { file, root, session } = await overviewFixture(t);
  await writeFile(file, "{ \"version\": 1, }");
  const invalid = await readDataOverview(session);
  assert.match(invalid.error, new RegExp(path.basename(DATA_OVERVIEW_PATH).replace(".", "\\."), "u"));
  assert.match(invalid.error, /not valid JSON/u);
  assert.doesNotMatch(invalid.error, /Unexpected|position|JSON\.parse/u);
  await rm(file);
  const outside = path.join(root, "outside.json");
  await writeFile(outside, "{}");
  await symlink(outside, file);
  const linked = await readDataOverview(session);
  assert.match(linked.error, /regular/u);
  assert.doesNotMatch(linked.error, /ELOOP|symbolic|open '/u);
  await rm(file);
  await mkdir(file);
  const folder = await readDataOverview(session);
  assert.match(folder.error, /regular/u);
  assert.doesNotMatch(folder.error, /EISDIR/u);
});

test("an ERD move refusal says which move and table failed and why", () => {
  const schema = dataOverviewSchema();
  const layout = { nodes: [
    { table: "public.contacts", x: 0, y: 0, pinned: false },
    { table: "public.addresses", x: 300, y: 0, pinned: false }
  ] };
  const refuse = (...moves) => {
    try {
      moveErdTables(schema, layout, { revision: 0, moves });
    } catch (error) {
      assert.equal(error.code, "vibe64_database_erd_move_entry_invalid");
      return error.message;
    }
    return assert.fail("The batch was expected to be refused.");
  };
  const good = { table: "public.contacts", x: 1, y: 1 };
  assert.match(refuse(good, { table: "other.missing", x: 0, y: 0 }), /move 2.*other\.missing.*current schema/iu);
  assert.match(refuse({ table: "public.dogs", x: 0, y: 0 }), /move 1.*public\.dogs.*saved position/iu);
  assert.match(refuse(good, { ...good, x: 5 }), /move 2.*public\.contacts.*more than once/iu);
  assert.match(refuse({ ...good, x: "far" }), /move 1.*public\.contacts.*x and y.*numbers/iu);
  assert.match(refuse({ ...good, y: 99_000_000 }), /move 1.*public\.contacts.*x and y.*between/iu);
  assert.match(refuse({ ...good, pinned: "yes" }), /move 1.*public\.contacts.*pinned.*true or false/iu);
});

test("a lookup search matches % and _ literally, and flags more results only when there are more", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-lookup-q24-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const filename = path.join(root, "lookup.sqlite");
  const setup = new DatabaseSync(filename);
  setup.exec(`
    CREATE TABLE deals (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO deals(name) VALUES ('50% off'), ('500 off'), ('a_b'), ('axb'), ('back\\slash');
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE tails (id INTEGER PRIMARY KEY, name TEXT);
  `);
  for (let index = 0; index < 25; index += 1) setup.prepare("INSERT INTO tags(name) VALUES (?)").run(`tag ${index}`);
  for (let index = 0; index < 26; index += 1) setup.prepare("INSERT INTO tails(name) VALUES (?)").run(`tail ${index}`);
  setup.close();
  const table = (name) => ({ name, schema: "main", qualifiedName: `main.${name}`, columns: [{ name: "id" }, { name: "name" }] });
  const relationship = (name) => ({ id: name, referencedTable: `main.${name}`, referencedColumns: ["id"] });
  const schema = {
    engine: "sqlite",
    tables: ["deals", "tags", "tails"].map(table),
    relationships: ["deals", "tags", "tails"].map(relationship)
  };
  await withSessionKnex({ kind: "sqlite", database: filename, readOnly: true }, async ({ knex }) => {
    const search = async (relationshipId, term) => searchDatabaseLookup({ engine: "sqlite", knex, relationshipId, schema, search: term });
    const names = (result) => result.items.map((item) => item.display.split(" — ")[0]).sort();
    assert.deepEqual(names(await search("deals", "50%")), ["50% off"]);
    assert.deepEqual(names(await search("deals", "a_b")), ["a_b"]);
    assert.deepEqual(names(await search("deals", "k\\s")), ["back\\slash"]);
    assert.equal((await search("tags", "tag")).truncated, false, "exactly 25 matches is not more results");
    const tails = await search("tails", "tail");
    assert.equal(tails.truncated, true);
    assert.equal(tails.items.length, 25);
  });
});

test("server-check messages name nothing twice and never print an empty name", () => {
  const mysql = { kind: "mysql", endpoint: { host: "127.0.0.1", port: 3306, database: "", username: "", password: "" } };
  const pg = { kind: "postgresql", endpoint: { host: "127.0.0.1", port: 5432, database: "", username: "", password: "x" } };
  const cases = [
    [{ errno: 1045 }, mysql], [{ errno: 1049 }, mysql], [{ errno: 1044 }, mysql],
    [{ code: "28P01" }, pg], [{ code: "3D000" }, pg], [{ code: "42501" }, pg],
    [{ code: "28000", message: "role \"\" does not exist" }, pg]
  ];
  for (const [error, context] of cases) {
    const { message } = describeFailure(error, context);
    assert.doesNotMatch(message, /“”/u, message);
    assert.doesNotMatch(message, / {2}/u, message);
    assert.doesNotMatch(message, /called {1,2}yet|database {1,2}\./u, message);
  }
  assert.match(describeFailure({ errno: 1049 }, mysql).message, /the database doesn't exist yet/u);
  assert.match(describeFailure({ errno: 1045 }, mysql).message, /didn't accept this user with that password/u);
  assert.match(describeFailure({ errno: 1045 }, { ...mysql, endpoint: { ...mysql.endpoint, username: "root" } }).message, /didn't accept the user “root” with that password/u);
});
