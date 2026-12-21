import assert from "node:assert/strict";
import test from "node:test";

import {
  DATABASE_TEST_COMPANION_BINDINGS,
  normalizeResourceEnvironment
} from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { browserSuiteDatabaseEnvironment } from "../../packages/vibe64-project/src/server/browserSuiteDatabaseEnvironment.js";

// The host's extra test user: a companion of a database's test binding, under fixed names no Stack declares.

function databaseResource(optionalBindings = { testDatabase: "TEST_DB_NAME" }) {
  return {
    component: "application",
    resource: {
      environmentAlternatives: [{
        allowEmpty: ["password"],
        bindings: {
          database: "DB_NAME", host: "DB_HOST", password: "DB_PASSWORD", port: "DB_PORT", username: "DB_USER"
        },
        preferred: true
      }],
      id: "database",
      kind: "mysql",
      optionalBindings
    }
  };
}

const connection = { database: "app_dev", host: "127.0.0.1", password: "pw-app", port: "3306", username: "app" };
const grantee = { testGranteePassword: "pw-grantee", testGranteeUser: "app_grantee" };

function provided(values) {
  return {
    contract: "vibe64.resource-environment.v2",
    databaseToolEnvironment: {
      contract: "vibe64.database-tool-environment.v1",
      kind: "mysql",
      read: { database: "app_dev", host: "127.0.0.1", password: "pw-reader", port: 3306, username: "app_reader" },
      write: { database: "app_dev", host: "127.0.0.1", password: "pw-app", port: 3306, username: "app" }
    },
    resourceValues: [{ declaration: { component: "application", id: "database", kind: "mysql" }, values }]
  };
}

test("the host's extra test user maps to its fixed names for a database that binds testDatabase", () => {
  assert.deepEqual(DATABASE_TEST_COMPANION_BINDINGS, {
    testGranteePassword: "TEST_DB_GRANTEE_PASSWORD",
    testGranteeUser: "TEST_DB_GRANTEE_USER"
  });
  const normalized = normalizeResourceEnvironment(
    [databaseResource()],
    provided({ ...connection, testDatabase: "app_test", ...grantee })
  );
  assert.deepEqual(normalized.environment, {
    DB_HOST: "127.0.0.1", DB_NAME: "app_dev", DB_PASSWORD: "pw-app", DB_PORT: "3306", DB_USER: "app",
    TEST_DB_GRANTEE_PASSWORD: "pw-grantee", TEST_DB_GRANTEE_USER: "app_grantee", TEST_DB_NAME: "app_test"
  });
  assert.equal(normalized.sources.TEST_DB_GRANTEE_USER, "vibe64-host:managed-resource:mysql:database");
  // A host that supplies no extra test user leaves both names out.
  const without = normalizeResourceEnvironment([databaseResource()], provided({ ...connection, testDatabase: "app_test" }));
  assert.equal(Object.hasOwn(without.environment, "TEST_DB_GRANTEE_USER"), false);
  assert.equal(Object.hasOwn(without.environment, "TEST_DB_GRANTEE_PASSWORD"), false);
});

test("the host's extra test user is refused for a database that does not bind testDatabase", () => {
  for (const optionalBindings of [{}, { browserTestDatabase: "BROWSER_TEST_DB_NAME" }]) {
    for (const values of [grantee, { testGranteeUser: grantee.testGranteeUser }, { testGranteePassword: grantee.testGranteePassword }]) {
      assert.throws(
        () => normalizeResourceEnvironment([databaseResource(optionalBindings)], provided({ ...connection, ...values })),
        { code: "vibe64_resource_environment_semantic_undeclared" }
      );
    }
  }
});

test("the extra test user's password is a secret wherever the database password is, and its user name is not", () => {
  const normalized = normalizeResourceEnvironment(
    [databaseResource()],
    provided({ ...connection, testDatabase: "app_test", ...grantee })
  );
  assert.deepEqual([...normalized.secretKeys].sort(), ["DB_PASSWORD", "TEST_DB_GRANTEE_PASSWORD"]);
});

test("a browser suite's environment leaves out the host's extra test user", () => {
  const resource = databaseResource({ browserTestDatabase: "BROWSER_TEST_DB_NAME", testDatabase: "TEST_DB_NAME" });
  const development = {
    BROWSER_TEST_DB_NAME: "app_browser", DB_HOST: "127.0.0.1", DB_NAME: "app_dev", DB_PASSWORD: "pw-app",
    DB_PORT: "3306", DB_USER: "app", TEST_DB_GRANTEE_PASSWORD: "pw-grantee", TEST_DB_GRANTEE_USER: "app_grantee",
    TEST_DB_NAME: "app_test"
  };
  for (const testData of [true, false]) {
    // The suite's own value wins over the generated .env, so an empty one keeps the user from its process.
    const suite = { ...development, ...browserSuiteDatabaseEnvironment([resource], development, { testData }) };
    assert.equal(suite.TEST_DB_GRANTEE_USER, "");
    assert.equal(suite.TEST_DB_GRANTEE_PASSWORD, "");
  }
  // An Env without the extra test user gets no name for it.
  const { TEST_DB_GRANTEE_PASSWORD: _password, TEST_DB_GRANTEE_USER: _user, ...withoutGrantee } = development;
  const suite = browserSuiteDatabaseEnvironment([resource], withoutGrantee, { testData: true });
  assert.equal(Object.hasOwn(suite, "TEST_DB_GRANTEE_USER"), false);
  assert.equal(Object.hasOwn(suite, "TEST_DB_GRANTEE_PASSWORD"), false);
});
