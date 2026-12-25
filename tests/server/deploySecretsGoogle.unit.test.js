import assert from "node:assert/strict";
import test from "node:test";

import { createGoogleClient } from "../../packages/vibe64-deploy/src/adapters/google/client.js";
import { createGoogleAdapter } from "../../packages/vibe64-deploy/src/adapters/google/index.js";
import { accountIdOf } from "../../packages/vibe64-deploy/src/adapters/google/names.js";
import { createGoogleStandIn } from "../../packages/vibe64-deploy/src/adapters/google/standIn.js";
import { labelsFor } from "../../packages/vibe64-deploy/src/record.js";
import { workersStack } from "../fixtures/deployWorkersApp.js";
import { NIXPKGS, googleWorld, releaseOf } from "./deployGoogleHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";
import { CONTRACT_SENTINEL, secretsContract } from "./deploySecretsContract.js";

// Production's secrets on Google Cloud (adapters/google/secrets.js), against Google's stand-in: one Secret Manager
// secret per name and deployment, `<deploymentId>-<NAME>`, labelled with the deployment and `vibe64-kind: secret`; a
// removal labels it `vibe64-removed` and keeps its versions; services run the version their Deploy pinned; once live,
// every version but the pinned and the latest is destroyed, and what no service runs any more is deleted. Nothing here
// reaches a network.

const network = refuseNetwork();
test.after(() => network.restore());

const DEPLOYMENT = "dep_abcdefghijklmnop";
const OTHER_DEPLOYMENT = "dep_qrstuvwxyz234567";
const idOf = (name, deploymentId = DEPLOYMENT) => `${deploymentId}-${name}`;
const last = (path) => String(path).split("/").pop();
const refusal = (promise) => promise.then(() => assert.fail("taken"), (error) => error);
const refsOf = (listed) => listed.map(({ name, revision }) => ({ name, revision }));

/** The stand-in, a client over it (its request reports kept) and the adapter's secrets of one deployment's app. */
function secretsWorld() {
  const standIn = createGoogleStandIn();
  const reports = [];
  const client = createGoogleClient({ credential: standIn.token(), fetch: standIn.fetch, onRequest: (entry) => reports.push(entry) });
  const adapterFor = (id) => createGoogleAdapter({
    client, project: standIn.project, region: standIn.region, nixpkgs: NIXPKGS, pause: async () => standIn.advance(), deployment: { id, app: "shop", environment: "production" }
  });
  const adapter = adapterFor(DEPLOYMENT);
  return { standIn, client, adapter, adapterFor, reports, secrets: adapter.secretsOf({ deploymentId: DEPLOYMENT, app: "shop" }) };
}

const secretNamed = (standIn, id) => standIn.platform.secrets().find((secret) => last(secret.name) === id) ?? null;

/** A call tried again while its image builds, the stand-in moved on between, as the engine's next step does. */
async function whenBuilt(standIn, call) {
  for (let tries = 0; ; tries += 1) {
    try {
      return await call();
    } catch (error) {
      if (error?.code !== "build_running" || tries >= 20) throw error;
      standIn.advance();
    }
  }
}

/** A service's rollout moved on until it ends: answers how it ended. */
async function settle(standIn, adapter, id) {
  for (let tries = 0; tries < 40; tries += 1) {
    standIn.advance();
    const refresh = await adapter.readRefresh(id, "settings:check");
    if (refresh.state !== "rolling") return refresh;
  }
  return { state: "rolling" };
}

secretsContract("Google", async () => {
  const { standIn, secrets } = secretsWorld();
  return { secrets, requests: () => standIn.requests().length, down: (on) => { standIn.faults.down = on; } };
});

test("Google: each Production secret is a Secret Manager secret of its own, named and labelled by its deployment; a removal labels it and keeps its versions", async () => {
  const { standIn, adapter, adapterFor, secrets } = secretsWorld();
  const first = await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "google-1" });
  assert.equal(first.revision, "1");
  const made = secretNamed(standIn, idOf("STRIPE_KEY"));
  assert.deepEqual(made.labels, { "vibe64-deployment": DEPLOYMENT, "vibe64-app": "shop", "vibe64-environment": "production", "vibe64-kind": "secret" });
  const [version] = standIn.platform.secretVersions(idOf("STRIPE_KEY"));
  assert.deepEqual(await secrets.list(), [{ name: "STRIPE_KEY", setAt: version.createTime, revision: "1", restoreOnly: false }]);
  assert.equal(first.setAt, version.createTime);

  // Removed, it is labelled so and listed no more, but its versions stay: a running service may run one.
  await secrets.remove("STRIPE_KEY", { idempotencyKey: "google-remove" });
  assert.equal(secretNamed(standIn, idOf("STRIPE_KEY")).labels["vibe64-removed"], "true");
  assert.equal(standIn.platform.secretValue(idOf("STRIPE_KEY"), "1"), "stripe-1");
  assert.deepEqual(await secrets.list(), []);

  // Set again, it is the same secret, unlabelled, with a new version.
  const again = await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "google-2" });
  assert.equal(again.revision, "2");
  assert.equal(secretNamed(standIn, idOf("STRIPE_KEY")).labels["vibe64-removed"], undefined);
  assert.deepEqual((await secrets.list()).map((one) => [one.name, one.revision]), [["STRIPE_KEY", "2"]]);

  // Another deployment's secrets, in the same project, are its own: neither listed, read nor removed here.
  const other = adapterFor(OTHER_DEPLOYMENT).secretsOf({ deploymentId: OTHER_DEPLOYMENT, app: "shop" });
  await other.set("OTHER_KEY", "other-1", { idempotencyKey: "google-other" });
  assert.deepEqual((await secrets.list()).map((one) => one.name), ["STRIPE_KEY"]);
  assert.equal((await refusal(secrets.read("OTHER_KEY"))).code, "secret_not_found");
  assert.equal((await refusal(secrets.remove("OTHER_KEY", { idempotencyKey: "google-other-remove" }))).code, "secret_not_found");
  assert.deepEqual((await other.list()).map((one) => one.name), ["OTHER_KEY"]);

  // A machine's app is no Google Cloud thing, and a deployment id that isn't one names no secret.
  assert.equal(adapter.secretsOf({ vps: "vps_1", app: "shop" }), null);
  assert.throws(() => adapter.secretsOf({ deploymentId: "dep_x/../secrets", app: "shop" }), TypeError);
});

test("Google: a list reads each secret's latest version's metadata and never a value; a read takes the version it names", async () => {
  const { standIn, secrets } = secretsWorld();
  await secrets.set("BETA_KEY", "beta-1", { idempotencyKey: "beta-1" });
  await secrets.set("BETA_KEY", "beta-2", { idempotencyKey: "beta-2" });
  await secrets.set("ALPHA_KEY", "alpha-1", { idempotencyKey: "alpha-1" });
  const before = standIn.requests().length;
  const listed = await secrets.list();
  assert.deepEqual(listed.map((one) => [one.name, one.revision]), [["ALPHA_KEY", "1"], ["BETA_KEY", "2"]]);
  const asked = standIn.requests().slice(before);
  const secretsPath = `v1/projects/${standIn.project}/secrets`;
  assert.deepEqual(asked.map(({ method, path }) => `${method} ${path}`).sort(), [
    `GET ${secretsPath}`, `GET ${secretsPath}/${idOf("ALPHA_KEY")}/versions/latest`, `GET ${secretsPath}/${idOf("BETA_KEY")}/versions/latest`
  ]);
  assert.deepEqual(asked[0].query.filter, [`labels.vibe64-deployment=${DEPLOYMENT} AND labels.vibe64-kind=secret`]);

  const reading = standIn.requests().length;
  const read = await secrets.read("BETA_KEY");
  assert.deepEqual([read.name, read.value, read.revision], ["BETA_KEY", "beta-2", "2"]);
  assert.ok(standIn.requests().slice(reading).some((request) => request.path === `${secretsPath}/${idOf("BETA_KEY")}/versions/2:access`));
});

test("Google: no value reaches the client's request reports or any request but the version's own payload", async () => {
  const { standIn, reports, secrets } = secretsWorld();
  const value = `sk_${CONTRACT_SENTINEL}`;
  await secrets.set("STRIPE_KEY", value, { idempotencyKey: "google-sentinel" });
  assert.equal((await secrets.read("STRIPE_KEY")).value, value);
  await secrets.list();
  await secrets.remove("STRIPE_KEY", { idempotencyKey: "google-sentinel-remove" });
  for (const form of [value, Buffer.from(value).toString("base64")]) {
    assert.ok(!JSON.stringify(reports).includes(form), "a request report holds no value");
    assert.ok(!JSON.stringify(standIn.requests()).includes(form), "stand-in fidelity: its log keeps a version's digest, and no other request holds the value");
  }
  assert.ok(standIn.requests().some((request) => request.path.endsWith(":addVersion") && /^[0-9a-f]{64}$/u.test(request.body.payload.sha256)));
});

test("Google: once live, a secret keeps the version its Deploy pinned and the latest, though no service runs either, and a removed one goes", async () => {
  const { standIn, secrets } = secretsWorld();
  for (const value of ["one", "two", "three"]) await secrets.set("STRIPE_KEY", value, { idempotencyKey: `kept-${value}` });
  await secrets.set("GONE_KEY", "gone", { idempotencyKey: "kept-gone" });
  await secrets.remove("GONE_KEY", { idempotencyKey: "kept-gone-remove" });
  await secrets.deployed([{ name: "STRIPE_KEY", revision: "2" }]);
  assert.deepEqual(standIn.platform.secretVersions(idOf("STRIPE_KEY")).map((version) => [version.version, version.state]), [["1", "DESTROYED"], ["2", "ENABLED"], ["3", "ENABLED"]]);
  assert.equal(secretNamed(standIn, idOf("GONE_KEY")), null);
  assert.equal((await secrets.read("STRIPE_KEY")).value, "three");
});

test("Google: a service runs the version its Deploy pinned; a Set between Deploys changes nothing running, and the next refresh, release or create moves it", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const deployed = first.record;
  const secrets = adapter.secretsOf({ deploymentId: deployed.deploymentId, app: deployed.app });
  const ids = { "shop-web": deployed.items["service.web"].id, "shop-workers": deployed.items["service.workers"].id };
  const revisionsOf = async () => Object.fromEntries((await adapter.inventory()).filter((thing) => Object.keys(ids).includes(thing.name)).map((thing) => [thing.name, thing.secretRevisions]));
  const valuesOf = (name) => Object.keys(ids).map((service) => standIn.environmentOf(service)[name]);

  // Services given their secrets by value run no Production secret: the next Deploy's refresh moves them.
  assert.deepEqual(await revisionsOf(), { "shop-web": {}, "shop-workers": {} });

  await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "pin-1" });
  const listed = await secrets.list();
  for (const id of Object.values(ids)) {
    assert.equal(await adapter.putSettings(id, { settings: {}, secrets: {}, secretRefs: refsOf(listed), hash: "pin-1" }), "settings");
    assert.equal((await settle(standIn, adapter, id)).state, "succeeded");
  }
  assert.deepEqual(await revisionsOf(), { "shop-web": { STRIPE_KEY: "1" }, "shop-workers": { STRIPE_KEY: "1" } });
  assert.deepEqual(valuesOf("STRIPE_KEY"), ["stripe-1", "stripe-1"]);
  // Cloud Run names the version; the machines' metadata names it too; each service's own account reads the secret.
  const secretId = idOf("STRIPE_KEY", deployed.deploymentId);
  const webEntry = standIn.run.service("shop-web").template.containers[0].env.find((entry) => entry.name === "STRIPE_KEY");
  assert.deepEqual(webEntry.valueSource, { secretKeyRef: { secret: secretId, version: "1" } });
  assert.match(standIn.compute.metadataOf("shop-workers")["vibe64-secrets"], new RegExp(`^STRIPE_KEY=projects/${standIn.project}/secrets/${secretId}/versions/1$`, "mu"));
  const readers = standIn.policy(`secrets/${secretId}`).bindings.find((binding) => binding.role === "roles/secretmanager.secretAccessor").members;
  assert.deepEqual(readers.map((member) => /^serviceAccount:v64-(shop-[a-z]+)-/u.exec(member)?.[1]).sort(), ["shop-web", "shop-workers"]);

  // A Set between Deploys: what runs keeps the version it was given.
  await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "pin-2" });
  assert.deepEqual(valuesOf("STRIPE_KEY"), ["stripe-1", "stripe-1"]);
  assert.deepEqual(await revisionsOf(), { "shop-web": { STRIPE_KEY: "1" }, "shop-workers": { STRIPE_KEY: "1" } });

  // The next Deploy: web's release and the workers' refresh take the version it read.
  const next = await secrets.list();
  const release = releaseOf("c2", workersStack());
  const released = await whenBuilt(standIn, () => adapter.releaseService(ids["shop-web"], adapter.serviceUpload(release.archive, release.declarations.web), {
    values: { settings: {}, secrets: {}, secretRefs: refsOf(next), hash: "pin-2" }
  }));
  assert.equal((await settle(standIn, adapter, ids["shop-web"])).state, "succeeded");
  await adapter.putSettings(ids["shop-workers"], { settings: {}, secrets: {}, secretRefs: refsOf(next), hash: "pin-2" });
  assert.equal((await settle(standIn, adapter, ids["shop-workers"])).state, "succeeded");
  assert.deepEqual(valuesOf("STRIPE_KEY"), ["stripe-2", "stripe-2"]);
  assert.deepEqual(await revisionsOf(), { "shop-web": { STRIPE_KEY: "2" }, "shop-workers": { STRIPE_KEY: "2" } });

  // A service made at a Deploy is given the same references, read by its own account.
  const extra = await adapter.createService({
    name: "shop-extra", exposure: "internal", size: "run-1-2", instances: 1, app: release.declarations.web.name, version: released.version,
    settings: {}, secrets: {}, secretRefs: refsOf(next), domain: null, connections: [], labels: labelsFor(deployed, { kind: "service", name: "extra" })
  });
  assert.equal((await settle(standIn, adapter, extra.id)).state, "succeeded");
  assert.equal(standIn.environmentOf("shop-extra").STRIPE_KEY, "stripe-2");
  assert.deepEqual((await adapter.inventory()).find((thing) => thing.name === "shop-extra").secretRevisions, { STRIPE_KEY: "2" });
});

test("Google: once live, every version but the pinned and the latest is destroyed, and a secret no service runs any more is deleted", async () => {
  const { standIn, client, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const deployed = first.record;
  const secrets = adapter.secretsOf({ deploymentId: deployed.deploymentId, app: deployed.app });
  const ids = [deployed.items["service.web"].id, deployed.items["service.workers"].id];
  const id = (name) => idOf(name, deployed.deploymentId);
  const states = (name) => standIn.platform.secretVersions(id(name)).map((version) => [version.version, version.state]);
  const held = () => standIn.platform.secrets().map((secret) => last(secret.name));
  // The services' own secrets of before (release A's `<service>-<KEY>`), apart from the resources' and the bucket keys.
  const ownOfBefore = standIn.platform.secrets().filter((secret) => secret.labels?.["vibe64-item"]?.startsWith("service_") && !secret.labels["vibe64-consumer"]).map((secret) => last(secret.name));
  assert.ok(ownOfBefore.includes("shop-web-SESSION_SECRET"), ownOfBefore.join(", "));
  const resourcesOwn = held().filter((name) => !ownOfBefore.includes(name));

  // While the services run their own secrets still, a live Deploy keeps every one of them.
  const before = held();
  await secrets.deployed([]);
  assert.deepEqual(held(), before);

  await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "live-1" });
  await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "live-2" });
  await secrets.set("HELD_KEY", "held-1", { idempotencyKey: "live-held" });
  await secrets.set("GONE_KEY", "gone-1", { idempotencyKey: "live-gone" });
  await secrets.remove("GONE_KEY", { idempotencyKey: "live-gone-remove" });
  const listed = await secrets.list();
  assert.deepEqual(listed.map((one) => [one.name, one.revision]), [["HELD_KEY", "1"], ["STRIPE_KEY", "2"]]);
  for (const service of ids) {
    await adapter.putSettings(service, { settings: {}, secrets: {}, secretRefs: refsOf(listed), hash: "live" });
    assert.equal((await settle(standIn, adapter, service)).state, "succeeded");
  }
  // After the Deploy read its list: a new version, and a removal of a secret the services run.
  await secrets.set("STRIPE_KEY", "stripe-3", { idempotencyKey: "live-3" });
  await secrets.remove("HELD_KEY", { idempotencyKey: "live-held-remove" });

  await secrets.deployed(listed);
  assert.deepEqual(states("STRIPE_KEY"), [["1", "DESTROYED"], ["2", "ENABLED"], ["3", "ENABLED"]]);
  assert.equal(held().includes(id("GONE_KEY")), false, "a removed secret no service runs is deleted");
  assert.deepEqual(states("HELD_KEY"), [["1", "ENABLED"]], "a removed secret a service still runs stays until a live Deploy no longer runs it");
  for (const name of ownOfBefore) assert.equal(held().includes(name), false, `${name}: no service runs it any more`);
  for (const name of resourcesOwn) assert.ok(held().includes(name), `${name}: a resource's secret stays`);
  assert.deepEqual(["shop-web", "shop-workers"].map((name) => standIn.environmentOf(name).STRIPE_KEY), ["stripe-2", "stripe-2"]);

  // A destroyed version is read by no one, as Google's isn't: its access is refused, and a service handed it doesn't start.
  const refused = await refusal(client.call("secretmanager", "GET", `v1/projects/${standIn.project}/secrets/${id("STRIPE_KEY")}/versions/1:access`));
  assert.deepEqual([refused.status, refused.code], [400, "FAILED_PRECONDITION"]);

  // The next live Deploy runs the latest: the version before it goes, and the removed secret none runs now.
  const latest = await secrets.list();
  for (const service of ids) {
    await adapter.putSettings(service, { settings: {}, secrets: {}, secretRefs: refsOf(latest), hash: "live-next" });
    assert.equal((await settle(standIn, adapter, service)).state, "succeeded");
  }
  await secrets.deployed(latest);
  assert.deepEqual(states("STRIPE_KEY"), [["1", "DESTROYED"], ["2", "DESTROYED"], ["3", "ENABLED"]]);
  assert.equal(held().includes(id("HELD_KEY")), false);
  assert.equal(standIn.environmentOf("shop-workers").STRIPE_KEY, "stripe-3");

  await adapter.putSettings(ids[0], { settings: {}, secrets: {}, secretRefs: [{ name: "STRIPE_KEY", revision: "1" }], hash: "destroyed" });
  const failed = await settle(standIn, adapter, ids[0]);
  assert.equal(failed.state, "failed");
  assert.match(failed.error.message, /versions\/1\] is in DESTROYED state/u);
});

test("Google: once live, a deleted service's binding, which Google names deleted:, is taken off the deployment's secrets; the others' stay", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  await secrets.set("MAIL_PASSWORD", "mail-1", { idempotencyKey: "mail-1" });
  const first = await run({ record, commit: "c1", env: { MAX_JOBS: "8" }, secrets: { makers: { SETUP_CODE: () => "setupsentinel4d2e" } } });
  assert.equal(first.outcome, "live", first.message);
  const readers = (name) => (standIn.policy(`secrets/${record.deploymentId}-${name}`).bindings ?? [])
    .filter((binding) => binding.role === "roles/secretmanager.secretAccessor").flatMap((binding) => binding.members).sort();
  const accountOf = (service) => `serviceAccount:${accountIdOf(service)}@${standIn.project}.iam.gserviceaccount.com`;
  assert.deepEqual(readers("SESSION_SECRET"), [accountOf("shop-web"), accountOf("shop-workers")].sort());
  const workers = (await adapter.inventory()).find((one) => one.name === "shop-workers");
  await adapter.deleteService(workers.id);
  assert.match(readers("SESSION_SECRET").find((member) => member !== accountOf("shop-web")) ?? "", /^deleted:serviceAccount:/u);
  await secrets.deployed(await secrets.list());
  assert.deepEqual(readers("SESSION_SECRET"), [accountOf("shop-web")]);
  assert.deepEqual(readers("MAIL_PASSWORD"), [accountOf("shop-web")]);
});

test("Google: Production's secrets reached no network", () => {
  assert.deepEqual(network.attempts, []);
});
