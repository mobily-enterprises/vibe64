import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { withSessionKnex } from "../../packages/vibe64-database-tools/src/server/connection.js";
import { applicationDatabaseToolEnvironment } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";

const sqliteResource = Object.freeze({
  component: "application",
  resource: {
    environmentAlternatives: [{ allowEmpty: [], bindings: { database: "DB_DATABASE" }, preferred: true }],
    id: "database",
    kind: "sqlite",
    optionalBindings: {}
  }
});

// The session's Env names its SQLite file and the editor's own process opens it: from the session's Env to the opened
// file, one outside the session's source (an absolute path, "..", or a folder linked out of the source) is never
// opened, read or written, through either endpoint.
test("a session's SQLite file outside its source is refused from its Env to the opened file", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-sqlite-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sourceRoot = path.join(base, "source");
  const elsewhere = path.join(base, "editor-private");
  await mkdir(path.join(sourceRoot, "data"), { recursive: true });
  await mkdir(elsewhere);
  const outside = path.join(elsewhere, "secrets.sqlite");
  for (const filename of [path.join(sourceRoot, "data", "app.sqlite"), outside]) {
    const setup = new DatabaseSync(filename);
    setup.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES ('kept');");
    setup.close();
  }
  await symlink(elsewhere, path.join(sourceRoot, "linked"));

  for (const database of [outside, "../editor-private/secrets.sqlite", "linked/secrets.sqlite"]) {
    const environment = applicationDatabaseToolEnvironment([sqliteResource], { DB_DATABASE: database }, sourceRoot);
    for (const endpoint of [environment.read, environment.write]) {
      await assert.rejects(
        withSessionKnex({ kind: environment.kind, ...endpoint }, ({ knex }) => knex.raw("DELETE FROM notes")),
        /inside the session/u,
        `${database} (${endpoint.readOnly ? "read" : "write"})`
      );
    }
  }
  const check = new DatabaseSync(outside, { readOnly: true });
  assert.equal(check.prepare("SELECT count(*) AS count FROM notes").get().count, 1);
  check.close();

  const environment = applicationDatabaseToolEnvironment([sqliteResource], { DB_DATABASE: "data/app.sqlite" }, sourceRoot);
  const rows = await withSessionKnex({ kind: environment.kind, ...environment.read }, ({ knex }) => knex.raw("SELECT body FROM notes"));
  assert.deepEqual(rows.rows.map((row) => row.body), ["kept"]);
});

// A source root is what the session's file is held to, so with none to hold it to there is no file to browse.
test("a session's SQLite file needs a source root to be held to", () => {
  assert.throws(() => applicationDatabaseToolEnvironment([sqliteResource], { DB_DATABASE: "/srv/app.sqlite" }),
    { code: "vibe64_session_database_file_required" });
});
