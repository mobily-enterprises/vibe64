import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { accountIdOf } from "../../packages/vibe64-deploy/src/adapters/google/names.js";
import { createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { servicePackages } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { settingsPerService, withRootFile } from "../../packages/vibe64-deploy/src/package.js";
import { planOf } from "../../packages/vibe64-deploy/src/plan.js";
import { newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { moveSealed, secretsHash } from "../../packages/vibe64-deploy/src/secrets.js";
import { deploy } from "../../packages/vibe64-deploy/src/steps.js";
import { MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { awsWorld } from "./deployAwsHelpers.js";
import { googleWorld } from "./deployGoogleHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";
import { world } from "./vibe64DeployStandInHelpers.js";

// A Deploy whose Production secrets the provider holds (steps.js deploy's `secrets`), through the engine against
// mobilynet's stand-in: the provider's list read once and its hash checked, a missing name stopping the Deploy before
// any change, the generated secrets and the setup code made once at the provider, each service given its own secrets as
// its refresh starts (never a value of its own), a Set reaching Production at the next Deploy, and release A's first
// Deploy taking the services' own copies off once. No value is in a report, the record, the request log or onRequest's
// entries. AWS and Google, which wire exactly the references a service is given, show each service given its own alone,
// read by its own role or account alone, a scope narrowed taking that read away once the Deploy is live.

const network = refuseNetwork();
const DOMAIN = "memobot.example.com";
const HOLDER = "Vibe64 on laptop";
const STRIPE = "sk_live_sentinel_3b7e";
const SETUP = "setupsentinel8c1d4e2f9a7b";
const GENERATED = Object.freeze(["AUTH_LOCAL_SECOND_FACTOR_KEY", "AUTH_LOCAL_SESSION_SECRET", "MEMOBOT_COMPUTERS_SECRET", "MEMOBOT_FILES_PASSPHRASE", "MEMOBOT_VAULT_KEY"]);
// A resource the person supplies (their mail account), whose settings Production doesn't make.
const MAIL = Object.freeze({
  component: "mail",
  resource: { id: "mail", kind: "smtp", environmentAlternatives: [{ preferred: true, bindings: { host: "SMTP_HOST", password: "SMTP_PASSWORD" } }] }
});

// The Production Env's plain entries, which a host gives the engine once the provider holds the secrets.
const PLAIN_RECORDS = Object.freeze([{ key: "MEMOBOT_OWNERS", secret: false }, { key: "MEMOBOT_MAX_COMPUTERS", secret: false, services: ["computers"] }]);
const PLAIN_ENV = Object.freeze({ MEMOBOT_OWNERS: "owner@example.com", MEMOBOT_MAX_COMPUTERS: "4" });
// Before release A: the Env held every secret sealed and gave each to its services as their own.
const SEALED_RECORDS = Object.freeze([{ key: "STRIPE_SECRET_KEY", secret: true, services: ["web"] }, ...PLAIN_RECORDS]);
const SEALED_ENV = Object.freeze({
  ...PLAIN_ENV, AUTH_LOCAL_SESSION_SECRET: "session-1", MEMOBOT_VAULT_KEY: "vault-1", AUTH_LOCAL_SECOND_FACTOR_KEY: "second-1",
  MEMOBOT_FILES_PASSPHRASE: "files-1", MEMOBOT_COMPUTERS_SECRET: "computers-1", AUTH_LOCAL_SETUP_CODE: "setup-1", STRIPE_SECRET_KEY: STRIPE
});

/** The two-service Stack's needs, with these resources. */
function stackOf(resources = MEMOBOT_RESOURCES) {
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  return { deployment, needs: needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase }).needs };
}

/** A release of a commit with the Production Env's entries and values. */
function releaseOf(commit, { deployment, needs }, { env, records }) {
  const settings = settingsPerService(needs, records.filter((record) => needs.services.some((one) => (record.services ?? ["web"]).includes(one.id))));
  const { declarations } = servicePackages({ app: "memobot", deployment, needs, settings });
  return { id: commit, archive: withRootFile(gzipSync(Buffer.alloc(1024)), "commit.txt", commit).bytes, declarations, settings, env, domain: DOMAIN };
}

/** The stand-in, the adapter over a client whose onRequest entries are kept, every report kept, and a Deploy helper. */
function setup({ wrap = (made) => made } = {}) {
  const parts = world();
  parts.standIn.setQuota(parts.projectId, { vcpus: 96, memoryGib: 192 });
  const entries = [];
  const client = createMobilynetClient({ baseUrl: parts.standIn.baseUrl, credential: parts.standIn.key, fetch: parts.standIn.fetch, onRequest: (entry) => entries.push(entry) });
  const adapter = wrap(createMobilynetAdapter({ client, project: parts.projectId, leases: true }));
  const reports = [];
  const run = async ({ record, commit, secrets, env = PLAIN_ENV, records = PLAIN_RECORDS, stack = stackOf(), pause = () => parts.standIn.advance() }) => {
    const plan = planOf({ needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer(), choices: {}, decisions: {} });
    return deploy({
      adapter, needs: stack.needs, record, planHash: plan.hash, release: releaseOf(commit, stack, { env, records }), holder: HOLDER,
      pause, report: (event) => reports.push(event), ...(secrets ? { secrets } : {})
    });
  };
  const record = newRecord({ app: "memobot", environment: "production", provider: { id: "mobilynet", project: parts.projectId } });
  return { ...parts, adapter, entries, reports, run, record, secrets: adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app }) };
}

/** The names of the secrets a service holds as its own, its links' fields (`V64_DATABASE.password`) aside. */
const ownSecrets = (parts, record, service) => Object.keys(parts.standIn.services.service(record.items[`service.${service}`].id).secrets)
  .filter((name) => !name.includes(".")).sort();
/** The live instances of a service the record names. */
const liveOf = (parts, record, service) => parts.standIn.services.instances(record.items[`service.${service}`].id).filter((one) => one.rotation !== "gone");
/** What was written at mobilynet after `count` requests, the Deploy's lease aside: `[method, path]`. */
const writesAfter = (parts, count) => parts.standIn.requests().slice(count)
  .filter((one) => one.method !== "GET" && !one.path.startsWith("/v1/leases")).map((one) => [one.method, one.path]);
/** The deployError a Deploy is refused with. */
const refusedWith = (promise) => promise.then((done) => assert.fail(`deployed: ${JSON.stringify(done.outcome)}`), (error) => error);

test("a Deploy stops before any change, naming each setting a supplied resource needs that neither the Env nor the provider holds", async () => {
  const parts = setup();
  const stack = stackOf([...MEMOBOT_RESOURCES, MAIL]);
  const before = parts.standIn.requests().length;
  const error = await refusedWith(parts.run({ record: parts.record, commit: "c1", stack, secrets: {} }));
  assert.deepEqual([error.code, error.details?.missing], ["production_secrets_missing", [{ name: "SMTP_HOST", services: ["web"] }, { name: "SMTP_PASSWORD", services: ["web"] }]], error.stack);
  assert.match(error.message, /SMTP_HOST \(for web\), SMTP_PASSWORD \(for web\)/u);
  assert.deepEqual(writesAfter(parts, before), [], "nothing was made, set or changed");
  assert.deepEqual(parts.standIn.secrets.app(parts.projectId, "memobot"), {}, "no generated secret was made either");

  // The host in the Env, the password at the provider and its scope naming both services: the Deploy goes live, each
  // given the password. A plain entry under the same name is the provider's to give alone (one writer per name): no
  // service holds a copy of it.
  await parts.secrets.set("SMTP_PASSWORD", "smtp-password-1", { idempotencyKey: "smtp" });
  const live = await parts.run({
    record: parts.record, commit: "c1", stack, secrets: { scope: { SMTP_PASSWORD: ["web", "computers"] } }, env: { ...PLAIN_ENV, SMTP_HOST: "smtp.example.com", SMTP_PASSWORD: "plain-copy" },
    records: [...PLAIN_RECORDS, { key: "SMTP_HOST", secret: false }, { key: "SMTP_PASSWORD", secret: false }]
  });
  assert.equal(live.outcome, "live", live.message);
  for (const service of ["web", "computers"]) assert.deepEqual(liveOf(parts, live.record, service).map((one) => one.environment.SMTP_PASSWORD), ["smtp-password-1", "smtp-password-1"]);
  assert.equal(parts.standIn.services.service(live.record.items["service.web"].id).settings.SMTP_PASSWORD, undefined);
});

test("a Deploy makes each generated secret and the setup code it lacks once at the provider; no value reaches a report, the record, the request log or onRequest", async () => {
  const parts = setup();
  await parts.secrets.set("STRIPE_SECRET_KEY", STRIPE, { idempotencyKey: "stripe" });
  const first = await parts.run({ record: parts.record, commit: "c1", secrets: { makers: { AUTH_LOCAL_SETUP_CODE: () => SETUP } } });
  assert.equal(first.outcome, "live", first.message);
  const held = parts.standIn.secrets.app(parts.projectId, "memobot");
  assert.deepEqual(Object.keys(held).sort(), [...GENERATED, "AUTH_LOCAL_SETUP_CODE", "STRIPE_SECRET_KEY"].sort());
  assert.equal(held.AUTH_LOCAL_SETUP_CODE.value, SETUP);
  for (const name of GENERATED) assert.match(held[name].value, /^[A-Za-z0-9_-]{43}$/u, name);
  assert.deepEqual(parts.reports.filter((event) => event.kind === "secrets").map((event) => event.made), [[...GENERATED, "AUTH_LOCAL_SETUP_CODE"].sort()]);

  // Each service runs its own: web every secret, computers the generated ones (the setup code and Stripe's key, which
  // no scope names, are the public service's alone). None holds a value of its own, and the record names none.
  const own = { web: Object.keys(held), computers: GENERATED };
  for (const service of ["web", "computers"]) {
    for (const instance of liveOf(parts, first.record, service)) {
      for (const name of own[service]) assert.equal(instance.environment[name], held[name].value, `${service} ${name}`);
      for (const name of Object.keys(held).filter((one) => !own[service].includes(one))) assert.equal(instance.environment[name], undefined, `${service} ${name}`);
    }
    assert.deepEqual(ownSecrets(parts, first.record, service), []);
    assert.deepEqual(first.record.items[`service.${service}`].settingNames.filter((name) => Object.hasOwn(held, name)), []);
  }
  // The stand-in masks values in its own request log (its fidelity); the reports, the record and onRequest's entries are the engine's and client's proof.
  const seen = JSON.stringify([parts.reports, first.record, parts.standIn.requests(), parts.entries]);
  for (const [name, one] of Object.entries(held)) assert.ok(!seen.includes(one.value), `${name}'s value is in no report, record or log`);

  // Again: nothing made, nothing written, the same revisions run.
  const before = parts.standIn.requests().length;
  const again = await parts.run({ record: first.record, commit: "c1", secrets: {} });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(writesAfter(parts, before), []);
  assert.deepEqual(parts.standIn.secrets.app(parts.projectId, "memobot"), held);
});

test("a provider that fails to let go of the secrets' old versions once the Deploy is live is told in the report, and the Deploy still ends live", async () => {
  const asked = [];
  // The provider's own secrets, answering as they do but for `deployed`, which keeping the versions in use fails at.
  const failing = (adapter) => ({
    ...adapter,
    secretsOf: (...args) => ({ ...adapter.secretsOf(...args), deployed: async (refs) => {
      asked.push(refs);
      throw new Error("The provider refused to destroy version 1.");
    } })
  });
  const parts = setup({ wrap: failing });
  await parts.secrets.set("STRIPE_SECRET_KEY", STRIPE, { idempotencyKey: "stripe" });
  const live = await parts.run({ record: parts.record, commit: "c1", secrets: {} });
  assert.equal(live.outcome, "live", live.message);
  assert.equal(asked.length, 1, "the provider was told once, when the Deploy was live");
  assert.deepEqual(asked[0].map((ref) => ref.name).sort(), [...GENERATED, "STRIPE_SECRET_KEY"].sort(), "with the versions the services run");
  const said = parts.reports.filter((event) => event.kind === "secrets" && /^Letting go of secrets' versions no service runs failed/u.test(event.words ?? ""));
  assert.equal(said.length, 1, JSON.stringify(parts.reports.map((event) => event.words)));
  assert.equal(said[0].words, "Letting go of secrets' versions no service runs failed: the next live Deploy tries again");
  assert.equal(liveOf(parts, live.record, "web").length > 0, true, "the services run");
});

test("a Set between Deploys reaches no running instance; the next Deploy rolls the services it goes to onto it, and the one after changes nothing", async () => {
  const parts = setup();
  await parts.secrets.set("STRIPE_SECRET_KEY", "sk_first", { idempotencyKey: "stripe-1" });
  const first = await parts.run({ record: parts.record, commit: "c1", secrets: {} });
  assert.equal(first.outcome, "live", first.message);
  // Stripe's key, which no scope names, is the public service's alone.
  const stripeOf = (record) => liveOf(parts, record, "web").map((one) => one.environment.STRIPE_SECRET_KEY);

  const second = await parts.secrets.set("STRIPE_SECRET_KEY", "sk_second", { idempotencyKey: "stripe-2" });
  for (let step = 0; step < 10; step += 1) parts.standIn.advance();
  assert.deepEqual(stripeOf(first.record), Array(2).fill("sk_first"), "a Set waits for the next Deploy");

  const before = parts.standIn.requests().length;
  const rolled = await parts.run({ record: first.record, commit: "c1", secrets: {} });
  assert.equal(rolled.outcome, "live", rolled.message);
  assert.deepEqual(stripeOf(rolled.record), Array(2).fill("sk_second"));
  const web = rolled.record.items["service.web"].id;
  assert.deepEqual(writesAfter(parts, before), [["PUT", `/v1/services/${web}/settings`]], "a settings refresh of web alone, the release kept");
  const revisions = (await parts.adapter.inventory()).filter((one) => one.id === web).map((one) => one.secretRevisions.STRIPE_SECRET_KEY);
  assert.deepEqual(revisions, [second.revision]);

  const after = parts.standIn.requests().length;
  const same = await parts.run({ record: rolled.record, commit: "c1", secrets: {} });
  assert.equal(same.outcome, "live", same.message);
  assert.deepEqual(writesAfter(parts, after), []);
});

test("a Set while a Deploy runs reaches the services through the refreshes it starts, given once: the Deploy ends live, and the next gives nothing", async () => {
  const parts = setup();
  await parts.secrets.set("STRIPE_SECRET_KEY", "sk_first", { idempotencyKey: "stripe-1" });
  const first = await parts.run({ record: parts.record, commit: "c1", secrets: {} });
  assert.equal(first.outcome, "live", first.message);

  // Set once the next Deploy read its list, before any service is handed its release.
  let during = null;
  const pause = async () => {
    during ??= await parts.secrets.set("STRIPE_SECRET_KEY", "sk_during", { idempotencyKey: "stripe-during" });
    parts.standIn.advance();
  };
  const second = await parts.run({ record: first.record, commit: "c2", secrets: {}, pause });
  assert.equal(second.outcome, "live", second.message);
  assert.ok(second.steps.filter((step) => step.startsWith("putSettings")).length <= 2, second.steps.join("\n"));
  assert.deepEqual(liveOf(parts, second.record, "web").map((one) => one.environment.STRIPE_SECRET_KEY), ["sk_during", "sk_during"]);
  const third = await parts.run({ record: second.record, commit: "c2", secrets: {} });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(third.steps.filter((step) => /^(putSettings|releaseService|createService)\b/u.test(step)), []);
});

test("release A: services deployed with their own secrets take the provider's once they are moved, the first Deploy after bringing remove of the names once, never again", async () => {
  const parts = setup();
  const before = await parts.run({ record: parts.record, commit: "c1", env: SEALED_ENV, records: SEALED_RECORDS });
  assert.equal(before.outcome, "live", before.message);
  const web = before.record.items["service.web"].id;
  assert.deepEqual(ownSecrets(parts, before.record, "web"), [...GENERATED, "AUTH_LOCAL_SETUP_CODE", "STRIPE_SECRET_KEY"].sort(), "before A, web held each secret as its own");

  // The host moves its sealed copies to the provider (secrets.js moveSealed), then deploys with the provider's.
  const secretNames = new Set([...GENERATED, "AUTH_LOCAL_SETUP_CODE", "STRIPE_SECRET_KEY"]);
  const sealed = Object.entries(SEALED_ENV).filter(([name]) => secretNames.has(name)).map(([name, value]) => ({ name, revision: 1, value: () => value }));
  const { moved, failed } = await moveSealed({ secrets: parts.secrets, project: "memobot", sealed });
  assert.deepEqual([moved.length, failed], [secretNames.size, []]);

  const at = parts.standIn.requests().length;
  const first = await parts.run({ record: before.record, commit: "c2", secrets: {} });
  assert.equal(first.outcome, "live", first.message);
  const releases = parts.standIn.requests().slice(at).filter((one) => one.method === "POST" && /\/releases$/u.test(one.path) && one.body?.version);
  const removed = Object.fromEntries(releases.map((one) => [one.path.includes(web) ? "web" : "computers", one.body.remove ?? []]));
  assert.deepEqual(removed.web, [...secretNames].sort());
  assert.deepEqual(removed.computers, [...GENERATED].sort(), "computers held the generated secrets, not Stripe's or the setup code");
  assert.ok(releases.every((one) => Object.keys(one.body.secrets ?? {}).length === 0), "no service is given a secret of its own");
  for (const service of ["web", "computers"]) {
    assert.deepEqual(ownSecrets(parts, first.record, service), []);
    assert.deepEqual(liveOf(parts, first.record, service).map((one) => one.environment.AUTH_LOCAL_SESSION_SECRET), ["session-1", "session-1"]);
  }
  assert.deepEqual(liveOf(parts, first.record, "web").map((one) => one.environment.STRIPE_SECRET_KEY), [STRIPE, STRIPE]);

  const later = parts.standIn.requests().length;
  const next = await parts.run({ record: first.record, commit: "c3", secrets: {} });
  assert.equal(next.outcome, "live", next.message);
  const again = parts.standIn.requests().slice(later).filter((one) => one.method === "POST" && /\/releases$/u.test(one.path) && one.body?.version);
  assert.ok(again.length === 2 && again.every((one) => (one.body.remove ?? []).length === 0), JSON.stringify(again.map((one) => one.body)));
  assert.ok(!JSON.stringify([parts.reports, next.record, parts.entries]).includes(STRIPE));
});

test("a Deploy whose secrets changed since the owner saw them is refused before any change", async () => {
  const parts = setup();
  await parts.secrets.set("STRIPE_SECRET_KEY", "sk_seen", { idempotencyKey: "seen" });
  const seen = secretsHash(await parts.secrets.list());
  await parts.secrets.set("STRIPE_SECRET_KEY", "sk_changed", { idempotencyKey: "changed" });
  const before = parts.standIn.requests().length;
  const error = await refusedWith(parts.run({ record: parts.record, commit: "c1", secrets: { hash: seen } }));
  assert.deepEqual([error.code, error.status], ["production_plan_changed", 409]);
  assert.deepEqual(writesAfter(parts, before), []);
  const live = await parts.run({ record: parts.record, commit: "c1", secrets: { hash: secretsHash(await parts.secrets.list()) } });
  assert.equal(live.outcome, "live", live.message);
});

test("which services a provider's secret goes to is the Stack's and the host's scope's alone: a release's settings declaring it secret on every service give it only where the scope names", async () => {
  const parts = setup();
  await parts.secrets.set("STRIPE_SECRET_KEY", STRIPE, { idempotencyKey: "stripe" });
  const records = [...PLAIN_RECORDS, { key: "STRIPE_SECRET_KEY", secret: true, services: ["web", "computers"] }];
  const live = await parts.run({ record: parts.record, commit: "c1", records, secrets: { scope: { STRIPE_SECRET_KEY: ["computers"] } } });
  assert.equal(live.outcome, "live", live.message);
  const stripeOf = (service) => [...new Set(liveOf(parts, live.record, service).map((one) => one.environment.STRIPE_SECRET_KEY ?? null))];
  assert.deepEqual([stripeOf("web"), stripeOf("computers")], [[null], [STRIPE]]);
});

// The two-service app of AWS's and Google's tests (tests/fixtures/deployWorkersApp.js): its Production Env's plain entry,
// its generated secret and setup code, and the secret the person sets.
const WORKERS_PLAIN = Object.freeze({ env: { MAX_JOBS: "8" }, records: [{ key: "MAX_JOBS", secret: false, services: ["workers"] }] });
const WORKERS_SECRETS = Object.freeze(["MAIL_PASSWORD", "SESSION_SECRET", "SETUP_CODE"]);
const WORKERS_SETUP = "workerssetupsentinel5e1a9c";
/** The steps of a Deploy that give a service its values or a release: none where the provider runs what was listed. */
const givingSteps = (done) => done.steps.filter((step) => /^(putSettings|releaseService|createService|uploadRelease)\b/u.test(step));

test("AWS through the engine: each secret made once and given at its listed version to its own services alone, read by their roles alone, a Set rolled where it goes, a scope's change reaching the service it adds or takes away and its read, VIBE64DEPLOYED on what runs", async () => {
  const { standIn, client, adapter, run, record } = awsWorld();
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  await secrets.set("MAIL_PASSWORD", "mail-first", { idempotencyKey: "mail-1" });
  const reports = [];
  const first = await run({ record, commit: "c1", ...WORKERS_PLAIN, secrets: { makers: { SETUP_CODE: () => WORKERS_SETUP } }, report: (event) => reports.push(event) });
  assert.equal(first.outcome, "live", first.message);
  const group = `v64-${record.deploymentId.slice(-8)}-service-workers`;
  const running = (name) => ["shop-web", group].map((service) => standIn.environmentOf(service).env[name]);
  const describe = (name) => client.json("secretsmanager", "DescribeSecret", { SecretId: `vibe64/${record.deploymentId}/secrets/${name}` });
  // Whether a task or machine each service starts could read a secret, with the role it starts with.
  const reads = (name) => ["shop-web", group].map((service) => standIn.mayRead(service, `vibe64/${record.deploymentId}/secrets/${name}`));
  const listed = await secrets.list();
  assert.deepEqual(listed.map((one) => one.name), WORKERS_SECRETS);
  // The generated secret is every service's; the setup code and the mail password, which no scope names, web's alone.
  assert.deepEqual([running("MAIL_PASSWORD"), running("SETUP_CODE")], [["mail-first", undefined], [WORKERS_SETUP, undefined]]);
  const [session] = running("SESSION_SECRET");
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(running("SESSION_SECRET"), [session, session]);
  // Each service's role reads its own secrets alone: workers' can't read web's mail password or setup code.
  assert.deepEqual([reads("MAIL_PASSWORD"), reads("SETUP_CODE"), reads("SESSION_SECRET")], [[true, false], [true, false], [true, true]]);
  // No service holds a secret of its own (`…/services/<item>`), and each version the services run is pinned by the adapter.
  assert.deepEqual(standIn.view().secrets.filter((one) => one.name.includes("/services/")).map((one) => one.name), []);
  for (const one of listed) assert.ok((await describe(one.name)).VersionIdsToStages[one.revision].includes("VIBE64DEPLOYED"), one.name);
  assert.ok(!JSON.stringify([reports, first.record, standIn.requests()]).includes(session) && !JSON.stringify([reports, first.record, standIn.requests()]).includes(WORKERS_SETUP));

  const second = await secrets.set("MAIL_PASSWORD", "mail-second", { idempotencyKey: "mail-2" });
  for (let step = 0; step < 10; step += 1) standIn.advance();
  assert.deepEqual(running("MAIL_PASSWORD"), ["mail-first", undefined], "a Set waits for the next Deploy");
  const rolled = await run({ record: first.record, commit: "c1", ...WORKERS_PLAIN, secrets: {} });
  assert.equal(rolled.outcome, "live", rolled.message);
  assert.deepEqual(givingSteps(rolled), ["putSettings web"], "workers, which isn't given the mail password, runs on");
  assert.deepEqual(running("MAIL_PASSWORD"), ["mail-second", undefined]);
  assert.deepEqual(running("SESSION_SECRET"), [session, session], "a generated secret is made once");
  assert.deepEqual((await describe("MAIL_PASSWORD")).VersionIdsToStages[second.revision], ["AWSCURRENT", "VIBE64DEPLOYED"]);

  // The host's scope gives the mail password to workers too, then takes it away: each reaches workers alone.
  const widened = await run({ record: rolled.record, commit: "c1", ...WORKERS_PLAIN, secrets: { scope: { MAIL_PASSWORD: ["web", "workers"] } } });
  assert.equal(widened.outcome, "live", widened.message);
  assert.deepEqual([givingSteps(widened), running("MAIL_PASSWORD"), reads("MAIL_PASSWORD")], [["putSettings workers"], ["mail-second", "mail-second"], [true, true]]);
  const narrowed = await run({ record: widened.record, commit: "c1", ...WORKERS_PLAIN, secrets: {} });
  assert.equal(narrowed.outcome, "live", narrowed.message);
  assert.deepEqual([givingSteps(narrowed), running("MAIL_PASSWORD")], [["putSettings workers"], ["mail-second", undefined]]);
  assert.deepEqual(reads("MAIL_PASSWORD"), [true, false], "once live, workers' role reads the mail password no more");
  const same = await run({ record: narrowed.record, commit: "c1", ...WORKERS_PLAIN, secrets: {} });
  assert.equal(same.outcome, "live", same.message);
  assert.deepEqual(givingSteps(same), []);
});

test("Google through the engine: each secret made once and given at its listed version to its own services alone, read by their accounts alone, a Set rolled where it goes, a scope's change reaching the service it adds or takes away and its read, older versions destroyed once live", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  await secrets.set("MAIL_PASSWORD", "mail-first", { idempotencyKey: "mail-1" });
  const first = await run({ record, commit: "c1", env: WORKERS_PLAIN.env, secrets: { makers: { SETUP_CODE: () => WORKERS_SETUP } } });
  assert.equal(first.outcome, "live", first.message);
  const running = (name) => ["shop-web", "shop-workers"].map((service) => standIn.environmentOf(service)[name]);
  const versions = (name) => standIn.platform.secretVersions(`${record.deploymentId}-${name}`).map((one) => [one.version, one.state]);
  // Whether each service's own account reads a secret, by the secret's policy.
  const reads = (name) => ["shop-web", "shop-workers"].map((service) => (standIn.policy(`secrets/${record.deploymentId}-${name}`).bindings ?? [])
    .some((binding) => binding.role === "roles/secretmanager.secretAccessor" && binding.members.includes(`serviceAccount:${accountIdOf(service)}@${standIn.project}.iam.gserviceaccount.com`)));
  assert.deepEqual((await secrets.list()).map((one) => one.name), WORKERS_SECRETS);
  // The generated secret is every service's; the setup code and the mail password, which no scope names, web's alone.
  assert.deepEqual([running("MAIL_PASSWORD"), running("SETUP_CODE")], [["mail-first", undefined], [WORKERS_SETUP, undefined]]);
  const [session] = running("SESSION_SECRET");
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(running("SESSION_SECRET"), [session, session]);
  assert.deepEqual([reads("MAIL_PASSWORD"), reads("SETUP_CODE"), reads("SESSION_SECRET")], [[true, false], [true, false], [true, true]]);
  // No service holds a secret of its own (`<service>-<NAME>`): each runs the deployment's.
  assert.deepEqual(standIn.platform.secrets().map((one) => one.name.split("/").pop()).filter((id) => id.endsWith("SESSION_SECRET")), [`${record.deploymentId}-SESSION_SECRET`]);

  await secrets.set("MAIL_PASSWORD", "mail-second", { idempotencyKey: "mail-2" });
  assert.deepEqual(running("MAIL_PASSWORD"), ["mail-first", undefined], "a Set waits for the next Deploy");
  const rolled = await run({ record: first.record, commit: "c1", env: WORKERS_PLAIN.env, secrets: {} });
  assert.equal(rolled.outcome, "live", rolled.message);
  assert.deepEqual(givingSteps(rolled), ["putSettings web"], "workers, which isn't given the mail password, runs on");
  assert.deepEqual([running("MAIL_PASSWORD"), running("SESSION_SECRET")], [["mail-second", undefined], [session, session]]);
  assert.deepEqual(versions("MAIL_PASSWORD"), [["1", "DESTROYED"], ["2", "ENABLED"]]);

  // The host's scope gives the mail password to workers too, then takes it away: each reaches workers alone.
  const widened = await run({ record: rolled.record, commit: "c1", env: WORKERS_PLAIN.env, secrets: { scope: { MAIL_PASSWORD: ["web", "workers"] } } });
  assert.equal(widened.outcome, "live", widened.message);
  assert.deepEqual([givingSteps(widened), running("MAIL_PASSWORD"), reads("MAIL_PASSWORD")], [["putSettings workers"], ["mail-second", "mail-second"], [true, true]]);
  const narrowed = await run({ record: widened.record, commit: "c1", env: WORKERS_PLAIN.env, secrets: {} });
  assert.equal(narrowed.outcome, "live", narrowed.message);
  assert.deepEqual([givingSteps(narrowed), running("MAIL_PASSWORD")], [["putSettings workers"], ["mail-second", undefined]]);
  assert.deepEqual(reads("MAIL_PASSWORD"), [true, false], "once live, workers' account reads the mail password no more");
  const same = await run({ record: narrowed.record, commit: "c1", env: WORKERS_PLAIN.env, secrets: {} });
  assert.equal(same.outcome, "live", same.message);
  assert.deepEqual(givingSteps(same), []);
});

test("no test of these reached the network", () => {
  network.restore();
  assert.deepEqual(network.attempts, []);
});
