import assert from "node:assert/strict";
import test from "node:test";

import { secretsBeforeDeploy, secretsUnderLease } from "../../packages/vibe64-deploy/src/deploySecrets.js";
import { needsProblem } from "../../packages/vibe64-deploy/src/needs.js";
import { settingsPerService, stackSettingsPerService } from "../../packages/vibe64-deploy/src/package.js";
import {
  SECRET_ERRORS, ensureGenerated, generatedSecretValue, maskingReport, missingSecrets, moveSealed, productionSecretsOf, secretNameProblem,
  secretServices, secretValueProblem, secretsHash
} from "../../packages/vibe64-deploy/src/secrets.js";
import { valuesDue, valuesOf } from "../../packages/vibe64-deploy/src/serviceValues.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// The rules every provider's secrets share (secrets.js), and a Deploy's helpers (deploySecrets.js, and what a service is
// given of them, serviceValues.js), against a provider made of plain functions that keeps each call it is asked: nothing
// here reaches a network.

const network = refuseNetwork();
test.after(() => network.restore());

// A shop with a public web service reaching an internal jobs service, a database it binds, a mail server the person
// supplies, a generated secret and a setup code.
const NEEDS = Object.freeze({
  services: [
    { id: "web", exposure: "public", reached: "any", instances: { min: 1, max: 2, start: 1 }, atLeast: null, reaches: [{ service: "jobs", setting: "JOBS_URL" }], settings: { SHOP_MODE: "live" }, sandbox: [] },
    { id: "jobs", exposure: "internal", reached: "any", instances: { min: 1, max: 1, start: 1 }, atLeast: null, reaches: [], settings: {}, sandbox: [] }
  ],
  resources: [{ id: "database", kind: "postgresql", bindings: { host: "DB_HOST", password: "DB_PASSWORD" } }],
  supplied: [{ id: "mail", kind: "smtp", settings: ["SMTP_HOST", "SMTP_PASSWORD", "SMTP_REPLY_TO"], allowEmpty: ["SMTP_REPLY_TO"] }],
  generatedSecrets: ["SESSION_SECRET"],
  setupCode: "SETUP_CODE"
});
const SENTINEL = "sentinel-value-7f3a9c";

/** A provider of plain functions, each call kept: `fail(call, error)` makes the next calls of one throw. */
function fakeProvider() {
  const calls = [];
  const failures = {};
  const held = new Map();
  let revision = 0;
  const step = (call, args) => {
    calls.push([call, ...args]);
    const failure = failures[call]?.shift();
    if (failure) throw failure(args);
  };
  const raw = {
    applies: "deploy",
    list: async () => {
      step("list", []);
      return [...held].map(([name, one]) => ({ name, setAt: one.setAt, revision: one.revision }));
    },
    read: async (name, options) => {
      step("read", [name, options]);
      const one = held.get(name);
      return { name, value: one.value, setAt: one.setAt, revision: one.revision };
    },
    set: async (name, value, options) => {
      step("set", [name, value, options]);
      revision += 1;
      held.set(name, { value, setAt: "2026-12-01T00:00:00.000Z", revision: `r${revision}` });
      return { name, setAt: "2026-12-01T00:00:00.000Z", revision: `r${revision}` };
    },
    remove: async (name, options) => {
      step("remove", [name, options]);
      held.delete(name);
      return { name, removed: true };
    }
  };
  return { raw, calls, held, fail: (call, ...made) => (failures[call] ??= []).push(...made) };
}

test("the shop's needs are Production's needs shape", () => {
  assert.equal(needsProblem(NEEDS), "");
});

test("a secret's name is an environment variable's of at most 64 characters, never one a provider or Production sets", () => {
  for (const name of ["STRIPE_KEY", "a", `A${"b".repeat(63)}`, "Shop_2"]) assert.equal(secretNameProblem(name), "", name);
  for (const name of ["", "1KEY", "_KEY", "KEY-NAME", "KEY.NAME", `A${"b".repeat(64)}`, "KÉY", null, 7]) {
    assert.match(secretNameProblem(name), /a letter, then up to 63 letters, digits and underscores/u, String(name));
  }
  // Names mobilynet gives every process itself, and those bash holds read-only.
  assert.match(secretNameProblem("PATH"), /sets PATH itself/u);
  assert.match(secretNameProblem("MOBILYNET_APP"), /sets MOBILYNET_APP itself/u);
  assert.match(secretNameProblem("GIT_CONFIG_KEY_0"), /sets GIT_CONFIG_KEY_0 itself/u);
  assert.match(secretNameProblem("UID"), /read-only/u);
  // Without the needs: Production's own settings and the instance facts.
  for (const name of ["APP_ENV", "PORT", "APP_PUBLIC_URL", "TRUSTED_PROXIES", "APP_REDIRECT_HOSTS", "STAGING_REACHES_REAL_PEOPLE", "V64_SERVICE"]) {
    assert.match(secretNameProblem(name), /set by Production itself|Staging/u, name);
  }
  // With them: a resource's bound name, a service's own `- Setting`, its Reaches setting.
  for (const name of ["DB_HOST", "DB_PASSWORD", "SHOP_MODE", "JOBS_URL", "APP_ENV", "STAGING_REACHES_REAL_PEOPLE", "V64_ANY"]) {
    assert.notEqual(secretNameProblem(name, { needs: NEEDS }), "", name);
  }
  assert.equal(secretNameProblem("SMTP_PASSWORD", { needs: NEEDS }), "", "a supplied resource's setting is the person's to keep");
  // A plain Production Env entry's name is that entry's; a sealed secret's entry of the same name is not a plain one.
  const envRecords = [{ key: "SHOP_OWNERS", secret: false }, { key: "OLD_SECRET", secret: true }];
  assert.match(secretNameProblem("SHOP_OWNERS", { needs: NEEDS, envRecords }), /plain setting of the Production Env/u);
  assert.equal(secretNameProblem("OLD_SECRET", { needs: NEEDS, envRecords }), "");
});

test("a secret's value is text of 1 to 4096 characters with no NUL", () => {
  for (const value of ["x", "x".repeat(4096), "ünïcödé", "line\nbreak"]) assert.equal(secretValueProblem(value), "");
  assert.match(secretValueProblem(""), /empty/u);
  assert.match(secretValueProblem("x".repeat(4097)), /at most 4096 characters; this one has 4097/u);
  assert.match(secretValueProblem("a\u0000b"), /NUL/u);
  for (const value of [undefined, null, 7, Buffer.from("x")]) assert.notEqual(secretValueProblem(value), "");
});

test("a provider's secrets refuse a name or a value before any of its calls, with the shared codes and statuses", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  const refusal = async (promise, code) => {
    const error = await promise.then(() => assert.fail("taken"), (thrown) => thrown);
    assert.equal(error.code, code);
    assert.equal(error.status, SECRET_ERRORS[code]);
    return error;
  };
  for (const value of ["", "a\u0000b", "x".repeat(4097)]) {
    const error = await refusal(secrets.set("STRIPE_KEY", value), "secret_value_invalid");
    assert.equal(error.status, 422);
  }
  for (const name of ["1KEY", "KEY-NAME", `A${"b".repeat(64)}`, "PATH"]) {
    await refusal(secrets.set(name, SENTINEL), "secret_name_invalid");
    await refusal(secrets.read(name), "secret_name_invalid");
    await refusal(secrets.remove(name), "secret_name_invalid");
  }
  assert.deepEqual(provider.calls, [], "the provider was asked nothing");
  await secrets.set("STRIPE_KEY", "x".repeat(4096), { idempotencyKey: "k1" });
  assert.deepEqual(provider.calls.map(([call, name]) => [call, name]), [["set", "STRIPE_KEY"]]);
});

test("a provider's list is names in order, never a value; a read carries the code only when one is given", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  await secrets.set("ZEBRA", SENTINEL);
  await secrets.set("APPLE", SENTINEL);
  const listed = await secrets.list();
  assert.deepEqual(listed.map((one) => one.name), ["APPLE", "ZEBRA"]);
  assert.deepEqual(Object.keys(listed[0]).sort(), ["name", "restoreOnly", "revision", "setAt"]);
  assert.ok(!JSON.stringify(listed).includes(SENTINEL));
  assert.equal(listed[0].restoreOnly, false);
  await secrets.read("APPLE");
  await secrets.read("APPLE", { authenticatorCode: 123456 });
  assert.deepEqual(provider.calls.filter(([call]) => call === "read").map(([, , options]) => options), [{}, { authenticatorCode: "123456" }]);
  assert.equal(secrets.applies, "deploy");
  assert.throws(() => productionSecretsOf({ ...provider.raw, applies: "later" }), /next Deploy or now/u);
});

test("a write another writer moved is tried again, at most three times, then refused secret_conflict", async () => {
  const conflict = () => Object.assign(new Error("Another writer moved it."), { code: "secret_conflict", status: 409 });
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  provider.fail("set", conflict, conflict);
  assert.equal((await secrets.set("STRIPE_KEY", SENTINEL)).name, "STRIPE_KEY");
  assert.equal(provider.calls.filter(([call]) => call === "set").length, 3);
  provider.fail("set", conflict, conflict, conflict);
  await assert.rejects(secrets.set("STRIPE_KEY", SENTINEL), { code: "secret_conflict" });
  assert.equal(provider.calls.filter(([call]) => call === "set").length, 6);
  provider.fail("remove", conflict, conflict, conflict);
  await assert.rejects(secrets.remove("STRIPE_KEY"), { code: "secret_conflict" });
});

test("a provider that echoes the value it was sent puts it in no refusal: message, details, stack and cause all say [secret]", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  provider.fail("set", ([name, value]) => Object.assign(new Error(`Refused ${name}=${value}`), {
    code: "validation_failed", status: 422, details: { fieldErrors: { value: `bad: ${value}`, quoted: JSON.stringify(value) } }, cause: new Error(`inner ${value}`)
  }));
  const quoted = `${SENTINEL}"with\\quotes`;
  const error = await secrets.set("STRIPE_KEY", quoted).then(() => assert.fail("taken"), (thrown) => thrown);
  const said = JSON.stringify({ message: error.message, details: error.details, stack: error.stack, cause: error.cause?.message });
  assert.ok(!said.includes(SENTINEL), said);
  assert.match(error.message, /Refused STRIPE_KEY=\[secret\]/u);
  assert.equal(error.code, "validation_failed");
});

test("each of Production's secrets goes to every service the Stack declares it secret on and each the host's scope names; one with neither to the public service alone, whatever a release's settings declare", () => {
  const servicesOf = (name, scope) => secretServices(name, { needs: NEEDS, scope });
  assert.deepEqual(servicesOf("SESSION_SECRET"), ["web", "jobs"], "a generated secret: the Stack declares it on every service");
  assert.deepEqual(servicesOf("SETUP_CODE"), ["web"], "the setup code: the public service's");
  assert.deepEqual(servicesOf("STRIPE_KEY"), ["web"], "neither declared nor scoped: the public service alone");
  assert.deepEqual(servicesOf("STRIPE_KEY", { STRIPE_KEY: ["jobs"] }), ["jobs"]);
  assert.deepEqual(servicesOf("STRIPE_KEY", { STRIPE_KEY: ["jobs", "web"] }), ["web", "jobs"], "in the needs' order");
  // A host's release settings (its Production Env entries, settingsPerService) are no second channel: the scope is the
  // host's one say, so a release declaring a name secret on every service gives it only where the scope does.
  const settings = settingsPerService(NEEDS, [{ key: "JOBS_TOKEN", secret: true, services: ["web", "jobs"] }, { key: "SHOP_OWNERS", secret: false, services: ["jobs"] }]);
  const withSettings = (name, scope) => secretServices(name, { needs: NEEDS, settings, scope });
  assert.deepEqual(withSettings("JOBS_TOKEN", { JOBS_TOKEN: ["jobs"] }), ["jobs"]);
  assert.deepEqual(withSettings("JOBS_TOKEN"), ["web"]);
  assert.deepEqual(withSettings("SHOP_OWNERS"), ["web"]);
  assert.deepEqual(servicesOf("STRIPE_KEY", { STRIPE_KEY: [] }), ["web"]);
  assert.deepEqual(servicesOf("toString", {}), ["web"], "a name an object's prototype holds is no scope's");
});

test("the names a Deploy stops on, each with the services that lack it: those the Stack requires or a supplied resource needs but allows empty, held for that service by neither a plain entry with a value nor the provider", () => {
  const lacking = (options) => missingSecrets({ needs: NEEDS, ...options }).map(({ name, services }) => `${name}: ${services.join(", ")}`);
  // From the Stack alone: the generated secret and the setup code are the Deploy's to make, Production's own and the
  // Reaches setting Production's to give; the supplied resource's settings are the public service's, as no scope names them.
  assert.deepEqual(lacking({}), ["SMTP_HOST: web", "SMTP_PASSWORD: web"]);
  // A host's release settings require nothing and give nothing more: what a service needs is the Stack's to say.
  const settings = { web: { SHOP_LICENCE: { secret: true, required: true } }, jobs: { SHOP_LICENCE: { secret: true, required: true }, SMTP_PASSWORD: { secret: true, required: false } } };
  assert.deepEqual(lacking({ settings }), ["SMTP_HOST: web", "SMTP_PASSWORD: web"]);
  const envRecords = [
    { key: "SMTP_HOST", secret: false },
    { key: "SMTP_PASSWORD", secret: true },
    { key: "SHOP_LICENCE", secret: false, valuePresent: false }
  ];
  assert.deepEqual(lacking({ envRecords }), ["SMTP_PASSWORD: web"], "a sealed copy holds nothing a Deploy gives");
  // The provider's goes where the scope says, else to the public service alone; a supplied resource's setting is wanted there.
  const listed = [{ name: "SMTP_PASSWORD", revision: "1" }];
  assert.deepEqual(lacking({ envRecords, listed }), []);
  assert.deepEqual(lacking({ envRecords, listed, scope: { SMTP_PASSWORD: ["web", "jobs"] } }), []);
  // A supplied resource's setting no one holds is lacked by the services its scope names.
  assert.deepEqual(lacking({ scope: { SMTP_PASSWORD: ["jobs"] } }), ["SMTP_HOST: web", "SMTP_PASSWORD: jobs"]);
  // A plain entry is given only to the services it names, the public one when it names none (package.js
  // settingsPerService): a setting the scope sends to jobs too is lacked there.
  const plainForWeb = [{ key: "SMTP_HOST", secret: false, services: ["web"] }, { key: "SMTP_PASSWORD", secret: false }];
  assert.deepEqual(lacking({ envRecords: plainForWeb, scope: { SMTP_HOST: ["web", "jobs"], SMTP_PASSWORD: ["web", "jobs"] } }), ["SMTP_HOST: jobs", "SMTP_PASSWORD: jobs"]);
});

test("what the Stack makes itself goes where the Stack declares it, whatever a host's scope says of it: the setup code to the public service alone, a generated secret to every service", () => {
  const scope = { SETUP_CODE: ["web", "jobs"], SESSION_SECRET: ["web"] };
  assert.deepEqual(secretServices("SETUP_CODE", { needs: NEEDS, scope }), ["web"], "no scope widens the first account's setup code to an internal service");
  assert.deepEqual(secretServices("SETUP_CODE", { needs: NEEDS, scope: { SETUP_CODE: ["jobs"] } }), ["web"]);
  assert.deepEqual(secretServices("SESSION_SECRET", { needs: NEEDS, scope }), ["web", "jobs"], "nor narrows a generated secret, which every service declares");
});

/** A deployment's adapter whose secrets are these, and what a Deploy's secrets read before it changes anything. */
const adapterOf = (secrets) => ({ title: "the stand-in", secretsOf: () => secrets });
const BEFORE = Object.freeze({
  record: { deploymentId: "dep_shop", app: "shop" }, needs: NEEDS, reading: { tell: () => {}, pause: () => {} },
  release: { settings: stackSettingsPerService(NEEDS), env: { SMTP_HOST: "smtp.example.com" } }
});

test("a Deploy whose scope gives a secret to a service the Deployment doesn't have is refused before the provider is asked anything", async () => {
  const provider = fakeProvider();
  const error = await secretsBeforeDeploy({ ...BEFORE, adapter: adapterOf(productionSecretsOf(provider.raw)), asked: { scope: { STRIPE_KEY: ["web", "billing"] } } })
    .then(() => assert.fail("taken"), (thrown) => thrown);
  assert.deepEqual([error.code, error.status], ["production_secrets_scope_invalid", 422]);
  assert.match(error.message, /^STRIPE_KEY is given to billing, which this Deployment doesn't have: its services are web, jobs\. /u);
  assert.deepEqual(provider.calls, [], "the provider was asked nothing");
});

test("a host's scope of what the Stack makes itself is no say: one naming a service there isn't refuses nothing, and under the lease the setup code reaches the public service alone", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  await secrets.set("SMTP_PASSWORD", SENTINEL);
  const adapter = adapterOf(secrets);
  const asked = { scope: { SETUP_CODE: ["web", "jobs", "site"], SESSION_SECRET: ["site"] }, makers: { SETUP_CODE: () => `setup-${SENTINEL}` } };
  const provided = await secretsBeforeDeploy({ ...BEFORE, adapter, asked });
  const given = await secretsUnderLease(provided, { asked, needs: NEEDS, title: adapter.title, keyOf: (name) => name, mask: () => {}, tell: () => {} });
  const names = (id) => given.secretRefsByService[id].map((ref) => ref.name);
  assert.deepEqual([names("web"), names("jobs")], [["SESSION_SECRET", "SETUP_CODE", "SMTP_PASSWORD"], ["SESSION_SECRET"]]);
});

test("a Deploy stops naming each setting with the services that lack it; under its lease it gives each service references to its own secrets alone, and hashes the whole list", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  for (const name of ["JOBS_TOKEN", "SMTP_PASSWORD", "STRIPE_KEY"]) await secrets.set(name, SENTINEL);
  const adapter = adapterOf(secrets);
  const lacking = await secretsBeforeDeploy({ ...BEFORE, adapter, asked: { scope: { SMTP_HOST: ["web", "jobs"] } }, release: { ...BEFORE.release, env: {} } })
    .then(() => assert.fail("taken"), (thrown) => thrown);
  assert.deepEqual([lacking.code, lacking.message, lacking.details.missing],
    ["production_secrets_missing", "Set these first: SMTP_HOST (for web, jobs).", [{ name: "SMTP_HOST", services: ["web", "jobs"] }]]);
  // A plain entry the release gives web alone is no value for jobs, which the scope sends it to.
  const webOnly = { settings: settingsPerService(NEEDS, [{ key: "SMTP_HOST", secret: false, services: ["web"] }]), env: { SMTP_HOST: "smtp.example.com" } };
  const unplaced = await secretsBeforeDeploy({ ...BEFORE, adapter, asked: { scope: { SMTP_HOST: ["web", "jobs"] } }, release: webOnly })
    .then(() => assert.fail("taken"), (thrown) => thrown);
  assert.deepEqual([unplaced.code, unplaced.details?.missing], ["production_secrets_missing", [{ name: "SMTP_HOST", services: ["jobs"] }]]);

  const asked = { scope: { SMTP_PASSWORD: ["web", "jobs"], JOBS_TOKEN: ["jobs"] }, makers: { SETUP_CODE: () => `setup-${SENTINEL}` } };
  const provided = await secretsBeforeDeploy({ ...BEFORE, adapter, asked });
  const given = await secretsUnderLease(provided, {
    asked, needs: NEEDS, title: adapter.title, keyOf: (name) => name, mask: () => {}, tell: () => {}
  });
  const listed = (await secrets.list()).map(({ name, revision }) => ({ name, revision }));
  assert.deepEqual(given.secretRefs, listed);
  assert.equal(given.secretsHash, secretsHash(listed), "the hash of the whole list, which every service's values carry");
  const own = { web: ["SESSION_SECRET", "SETUP_CODE", "SMTP_PASSWORD", "STRIPE_KEY"], jobs: ["JOBS_TOKEN", "SESSION_SECRET", "SMTP_PASSWORD"] };
  assert.deepEqual(given.secretRefsByService, Object.fromEntries(Object.entries(own).map(([id, names]) => [id, listed.filter((ref) => names.includes(ref.name))])));
});

test("a Deploy is refused before any change where a service would read more of Production's secrets than the provider lets one: those it runs now and those it is given, made ones too", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf({ ...provider.raw, readsMost: 3 });
  assert.equal(secrets.readsMost, 3);
  for (const name of ["SMTP_PASSWORD", "STRIPE_KEY"]) await secrets.set(name, SENTINEL);
  const adapter = adapterOf(secrets);
  const calls = provider.calls.length;
  const tooMany = (options) => secretsBeforeDeploy({ ...BEFORE, adapter, ...options }).then(() => assert.fail("taken"), (thrown) => thrown);
  // web: the generated secret, the setup code it makes, the mail password and Stripe's key, which no scope names.
  const made = await tooMany({ asked: { makers: { SETUP_CODE: () => "setup" } } });
  assert.deepEqual([made.code, made.status, made.details], ["production_secrets_too_many", 422, { service: "web", reads: 4, most: 3 }]);
  assert.equal(made.message, "the stand-in reads at most 3 Production secrets per service: web would read 4 while this Deploy runs, those it runs now and those it "
    + "is given. Give it fewer, then deploy to production.");
  // Stripe's key to jobs instead: two each.
  const asked = { scope: { STRIPE_KEY: ["jobs"] } };
  assert.ok(await secretsBeforeDeploy({ ...BEFORE, adapter, asked }));
  // jobs runs two of the secrets before: until this Deploy is live it reads those too.
  const record = { ...BEFORE.record, items: { "service.jobs": { kind: "service", name: "jobs", id: "svc-jobs" } } };
  const observed = [{ id: "svc-jobs", kind: "service", secretRevisions: { OLD_KEY: "1", OTHER_KEY: "2" } }];
  const running = await tooMany({ asked, record, observed });
  assert.deepEqual([running.code, running.details], ["production_secrets_too_many", { service: "jobs", reads: 4, most: 3 }]);
  assert.deepEqual(provider.calls.slice(calls).map(([call]) => call), ["list", "list", "list"], "the provider is asked nothing but its list");
  assert.throws(() => productionSecretsOf({ ...provider.raw, readsMost: 0 }), /whole number above 0/u);
});

test("a service is given references to its own secrets alone, and its values again where a revision of its own differs or the names it is given change", () => {
  const whole = [{ name: "JOBS_TOKEN", revision: "r1" }, { name: "SESSION_SECRET", revision: "r2" }, { name: "STRIPE_KEY", revision: "r3" }];
  const release = {
    settings: settingsPerService(NEEDS, [{ key: "SHOP_OWNERS", secret: false, services: ["jobs"] }, { key: "STRIPE_KEY", secret: false, services: ["jobs"] }]),
    env: { SHOP_OWNERS: "owner@example.com", STRIPE_KEY: "plain-copy" }, domain: "shop.example.com", port: 3000,
    secretRefs: whole, secretRefsByService: { web: [whole[1], whole[2]], jobs: [whole[0], whole[1]] }, secretsHash: secretsHash(whole)
  };
  const jobs = NEEDS.services.find((service) => service.id === "jobs");
  const valuesWith = (given) => valuesOf(jobs, { record: { items: {} }, release: given, needs: NEEDS }, new Map());
  const values = valuesWith(release);
  assert.deepEqual(values.secretRefs, [whole[0], whole[1]]);
  assert.equal(values.secretsHash, secretsHash(whole));
  assert.deepEqual([values.settings.SHOP_OWNERS, values.settings.STRIPE_KEY, values.secrets], ["owner@example.com", undefined, {}],
    "a name the provider holds is its to give alone, even where it goes to another service");

  const item = { settingsHash: values.hash };
  const running = (secretRevisions) => ({ secretRevisions });
  assert.equal(valuesDue(values, item, running({ JOBS_TOKEN: "r1", SESSION_SECRET: "r2" }), {}), false);
  assert.equal(valuesDue(values, item, running({ JOBS_TOKEN: "r1", SESSION_SECRET: "r2", STRIPE_KEY: "r0" }), {}), false, "another service's secret is not its own");
  assert.equal(valuesDue(values, item, running({ JOBS_TOKEN: "r0", SESSION_SECRET: "r2" }), {}), true, "one of its own at another revision");
  assert.equal(valuesDue(values, item, running({ SESSION_SECRET: "r2" }), {}), true, "one of its own it doesn't run");
  assert.equal(valuesDue(values, item, running({ SESSION_SECRET: "r2" }), { secretsGiven: values.secretsHash }), false, "given once in this Deploy");
  // The names it is given are in its values' hash: a name taken out of its scope reaches it, though it runs its own.
  const narrowed = valuesWith({ ...release, secretRefsByService: { ...release.secretRefsByService, jobs: [whole[1]] } });
  assert.notEqual(narrowed.hash, values.hash);
  assert.equal(valuesDue(narrowed, item, running({ JOBS_TOKEN: "r1", SESSION_SECRET: "r2" }), {}), true);
});

test("ensureGenerated makes each secret the provider lacks once, tells the mask, and answers the names and the list with them, never a value", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  const masked = [];
  let made = 0;
  const makers = { SESSION_SECRET: () => `generated-${++made}-${SENTINEL}`, SETUP_CODE: () => `setup-${SENTINEL}` };
  const first = await ensureGenerated({ secrets, listed: [], makers, idempotencyKeyOf: (name) => `run1-${name}`, mask: (value) => masked.push(value) });
  assert.deepEqual(first.made, ["SESSION_SECRET", "SETUP_CODE"]);
  // The list with what it made, from the sets' answers (a provider's list may lag a set: AWS's ListSecrets).
  assert.deepEqual(first.listed.map(({ name, revision }) => [name, revision]), (await secrets.list()).map(({ name, revision }) => [name, revision]));
  assert.ok(!JSON.stringify(first).includes(SENTINEL));
  assert.deepEqual(masked, [`generated-1-${SENTINEL}`, `setup-${SENTINEL}`]);
  assert.deepEqual(provider.calls.filter(([call]) => call === "set").map(([call, name, value, options]) => [call, name, value, options.idempotencyKey]),
    [["set", "SESSION_SECRET", `generated-1-${SENTINEL}`, "run1-SESSION_SECRET"], ["set", "SETUP_CODE", `setup-${SENTINEL}`, "run1-SETUP_CODE"]]);
  // Listed now: made again by nobody.
  const listed = await secrets.list();
  const again = await ensureGenerated({ secrets, listed, makers, idempotencyKeyOf: (name) => name });
  assert.deepEqual(again, { made: [], listed });
  assert.equal(made, 1);
  // A generated value is 32 random bytes as base64url.
  const value = generatedSecretValue();
  assert.match(value, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(generatedSecretValue(), value);
});

test("a Deploy's report masks each value it generated, as sent and as JSON quotes it, from the moment it is told", () => {
  const events = [];
  const { report, mask } = maskingReport((event) => events.push(event));
  report({ kind: "step", words: "Making secrets" });
  mask(`gen-"${SENTINEL}`);
  report({ kind: "retry", message: `refused gen-"${SENTINEL}`, details: { body: JSON.stringify({ value: `gen-"${SENTINEL}` }) } });
  assert.equal(events.length, 2);
  assert.ok(!JSON.stringify(events).includes(SENTINEL), JSON.stringify(events));
  assert.equal(events[1].message, "refused [secret]");
  assert.deepEqual(events[0], { kind: "step", words: "Making secrets" });
});

test("the secrets' hash is their names and revisions, in any order", () => {
  const one = [{ name: "A", revision: "1" }, { name: "B", revision: "7" }];
  assert.match(secretsHash(one), /^sha256:[0-9a-f]{64}$/u);
  assert.equal(secretsHash([...one].reverse()), secretsHash(one));
  assert.notEqual(secretsHash([{ name: "A", revision: "2" }, { name: "B", revision: "7" }]), secretsHash(one));
  assert.notEqual(secretsHash([{ name: "A", revision: "1" }]), secretsHash(one));
  assert.equal(secretsHash([]), secretsHash([]));
  assert.equal(secretsHash([{ name: "A", revision: 1 }]), secretsHash([{ name: "A", revision: "1" }]));
});

test("moveSealed sets each copy at the provider once per revision, tells the host, and keeps a refused one with why", async () => {
  const provider = fakeProvider();
  const secrets = productionSecretsOf(provider.raw);
  const opened = [];
  const copy = (name, revision, value) => ({ name, revision, value: async () => {
    opened.push(name);
    return value;
  } });
  const told = [];
  const sealed = [copy("STRIPE_KEY", 3, `stripe-${SENTINEL}`), copy("BAD-NAME", 1, `bad-${SENTINEL}`), copy("MAIL_KEY", 2, "")];
  const result = await moveSealed({ secrets, project: "shop", sealed, moved: (name) => told.push(name) });
  assert.deepEqual(result.moved, ["STRIPE_KEY"]);
  assert.deepEqual(told, ["STRIPE_KEY"]);
  assert.deepEqual(result.failed.map((one) => [one.name, one.code]), [["BAD-NAME", "secret_name_invalid"], ["MAIL_KEY", "secret_value_invalid"]]);
  assert.ok(!JSON.stringify(result).includes(SENTINEL));
  const keyOf = () => provider.calls.find(([call]) => call === "set")[3].idempotencyKey;
  const first = keyOf();
  assert.match(first, /^move-[0-9a-f]{48}$/u);
  // The same copy again is the same key (the provider answers its first answer); another revision another key.
  const again = fakeProvider();
  await moveSealed({ secrets: productionSecretsOf(again.raw), project: "shop", sealed: [copy("STRIPE_KEY", 3, "x")] });
  assert.equal(again.calls[0][3].idempotencyKey, first);
  const newer = fakeProvider();
  await moveSealed({ secrets: productionSecretsOf(newer.raw), project: "shop", sealed: [copy("STRIPE_KEY", 4, "x")] });
  assert.notEqual(newer.calls[0][3].idempotencyKey, first);
  // No answer from the provider stops the move, to be tried again, with the value in no word of it.
  const down = fakeProvider();
  down.fail("set", () => Object.assign(new Error(`no answer sending ${SENTINEL}`), { code: "unreachable", retryable: true }));
  const error = await moveSealed({ secrets: productionSecretsOf(down.raw), project: "shop", sealed: [copy("STRIPE_KEY", 3, SENTINEL), copy("MAIL_KEY", 1, "m")] })
    .then(() => assert.fail("moved"), (thrown) => thrown);
  assert.equal(error.code, "unreachable");
  assert.ok(!error.message.includes(SENTINEL));
  assert.equal(down.calls.length, 1, "the move stopped at the first copy");
});

test("nothing here reached for the network", () => {
  assert.deepEqual(network.attempts, []);
});
