import assert from "node:assert/strict";
import test from "node:test";

import { needsProblem } from "../../packages/vibe64-deploy/src/needs.js";
import {
  SECRET_ERRORS, ensureGenerated, generatedSecretValue, maskingReport, missingSecrets, moveSealed, productionSecretsOf, secretNameProblem,
  secretValueProblem, secretsHash
} from "../../packages/vibe64-deploy/src/secrets.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// The rules every provider's secrets share (secrets.js), and a Deploy's helpers, against a provider made of plain
// functions that keeps each call it is asked: nothing here reaches a network.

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

test("the names a Deploy stops on: required, supplied but not allowed empty, held by neither a plain entry with a value nor the provider", () => {
  const settings = { web: { APP_ENV: { required: true }, SESSION_SECRET: { required: true }, SHOP_LICENCE: { required: true }, SETUP_CODE: { required: false }, JOBS_URL: { required: true } }, jobs: { SHOP_LICENCE: { required: true } } };
  assert.deepEqual(missingSecrets({ needs: NEEDS, settings }), ["SHOP_LICENCE", "SMTP_HOST", "SMTP_PASSWORD"]);
  // From the Stack alone: the generated secret and the setup code are the Deploy's to make, Production's own and the
  // Reaches setting Production's to give.
  assert.deepEqual(missingSecrets({ needs: NEEDS }), ["SMTP_HOST", "SMTP_PASSWORD"]);
  const envRecords = [
    { key: "SMTP_HOST", secret: false },
    { key: "SMTP_PASSWORD", secret: true },
    { key: "SHOP_LICENCE", secret: false, valuePresent: false }
  ];
  assert.deepEqual(missingSecrets({ needs: NEEDS, settings, envRecords }), ["SHOP_LICENCE", "SMTP_PASSWORD"], "a sealed copy holds nothing a Deploy gives");
  assert.deepEqual(missingSecrets({ needs: NEEDS, settings, envRecords, listed: [{ name: "SMTP_PASSWORD", revision: "1" }, { name: "SHOP_LICENCE", revision: "2" }] }), []);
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
