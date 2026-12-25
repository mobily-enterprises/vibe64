import assert from "node:assert/strict";
import test from "node:test";

import { applicationDatabaseToolEnvironment } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";

const postgres = {
  component: "application",
  resource: {
    environmentAlternatives: [{
      allowEmpty: ["password"],
      bindings: { database: "APP_DATABASE", host: "APP_DATABASE_HOST", password: "APP_DATABASE_PASSWORD", port: "APP_DATABASE_PORT", username: "APP_DATABASE_USERNAME" },
      preferred: true
    }, {
      allowEmpty: [],
      bindings: { url: "APP_DATABASE_URL" },
      preferred: false
    }],
    id: "database",
    kind: "postgresql",
    optionalBindings: {}
  }
};

test("an incomplete database environment names the Env names still missing and where to set them", () => {
  const refusal = (environment) => {
    try {
      applicationDatabaseToolEnvironment([postgres], environment);
    } catch (error) {
      return error;
    }
    return assert.fail("the incomplete environment was accepted");
  };
  const error = refusal({ APP_DATABASE: "shop", APP_DATABASE_PASSWORD: "", APP_DATABASE_PORT: "5432", APP_DATABASE_USERNAME: "shop" });
  assert.equal(error.code, "vibe64_session_database_environment_incomplete");
  assert.match(error.message, /APP_DATABASE_HOST/u);
  assert.doesNotMatch(error.message, /APP_DATABASE_PORT|APP_DATABASE_USERNAME|APP_DATABASE_PASSWORD/u, "a name already set, or allowed empty, is not asked for");
  assert.match(error.message, /Env/u);
  // Nothing set: the preferred alternative is the one asked for, in full.
  assert.match(refusal({}).message, /APP_DATABASE, APP_DATABASE_HOST, APP_DATABASE_PASSWORD, APP_DATABASE_PORT, APP_DATABASE_USERNAME/u);
});

test("a Stack with no supported database says what to declare", () => {
  assert.throws(() => applicationDatabaseToolEnvironment([], {}), (error) => (
    error.code === "vibe64_session_database_undeclared" && /Declare a MySQL, PostgreSQL or SQLite database in the Stack/u.test(error.message)
  ));
});
