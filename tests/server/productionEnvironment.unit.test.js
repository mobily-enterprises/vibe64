import assert from "node:assert/strict";
import test from "node:test";
import {
  NO_PRODUCTION_ENVIRONMENT,
  PRODUCTION_UNAVAILABLE_REASON,
  assertProductionEnvironmentProvider,
  offersProductionEnvironment
} from "../../packages/vibe64-terminals/src/server/productionEnvironment.js";

// A host's Production Env provider is checked when it is registered, so a provider that lacks an operation fails there,
// not at the first Production Env call of an agent's Env command.

const OPERATIONS = ["readRecords", "setVariable", "removeVariable", "savePersonSecret"];
const completeProvider = () => Object.fromEntries(OPERATIONS.map((name) => [name, async () => ({ ok: true })]));

test("a Production Env provider is accepted whole, or as none", () => {
  assert.doesNotThrow(() => assertProductionEnvironmentProvider(completeProvider()));
  assert.doesNotThrow(() => assertProductionEnvironmentProvider(NO_PRODUCTION_ENVIRONMENT));
  assert.doesNotThrow(() => assertProductionEnvironmentProvider(null));
  assert.doesNotThrow(() => assertProductionEnvironmentProvider(undefined));
});

test("a Production Env provider missing an operation, or not an object, is refused naming the operations", () => {
  const message = "Vibe64 Production Env provider must expose readRecords(), setVariable(), removeVariable(), savePersonSecret(), or be null.";
  for (const operation of OPERATIONS) {
    const provider = completeProvider();
    delete provider[operation];
    assert.throws(() => assertProductionEnvironmentProvider(provider), { name: "TypeError", message }, `without ${operation}`);
    assert.throws(() => assertProductionEnvironmentProvider({ ...provider, [operation]: "not a function" }), { message }, `${operation} that is no function`);
  }
  assert.throws(() => assertProductionEnvironmentProvider({}), { message });
  for (const value of ["a provider", 7, true, () => {}]) {
    assert.throws(() => assertProductionEnvironmentProvider(value), { message }, String(value));
  }
});

test("the workspace without a Production Env is not offered one, and every one of its operations says so", async () => {
  assert.equal(offersProductionEnvironment(NO_PRODUCTION_ENVIRONMENT), false);
  assert.equal(offersProductionEnvironment(completeProvider()), true);
  for (const operation of OPERATIONS) {
    assert.deepEqual(await NO_PRODUCTION_ENVIRONMENT[operation](), {
      ok: false, code: "vibe64_agent_env_command_production_unavailable", error: PRODUCTION_UNAVAILABLE_REASON
    }, operation);
  }
});
