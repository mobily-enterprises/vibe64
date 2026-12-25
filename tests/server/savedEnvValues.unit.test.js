import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createService } from "../../packages/vibe64-project/src/server/service.js";
import { NO_SAVED_ENV_VALUES, assertSavedEnvValues } from "../../packages/vibe64-project/src/server/savedEnvValues.js";
import { createStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { __testables } from "../../packages/vibe64-core/src/server/runtimeConfig.js";
import { sourceMetadata, sourcePath, withTemporaryRoot, projectServiceCollaborators } from "./vibe64TestHelpers.js";

const { runtimeConfigViewRecord } = __testables;

function project(targetRoot, options = {}) {
  return createService({ ...projectServiceCollaborators(), logger: console,
    env: {},
    projectContext: createStudioProjectContext({
      env: {},
      explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"),
      explicitSystemRoot: path.join(path.dirname(targetRoot), "system"),
      explicitTargetRoot: targetRoot,
      home: path.dirname(targetRoot)
    }),
    ...options
  });
}

// A neutral host: public must show only what the host says.
function testVault(values = [], { fail = null } = {}) {
  const calls = [];
  return {
    calls,
    label: "Test vault",
    async valuesForProject(input) {
      calls.push(input);
      if (fail) throw fail;
      return { contract: "vibe64.saved-env-values.v1", values };
    }
  };
}

// The host's saved values for one service, which a test replaces as the host's
// values change.
function hostVault(initial = NO_SAVED_ENV_VALUES) {
  let current = initial;
  return {
    use(next) { current = next; },
    get label() { return current.label; },
    valuesForProject: (input) => current.valuesForProject(input)
  };
}

const declaration = (resources = []) => () => ({
  components: [],
  environmentDefaults: [{ name: "PAYMENTS_MODE", value: "test" }],
  files: [],
  resources,
  status: "ready"
});

function record(env, key) {
  return env.records.find((candidate) => candidate.key === key);
}

test("without a provider Env is unchanged and a provider must have the full shape", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot, { inspectEnvironment: declaration() });
    const state = await service.readEnv({ environment: "dev" });
    assert.equal(state.ok, true);
    assert.equal(state.env.records.some((candidate) => candidate.source === "vibe64-host:saved-value"), false);
    assert.throws(() => assertSavedEnvValues({ label: "Test vault" }), TypeError);
    assert.throws(() => assertSavedEnvValues({ ...testVault(), label: "" }), TypeError);
    assertSavedEnvValues(testVault());
    assertSavedEnvValues(null);
  });
});

test("linked values become non-editable rows with the host's label, beat Stack defaults and stale user values", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const host = hostVault();
    const service = project(targetRoot, { inspectEnvironment: declaration(), savedEnvValues: host });
    const saved = await service.saveEnvUserValues({ environment: "dev", values: { PAYMENTS_KEY: { value: "typed-before-linking" } } });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const vault = testVault([
      { key: "PAYMENTS_KEY", value: "sk_test_linked", secret: true, label: "From Test vault: Payments — main" },
      { key: "PAYMENTS_MODE", value: "live", secret: false, label: "From Test vault: Payments — main" },
      { key: "PUBLIC_TOKEN", value: "pk_public", secret: false },
      { key: "VIBE64_PRIVATE", value: "never" },
      { key: "NODE_OPTIONS", value: "--require evil" },
      // Names a host gives a process itself: a development server refuses to start with SIDE_EFFECTS and
      // STAGING_REACHES_REAL_PEOPLE, and a host's Staging refuses V64_MACHINE_PROFILE, which it sets itself.
      { key: "APP_ENV", value: "production", secret: false },
      { key: "SIDE_EFFECTS", value: "real", secret: false },
      { key: "STAGING_REACHES_REAL_PEOPLE", value: "true", secret: false },
      { key: "V64_MACHINE_PROFILE", value: "production", secret: false }
    ]);
    host.use(vault);

    const { env } = await service.readEnv({ environment: "dev" });
    assert.deepEqual(record(env, "PAYMENTS_KEY"), {
      editable: false, key: "PAYMENTS_KEY", label: "From Test vault: Payments — main", missing: false, owner: "system",
      requiredFor: [], scope: "dev", secret: true, source: "vibe64-host:saved-value", value: "********", valuePresent: true
    });
    assert.equal(record(env, "PAYMENTS_MODE").value, "live", "a linked value replaces the Stack default");
    assert.equal(record(env, "PUBLIC_TOKEN").label, "Test vault", "the host's own label is the fallback provenance");
    assert.equal(record(env, "PUBLIC_TOKEN").secret, false);
    assert.equal(record(env, "VIBE64_PRIVATE"), undefined);
    assert.equal(record(env, "NODE_OPTIONS"), undefined);
    for (const hostOnly of ["APP_ENV", "SIDE_EFFECTS", "STAGING_REACHES_REAL_PEOPLE", "V64_MACHINE_PROFILE"]) {
      assert.equal(record(env, hostOnly), undefined, `${hostOnly} is never an Env value`);
    }
    assert.equal(vault.calls.at(-1).projectContextRoot, targetRoot);

    const environment = await service.projectInspectionEnvironment({});
    assert.equal(environment.PAYMENTS_KEY, "sk_test_linked");
    assert.equal(environment.PAYMENTS_MODE, "live");
    assert.equal(environment.NODE_OPTIONS, undefined);
    assert.equal(environment.STAGING_REACHES_REAL_PEOPLE, undefined);
    assert.equal(environment.V64_MACHINE_PROFILE, undefined);

    const refused = await service.saveEnvUserValues({ environment: "dev", values: { PAYMENTS_KEY: { value: "typed" } } });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "vibe64_env_value_linked");
    assert.equal(refused.error, "PAYMENTS_KEY is linked to a saved value. Unlink it before entering a value here.");

    const staging = await service.readEnv({ environment: "staging" });
    assert.equal(staging.env.records.some((candidate) => candidate.source === "vibe64-host:saved-value"), false,
      "saved values reach Development only through this seam");
  });
});

test("secret linked values stay out of the resource configuration fingerprint values", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const host = hostVault(testVault([{ key: "API_TOKEN", value: "first", secret: true }]));
    const service = project(targetRoot, { inspectEnvironment: declaration(), savedEnvValues: host });
    const first = await service.projectInspectionEnvironment({ includeResourceConfiguration: true });
    host.use(testVault([{ key: "API_TOKEN", value: "rotated", secret: true }]));
    const second = await service.projectInspectionEnvironment({ includeResourceConfiguration: true });
    assert.equal(second.environment.API_TOKEN, "rotated");
    assert.equal(first.resourceConfigurationFingerprint, second.resourceConfigurationFingerprint);
    host.use(testVault([{ key: "API_TOKEN", value: "first", secret: false }]));
    assert.notEqual((await service.projectInspectionEnvironment({ includeResourceConfiguration: true })).resourceConfigurationFingerprint,
      first.resourceConfigurationFingerprint);
  });
});

// A failed preview identity command's message hid the development Env's values only by their names, so STRIPE_SK
// marked secret was printed; the Env's secret keys are what the person and the host marked, names only as the default.
test("the Env's secret keys are those marked secret, typed or linked, whatever their names", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const service = project(targetRoot, { inspectEnvironment: declaration(), savedEnvValues: testVault([
      { key: "PAYMENTS_KEY", value: "sk_test_linked", secret: true },
      { key: "PUBLIC_TOKEN", value: "pk_public", secret: false }
    ]) });
    const saved = await service.saveEnvUserValues({ environment: "dev", values: {
      APP_URL: { value: "http://127.0.0.1:4100" },
      DB_PASSWORD: { value: "typed-password" },
      STRIPE_SK: { secret: true, value: "sk_live_typed" }
    } });
    assert.equal(saved.ok, true, JSON.stringify(saved));

    assert.deepEqual((await service.projectEnvironmentSecretKeys({})).sort(), ["DB_PASSWORD", "PAYMENTS_KEY", "STRIPE_SK"]);
  });
});

test("a managed resource binding wins over a linked value of the same name", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "saved-collision";
    await mkdir(path.join(sourcePath(targetRoot, sessionId), ".git", "info"), { recursive: true });
    const resource = { component: "example", resource: { id: "service", kind: "example",
      environmentAlternatives: [{ preferred: true, bindings: { endpoint: "SERVICE_ENDPOINT" } }] } };
    const provided = () => ({ contract: "vibe64.resource-environment.v2", ok: true, prepared: true,
      resourceValues: [{ declaration: { component: "example", id: "service", kind: "example" }, values: { endpoint: "https://managed.example.test" } }] });
    const service = project(targetRoot, { inspectEnvironment: declaration([resource]),
      savedEnvValues: testVault([{ key: "SERVICE_ENDPOINT", value: "https://linked.example.test", secret: false }]),
      resourceEnvironmentProvider: { managedDevelopmentDatabase: true,
        environmentForProvisionedResources: provided, environmentForResources: provided } });
    const runtime = await service.createRuntimeWithoutSource();
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });

    assert.equal((await service.projectInspectionEnvironment({ sessionId })).SERVICE_ENDPOINT, "https://managed.example.test");
    const row = record((await service.readEnv({ environment: "dev", sessionId })).env, "SERVICE_ENDPOINT");
    assert.equal(row.value, "https://managed.example.test");
    assert.match(row.source, /^vibe64-host:managed-resource/u);
  });
});

test("a failing or malformed provider fails the read instead of dropping values", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const host = hostVault(testVault([], { fail: new Error("The vault is locked.") }));
    const service = project(targetRoot, { inspectEnvironment: declaration(), savedEnvValues: host });
    const failed = await service.readEnv({ environment: "dev" });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "vibe64_saved_env_values_unavailable");
    assert.equal(failed.error, "The vault is locked.");
    await assert.rejects(() => service.projectInspectionEnvironment({}), { code: "vibe64_saved_env_values_unavailable" });
    for (const values of [[{ key: "1BAD", value: "x" }], [{ key: "A", value: 3 }], [{ key: "A", value: "x" }, { key: "A", value: "y" }]]) {
      host.use(testVault(values));
      assert.equal((await service.readEnv({ environment: "dev" })).code, "vibe64_saved_env_values_unavailable");
    }
    host.use({ ...testVault(), valuesForProject: async () => ({ contract: "other", values: [] }) });
    assert.equal((await service.readEnv({ environment: "dev" })).code, "vibe64_saved_env_values_unavailable");
  });
});

test("records carry an optional one-line label for display only", () => {
  assert.equal(runtimeConfigViewRecord({ key: "A", value: "x", owner: "system", label: "From a host" }).label, "From a host");
  assert.equal(Object.hasOwn(runtimeConfigViewRecord({ key: "A", value: "x" }), "label"), false);
  assert.throws(() => runtimeConfigViewRecord({ key: "A", label: "two\nlines" }), { code: "vibe64_runtime_config_label_invalid" });
  assert.throws(() => runtimeConfigViewRecord({ key: "A", label: "x".repeat(201) }), { code: "vibe64_runtime_config_label_invalid" });
});
