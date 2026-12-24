import assert from "node:assert/strict";
import test from "node:test";

import { MobilynetError, createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { ENGINE_SCOPES } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn.js";
import { labelsFor } from "../../packages/vibe64-deploy/src/record.js";
import { refuseNetwork } from "./deployNoNetwork.js";
import { secretsContract } from "./deploySecretsContract.js";
import { SHOP, runningShop, settle, upload, webSpec, world } from "./vibe64DeployStandInHelpers.js";

// Production's secrets at mobilynet (adapters/mobilynet/secrets.js) against its stand-in (standIn/secrets.js): the
// shared contract, then mobilynet's own rules. An app's secrets reach its App Services as their next release or
// settings refresh starts, and a restart or a scale-out keeps the copy taken; every App Service the adapter makes, or
// one made before at its next refresh, takes the deployment's app's; one writer per name. A value is read only with
// secrets:read and a person's fresh code, or on a short-lived read key; the code goes with a read alone; no value is
// in a list, a service, an event, the request log, an onRequest entry or a refusal.

const network = refuseNetwork();
const SENTINEL = "sentinel-app-secret-91c4";
const OWNER = "owner@example.com";
// The scopes of a person's own key: the engine's, a machine's, and reading a secret's value.
const PERSON_SCOPES = Object.freeze([...ENGINE_SCOPES, "vps:read", "vps:manage", "secrets:read"]);

/**
 * The stand-in with a client and adapter over one key of its project: the engine's (no secrets:read), or one made
 * with `scopes` and `creator`. `entries` are the client's onRequest entries.
 * @param {{ scopes?: ReadonlyArray<string>, creator?: string | null, lifeSeconds?: number | null, parts?: any }} [options]
 */
function personOver({ scopes = PERSON_SCOPES, creator = OWNER, lifeSeconds = null, parts = world() } = {}) {
  const token = parts.standIn.addKey({ projectId: parts.projectId, scopes, creator, lifeSeconds });
  return { ...parts, token, ...over(parts, token) };
}

/** A client and adapter over a key of the stand-in, keeping each onRequest entry. */
function over(parts, token) {
  const entries = [];
  const client = createMobilynetClient({ baseUrl: parts.standIn.baseUrl, credential: token, fetch: parts.standIn.fetch, onRequest: (entry) => entries.push(entry) });
  return { client, entries, adapter: createMobilynetAdapter({ client, project: parts.projectId }) };
}

/**
 * An adapter over a person's key whose refusals (`validation_failed`) pass through `change` first: mobilynet as another
 * of its releases answers them. @param {any} person @param {(error: any) => any} change
 */
function rewritten(person, change) {
  const fetch = async (input, init) => {
    const answered = await person.standIn.fetch(input, init);
    if (answered.status !== 422) return answered;
    const { error } = await answered.json();
    return new Response(JSON.stringify({ error: error.code === "validation_failed" ? change(error) : error }), { status: 422, headers: answered.headers });
  };
  const client = createMobilynetClient({ baseUrl: person.standIn.baseUrl, credential: person.token, fetch });
  return createMobilynetAdapter({ client, project: person.projectId });
}

/** The refusal a call is due, with its code, status and details. */
async function refusedWith(promise, code) {
  const error = await promise.then(() => assert.fail(`taken where ${code} was due`), (thrown) => thrown);
  assert.equal(error.code, code, error.stack);
  return error;
}

secretsContract("mobilynet", async () => {
  const person = personOver();
  const app = person.adapter.secretsOf({ app: "shop", deploymentId: "dep_contract" });
  // A person's key reads with their fresh code, each read its own.
  const secrets = { ...app, read: (name, proof) => app.read(name, { authenticatorCode: person.standIn.authenticatorCode(person.token), ...proof }) };
  return {
    secrets,
    requests: () => person.standIn.requests().length,
    down: (on) => {
      person.standIn.faults.down = on;
    }
  };
});

test("mobilynet: an app's secrets go by name and revision in a list, a service and an event, the value in a read alone; the code goes with a read alone", async () => {
  const person = personOver();
  const secrets = person.adapter.secretsOf({ app: "shop" });
  const set = await secrets.set("STRIPE_KEY", SENTINEL, { idempotencyKey: "set-stripe" });
  assert.match(set.revision, /^asr_/u);
  const read = await secrets.read("STRIPE_KEY", { authenticatorCode: person.standIn.authenticatorCode(person.token) });
  assert.deepEqual([read.value, read.revision], [SENTINEL, set.revision]);
  await secrets.remove("STRIPE_KEY", { idempotencyKey: "remove-stripe" });

  const asked = person.standIn.requests().filter((one) => one.path.includes("/apps/shop/secrets"));
  assert.deepEqual(asked.map((one) => [one.method, one.authenticatorCode]), [["PUT", null], ["GET", "[code]"], ["DELETE", null]], "the code goes with the read alone");
  assert.equal(asked[0].body.value, "[secret]", "stand-in fidelity: its log masks a secret's value");
  assert.equal(asked[0].idempotencyKey, "set-stripe");
  const events = person.standIn.events().filter((one) => one.type.startsWith("app.secret_"));
  assert.deepEqual(events.map((one) => [one.type, one.details.name, one.details.app]), [
    ["app.secret_set", "STRIPE_KEY", "shop"], ["app.secret_read", "STRIPE_KEY", "shop"], ["app.secret_removed", "STRIPE_KEY", "shop"]
  ]);
  assert.equal(events[1].details.provedBy, OWNER);
  for (const [what, held] of [["the stand-in's request log (it masks values itself: fidelity)", person.standIn.requests()], ["the events", person.standIn.events()], ["onRequest's entries", person.entries]]) {
    assert.ok(!JSON.stringify(held).includes(SENTINEL), `no value in ${what}`);
  }
  assert.ok(person.entries.every((entry) => !("body" in entry)), "onRequest is told of no body");
});

test("mobilynet: a read is refused without secrets:read, without the creator's fresh code, with a wrong or used one, and once the codes lock", async () => {
  const person = personOver();
  await person.adapter.secretsOf({ app: "shop" }).set("STRIPE_KEY", SENTINEL, { idempotencyKey: "set" });
  const reason = async (secrets, proof, code = "secret_read_refused") => {
    const error = await refusedWith(secrets.read("STRIPE_KEY", proof), code);
    assert.equal(error.status, 403);
    assert.notEqual(error.retryable, true, "a refused read waits for the person, never tried again");
    assert.ok(!JSON.stringify({ message: error.message, details: error.details, stack: error.stack }).includes(SENTINEL));
    return [error.details.reason, error.details.mobilynetCode];
  };
  const engine = over(person, person.standIn.key).adapter.secretsOf({ app: "shop" });
  assert.deepEqual(await reason(engine, {}), ["scope_missing", "scope_missing"], "the engine's key holds no secrets:read");
  const secrets = person.adapter.secretsOf({ app: "shop" });
  assert.deepEqual(await reason(secrets, {}), ["authenticator_code_required", "authenticator_code_required"]);
  for (const [proof, code] of [[{}, "authenticator_code_required"], [{ authenticatorCode: "000001" }, "authenticator_code_refused"]]) {
    const raw = await refusedWith(person.client.project(person.projectId).readAppSecret("shop", "STRIPE_KEY", proof), code);
    assert.deepEqual([raw instanceof MobilynetError, raw.retryable], [true, false], `the client tries ${code} no more`);
  }
  assert.deepEqual(await reason(secrets, { authenticatorCode: "000000" }), ["authenticator_code_refused", "authenticator_code_refused"]);
  const code = person.standIn.authenticatorCode(person.token);
  assert.equal((await secrets.read("STRIPE_KEY", { authenticatorCode: code })).value, SENTINEL);
  assert.deepEqual(await reason(secrets, { authenticatorCode: code }), ["authenticator_code_used", "authenticator_code_refused"], "a code proves one read");
  for (let wrong = 3; wrong <= 5; wrong += 1) await reason(secrets, { authenticatorCode: `00000${wrong}` });
  const locked = await refusedWith(secrets.read("STRIPE_KEY", { authenticatorCode: person.standIn.authenticatorCode(person.token) }), "secret_read_refused");
  assert.deepEqual([locked.details.reason, locked.details.mobilynetCode, locked.details.retryAfterSeconds], ["authenticator_code_refused", "authenticator_locked", 30]);
});

test("mobilynet: a key no person made reads only holding secrets:read alone and living at most 10 minutes, until it ends", async () => {
  let clock = Date.parse("2026-11-20T09:00:00.000Z");
  const parts = world({ now: () => new Date(clock) });
  const person = personOver({ parts });
  await person.adapter.secretsOf({ app: "shop" }).set("STRIPE_KEY", SENTINEL, { idempotencyKey: "set" });
  const readWith = (token) => over(parts, token).adapter.secretsOf({ app: "shop" }).read("STRIPE_KEY");

  const minted = parts.standIn.mintKey(person.token, { projectId: parts.projectId, scopes: ["secrets:read"], lifeSeconds: 600 });
  assert.equal((await readWith(minted.token)).value, SENTINEL, "a minted read key reads without a code");
  const event = parts.standIn.events().filter((one) => one.type === "app.secret_read").at(-1);
  assert.match(event.details.provedBy, /^key_/u, "its read names the minting key");
  assert.deepEqual(parts.standIn.mintKey(person.token, { projectId: parts.projectId, scopes: ["secrets:read"], lifeSeconds: 601 }).refusal.code, "validation_failed");
  assert.deepEqual(parts.standIn.mintKey(person.token, { projectId: parts.projectId, scopes: ["secrets:read", "services:read"], lifeSeconds: 600 }).refusal.code, "validation_failed");

  // A key no person made that holds more, or lives longer, is refused; so is one past its life.
  for (const key of [{ scopes: ["secrets:read", "services:read"], lifeSeconds: 600 }, { scopes: ["secrets:read"], lifeSeconds: 601 }, { scopes: ["secrets:read"], lifeSeconds: null }]) {
    const error = await refusedWith(readWith(parts.standIn.addKey({ projectId: parts.projectId, creator: null, ...key })), "secret_read_refused");
    assert.deepEqual([error.details.reason, error.details.mobilynetCode], ["read_key_refused", "secret_read_key_refused"], JSON.stringify(key));
  }
  clock += 601 * 1000;
  const ended = await refusedWith(readWith(minted.token), "key_expired");
  assert.ok(ended instanceof MobilynetError);
});

test("mobilynet: a project reads at most 60 values an hour, the 61st tried again later", async () => {
  const person = personOver();
  const secrets = person.adapter.secretsOf({ app: "shop" });
  await secrets.set("STRIPE_KEY", SENTINEL, { idempotencyKey: "set" });
  for (let read = 1; read <= 60; read += 1) await secrets.read("STRIPE_KEY", { authenticatorCode: person.standIn.authenticatorCode(person.token) });
  const limited = await refusedWith(secrets.read("STRIPE_KEY", { authenticatorCode: person.standIn.authenticatorCode(person.token) }), "rate_limited");
  assert.deepEqual([limited.status, limited.retryable], [429, true]);
});

test("mobilynet: a name the release of a service taking the app's secrets gives a link or fixes is secret_name_taken; nothing is set", async () => {
  const shop = await runningShop(world(), { ...SHOP, settings: { ...SHOP.settings, region: { type: "string", value: "eu" } } });
  const person = personOver({ parts: shop });
  const secrets = person.adapter.secretsOf({ app: "shop" });
  for (const name of ["DB_PASSWORD", "region"]) {
    const error = await refusedWith(secrets.set(name, SENTINEL, { idempotencyKey: `taken-${name}` }), "secret_name_taken");
    assert.equal(error.status, 422);
    assert.ok(!JSON.stringify({ message: error.message, details: error.details }).includes(SENTINEL));
  }
  assert.deepEqual(await secrets.list(), []);
  // Another app's secrets aren't the shop's: no service takes them, so no release fixes their names.
  assert.equal((await person.adapter.secretsOf({ app: "other" }).set("region", "x", { idempotencyKey: "other-region" })).name, "region");
});

test("mobilynet: an app holds at most 100 secrets: a new name past them is refused 422 under name with nothing written; one held is set again, another app holds its own, and a removal makes room", async () => {
  const person = personOver();
  const secrets = person.adapter.secretsOf({ app: "shop" });
  const nameOf = (index) => `SECRET_${String(index).padStart(3, "0")}`;
  for (let index = 1; index <= 100; index += 1) await secrets.set(nameOf(index), `v${index}`, { idempotencyKey: `room-${index}` });
  const put = (name, value, idempotencyKey) => person.client.project(person.projectId).putAppSecret("shop", name, value, { idempotencyKey })
    .then(() => assert.fail(`${name} was set`), (error) => [error.status, error.code, error.details?.fieldErrors]);
  assert.deepEqual(await put("SECRET_101", "v101", "room-101"), [422, "validation_failed", { name: "An app holds at most 100 secrets: remove one first." }]);
  // mobilynet's order (appSecrets.js put): a malformed name and a bad value are refused for themselves, the room last.
  assert.deepEqual(await put("1_MALFORMED", "v", "room-malformed"), [422, "validation_failed", { name: "A setting's name: a letter, then up to 63 letters, digits and underscores." }]);
  assert.deepEqual(await put("SECRET_102", "", "room-empty"), [422, "validation_failed", { value: "Text of 1 to 4096 characters." }]);
  const full = await refusedWith(secrets.set("SECRET_101", "v101", { idempotencyKey: "room-101-adapter" }), "secret_limit_reached");
  assert.equal(full.message, "mobilynet refused SECRET_101: An app holds at most 100 secrets: remove one first.");
  const listed = await secrets.list();
  assert.equal(listed.length, 100);
  assert.ok(!listed.some((one) => one.name === "SECRET_101"), "the refused one isn't held");
  assert.equal((await secrets.set(nameOf(7), "again", { idempotencyKey: "room-again" })).name, nameOf(7));
  assert.equal((await person.adapter.secretsOf({ app: "worker" }).set("SECRET_101", "w", { idempotencyKey: "room-worker" })).name, "SECRET_101");
  await secrets.remove(nameOf(1), { idempotencyKey: "room-drop" });
  assert.equal((await secrets.set("SECRET_101", "v101", { idempotencyKey: "room-101-room" })).name, "SECRET_101");
});

test("mobilynet: an App Service takes the app's secrets as its next refresh starts and keeps that copy through a scale-out; a removal reaches it at the next", async () => {
  const shop = await runningShop();
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const secrets = adapter.secretsOf({ app: "shop" });
  const web = shop.serviceId;
  const values = (instance) => instance.secrets.STRIPE_KEY ?? null;
  const live = () => shop.standIn.services.instances(web).filter((one) => one.rotation !== "gone");
  const revisions = async () => (await adapter.inventory()).find((one) => one.id === web).secretRevisions;

  const first = await secrets.set("STRIPE_KEY", `first-${SENTINEL}`, { idempotencyKey: "first" });
  assert.deepEqual(live().map(values), [null, null], "a set reaches no running instance");
  assert.deepEqual(await revisions(), {});

  await adapter.putSettings(web, { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [], hash: "h1" }, { idempotencyKey: "settings-1" });
  shop.standIn.advance();
  assert.equal(shop.standIn.services.refreshes(web).at(-1).state, "building", "the refresh started");
  await secrets.set("STRIPE_KEY", `second-${SENTINEL}`, { idempotencyKey: "second" });
  settle(shop.standIn);
  assert.deepEqual(live().map(values), [`first-${SENTINEL}`, `first-${SENTINEL}`], "the refresh took the value it started with");
  assert.deepEqual(await revisions(), { STRIPE_KEY: first.revision });
  assert.equal(live()[0].environment.STRIPE_KEY, `first-${SENTINEL}`, "its processes get it");

  await adapter.changeService(web, { instances: 3 }, { idempotencyKey: "scale" });
  settle(shop.standIn);
  assert.deepEqual(live().map(values), Array(3).fill(`first-${SENTINEL}`), "a scale-out starts with the copy taken");

  const read = await shop.client.readService(web);
  assert.ok(!JSON.stringify(read).includes(SENTINEL), "a service names its app secrets' revisions, never a value");
  shop.standIn.services.setLogs(live()[0].id, `booted with first-${SENTINEL}`);
  await shop.client.readServiceLogs(web);
  shop.standIn.advance();
  const logged = await shop.client.readServiceLogs(web);
  assert.ok(logged.lines.some((line) => line.text === "booted with [secret]"), JSON.stringify(logged.lines));
  assert.ok(!JSON.stringify(logged).includes(SENTINEL), "a value an instance prints is masked");

  await secrets.remove("STRIPE_KEY", { idempotencyKey: "remove" });
  assert.deepEqual(await revisions(), { STRIPE_KEY: first.revision }, "it keeps its copy until its next refresh");
  await adapter.putSettings(web, { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [], hash: "h2" }, { idempotencyKey: "settings-2" });
  settle(shop.standIn);
  assert.deepEqual(live().map(values), Array(3).fill(null));
  assert.deepEqual(await revisions(), {});
});

test("mobilynet: one writer per name: a service's own value under an app secret's name is refused unless its release removes it", async () => {
  const shop = await runningShop();
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  await adapter.secretsOf({ app: "shop" }).set("sessionKey", "from-the-app", { idempotencyKey: "app-session" });
  const web = shop.serviceId;
  const own = { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [], hash: "h" };
  const clash = await refusedWith(adapter.putSettings(web, own, { idempotencyKey: "clash" }), "validation_failed");
  assert.deepEqual(Object.keys(clash.details.fieldErrors), ["secrets.sessionKey"]);

  const { release } = await shop.production.createRelease("shop", upload(SHOP, "2"));
  const kept = await refusedWith(adapter.releaseService(web, null, { app: "shop", version: release.version, values: own, remove: [], idempotencyKey: "kept" }), "validation_failed");
  assert.deepEqual(Object.keys(kept.details.fieldErrors), ["secrets.sessionKey"]);
  await adapter.releaseService(web, null, { app: "shop", version: release.version, values: { ...own, secrets: {} }, remove: ["sessionKey"], idempotencyKey: "moved" });
  settle(shop.standIn);
  const live = shop.standIn.services.instances(web).filter((one) => one.rotation !== "gone");
  assert.deepEqual(live.map((one) => one.secrets.sessionKey), ["from-the-app", "from-the-app"]);
  assert.deepEqual(shop.standIn.services.service(web).secrets, {}, "the service holds no value of its own under it");
});

test("mobilynet: an app secret set after a refresh was asked for, under a name the service holds, fails that refresh as it builds; the service runs on as it was", async () => {
  const shop = await runningShop();
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const web = shop.serviceId;
  const before = shop.standIn.services.instances(web).filter((one) => one.rotation !== "gone").map((one) => one.id);
  await adapter.putSettings(web, { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [], hash: "h" }, { idempotencyKey: "own" });
  await adapter.secretsOf({ app: "shop" }).set("sessionKey", "from-the-app", { idempotencyKey: "late" });
  settle(shop.standIn);
  const refresh = shop.standIn.services.refreshes(web).at(-1);
  assert.deepEqual([refresh.state, refresh.error.code, Object.keys(refresh.error.details.fieldErrors)], ["failed", "validation_failed", ["secrets.sessionKey"]]);
  const live = shop.standIn.services.instances(web).filter((one) => one.rotation !== "gone");
  assert.deepEqual([live.map((one) => one.id), live.map((one) => one.secrets.sessionKey)], [before, ["session-1", "session-1"]]);
  assert.deepEqual((await adapter.inventory()).find((one) => one.id === web).secretRevisions, {}, "it took nothing");
});

test("mobilynet: every App Service the adapter makes takes the deployment's app's secrets; one made before names that app once, at its next refresh", async () => {
  const shop = await runningShop(world(), SHOP);
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const record = { deploymentId: "dep_abc", app: "shopapp", environment: "production" };
  const labels = labelsFor(record, { kind: "service", name: "jobs" });
  const made = await adapter.createService({
    name: "jobs", exposure: "internal", size: "a-2", instances: 1, app: "shop", version: shop.release.version,
    settings: { mode: "jobs" }, secrets: {}, domain: null, connections: [], labels
  }, { idempotencyKey: "create-jobs" });
  assert.equal(shop.standIn.services.service(made.id).secretsApp, "shopapp");

  // The web service was made before (no secretsApp): it took its own app's.
  await shop.client.changeService(shop.serviceId, { tags: labelsFor(record, { kind: "service", name: "web" }) }, { idempotencyKey: "tag-web" });
  const stripe = await adapter.secretsOf({ app: "shopapp" }).set("STRIPE_KEY", SENTINEL, { idempotencyKey: "set" });
  const values = { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [{ name: "STRIPE_KEY", revision: stripe.revision }], hash: "h" };
  const named = () => shop.standIn.requests().filter((one) => one.method === "PATCH" && one.body?.secretsApp !== undefined);
  await adapter.putSettings(shop.serviceId, values, { idempotencyKey: "settings-1" });
  settle(shop.standIn);
  await adapter.putSettings(shop.serviceId, values, { idempotencyKey: "settings-2" });
  settle(shop.standIn);
  assert.deepEqual(named().map((one) => [one.path, one.body.secretsApp]), [[`/v1/services/${shop.serviceId}`, "shopapp"]], "named once");
  const live = shop.standIn.services.instances(shop.serviceId).filter((one) => one.rotation !== "gone");
  assert.deepEqual(live.map((one) => one.secrets.STRIPE_KEY), [SENTINEL, SENTINEL]);
});

test("mobilynet: one made before that holds its own copy of a name the deployment's app now holds is named, and the release that removes its copy runs the app's value", async () => {
  // A project's first Deploy once its secrets moved to the provider (1 Dec): the service took its own app's secrets and
  // holds its own copy of a required one. The PATCH naming the deployment's app comes just before the release that
  // removes the copy (only a release can: its own app holds none), and the release that keeps it is refused.
  const declaration = { ...SHOP, settings: { ...SHOP.settings, sessionKey: { type: "string", secret: true, required: true } } };
  const shop = await runningShop(world(), declaration);
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const record = { deploymentId: "dep_abc", app: "shopapp", environment: "production" };
  await shop.client.changeService(shop.serviceId, { tags: labelsFor(record, { kind: "service", name: "web" }) }, { idempotencyKey: "tag-web" });
  const moved = await adapter.secretsOf({ app: "shopapp" }).set("sessionKey", SENTINEL, { idempotencyKey: "moved-in" });
  const { release } = await shop.production.createRelease("shop", upload(declaration, "2"));
  const values = { settings: { mode: "web" }, secrets: {}, secretRefs: [{ name: "sessionKey", revision: moved.revision }], hash: "h" };
  const handOver = (remove, idempotencyKey) => adapter.releaseService(shop.serviceId, null, { app: "shop", version: release.version, values, remove, idempotencyKey });

  const kept = await refusedWith(handOver([], "kept"), "validation_failed");
  assert.deepEqual(Object.keys(kept.details.fieldErrors), ["secrets.sessionKey"]);
  await handOver(["sessionKey"], "removed");
  settle(shop.standIn);
  const live = shop.standIn.services.instances(shop.serviceId).filter((one) => one.rotation !== "gone");
  assert.deepEqual(live.map((one) => one.secrets.sessionKey), [SENTINEL, SENTINEL]);
  const service = shop.standIn.services.service(shop.serviceId);
  assert.deepEqual([service.secretsApp, service.version, service.secrets], ["shopapp", release.version, {}], "named, on the release, no copy of its own");
  const named = shop.standIn.requests().filter((one) => one.method === "PATCH" && one.body?.secretsApp !== undefined);
  assert.equal(named.length, 1, "named once");
});

test("mobilynet: a PATCH naming an app one of whose secrets the service's release fixes or a link of its fills is refused under appSecrets.<name>, nothing changed", async () => {
  const declaration = { ...SHOP, settings: { ...SHOP.settings, PLAN: { type: "string", value: "basic" } } };
  const shop = await runningShop(world(), declaration);
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  // No service takes this app's secrets yet, so its sets are checked against no release.
  await adapter.secretsOf({ app: "shopapp" }).set("PLAN", "premium", { idempotencyKey: "plan" });
  await adapter.secretsOf({ app: "shopapp" }).set("DB_HOST", "elsewhere.example", { idempotencyKey: "db-host" });
  const refused = await refusedWith(shop.client.changeService(shop.serviceId, { secretsApp: "shopapp" }, { idempotencyKey: "name" }), "validation_failed");
  assert.deepEqual(Object.keys(refused.details.fieldErrors).sort(), ["appSecrets.DB_HOST", "appSecrets.PLAN"]);
  assert.equal((await shop.client.readService(shop.serviceId)).secretsApp, "shop", "nothing changed");
});

test("mobilynet: an App Service the adapter makes takes only the app's secrets its secretRefs name (appSecretNames); one made before is given them with the app, in one PATCH before its release or settings refresh, only when either differs", async () => {
  const shop = await runningShop(world(), SHOP);
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const record = { deploymentId: "dep_abc", app: "shopapp", environment: "production" };
  const secrets = adapter.secretsOf({ app: "shopapp" });
  const stripe = { name: "STRIPE_KEY", revision: (await secrets.set("STRIPE_KEY", SENTINEL, { idempotencyKey: "stripe" })).revision };
  const mail = { name: "MAIL_LOGIN", revision: (await secrets.set("MAIL_LOGIN", "mail-1", { idempotencyKey: "mail" })).revision };
  const held = (id) => shop.standIn.services.instances(id).filter((one) => one.rotation !== "gone")
    .map((one) => [one.secrets.STRIPE_KEY ?? null, one.secrets.MAIL_LOGIN ?? null]);
  const taking = () => shop.standIn.requests().filter((one) => one.method === "PATCH" && (one.body?.secretsApp ?? one.body?.appSecretNames) !== undefined)
    .map((one) => one.body);

  // Made by the adapter: named at its create, and it takes those alone.
  const made = await adapter.createService({
    name: "jobs", exposure: "internal", size: "a-2", instances: 1, app: "shop", version: shop.release.version, settings: { mode: "jobs" }, secrets: {},
    secretRefs: [stripe], domain: null, connections: [], labels: labelsFor(record, { kind: "service", name: "jobs" })
  }, { idempotencyKey: "create-jobs" });
  settle(shop.standIn);
  assert.deepEqual((await shop.client.readService(made.id)).appSecretNames, ["STRIPE_KEY"]);
  assert.deepEqual(held(made.id), [[SENTINEL, null]]);

  // Made before: named with the app, sorted, before its settings refresh, and not again while neither differs.
  await shop.client.changeService(shop.serviceId, { tags: labelsFor(record, { kind: "service", name: "web" }) }, { idempotencyKey: "tag-web" });
  const both = { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [stripe, mail], hash: "h1" };
  await adapter.putSettings(shop.serviceId, both, { idempotencyKey: "settings-1" });
  settle(shop.standIn);
  await adapter.putSettings(shop.serviceId, { ...both, hash: "h2" }, { idempotencyKey: "settings-2" });
  settle(shop.standIn);
  assert.deepEqual(held(shop.serviceId), [[SENTINEL, "mail-1"], [SENTINEL, "mail-1"]]);

  // A release naming fewer: the names alone, before it; one bringing no values says nothing of them.
  const { release } = await shop.production.createRelease("shop", upload(SHOP, "2"));
  const fewer = { ...both, secretRefs: [stripe], hash: "h3" };
  await adapter.releaseService(shop.serviceId, null, { app: "shop", version: release.version, values: fewer, remove: [], idempotencyKey: "release-2" });
  settle(shop.standIn);
  assert.deepEqual(held(shop.serviceId), [[SENTINEL, null], [SENTINEL, null]]);
  const { release: third } = await shop.production.createRelease("shop", upload(SHOP, "3"));
  await adapter.releaseService(shop.serviceId, null, { app: "shop", version: third.version, values: null, remove: [], idempotencyKey: "release-3" });
  settle(shop.standIn);
  assert.deepEqual(taking(), [{ secretsApp: "shopapp", appSecretNames: ["MAIL_LOGIN", "STRIPE_KEY"] }, { appSecretNames: ["STRIPE_KEY"] }]);
  assert.deepEqual((await shop.client.readService(shop.serviceId)).appSecretNames, ["STRIPE_KEY"]);
});

test("mobilynet: one that doesn't yet take appSecretNames is refused before it is asked anything, naming the mobilynet it needs: a create where the project's services show none or mobilynet refuses the field, a release or settings refresh of one that shows none; without secretRefs it is asked as before", async () => {
  const shop = await runningShop(world(), SHOP);
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const record = { deploymentId: "dep_abc", app: "shopapp", environment: "production" };
  const stripe = { name: "STRIPE_KEY", revision: (await adapter.secretsOf({ app: "shopapp" }).set("STRIPE_KEY", SENTINEL, { idempotencyKey: "stripe" })).revision };
  await shop.client.changeService(shop.serviceId, { tags: labelsFor(record, { kind: "service", name: "web" }) }, { idempotencyKey: "tag-web" });
  const tooOld = async (promise) => {
    const error = await refusedWith(promise, "mobilynet_app_secret_names_missing");
    assert.equal(error.retryable, false);
    assert.match(error.message, /mobilynet 2f1140f8f/u);
  };
  const jobsSpec = (parts) => ({
    name: "jobs", exposure: "internal", size: "a-2", instances: 1, app: "shop", version: parts.release.version, settings: { mode: "jobs" }, secrets: {},
    secretRefs: [stripe], domain: null, connections: [], labels: labelsFor(record, { kind: "service", name: "jobs" })
  });
  const writes = (standIn) => standIn.requests().filter((one) => one.method !== "GET").map((one) => `${one.method} ${one.path}`);

  shop.standIn.faults.noAppSecretNames = true;
  const before = writes(shop.standIn).length;
  // web shows no appSecretNames: a create in its project, and its own release or settings refresh, are asked nothing.
  await tooOld(adapter.createService(jobsSpec(shop), { idempotencyKey: "create-jobs" }));
  const values = { settings: { mode: "web" }, secrets: {}, secretRefs: [stripe], hash: "h1" };
  await tooOld(adapter.putSettings(shop.serviceId, values, { idempotencyKey: "settings-1" }));
  await tooOld(adapter.releaseService(shop.serviceId, null, { app: "shop", version: shop.release.version, values, remove: [], idempotencyKey: "release-1" }));
  assert.deepEqual(writes(shop.standIn).slice(before), []);
  // Production's secrets in the Env (no secretRefs): asked as before.
  await adapter.putSettings(shop.serviceId, { settings: { mode: "web" }, secrets: {} }, { idempotencyKey: "settings-plain" });
  assert.deepEqual(writes(shop.standIn).slice(before).map((one) => one.split(" ")[0]), ["PATCH", "PUT"]);

  // A project with no service to show it: mobilynet's own refusal of the field at the create is said the same way.
  const empty = world();
  const { release } = await empty.production.createRelease("shop", upload(SHOP, "1"));
  empty.standIn.faults.noAppSecretNames = true;
  const fresh = createMobilynetAdapter({ client: empty.client, project: empty.projectId });
  await tooOld(fresh.createService(jobsSpec({ release }), { idempotencyKey: "create-jobs" }));
  assert.deepEqual(await empty.production.listServices(), []);
});

test("mobilynet: a name a service doesn't take is no clash, neither its own value nor one its release fixes; naming every one again (null) is refused under appSecrets.<name>, and a list that isn't one of names under appSecretNames, nothing changed", async () => {
  const declaration = { ...SHOP, settings: { ...SHOP.settings, PLAN: { type: "string", value: "basic" } } };
  const shop = await runningShop(world(), declaration);
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  const secrets = adapter.secretsOf({ app: "shopapp" });
  await shop.client.changeService(shop.serviceId, { secretsApp: "shopapp", appSecretNames: ["STRIPE_KEY"] }, { idempotencyKey: "names" });
  await secrets.set("PLAN", "premium", { idempotencyKey: "plan" });
  await secrets.set("sessionKey", "from-the-app", { idempotencyKey: "session" });
  await adapter.putSettings(shop.serviceId, { settings: { mode: "web" }, secrets: { sessionKey: "own" }, hash: "h" }, { idempotencyKey: "own" });
  settle(shop.standIn);
  const live = shop.standIn.services.instances(shop.serviceId).filter((one) => one.rotation !== "gone");
  assert.deepEqual(live.map((one) => [one.secrets.sessionKey, one.secrets.PLAN ?? null]), [["own", null], ["own", null]]);

  const all = await refusedWith(shop.client.changeService(shop.serviceId, { appSecretNames: null }, { idempotencyKey: "all" }), "validation_failed");
  assert.deepEqual(Object.keys(all.details.fieldErrors), ["appSecrets.PLAN"]);
  for (const [index, appSecretNames] of [[7], ["two words"], Array.from({ length: 101 }, (_, at) => `NAME_${at}`)].entries()) {
    const refused = await refusedWith(shop.client.changeService(shop.serviceId, { appSecretNames }, { idempotencyKey: `bad-${index}` }), "validation_failed");
    assert.deepEqual(Object.keys(refused.details.fieldErrors), ["appSecretNames"], JSON.stringify(appSecretNames).slice(0, 40));
  }
  assert.deepEqual((await shop.client.readService(shop.serviceId)).appSecretNames, ["STRIPE_KEY"], "nothing changed");
});

test("mobilynet: a machine's app's secrets apply now, marked by the settings its release declares; a restore-only one is listed, never read, set or removed, and a name the release fixes is refused", async () => {
  const person = personOver();
  const vps = person.standIn.machines.add(person.projectId, { name: "control" });
  // The settings the release the app runs declares, with mobilynet's marks: the stand-in's one model of them.
  person.standIn.machines.addApp(vps, {
    name: "control",
    version: "1",
    declaredSettings: [
      { name: "SECRETS_KEY", secret: true, required: true, operatorOnly: true },
      { name: "MAIL_PASSWORD", secret: true, required: true },
      { name: "SITE_NAME", value: "Control" }
    ]
  });
  person.standIn.secrets.restore(vps, "control", "SECRETS_KEY", SENTINEL);
  const secrets = person.adapter.secretsOf({ vps, app: "control" });
  assert.equal(secrets.applies, "now");

  const set = await secrets.set("MAIL_PASSWORD", "mail-1", { idempotencyKey: "mail" });
  assert.equal(set.revision, set.setAt);
  assert.deepEqual((await secrets.list()).map((one) => [one.name, one.restoreOnly, one.setAt === null]), [["MAIL_PASSWORD", false, false], ["SECRETS_KEY", true, true]]);
  for (const call of [
    () => secrets.read("SECRETS_KEY", { authenticatorCode: person.standIn.authenticatorCode(person.token) }),
    () => secrets.set("SECRETS_KEY", "replaced", { idempotencyKey: "replace" }),
    () => secrets.remove("SECRETS_KEY", { idempotencyKey: "drop" })
  ]) {
    const error = await refusedWith(call(), "secret_restore_only");
    assert.equal(error.status, 409);
  }
  assert.equal(person.standIn.secrets.machine(vps, "control").SECRETS_KEY.value, SENTINEL, "a restore-only value stays as the restore wrote it");
  const required = await refusedWith(secrets.remove("MAIL_PASSWORD", { idempotencyKey: "drop-mail" }), "validation_failed");
  assert.equal(required.status, 422);
  assert.equal((await secrets.read("MAIL_PASSWORD", { authenticatorCode: person.standIn.authenticatorCode(person.token) })).value, "mail-1");
  await refusedWith(secrets.read("NEVER_SET", { authenticatorCode: person.standIn.authenticatorCode(person.token) }), "secret_not_found");

  // One writer per name: the release fixes SITE_NAME, so no secret takes it; the app's view shows mobilynet's marks alone.
  const fixed = await refusedWith(secrets.set("SITE_NAME", "Mine", { idempotencyKey: "site" }), "secret_name_taken");
  assert.equal(fixed.status, 422);
  assert.match(fixed.message, /Set by its release/u);
  assert.equal(person.standIn.secrets.machine(vps, "control").SITE_NAME, undefined);
  assert.deepEqual(Object.keys(person.standIn.machines.app(vps, "control").declaredSettings[2]).sort(), ["description", "name", "operatorOnly", "required", "secret", "type"]);
  assert.equal(person.standIn.secrets.declare, undefined, "no second model: the marks are the release's declared settings");
  assert.ok(!JSON.stringify([person.standIn.requests(), person.standIn.events(), person.entries]).includes(SENTINEL));
});

test("mobilynet: a machine's app's secrets are the names its release declares secret: others are neither listed nor read, a set is refused restore only, then for its value, then for its name, as mobilynet's routes refuse it", async () => {
  const person = personOver();
  const vps = person.standIn.machines.add(person.projectId, { name: "control" });
  person.standIn.machines.addApp(vps, {
    name: "control",
    version: "1",
    declaredSettings: [
      { name: "SECRETS_KEY", secret: true, required: true, operatorOnly: true },
      { name: "MAIL_PASSWORD", secret: true },
      { name: "SITE_NAME", value: "Control" },
      { name: "SUPPORT_EMAIL" }
    ]
  });
  // Values a restore wrote under names the release doesn't declare secret: held, never the app's secrets.
  for (const name of ["SITE_NAME", "SUPPORT_EMAIL", "LEFT_OVER"]) person.standIn.secrets.restore(vps, "control", name, SENTINEL);
  const secrets = person.adapter.secretsOf({ vps, app: "control" });
  await secrets.set("MAIL_PASSWORD", "mail-1", { idempotencyKey: "mail" });
  assert.deepEqual((await secrets.list()).map((one) => one.name), ["MAIL_PASSWORD"], "only what the release declares secret");

  // A name the list doesn't show is secret_not_found before the code is used: the same code then reads a listed one.
  const code = person.standIn.authenticatorCode(person.token);
  for (const name of ["SITE_NAME", "SUPPORT_EMAIL", "LEFT_OVER"]) await refusedWith(secrets.read(name, { authenticatorCode: code }), "secret_not_found");
  assert.equal((await secrets.read("MAIL_PASSWORD", { authenticatorCode: code })).value, "mail-1");

  // mobilynet's order (vpsAppSecrets.js set): restore only, then the value, then the name.
  const put = (name, value) => person.client.putVpsAppSecret(vps, "control", name, value).then(
    () => assert.fail(`${name} was set`),
    (error) => [error.status, error.code, Object.keys(error.details?.fieldErrors ?? {}), error.details?.fieldErrors?.name ?? ""]
  );
  assert.deepEqual(await put("SECRETS_KEY", ""), [409, "setting_restore_only", [], ""], "restore only before the value");
  assert.deepEqual(await put("SITE_NAME", ""), [422, "validation_failed", ["value"], ""], "the value before the release's name");
  assert.deepEqual(await put("NOT_DECLARED", ""), [422, "validation_failed", ["value"], ""], "the value before an undeclared name");
  assert.deepEqual(await put("NOT_DECLARED", "v"), [422, "validation_failed", ["name"], "The app declares no such setting."]);
  assert.deepEqual(await put("SUPPORT_EMAIL", "v"), [422, "validation_failed", ["name"], "Not a secret: give it in the app's settings (PATCH /v1/vps/{vpsId}/apps/{app})."]);
  assert.deepEqual(await put("SITE_NAME", "v"), [422, "validation_failed", ["name"], "Set by its release, which gives it a value: change the release instead."]);
  await refusedWith(secrets.set("NOT_DECLARED", "v", { idempotencyKey: "undeclared" }), "secret_name_taken");
  assert.deepEqual(Object.keys(person.standIn.secrets.machine(vps, "control")).sort(), ["LEFT_OVER", "MAIL_PASSWORD", "SITE_NAME", "SUPPORT_EMAIL"], "nothing refused was set");
  assert.ok(!JSON.stringify([person.standIn.requests(), person.standIn.events(), person.entries]).includes(SENTINEL));
});

test("mobilynet: each refused name says its own true reason: a name the app doesn't declare, one it declares but not as a secret, one its release fixes or a link fills, and a restore-only one", async () => {
  const person = personOver({ parts: await runningShop(world(), { ...SHOP, settings: { ...SHOP.settings, region: { type: "string", value: "eu" } } }) });
  const vps = person.standIn.machines.add(person.projectId, { name: "control" });
  person.standIn.machines.addApp(vps, {
    name: "control",
    version: "1",
    declaredSettings: [
      { name: "SECRETS_KEY", secret: true, required: true, operatorOnly: true },
      { name: "SITE_NAME", value: "Control" },
      { name: "SUPPORT_EMAIL" }
    ]
  });
  person.standIn.secrets.restore(vps, "control", "SECRETS_KEY", SENTINEL);
  const machine = person.adapter.secretsOf({ vps, app: "control" });
  const app = person.adapter.secretsOf({ app: "shop" });
  const said = async (promise, code) => (await refusedWith(promise, code)).message;
  const set = (secrets, name) => secrets.set(name, "said-value", { idempotencyKey: `said-${name}` });
  assert.deepEqual(
    [
      await said(set(machine, "NOT_DECLARED"), "secret_name_taken"),
      await said(set(machine, "SUPPORT_EMAIL"), "secret_name_taken"),
      await said(set(machine, "SITE_NAME"), "secret_name_taken"),
      await said(set(app, "region"), "secret_name_taken"),
      await said(set(app, "DB_PASSWORD"), "secret_name_taken"),
      await said(set(machine, "SECRETS_KEY"), "secret_restore_only"),
      await said(machine.remove("SECRETS_KEY", { idempotencyKey: "said-drop" }), "secret_restore_only")
    ],
    [
      "mobilynet refused NOT_DECLARED: The app declares no such setting.",
      "mobilynet refused SUPPORT_EMAIL: Not a secret: give it in the app's settings (PATCH /v1/vps/{vpsId}/apps/{app}).",
      "mobilynet refused SITE_NAME: Set by its release, which gives it a value: change the release instead.",
      "mobilynet refused region: Set by its release, which gives it a value: change the release instead.",
      "mobilynet refused DB_PASSWORD: Set by the link of its need DB to a hosted service alone: link or unlink it instead.",
      "SECRETS_KEY is restore only at mobilynet: only a restore writes it.",
      "SECRETS_KEY is restore only at mobilynet: only a restore writes it."
    ]
  );
});

test("mobilynet: a machine's app's secret set answers as mobilynet's PATCH of the app does, with the secret; a removal answers the app and its operation, refusing a restore-only setting 422 under its name, which the adapter says is restore only, and a required one only once it is held", async () => {
  const person = personOver();
  const vps = person.standIn.machines.add(person.projectId, { name: "control" });
  person.standIn.machines.addApp(vps, {
    name: "control",
    version: "1",
    declaredSettings: [
      { name: "SECRETS_KEY", secret: true, required: true, operatorOnly: true },
      { name: "MAIL_PASSWORD", secret: true, required: true },
      { name: "WEBHOOK_TOKEN", secret: true }
    ]
  });
  person.standIn.secrets.restore(vps, "control", "SECRETS_KEY", SENTINEL);
  const secrets = person.adapter.secretsOf({ vps, app: "control" });

  // mobilynet's PUT answers its PATCH's { app, operation } with the secret beside them.
  const set = await person.client.putVpsAppSecret(vps, "control", "WEBHOOK_TOKEN", "hook-1");
  assert.deepEqual(Object.keys(set).sort(), ["app", "operation", "secret"]);
  assert.deepEqual([Object.keys(set.secret).sort(), set.secret.name, typeof set.secret.setAt], [["name", "setAt"], "WEBHOOK_TOKEN", "string"]);
  assert.deepEqual(set.app, person.standIn.machines.app(vps, "control"));
  assert.deepEqual(Object.keys(set.operation).sort(), ["createdAt", "error", "finishedAt", "id", "kind", "state", "vpsId"]);
  assert.deepEqual([set.operation.kind, set.operation.vpsId, set.operation.error, set.operation.finishedAt], ["app", vps, null, null]);
  assert.equal((await secrets.set("WEBHOOK_TOKEN", "hook-2", { idempotencyKey: "hook" })).name, "WEBHOOK_TOKEN");

  const removed = await person.client.deleteVpsAppSetting(vps, "control", "WEBHOOK_TOKEN");
  assert.deepEqual(Object.keys(removed).sort(), ["app", "operation"]);
  assert.deepEqual([removed.app, removed.operation.kind], [person.standIn.machines.app(vps, "control"), "app"]);

  // A restore-only setting's removal: 422 under its name, in mobilynet's words; the adapter's secret_restore_only.
  const raw = await person.client.deleteVpsAppSetting(vps, "control", "SECRETS_KEY").then(() => assert.fail("removed"), (error) => error);
  assert.deepEqual([raw.status, raw.code, Object.keys(raw.details.fieldErrors)], [422, "validation_failed", ["SECRETS_KEY"]]);
  assert.equal(raw.details.fieldErrors.SECRETS_KEY, "SECRETS_KEY is the installation operator's alone: it is set only through mng control restore --env, never by an API call.");
  assert.equal((await refusedWith(secrets.remove("SECRETS_KEY", { idempotencyKey: "drop" }), "secret_restore_only")).status, 409);
  assert.equal(person.standIn.secrets.machine(vps, "control").SECRETS_KEY.value, SENTINEL);

  // mobilynet's order: a setting the app doesn't hold is 404 before a required one is refused.
  await refusedWith(secrets.remove("MAIL_PASSWORD", { idempotencyKey: "drop-unset" }), "secret_not_found");
  await secrets.set("MAIL_PASSWORD", "mail-1", { idempotencyKey: "mail" });
  const required = await person.client.deleteVpsAppSetting(vps, "control", "MAIL_PASSWORD").then(() => assert.fail("removed"), (error) => error);
  assert.deepEqual([required.status, required.code, required.details.fieldErrors], [422, "validation_failed", { MAIL_PASSWORD: "The app requires it: give it a new value instead." }]);
  assert.ok(!JSON.stringify([person.standIn.requests(), person.standIn.events(), person.entries]).includes(SENTINEL));
});

test("mobilynet: a restore-only removal and a full app are known by mobilynet's field codes alone: setting_restore_only is secret_restore_only, app_secrets_full secret_limit_reached; without codes, as mobilynet answers before its release 3, each stays the generic refusal, which says why in mobilynet's words", async () => {
  const person = personOver();
  const vps = person.standIn.machines.add(person.projectId, { name: "control" });
  person.standIn.machines.addApp(vps, {
    name: "control",
    version: "1",
    declaredSettings: [{ name: "SECRETS_KEY", secret: true, required: true, operatorOnly: true }, { name: "MAIL_PASSWORD", secret: true, required: true }]
  });
  person.standIn.secrets.restore(vps, "control", "SECRETS_KEY", SENTINEL);
  const app = person.adapter.secretsOf({ app: "shop" });
  for (let index = 1; index <= 100; index += 1) await app.set(`SECRET_${index}`, "v", { idempotencyKey: `full-${index}` });
  const refusal = (promise) => promise.then(() => assert.fail("taken"), (error) => [error.status, error.code, error.details?.fieldCodes]);
  assert.deepEqual(await refusal(person.client.deleteVpsAppSetting(vps, "control", "SECRETS_KEY")), [422, "validation_failed", { SECRETS_KEY: "setting_restore_only" }]);
  assert.deepEqual(await refusal(person.client.project(person.projectId).putAppSecret("shop", "ONE_MORE", "v", { idempotencyKey: "full-raw" })), [422, "validation_failed", { name: "app_secrets_full" }]);
  // Other refusals carry no codes.
  assert.deepEqual(await refusal(person.client.project(person.projectId).putAppSecret("shop", "SECRET_1", "", { idempotencyKey: "empty-raw" })), [422, "validation_failed", undefined]);

  const words = { restoreOnly: "SECRETS_KEY is restore only at mobilynet: only a restore writes it.", full: "mobilynet refused ONE_MORE: An app holds at most 100 secrets: remove one first." };
  const refusedBy = async (adapter, code) => {
    const drop = await refusedWith(adapter.secretsOf({ vps, app: "control" }).remove("SECRETS_KEY", { idempotencyKey: `drop-${code}` }), code === "coded" ? "secret_restore_only" : "validation_failed");
    const full = await refusedWith(adapter.secretsOf({ app: "shop" }).set("ONE_MORE", "one-more-value", { idempotencyKey: `full-${code}` }), code === "coded" ? "secret_limit_reached" : "secret_name_taken");
    return [drop.status, drop.message, drop.details?.fieldErrors?.SECRETS_KEY ?? null, full.status, full.message];
  };
  assert.deepEqual(await refusedBy(person.adapter, "coded"), [409, words.restoreOnly, null, 422, words.full]);
  // A removal refused without a code says why in mobilynet's words, as a required one's is.
  const machine = person.adapter.secretsOf({ vps, app: "control" });
  await machine.set("MAIL_PASSWORD", "mail-1", { idempotencyKey: "mail" });
  const required = await refusedWith(machine.remove("MAIL_PASSWORD", { idempotencyKey: "drop-mail" }), "validation_failed");
  assert.deepEqual([required.status, required.message], [422, "mobilynet refused MAIL_PASSWORD: The app requires it: give it a new value instead."]);
  // The code alone decides: other words under it are the same refusals.
  const reworded = rewritten(person, (error) => ({ ...error, details: { ...error.details, fieldErrors: Object.fromEntries(Object.keys(error.details.fieldErrors).map((field) => [field, "Other words."])) } }));
  assert.deepEqual(await refusedBy(reworded, "coded"), [409, words.restoreOnly, null, 422, "mobilynet refused ONE_MORE: Other words."]);
  // Without codes, mobilynet's words are never read for one: the removal is mobilynet's own refusal, the set a refused name.
  const uncoded = rewritten(person, (error) => ({ ...error, details: { fieldErrors: error.details.fieldErrors } }));
  assert.deepEqual(await refusedBy(uncoded, "uncoded"), [
    422,
    "mobilynet refused SECRETS_KEY: SECRETS_KEY is the installation operator's alone: it is set only through mng control restore --env, never by an API call.",
    "SECRETS_KEY is the installation operator's alone: it is set only through mng control restore --env, never by an API call.",
    422,
    words.full
  ]);
  assert.equal(person.standIn.secrets.machine(vps, "control").SECRETS_KEY.value, SENTINEL);
  assert.equal((await app.list()).length, 100);
});

test("mobilynet: an App Service's secretsApp is an app of its own project: another project's app of that name gives it nothing, and a secretsApp naming another project's app is refused on create and change", async () => {
  const shop = await runningShop(world(), SHOP);
  const other = shop.standIn.addProject("Other");
  const otherClient = createMobilynetClient({ baseUrl: shop.standIn.baseUrl, credential: shop.standIn.addKey({ projectId: other, scopes: PERSON_SCOPES }), fetch: shop.standIn.fetch });
  await createMobilynetAdapter({ client: otherClient, project: other }).secretsOf({ app: "shopapp" }).set("STRIPE_KEY", SENTINEL, { idempotencyKey: "other" });

  await shop.client.changeService(shop.serviceId, { secretsApp: "shopapp" }, { idempotencyKey: "name-app" });
  assert.equal((await shop.client.readService(shop.serviceId)).secretsApp, "shopapp");
  const adapter = createMobilynetAdapter({ client: shop.client, project: shop.projectId });
  await adapter.putSettings(shop.serviceId, { settings: { mode: "web" }, secrets: { sessionKey: "session-1" }, secretRefs: [], hash: "h" }, { idempotencyKey: "refresh" });
  settle(shop.standIn);
  const live = shop.standIn.services.instances(shop.serviceId).filter((one) => one.rotation !== "gone");
  assert.ok(live.length > 0 && live.every((one) => one.secrets.STRIPE_KEY === undefined), "its own project's shopapp holds no STRIPE_KEY");

  for (const [index, secretsApp] of [`${other}/shopapp`, { projectId: other, app: "shopapp" }].entries()) {
    const changed = await shop.client.changeService(shop.serviceId, { secretsApp }, { idempotencyKey: `change-${index}` }).then(() => assert.fail("changed"), (error) => error);
    assert.deepEqual([changed.status, changed.code, Object.keys(changed.details.fieldErrors)], [422, "validation_failed", ["secretsApp"]]);
    const made = await shop.production.createService(webSpec(shop.release.version, { name: "jobs", exposure: "internal", routes: [], secretsApp }), { idempotencyKey: `create-${index}` })
      .then(() => assert.fail("made"), (error) => error);
    assert.deepEqual([made.status, made.code, Object.keys(made.details.fieldErrors)], [422, "validation_failed", ["secretsApp"]]);
  }
  assert.ok(!JSON.stringify([shop.standIn.requests(), shop.standIn.events()]).includes(SENTINEL));
});

test("mobilynet: no test of these reached the network", () => {
  network.restore();
  assert.deepEqual(network.attempts, []);
});
