import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createGoogleBase } from "../../packages/vibe64-deploy/src/adapters/google/base.js";
import { createGoogleClient } from "../../packages/vibe64-deploy/src/adapters/google/client.js";
import { createGoogleFrontends } from "../../packages/vibe64-deploy/src/adapters/google/frontends.js";
import { createGoogleStandIn } from "../../packages/vibe64-deploy/src/adapters/google/standIn.js";
import { NETWORK, runSubnetOf } from "../../packages/vibe64-deploy/src/adapters/google/names.js";
import { setInstances } from "../../packages/vibe64-deploy/src/instances.js";
import { LABEL, labelsFor } from "../../packages/vibe64-deploy/src/record.js";
import { deleteResource, takeOffline } from "../../packages/vibe64-deploy/src/offline.js";
import { WORKERS_RESOURCES, workersStack } from "../fixtures/deployWorkersApp.js";
import { DOMAIN, deploymentOf, googleWorld, releaseOf } from "./deployGoogleHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// The two-service app deployed to Google Cloud through the engine alone, against Google's stand-in: web on Cloud Run
// behind the external load balancer, workers (gVisor and FUSE sandboxes, reached at each instance) as a managed
// instance group of whole machines behind an internal load balancer, PostgreSQL as Cloud SQL and the bucket as Cloud
// Storage. The stand-in's request log is what Google was asked.

// Every outbound connection of this process is refused and kept from here on: a path that ignores the stand-in it was
// given fails, and the file ends by proving it tried none.
const network = refuseNetwork();

const LB_NAMES = ["shop-web-https", "shop-web-http"];
const isWrite = (request) => request.method !== "GET" && !/listManagedInstances|:getIamPolicy|operations\/[^/]+\/wait$/u.test(request.path);

test("a two-service deploy runs web on Cloud Run and workers on machines of their own, labelled, linked and reached", async () => {
  const { standIn, client, adapter, run, record } = googleWorld();
  // A Cloud Run service someone made by hand in the same project: never touched.
  await client.call("run", "POST", `v2/projects/${standIn.project}/locations/${standIn.region}/services`, {
    query: { serviceId: "hand-made" }, body: { template: { containers: [{ image: "us-docker.pkg.dev/cloudrun/container/hello" }] } }
  });
  const before = standIn.requests().length;

  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  assert.deepEqual(first.plan.items.map((item) => item.verb), ["new", "new", "new", "new"]);
  assert.deepEqual([first.plan.choices.services.web.size, first.plan.choices.services.workers.size], ["run-1-2", "e2-standard-4"]);
  // Each service is linked to its resources while its first rollout runs, right after it is made: Google built its image
  // before the rollout began, so nothing waits for a build to start, and the link never waits for the rollout to end.
  assert.deepEqual(first.steps.filter((step) => step.endsWith("to start building")), []);
  for (const service of ["web", "workers"]) {
    const made = first.steps.indexOf(`createService ${service}`);
    const linked = first.steps.indexOf(`link ${service}`, made);
    assert.ok(made >= 0 && linked > made && linked < first.steps.indexOf(`checkRefresh ${service}`, made), `${service}: ${first.steps.join(", ")}`);
  }
  const { items } = first.record;

  // web: Cloud Run, ingress only from the load balancer, two instances always on, its egress from its deployment's own
  // Cloud Run subnet.
  const web = standIn.run.service("shop-web");
  assert.equal(items["service.web"].id, `projects/${standIn.project}/locations/${standIn.region}/services/shop-web`);
  // Its count is the service's own scaling, so a count change makes no revision.
  assert.deepEqual([web.ingress, web.scaling, web.template.scaling, web.template.containers[0].resources], [
    "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER", { minInstanceCount: 2, maxInstanceCount: 2 }, undefined, { limits: { cpu: "1", memory: "2Gi" }, cpuIdle: false }
  ]);
  assert.equal(web.template.vpcAccess.networkInterfaces[0].subnetwork, runSubnetOf(standIn.region, record.deploymentId));
  assert.equal(web.invokerIamDisabled, true, "the load balancer's visitors carry no Google identity");
  assert.match(web.template.containers[0].image, new RegExp(`^${standIn.region}-docker\\.pkg\\.dev/${standIn.project}/vibe64/shop-web:r-[0-9a-f]{32}$`, "u"));
  assert.equal(web.terminalCondition.state, "CONDITION_SUCCEEDED");

  // workers: a regional group of two e2-standard-4 machines, both healthy, running the image under its sandboxes.
  const group = standIn.compute.group("shop-workers");
  assert.equal(items["service.workers"].id, `projects/${standIn.project}/regions/${standIn.region}/instanceGroupManagers/shop-workers`);
  assert.equal(group.targetSize, 2);
  assert.deepEqual(standIn.compute.machines("shop-workers").map((machine) => [machine.action, machine.healthy, machine.problems]), [["NONE", true, []], ["NONE", true, []]]);
  const metadata = standIn.compute.metadataOf("shop-workers");
  assert.match(metadata["startup-script"], /--security-opt seccomp=unconfined --security-opt apparmor=unconfined/u);
  assert.match(metadata["startup-script"], /--device \/dev\/fuse --cap-add SYS_ADMIN/u);
  assert.match(metadata["startup-script"], /\nproject="\$\(md project\/project-id\)"\ngiven\+=\("V64_INSTANCE_URL=http:\/\/\$instance\.\$\{zone##\*\/\}\.c\.\$project\.internal:3000"\)/u);
  const template = standIn.compute.parts("instanceTemplates")[0];
  assert.deepEqual([template.properties.machineType, template.properties.disks[0].initializeParams.diskType], ["e2-standard-4", "pd-balanced"]);
  assert.deepEqual(standIn.compute.parts("forwardingRules").filter((rule) => rule.loadBalancingScheme === "INTERNAL").map((rule) => rule.serviceName),
    [`app.shop-workers-internal.il4.${standIn.region}.lb.${standIn.project}.internal`]);
  // A machine leaving workers' group gets no new connections and 30 seconds to finish those it has (Google's default is none).
  assert.deepEqual(standIn.compute.parts("backendServices").filter((backend) => backend.name.startsWith("shop-workers")).map((backend) => [backend.name, backend.connectionDraining]),
    [["shop-workers-internal", { drainingTimeoutSec: 30 }]]);

  // The load balancer: https and http (redirecting) at the domain's address, its certificate map, web's serverless backend.
  const address = standIn.compute.parts("addresses").find((one) => one.addressType === "EXTERNAL");
  assert.deepEqual(standIn.compute.parts("forwardingRules").filter((rule) => rule.loadBalancingScheme === "EXTERNAL_MANAGED").map((rule) => [rule.name, rule.IPAddress, rule.portRange]),
    [[LB_NAMES[0], address.address, "443"], [LB_NAMES[1], address.address, "80"]]);
  const certificate = standIn.platform.certificates().find((one) => one.managed);
  assert.deepEqual(certificate.managed.domains, [DOMAIN]);
  // The records the owner adds: the DNS authorisation's CNAME, and the domain at the load balancer's address.
  const { records } = await adapter.domainRecords(DOMAIN);
  assert.deepEqual(records.map(({ name, type }) => [name, type]), [[`_acme-challenge.${DOMAIN}.`, "CNAME"], [`${DOMAIN}.`, "A"]]);
  assert.equal(records[1].data, address.address);

  // Reaches: a rule lets web (from Cloud Run's subnet) reach workers' machines on 3000; nothing lets workers reach web.
  assert.equal(standIn.reaches("shop-web", "shop-workers", 3000), true);
  assert.equal(standIn.reaches("shop-workers", "shop-web", 3000), false);

  // The resources: Cloud SQL on a private address, kept from deletion; a private bucket.
  const database = standIn.sql.instance("shop-database");
  assert.deepEqual([database.state, database.databaseVersion, database.settings.tier, database.settings.edition, database.settings.deletionProtectionEnabled, database.settings.ipConfiguration.ipv4Enabled],
    ["RUNNABLE", "POSTGRES_16", "db-custom-1-3840", "ENTERPRISE", true, false]);
  const password = standIn.sql.users("shop-database").shop;
  assert.equal(standIn.platform.secretValue("shop-database-password"), password);
  assert.deepEqual(standIn.sql.databases("shop-database").sort(), ["postgres", "shop"]);
  const bucket = standIn.storage.buckets().find((one) => one.name.startsWith("shop-files-"));
  assert.equal(items["resource.files"].providerName, bucket.name);
  assert.equal(bucket.iamConfiguration.publicAccessPrevention, "enforced");

  // Every thing made carries the deployment's labels, in Google's form; the engine reads them back.
  const labels = (name, kind) => ({ ...labelsFor(record, { kind, name }), [LABEL.item]: `${kind}_${name}` });
  assert.deepEqual(web.labels, labels("web", "service"));
  assert.deepEqual(Object.fromEntries(Object.entries(template.properties.labels).filter(([key]) => !["vibe64-exposure", "vibe64-version"].includes(key))), labels("workers", "service"));
  assert.deepEqual(database.settings.userLabels, labels("database", "resource"));
  assert.deepEqual(bucket.labels, labels("files", "resource"));
  const inventory = await adapter.inventory();
  for (const [name, item, kind] of [["shop-web", "web", "service"], ["shop-workers", "workers", "service"], ["shop-database", "database", "resource"], [bucket.name, "files", "resource"]]) {
    assert.deepEqual(inventory.find((thing) => thing.name === name).labels, labelsFor(record, { kind, name: item }), name);
  }
  assert.deepEqual(inventory.find((thing) => thing.name === "hand-made").labels, {});

  // Each service's settings, read as it runs them: the resources' credentials, its own settings, the address it reaches.
  const webEnv = standIn.environmentOf("shop-web");
  const workersEnv = standIn.environmentOf("shop-workers");
  for (const env of [webEnv, workersEnv]) {
    assert.deepEqual([env.V64_DATABASE_HOST, env.V64_DATABASE_PORT, env.V64_DATABASE_USER, env.V64_DATABASE_DATABASE, env.V64_DATABASE_PASSWORD],
      [database.ipAddresses[0].ipAddress, "5432", "shop", "shop", password]);
    assert.deepEqual([env.V64_FILES_BUCKET, env.V64_FILES_ENDPOINT, env.V64_FILES_REGION], [bucket.name, "https://storage.googleapis.com", "auto"]);
    assert.match(env.V64_FILES_ACCESS_KEY_ID, /^GOOG1E/u);
    assert.equal(env.SESSION_SECRET, "session-1");
  }
  // Each service holds a key of its own account.
  assert.notEqual(webEnv.V64_FILES_ACCESS_KEY_ID, workersEnv.V64_FILES_ACCESS_KEY_ID);
  assert.deepEqual([webEnv.SETUP_CODE, webEnv.MAIL_PASSWORD, webEnv.MAX_JOBS], ["setup-1", "mail-1", undefined]);
  assert.deepEqual([workersEnv.SETUP_CODE, workersEnv.MAIL_PASSWORD, workersEnv.MAX_JOBS], [undefined, undefined, "8"]);
  assert.equal(webEnv.WORKERS_URL, `http://app.shop-workers-internal.il4.${standIn.region}.lb.${standIn.project}.internal:3000`);
  assert.equal(webEnv.APP_PUBLIC_URL, `https://${DOMAIN}`);
  assert.match(webEnv.TRUSTED_PROXIES, /35\.191\.0\.0\/16/u);
  // Secrets are Secret Manager's: the service's own secret settings never sit in its plain settings.
  assert.equal(web.template.containers[0].env.find((entry) => entry.name === "SESSION_SECRET").valueSource.secretKeyRef.secret, "shop-web-SESSION_SECRET");
  assert.equal(metadata["vibe64-env"].includes(Buffer.from("session-1").toString("base64")), false);

  // The hand-made service was read, never written.
  assert.deepEqual(standIn.requests().slice(before).filter((request) => isWrite(request) && request.path.includes("hand-made")), []);
  assert.equal(standIn.run.service("hand-made").generation, "1");
});

test("a second deploy rolls each service onto its new image; its old machines go once the new are healthy", async () => {
  const { standIn, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const image = standIn.run.service("shop-web").template.containers[0].image;
  const machines = standIn.compute.machines("shop-workers").map((machine) => machine.name);

  const second = await run({ record: first.record, commit: "c2", env: { SESSION_SECRET: "session-1", SETUP_CODE: "setup-1", MAIL_PASSWORD: "mail-2", MAX_JOBS: "8" } });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(second.plan.items.map((item) => item.verb), ["kept", "kept", "kept", "kept"]);
  // web's new mail password goes with its release, never ahead of it on the version it runs (a step tried again is
  // listed again).
  const webSteps = second.steps.filter((step) => /^(putSettings|releaseService) web$/u.test(step));
  assert.ok(webSteps.length > 0 && webSteps.every((step) => step === "releaseService web"), webSteps.join(", "));
  assert.notEqual(standIn.run.service("shop-web").template.containers[0].image, image);
  assert.equal(standIn.run.service("shop-web").latestReadyRevision, standIn.run.service("shop-web").latestCreatedRevision);
  assert.equal(standIn.environmentOf("shop-web").MAIL_PASSWORD, "mail-2");
  // workers' machines are new ones, all on the group's one template; the one it ran until now is kept, for the next roll
  // to delete.
  const now = standIn.compute.machines("shop-workers");
  assert.equal(now.length, 2);
  assert.deepEqual(now.filter((machine) => machines.includes(machine.name)), []);
  const group = standIn.compute.group("shop-workers");
  assert.deepEqual([...new Set(now.map((machine) => machine.template))], [group.instanceTemplate.split("/").pop()]);
  assert.equal(standIn.compute.parts("instanceTemplates").length, 2);
  assert.match(standIn.compute.metadataOf("shop-workers")["startup-script"], new RegExp(`docker pull \\S+/shop-workers:${second.record.run.services.workers.version}\\n`, "u"));
});

test("a group's roll deletes its templates before the one it ran, and keeps one Google says a machine still uses until a later roll", async () => {
  // Google refuses to delete a template a machine still runs on (400 resourceInUseByAnotherResource); the stand-in's
  // machines never hold one, so a template named in `held` answers that refusal here.
  const held = new Set();
  const { standIn, run, record } = googleWorld({
    answering: (google) => async (input, init = {}) => {
      const name = new URL(String(input)).pathname.split("/instanceTemplates/")[1];
      if (String(init.method ?? "GET").toUpperCase() === "DELETE" && held.has(name)) {
        const message = `The instanceTemplate resource '${name}' is already being used by a machine of shop-workers`;
        return Response.json({ error: { code: 400, message, errors: [{ message, domain: "global", reason: "resourceInUseByAnotherResource" }] } }, { status: 400 });
      }
      return google(input, init);
    }
  });
  const running = () => standIn.compute.group("shop-workers").instanceTemplate.split("/").pop();
  const templates = () => standIn.compute.parts("instanceTemplates").map((one) => one.name).sort();
  let current = record;
  const ran = [];
  const deploy = async (commit) => {
    const result = await run({ record: current, commit });
    assert.equal(result.outcome, "live", `${commit}: ${result.message}`);
    current = result.record;
    ran.push(running());
  };
  await deploy("c1");
  await deploy("c2");
  await deploy("c3");
  assert.equal(new Set(ran).size, 3, "each commit rolls the group onto a template of its own");
  assert.deepEqual(templates(), [ran[1], ran[2]].sort(), "the third roll deleted the first template");
  held.add(ran[1]);
  await deploy("c4");
  assert.deepEqual(templates(), [ran[1], ran[2], ran[3]].sort(), "a template still in use is kept, and the roll goes on");
  held.clear();
  await deploy("c5");
  assert.deepEqual(templates(), [ran[3], ran[4]].sort(), "the template kept is deleted by the next roll");
});

test("changed counts and sizes: setInstances changes Cloud Run's count in place, no revision and no new image, and resizes the group at once; a bigger machine rolls it in a Deploy", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const revision = standIn.run.service("shop-web").latestCreatedRevision;
  const builds = standIn.requests().filter((request) => request.method === "POST" && request.path.includes("/builds")).length;
  const { needs } = workersStack();
  for (const [service, instances] of [["web", 3], ["workers", 4]]) {
    assert.deepEqual(await setInstances(adapter, first.record, needs, { service, instances }), { service, instances, refreshId: null });
  }
  const resized = await run({ record: first.record, commit: "c1", choices: { services: { workers: { size: "e2-highmem-4" } } } });
  assert.equal(resized.outcome, "live", resized.message);
  assert.deepEqual(standIn.run.service("shop-web").scaling, { minInstanceCount: 3, maxInstanceCount: 3 });
  assert.equal(standIn.run.service("shop-web").latestCreatedRevision, revision, "web runs the revision it ran");
  assert.equal(standIn.requests().filter((request) => request.method === "POST" && request.path.includes("/builds")).length, builds, "no image built again");
  assert.deepEqual(resized.steps.filter((step) => step.startsWith("releaseService")), []);
  assert.equal(standIn.compute.group("shop-workers").targetSize, 4);
  const machines = standIn.compute.machines("shop-workers");
  assert.equal(machines.length, 4);
  assert.deepEqual([...new Set(machines.map((machine) => standIn.compute.part(`projects/${standIn.project}/regions/${standIn.region}/instanceTemplates/${machine.template}`).properties.machineType))], ["e2-highmem-4"]);
  // A Cloud Run size is refused for workers, which need machines of their own.
  const refused = await run({ record: resized.record, commit: "c1", choices: { services: { workers: { size: "run-4-16" } } } }).catch((error) => error);
  assert.equal(refused.code, "production_deploy_plan_refused");
});

test("taking the app offline removes the services and their parts; the resources stay until deleted, then go with their keys", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const accounts = standIn.platform.accounts().length;

  const offline = await takeOffline(adapter, first.record, { pause: () => standIn.advance() });
  assert.deepEqual(Object.keys(offline.items).sort(), ["resource.database", "resource.files"]);
  assert.deepEqual([standIn.run.service("shop-web"), standIn.compute.group("shop-workers")], [null, null]);
  for (const collection of ["forwardingRules", "targetHttpsProxies", "targetHttpProxies", "urlMaps", "backendServices", "networkEndpointGroups", "instanceTemplates", "healthChecks"]) {
    assert.deepEqual(standIn.compute.parts(collection), [], collection);
  }
  assert.deepEqual(standIn.compute.parts("firewalls").map((rule) => rule.name), ["vibe64-health-checks"]);
  assert.equal(standIn.platform.accounts().length, accounts - 2);
  // The services' own secrets and the bucket keys their accounts held went with them; the database's password stays.
  assert.deepEqual(standIn.platform.secrets().map((secret) => secret.name.split("/").pop()), ["shop-database-password"]);
  assert.deepEqual(standIn.storage.keys().map((key) => key.state), ["DELETED", "DELETED"]);
  assert.equal(standIn.sql.instance("shop-database").state, "RUNNABLE");

  // Deployed again, the services come back with new keys of their new accounts.
  const again = await run({ record: offline, commit: "c1" });
  assert.equal(again.outcome, "live", again.message);
  assert.match(standIn.environmentOf("shop-web").V64_FILES_ACCESS_KEY_ID, /^GOOG1E/u);

  // Once genesis/stack.md drops the database, its own action deletes it, its deletion protection lifted first.
  const stack = workersStack(undefined, WORKERS_RESOURCES.filter((one) => one.resource.id === "files"));
  const kept = await deleteResource(adapter, again.record, stack.needs, { name: "database", typed: "database" });
  assert.equal(kept.items["resource.database"], undefined);
  assert.equal(standIn.sql.instance("shop-database"), null);
  assert.deepEqual(standIn.sql.deleted(), ["shop-database"]);
  assert.equal(standIn.platform.secretValue("shop-database-password"), null);
});

test("a failed build, a revision that never gets ready and machines Google can't place each fail the Deploy with Google's reason", async () => {
  for (const [fault, message] of [
    ["buildFails", /^Making App Service workers, internal: only the app's other services reach it failed: The image of shop-workers did not build \(FAILURE\): Build step 0 .*Its log: https:\/\/console\.cloud\.google\.com\/cloud-build/u],
    ["revisionFails", /web: the release did not go live: Revision 'shop-web-00001-...' is not ready and cannot serve traffic\. The user-provided container failed/u],
    ["stockout", /^workers: the release did not go live: A machine of shop-workers did not start: The zone 'projects\/shop-standin\/zones\/us-central1-a' does not have enough resources/u]
  ]) {
    const { standIn, run, record } = googleWorld();
    standIn.faults[fault] = true;
    const result = await run({ record, commit: "c1" });
    assert.equal(result.outcome, "failed", fault);
    assert.match(result.message, message, fault);
  }
});

test("a resource name another deployment or another Google customer holds is refused, never adopted; this deployment's own is", async () => {
  const { standIn, client, adapter, record } = googleWorld();
  const labels = (name) => labelsFor(record, { kind: "resource", name });
  // Another customer's bucket under the name: Google answers 409, then 403 to a read.
  standIn.storage.takeName(`shop-files-${createHash("sha256").update(standIn.project).digest("hex").slice(0, 8)}`);
  const taken = await adapter.createResource({ name: "shop-files", kind: "bucket", size: "standard", labels: labels("files") }).catch((error) => error);
  assert.deepEqual([taken.code, taken.retryable], ["name_taken", false]);
  assert.match(taken.message, /^shop-files is taken at Google Cloud by something that isn't this deployment's: rename the resource in genesis\/stack\.md\.$/u);
  // A Cloud SQL instance of the name made by hand.
  await client.call("sqladmin", "POST", `v1/projects/${standIn.project}/instances`, {
    body: { name: "shop-cache", region: standIn.region, databaseVersion: "MYSQL_8_4", settings: { tier: "db-custom-1-3840", edition: "ENTERPRISE" } }
  });
  const hand = await adapter.createResource({ name: "shop-cache", kind: "mysql", size: "db-custom-1-3840", labels: labels("cache") }).catch((error) => error);
  assert.equal(hand.code, "name_taken");
  assert.equal(standIn.sql.instance("shop-cache").settings.userLabels, undefined);
  // This deployment's own, made by a step cut short, is taken as it is.
  const made = await adapter.createResource({ name: "shop-database", kind: "postgresql", size: "db-custom-1-3840", labels: labels("database") });
  assert.deepEqual(await adapter.createResource({ name: "shop-database", kind: "postgresql", size: "db-custom-1-3840", labels: labels("database") }), made);
  assert.equal(standIn.sql.instances().filter((one) => one.name === "shop-database").length, 1);
  // A Cloud SQL write while another of the instance runs is tried again at the next step.
  standIn.advance();
  await adapter.resizeResource(made.id, "db-custom-2-7680");
  const busy = await adapter.resizeResource(made.id, "db-custom-4-15360").catch((error) => error);
  assert.deepEqual([busy.status, busy.retryable], [409, true]);
});

// The inventory lists every Cloud SQL instance, bucket and Cloud Run service of the Google project, Vibe64's or not: a
// step handed the id of one this deployment didn't make (made by hand, or another deployment's) changes nothing of it.
test("deleting, resizing or changing a thing of the project that isn't this deployment's is refused, and it is left as it is", async () => {
  const { standIn, client, adapter, adapterFor, record } = googleWorld();
  const instances = `v1/projects/${standIn.project}/instances`;
  const handMade = { name: "owners-db", region: standIn.region, databaseVersion: "MYSQL_8_4", settings: { tier: "db-custom-1-3840", edition: "ENTERPRISE", deletionProtectionEnabled: true } };
  await client.call("sqladmin", "POST", instances, { body: handMade });
  await client.call("storage", "POST", "storage/v1/b", { query: { project: standIn.project }, body: { name: "owners-files" } });
  await client.call("run", "POST", `v2/projects/${standIn.project}/locations/${standIn.region}/services`, {
    query: { serviceId: "owners-site" }, body: { template: { containers: [{ image: "us-docker.pkg.dev/cloudrun/container/hello" }] } }
  });
  standIn.advance();
  const things = await adapter.inventory();
  const idOf = (name) => things.find((one) => one.name === name).id;
  const refused = async (act, what) => {
    const error = await act().catch((caught) => caught);
    assert.deepEqual([error?.code, error?.retryable], ["google_not_ours", false], what);
  };
  await refused(() => adapter.deleteResource(idOf("owners-db")), "delete a database");
  await refused(() => adapter.resizeResource(idOf("owners-db"), "db-custom-4-15360"), "resize a database");
  await refused(() => adapter.deleteResource(idOf("owners-files")), "delete a bucket");
  await refused(() => adapter.deleteService(idOf("owners-site")), "delete a service");
  await refused(() => adapter.putSettings(idOf("owners-site"), { settings: { A: "1" } }), "settings of a service");
  await refused(() => adapter.changeService(idOf("owners-site"), { instances: 3 }), "count of a service");
  const db = standIn.sql.instance("owners-db");
  assert.deepEqual([db.settings.tier, db.settings.deletionProtectionEnabled], ["db-custom-1-3840", true]);
  assert.deepEqual(standIn.sql.deleted(), []);
  assert.ok(standIn.run.service("owners-site"), "the service stays");
  assert.ok((await adapter.inventory()).some((one) => one.name === "owners-files"), "the bucket stays");

  // Another deployment's, labelled as its own, is refused by the adapter made for this deployment.
  const other = { ...record, deploymentId: "dep_otherdeploymentaaaa" };
  const theirs = await adapterFor(deploymentOf(other)).createResource({
    name: "other-db", kind: "postgresql", size: "db-custom-1-3840", labels: labelsFor(other, { kind: "resource", name: "database" })
  });
  standIn.advance();
  await refused(() => adapter.deleteResource(theirs.id), "delete another deployment's database");
  await refused(() => adapter.resizeResource(theirs.id, "db-custom-4-15360"), "resize another deployment's database");
  assert.deepEqual([standIn.sql.instance("other-db").settings.tier, standIn.sql.instance("other-db").settings.deletionProtectionEnabled], ["db-custom-1-3840", true]);
});

// The adapter acts for the record's deployment, as AWS's does. Made without one it only reads (the offer, the inventory):
// no change reaches a thing of the project by an id or labels alone, and one made for a deployment makes nothing
// labelled as another's and opens no other deployment's secrets.
test("an adapter made without the record's deployment only reads, and one made for it changes nothing of another's", async () => {
  const { standIn, adapter, adapterFor, record } = googleWorld();
  const made = await adapter.createResource({ name: "shop-database", kind: "postgresql", size: "db-custom-1-3840", labels: labelsFor(record, { kind: "resource", name: "database" }) });
  standIn.advance();
  const readOnly = adapterFor(null);
  assert.ok((await readOnly.inventory()).some((one) => one.id === made.id), "it reads the inventory");
  const service = `projects/${standIn.project}/locations/${standIn.region}/services/shop-web`;
  const changes = {
    "make a resource": () => readOnly.createResource({ name: "shop-files", kind: "bucket", size: "standard", labels: labelsFor(record, { kind: "resource", name: "files" }) }),
    "resize a resource": () => readOnly.resizeResource(made.id, "db-custom-4-15360"),
    "delete a resource": () => readOnly.deleteResource(made.id),
    "link a resource": () => readOnly.linkResource(made.id, service, { as: "DATABASE" }),
    "unlink a resource": () => readOnly.unlinkResource(made.id, `${made.id}~${service}`),
    "take a domain": () => readOnly.ensureDomain(DOMAIN),
    "upload a release": () => readOnly.uploadRelease("shop", {}),
    "release a service": () => readOnly.releaseService(service, { declaration: { name: "shop" } }),
    "make a service": () => readOnly.createService({ name: "shop-web", labels: labelsFor(record, { kind: "service", name: "web" }) }),
    "settings of a service": () => readOnly.putSettings(service, { settings: { A: "1" } }),
    "count of a service": () => readOnly.changeService(service, { instances: 3 }),
    "delete a service": () => readOnly.deleteService(service)
  };
  for (const [what, change] of Object.entries(changes)) {
    await assert.rejects(change(), { name: "TypeError", message: /reads only/u }, what);
  }
  assert.throws(() => readOnly.secretsOf({ deploymentId: record.deploymentId, app: record.app }), { name: "TypeError", message: /reads only/u });
  standIn.advance();
  assert.deepEqual([standIn.sql.instance("shop-database").settings.tier, standIn.sql.deleted()], ["db-custom-1-3840", []]);
  assert.equal((await adapter.inventory()).some((one) => one.name.startsWith("shop-files")), false, "no bucket is made");

  const other = { ...record, deploymentId: "dep_otherdeploymentaaaa" };
  await assert.rejects(adapter.createResource({ name: "other-db", kind: "postgresql", size: "db-custom-1-3840", labels: labelsFor(other, { kind: "resource", name: "database" }) }),
    TypeError, "a resource labelled as another deployment's");
  await assert.rejects(adapter.createService({ name: "other-web", labels: labelsFor(other, { kind: "service", name: "web" }) }),
    TypeError, "a service labelled as another deployment's");
  assert.equal(standIn.sql.instance("other-db"), null);
  assert.throws(() => adapter.secretsOf({ deploymentId: other.deploymentId, app: record.app }), TypeError);
  assert.throws(() => adapter.secretsOf({ deploymentId: record.deploymentId, app: "another" }), TypeError);
  assert.throws(() => adapterFor({ id: "not-a-deployment", app: "shop", environment: "production" }), TypeError);
});

// A group's one health check judges every machine of it, and its load balancer's backend, the machines serving now
// included. Moved to a new release's path as the group began to roll, it failed the machines still serving (their
// release answers the old path) before any new one was ready: the stand-in, which now judges every running machine at
// each step, showed them unhealthy from the release's first step on.
test("a release that changes a group's health path is refused before it changes anything, and the machines serving keep passing their check", async () => {
  const { standIn, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const serving = standIn.compute.machines("shop-workers").map((machine) => machine.name);
  const template = standIn.compute.group("shop-workers").instanceTemplate;
  const ready = (lines) => {
    const at = lines.indexOf("- Ready when: `GET` `/api/health` returns `200`", lines.findIndex((line) => line.startsWith("### Service `workers`")));
    return lines.map((line, index) => (index === at ? "- Ready when: `GET` `/api/ready` returns `200`" : line));
  };
  const failing = [];
  const pause = () => {
    standIn.advance();
    for (const machine of standIn.compute.machines("shop-workers")) {
      if (serving.includes(machine.name) && !machine.healthy) failing.push(`${machine.name}: ${machine.problems.join("; ")}`);
    }
  };
  const second = await run({ stack: workersStack(ready), record: first.record, commit: "c1", maxSteps: 120, pause });
  assert.deepEqual(failing, [], "a machine serving the release before failed its health check while the group rolled");
  assert.equal(second.outcome, "failed", second.message);
  assert.match(second.message, /shop-workers's Ready when path changes from \/api\/health to \/api\/ready\. .*keep \/api\/health in genesis\/stack\.md, or take the app offline, then deploy to production\./u);
  assert.equal(standIn.compute.part(`projects/${standIn.project}/global/healthChecks/shop-workers-health`).httpHealthCheck.requestPath, "/api/health");
  assert.equal(standIn.compute.group("shop-workers").instanceTemplate, template);
  assert.deepEqual(standIn.compute.machines("shop-workers").map((machine) => [machine.name, machine.healthy]), serving.map((name) => [name, true]));
});

test("a project whose policy holds a conditional binding keeps it when a group's account is given log writing", async () => {
  const { standIn, client, run, record } = googleWorld();
  const condition = { title: "until 2027", expression: "request.time < timestamp('2027-01-01T00:00:00Z')" };
  const kept = { role: "roles/storage.objectViewer", members: ["user:ops@example.com"], condition };
  await client.call("cloudresourcemanager", "POST", `v1/projects/${standIn.project}:setIamPolicy`, { body: { policy: { version: 3, bindings: [kept] } } });
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { bindings } = standIn.policy(`projects/${standIn.project}`);
  assert.deepEqual(bindings.filter((binding) => binding.condition), [kept]);
  assert.ok(bindings.some((binding) => binding.role === "roles/logging.logWriter" && !binding.condition && binding.members.some((member) => member.includes("v64-shop-workers"))), JSON.stringify(bindings));
});

test("each region's machines and each deployment's Cloud Run egress get subnets of their own on the project's one network, and a Cloud Run service's rule names its own deployment's", async () => {
  const standIn = createGoogleStandIn({ regions: ["us-central1", "europe-west1"] });
  const client = createGoogleClient({ credential: standIn.token(), fetch: standIn.fetch });
  const baseOf = (region) => createGoogleBase({ client, project: standIn.project, region, pause: async () => standIn.advance() });
  for (const region of ["us-central1", "europe-west1"]) await baseOf(region).network();
  const europe = baseOf("europe-west1");
  const [shop, other] = ["dep_aaaaaaaa", "dep_bbbbbbbb"];
  assert.equal(await europe.runSubnetFor(shop), runSubnetOf("europe-west1", shop));
  assert.equal(await europe.runSubnetFor(other), runSubnetOf("europe-west1", other));
  assert.equal(await europe.runSubnetFor(shop), runSubnetOf("europe-west1", shop), "made once");
  assert.deepEqual(standIn.compute.parts("subnetworks").map((one) => [one.name, one.ipCidrRange]), [
    ["vibe64-us-central1", "10.64.0.0/20"], ["vibe64-europe-west1", "10.64.16.0/20"],
    [runSubnetOf("europe-west1", shop), "10.64.32.0/23"], [runSubnetOf("europe-west1", other), "10.64.34.0/23"]
  ]);
  assert.equal(standIn.compute.parts("subnetworks").some((one) => one.name === "vibe64-europe-west1-run"), false, "no egress subnet every deployment shares");
  const frontends = createGoogleFrontends(europe);
  const workers = { to: `projects/${standIn.project}/regions/europe-west1/instanceGroupManagers/shop-workers`, port: 3000 };
  await frontends.putReaches("shop-web", [workers], runSubnetOf("europe-west1", shop));
  assert.deepEqual(standIn.compute.part(`projects/${standIn.project}/global/firewalls/shop-web-reaches`).sourceRanges, ["10.64.32.0/23"],
    "only the shop deployment's Cloud Run services, never the other deployment's");
});

// An internal Cloud Run service checks each call's identity (invoker IAM on): only the accounts of the services whose
// Reaches name it hold its invoker role, so no other Cloud Run service or machine of the project's network (another
// deployment's included) calls it, and a service that stops reaching it loses the role.
test("an internal Cloud Run service takes calls only from the accounts of the services that reach it", async () => {
  const { standIn, run, record } = googleWorld();
  const onCloudRun = (lines) => [
    ...lines.filter((line) => !/^- (Reached|Sandbox allows|Packages): `(each instance|gvisor|xvfb)/u.test(line))
      .map((line) => line.replace("`4` vCPU, `16` GiB memory", "`1` vCPU, `2` GiB memory")),
    "",
    "### Service `mailer`: sends mail",
    "",
    "- Exposure: `internal`",
    "- Serve `Start the mailer`: `node` `mailer.js`",
    "- Ready when: `GET` `/api/health` returns `200`",
    "- Instances: `1` to `2`",
    "- Needs at least: `1` vCPU, `2` GiB memory",
    "- Production: `1` instances"
  ];
  const first = await run({ stack: workersStack(onCloudRun), record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const workers = standIn.run.service("shop-workers");
  assert.ok(workers, "workers runs on Cloud Run");
  assert.equal(workers.ingress, "INGRESS_TRAFFIC_INTERNAL_ONLY");
  assert.equal(workers.invokerIamDisabled, false, "an internal service checks who calls it");
  const email = (name) => standIn.run.service(name).template.serviceAccount;
  assert.equal(standIn.run.admits("shop-workers", email("shop-web")), true, "web reaches workers");
  assert.equal(standIn.run.admits("shop-workers", email("shop-mailer")), false, "mailer reaches nothing");
  assert.equal(standIn.run.admits("shop-workers", "v64-elsewhere@other-project.iam.gserviceaccount.com"), false);
  assert.equal(standIn.run.admits("shop-mailer", email("shop-web")), false, "web doesn't reach mailer");
  assert.deepEqual(standIn.policy("services/shop-workers").bindings, [{ role: "roles/run.invoker", members: [`serviceAccount:${email("shop-web")}`] }]);
  assert.equal(standIn.run.service("shop-mailer").template.vpcAccess.networkInterfaces[0].subnetwork, runSubnetOf(standIn.region, record.deploymentId));

  // web no longer reaches workers: its account loses the role.
  const unreached = (lines) => onCloudRun(lines).filter((line) => !line.startsWith("- Reaches: `workers`"));
  const second = await run({ stack: workersStack(unreached), record: first.record, commit: "c1" });
  assert.equal(second.outcome, "live", second.message);
  assert.equal(standIn.run.admits("shop-workers", email("shop-web")), false);
  assert.deepEqual(standIn.policy("services/shop-workers").bindings, []);
});

test("reading one service's rollout, or linking and unlinking one resource, reads only that thing, however much else the project holds; a release reads the project's resources once", async () => {
  const { standIn, client, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const asked = async (act) => {
    const before = standIn.requests().length;
    await act();
    return standIn.requests().length - before;
  };
  const counts = async () => ({
    web: await asked(() => adapter.readRefresh(items["service.web"].id, "release:r-1")),
    workers: await asked(() => adapter.readRefresh(items["service.workers"].id, "release:r-1")),
    unlink: await asked(() => adapter.unlinkResource(items["resource.files"].id, items["resource.files"].links.web)),
    link: await asked(() => adapter.linkResource(items["resource.files"].id, items["service.web"].id, adapter.needOf("files"))),
    database: await asked(() => adapter.linkResource(items["resource.database"].id, items["service.web"].id, adapter.needOf("database")))
  });
  const alone = await counts();
  // A release's settings find each resource it needs (web needs two) in one reading of the project's resources.
  const release = releaseOf("c1", workersStack());
  const before = standIn.requests().length;
  await adapter.releaseService(items["service.web"].id, adapter.serviceUpload(release.archive, release.declarations.web));
  assert.equal(standIn.requests().slice(before).filter((request) => request.method === "GET" && request.path === "storage/v1/b").length, 1);
  // More of everything than one page of each listing holds, none of it this deployment's.
  for (let one = 0; one < 501; one += 1) {
    await client.call("run", "POST", `v2/projects/${standIn.project}/locations/${standIn.region}/services`, { query: { serviceId: `other-${one}` }, body: { template: { containers: [{ image: "us-docker.pkg.dev/cloudrun/container/hello" }] } } });
    await client.call("storage", "POST", "storage/v1/b", { query: { project: standIn.project }, body: { name: `other-bucket-${one}` } });
    await client.call("sqladmin", "POST", `v1/projects/${standIn.project}/instances`, { body: { name: `other-${one}`, region: standIn.region, databaseVersion: "MYSQL_8_4", settings: { tier: "db-custom-1-3840", edition: "ENTERPRISE" } } });
  }
  assert.deepEqual(await counts(), alone);
});

// Google's long-running operations, answered as the test scripts them: each wait is one request, and `answers` gives
// the body of the next one (the last repeats).
function scriptedBase({ answers, waitTries = 2 }) {
  const asked = [];
  const pauses = [];
  const fetch = async (url) => {
    asked.push(String(url));
    const body = answers[Math.min(asked.length - 1, answers.length - 1)];
    return Response.json(body);
  };
  const client = createGoogleClient({ credential: "token", fetch });
  const base = createGoogleBase({ client, project: "p", region: "r", waitTries, pause: async (ms) => { pauses.push(ms); } });
  return { asked, base, pauses };
}

const refusal = (error) => ({ name: error?.name, code: error?.code, retryable: error?.retryable, status: error?.status });

test("a Compute Engine operation still running after the step's patience is a retryable slow refusal, naming what it is at", async () => {
  const running = { name: "op-1", status: "RUNNING", operationType: "insert", zone: "https://compute/zones/z1", targetLink: "https://compute/projects/p/zones/z1/instances/web-1" };
  const { asked, base } = scriptedBase({ answers: [running], waitTries: 2 });
  await assert.rejects(base.computeDone(running), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "operation_slow", retryable: true, status: null });
    assert.equal(error.message, "Google is still at insert on web-1; the next step goes on.");
    return true;
  });
  assert.equal(asked.length, 2, "it waited exactly as many times as the step's patience allows");
  assert.ok(asked.every((url) => url.endsWith("/zones/z1/operations/op-1/wait")), asked.join(", "));
});

test("a Compute Engine operation that ends with an error is a refusal carrying Google's messages, never retried", async () => {
  const running = { name: "op-2", status: "RUNNING", operationType: "insert", targetLink: "https://compute/projects/p/global/networks/n" };
  const failure = { ...running, status: "DONE", error: { errors: [{ code: "QUOTA_EXCEEDED", message: "Quota 'CPUS' exceeded." }, { message: "Limit is 8." }] } };
  const { base } = scriptedBase({ answers: [failure] });
  await assert.rejects(base.computeDone(running), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "QUOTA_EXCEEDED", retryable: false, status: 400 });
    assert.equal(error.message, "Quota 'CPUS' exceeded. Limit is 8.");
    return true;
  });
  const unnamed = scriptedBase({ answers: [failure] });
  await assert.rejects(unnamed.base.computeDone({ ...failure, error: { errors: [{ message: "Nothing more is said." }] } }), (error) => {
    assert.deepEqual([error.code, error.retryable, error.message], ["operation_failed", false, "Nothing more is said."]);
    return true;
  });
  assert.equal(unnamed.asked.length, 0, "an operation already done is not waited for");
  const succeeded = scriptedBase({ answers: [{ ...running, status: "DONE" }] });
  assert.equal((await succeeded.base.computeDone(running)).status, "DONE");
});

test("a newer API's operation still running after the step's patience is a retryable slow refusal; one that ends with an error is a refusal", async () => {
  const running = { name: "projects/p/locations/r/operations/o-1", done: false };
  const slow = scriptedBase({ answers: [running], waitTries: 2 });
  await assert.rejects(slow.base.operationDone("run", "v2", running), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "operation_slow", retryable: true, status: null });
    assert.equal(error.message, "Google is still at projects/p/locations/r/operations/o-1; the next step goes on.");
    return true;
  });
  assert.deepEqual([slow.asked.length, slow.pauses], [2, [2000, 2000]]);
  assert.ok(slow.asked.every((url) => url === "https://run.googleapis.com/v2/projects/p/locations/r/operations/o-1"), slow.asked.join(", "));

  const failing = scriptedBase({ answers: [{ ...running, done: true, error: { code: 7, message: "Permission denied on the registry." } }] });
  await assert.rejects(failing.base.operationDone("run", "v2", running), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "operation_failed", retryable: false, status: 400 });
    assert.equal(error.message, "Permission denied on the registry.");
    return true;
  });
  const silent = scriptedBase({ answers: [{ ...running, done: true, error: {} }] });
  await assert.rejects(silent.base.operationDone("run", "v2", running), { code: "operation_failed", message: "Google's operation failed." });
  const finished = scriptedBase({ answers: [{ ...running, done: true, response: {} }] });
  assert.equal((await finished.base.operationDone("run", "v2", running)).done, true);
});

test("a Cloud SQL operation still running after the step's patience is a retryable slow refusal; one that ends with an error is a refusal", async () => {
  const running = { name: "op-3", status: "RUNNING", operationType: "CREATE", targetId: "shop-database" };
  const slow = scriptedBase({ answers: [running], waitTries: 2 });
  await assert.rejects(slow.base.sqlDone(running), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "operation_slow", retryable: true, status: null });
    assert.equal(error.message, "Google is still at CREATE on shop-database; the next step goes on.");
    return true;
  });
  assert.deepEqual([slow.asked.length, slow.pauses], [2, [2000, 2000]]);
  assert.ok(slow.asked.every((url) => url === "https://sqladmin.googleapis.com/v1/projects/p/operations/op-3"), slow.asked.join(", "));

  const failing = scriptedBase({ answers: [{ ...running, status: "DONE", error: { errors: [{ code: "invalidFlagValue", message: "The flag is not supported." }] } }] });
  await assert.rejects(failing.base.sqlDone(running), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "invalidFlagValue", retryable: false, status: 400 });
    assert.equal(error.message, "The flag is not supported.");
    return true;
  });
});

test("a region's subnets are refused, saying the network is full, when the network's ranges leave no /20 of the space free", async () => {
  const standIn = createGoogleStandIn({ regions: ["us-central1", "europe-west1"] });
  const client = createGoogleClient({ credential: standIn.token(), fetch: standIn.fetch });
  const compute = `compute/v1/projects/${standIn.project}`;
  await client.call("compute", "POST", `${compute}/global/networks`, { body: { name: NETWORK, autoCreateSubnetworks: false } });
  // One subnet of another region holds the whole space the adapter draws its /20s from.
  await client.call("compute", "POST", `${compute}/regions/europe-west1/subnetworks`, {
    body: { name: "taken-everything", network: `projects/${standIn.project}/global/networks/${NETWORK}`, ipCidrRange: "10.64.0.0/12" }
  });
  const base = createGoogleBase({ client, project: standIn.project, region: "us-central1", pause: async () => standIn.advance() });
  await assert.rejects(base.network(), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "network_full", retryable: false, status: 400 });
    assert.equal(error.message, `The network ${NETWORK} has no /20 left in 10.64.0.0/12 for us-central1's subnets.`);
    return true;
  });
  assert.deepEqual(standIn.compute.parts("subnetworks").map((one) => one.name), ["taken-everything"], "no overlapping subnet was made");
});

test("a service is never resized across Cloud Run and whole machines in place, and Google is asked to change nothing", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const before = standIn.requests().length;
  await assert.rejects(adapter.changeService(items["service.web"].id, { size: "e2-standard-4" }), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "service_runs_elsewhere", retryable: false, status: 400 });
    assert.match(error.message, /^shop-web now needs whole machines of its own, so it can't be resized in place: take the app offline, then deploy to production\.$/u);
    return true;
  });
  await assert.rejects(adapter.changeService(items["service.workers"].id, { size: "run-1-2" }), (error) => {
    assert.equal(error.code, "service_runs_elsewhere");
    assert.match(error.message, /^shop-workers now needs no machine of its own, so it can't be resized in place/u);
    return true;
  });
  assert.deepEqual(standIn.requests().slice(before).filter(isWrite), []);
  assert.equal(standIn.compute.group("shop-workers").targetSize, 2);
});

test("deleting a bucket of more than 1000 files empties 1000 and asks to be run again, and removes the bucket only once it is empty", async () => {
  const { standIn, adapter, run, record } = googleWorld();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const id = first.record.items["resource.files"].id;
  const name = id.split("/").pop();
  for (let one = 0; one < 1001; one += 1) standIn.storage.putObject(name, `file-${String(one).padStart(4, "0")}`, "x");
  const filesOf = () => standIn.storage.buckets().find((bucket) => bucket.name === name)?.objects;

  await assert.rejects(adapter.deleteResource(id), (error) => {
    assert.deepEqual(refusal(error), { name: "GoogleError", code: "bucket_emptying", retryable: true, status: 409 });
    assert.match(error.message, /still holds files after 1000 were deleted: delete it again to go on\.$/u);
    return true;
  });
  assert.deepEqual(filesOf(), ["file-1000"], "the bucket is kept with the file that did not fit the page");

  assert.deepEqual(await adapter.deleteResource(id), { removed: true });
  assert.equal(filesOf(), undefined, "the bucket went once it was empty");
});

test("nothing here reached for the network", () => {
  assert.deepEqual(network.attempts, []);
});
