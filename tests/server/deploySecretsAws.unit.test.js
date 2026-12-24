import assert from "node:assert/strict";
import test from "node:test";

import { createAwsClient } from "../../packages/vibe64-deploy/src/adapters/aws/client.js";
import { createAwsAdapter } from "../../packages/vibe64-deploy/src/adapters/aws/index.js";
import { specPlaceOf } from "../../packages/vibe64-deploy/src/adapters/aws/machine.js";
import { createAwsStandIn } from "../../packages/vibe64-deploy/src/adapters/aws/standIn.js";
import { LABEL, labelsFor, newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { NIXPKGS, awsWorld } from "./deployAwsHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";
import { CONTRACT_SENTINEL, secretsContract } from "./deploySecretsContract.js";

// Production's secrets at AWS, against AWS's stand-in: one Secrets Manager secret per name,
// vibe64/<deployment id>/secrets/<NAME>, tagged as the deployment's; each service given a reference to each, pinned at
// the version the Deploy listed (ECS's `arn:::versionId`, a machine's spec with an empty key), so a set between Deploys
// reaches no running service; a removed secret tagged so, readable to what pins it until a live Deploy no longer runs
// it, and only then deleted, recoverable for a week. No test here reaches a network.

const network = refuseNetwork();
const SECRET = CONTRACT_SENTINEL;
const READS = /^(Describe|List|Get|BatchGet)|^GET |^HEAD /u;
const isWrite = (request) => !READS.test(String(request.action));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The stand-in, a client over it that tells `heard` of each request, and the adapter of a new record's deployment. */
function secretsWorld() {
  const standIn = createAwsStandIn();
  const heard = [];
  const client = createAwsClient({ region: standIn.region, credential: standIn.credentials, fetch: standIn.fetch, now: standIn.now, onRequest: (entry) => heard.push(entry) });
  const record = newRecord({ app: "shop", environment: "production", provider: { id: "aws", project: `${standIn.account}/${standIn.region}` } });
  const adapter = createAwsAdapter({ client, deployment: { id: record.deploymentId, app: record.app, environment: record.environment }, nixpkgs: NIXPKGS, now: () => standIn.now().getTime() });
  return { standIn, client, adapter, record, heard, secrets: adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app }) };
}

const refusal = (promise) => promise.then(() => assert.fail("taken"), (error) => error);
const pathOf = (record, name) => `vibe64/${record.deploymentId}/secrets/${name}`;
const describeOf = (client, record) => (name) => client.json("secretsmanager", "DescribeSecret", { SecretId: pathOf(record, name) });
const secretNamed = (standIn, name) => standIn.view().secrets.find((one) => one.name === name);

/** A service's plain settings as it runs them: neither a secret nor a resource's link. */
function plainOf(standIn, name) {
  const { env, secrets } = standIn.environmentOf(name);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("V64_") && !secrets.includes(key)));
}

/** Every service given its plain settings and the listed secrets' references, as a Deploy's settings refresh does, rolled. */
async function refresh(adapter, standIn, listed) {
  for (const thing of (await adapter.inventory()).filter((one) => one.kind === "service")) {
    const refreshId = await adapter.putSettings(thing.id, {
      settings: plainOf(standIn, thing.name), secrets: {}, secretRefs: listed.map(({ name, revision }) => ({ name, revision })), hash: `refresh-${listed.length}`
    });
    for (let step = 0; ; step += 1) {
      const read = await adapter.readRefresh(thing.id, refreshId);
      if (read.state === "succeeded") break;
      if (read.state === "failed") assert.fail(`${thing.name}: ${read.error.message}`);
      assert.ok(step < 60, `${thing.name}'s refresh ends`);
      standIn.advance();
    }
  }
}

/** The container web's tasks run now. */
function webContainer(standIn) {
  const view = standIn.view();
  const web = view.services.find((one) => one.name === "shop-web" && one.status === "ACTIVE");
  const primary = web.deployments.find((one) => one.status === "PRIMARY");
  return view.taskDefinitions.find((one) => one.taskDefinitionArn === primary.taskDefinition).containerDefinitions[0];
}

/** The spec a machine of a group starts from, read where its user data names it. */
async function machineSpec(standIn, client, groupName) {
  const view = standIn.view();
  const group = view.scalingGroups.find((one) => one.name === groupName);
  const data = view.templates.find((one) => one.id === group.template.id).versions[Number(group.template.version) - 1];
  const [, bucket, key] = /^s3:\/\/([^/]+)\/(\S+) /u.exec(specPlaceOf(data.UserData));
  return JSON.parse((await client.s3("GET", bucket, key)).text);
}

secretsContract("AWS", async () => {
  const { standIn, secrets } = secretsWorld();
  return { secrets, requests: () => standIn.requests().length, down: (on) => { standIn.faults.down = on; } };
});

test("AWS: an adapter answers the secrets of its own deployment alone, and none of a machine's app", () => {
  const { adapter, record } = secretsWorld();
  assert.equal(adapter.secretsOf({ vps: "vps_1", app: "shop" }), null);
  assert.throws(() => adapter.secretsOf({ deploymentId: "dep_otherdeployment", app: "shop" }), TypeError);
  assert.throws(() => adapter.secretsOf({ deploymentId: record.deploymentId, app: "other" }), TypeError);
});

test("AWS: each secret is a Secrets Manager secret of its own, tagged as the deployment's, and a set repeated with its key answers the same version", async () => {
  const { standIn, client, record, secrets } = secretsWorld();
  const describe = describeOf(client, record);
  const made = await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "set-1" });
  const name = pathOf(record, "STRIPE_KEY");
  assert.deepEqual(secretNamed(standIn, name).tags, {
    [LABEL.deployment]: record.deploymentId, [LABEL.app]: "shop", [LABEL.environment]: "production", "vibe64-kind": "secret"
  });
  // Its revision is the version AWSCURRENT names, which the request's token made: a UUID of the engine's key.
  const create = standIn.requests().find((one) => one.action === "CreateSecret");
  assert.match(create.params.ClientRequestToken, UUID);
  // The stand-in masks the value in its own log (its fidelity to the provider's, not the client's doing), so this only reads the request.
  assert.equal(create.params.SecretString, "[secret]", "stand-in fidelity: the stand-in's log masks a secret's value");
  assert.equal(made.revision, create.params.ClientRequestToken);
  assert.deepEqual((await describe("STRIPE_KEY")).VersionIdsToStages, { [made.revision]: ["AWSCURRENT"] });

  // The same set again (a Deploy cut short) answers the version it made, and makes none.
  assert.equal((await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "set-1" })).revision, made.revision);
  const changed = await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "set-2" });
  assert.equal((await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "set-2" })).revision, changed.revision);
  assert.equal(secretNamed(standIn, name).versions, 2);
  assert.deepEqual((await describe("STRIPE_KEY")).VersionIdsToStages, { [made.revision]: ["AWSPREVIOUS"], [changed.revision]: ["AWSCURRENT"] });
  // A key used for another value is refused, the value in no part of the refusal, and nothing is made.
  const reused = await refusal(secrets.set("STRIPE_KEY", `other-${SECRET}`, { idempotencyKey: "set-2" }));
  assert.equal(reused.code, "ResourceExistsException");
  assert.ok(!JSON.stringify({ message: reused.message, stack: reused.stack, details: reused.details ?? null }).includes(SECRET));
  assert.equal(secretNamed(standIn, name).versions, 2);
  assert.equal((await secrets.read("STRIPE_KEY")).value, "stripe-2");
});

test("AWS: a secret at the deployment's name that isn't tagged as its own is never listed, read, changed or removed", async () => {
  const { standIn, record, secrets } = secretsWorld();
  standIn.handlers.secretsmanager.CreateSecret({ Name: pathOf(record, "THEIR_KEY"), SecretString: "theirs", Tags: [{ Key: "owner", Value: "someone" }] });
  assert.deepEqual(await secrets.list(), []);
  assert.equal((await refusal(secrets.read("THEIR_KEY"))).code, "secret_not_found");
  assert.equal((await refusal(secrets.remove("THEIR_KEY", { idempotencyKey: "remove-theirs" }))).code, "secret_not_found");
  assert.equal((await refusal(secrets.set("THEIR_KEY", "mine", { idempotencyKey: "set-theirs" }))).code, "aws_not_ours");
  const theirs = secretNamed(standIn, pathOf(record, "THEIR_KEY"));
  assert.deepEqual([theirs.versions, theirs.tags], [1, { owner: "someone" }]);
});

test("AWS: the list reads each secret as it is now, though ListSecrets may answer what it held minutes ago", async () => {
  const { standIn, secrets } = secretsWorld();
  await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "lag-1" });
  await secrets.set("OLD_KEY", "old-1", { idempotencyKey: "lag-old" });
  standIn.lagSecretList(true);
  const now = await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "lag-2" });
  await secrets.remove("OLD_KEY", { idempotencyKey: "lag-remove" });
  // ListSecrets still names OLD_KEY and the version before; the list says what Secrets Manager holds.
  assert.deepEqual((await secrets.list()).map((one) => [one.name, one.revision]), [["STRIPE_KEY", now.revision]]);
  standIn.lagSecretList(false);
});

test("AWS: services are given each secret pinned at its listed version, ECS's arn:::versionId and a machine's empty key, and report what they run", async () => {
  const { standIn, client, adapter, run, record } = awsWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const services = () => adapter.inventory().then((things) => things.filter((one) => one.kind === "service"));
  assert.deepEqual((await services()).map((one) => one.secretRevisions), [{}, {}]);

  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  const stripe = await secrets.set("STRIPE_KEY", `stripe-${SECRET}`, { idempotencyKey: "pin-stripe" });
  const token = await secrets.set("API_TOKEN", "token-1", { idempotencyKey: "pin-token" });
  await refresh(adapter, standIn, await secrets.list());
  const arnOf = async (name) => (await describeOf(client, record)(name)).ARN;

  // ECS: each one the whole of its secret, at its version; the services' own JSON secrets of before no longer.
  const container = webContainer(standIn);
  const refs = Object.fromEntries(container.secrets.map((one) => [one.name, one.valueFrom]));
  assert.equal(refs.STRIPE_KEY, `${await arnOf("STRIPE_KEY")}:::${stripe.revision}`);
  assert.equal(refs.API_TOKEN, `${await arnOf("API_TOKEN")}:::${token.revision}`);
  assert.equal(container.secrets.some((one) => one.valueFrom.includes("/services/")), false);
  assert.equal(container.environment.some((one) => one.name === "STRIPE_KEY" || one.value.includes(SECRET)), false);
  // A machine: its spec holds where each is, with no key, never its value.
  const groupName = `v64-${record.deploymentId.slice(-8)}-service-workers`;
  const spec = await machineSpec(standIn, client, groupName);
  assert.deepEqual(spec.secrets.STRIPE_KEY, { arn: await arnOf("STRIPE_KEY"), key: "", versionId: stripe.revision });
  assert.ok(!JSON.stringify(spec).includes(SECRET));

  // Each reads its values as it starts, the resources' links beside them.
  for (const name of ["shop-web", groupName]) {
    const { env } = standIn.environmentOf(name);
    assert.deepEqual([env.STRIPE_KEY, env.API_TOKEN], [`stripe-${SECRET}`, "token-1"], name);
    assert.match(env.V64_DATABASE_PASSWORD, /^standin-\d+$/u);
  }
  assert.deepEqual((await services()).map((one) => one.secretRevisions), [{ API_TOKEN: token.revision, STRIPE_KEY: stripe.revision }, { API_TOKEN: token.revision, STRIPE_KEY: stripe.revision }]);
});

test("AWS: a set between Deploys reaches no running service, a removed secret stays readable to them, and a live Deploy pins VIBE64DEPLOYED and deletes what none runs", async () => {
  const { standIn, client, adapter, run, record } = awsWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const describe = describeOf(client, record);
  const groupName = `v64-${record.deploymentId.slice(-8)}-service-workers`;
  const running = (key) => ["shop-web", groupName].map((name) => standIn.environmentOf(name).env[key]);
  const deletedOf = (key) => secretNamed(standIn, pathOf(record, key)).deleted !== null;
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  const stripe1 = await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "live-stripe-1" });
  const old = await secrets.set("OLD_KEY", "old-1", { idempotencyKey: "live-old-1" });
  const listed = await secrets.list();
  await refresh(adapter, standIn, listed);
  await secrets.deployed(listed);

  // Each version the services run carries the adapter's own stage, so Secrets Manager never drops it.
  assert.deepEqual((await describe("STRIPE_KEY")).VersionIdsToStages, { [stripe1.revision]: ["AWSCURRENT", "VIBE64DEPLOYED"] });
  assert.deepEqual((await describe("OLD_KEY")).VersionIdsToStages, { [old.revision]: ["AWSCURRENT", "VIBE64DEPLOYED"] });
  // The services' own JSON secrets of before, which nothing runs now, wait out a week; the bucket's key and RDS's login stay.
  const gone = Object.fromEntries(standIn.view().secrets.map((one) => [one.name.split("/").slice(-2).join("/"), one.deleted !== null]));
  assert.deepEqual(gone, {
    [standIn.view().secrets[0].name]: false, "resources/files": false, "services/web": true, "services/workers": true, "secrets/STRIPE_KEY": false, "secrets/OLD_KEY": false
  });
  assert.deepEqual(standIn.requests().filter((one) => one.action === "DeleteSecret").map((one) => one.params.RecoveryWindowInDays), [7, 7]);

  // A set between Deploys: the services keep running the version they were given, and report it.
  const stripe2 = await secrets.set("STRIPE_KEY", "stripe-2", { idempotencyKey: "live-stripe-2" });
  assert.deepEqual(running("STRIPE_KEY"), ["stripe-1", "stripe-1"]);
  assert.deepEqual((await adapter.inventory()).filter((one) => one.kind === "service").map((one) => one.secretRevisions.STRIPE_KEY), [stripe1.revision, stripe1.revision]);

  // A remove: listed no more, tagged, and the version the services pin stays readable to them, as a new task reads it.
  await secrets.remove("OLD_KEY", { idempotencyKey: "live-remove-old" });
  assert.deepEqual((await secrets.list()).map((one) => one.name), ["STRIPE_KEY"]);
  assert.match(secretNamed(standIn, pathOf(record, "OLD_KEY")).tags["vibe64-removed"], /^\d{4}-\d\d-\d\dT/u);
  assert.deepEqual(running("OLD_KEY"), ["old-1", "old-1"]);
  // Neither a Deploy that listed it before its removal nor one whose services still run it deletes it.
  await secrets.deployed(listed);
  await secrets.deployed([]);
  assert.equal(deletedOf("OLD_KEY"), false);

  // The next Deploy refreshes the services onto the list; still nothing is deleted until it is live.
  const again = await secrets.list();
  await refresh(adapter, standIn, again);
  assert.deepEqual([running("STRIPE_KEY"), running("OLD_KEY")], [["stripe-2", "stripe-2"], [undefined, undefined]]);
  assert.equal(deletedOf("OLD_KEY"), false);
  await secrets.deployed(again);
  assert.equal(deletedOf("OLD_KEY"), true);
  assert.equal(deletedOf("STRIPE_KEY"), false);
  // VIBE64DEPLOYED moved to the version they run now, off the one before.
  assert.deepEqual((await describe("STRIPE_KEY")).VersionIdsToStages, { [stripe1.revision]: ["AWSPREVIOUS"], [stripe2.revision]: ["AWSCURRENT", "VIBE64DEPLOYED"] });
  // Told again, there is nothing left to do.
  const before = standIn.requests().length;
  await secrets.deployed(again);
  assert.deepEqual(standIn.requests().slice(before).filter(isWrite), []);

  // Set again within its week, the removed secret is restored, untagged and given a new version.
  const back = await secrets.set("OLD_KEY", "old-2", { idempotencyKey: "live-old-2" });
  assert.notEqual(back.revision, old.revision);
  assert.deepEqual((await secrets.list()).map((one) => [one.name, one.revision]), [["OLD_KEY", back.revision], ["STRIPE_KEY", stripe2.revision]]);
  assert.equal((await secrets.read("OLD_KEY")).value, "old-2");
  assert.equal(deletedOf("OLD_KEY"), false);
  assert.equal("vibe64-removed" in secretNamed(standIn, pathOf(record, "OLD_KEY")).tags, false);
});

/** The read of a secret by its ARN, as a service's role holds it: a pattern of its name, any region, account and suffix. */
const readOf = (arn) => `arn:aws:secretsmanager:*:*:secret:${arn.split(":secret:")[1].slice(0, -7)}-??????`;

test("AWS: each service's own role reads, by a pattern of each one's name, the secrets it runs alone, those it ran kept until a Deploy is live; a deleted service's reads none, and once live its role and instance profile are gone", async () => {
  const { standIn, client, adapter, run, record } = awsWorld();
  const short = record.deploymentId.slice(-8);
  const readsOf = async (role) => {
    const kept = await client.query("iam", "GetRolePolicy", { RoleName: role, PolicyName: "vibe64-secrets" }).catch((error) => (error?.code === "NoSuchEntity" ? null : Promise.reject(error)));
    return kept ? [JSON.parse(decodeURIComponent(kept.PolicyDocument)).Statement[0].Resource].flat().sort() : null;
  };
  const readsFor = (arns) => [...new Set(arns.map(readOf))].sort();
  const groupName = `v64-${short}-service-workers`;
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  // Each role reads the secrets its service runs: web's tasks' its own settings' and links', the machines' theirs.
  const webRuns = () => readsFor(webContainer(standIn).secrets.map((one) => one.valueFrom.split(":").slice(0, 7).join(":")));
  const workersRuns = async () => readsFor(Object.values((await machineSpec(standIn, client, groupName)).secrets).map((ref) => ref.arn));
  const ownSecret = readOf(secretNamed(standIn, `vibe64/${record.deploymentId}/services/web`).arn);
  assert.ok(webRuns().includes(ownSecret));
  assert.deepEqual([await readsOf(`v64-${short}-execution-web`), await readsOf(`v64-${short}-machine-workers`)], [webRuns(), await workersRuns()]);
  assert.ok(webRuns().every((read) => /^arn:aws:secretsmanager:\*:\*:secret:\S+-\?{6}$/u.test(read)), webRuns().join(", "));
  assert.equal(standIn.mayRead("shop-web", `vibe64/${record.deploymentId}/services/workers`), false, "web's tasks can't read workers' own secret");
  assert.equal(standIn.mayRead(groupName, `vibe64/${record.deploymentId}/services/web`), false, "workers' machines can't read web's");
  assert.equal(standIn.mayRead("shop-web", `vibe64/${record.deploymentId}/services/web`), true);

  // A Deploy's refresh adds the secrets it gives; what the services ran before stays readable until the Deploy is live.
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  await secrets.set("STRIPE_KEY", "stripe-1", { idempotencyKey: "roles-stripe" });
  const listed = await secrets.list();
  await refresh(adapter, standIn, listed);
  assert.ok(!webRuns().includes(ownSecret));
  assert.deepEqual(await readsOf(`v64-${short}-execution-web`), [...new Set([...webRuns(), ownSecret])].sort());
  await secrets.deployed(listed);
  assert.deepEqual([await readsOf(`v64-${short}-execution-web`), await readsOf(`v64-${short}-machine-workers`)], [webRuns(), await workersRuns()]);

  // A deleted service's role reads nothing at once; the role and its instance profile, which its stopping machines still
  // use to leave the private names, go once a Deploy is live and the machines are gone. The others keep their own.
  const workers = (await adapter.inventory()).find((one) => one.name === groupName);
  await adapter.deleteService(workers.id);
  assert.deepEqual([await readsOf(`v64-${short}-execution-web`), await readsOf(`v64-${short}-machine-workers`)], [webRuns(), null]);
  for (let step = 0; step < 3; step += 1) standIn.advance();
  await secrets.deployed(listed);
  const roles = () => standIn.view().roles.map((one) => one.name).filter((name) => name.startsWith(`v64-${short}-`)).sort();
  assert.deepEqual(roles(), [`v64-${short}-build`, `v64-${short}-execution-web`]);
  assert.deepEqual(standIn.view().profiles.map((one) => one.name).filter((name) => name.startsWith(`v64-${short}-`)), []);
  assert.deepEqual(await readsOf(`v64-${short}-execution-web`), webRuns());
});

/**
 * The two roles a release before each service had its own made, which every service shared, each reading all of the
 * deployment's secrets; the machines' with its instance profile. `parts` names which.
 */
async function makeSharedRoles({ standIn, client, record }, parts = ["execution", "machine"]) {
  const short = record.deploymentId.slice(-8);
  const wildcard = `arn:aws:secretsmanager:${standIn.region}:*:secret:vibe64/${record.deploymentId}/*`;
  for (const [part, service] of [["execution", "ecs-tasks.amazonaws.com"], ["machine", "ec2.amazonaws.com"]].filter(([part]) => parts.includes(part))) {
    await client.query("iam", "CreateRole", {
      RoleName: `v64-${short}-${part}`, Path: "/vibe64/", "Tags.member": [{ Key: LABEL.deployment, Value: record.deploymentId }],
      AssumeRolePolicyDocument: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" }] })
    });
    await client.query("iam", "PutRolePolicy", {
      RoleName: `v64-${short}-${part}`, PolicyName: "vibe64-secrets",
      PolicyDocument: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: [wildcard] }] })
    });
  }
  if (!parts.includes("machine")) return;
  await client.query("iam", "CreateInstanceProfile", { InstanceProfileName: `v64-${short}-machine`, Path: "/vibe64/" });
  await client.query("iam", "AddRoleToInstanceProfile", { InstanceProfileName: `v64-${short}-machine`, RoleName: `v64-${short}-machine` });
}

/** web's tasks moved onto the shared execution role, as a service a Deploy didn't move from before still runs; rolled out. */
async function webOnSharedRole({ standIn, client, record }, web) {
  const short = record.deploymentId.slice(-8);
  const cluster = `v64-${short}-cluster`;
  const { services: [service] } = await client.json("ecs", "DescribeServices", { cluster, services: [web] });
  const { taskDefinition: own } = await client.json("ecs", "DescribeTaskDefinition", { taskDefinition: service.taskDefinition });
  const { taskDefinition: onShared } = await client.json("ecs", "RegisterTaskDefinition", { ...own, executionRoleArn: standIn.view().roles.find((one) => one.name === `v64-${short}-execution`).arn });
  await client.json("ecs", "UpdateService", { cluster, service: web, taskDefinition: onShared.taskDefinitionArn });
  return { cluster, own };
}

test("AWS: the two roles every service shared before each had its own stay, reading what they read, while a service's running or starting revision or a group's template uses them, and go with the machines' instance profile once none does", async () => {
  const world = awsWorld();
  const { standIn, client, adapter, run, record } = world;
  const short = record.deploymentId.slice(-8);
  const makeShared = () => makeSharedRoles(world);
  const shared = () => ({
    roles: standIn.view().roles.map((one) => one.name).filter((name) => [`v64-${short}-execution`, `v64-${short}-machine`].includes(name)).sort(),
    profiles: standIn.view().profiles.map((one) => one.name).filter((name) => name === `v64-${short}-machine`)
  });
  await makeShared();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  await secrets.deployed(await secrets.list());
  assert.deepEqual(shared(), { roles: [], profiles: [] }, "no service uses them: they go once a Deploy is live");

  // web's tasks start with the shared role again (a service a Deploy didn't move): it stays, reading what it read.
  await makeShared();
  for (let step = 0; step < 2; step += 1) standIn.advance();
  const web = first.record.items["service.web"].id;
  const { cluster, own } = await webOnSharedRole(world, web);
  await secrets.deployed(await secrets.list());
  assert.deepEqual(shared(), { roles: [`v64-${short}-execution`], profiles: [] }, "the execution role stays while web's revision uses it; the machine role goes");
  assert.equal(standIn.mayRead("shop-web", `vibe64/${record.deploymentId}/services/web`), true);
  // Back on its own role, rolled out: the shared role goes too.
  await client.json("ecs", "UpdateService", { cluster, service: web, taskDefinition: own.taskDefinitionArn });
  for (let step = 0; step < 3; step += 1) standIn.advance();
  await secrets.deployed(await secrets.list());
  assert.deepEqual(shared(), { roles: [], profiles: [] });

  // workers' group on a template version whose machines start with the shared instance profile (a group a Deploy didn't
  // move): the machine role and its profile stay; the execution role, which no service uses, goes. Before, the template's
  // profile was compared as its whole ARN with the role's name, and the profile went from under the group.
  await makeShared();
  for (let step = 0; step < 2; step += 1) standIn.advance();
  const group = standIn.view().scalingGroups.find((one) => one.name === `v64-${short}-service-workers`);
  const template = standIn.view().templates.find((one) => one.id === group.template.id);
  const profileArn = standIn.view().profiles.find((one) => one.name === `v64-${short}-machine`).arn;
  const version = standIn.handlers.ec2.CreateLaunchTemplateVersion({
    LaunchTemplateId: template.id, LaunchTemplateData: { ...template.versions[Number(group.template.version) - 1], IamInstanceProfile: { Arn: profileArn } }
  }).launchTemplateVersion.versionNumber;
  standIn.handlers.autoscaling.UpdateAutoScalingGroup({ AutoScalingGroupName: group.name, LaunchTemplate: { LaunchTemplateId: template.id, Version: String(version) } });
  await secrets.deployed(await secrets.list());
  assert.deepEqual(shared(), { roles: [`v64-${short}-machine`], profiles: [`v64-${short}-machine`] }, "the machine role and its profile stay while workers' template uses them");
});

test("AWS: a live Deploy narrows every role though a service still runs on the shared role and never had its own: removed secrets go, the shared role stays", async () => {
  const world = awsWorld();
  const { standIn, adapter, run, record } = world;
  const short = record.deploymentId.slice(-8);
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  await secrets.set("OLD_KEY", "old-1", { idempotencyKey: "own-less-old" });
  await secrets.remove("OLD_KEY", { idempotencyKey: "own-less-remove" });

  // web's tasks start on the shared execution role, and its own role was never made (a service made before each had its
  // own, which this Deploy kept as it was).
  await makeSharedRoles(world, ["execution"]);
  for (let step = 0; step < 2; step += 1) standIn.advance();
  await webOnSharedRole(world, first.record.items["service.web"].id);
  const iam = standIn.handlers.iam;
  const ownRole = `v64-${short}-execution-web`;
  for (const policy of iam.ListRolePolicies({ RoleName: ownRole }).PolicyNames.member) iam.DeleteRolePolicy({ RoleName: ownRole, PolicyName: policy });
  iam.DeleteRole({ RoleName: ownRole });

  // Before, the read of web's own role (not there) was put and IAM's NoSuchEntity stopped the rest at every live Deploy.
  await secrets.deployed(await secrets.list());
  assert.notEqual(secretNamed(standIn, pathOf(record, "OLD_KEY")).deleted, null, "the removed secret, which nothing runs, is deleted");
  assert.ok(standIn.view().roles.some((one) => one.name === `v64-${short}-execution`), "the shared role web runs on stays");
  assert.equal(standIn.view().roles.some((one) => one.name === ownRole), false);
  assert.equal(standIn.mayRead("shop-web", `vibe64/${record.deploymentId}/services/web`), true);
});

test("AWS: a service deleted where another made in its place runs with the same role keeps that role's reads", async () => {
  const { standIn, client, adapter, run, record } = awsWorld();
  const short = record.deploymentId.slice(-8);
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const reads = async () => JSON.parse(decodeURIComponent((await client.query("iam", "GetRolePolicy", { RoleName: `v64-${short}-execution-web`, PolicyName: "vibe64-secrets" })).PolicyDocument))
    .Statement[0].Resource;
  const before = await reads();
  // web made again beside the first, as a change of its exposure makes it, then the first deleted.
  const again = await adapter.createService({
    name: "shop-web-again", exposure: "internal", size: "fargate-1x2", instances: 1, app: "shop-web", version: first.record.run.services.web.version, settings: {}, secrets: {},
    secretRefs: [], connections: [], labels: labelsFor(record, { kind: "service", name: "web" })
  }, { idempotencyKey: "web-again" });
  await adapter.deleteService(first.record.items["service.web"].id);
  assert.ok(again.id);
  assert.deepEqual(await reads(), before);
  assert.ok(standIn.view().roles.some((one) => one.name === `v64-${short}-execution-web`));
});

test("AWS: a service reads at most 48 Production secrets: a Deploy giving it more is refused before any change, and a refresh past its role's policies is refused, its role unchanged", async () => {
  const { standIn, adapter, run, record } = awsWorld();
  const secrets = adapter.secretsOf({ deploymentId: record.deploymentId, app: record.app });
  assert.equal(secrets.readsMost, 48);
  await secrets.set("MAIL_PASSWORD", "mail-1", { idempotencyKey: "mail" });
  const first = await run({ record, commit: "c1", secrets: {} });
  assert.equal(first.outcome, "live", first.message);
  // 47 more, which no scope names, go to web with the generated secret and the mail password: 49, each name of 64 characters.
  const long = (index) => `SHOP_${String(index).padStart(2, "0")}_${"X".repeat(56)}`;
  for (let index = 0; index < 47; index += 1) await secrets.set(long(index), `value-${index}`, { idempotencyKey: `shop-${index}` });
  const at = standIn.requests().length;
  const refused = await run({ record: first.record, commit: "c1", secrets: {} }).catch((error) => error);
  assert.deepEqual([refused.code, refused.details?.service, refused.details?.reads], ["production_secrets_too_many", "web", 49]);
  assert.match(refused.message, /^AWS reads at most 48 Production secrets per service: web would read 49 /u);
  assert.deepEqual(standIn.requests().slice(at).filter(isWrite).map((one) => one.action), [], "nothing written");

  // The adapter's own check, by its policy's length: a refresh giving web 70 of them is refused before its role's read
  // is written, where IAM would refuse it mid-Deploy.
  for (let index = 47; index < 70; index += 1) await secrets.set(long(index), `value-${index}`, { idempotencyKey: `shop-${index}` });
  const listed = (await secrets.list()).map(({ name, revision }) => ({ name, revision }));
  const web = first.record.items["service.web"].id;
  const before = standIn.requests().length;
  const past = await adapter.putSettings(web, { settings: {}, secrets: {}, secretRefs: listed, hash: "many" }).catch((error) => error);
  assert.deepEqual([past.code, past.retryable], ["aws_secret_reads_too_many", false]);
  assert.match(past.message, /^AWS reads at most 48 Production secrets per service: /u);
  assert.deepEqual(standIn.requests().slice(before).filter((one) => one.action === "PutRolePolicy" && one.params?.PolicyName === "vibe64-secrets"), []);
});

test("AWS: a service's new role or instance profile is used only once AWS's other services see it: its step is tried again until then, and the first Deploy ends live", async () => {
  const { run, record } = awsWorld();
  const reports = [];
  const first = await run({ record, commit: "c1", report: (event) => reports.push(event) });
  assert.equal(first.outcome, "live", first.message);
  const waits = reports.filter((event) => event.kind === "retry").map((event) => event.message);
  assert.ok(waits.includes("Waiting for AWS to see web's new role."), waits.join(" | "));
  assert.ok(waits.includes("Waiting for AWS to see workers's new machine role."), waits.join(" | "));
});

test("AWS's stand-in moves a staging label only from where it is, and replays a request's token as Secrets Manager does", () => {
  const { standIn } = secretsWorld();
  const manager = standIn.handlers.secretsmanager;
  const first = manager.CreateSecret({ Name: "kept/one", SecretString: "a", ClientRequestToken: "1".repeat(32) });
  assert.equal(first.VersionId, "1".repeat(32));
  assert.equal(manager.CreateSecret({ Name: "kept/one", SecretString: "a", ClientRequestToken: "1".repeat(32) }).VersionId, first.VersionId);
  assert.throws(() => manager.CreateSecret({ Name: "kept/one", SecretString: "b", ClientRequestToken: "1".repeat(32) }), { code: "ResourceExistsException" });
  assert.throws(() => manager.PutSecretValue({ SecretId: "kept/one", SecretString: "b", ClientRequestToken: "short" }), { code: "InvalidParameterException" });
  const second = manager.PutSecretValue({ SecretId: "kept/one", SecretString: "b" });

  manager.UpdateSecretVersionStage({ SecretId: "kept/one", VersionStage: "MINE", MoveToVersionId: first.VersionId });
  // Held by another version, a label moves only when the request names where it is.
  assert.throws(() => manager.UpdateSecretVersionStage({ SecretId: "kept/one", VersionStage: "MINE", MoveToVersionId: second.VersionId }), { code: "InvalidParameterException" });
  assert.throws(() => manager.UpdateSecretVersionStage({ SecretId: "kept/one", VersionStage: "MINE", MoveToVersionId: second.VersionId, RemoveFromVersionId: second.VersionId }),
    { code: "InvalidParameterException" });
  assert.throws(() => manager.UpdateSecretVersionStage({ SecretId: "kept/one", VersionStage: "MINE", MoveToVersionId: "9".repeat(32), RemoveFromVersionId: first.VersionId }),
    { code: "ResourceNotFoundException" });
  manager.UpdateSecretVersionStage({ SecretId: "kept/one", VersionStage: "MINE", MoveToVersionId: second.VersionId, RemoveFromVersionId: first.VersionId });
  assert.deepEqual(manager.DescribeSecret({ SecretId: "kept/one" }).VersionIdsToStages, { [first.VersionId]: ["AWSPREVIOUS"], [second.VersionId]: ["AWSCURRENT", "MINE"] });
  assert.deepEqual([manager.GetSecretValue({ SecretId: "kept/one", VersionStage: "MINE" }).SecretString, manager.GetSecretValue({ SecretId: "kept/one", VersionId: first.VersionId }).SecretString],
    ["b", "a"]);
  assert.throws(() => manager.GetSecretValue({ SecretId: "kept/one", VersionStage: "NOWHERE" }), { code: "ResourceNotFoundException" });

  // ListSecrets by name prefix, a page at a time, without what waits out its deletion.
  for (let at = 0; at < 3; at += 1) manager.CreateSecret({ Name: `kept/more-${at}`, SecretString: "x" });
  manager.CreateSecret({ Name: "other/one", SecretString: "x" });
  manager.DeleteSecret({ SecretId: "kept/more-2", RecoveryWindowInDays: 7 });
  const page = manager.ListSecrets({ Filters: [{ Key: "name", Values: ["kept/"] }], MaxResults: 2 });
  const rest = manager.ListSecrets({ Filters: [{ Key: "name", Values: ["kept/"] }], MaxResults: 2, NextToken: page.NextToken });
  assert.deepEqual([...page.SecretList, ...rest.SecretList].map((one) => one.Name), ["kept/one", "kept/more-0", "kept/more-1"]);
  assert.equal(rest.NextToken, undefined);
  assert.deepEqual(page.SecretList[0].SecretVersionsToStages, { [first.VersionId]: ["AWSPREVIOUS"], [second.VersionId]: ["AWSCURRENT", "MINE"] });
});

test("AWS: no secret's value reaches the client's onRequest or a refusal (and the stand-in's own log masks it, as the provider's does)", async () => {
  const { standIn, heard, secrets } = secretsWorld();
  await secrets.set("STRIPE_KEY", `sk_${SECRET}`, { idempotencyKey: "quiet-1" });
  await secrets.set("STRIPE_KEY", `sk2_${SECRET}`, { idempotencyKey: "quiet-2" });
  assert.equal((await secrets.read("STRIPE_KEY")).value, `sk2_${SECRET}`);
  await secrets.remove("STRIPE_KEY", { idempotencyKey: "quiet-remove" });
  await secrets.set("STRIPE_KEY", `sk3_${SECRET}`, { idempotencyKey: "quiet-3" });
  const refused = await refusal(secrets.set("STRIPE_KEY", `sk4_${SECRET}`, { idempotencyKey: "quiet-3" }));
  standIn.faults.down = true;
  const down = await refusal(secrets.set("STRIPE_KEY", `sk5_${SECRET}`, { idempotencyKey: "quiet-5" }));
  standIn.faults.down = false;
  // Stand-in fidelity, not the client's proof: the stand-in masks the value in its own request log.
  assert.deepEqual(standIn.requests().filter((one) => ["CreateSecret", "PutSecretValue"].includes(one.action)).map((one) => one.params.SecretString), Array(4).fill("[secret]"));
  // The client's proof: what it told onRequest and what a refusal carries.
  for (const [what, seen] of [["the stand-in's masked request log (fidelity)", standIn.requests()], ["onRequest", heard], ["a refusal", [refused, down].map((error) => ({ message: error.message, stack: error.stack, details: error.details ?? null }))]]) {
    assert.ok(!JSON.stringify(seen).includes(SECRET), what);
  }
});

test("Production's secrets at AWS reached no network", () => {
  network.restore();
  assert.deepEqual(network.attempts, []);
});
