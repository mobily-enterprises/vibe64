import assert from "node:assert/strict";
import test from "node:test";

import { SECRET_ERRORS } from "../../packages/vibe64-deploy/src/secrets.js";

// The contract every provider's Production secrets answer (secrets.js), run against each provider's stand-in by that
// provider's own test file: list, read, set and remove; a set changes the revision; a removed secret is listed no more
// and read or removed again answers secret_not_found; an empty value, a NUL and 4097 characters, and a name no
// environment takes, are refused before any request reaches the stand-in; a value is in no list and no refusal; a
// provider that doesn't answer is said so without the value, so every stand-in can be taken down.

const SENTINEL = "contract-sentinel-5d1e";

/**
 * Registers the contract's tests for one provider.
 * @param {string} provider its name, in each test's title
 * @param {() => Promise<{ secrets: any, requests: () => number, down: (on: boolean) => void, close?: () => Promise<void> | void }>} open
 *   a fresh world each test: the adapter's ProductionSecrets of one deployment's app, how many requests its stand-in
 *   was asked so far, and a switch that makes it answer nothing
 */
function secretsContract(provider, open) {
  const each = (title, run) => test(`${provider}: ${title}`, async (t) => {
    const world = await open();
    if (world.close) t.after(() => world.close());
    await run(world);
  });
  const refusedWith = async (promise, code) => {
    const error = await promise.then(() => assert.fail(`taken where ${code} was due`), (thrown) => thrown);
    assert.equal(error.code, code, error.stack);
    assert.equal(error.status, SECRET_ERRORS[code]);
    return error;
  };

  each("an app's secrets apply at the next Deploy and list none at first", async ({ secrets }) => {
    assert.equal(secrets.applies, "deploy");
    assert.deepEqual(await secrets.list(), []);
  });

  each("a set is listed by name and revision, never its value, and read back whole", async ({ secrets }) => {
    const set = await secrets.set("STRIPE_KEY", `sk_${SENTINEL}`, { idempotencyKey: "contract-set-1" });
    assert.equal(set.name, "STRIPE_KEY");
    assert.equal(typeof set.revision, "string");
    assert.ok(set.revision.length > 0);
    assert.ok(!JSON.stringify(set).includes(SENTINEL));
    const listed = await secrets.list();
    assert.deepEqual(listed.map((one) => [one.name, one.revision, one.restoreOnly]), [["STRIPE_KEY", set.revision, false]]);
    assert.ok(listed[0].setAt === null || !Number.isNaN(Date.parse(listed[0].setAt)), "setAt is a time or null");
    assert.ok(!JSON.stringify(listed).includes(SENTINEL), "a list holds no value");
    const read = await secrets.read("STRIPE_KEY");
    assert.deepEqual([read.name, read.value, read.revision], ["STRIPE_KEY", `sk_${SENTINEL}`, set.revision]);
  });

  each("a set of a name held changes its revision, and the read gives the new value", async ({ secrets }) => {
    const first = await secrets.set("STRIPE_KEY", "first-value", { idempotencyKey: "contract-set-a" });
    const second = await secrets.set("STRIPE_KEY", "second-value", { idempotencyKey: "contract-set-b" });
    assert.notEqual(second.revision, first.revision);
    assert.deepEqual((await secrets.list()).map((one) => one.revision), [second.revision]);
    assert.equal((await secrets.read("STRIPE_KEY")).value, "second-value");
  });

  each("secrets list in names' order, each its own", async ({ secrets }) => {
    await secrets.set("ZETA_KEY", "z", { idempotencyKey: "contract-z" });
    await secrets.set("ALPHA_KEY", "a", { idempotencyKey: "contract-a" });
    await secrets.set("MAIL_PASSWORD", "m", { idempotencyKey: "contract-m" });
    assert.deepEqual((await secrets.list()).map((one) => one.name), ["ALPHA_KEY", "MAIL_PASSWORD", "ZETA_KEY"]);
    assert.equal((await secrets.read("MAIL_PASSWORD")).value, "m");
  });

  each("a removed secret is listed no more; read or removed again it is secret_not_found", async ({ secrets }) => {
    await secrets.set("STRIPE_KEY", SENTINEL, { idempotencyKey: "contract-remove-set" });
    await secrets.set("OTHER_KEY", "kept", { idempotencyKey: "contract-remove-other" });
    assert.deepEqual(await secrets.remove("STRIPE_KEY", { idempotencyKey: "contract-remove" }), { name: "STRIPE_KEY", removed: true });
    assert.deepEqual((await secrets.list()).map((one) => one.name), ["OTHER_KEY"]);
    await refusedWith(secrets.read("STRIPE_KEY"), "secret_not_found");
    await refusedWith(secrets.remove("STRIPE_KEY", { idempotencyKey: "contract-remove-again" }), "secret_not_found");
    await refusedWith(secrets.read("NEVER_SET"), "secret_not_found");
  });

  each("a secret set again after its removal is listed again, with a new revision and the new value", async ({ secrets }) => {
    const first = await secrets.set("STRIPE_KEY", "before", { idempotencyKey: "contract-back-1" });
    await secrets.remove("STRIPE_KEY", { idempotencyKey: "contract-back-remove" });
    const again = await secrets.set("STRIPE_KEY", "after", { idempotencyKey: "contract-back-2" });
    assert.notEqual(again.revision, first.revision);
    assert.deepEqual((await secrets.list()).map((one) => [one.name, one.revision]), [["STRIPE_KEY", again.revision]]);
    assert.equal((await secrets.read("STRIPE_KEY")).value, "after");
  });

  each("an empty value, a NUL, 4097 characters and a name no environment takes are refused before any request", async ({ secrets, requests }) => {
    const before = requests();
    for (const value of ["", "a\u0000b", "x".repeat(4097)]) await refusedWith(secrets.set("STRIPE_KEY", value, { idempotencyKey: "contract-bad" }), "secret_value_invalid");
    for (const name of ["1KEY", "KEY-NAME", `A${"b".repeat(64)}`, "PATH"]) {
      await refusedWith(secrets.set(name, "value", { idempotencyKey: "contract-bad-name" }), "secret_name_invalid");
      await refusedWith(secrets.read(name), "secret_name_invalid");
      await refusedWith(secrets.remove(name, { idempotencyKey: "contract-bad-remove" }), "secret_name_invalid");
    }
    assert.equal(requests(), before, "the stand-in was asked nothing");
    // 4096 characters are taken, and read back whole.
    await secrets.set("LONG_KEY", "x".repeat(4096), { idempotencyKey: "contract-long" });
    assert.equal((await secrets.read("LONG_KEY")).value.length, 4096);
  });

  each("a provider that doesn't answer a set says so without the value", async ({ secrets, down }) => {
    assert.equal(typeof down, "function", `${provider}'s stand-in has no down switch, so its contract can't show a provider that doesn't answer`);
    down(true);
    const error = await secrets.set("STRIPE_KEY", `sk_${SENTINEL}`, { idempotencyKey: "contract-down" }).then(() => assert.fail("taken"), (thrown) => thrown);
    down(false);
    assert.equal(error.retryable, true);
    assert.ok(!JSON.stringify({ message: error.message, details: error.details ?? null, stack: error.stack }).includes(SENTINEL));
  });
}

export { SENTINEL as CONTRACT_SENTINEL, secretsContract };
