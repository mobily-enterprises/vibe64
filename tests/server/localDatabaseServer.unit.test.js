import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { mkdir } from "node:fs/promises";

import { createService } from "../../packages/vibe64-project/src/server/service.js";
import { localDatabaseServerDeclarations } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { createStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { __testables as serverCheckTestables, checkDatabaseServer } from "../../packages/vibe64-database-tools/src/server/serverCheck.js";
import { __testables as serverGuideTestables, databaseServerGuide, isAdminUser } from "../../packages/vibe64-database-tools/src/shared/serverGuide.js";
import { sourceMetadata, sourcePath, withTemporaryRoot, projectServiceCollaborators } from "./vibe64TestHelpers.js";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";

const { describeFailure } = serverCheckTestables;
const { copyGrantNames, testDatabaseNames } = serverGuideTestables;

const DJANGO_MYSQL = {
  component: "django-mysql",
  resource: {
    id: "database",
    kind: "mysql",
    environmentAlternatives: [
      { preferred: true, allowEmpty: ["password"], bindings: { database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USER" } },
      { bindings: { url: "DATABASE_URL" } }
    ],
    optionalBindings: { testDatabase: "TEST_DB_NAME" }
  }
};

test("declarations list the Stack's own names in a fixed order and never carry a secret value", () => {
  const [database] = localDatabaseServerDeclarations([DJANGO_MYSQL, { component: "x", resource: { id: "files", kind: "sqlite" } }], {
    environment: { DB_HOST: "127.0.0.1", DB_PORT: "3306", DB_NAME: "django", DB_USER: "django", DB_PASSWORD: "hunter2" }
  });
  assert.deepEqual(database.fields.map((field) => field.name), ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"]);
  const password = database.fields.find((field) => field.secret);
  assert.equal(password.set, true);
  assert.equal(Object.hasOwn(password, "value"), false);
  assert.equal(password.optional, true);
  assert.equal(database.connectsWith, "fields");
  assert.deepEqual(database.endpoint, { database: "django", host: "127.0.0.1", password: "hunter2", port: 3306, username: "django" });
  assert.deepEqual(database.testDatabase, { name: "TEST_DB_NAME", value: "" });
  assert.deepEqual(database.missing, []);

  const [incomplete] = localDatabaseServerDeclarations([DJANGO_MYSQL], { environment: { DB_HOST: "127.0.0.1" } });
  assert.equal(incomplete.endpoint, null);
  assert.deepEqual(incomplete.missing, ["DB_PORT", "DB_NAME", "DB_USER"]);

  const [url] = localDatabaseServerDeclarations([DJANGO_MYSQL], { environment: { DATABASE_URL: "mysql://u:p@db:3306/app" } });
  assert.equal(url.connectsWith, "url");
  assert.deepEqual(url.endpoint, { url: "mysql://u:p@db:3306/app" });
});

test("the project answers with Env over Stack defaults, ignores the shell, and stays out of a host's managed databases", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const options = { ...projectServiceCollaborators(), logger: console,
      // A shell export must not count: Workspace setup never receives it.
      env: { DB_PASSWORD: "from-the-shell", DATABASE_URL: "mysql://shell@nowhere/x" },
      projectContext: createStudioProjectContext({ env: {}, explicitTargetRoot: targetRoot,
        explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"), home: path.dirname(targetRoot) }),
      inspectEnvironment: () => ({
        components: [],
        environmentDefaults: [
          { name: "DB_HOST", value: "127.0.0.1" }, { name: "DB_PORT", value: "3306" },
          { name: "DB_NAME", value: "django" }, { name: "DB_USER", value: "root" }
        ],
        files: [],
        resources: [DJANGO_MYSQL]
      })
    };
    const service = createService(options);
    const runtime = await service.createRuntime();
    const sessionId = "database-server";
    await mkdir(path.join(sourcePath(targetRoot, sessionId), ".git", "info"), { recursive: true });
    await runtime.store.createSession({ sessionId, runtimeKind: "genesis", metadata: sourceMetadata(targetRoot, sessionId) });
    const session = await runtime.getSessionWithoutSource(sessionId);

    let answer = await service.localDatabaseServers({ sessionId, session });
    assert.equal(answer.managed, false);
    assert.equal(answer.databases[0].endpoint.username, "root");
    assert.equal(answer.databases[0].endpoint.password, "", "The shell's password is not the project's.");
    assert.equal(answer.databases[0].connectsWith, "fields", "The shell's DATABASE_URL is not the project's.");

    await service.saveEnvUserValues({ environment: "dev", sessionId, session,
      values: { DB_USER: { value: "django" }, DB_PASSWORD: { secret: true, value: "s3cret" } } });
    answer = await service.localDatabaseServers({ sessionId, session });
    assert.equal(answer.databases[0].endpoint.username, "django");
    assert.equal(answer.databases[0].endpoint.password, "s3cret");
    assert.equal(answer.databases[0].fields.find((field) => field.name === "DB_USER").value, "django");

    const hosted = createService({ ...options, resourceEnvironmentProvider: { environmentForResources() { return {}; } } });
    assert.deepEqual(await hosted.localDatabaseServers({ sessionId, session }), { managed: true, databases: [] });
  });
});

test("project status counts only values the project's processes get", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = createService({ ...projectServiceCollaborators(), logger: console,
      env: { DB_HOST: "127.0.0.1", DB_PORT: "5432", DB_DATABASE: "rails", DB_USERNAME: "rails" },
      projectContext: createStudioProjectContext({ env: {}, explicitTargetRoot: targetRoot,
        explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"), home: path.dirname(targetRoot) }),
      inspectEnvironment: () => ({ components: [], environmentDefaults: [], files: [], resources: [{ component: "rails-postgresql",
        resource: { id: "database", kind: "postgresql", environmentAlternatives: [{ preferred: true, allowEmpty: ["password"],
          bindings: { database: "DB_DATABASE", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USERNAME" } }] } }] })
    });
    const runtime = await service.createRuntime();
    const sessionId = "status";
    await mkdir(path.join(sourcePath(targetRoot, sessionId), ".git", "info"), { recursive: true });
    await runtime.store.createSession({ sessionId, runtimeKind: "genesis", metadata: sourceMetadata(targetRoot, sessionId) });
    const session = await runtime.getSessionWithoutSource(sessionId);
    assert.equal((await service.projectEnvironmentStatus({ sessionId, session })).status, "missing-configuration");
  });
});

test("driver failures read as one plain sentence each", () => {
  const mysql = { kind: "mysql", endpoint: { host: "127.0.0.1", port: 3306, database: "django", username: "root", password: "" } };
  const pg = { kind: "postgresql", endpoint: { host: "127.0.0.1", port: 5432, database: "rails", username: "rails", password: "x" } };
  const cases = [
    [{ code: "ECONNREFUSED" }, mysql, "not-running", /Nothing is answering at 127\.0\.0\.1:3306/u],
    [{ code: "ENOTFOUND" }, mysql, "unreachable", /can't find a computer/u],
    [{ errno: 1698, message: "Access denied for user 'root'@'localhost'" }, mysql, "login-method", /administrator account/u],
    [{ errno: 1251, message: "Client does not support authentication protocol" }, mysql, "login-method", /sign in a way/u],
    [{ errno: 1045 }, mysql, "wrong-login", /didn't accept the user “root”/u],
    [{ errno: 1049 }, mysql, "database-missing", /no database called django/u],
    [{ errno: 1044 }, mysql, "no-access", /isn't allowed to use the database django/u],
    [{ code: "28P01" }, pg, "wrong-login", /didn't accept the user “rails”/u],
    [{ code: "3D000" }, pg, "database-missing", /no database called rails/u],
    [{ code: "28000", message: "Peer authentication failed for user \"rails\"" }, pg, "login-method", /computer's own account/u],
    [{ code: "28000", message: "role \"rails\" does not exist" }, pg, "wrong-login", /no user called “rails”/u],
    [{ message: "SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string" }, pg, "wrong-login", /wants a password/u]
  ];
  for (const [error, context, state, message] of cases) {
    const failure = describeFailure(error, context);
    assert.equal(failure.state, state, JSON.stringify(error));
    assert.match(failure.message, message);
  }
});

test("a port nobody listens on is reported as not running, quickly", async () => {
  // Below the ephemeral range, where no other process's listen(0) or outgoing connection is given it meanwhile.
  const port = await portBelowEphemeralRange();
  for (const kind of ["mysql", "postgresql"]) {
    // "Quickly" means the refusal answers, not the check's timeout: a check that waited out its timeout would answer
    // "unreachable" a minute later. The state proves which one answered, however busy the machine is.
    const result = await checkDatabaseServer({ kind, timeoutMs: 60_000,
      endpoint: { host: "127.0.0.1", port, database: "app", username: "app", password: "x" } });
    assert.equal(result.state, "not-running", kind);
  }
  assert.equal((await checkDatabaseServer({ kind: "mysql", endpoint: null })).state, "incomplete");
});

test("a server that takes the connection and never answers is reported as not answering in time, by both drivers", async (t) => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  for (const kind of ["mysql", "postgresql"]) {
    const result = await checkDatabaseServer({ kind, timeoutMs: 200,
      endpoint: { host: "127.0.0.1", port, database: "app", username: "app", password: "x" } });
    assert.equal(result.state, "unreachable", `${kind}: ${result.message}`);
    assert.match(result.message, /didn't answer in time/u, kind);
  }
});

test("commands: per computer, never for an administrator, quoted safely", () => {
  const apt = databaseServerGuide({ kind: "postgresql", family: "apt" });
  assert.equal(apt.install.command, "sudo apt install postgresql");
  assert.match(apt.install.note, /computer password/u);
  assert.equal(apt.create, null);
  const brew = databaseServerGuide({ kind: "mysql", family: "brew", database: "shop", username: "shop", password: "pw" });
  assert.equal(brew.install.command, "brew install mariadb && brew services start mariadb");
  assert.match(brew.create.command, /^mariadb <<'SQL'\n/u);
  assert.equal(brew.create.note, "");
  assert.match(brew.guideUrl, /set-up-macos\.md#databases$/u);
  const other = databaseServerGuide({ kind: "mysql", family: "", database: "shop", username: "shop", password: "pw" });
  assert.equal(other.install, null);
  assert.match(other.guideUrl, /set-up-linux\.md#databases$/u, "Fedora and Arch lines live in the Linux guide");
  assert.match(other.create.command, /^sudo mariadb <<'SQL'\n/u, "root signs in through the system account");
  assert.match(databaseServerGuide({ kind: "postgresql", family: "", database: "a", username: "a", password: "p" }).create.command,
    /^sudo -u postgres psql <<'SQL'\n/u);

  assert.equal(isAdminUser("root"), true);
  assert.equal(databaseServerGuide({ kind: "mysql", family: "apt", database: "d", username: "root", password: "p" }).create, null);
  assert.deepEqual(testDatabaseNames("django"), ["test_django", "django_test"]);
  assert.deepEqual(testDatabaseNames("django", "django_ci"), ["django_ci"]);

  const mysql = databaseServerGuide({ kind: "mysql", family: "apt", database: "we`ird", username: "o'neil", password: "a'b\\c" }).create.command;
  assert.match(mysql, /^sudo mariadb <<'SQL'\n/u);
  assert.match(mysql, /CREATE DATABASE IF NOT EXISTS `we``ird`/u);
  assert.match(mysql, /'o''neil'@'%' IDENTIFIED BY 'a''b\\\\c'/u);
  assert.match(mysql, /\nSQL$/u);
  const pg = databaseServerGuide({ kind: "postgresql", family: "apt", database: "app", username: "app", password: "it's" }).create.command;
  assert.match(pg, /^sudo -u postgres psql <<'SQL'\n/u);
  assert.match(pg, /ALTER ROLE "app" LOGIN CREATEDB PASSWORD 'it''s';/u);
  assert.match(pg, /\\gexec\nSQL$/u);
});

test("the MariaDB command grants each test database's numbered copies, so a JSKIT run takes several test files at once", () => {
  const command = databaseServerGuide({ kind: "mysql", family: "apt", database: "shop", username: "shop", password: "pw",
    testDatabase: "shop_test" }).create.command;
  // The database and its test database, each named exactly (an escaped _ is a literal one in a GRANT), then the test
  // database's copies shop_test_1 to shop_test_99: an escaped _ and one or two characters.
  assert.match(command, /\nGRANT ALL PRIVILEGES ON `shop`\.\* TO 'shop'@'%';\nGRANT ALL PRIVILEGES ON `shop\\_test`\.\* TO 'shop'@'%';\n/u);
  assert.match(command, /\nGRANT ALL PRIVILEGES ON `shop\\_test\\__`\.\* TO 'shop'@'%';\nGRANT ALL PRIVILEGES ON `shop\\_test\\___`\.\* TO 'shop'@'%';\nSQL$/u);
  assert.equal(command.match(/GRANT/gu).length, 4);
  // Both usual names when none is declared.
  assert.deepEqual(databaseServerGuide({ kind: "mysql", family: "apt", database: "dj", username: "dj", password: "pw" }).create.command
    .match(/ON `[^`]*\\__`/gu), ["ON `test\\_dj\\__`", "ON `dj\\_test\\__`"]);
  // A % or \ in the name is literal too (a name too long for its copies' grants is refused: the test below).
  assert.deepEqual(copyGrantNames("a%b\\c"), ["a\\%b\\\\c\\__", "a\\%b\\\\c\\___"]);
  assert.deepEqual(copyGrantNames("x".repeat(60)), [`${"x".repeat(60)}\\__`, `${"x".repeat(60)}\\___`]);
  assert.doesNotMatch(databaseServerGuide({ kind: "postgresql", family: "apt", database: "app", username: "app", password: "pw" })
    .create.command, /GRANT/u, "PostgreSQL's CREATEDB already covers the copies");
});

test("each MariaDB grant names one database exactly, and a name a grant can't hold escaped is refused with its fix", () => {
  const guide = (input) => databaseServerGuide({ kind: "mysql", family: "apt", username: "shop", password: "pw", ...input });
  // In a GRANT's database name _ and % are wildcards: `shop_dev` as it is would also grant shopxdev.
  const command = guide({ database: "shop_dev", testDatabase: "shop_dev_test" }).create.command;
  assert.deepEqual(command.match(/(?<=\nGRANT ALL PRIVILEGES ON )`[^`]*`(?=\.\* TO 'shop'@'%';\n)/gu),
    ["`shop\\_dev`", "`shop\\_dev\\_test`", "`shop\\_dev\\_test\\__`", "`shop\\_dev\\_test\\___`"]);
  assert.match(command, /CREATE DATABASE IF NOT EXISTS `shop_dev` CHARACTER SET utf8mb4;/u, "CREATE takes the name as it is");
  assert.match(guide({ database: "50%\\x", testDatabase: "t" }).create.command, /\nGRANT ALL PRIVILEGES ON `50\\%\\\\x`\.\* TO /u);
  assert.equal(guide({ database: "shop" }).refusal, "");

  // A grant names at most 64 characters, each escaping \ counted: 21 underscores and 22 letters are 64.
  const fits = `${"a_".repeat(21)}b`;
  assert.match(guide({ database: fits, testDatabase: "t" }).create.command, /\nGRANT ALL PRIVILEGES ON `(a\\_){21}b`\.\* TO /u);
  const database = guide({ database: `${fits}c`, testDatabase: "t", databaseVariable: "DB_NAME" });
  assert.equal(database.create, null);
  assert.match(database.refusal, new RegExp(`database “${fits}c”`, "u"));
  assert.match(database.refusal, /needs 65/u);
  assert.match(database.refusal, /Shorten DB_NAME/u);
  // A declared test database names its own variable; a guessed one is named from the database, so that's the fix.
  const declared = guide({ database: "shop", testDatabase: `${fits}c`, testDatabaseVariable: "TEST_DB_NAME" });
  assert.equal(declared.create, null);
  assert.match(declared.refusal, new RegExp(`test database “${fits}c”`, "u"));
  assert.match(declared.refusal, /Shorten TEST_DB_NAME/u);
  const guessed = guide({ database: "x".repeat(59), databaseVariable: "DB_NAME", testDatabaseVariable: "TEST_DB_NAME" });
  assert.equal(guessed.create, null, "test_ and 59 letters are 64 characters, 65 escaped");
  assert.match(guessed.refusal, new RegExp(`test database “test_${"x".repeat(59)}”`, "u"));
  assert.match(guessed.refusal, /Shorten DB_NAME/u);
  // A test database's numbered copies need 4 more: its escaped name, \_ and two characters. One whose own name fits
  // but whose copies don't gets no command either, rather than one that silently grants no copies.
  const copies = guide({ database: "shop", testDatabase: "x".repeat(61), testDatabaseVariable: "TEST_DB_NAME" });
  assert.equal(copies.create, null);
  assert.match(copies.refusal, new RegExp(`test database “${"x".repeat(61)}”`, "u"));
  assert.match(copies.refusal, /numbered copies/u);
  assert.match(copies.refusal, /needs 65/u);
  assert.match(copies.refusal, /Shorten TEST_DB_NAME/u);
  assert.notEqual(guide({ database: "shop", testDatabase: "x".repeat(60) }).create, null);
  assert.equal(guide({ database: "x".repeat(55) }).create, null, "test_ and 55 letters are 61 escaped, 65 with a copy's suffix");
  assert.notEqual(guide({ database: "x".repeat(54) }).create, null);
  // Without the variables' names the fix still reads as a sentence; PostgreSQL grants nothing, so it refuses nothing.
  assert.match(guide({ database: `${fits}c` }).refusal, /Shorten the database name/u);
  assert.equal(databaseServerGuide({ kind: "postgresql", family: "apt", database: `${fits}c`, username: "a", password: "p" }).refusal, "");
});
