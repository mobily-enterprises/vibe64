import assert from "node:assert/strict";
import test from "node:test";
import {
  NO_STAGING_ENVIRONMENT,
  assertStagingEnvironmentProvider,
  offersStagingEnvironment
} from "../../packages/vibe64-terminals/src/server/stagingEnvironment.js";

// A host's staging Env provider is checked when the terminals feature receives it, so a partial one stops the host at
// startup, not later with "x is not a function" inside the agent's Env command.

const OPERATIONS = [
  "readRecords",
  "readStagingStatus",
  "readStagingValues",
  "openStagingSsh",
  "isUserValueRecord",
  "setVariable",
  "removeVariable"
];

const fullProvider = () => Object.fromEntries(OPERATIONS.map(name => [name, async () => ({})]));

test("a host may give a full staging Env provider, or none", () => {
  assert.doesNotThrow(() => assertStagingEnvironmentProvider(fullProvider()));
  assert.doesNotThrow(() => assertStagingEnvironmentProvider(null));
  assert.doesNotThrow(() => assertStagingEnvironmentProvider(undefined));
});

test("a staging Env provider missing any one operation is refused, naming every operation it must expose", () => {
  for (const missing of OPERATIONS) {
    const provider = fullProvider();
    delete provider[missing];
    assert.throws(
      () => assertStagingEnvironmentProvider(provider),
      error => error instanceof TypeError
        && error.message === `Vibe64 staging Env provider must expose ${OPERATIONS.map(name => `${name}()`).join(", ")}, or be null.`,
      missing
    );
    assert.throws(() => assertStagingEnvironmentProvider({ ...provider, [missing]: "not a function" }), TypeError, missing);
  }
  assert.throws(() => assertStagingEnvironmentProvider("provider"), TypeError);
  assert.throws(() => assertStagingEnvironmentProvider({}), TypeError);
});

test("the agent's Env command offers staging only for a provider the host gave", () => {
  assert.equal(offersStagingEnvironment(NO_STAGING_ENVIRONMENT), false);
  assert.equal(offersStagingEnvironment(fullProvider()), true);
  for (const name of OPERATIONS) {
    assert.equal(typeof NO_STAGING_ENVIRONMENT[name], "function", name);
  }
});
