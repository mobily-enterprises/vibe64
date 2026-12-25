import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { domainHolder, domainStep } from "../../packages/vibe64-deploy/src/address.js";
import { MobilynetError, createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { servicePackages, serviceUpload } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { DRAIN_SECONDS, createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { moveDomain } from "../../packages/vibe64-deploy/src/domain.js";
import { setInstances } from "../../packages/vibe64-deploy/src/instances.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { settingsPerService, withRootFile } from "../../packages/vibe64-deploy/src/package.js";
import { planOf } from "../../packages/vibe64-deploy/src/plan.js";
import { LABEL, createRecordStore, newRecord, rebuildFromLabels } from "../../packages/vibe64-deploy/src/record.js";
import { deleteResource, takeOffline } from "../../packages/vibe64-deploy/src/offline.js";
import { applyStep, deploy, nextStep, releaseDigest } from "../../packages/vibe64-deploy/src/steps.js";
import { deployStopOf } from "../../packages/vibe64-deploy/src/stop.js";
import { MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { heldKeyFetch } from "./vibe64DeployHeldKeyHelpers.js";
import { AT, HOST, runningShop, settle, world } from "./vibe64DeployStandInHelpers.js";

// A two-service app deployed through the engine alone, against mobilynet's stand-in, with no database: the record is
// the steps' own, the stand-in's request log what mobilynet was asked.
const DOMAIN = "memobot.example.com";
// The domain's other names: one under it, one elsewhere.
const WWW = `www.${DOMAIN}`;
const OLD = "memobot.example.org";
const HOLDER = "Vibe64 on laptop";

/** The two-service Stack's inspection and needs, its lines changed by `edit`, with these resources. */
function stackOf(edit = (lines) => lines, resources = MEMOBOT_RESOURCES) {
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources },
    section: { status: "ready", stackHash: "sha256:stack", lines: edit([...MEMOBOT_DEPLOYMENT_LINES]), components: [], source: "project" }
  });
  return { deployment, needs: needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase }).needs };
}

const ENV_RECORDS = [
  { key: "STRIPE_SECRET_KEY", secret: true, services: ["web"] },
  { key: "MEMOBOT_OWNERS", secret: false },
  { key: "MEMOBOT_MAX_COMPUTERS", secret: false, services: ["computers"] }
];
const ENV = {
  AUTH_LOCAL_SESSION_SECRET: "session-1", MEMOBOT_VAULT_KEY: "vault-1", AUTH_LOCAL_SECOND_FACTOR_KEY: "second-1",
  MEMOBOT_FILES_PASSPHRASE: "files-1", MEMOBOT_COMPUTERS_SECRET: "computers-1", AUTH_LOCAL_SETUP_CODE: "setup-1",
  STRIPE_SECRET_KEY: "sk_test_1", MEMOBOT_OWNERS: "owner@example.com", MEMOBOT_MAX_COMPUTERS: "4"
};

/**
 * A release of a commit: the archive (one file naming the commit) and each service's declaration and settings, its
 * Migrate the release's migrate task, with the Production Env's entries (`records`) and values, and the domain's other
 * names where given (a release from before them has none).
 */
function releaseOf(commit, { deployment, needs }, { env = ENV, records = ENV_RECORDS, migratesAsItStarts = false, aliases } = {}) {
  const settings = settingsPerService(needs, records.filter((record) => needs.services.some((one) => (record.services ?? ["web"]).includes(one.id))));
  const { declarations } = servicePackages({ app: "memobot", deployment, needs, settings });
  // A release as the engine made them until 23 Nov: no migrate task, so each of its instances migrates as it starts.
  if (migratesAsItStarts) for (const declaration of Object.values(declarations)) delete declaration.tasks;
  return {
    id: commit, archive: withRootFile(gzipSync(Buffer.alloc(1024)), "commit.txt", commit).bytes, declarations, settings, env, domain: DOMAIN,
    ...(aliases ? { aliases } : {})
  };
}

/**
 * The stand-in with a verified-later domain, the adapter over it (leases on), and a Deploy helper that plans first;
 * `now` the stand-in's clock, which its leases expire by.
 */
function setup({ now } = {}) {
  const parts = world(now ? { now } : {});
  // Room for two a-8 computers (three when raised by hand), two a-2 webs and their rolling replacements.
  parts.standIn.setQuota(parts.projectId, { vcpus: 96, memoryGib: 192 });
  const adapter = createMobilynetAdapter({ client: parts.client, project: parts.projectId, leases: true });
  const run = async ({
    stack = stackOf(), record, commit, env, records, migratesAsItStarts, aliases, choices = {}, decisions = {}, planHash, save, report, stopAsked,
    pause = () => parts.standIn.advance(), using = adapter, made = (release) => release
  }) => {
    const plan = planOf({ needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer(), choices, decisions });
    const result = await deploy({
      adapter: using, needs: stack.needs, record, choices, decisions, planHash: planHash ?? plan.hash,
      release: made(releaseOf(commit, stack, { env, records, migratesAsItStarts, aliases })), holder: HOLDER,
      pause, ...(save ? { save } : {}), ...(report ? { report } : {}), ...(stopAsked ? { stopAsked } : {})
    });
    return { ...result, plan };
  };
  return { ...parts, adapter, run, record: newRecord({ app: "memobot", environment: "production", provider: { id: "mobilynet", project: parts.projectId } }) };
}

const requestsAfter = (standIn, count) => standIn.requests().slice(count);
/** The keys of an instance's settings and secrets that start with `prefix`: a link's fields, for its need's `<AS>.`. */
const namesOf = (instance, prefix) => [...Object.keys(instance.settings), ...Object.keys(instance.secrets)].filter((name) => name.startsWith(prefix));
// The names the Stack binds to the database and the bucket (MEMOBOT_RESOURCES), which their needs fill.
const DATABASE_NAMES = Object.freeze(["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"]);
const FILES_NAMES = Object.freeze(["MEMOBOT_FILES_BUCKET", "MEMOBOT_FILES_REGION", "MEMOBOT_FILES_ENDPOINT", "MEMOBOT_FILES_KEY_ID", "MEMOBOT_FILES_SECRET"]);
/** Whether an instance's processes get every one of these names. */
const given = (instance, names) => names.every((name) => typeof instance.environment[name] === "string" && instance.environment[name] !== "");
const isWrite = (request) => request.method !== "GET";

test("a two-service deploy makes both App Services and both hosted services, labelled, linked, connected and given their own settings", async (t) => {
  const parts = setup();
  const { standIn, run, record } = parts;
  // An App Service someone made by hand in the same mobilynet project: never touched.
  const { serviceId: hand } = await runningShop(parts);
  const before = standIn.requests().length;
  // The record kept in the store after every step, each write over the revision the last one left.
  const root = await mkdtemp(path.join(tmpdir(), "deploy-steps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRecordStore({ root });
  const save = (kept) => store.write({ project: "memobot", environment: "production", record: kept, expectedRevision: kept.revision });

  const first = await run({ record, commit: "c1", save });
  assert.equal(first.outcome, "live", first.message);
  assert.deepEqual(await store.read({ project: "memobot", environment: "production" }), first.record);
  assert.equal((await stat(store.fileOf("memobot", "production"))).mode & 0o777, 0o600);
  assert.deepEqual(first.plan.items.map((item) => item.verb), ["new", "new", "new", "new"]);
  const { items } = first.record;
  const web = standIn.services.service(items["service.web"].id);
  const computers = standIn.services.service(items["service.computers"].id);
  const database = standIn.hosted.service(items["resource.database"].id);
  const files = standIn.hosted.service(items["resource.files"].id);

  // Two App Services: web public at the domain, computers internal with no routes; web reaches computers on 3000.
  assert.deepEqual([web.name, web.exposure, web.routes.map((route) => route.host), web.size, web.instances.wanted], ["memobot-web", "public", [DOMAIN], "a-2", 2]);
  assert.deepEqual([computers.name, computers.exposure, computers.routes, computers.size, computers.instances.wanted], ["memobot-computers", "internal", [], "a-8", 2]);
  assert.equal(standIn.services.reaches(web.id, computers.id, 3000), true);
  assert.equal(standIn.services.reaches(computers.id, web.id, 3000), false);
  // Two hosted services, each linked to both App Services under its need.
  assert.deepEqual([database.app, database.name, files.app, files.name], ["postgresql-18", "memobot-database", "garage-2", "memobot-files"]);
  for (const hosted of [database, files]) {
    assert.deepEqual(hosted.links.filter((link) => link.state === "active").map((link) => [link.consumer.id, link.need]).sort(),
      [[computers.id, hosted === database ? "V64_DATABASE" : "V64_FILES"], [web.id, hosted === database ? "V64_DATABASE" : "V64_FILES"]].sort());
  }
  // Every thing made carries the deployment's labels, as mobilynet tags.
  for (const [thing, item] of [[web, "service.web"], [computers, "service.computers"], [database, "resource.database"], [files, "resource.files"]]) {
    assert.deepEqual(thing.tags, { [LABEL.deployment]: record.deploymentId, [LABEL.app]: "memobot", [LABEL.environment]: "production", [LABEL.item]: item });
  }
  // Settings per service: the generated secret the same on both, Stripe and the setup code only on web, computers' own
  // entry only on computers, web given computers' private address.
  assert.equal(web.secrets.MEMOBOT_VAULT_KEY, "vault-1");
  assert.equal(computers.secrets.MEMOBOT_VAULT_KEY, "vault-1");
  assert.deepEqual([web.secrets.STRIPE_SECRET_KEY, web.secrets.AUTH_LOCAL_SETUP_CODE, computers.secrets.STRIPE_SECRET_KEY, computers.secrets.AUTH_LOCAL_SETUP_CODE],
    ["sk_test_1", "setup-1", undefined, undefined]);
  assert.deepEqual([web.settings.MEMOBOT_MAX_COMPUTERS, computers.settings.MEMOBOT_MAX_COMPUTERS, web.settings.MEMOBOT_OWNERS], [undefined, "4", "owner@example.com"]);
  assert.equal(web.settings.MEMOBOT_COMPUTERS_URL, `http://${computers.internalName}:3000`);
  assert.deepEqual([web.settings.APP_ENV, web.settings.PORT, web.settings.APP_PUBLIC_URL], ["production", "3000", `https://${DOMAIN}`]);
  // Linked once each service's first refresh was building, each link taken at once: its first instances started with
  // both resources, none restarted, and no settings refresh followed.
  const asked = requestsAfter(standIn, before);
  assert.deepEqual(asked.filter((request) => request.method === "POST" && request.path.endsWith("/links")).map((request) => request.status), [202, 202, 202, 202]);
  for (const service of [web, computers]) {
    assert.deepEqual(standIn.services.refreshes(service.id).map((one) => one.kind), ["create"]);
    const started = standIn.services.instances(service.id);
    assert.ok(started.length >= 2 && started.every((one) => !one.removedReason && namesOf(one, "V64_DATABASE.").length > 0 && namesOf(one, "V64_FILES.").length > 0
      && given(one, [...DATABASE_NAMES, ...FILES_NAMES]) && namesOf(one, "DB_").length === 0), "each link's fields under its need, the names they fill composed");
  }
  // The lease was taken, renewed at each step and given up; nothing unlabelled was asked about but by listing.
  assert.ok(asked.some((request) => request.method === "POST" && request.path === "/v1/leases"));
  assert.ok(asked.some((request) => request.method === "PATCH" && request.path.startsWith("/v1/leases/")));
  assert.deepEqual(standIn.leases(), []);
  assert.deepEqual(asked.filter((request) => request.path.includes(hand) || JSON.stringify(request.body ?? {}).includes(hand)), []);
  assert.equal(standIn.services.service(hand).state, "running");
  // Every write that names a thing names one this deployment made and labelled.
  const ours = new Set([...standIn.services.all(), ...standIn.hosted.all()].filter((one) => one.tags?.[LABEL.deployment] === record.deploymentId).map((one) => one.id));
  const named = asked.filter(isWrite).flatMap((request) => request.path.match(/\b(svc|hs)_[A-Za-z0-9]+/gu) ?? []);
  assert.ok(named.length >= 4, "the four links at least");
  assert.deepEqual(named.filter((id) => !ours.has(id)), []);
  // The record the steps kept equals the one its labels make again, but for what labels can't carry.
  const [rebuilt, ...others] = await rebuildFromLabels(setupAdapterOf(standIn), standIn.projectId, { app: "memobot", environment: "production" });
  assert.deepEqual(others, []);
  assert.deepEqual(Object.fromEntries(Object.entries(rebuilt.items).map(([key, item]) => [key, item.id])),
    Object.fromEntries(Object.entries(first.record.items).map(([key, item]) => [key, item.id])));
  assert.deepEqual(rebuilt.choices, first.record.choices);
});

/** An adapter over the stand-in without leases, for reads. */
function setupAdapterOf(standIn) {
  const client = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: standIn.fetch });
  return createMobilynetAdapter({ client, project: standIn.projectId });
}

test("a new commit moves computers then web; a failing computers build fails with its reason while both keep their versions", async () => {
  const { standIn, client, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const before = standIn.requests().length;
  // computers is in a settings refresh of its own when the Deploy starts, so its release is queued behind it: web is
  // handed its release only once computers' release went live.
  const held = standIn.services.service(items["service.computers"].id);
  // Its own values: a link's fields, held under its need (`V64_DATABASE.host`), are the link's.
  const ownOf = (values) => Object.fromEntries(Object.entries(values).filter(([name]) => !name.includes(".")));
  await client.putServiceSettings(held.id, { settings: ownOf(held.settings), secrets: ownOf(held.secrets) });
  let webTooSoon = false;
  const pause = () => {
    const releaseOf = (id) => standIn.services.refreshes(id).filter((one) => one.kind === "release").at(-1);
    if (releaseOf(items["service.web"].id) && releaseOf(items["service.computers"].id)?.state !== "succeeded") webTooSoon = true;
    standIn.advance();
  };
  const second = await run({ record: first.record, commit: "c2", pause });
  assert.equal(second.outcome, "live", second.message);
  assert.equal(webTooSoon, false);
  assert.deepEqual(second.plan.items.map((item) => item.verb), ["kept", "kept", "kept", "kept"]);
  const releases = requestsAfter(standIn, before).filter((request) => request.method === "POST" && /\/services\/[^/]+\/releases$/u.test(request.path));
  assert.deepEqual(releases.map((request) => request.path.split("/")[3]), [items["service.computers"].id, items["service.web"].id], "computers first, then web");
  // No hosted service made again, and nothing deleted.
  assert.deepEqual(requestsAfter(standIn, before).filter((request) => (request.method === "DELETE" && !request.path.startsWith("/v1/leases/"))
    || (request.method === "POST" && request.path.endsWith("/hosted-services"))), []);
  const versions = () => [items["service.web"].id, items["service.computers"].id].map((id) => standIn.services.service(id).version);
  const served = versions();

  // computers' build fails: the Deploy fails with its reason, web is never handed the release, both serve as before.
  standIn.faults.releaseBuildFails = true;
  const at = standIn.requests().length;
  const failed = await run({ record: second.record, commit: "c3" });
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /^computers: the release did not go live: The release's build or its check failed\. The version before \(.+\) still serves\.$/u);
  assert.deepEqual(requestsAfter(standIn, at).filter((request) => request.method === "POST" && request.path.endsWith(`/services/${items["service.web"].id}/releases`)), []);
  for (let step = 0; step < 10; step += 1) standIn.advance();
  assert.deepEqual(versions(), served);
  assert.deepEqual(standIn.leases(), [], "the lease is given up when a Deploy fails too");
});

test("a dropped resource is unlinked and kept, a dropped service deleted; a count an app set itself is kept; take offline keeps the data; deleting a resource is its own action", async () => {
  const { standIn, client, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;

  // The app raises computers to 3 with its own key: the next Deploy hands it its release on the 3 it runs, asks
  // mobilynet nothing of its count and is live once 3 run healthy; the record keeps no count.
  const computers = items["service.computers"].id;
  await client.changeService(computers, { instances: 3 });
  const scaledAt = standIn.requests().length;
  const back = await run({ record: first.record, commit: "c2" });
  assert.equal(back.outcome, "live", back.message);
  assert.equal(back.plan.services.find((service) => service.id === "computers").instances.live, 3);
  assert.deepEqual(requestsAfter(standIn, scaledAt).filter((request) => request.method === "PATCH" && request.path === `/v1/services/${computers}`), []);
  const { instances } = standIn.services.service(computers);
  assert.ok(instances.wanted === 3 && instances.healthy >= 3, JSON.stringify(instances));
  assert.deepEqual(["instances" in back.record.items["service.computers"], back.record.choices.services.computers], [false, { size: "a-8" }]);

  // The Stack drops computers and renames files to uploads: computers deleted, files unlinked and kept running.
  const dropped = stackOf((lines) => lines.slice(0, lines.indexOf("### Service `computers`: bots' computers, each desktop in its own gVisor sandbox"))
    .filter((line) => !line.startsWith("- Reaches:")), [MEMOBOT_RESOURCES[0], { ...MEMOBOT_RESOURCES[1], resource: { ...MEMOBOT_RESOURCES[1].resource, id: "uploads" } }]);
  const at = standIn.requests().length;
  const third = await run({ stack: dropped, record: back.record, commit: "c3" });
  assert.equal(third.outcome, "live", third.message);
  settle(standIn);
  assert.deepEqual(Object.fromEntries(third.plan.items.map((item) => [item.name, item.verb])), { web: "kept", database: "kept", uploads: "new", computers: "removed", files: "disconnected" });
  const files = standIn.hosted.service(items["resource.files"].id);
  assert.equal(files.state, "running");
  // uploads was linked to web while web's new release built, so that release's instances started with it, none again.
  const rolled = standIn.services.refreshes(items["service.web"].id).find((one) => one.kind === "release" && one.toVersion === third.record.run.services.web.version);
  const rolledInstances = standIn.services.instances(items["service.web"].id).filter((one) => one.refreshId === rolled.id);
  assert.ok(rolledInstances.length > 0 && rolledInstances.every((one) => one.removedReason !== "link_changed" && namesOf(one, "V64_UPLOADS.").length > 0 && given(one, FILES_NAMES)));
  assert.deepEqual(standIn.services.service(items["service.web"].id).connections, [], "web no longer reaches computers");
  assert.deepEqual(files.links.filter((link) => link.state === "active"), [], "files is linked to nothing");
  assert.equal(standIn.services.service(items["service.computers"].id).state === "deleted" || standIn.services.service(items["service.computers"].id).state === "deleting", true);
  assert.deepEqual(requestsAfter(standIn, at).filter((request) => request.method === "DELETE" && request.path.includes("/hosted-services/") && !request.path.includes("/links/")), [],
    "a Deploy never deletes a hosted service");

  // Take offline: the services go, every hosted service stays with its data; it returns once mobilynet removed them.
  const offline = await takeOffline(setupAdapterOf(standIn), third.record, { pause: () => standIn.advance() });
  assert.equal(standIn.services.service(items["service.web"].id).state, "deleted");
  assert.deepEqual(Object.keys(offline.items).sort(), ["resource.database", "resource.files", "resource.uploads"]);
  assert.ok([items["resource.database"].id, items["resource.files"].id].every((id) => standIn.hosted.service(id).state === "running"));

  // Deleting a resource and its data is its own action: refused while the Stack names it or the name isn't typed.
  const adapter = setupAdapterOf(standIn);
  await assert.rejects(deleteResource(adapter, offline, dropped.needs, { name: "database", typed: "database" }), { code: "production_deploy_resource_in_use" });
  await assert.rejects(deleteResource(adapter, offline, dropped.needs, { name: "files", typed: "file" }), { code: "production_deploy_confirmation_wrong" });
  const left = await deleteResource(adapter, offline, dropped.needs, { name: "files", typed: "files" });
  assert.equal("resource.files" in left.items, false);
  assert.equal(standIn.hosted.service(items["resource.files"].id).state, "deleted");
});

test("a first release that fails ends the links made against it, and the next Deploy makes them again", async () => {
  const { standIn, adapter, run, record } = setup();
  standIn.faults.releaseBuildFails = true;
  const failed = await run({ record, commit: "c1" });
  standIn.faults.releaseBuildFails = false;
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /^computers: the release did not go live: The release's build or its check failed\.$/u);
  assert.deepEqual([failed.record.items["resource.database"].links, failed.record.items["resource.files"].links], [{}, {}]);
  // A link refused because the refresh it was to be made against ended first is left for the next step, which reads
  // how that refresh ended; computers now runs no release and has no refresh ahead.
  const late = structuredClone(failed.record);
  late.run = { ...late.run, id: "run_next", services: { computers: { ...late.run.services.computers, refreshId: "rfr_ended" } } };
  const step = { kind: "link", resource: "database", id: late.items["resource.database"].id, service: "computers", serviceId: late.items["service.computers"].id };
  const { record: after } = await applyStep(adapter, step, { record: late, needs: stackOf().needs, plan: failed.plan, release: null });
  assert.deepEqual(after.items["resource.database"].links, {});
  settle(standIn);
  const fixed = await run({ record: failed.record, commit: "c2" });
  assert.equal(fixed.outcome, "live", fixed.message);
  for (const item of ["resource.database", "resource.files"]) {
    const held = standIn.hosted.service(fixed.record.items[item].id).links.filter((link) => ["issuing", "active"].includes(link.state));
    assert.deepEqual(held.map((link) => link.consumer.id).sort(), [fixed.record.items["service.computers"].id, fixed.record.items["service.web"].id].sort());
    assert.deepEqual(Object.values(fixed.record.items[item].links).sort(), held.map((link) => link.id).sort());
  }
});

test("a resource is linked once this Deploy's refresh builds; a service whose last refresh failed (a link's, after its release went live) is not live, naming it", async () => {
  const { adapter, run, record } = setup();
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const release = { ...releaseOf("c1", stack), port: adapter.servicePort };
  const observed = await adapter.inventory();
  const next = (things) => nextStep({ plan: first.plan, needs: stack.needs, record: first.record, observed: things, release });
  assert.deepEqual(next(observed), { kind: "live" });
  // The count it waits for is the one computers runs, never the Plan's: raised to 3 at mobilynet as the Deploy ends,
  // it waits until 3 are healthy, and asks nothing of the count.
  const raised = (healthy) => observed.map((thing) => (thing.id === first.record.items["service.computers"].id ? { ...thing, instances: 3, healthy } : thing));
  assert.deepEqual(next(raised(2)), { kind: "wait", words: "Waiting for computers's instances" });
  assert.deepEqual(next(raised(3)), { kind: "live" });
  // computers runs this Deploy's release, but the refresh its link's settings started failed, so mobilynet kept its
  // instances before: not live, and the Deploy fails naming it.
  const failed = observed.map((thing) => (thing.id === first.record.items["service.computers"].id
    ? { ...thing, lastError: { code: "instance_never_healthy", message: "A new instance never became healthy; the previous version kept serving." } } : thing));
  assert.deepEqual(next(failed), { kind: "failed", message: "computers: A new instance never became healthy; the previous version kept serving." });
  // While that refresh is still under way, the Deploy waits.
  const working = failed.map((thing) => (thing.lastError ? { ...thing, refresh: { id: "rfr_x", kind: "settings", state: "rolling" } } : thing));
  assert.equal(next(working).kind, "wait");
  // A later Deploy of the same upload: each service keeps the release it runs, but one whose last refresh failed is
  // handed it again, as is every service for another commit.
  const digestsOf = (made) => Object.fromEntries(stack.needs.services.map((service) => [service.id,
    releaseDigest(adapter.serviceUpload(made.archive, made.declarations[service.id]), made.declarations[service.id])]));
  const again = { ...structuredClone(first.record), run: { ...first.record.run, id: "run_again", services: {} } };
  const later = (things, made = release) => nextStep({ plan: first.plan, needs: stack.needs, record: again, observed: things, release: { ...made, digests: digestsOf(made) } });
  assert.deepEqual(later(observed), { kind: "keepRelease", service: "computers" });
  assert.deepEqual(later(failed), { kind: "releaseService", service: "computers", id: first.record.items["service.computers"].id });
  assert.deepEqual(later(observed, { ...releaseOf("c2", stack), port: adapter.servicePort }),
    { kind: "releaseService", service: "computers", id: first.record.items["service.computers"].id });

  // computers handed a release (its refresh rfr_ours) with files not linked yet: linked only once that refresh builds,
  // so mobilynet checks the link against the release it moves to before any instance starts.
  const computersId = first.record.items["service.computers"].id;
  const handed = structuredClone(first.record);
  handed.run.services.computers.refreshId = "rfr_ours";
  delete handed.items["resource.files"].links.computers;
  const refreshing = (refresh) => nextStep({ plan: first.plan, needs: stack.needs, record: handed, release,
    observed: observed.map((thing) => (thing.id === computersId ? { ...thing, refresh } : thing)) });
  const waiting = { kind: "wait", words: "Waiting for computers to start building" };
  assert.deepEqual(refreshing({ id: "rfr_ours", kind: "release", state: "queued" }), waiting);
  assert.deepEqual(refreshing({ id: "rfr_other", kind: "settings", state: "rolling" }), waiting, "queued behind another");
  for (const state of ["building", "rolling"]) {
    assert.deepEqual(refreshing({ id: "rfr_ours", kind: "release", state }), { kind: "link", resource: "files", id: handed.items["resource.files"].id, service: "computers", serviceId: computersId });
  }
  assert.deepEqual(refreshing({ id: "rfr_ours", kind: "release", state: "aborting" }), { kind: "wait", words: "Updating computers" });
  assert.deepEqual(refreshing(null), { kind: "checkRefresh", service: "computers", id: computersId, refreshId: "rfr_ours" });
});

test("a Deploy cut short between a create or a link and keeping its record is made whole by the next: nothing is made twice", async () => {
  const { standIn, run, record } = setup();
  let kept = record;
  /** Keeps each record until `when` first holds, then stops the Deploy there, as a crash would. */
  const cutWhen = (when) => {
    let cut = false;
    return (next) => {
      if (!cut && when(next)) {
        cut = true;
        throw new Error("cut short");
      }
      kept = next;
      return next;
    };
  };
  const linked = (next) => Object.values(next.items).some((item) => Object.keys(item.links ?? {}).length > 0);
  for (const when of [(next) => next.items["resource.database"], (next) => next.items["service.computers"], linked]) {
    await assert.rejects(run({ record: kept, commit: "c1", save: cutWhen(when) }), /^Error: cut short$/u);
  }
  assert.equal(kept.items["resource.database"].id.startsWith("hs_"), true, "the second Deploy adopted the database");
  const last = await run({ record: kept, commit: "c1" });
  assert.equal(last.outcome, "live", last.message);
  // One thing per item, each hosted service linked once to each service.
  const ours = [...standIn.services.all(), ...standIn.hosted.all()].filter((one) => one.state !== "deleted" && one.tags?.[LABEL.deployment] === record.deploymentId);
  assert.deepEqual(ours.map((one) => one.tags[LABEL.item]).sort(), ["resource.database", "resource.files", "service.computers", "service.web"]);
  for (const hosted of standIn.hosted.all().filter((one) => one.tags?.[LABEL.deployment] === record.deploymentId)) {
    assert.deepEqual(hosted.links.filter((link) => link.state !== "revoked").map((link) => link.consumer.id).sort(),
      [last.record.items["service.computers"].id, last.record.items["service.web"].id].sort());
  }
  assert.deepEqual(standIn.leases(), []);
});

// Production, 7 Dec 2026: mobilynet refused a hosted service with a schema validation error, and the Deploy's banner and
// log hid its reasons. A refusal fails the Deploy saying, in its log and its record, every attribute refused and why.
test("a Deploy that mobilynet refuses with a validation error says which attributes it refused and why", async () => {
  const { run, record, adapter, standIn } = setup();
  const told = [];
  // mobilynet made the hosted service, then refused (a write after its create failed its schema).
  const refusing = { ...adapter, createResource: async (...args) => {
    await adapter.createResource(...args);
    throw new MobilynetError({ status: 422, code: "validation_failed", message: "Schema validation failed for resource attributes",
      details: { violations: [{ field: "data.attributes.size", rule: "MAX_LENGTH", message: "Value is longer than 16 characters." }] } });
  } };
  const failed = await run({ record, commit: "c1", using: refusing, report: (event) => told.push(event) });
  const reason = "Schema validation failed for resource attributes: “data.attributes.size” Value is longer than 16 characters (MAX_LENGTH).";
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /^Making the hosted service for (database|files) failed: /u);
  assert.equal(failed.message.slice(failed.message.indexOf(" failed: ") + " failed: ".length), reason);
  assert.equal(failed.record.run.failure, failed.message);
  assert.deepEqual(told.filter((event) => event.phase === "refused").map((event) => event.message), [reason]);
  // The next Deploy takes up the hosted service mobilynet made: nothing is made, or paid for, twice.
  const again = await run({ record: failed.record, commit: "c1" });
  assert.equal(again.outcome, "live", again.message);
  const ours = standIn.hosted.all().filter((one) => one.state !== "deleted" && one.tags?.[LABEL.deployment] === record.deploymentId);
  assert.deepEqual(ours.map((one) => one.tags[LABEL.item]).sort(), ["resource.database", "resource.files"]);
});

test("a Deploy is refused when its plan is stale, and while another Vibe64 holds its lease, naming who", async () => {
  const { standIn, client, run, record } = setup();
  await assert.rejects(run({ record, commit: "c1", planHash: "sha256:old" }), { code: "production_deploy_plan_stale" });
  const { lease } = await client.takeLease({ name: `deploy:${record.deploymentId}`, holder: "Vibe64 on my-workstation", seconds: 600 });
  // The stand-in's clock took the lease on 20 Nov 2026 (AT), an earlier day than any run's: the refusal names its date
  // (2054ea2c5's Quality pass; deployFailures.unit.test.js pins today's lease without one).
  await assert.rejects(run({ record, commit: "c1" }), { code: "production_deploy_lease_held",
    message: "Another Vibe64 on my-workstation is deploying this since 2026-11-20 09:00 UTC; try again when it finishes." });
  assert.deepEqual(standIn.requests().filter((request) => request.method === "POST" && /\/(services|hosted-services)$/u.test(request.path)), [], "nothing was made");
  await client.releaseLease(lease.id);

  // A quota too small for what the Deploy adds is the Plan's problem, naming what is short and by how much: nothing
  // is made. Two a-2 webs, two a-8 computers and two m-1 hosted services take 22 vCPU.
  standIn.setQuota(standIn.projectId, { vcpus: 12 });
  const short = await run({ record, commit: "c1" }).catch((error) => error);
  assert.equal(short.code, "production_deploy_plan_refused");
  assert.equal(short.message, "mobilynet's quota of vCPU for this project is 12, 0 in use: this Deploy needs 22 more, 10 more than is left. "
    + "Ask mobilynet to raise it, or choose smaller sizes or fewer instances, then deploy to production.");
  assert.deepEqual(standIn.requests().filter((request) => request.method === "POST" && /\/(services|hosted-services)$/u.test(request.path)), [], "nothing was made");

  // A provider's refusal fails the Deploy with its reason, the record kept as far as it got, the lease given up: the
  // quota lowered once the hosted services were made, after the Plan counted it.
  standIn.setQuota(standIn.projectId, { vcpus: 96 });
  const lowered = () => {
    if (standIn.hosted.all().length === 2) standIn.setQuota(standIn.projectId, { vcpus: 12 });
    standIn.advance();
  };
  const refused = await run({ record, commit: "c1", pause: lowered });
  assert.deepEqual([refused.outcome, refused.message], ["failed", "Making App Service computers, internal: only the app's other services "
    + "reach it, which first runs the migrations once failed: The project has used its quota of vcpus (12)."]);
  assert.deepEqual(Object.keys(refused.record.items).sort(), ["resource.database", "resource.files"]);
  assert.deepEqual(standIn.leases(), []);
  standIn.setQuota(standIn.projectId, { vcpus: 96 });
  assert.equal((await run({ record: refused.record, commit: "c1" })).outcome, "live", "a Deploy run again goes on from its record");
});

test("a Deploy holds its lease through a wait longer than the lease, renewing it as it waits, and gives it up at the end", async () => {
  let clock = AT.getTime();
  const { standIn, run, record } = setup({ now: () => new Date(clock) });
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  // computers' new build waits at mobilynet for 24 minutes, the lease's 10 more than twice over, two minutes a pause.
  standIn.faults.buildsWait = true;
  let pauses = 0;
  const held = [];
  const second = await run({
    record: first.record, commit: "c2",
    pause: () => {
      clock += 120_000;
      pauses += 1;
      if (pauses === 12) standIn.faults.buildsWait = false;
      held.push(standIn.leases().length);
      standIn.advance();
    }
  });
  assert.equal(second.outcome, "live", second.message);
  assert.ok(pauses >= 12, `${pauses} pauses`);
  assert.deepEqual(held.filter((count) => count !== 1), [], "held at every pause");
  assert.deepEqual(standIn.leases(), []);
});

test("a Deploy whose first reads or first save fail gives up its lease, and one whose lease can't be given up still answers how it went", async () => {
  const { standIn, adapter, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  // The run before stopped while computers' update was open: this Deploy reads how it ended before anything else.
  const open = { ...first.record, run: { ...first.record.run, state: "deploying", services: { computers: { refreshId: "rfr_open" } } } };
  const unanswered = Object.assign(new Error("mobilynet answered 503"), { status: 503 });
  const unread = { ...adapter, readRefresh: async () => { throw unanswered; } };
  await assert.rejects(run({ record: open, commit: "c2", using: unread }), (error) => error === unanswered);
  assert.deepEqual(standIn.leases(), [], "given up when the last run's read fails");
  const full = new Error("The record store is full.");
  await assert.rejects(run({ record: first.record, commit: "c2", save: () => { throw full; } }), (error) => error === full);
  assert.deepEqual(standIn.leases(), [], "given up when the first save fails");
  // The provider refusing to give it up never replaces the Deploy's outcome: the lease ends by itself.
  const kept = { ...adapter, lease: { ...adapter.lease, release: async () => { throw Object.assign(new Error("mobilynet answered 500"), { status: 500 }); } } };
  const told = [];
  const live = await run({ record: first.record, commit: "c2", using: kept, report: (event) => told.push(event) });
  assert.equal(live.outcome, "live", live.message);
  assert.deepEqual(told.filter((event) => event.kind === "lease").map(({ words, message }) => [words, message]),
    [["Giving up the Deploy's lease failed: it ends by itself within 10 minutes", "mobilynet answered 500"]]);
});

test("setInstances sets a running service's count at mobilynet at once, within the Stack's range: one PATCH, no release, no refresh, no instance replaced, the record unchanged; a lowered count drains for mobilynet's 30 seconds", async () => {
  const { standIn, adapter, run, record } = setup();
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  // Each App Service asks, when it is made, for mobilynet's shortest drain: an instance leaving leaves the rotation and
  // has that long to finish what it serves.
  const made = standIn.requests().filter((request) => request.method === "POST" && /^\/v1\/projects\/[^/]+\/services$/u.test(request.path));
  assert.deepEqual(made.map((request) => request.body.drainSeconds), [DRAIN_SECONDS, DRAIN_SECONDS]);
  assert.deepEqual([standIn.services.service(web).drainSeconds, standIn.services.service(computers).drainSeconds, DRAIN_SECONDS], [30, 30, 30]);
  const serving = (id) => standIn.services.instances(id).filter((one) => !one.removedReason).map((one) => one.id).sort();
  const [webBefore, computersBefore] = [serving(web), serving(computers)];
  const sentAfter = (count) => requestsAfter(standIn, count).filter((request) => isWrite(request) && !request.path.startsWith("/v1/leases"));

  // Outside the Stack's - Instances: range (computers runs 1 to 20), not a whole number, or a service this deployment
  // doesn't run: refused, naming the range, and mobilynet asked nothing.
  const at = standIn.requests().length;
  for (const instances of [0, 21, 2.5, "3"]) {
    await assert.rejects(setInstances(adapter, first.record, stack.needs, { service: "computers", instances }), {
      code: "production_deploy_instances_outside", status: 422, message: "computers runs 1 to 20 instances, as genesis/stack.md's - Instances: says."
    });
  }
  await assert.rejects(setInstances(adapter, first.record, stack.needs, { service: "worker", instances: 2 }), { code: "production_deploy_item_unknown", status: 404 });
  const unmade = structuredClone(first.record);
  delete unmade.items["service.web"];
  await assert.rejects(setInstances(adapter, unmade, stack.needs, { service: "web", instances: 2 }), { code: "production_deploy_item_unknown" });
  assert.deepEqual(sentAfter(at), []);

  // Raised to 3: one PATCH of its count, no release, no settings, no refresh; it places one more beside its two.
  const kept = structuredClone(first.record);
  assert.deepEqual(await setInstances(adapter, first.record, stack.needs, { service: "computers", instances: 3 }), { service: "computers", instances: 3, refreshId: null });
  assert.deepEqual(first.record, kept, "the record keeps no count");
  const raisedWrites = sentAfter(at);
  assert.deepEqual(raisedWrites.map((request) => [request.method, request.path, request.body]), [["PATCH", `/v1/services/${computers}`, { instances: 3 }]]);
  settle(standIn);
  for (const id of [web, computers]) assert.deepEqual(standIn.services.refreshes(id).map((one) => one.kind), ["create"]);
  assert.deepEqual(serving(web), webBefore, "web runs the same instances");
  assert.ok(computersBefore.every((id) => serving(computers).includes(id)) && serving(computers).length === 3, "computers kept its two and started one");

  // A Deploy of the same commit hands no release and asks nothing of the count: computers stays on its 3.
  const same = standIn.requests().length;
  const again = await run({ stack, record: first.record, commit: "c1" });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(sentAfter(same), []);
  assert.equal(standIn.services.service(computers).instances.wanted, 3);

  // Lowered back to 2, the instance the count removes leaves the rotation first, so it takes no new requests, then
  // goes. Set to 2 again after an app raised it to 3: asked again with a key of its own, not answered with the first.
  for (const raise of [false, true]) {
    if (raise) await adapter.changeService(computers, { instances: 3 }, { idempotencyKey: "the-app" });
    let draining = null;
    await setInstances(adapter, again.record, stack.needs, { service: "computers", instances: 2 });
    for (let step = 0; step < 40 && serving(computers).length > 2; step += 1) {
      standIn.advance();
      draining ??= standIn.services.instances(computers).find((one) => one.rotation === "draining" && !one.removedReason)?.id ?? null;
    }
    assert.ok(draining, "an instance drained");
    assert.equal(standIn.services.instances(computers).find((one) => one.id === draining).removedReason, "count_lowered");
    assert.equal(serving(computers).length, 2);
  }
  const keys = standIn.requests().filter((request) => request.method === "PATCH" && request.path === `/v1/services/${computers}` && request.body?.instances === 2)
    .map((request) => request.idempotencyKey);
  assert.equal(new Set(keys).size, keys.length, "each set has its own key");
});

test("moveDomain routes the running public App Service to another domain at once through takeDomain: the domain added where none covers it, the old name's route kept with its DNS target, no release or refresh, the record unchanged, and a name another service answers at refused", async () => {
  const parts = setup();
  const { standIn, adapter, run, record } = parts;
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  standIn.verifyDomain(DOMAIN);
  const web = first.record.items["service.web"].id;
  const hosts = () => standIn.routes().filter((route) => route.serviceId === web).map((route) => route.host).sort();
  assert.deepEqual(hosts(), [DOMAIN]);
  const [memobot] = standIn.routes();
  const kept = structuredClone(first.record);

  // A record without its public service, or a provider that can't route one: refused, and mobilynet asked nothing.
  const at = standIn.requests().length;
  const unmade = structuredClone(first.record);
  delete unmade.items["service.web"];
  await assert.rejects(moveDomain(adapter, unmade, stack.needs, { domain: "app.example.com" }), { code: "production_deploy_item_unknown", status: 404 });
  const unmovable = { ...adapter, title: "a provider" };
  delete unmovable.takeDomain;
  await assert.rejects(moveDomain(unmovable, first.record, stack.needs, { domain: "app.example.com" }), {
    code: "production_deploy_domain_move_unsupported", status: 409, message: "a provider can't move a running service to another domain."
  });
  assert.deepEqual(writesAfter(standIn, at), []);

  // To a domain the project has no domain for: it is added, then web answers there alone, with no release or refresh;
  // the old name's route stays, sending to nothing, with its id and DNS target.
  assert.deepEqual(await moveDomain(adapter, first.record, stack.needs, { domain: "app.example.com" }), { service: "web", domain: "app.example.com" });
  assert.deepEqual(writesAfter(standIn, at), [["POST", `/v1/projects/${standIn.projectId}/domains`], ["PATCH", `/v1/services/${web}`]]);
  assert.deepEqual(requestsAfter(standIn, at).find((request) => request.method === "PATCH").body, { routes: [{ host: "app.example.com", tls: "edge" }] });
  assert.deepEqual(hosts(), ["app.example.com"]);
  assert.deepEqual(standIn.routes().filter((route) => route.host === DOMAIN).map((one) => [one.id, one.serviceId, one.target, one.waitingFor]),
    [[memobot.id, null, memobot.target, "target"]]);
  assert.deepEqual(standIn.services.refreshes(web).map((one) => one.kind), ["create"]);
  assert.deepEqual(first.record, kept, "the record keeps no domain");

  // Back to the domain the project covers already: no domain is added, one PATCH under a key of its own, and web takes
  // the old name's kept route, so its DNS target is the one its owner added.
  const back = standIn.requests().length;
  await moveDomain(adapter, first.record, stack.needs, { domain: DOMAIN });
  assert.deepEqual(writesAfter(standIn, back), [["PATCH", `/v1/services/${web}`]]);
  assert.deepEqual(hosts(), [DOMAIN]);
  assert.deepEqual(standIn.routes().filter((route) => route.host === DOMAIN).map((one) => [one.id, one.serviceId, one.target]), [[memobot.id, web, memobot.target]]);
  const keys = standIn.requests().filter((request) => request.method === "PATCH" && request.path === `/v1/services/${web}`).map((request) => request.idempotencyKey);
  assert.equal(new Set(keys).size, keys.length, "each move has its own key");

  // A name an App Service someone made by hand answers at: never taken from it; mobilynet refuses, and web keeps its own.
  const { serviceId: hand } = await runningShop(parts);
  const taken = await moveDomain(adapter, first.record, stack.needs, { domain: HOST }).catch((error) => error);
  assert.deepEqual([taken.status, taken.code, taken.details?.host], [409, "name_taken", HOST]);
  assert.deepEqual(standIn.routes().filter((route) => route.host === HOST).map((one) => one.serviceId), [hand]);
  assert.deepEqual(hosts(), [DOMAIN]);
});

/** Each write sent to the provider after `count` requests, but the Deploy's lease: `[method, path]`. */
const writesAfter = (standIn, count) => requestsAfter(standIn, count).filter((request) => isWrite(request) && !request.path.startsWith("/v1/leases"))
  .map((request) => [request.method, request.path]);
/**
 * The writes that hand a service its release: its build's upload to the project (the two services' one app, unless
 * `app` says another; none where another service of its build was handed that release first in the Deploy), then the
 * release by its version, which brings its settings where they changed.
 * @param {string} projectId @param {any} kept a record @param {string} service
 * @param {{ app?: string, uploaded?: boolean }} [options]
 */
const handed = (projectId, kept, service, { app = "memobot-web", uploaded = true } = {}) => [
  ...(uploaded ? [["POST", `/v1/projects/${projectId}/apps/${app}/releases`]] : []),
  ["POST", `/v1/services/${kept.items[`service.${service}`].id}/releases`]
];
/** A Stack's needs with each service built alone, as the engine packed every Deployment before one build per source. */
const apart = ({ deployment, needs }) => ({ deployment, needs: { ...needs, services: needs.services.map((service) => ({ ...service, builtWith: service.id })) } });
/** Each resource's links as mobilynet holds them now: `{ item: [[link id, consumer, state]] }`, ids naming the credentials. */
const linksHeld = (standIn, kept) => Object.fromEntries(["resource.database", "resource.files"].map((item) => [item,
  standIn.hosted.service(kept.items[item].id).links.map((link) => [link.id, link.consumer.id, link.state]).sort()]));

test("a redeploy of unchanged code and Stack sends the provider nothing but its lease: every hosted service, link and App Service stays as it was", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const refreshesOf = () => [items["service.web"].id, items["service.computers"].id].map((id) => standIn.services.refreshes(id).map((one) => one.id));
  const [links, refreshes, instances] = [linksHeld(standIn, first.record), refreshesOf(), standIn.services.instances(items["service.computers"].id).map((one) => one.id)];
  const at = standIn.requests().length;
  const again = await run({ record: first.record, commit: "c1" });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(writesAfter(standIn, at), [], "no write but the lease");
  assert.ok(requestsAfter(standIn, at).some((request) => request.method === "POST" && request.path === "/v1/leases"), "the Deploy held its lease");
  assert.deepEqual(again.steps.filter((step) => !step.startsWith("wait")), ["ensureDomain", "keepRelease computers", "keepRelease web"]);
  assert.deepEqual([linksHeld(standIn, again.record), refreshesOf()], [links, refreshes], "the same links (the same logins), no refresh");
  assert.deepEqual(standIn.services.instances(items["service.computers"].id).map((one) => one.id), instances, "the same machines");
});

// The host's pause between a Deploy's reads while mobilynet works (an editor's 5 seconds).
const HOST_PAUSE_SECONDS = 5;

/**
 * A Deploy run with what it tells and each of its pauses in one timeline (`start <words>`, `done <words>`, `wait`,
 * `retry`, `pause`), the stand-in moving on at each pause: its result, its pauses, and those that came straight after a
 * step that finished with no step of the same words after them (a pause before doing the same step again is a poll).
 */
async function pausesOf({ run, standIn }, options) {
  const timeline = [];
  const result = await run({
    ...options,
    report: (event) => timeline.push(event.kind === "step" ? `${event.phase} ${event.words}` : event.kind),
    pause: () => {
      timeline.push("pause");
      standIn.advance();
    }
  });
  const nextStepAt = (index) => timeline.slice(index).find((one) => one !== "pause") ?? "";
  const afterDone = timeline.filter((one, index) => one === "pause" && timeline[index - 1]?.startsWith("done ")
    && nextStepAt(index) !== `start ${timeline[index - 1].slice("done ".length)}`).length;
  return { result, timeline, pauses: timeline.filter((one) => one === "pause").length, afterDone };
}

test("a Deploy pauses only while mobilynet is still at work, never after a step that finished: a redeploy of unchanged code pauses not at all, and one of a new commit adding the domain's www name pauses at its waits alone", async (t) => {
  const parts = setup();
  const { standIn, run, record } = parts;
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);

  // Unchanged: its steps (the domain, each service keeping its release) are answered at once, and it is live at once.
  const unchanged = await pausesOf(parts, { record: first.record, commit: "c1" });
  assert.equal(unchanged.result.outcome, "live", unchanged.result.message);
  t.diagnostic(`a redeploy of unchanged code: ${unchanged.pauses} pauses, ${unchanged.afterDone} after a step that finished`);

  // A new commit with the domain's www name (as a Production Deploy of 1 Dec: the domain, its www name, then each
  // service's release with its migrations): it pauses while mobilynet builds and rolls, never after a step it answered.
  settle(standIn);
  const moved = await pausesOf(parts, { record: unchanged.result.record, commit: "c2", aliases: [WWW] });
  assert.equal(moved.result.outcome, "live", moved.result.message);
  t.diagnostic(`a Deploy of c2 adding ${WWW}: ${moved.pauses} pauses (${moved.pauses * HOST_PAUSE_SECONDS} s at the host's ${HOST_PAUSE_SECONDS} s), `
    + `${moved.afterDone} after a step that finished (${moved.afterDone * HOST_PAUSE_SECONDS} s)`);
  assert.deepEqual([unchanged.pauses, unchanged.afterDone], [0, 0], unchanged.timeline.join(" | "));
  assert.equal(moved.afterDone, 0, `${moved.afterDone} of ${moved.pauses} pauses came after a step that finished, `
    + `${moved.afterDone * HOST_PAUSE_SECONDS} s at the host's ${HOST_PAUSE_SECONDS} s:\n${moved.timeline.join("\n")}`);
  assert.ok(moved.pauses > 0, "it waited for the builds and the rolls");
});

test("a step done before in the same Deploy is decided again from a read after a pause, never asked again at once: a link mobilynet takes only once the refresh is open", async () => {
  const parts = setup();
  const { adapter, run, record, standIn } = parts;
  // mobilynet takes computers' link to the database only at its third ask (the refresh it moves to isn't open yet).
  let refusals = 2;
  const asked = [];
  const waiting = {
    ...adapter,
    linkResource: (...args) => {
      asked.push("link");
      if (args[2] === adapter.needOf("database") && refusals > 0) {
        refusals -= 1;
        return Promise.reject(Object.assign(new Error("The refresh this link waits for is not open yet."), { code: "link_needs_release", retryable: false }));
      }
      return adapter.linkResource(...args);
    }
  };
  const timeline = [];
  const first = await run({
    record, commit: "c1", using: waiting,
    report: (event) => event.kind === "step" && timeline.push(`${event.phase} ${event.words}`),
    pause: () => {
      timeline.push("pause");
      standIn.advance();
    }
  });
  assert.equal(first.outcome, "live", first.message);
  assert.equal(refusals, 0, timeline.join("\n"));
  // Each ask of the same link after the first comes after a pause: the Deploy never asks mobilynet again at once.
  const linking = timeline.map((one, index) => [one, index]).filter(([one]) => one.startsWith("start Linking computers to database"));
  assert.ok(linking.length >= 3, timeline.join("\n"));
  for (const [, index] of linking.slice(1)) {
    const before = timeline.slice(0, index);
    const last = before.findLastIndex((one) => one.startsWith("start Linking computers to database"));
    assert.ok(before.slice(last).includes("pause"), `asked again at once:\n${timeline.join("\n")}`);
  }
});

test("a redeploy where one of two services built apart changed hands that one alone its release: no hosted service, link or other service is touched", async () => {
  const { standIn, projectId, run, record } = setup();
  const first = await run({ stack: apart(stackOf()), record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  const links = linksHeld(standIn, first.record);
  const webInstances = standIn.services.instances(web).map((one) => one.id);
  // The same commit, with one more package for computers alone: only computers' declaration changes.
  const changed = apart(stackOf((lines) => lines.map((line) => (line.startsWith("- Packages: `tint2`") ? `${line} \`htop\`` : line))));
  const at = standIn.requests().length;
  const second = await run({ stack: changed, record: first.record, commit: "c1" });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(writesAfter(standIn, at), handed(projectId, first.record, "computers", { app: "memobot-computers" }), "computers' release, and nothing else");
  assert.equal(computers, second.record.items["service.computers"].id);
  assert.deepEqual(second.steps.filter((step) => !step.startsWith("wait")), ["ensureDomain", "releaseService computers", "checkRefresh computers", "keepRelease web"]);
  assert.deepEqual(standIn.services.refreshes(web).map((one) => one.kind), ["create"], "no refresh of web");
  assert.deepEqual(standIn.services.instances(web).map((one) => one.id), webInstances, "web's machines run on");
  assert.deepEqual(linksHeld(standIn, second.record), links, "the same links (the same logins)");
});

test("a Production Env entry added, changed or removed, on the same code and Stack, changes its service's settings alone: the same release digest, the release kept, the settings given and rolled out; no upload, no release", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  const c1 = first.record.run.services.web.version;
  const serving = (id) => standIn.services.instances(id).filter((one) => !one.removedReason);
  const [webBefore, computersBefore] = [serving(web).map((one) => one.id), serving(computers).map((one) => one.id)];
  // A name new to web, which no release declared: web keeps c1's release and is given it in a settings replace.
  const records = [...ENV_RECORDS, { key: "MEMOBOT_GREETING", secret: false }];
  const env = { ...ENV, MEMOBOT_GREETING: "Hello" };
  const at = standIn.requests().length;
  const second = await run({ record: first.record, commit: "c1", env, records });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(writesAfter(standIn, at), [["PUT", `/v1/services/${web}/settings`]], "web's settings alone: no upload, no release");
  assert.equal(requestsAfter(standIn, at).some((request) => request.path.endsWith("/releases")), false, "no release uploaded or handed");
  assert.deepEqual(second.steps.filter((step) => !step.startsWith("wait")),
    ["ensureDomain", "keepRelease computers", "keepRelease web", "putSettings web", "checkRefresh web"]);
  // What a release is made of (its upload and its declaration) is the code and the Stack alone, so each service's
  // release digest is the one before.
  const digestsOf = (release) => Object.fromEntries(Object.entries(release.declarations)
    .map(([service, declaration]) => [service, releaseDigest(serviceUpload(release.archive, declaration), declaration)]));
  assert.deepEqual(digestsOf(releaseOf("c1", stackOf(), { env, records })), digestsOf(releaseOf("c1", stackOf())));
  assert.equal(second.record.items["service.web"].release.digest, first.record.items["service.web"].release.digest);
  // The settings refresh rolled web onto new instances of c1, each with the new entry; computers' machines run on.
  const [refresh] = standIn.services.refreshes(web).slice(-1);
  assert.deepEqual([refresh.kind, refresh.state, refresh.toVersion], ["settings", "succeeded", c1]);
  const now = serving(web);
  assert.ok(now.length === 2 && now.every((one) => !webBefore.includes(one.id) && one.version === c1 && one.settings.MEMOBOT_GREETING === "Hello"),
    "web serves c1 on new instances, each with the new entry");
  assert.deepEqual(serving(computers).map((one) => one.id), computersBefore);

  // A value changed and the new entry removed: again web's settings alone, on c1.
  settle(standIn);
  const later = standIn.requests().length;
  const third = await run({ record: second.record, commit: "c1", env: { ...ENV, MEMOBOT_OWNERS: "team@example.com" } });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(writesAfter(standIn, later), [["PUT", `/v1/services/${web}/settings`]]);
  assert.ok(serving(web).length === 2 && serving(web).every((one) => one.version === c1 && one.settings.MEMOBOT_OWNERS === "team@example.com"
    && !Object.hasOwn(one.settings, "MEMOBOT_GREETING")), "web serves c1 with the changed value and without the removed entry");
});

test("a service whose release failed is handed it again on the next Deploy, while every hosted service and link stays as it was", async () => {
  const { standIn, projectId, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  const links = linksHeld(standIn, first.record);
  // c2's instances of computers never get healthy: computers keeps c1 and the Deploy fails before web moves.
  standIn.faults.instancesUnhealthy = true;
  const failed = await run({ record: first.record, commit: "c2" });
  standIn.faults.instancesUnhealthy = false;
  assert.equal(failed.outcome, "failed");
  settle(standIn);
  const at = standIn.requests().length;
  const again = await run({ record: failed.record, commit: "c2" });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(writesAfter(standIn, at), [...handed(projectId, again.record, "computers"), ...handed(projectId, again.record, "web", { uploaded: false })],
    "computers handed c2 again and web its first c2, the one upload's: no hosted-service write, no link");
  assert.deepEqual([computers, web], [again.record.items["service.computers"].id, again.record.items["service.web"].id]);
  assert.deepEqual(linksHeld(standIn, again.record), links, "the same links (the same logins) through the failure and the Deploy after it");
});

/** Each write sent to the provider after `count` requests for one service: `[method, path, status]`. */
const writesTo = (standIn, count, serviceId) => requestsAfter(standIn, count).filter((request) => isWrite(request) && request.path.startsWith(`/v1/services/${serviceId}`))
  .map((request) => [request.method, request.path, request.status]);
/** A setup code as the newer framework takes one: at least 20 letters and digits. @param {string} [code] */
const longCode = (code) => /^[A-Za-z0-9]{20,}$/u.test(code ?? "");

test("a release that fails for a secret's value is put right by a Deploy with the value changed: its release brings the value, its instances start with it, and no instance of the version before ever does", async () => {
  const { standIn, projectId, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  const c1 = first.record.run.services.web.version;
  // c2's web refuses, as it boots, a setup code shorter than 20 letters and digits; c1's takes any.
  standIn.faults.instancesUnhealthy = (instance) => instance.serviceId === web && instance.version !== c1 && !longCode(instance.secrets.AUTH_LOCAL_SETUP_CODE);
  const failed = await run({ record: first.record, commit: "c2" });
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /^web: the release did not go live: A new instance never became healthy/u);
  settle(standIn);

  // The owner saves a long code in the Production Env and deploys the same commit: web is handed c2 again, its release
  // bringing the code; computers runs c2 already. Nothing goes to web ahead of its release or after it.
  const env = { ...ENV, AUTH_LOCAL_SETUP_CODE: "SetupCodeOfTwentyFour024" };
  const events = reports();
  const at = standIn.requests().length;
  const fixed = await run({ record: failed.record, commit: "c2", env, report: events.report });
  assert.equal(fixed.outcome, "live", fixed.message);
  assert.deepEqual(writesAfter(standIn, at), handed(projectId, fixed.record, "web", { uploaded: false }), "web takes the release computers runs: no upload");
  assert.deepEqual(fixed.steps.filter((step) => !step.startsWith("wait")), ["ensureDomain", "keepRelease computers", "releaseService web", "checkRefresh web"]);
  const words = events.events.filter((event) => event.kind === "step" && event.phase === "start" && event.service === "web").map((event) => event.words);
  assert.deepEqual(words, ["Handing App Service web the new release", "Reading how the update of web ended"]);
  const [release] = standIn.services.refreshes(web).slice(-1);
  assert.deepEqual([release.kind, release.state, release.target.secrets.AUTH_LOCAL_SETUP_CODE], ["release", "succeeded", env.AUTH_LOCAL_SETUP_CODE]);
  const instances = standIn.services.instances(web);
  assert.ok(instances.filter((one) => !one.removedReason).length === 2 && instances.filter((one) => !one.removedReason)
    .every((one) => one.version === fixed.record.run.services.web.version && one.secrets.AUTH_LOCAL_SETUP_CODE === env.AUTH_LOCAL_SETUP_CODE), "web serves c2 with the long code");
  assert.equal(instances.some((one) => one.version === c1 && one.secrets.AUTH_LOCAL_SETUP_CODE === env.AUTH_LOCAL_SETUP_CODE), false, "no instance of c1 ever ran with it");
  assert.notEqual(fixed.record.items["service.web"].settingsHash, failed.record.items["service.web"].settingsHash);

  // Nothing changed: no settings and no release, nothing but the lease.
  settle(standIn);
  const unchanged = standIn.requests().length;
  const again = await run({ record: fixed.record, commit: "c2", env });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(writesAfter(standIn, unchanged), []);
  // A new commit with the same settings: each service its release, bringing none.
  settle(standIn);
  const moved = standIn.requests().length;
  const third = await run({ record: again.record, commit: "c3", env });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(writesAfter(standIn, moved), [...handed(projectId, third.record, "computers"), ...handed(projectId, third.record, "web", { uploaded: false })]);
  assert.equal(computers, third.record.items["service.computers"].id);
  const broughtBy = (id) => requestsAfter(standIn, moved).filter((request) => request.path === `/v1/services/${id}/releases`)
    .flatMap((request) => Object.keys(request.body).filter((key) => ["settings", "secrets", "remove"].includes(key)));
  assert.deepEqual([broughtBy(computers), broughtBy(web)], [[], []], "a release that brings no settings sends none");
});

test("a new generated secret, which a new release requires and no release declared before, goes to each service with that release, which starts with it", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  // Every service's c2 requires MEMOBOT_SIGNING_KEY, which c1 doesn't declare: c2's release brings it.
  const stack = stackOf((lines) => lines.map((line) => (line.startsWith("- Generated secrets:") ? `${line} \`MEMOBOT_SIGNING_KEY\`` : line)));
  const env = { ...ENV, MEMOBOT_SIGNING_KEY: "signing-1" };
  const at = standIn.requests().length;
  const second = await run({ stack, record: first.record, commit: "c2", env });
  assert.equal(second.outcome, "live", second.message);
  for (const [service, id] of [["computers", computers], ["web", web]]) {
    assert.deepEqual(writesTo(standIn, at, id), [["POST", `/v1/services/${id}/releases`, 202]], service);
    const serving = standIn.services.instances(id).filter((one) => !one.removedReason);
    assert.ok(serving.length === 2 && serving.every((one) => one.version === second.record.run.services[service].version
      && one.secrets.MEMOBOT_SIGNING_KEY === "signing-1"), `${service} serves c2 with the new secret`);
  }
});

test("a setting a service requires that only another service's secret references give fails the Deploy before any change, naming the service that lacks it", async () => {
  const { adapter, run, record } = setup();
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const observed = await adapter.inventory();
  // computers requires Stripe's key, which the Production Env doesn't hold and the provider's references give web alone.
  const made = { ...releaseOf("c1", stack), port: adapter.servicePort };
  const { STRIPE_SECRET_KEY: _held, ...env } = made.env;
  const refs = [{ name: "STRIPE_SECRET_KEY", revision: "1" }];
  const settings = { ...made.settings, computers: { ...made.settings.computers, STRIPE_SECRET_KEY: { secret: true, required: true } } };
  const digests = Object.fromEntries(stack.needs.services.map((service) => [service.id,
    releaseDigest(adapter.serviceUpload(made.archive, made.declarations[service.id]), made.declarations[service.id])]));
  const next = (byService) => nextStep({ plan: first.plan, needs: stack.needs, record: first.record, observed, release: { ...made, env, settings, digests, secretRefs: refs, secretRefsByService: byService } });
  assert.deepEqual(next({ web: refs, computers: [] }), { kind: "failed", message: "computers requires STRIPE_SECRET_KEY, which the Production Env has no value for: "
    + "give it a value in the Production Env, then deploy to production." });
  assert.notEqual(next({ web: refs, computers: refs }).kind, "failed");
});

test("a setting a service requires that the Production Env has no value for fails the Deploy before any change, naming it", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const stack = stackOf((lines) => lines.map((line) => (line.startsWith("- Generated secrets:") ? `${line} \`MEMOBOT_SIGNING_KEY\`` : line)));
  const at = standIn.requests().length;
  const second = await run({ stack, record: first.record, commit: "c2" });
  assert.equal(second.outcome, "failed");
  assert.equal(second.message, "web requires MEMOBOT_SIGNING_KEY, which the Production Env has no value for: give it a value in the "
    + "Production Env, then deploy to production.");
  assert.deepEqual(writesAfter(standIn, at), [], "no write but the lease");
  // Its first Deploy alike: nothing is made.
  const fresh = setup();
  const before = fresh.standIn.requests().length;
  const none = await fresh.run({ stack, record: fresh.record, commit: "c1" });
  assert.deepEqual([none.outcome, none.message], ["failed", second.message]);
  assert.deepEqual(writesAfter(fresh.standIn, before), [], "nothing made");
});

test("a setting a service requires is held for it by a provider secret only where that secret goes to it: one the provider gives another service alone fails the Deploy, naming it", async () => {
  const { adapter, run, record } = setup();
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const observed = await adapter.inventory();
  // The Production Env holds the plain entries; the provider holds every secret, AUTH_LOCAL_SESSION_SECRET going to
  // computers alone.
  const made = releaseOf("c1", stack, { env: { MEMOBOT_OWNERS: "owner@example.com", MEMOBOT_MAX_COMPUTERS: "4" } });
  assert.equal(made.settings.web.AUTH_LOCAL_SESSION_SECRET?.required, true, "web requires it");
  const secretRefs = Object.keys(ENV).filter((name) => !["MEMOBOT_OWNERS", "MEMOBOT_MAX_COMPUTERS"].includes(name)).map((name) => ({ name, revision: "1" }));
  const next = (byService) => nextStep({
    plan: first.plan, needs: stack.needs, record: first.record, observed, release: { ...made, port: adapter.servicePort, secretRefs, secretRefsByService: byService }
  });
  const narrowed = next({ web: secretRefs.filter((ref) => ref.name !== "AUTH_LOCAL_SESSION_SECRET"), computers: secretRefs });
  assert.deepEqual(narrowed, { kind: "failed", message: "web requires AUTH_LOCAL_SESSION_SECRET, which the Production Env has no value for: give it a "
    + "value in the Production Env, then deploy to production." });
  // Given to web too, it is held.
  assert.notEqual(next({ web: secretRefs, computers: secretRefs }).kind, "failed");
});

test("a fixed value and a name new to its service go together with the release that needs the value", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const c1 = first.record.run.services.web.version;
  // c2's web refuses, as it boots, a setup code shorter than 20 letters and digits.
  standIn.faults.instancesUnhealthy = (instance) => instance.serviceId === web && instance.version !== c1 && !longCode(instance.secrets.AUTH_LOCAL_SETUP_CODE);
  const failed = await run({ record: first.record, commit: "c2" });
  assert.equal(failed.outcome, "failed", failed.message);
  settle(standIn);
  // The owner saves a long code and, in the same Deploy, a new Production Env entry, which no release declares: c2's
  // release brings both, and nothing follows it.
  const records = [...ENV_RECORDS, { key: "MEMOBOT_GREETING", secret: false }];
  const env = { ...ENV, AUTH_LOCAL_SETUP_CODE: "SetupCodeOfTwentyFour024", MEMOBOT_GREETING: "Hello" };
  const at = standIn.requests().length;
  const fixed = await run({ record: failed.record, commit: "c2", env, records });
  assert.equal(fixed.outcome, "live", fixed.message);
  assert.deepEqual(writesTo(standIn, at, web), [["POST", `/v1/services/${web}/releases`, 202]]);
  const serving = standIn.services.instances(web).filter((one) => !one.removedReason);
  assert.ok(serving.length === 2 && serving.every((one) => one.version === fixed.record.run.services.web.version
    && one.secrets.AUTH_LOCAL_SETUP_CODE === "SetupCodeOfTwentyFour024" && one.settings.MEMOBOT_GREETING === "Hello"), "web serves c2 with both");

  // The entry removed with the next commit: c3's release takes it out, and web serves without it.
  settle(standIn);
  const later = standIn.requests().length;
  const third = await run({ record: fixed.record, commit: "c3", env: { ...ENV, AUTH_LOCAL_SETUP_CODE: "SetupCodeOfTwentyFour024" } });
  assert.equal(third.outcome, "live", third.message);
  const [asked] = requestsAfter(standIn, later).filter((request) => request.path === `/v1/services/${web}/releases`);
  assert.deepEqual(asked.body.remove, ["MEMOBOT_GREETING"]);
  assert.ok(standIn.services.instances(web).filter((one) => !one.removedReason).every((one) => !Object.hasOwn(one.settings, "MEMOBOT_GREETING")), "web serves c3 without it");
  assert.equal(Object.hasOwn(standIn.services.service(web).settings, "MEMOBOT_GREETING"), false);
});

test("settings the version a service runs would refuse go live with its next release alone: no instance of that version ever starts with them", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const c1 = first.record.run.services.web.version;
  // c1's web refuses the new Stripe key as it boots; c2's takes it.
  standIn.faults.instancesUnhealthy = (instance) => instance.serviceId === web && instance.version === c1 && instance.secrets.STRIPE_SECRET_KEY === "sk_live_2";
  const env = { ...ENV, STRIPE_SECRET_KEY: "sk_live_2" };
  const refreshesBefore = standIn.services.refreshes(web).length;
  const at = standIn.requests().length;
  const second = await run({ record: first.record, commit: "c2", env });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(writesTo(standIn, at, web), [["POST", `/v1/services/${web}/releases`, 202]]);
  assert.deepEqual(standIn.services.refreshes(web).slice(refreshesBefore).map((one) => [one.kind, one.state]), [["release", "succeeded"]]);
  const instances = standIn.services.instances(web);
  assert.equal(instances.some((one) => one.version === c1 && one.secrets.STRIPE_SECRET_KEY === "sk_live_2"), false, "no instance of c1 ran with the new key");
  assert.ok(instances.filter((one) => !one.removedReason).every((one) => one.version === second.record.run.services.web.version && one.secrets.STRIPE_SECRET_KEY === "sk_live_2"),
    "web serves c2 with the new key");
});

test("a release that fails leaves its service's settings as they were: the version before serves with them, the record still names them, and the next Deploy brings the new ones again", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const c1 = first.record.run.services.web.version;
  // c2's web never gets healthy, whatever its settings.
  standIn.faults.instancesUnhealthy = (instance) => instance.serviceId === web && instance.version !== c1;
  const env = { ...ENV, STRIPE_SECRET_KEY: "sk_live_2", MEMOBOT_OWNERS: "owner@example.com,second@example.com" };
  const failed = await run({ record: first.record, commit: "c2", env });
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /^web: the release did not go live: A new instance never became healthy.* The version before \(\S+\) still serves, with its settings as they were\./u);
  settle(standIn);
  // The release's refresh brought them; failed, they never became web's.
  const [release] = standIn.services.refreshes(web).slice(-1);
  assert.deepEqual([release.kind, release.state, release.target.secrets.STRIPE_SECRET_KEY], ["release", "failed", "sk_live_2"]);
  const held = standIn.services.service(web);
  assert.deepEqual([held.version, held.secrets.STRIPE_SECRET_KEY, held.settings.MEMOBOT_OWNERS], [c1, "sk_test_1", "owner@example.com"], "web keeps the values it had");
  const instances = standIn.services.instances(web);
  assert.ok(instances.filter((one) => !one.removedReason).every((one) => one.version === c1 && one.secrets.STRIPE_SECRET_KEY === "sk_test_1"), "c1 serves with them");
  assert.equal(instances.some((one) => one.version === c1 && one.secrets.STRIPE_SECRET_KEY === "sk_live_2"), false, "no instance of c1 ever ran with the new key");
  assert.deepEqual(
    [failed.record.items["service.web"].settingsHash, failed.record.items["service.web"].settingNames],
    [first.record.items["service.web"].settingsHash, first.record.items["service.web"].settingNames],
    "the record still names the settings web holds"
  );

  // Put right, the next Deploy brings them again with the release.
  standIn.faults.instancesUnhealthy = false;
  const at = standIn.requests().length;
  const again = await run({ record: failed.record, commit: "c2", env });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(writesTo(standIn, at, web), [["POST", `/v1/services/${web}/releases`, 202]]);
  assert.deepEqual([standIn.services.service(web).secrets.STRIPE_SECRET_KEY, standIn.services.service(web).settings.MEMOBOT_OWNERS], ["sk_live_2", env.MEMOBOT_OWNERS]);
  assert.notEqual(again.record.items["service.web"].settingsHash, first.record.items["service.web"].settingsHash);
});

/**
 * A Deploy of c2 with a new Stripe key that the editor stops at its first pause once web's release, bringing the key,
 * was handed: `{ kept }`, the record as it last kept it.
 */
async function stoppedWhileBringing({ run, standIn }, first, env) {
  let kept = null;
  const stopped = await run({
    record: first.record, commit: "c2", env,
    save: (one) => {
      kept = structuredClone(one);
      return one;
    },
    pause: () => {
      if (kept?.run.services.web?.bringing) throw new Error("the editor stopped");
      standIn.advance();
    }
  }).catch((error) => error);
  assert.equal(stopped.message, "the editor stopped");
  assert.equal(kept.items["service.web"].settingsHash, first.record.items["service.web"].settingsHash, "the record names the settings web holds until its release succeeds");
  return { kept };
}

test("a Deploy that stopped while a release that brought settings ran, that release then succeeding, is resumed by the next, which counts them as given: nothing goes to web again", async () => {
  const parts = setup();
  const { standIn, run, record } = parts;
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const env = { ...ENV, STRIPE_SECRET_KEY: "sk_live_2" };
  const { kept } = await stoppedWhileBringing(parts, first, env);
  settle(standIn);
  assert.equal(standIn.services.refreshes(web).at(-1).state, "succeeded");

  const events = reports();
  const at = standIn.requests().length;
  const resumed = await run({ record: kept, commit: "c2", env, report: events.report });
  assert.equal(resumed.outcome, "live", resumed.message);
  const settled = events.events.filter((event) => event.step === "settleRefresh" && event.phase === "done" && event.service === "web");
  assert.deepEqual(settled.map((event) => event.message), ["It is succeeded."]);
  assert.deepEqual(writesTo(standIn, at, web), [], "web's release and its settings stand");
  assert.notEqual(resumed.record.items["service.web"].settingsHash, first.record.items["service.web"].settingsHash);
  assert.equal(standIn.services.service(web).secrets.STRIPE_SECRET_KEY, "sk_live_2");
});

test("a Deploy that stopped while a release that brought settings ran, that release then failing, is resumed by the next, which brings them again with the release", async () => {
  const parts = setup();
  const { standIn, run, record } = parts;
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const c1 = first.record.run.services.web.version;
  standIn.faults.instancesUnhealthy = (instance) => instance.serviceId === web && instance.version !== c1;
  const env = { ...ENV, STRIPE_SECRET_KEY: "sk_live_2" };
  const { kept } = await stoppedWhileBringing(parts, first, env);
  settle(standIn);
  assert.equal(standIn.services.refreshes(web).at(-1).state, "failed");
  assert.equal(standIn.services.service(web).secrets.STRIPE_SECRET_KEY, "sk_test_1", "web keeps the key it had");

  standIn.faults.instancesUnhealthy = false;
  const events = reports();
  const at = standIn.requests().length;
  const resumed = await run({ record: kept, commit: "c2", env, report: events.report });
  assert.equal(resumed.outcome, "live", resumed.message);
  const settled = events.events.filter((event) => event.step === "settleRefresh" && event.phase === "done" && event.service === "web");
  assert.deepEqual(settled.map((event) => event.message),
    ["It failed: A new instance never became healthy; the previous version kept serving. This Deploy hands web its release and its settings again."]);
  assert.deepEqual(writesTo(standIn, at, web), [["POST", `/v1/services/${web}/releases`, 202]]);
  const serving = standIn.services.instances(web).filter((one) => !one.removedReason);
  assert.ok(serving.length === 2 && serving.every((one) => one.version === resumed.record.run.services.web.version && one.secrets.STRIPE_SECRET_KEY === "sk_live_2"),
    "web serves c2 with the new key");
});

test("a Deploy resumed while a release that brought settings still runs hands it again with them, so a failure of the first leaves none of them behind and no instance of the version before starts with them", async () => {
  const parts = setup();
  const { standIn, run, record } = parts;
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const c1 = first.record.run.services.web.version;
  const env = { ...ENV, STRIPE_SECRET_KEY: "sk_live_2" };
  const { kept } = await stoppedWhileBringing(parts, first, env);
  // The next Deploy starts at once, while that release still runs; its instances then never get healthy.
  const stoppedRefresh = kept.run.services.web.refreshId;
  assert.ok(["queued", "building", "rolling"].includes(standIn.services.refreshes(web).at(-1).state));
  standIn.faults.instancesUnhealthy = (instance) => instance.refreshId === stoppedRefresh;
  const at = standIn.requests().length;
  const resumed = await run({ record: kept, commit: "c2", env });
  assert.equal(resumed.outcome, "live", resumed.message);
  assert.deepEqual(writesTo(standIn, at, web), [["POST", `/v1/services/${web}/releases`, 202]]);
  assert.deepEqual(standIn.services.refreshes(web).slice(-2).map((one) => [one.kind, one.state]), [["release", "failed"], ["release", "succeeded"]]);
  const instances = standIn.services.instances(web);
  assert.equal(instances.some((one) => one.version === c1 && one.secrets.STRIPE_SECRET_KEY === "sk_live_2"), false, "no instance of c1 ran with the new key");
  const serving = instances.filter((one) => !one.removedReason);
  assert.ok(serving.length === 2 && serving.every((one) => one.version === resumed.record.run.services.web.version && one.secrets.STRIPE_SECRET_KEY === "sk_live_2"),
    "web serves c2 with the new key");
  assert.notEqual(resumed.record.items["service.web"].settingsHash, first.record.items["service.web"].settingsHash);
});

/** What a Deploy's reports said: its steps' messages, and the end's migrations. */
function reports() {
  const events = [];
  return { events, report: (event) => events.push(event), said: () => events.filter((event) => event.message).map((event) => event.message),
    migrations: () => events.find((event) => event.kind === "end")?.migrations };
}

/** Each refresh of the two services that asked for a task: `[service, refresh kind, task, how it ended]`, as its steps say. */
const tasksRan = (standIn, record) => ["computers", "web"].flatMap((service) => standIn.services.refreshes(record.items[`service.${service}`].id)
  .filter((refresh) => refresh.task).map((refresh) => [service, refresh.kind, refresh.task,
    refresh.steps.some((step) => step.step === "task_succeeded") ? "succeeded" : refresh.steps.some((step) => step.step === "task_failed") ? "failed" : "not run"]));
/** The instance a refresh ran its task on. @param {any} refresh */
const taskInstanceOf = (refresh) => refresh.steps.find((step) => step.step === "task_started")?.instanceId;

/**
 * The app's database as knex migrates it (its validateMigrationList), as the production Deploy of 23 Nov met it. Each
 * release of an app holds its commit's migrations and those before (its code: the order the app's releases were
 * made). An instance whose serve script migrates as it starts (its release declares no migrate task) refuses to start
 * on a database holding a migration its code lacks, and otherwise migrates it to its code; a release's migrate task
 * migrates it to its release's code. Set as the stand-in's `instancesUnhealthy`, it judges each instance as it starts
 * and keeps those that refused (`refused`).
 */
function knexDatabase({ standIn, projectId }) {
  let migrated = 0;
  const refused = [];
  const codeOf = (app, version) => {
    const releases = standIn.releases(projectId, app);
    const index = releases.findIndex((one) => one.version === version);
    return { code: index + 1, migratesAsItStarts: !releases[index]?.declaration.tasks?.migrate };
  };
  const tasksMigrated = () => standIn.services.all().flatMap((service) => standIn.services.refreshes(service.id)
    .filter((refresh) => refresh.steps.some((step) => step.step === "task_succeeded")).map((refresh) => codeOf(service.app, refresh.toVersion).code));
  standIn.faults.instancesUnhealthy = (instance) => {
    migrated = Math.max(migrated, ...tasksMigrated());
    const { code, migratesAsItStarts } = codeOf(standIn.services.service(instance.serviceId).app, instance.version);
    if (!migratesAsItStarts) return false;
    if (migrated > code) {
      if (!refused.includes(instance.id)) refused.push(instance.id);
      return true;
    }
    migrated = code;
    return false;
  };
  return { refused, migrated: () => Math.max(migrated, ...tasksMigrated()) };
}
test("a two-service Deploy hands each service its release with its new settings, so no instance of the version before ever starts, before or after the migrations ran (production Deploys, 23 Nov)", async () => {
  const { standIn, projectId, run, record } = setup();
  const database = knexDatabase({ standIn, projectId });
  const first = await run({ record, commit: "c1", migratesAsItStarts: true });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  const startedBefore = new Set([web, computers].flatMap((id) => standIn.services.instances(id).map((one) => one.id)));
  // c2 brings migrations c1 lacks, and the generated session secret, which both services take, a new value. On 23 Nov
  // that value went to each service ahead of its release: web's instances of the version before restarted with it
  // once computers' release had migrated the database, migrated as they started, and knex refused them.
  const env = { ...ENV, AUTH_LOCAL_SESSION_SECRET: "session-2" };
  const at = standIn.requests().length;
  const second = await run({ record: first.record, commit: "c2", env });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(writesAfter(standIn, at), [...handed(projectId, second.record, "computers"), ...handed(projectId, second.record, "web", { uploaded: false })]);
  assert.deepEqual(database.refused, [], "no instance refused the migrated database");
  assert.equal(database.migrated(), 2);
  for (const [service, id] of [["computers", computers], ["web", web]]) {
    const started = standIn.services.instances(id).filter((one) => !startedBefore.has(one.id));
    assert.ok(started.length === 2 && started.every((one) => one.version === second.record.run.services[service].version && one.secrets.AUTH_LOCAL_SESSION_SECRET === "session-2"),
      `${service}: every instance this Deploy started runs c2, with the new secret`);
    assert.deepEqual(standIn.services.refreshes(id).slice(-1).map((one) => [one.kind, one.state]), [["release", "succeeded"]]);
    assert.equal(standIn.services.refreshes(id).some((one) => one.kind === "settings"), false, `${service}: no settings refresh`);
  }
  // The migrations ran once, as the first release's task (computers'), with the new settings, before any instance of c2.
  assert.deepEqual(tasksRan(standIn, second.record), [["computers", "release", "migrate", "succeeded"]]);
  assert.equal(standIn.services.taskInstances(computers).at(-1).secrets.AUTH_LOCAL_SESSION_SECRET, "session-2");
});

/** The two-service Stack with computers reaching web too, so each reaches the other. */
const eachReachesTheOther = () => stackOf((lines) => lines.flatMap((line) => (line === "- Reached: `each instance`"
  ? [line, "- Reaches: `web` as `MEMOBOT_WEB_URL`"] : [line])));
/** The two-service Stack with computers, the internal service, reaching web, the public one, and web reaching nothing. */
const internalReachesPublic = () => stackOf((lines) => lines.filter((line) => !line.startsWith("- Reaches: `computers`"))
  .flatMap((line) => (line === "- Reached: `each instance`" ? [line, "- Reaches: `web` as `MEMOBOT_WEB_URL`"] : [line])));
const WEB_ADDRESS = /^http:\/\/\S+:\d+$/u;

test("each service of a Deploy that hands both a release, each reaching the other, replaces its machines once: its release brings its settings, and none follow in a settings refresh", async () => {
  const { standIn, projectId, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const { items } = first.record;
  const ids = { computers: items["service.computers"].id, web: items["service.web"].id };
  const kindsAfter = (counts) => Object.fromEntries(Object.entries(ids).map(([service, id]) => [service,
    standIn.services.refreshes(id).slice(counts[service]).map((one) => [one.kind, one.state])]));
  const countsNow = () => Object.fromEntries(Object.entries(ids).map(([service, id]) => [service, standIn.services.refreshes(id).length]));
  // computers now reaches web too, a setting new to it, and the code is new: each is handed its release once, computers'
  // with web's address, which web's own release doesn't move.
  let [at, counts] = [standIn.requests().length, countsNow()];
  const second = await run({ stack: eachReachesTheOther(), record: first.record, commit: "c2" });
  assert.equal(second.outcome, "live", second.message);
  // computers' connection to web is opened before the release that reaches web: a change that starts no refresh.
  assert.deepEqual(writesAfter(standIn, at), [["PATCH", `/v1/services/${ids.computers}`], ...handed(projectId, second.record, "computers"),
    ...handed(projectId, second.record, "web", { uploaded: false })]);
  assert.deepEqual(kindsAfter(counts), { computers: [["release", "succeeded"]], web: [["release", "succeeded"]] });
  settle(standIn);
  const serving = (id) => standIn.services.instances(id).filter((one) => !one.removedReason);
  assert.ok(serving(ids.computers).every((one) => WEB_ADDRESS.test(one.settings.MEMOBOT_WEB_URL ?? "")), "computers' instances have web's address");
  // A new commit alone: each is handed its release, nothing else.
  [at, counts] = [standIn.requests().length, countsNow()];
  const third = await run({ stack: eachReachesTheOther(), record: second.record, commit: "c3" });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(writesAfter(standIn, at), [...handed(projectId, third.record, "computers"), ...handed(projectId, third.record, "web", { uploaded: false })]);
  assert.deepEqual(kindsAfter(counts), { computers: [["release", "succeeded"]], web: [["release", "succeeded"]] });
});

test("a first Deploy whose internal service reaches the public one makes the public one first, then the internal one with its address: one refresh each", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ stack: internalReachesPublic(), record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  assert.deepEqual(first.steps.filter((step) => step.startsWith("createService")), ["createService web", "createService computers"]);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  assert.deepEqual([web, computers].map((id) => standIn.services.refreshes(id).map((one) => [one.kind, one.state])),
    [[["create", "succeeded"]], [["create", "succeeded"]]]);
  settle(standIn);
  assert.ok(standIn.services.instances(computers).filter((one) => !one.removedReason).every((one) => WEB_ADDRESS.test(one.settings.MEMOBOT_WEB_URL ?? "")));
});

test("a first Deploy of two services that reach each other, neither made yet, fails at once in words, making no App Service; with one Reaches line out it goes live, and with it back each is handed its release once", async () => {
  const { standIn, projectId, run, record } = setup();
  const failed = await run({ stack: eachReachesTheOther(), record, commit: "c1" });
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.message, "computers reaches web, which can't start before computers does, and neither runs yet: take one of their "
    + "Reaches lines out of genesis/stack.md until both run, then deploy to production.");
  assert.equal(failed.steps.some((step) => step.startsWith("createService")), false);
  assert.deepEqual(standIn.services.all().filter((one) => one.state !== "deleted"), [], "no App Service made");
  const first = await run({ record: failed.record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const at = standIn.requests().length;
  const second = await run({ stack: eachReachesTheOther(), record: first.record, commit: "c2" });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(writesAfter(standIn, at).filter(([method]) => method !== "PATCH"),
    [...handed(projectId, second.record, "computers"), ...handed(projectId, second.record, "web", { uploaded: false })]);
});

test("a record an editor before setting names kept (no names; a hash a failed settings refresh dropped) gets each service's settings with its release, then once more in a settings refresh, which a Deploy after it never repeats", async () => {
  const { standIn, projectId, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  // As the editor before 7f3529167 kept it: a settings hash without the names, dropped where a settings refresh failed
  // (production Deploys of 23 Nov).
  const old = structuredClone(first.record);
  for (const service of ["computers", "web"]) {
    delete old.items[`service.${service}`].settingNames;
    delete old.items[`service.${service}`].settingsHash;
  }
  const { items } = first.record;
  const put = (service) => ["PUT", `/v1/services/${items[`service.${service}`].id}/settings`];
  let at = standIn.requests().length;
  const second = await run({ record: old, commit: "c2" });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(writesAfter(standIn, at), [...handed(projectId, second.record, "computers"), ...handed(projectId, second.record, "web", { uploaded: false }),
    put("computers"), put("web")], "computers' release, web's, then computers' settings and web's: the names no longer given go");
  settle(standIn);
  at = standIn.requests().length;
  const third = await run({ record: second.record, commit: "c3" });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(writesAfter(standIn, at), [...handed(projectId, third.record, "computers"), ...handed(projectId, third.record, "web", { uploaded: false })],
    "each service's release alone");
});

test("a Deploy stopped once its migrations ran is resumed with new settings: web's release brings them, and no instance of the version before starts on the migrated database", async () => {
  const { standIn, projectId, run, record } = setup();
  const database = knexDatabase({ standIn, projectId });
  const first = await run({ record, commit: "c1", migratesAsItStarts: true });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  // The Deploy of c2 stops once it kept how computers' release, and its migrations, ran, before it hands web its
  // release (the step after follows at once: no pause between them).
  let kept = null;
  const stopped = await run({
    record: first.record, commit: "c2",
    save: (one) => {
      kept = structuredClone(one);
      if (kept.run.services.computers?.version && !kept.run.services.computers.refreshId) throw new TypeError("the editor stopped");
      return one;
    }
  }).catch((error) => error);
  assert.equal(stopped.message, "the editor stopped");
  assert.equal(database.migrated(), 2, "c2's migrations ran");
  settle(standIn);
  const startedBefore = new Set(standIn.services.instances(web).map((one) => one.id));
  // The owner changes a value web takes and deploys again: web's c2 release brings it.
  const env = { ...ENV, MEMOBOT_OWNERS: "owner@example.com,second@example.com" };
  const told = reports();
  const resumed = await run({ record: kept, commit: "c2", env, report: told.report });
  assert.equal(resumed.outcome, "live", resumed.message);
  assert.deepEqual(database.refused, [], "no instance of c1 started on c2's database");
  assert.equal(standIn.services.refreshes(web).some((one) => one.kind === "settings"), false, "no settings refresh of c1");
  const started = standIn.services.instances(web).filter((one) => !startedBefore.has(one.id));
  assert.ok(started.length === 2 && started.every((one) => one.version === resumed.record.run.services.web.version && one.settings.MEMOBOT_OWNERS === env.MEMOBOT_OWNERS),
    "every instance of web started runs c2, with the new value");
  assert.equal(told.migrations(), "skipped", "the migrations the stopped run ran are not run again");
});

test("the migrations run once per Deploy as the first release's task, before any of its instances, never as instances start", async () => {
  const { standIn, run, record } = setup();
  const first = reports();
  const made = await run({ record, commit: "c1", report: first.report });
  assert.equal(made.outcome, "live", made.message);
  // The first Deploy: once, by the first service made, its database linked by then; neither serve script migrates.
  assert.deepEqual(tasksRan(standIn, made.record), [["computers", "create", "migrate", "succeeded"]]);
  const computers = made.record.items["service.computers"].id;
  const [refresh] = standIn.services.refreshes(computers);
  const ranOn = standIn.services.taskInstances(computers).find((one) => one.id === taskInstanceOf(refresh));
  assert.ok(namesOf(ranOn, "V64_DATABASE.").length > 0 && given(ranOn, DATABASE_NAMES), "the task ran with the database's settings");
  const stepsOf = refresh.steps.map((step) => step.step);
  assert.ok(stepsOf.indexOf("task_succeeded") < stepsOf.indexOf("instance_started"), "the task finished before any instance started");
  assert.equal(first.migrations(), "ran");
  assert.ok(first.said().includes(`The migrations ran once. Their output is in the logs of ${ranOn.id}.`), first.said().join(" | "));
  // One task for both services, of their one app, which runs the service's own migrate script (by its V64_SERVICE).
  for (const service of ["computers", "web"]) {
    const declaration = releaseOf("c1", stackOf()).declarations[service];
    assert.equal(declaration.tasks.migrate.command, "bash vibe64-app/migrate.sh", "mobilynet runs it as the app's login");
  }
  assert.deepEqual(made.record.migrated.map((one) => one.release), ["c1"]);

  // Unchanged code: no release, no migrations, the database untouched.
  settle(standIn);
  const same = reports();
  const kept = await run({ record: made.record, commit: "c1", report: same.report });
  assert.equal(kept.outcome, "live", kept.message);
  assert.deepEqual(tasksRan(standIn, kept.record).length, 1);
  assert.equal(same.migrations(), "skipped");

  // One service's packages changed and the code didn't: the two services' build changed, so each is handed its one
  // release, with no migrations.
  settle(standIn);
  const changed = stackOf((lines) => lines.map((line) => (line.startsWith("- Packages: `tint2`") ? `${line} \`htop\`` : line)));
  const packages = reports();
  const repacked = await run({ stack: changed, record: kept.record, commit: "c1", report: packages.report });
  assert.equal(repacked.outcome, "live", repacked.message);
  assert.deepEqual(repacked.steps.filter((step) => !step.startsWith("wait")),
    ["ensureDomain", "releaseService computers", "checkRefresh computers", "releaseService web", "checkRefresh web"]);
  assert.deepEqual(tasksRan(standIn, repacked.record).length, 1, "no task with it");
  assert.ok(packages.said().includes("Migrations skipped: the database already ran this code's migrations."), packages.said().join(" | "));
  assert.equal(packages.migrations(), "skipped");

  // New code: once again, with the first release handed (computers'), never with web's.
  settle(standIn);
  const next = reports();
  const moved = await run({ stack: changed, record: repacked.record, commit: "c2", report: next.report });
  assert.equal(moved.outcome, "live", moved.message);
  assert.deepEqual(tasksRan(standIn, moved.record), [["computers", "create", "migrate", "succeeded"], ["computers", "release", "migrate", "succeeded"]]);
  assert.equal(next.migrations(), "ran");
  assert.deepEqual(moved.record.migrated.map((one) => one.release), ["c2", "c1"]);

  // An earlier version deployed again: its migrations ran before, so none run, and the log says it runs on c2's schema.
  settle(standIn);
  const back = reports();
  const returned = await run({ stack: changed, record: moved.record, commit: "c1", report: back.report });
  assert.equal(returned.outcome, "live", returned.message);
  assert.equal(tasksRan(standIn, returned.record).length, 2, "no task with c1 again");
  assert.ok(back.said().includes("Migrations skipped: the database already ran this code's migrations, and those of a later release (c2), so this "
    + "code runs on the later schema: deploying an earlier version returns its code, never its schema."), back.said().join(" | "));
  assert.equal(back.migrations(), "skipped");
  assert.deepEqual(returned.record.migrated.map((one) => one.release), ["c2", "c1"]);
});

test("migrations that fail stop the Deploy before any instance of the new release starts, the version before serving, their output in their instance's logs; the next Deploy runs them again", async () => {
  const { standIn, client, run, record } = setup();
  const made = await run({ record, commit: "c1" });
  assert.equal(made.outcome, "live", made.message);
  settle(standIn);
  const computers = made.record.items["service.computers"].id;
  const before = standIn.services.instances(computers).filter((one) => !one.removedReason).map((one) => one.id);
  standIn.faults.releaseTaskFails = { outcome: "failed", output: ["Running 20261119_add_column", "error: column \"x\" already exists"] };
  const told = reports();
  const failed = await run({ record: made.record, commit: "c2", report: told.report });
  standIn.faults.releaseTaskFails = false;
  assert.equal(failed.outcome, "failed");
  const release = standIn.services.refreshes(computers).at(-1);
  const ranOn = taskInstanceOf(release);
  assert.equal(failed.message, `computers: the migrations failed, so no instance of the new release started: The release task migrate exited with an `
    + `error; nothing rolled out. Its output: GET /v1/services/${computers}/logs?only=${ranOn}. The version before (${release.fromVersion}) still serves.`);
  assert.deepEqual([release.kind, release.state, release.error.code], ["release", "failed", "release_task_failed"]);
  assert.deepEqual(standIn.services.instances(computers).filter((one) => one.refreshId === release.id), [], "no instance of c2 started");
  assert.deepEqual(standIn.services.instances(computers).filter((one) => !one.removedReason).map((one) => one.id), before, "c1 serves on");
  assert.ok(told.said().includes(`The migrations failed: they exited with an error. Their output is in the logs of ${ranOn}.`), told.said().join(" | "));
  // Their output is the task's instance's logs, read as mobilynet's are.
  await client.readServiceLogs(computers, { only: [ranOn] });
  standIn.advance();
  const logs = await client.readServiceLogs(computers, { only: [ranOn] });
  assert.deepEqual(logs.lines.map((line) => [line.unit, line.text, line.error]), [
    ["start", "Running 20261119_add_column", false], ["start", "error: column \"x\" already exists", true]
  ]);
  assert.equal(told.migrations(), "failed");
  assert.deepEqual(failed.record.migrated.map((one) => one.release), ["c1"], "the database still ran c1's migrations alone");
  assert.equal(standIn.services.refreshes(failed.record.items["service.web"].id).length, 1, "web was never handed c2");

  settle(standIn);
  const again = await run({ record: failed.record, commit: "c2" });
  assert.equal(again.outcome, "live", again.message);
  assert.deepEqual(tasksRan(standIn, again.record).map(([, kind, , state]) => `${kind} ${state}`), ["create succeeded", "release failed", "release succeeded"]);
});

test("a release that fails after its migrations ran says the version before serves on the migrated database, and the next Deploy doesn't run them again", async () => {
  const { standIn, run, record } = setup();
  const made = await run({ record, commit: "c1" });
  assert.equal(made.outcome, "live", made.message);
  settle(standIn);
  standIn.faults.instancesUnhealthy = true;
  const failed = await run({ record: made.record, commit: "c2" });
  standIn.faults.instancesUnhealthy = false;
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /The version before \(\S+\) still serves\. Its migrations ran, so the version before serves on the migrated database: an app's migrations must work with the version before them \(add first, remove in a later release\)\.$/u);
  assert.deepEqual(failed.record.migrated.map((one) => one.release), ["c2", "c1"]);
  settle(standIn);
  const told = reports();
  const again = await run({ record: failed.record, commit: "c2", report: told.report });
  assert.equal(again.outcome, "live", again.message);
  assert.equal(tasksRan(standIn, again.record).length, 2, "c1's and c2's, once each");
  assert.equal(told.migrations(), "skipped");
});

test("migrations a stopped Deploy asked for and mobilynet then ran are kept by the next Deploy, which doesn't run them again", async () => {
  const { standIn, run, record } = setup();
  const made = await run({ record, commit: "c1" });
  assert.equal(made.outcome, "live", made.message);
  settle(standIn);
  // The Deploy of c2 stops in its wait once computers' release, and its migrations, are asked for.
  let kept = null;
  const stopped = await run({
    record: made.record, commit: "c2",
    save: (one) => {
      kept = structuredClone(one);
      return one;
    },
    pause: () => {
      if (kept?.run.services.computers?.migrating) throw new TypeError("mobilynet did not answer: fetch failed");
      standIn.advance();
    }
  }).catch((error) => error);
  assert.equal(stopped.message, "mobilynet did not answer: fetch failed");
  assert.deepEqual(kept.migrated.map((one) => one.release), ["c1"]);
  settle(standIn);
  const told = reports();
  const resumed = await run({ record: kept, commit: "c2", report: told.report });
  assert.equal(resumed.outcome, "live", resumed.message);
  assert.deepEqual(resumed.record.migrated.map((one) => one.release), ["c2", "c1"]);
  assert.deepEqual(tasksRan(standIn, resumed.record), [["computers", "create", "migrate", "succeeded"], ["computers", "release", "migrate", "succeeded"]]);
  assert.ok(told.said().includes("Migrations skipped: the database already ran this code's migrations."), told.said().join(" | "));
});

test("a release rolls to the count the service runs: set to 4, a release that fails leaves the version before on 4, and the next starts 4; no Deploy asks mobilynet for a count", async () => {
  const { standIn, adapter, run, record } = setup();
  standIn.setQuota(standIn.projectId, { vcpus: 200, memoryGib: 400 });
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const computers = first.record.items["service.computers"].id;
  const releaseRefresh = () => standIn.services.refreshes(computers).filter((one) => one.kind === "release").at(-1);
  const startedBy = (refresh) => standIn.services.instances(computers).filter((one) => one.refreshId === refresh.id).length;
  const serving = () => standIn.services.instances(computers).filter((one) => !one.removedReason).length;
  await setInstances(adapter, first.record, stack.needs, { service: "computers", instances: 4 });
  settle(standIn);
  const at = standIn.requests().length;

  // Its next release fails (instance_never_healthy): computers serves c1 on four instances.
  standIn.faults.instancesUnhealthy = true;
  const broken = await run({ stack, record: first.record, commit: "c2" });
  assert.equal(broken.outcome, "failed");
  assert.match(broken.message, /^computers: the release did not go live: A new instance never became healthy/u);
  standIn.faults.instancesUnhealthy = false;
  settle(standIn);
  assert.deepEqual(standIn.services.service(computers).instances, { wanted: 4, running: 4, inRotation: 4, healthy: 4 });

  // The next release starts the four, and no instance starts on the version it leaves.
  const startedBefore = standIn.services.instances(computers).length;
  const fixed = await run({ stack, record: broken.record, commit: "c3" });
  assert.equal(fixed.outcome, "live", fixed.message);
  settle(standIn);
  assert.equal(startedBy(releaseRefresh()), 4);
  assert.equal(standIn.services.instances(computers).length - startedBefore, 4, "no instance started beside the release's own");
  assert.equal(serving(), 4);
  assert.deepEqual(requestsAfter(standIn, at).filter((request) => request.method === "PATCH" && request.path === `/v1/services/${computers}`), [], "no Deploy set a count");
  assert.deepEqual([fixed.plan.choices.services.computers, fixed.record.choices.services.computers], [{ size: "a-8", instances: 4 }, { size: "a-8" }]);
});

test("take offline returns once the provider removed the services, or names those it is still removing, the record kept without them", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const adapter = setupAdapterOf(standIn);
  let kept = null;
  const slow = await takeOffline(adapter, first.record, { save: (next) => (kept = next), pause: () => {}, maxReads: 3 }).catch((error) => error);
  assert.equal(slow.code, "production_deploy_offline_unfinished");
  assert.equal(slow.message, "web and computers are still being removed at mobilynet; they take no new requests, and it finishes removing them by itself.");
  assert.deepEqual(slow.details, { removing: ["web", "computers"] });
  assert.deepEqual(Object.keys(kept.items).sort(), ["resource.database", "resource.files"]);
  // Asked again once mobilynet moved on, nothing is left to delete or wait for.
  settle(standIn);
  for (const name of ["web", "computers"]) assert.equal(standIn.services.service(first.record.items[`service.${name}`].id).state, "deleted");
  assert.deepEqual(await takeOffline(adapter, kept, { pause: () => assert.fail("nothing to wait for") }), kept);
});

test("a Deploy after Take offline answers at the same DNS target: the domain's route is kept through Take offline, its name the same, and the new web takes it", async () => {
  const { standIn, adapter, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  standIn.verifyDomain(DOMAIN);
  const [route] = standIn.routes();
  const before = await adapter.domainRecords(DOMAIN);
  assert.deepEqual([before.target, before.live, before.records], [route.target, true, [{ name: `${DOMAIN}.`, type: "CNAME", data: `${route.target}.` }]]);

  const offline = await takeOffline(adapter, first.record, { pause: () => standIn.advance() });
  const during = await adapter.domainRecords(DOMAIN);
  assert.deepEqual([during.target, during.live, during.waitingFor, during.records], [route.target, false, "target", before.records]);

  const again = await run({ record: offline, commit: "c1" });
  assert.equal(again.outcome, "live", again.message);
  const web = again.record.items["service.web"].id;
  assert.notEqual(web, first.record.items["service.web"].id, "a new App Service");
  assert.deepEqual(standIn.routes().map((one) => [one.id, one.serviceId, one.target, one.live]), [[route.id, web, route.target, true]]);
  assert.deepEqual(await adapter.domainRecords(DOMAIN), before);
});

test("a renamed public service is made with no route, takes the domain's route once healthy, then the old one goes: the same DNS target, never a name_taken", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  standIn.verifyDomain(DOMAIN);
  const [route] = standIn.routes();
  const renamed = stackOf((lines) => lines.map((line) => line.replace("### Service `web`", "### Service `site`")));
  const records = ENV_RECORDS.map((one) => ({ ...one, services: (one.services ?? ["web"]).map((name) => (name === "web" ? "site" : name)) }));
  const before = standIn.requests().length;
  const done = [];
  const dark = [];
  let healthyAtTake = null;
  const report = (event) => {
    if (event.kind === "step" && event.phase === "done") done.push(`${event.step} ${event.service}`);
    if (event.kind === "step" && event.phase === "start" && event.step === "takeDomain") {
      healthyAtTake = standIn.services.all().find((one) => one.name === "memobot-site").instances.healthy;
    }
    // The address serves at every step: its one route live, sending to web, then to site.
    if (!standIn.routes().every((one) => one.live)) dark.push(event.words);
  };
  const second = await run({ stack: renamed, record: first.record, commit: "c1", records, report });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(dark, []);
  assert.equal(healthyAtTake, 2, "the domain moves once site's two instances are healthy");
  const site = second.record.items["service.site"].id;
  assert.equal(second.record.items["service.web"], undefined);
  assert.deepEqual(done.filter((one) => /^(createService site|takeDomain site|deleteService web)$/u.test(one)), ["createService site", "takeDomain site", "deleteService web"]);
  const asked = standIn.requests().slice(before);
  const made = asked.find((request) => request.method === "POST" && request.path.endsWith("/services") && request.body?.name === "memobot-site");
  assert.deepEqual(made.body.routes, [], "made with no route while web holds the domain");
  const take = asked.find((request) => request.method === "PATCH" && request.path === `/v1/services/${site}`);
  assert.deepEqual(take.body, { routes: [{ host: DOMAIN, tls: "edge", take: true }] });
  const healthyAt = asked.findIndex((request) => request === take);
  assert.ok(healthyAt < asked.findIndex((request) => request.method === "DELETE" && request.path === `/v1/services/${first.record.items["service.web"].id}`));
  assert.deepEqual(standIn.routes().map((one) => [one.id, one.serviceId, one.target, one.live]), [[route.id, site, route.target, true]]);
});

test("the domain step waits for the public service to serve its release, fails with its failure, and moves the domain only from a service the record holds", () => {
  const service = { id: "site" };
  const thing = { id: "svc_site", hosts: [] };
  const step = (more) => domainStep({ service, thing, domain: DOMAIN, holder: null, serving: true, failure: null, ...more });
  assert.equal(step({ thing: { ...thing, hosts: [DOMAIN] } }), null, "it has the domain");
  assert.equal(step({ thing: { id: "svc_site" } }), null, "an adapter that lists no hosts");
  assert.deepEqual(step({ serving: false }), { kind: "wait", words: `Waiting for site to be healthy before it takes ${DOMAIN}` });
  assert.deepEqual(step({ serving: false, failure: "site: it never got healthy" }), { kind: "failed", message: "site: it never got healthy" });
  assert.deepEqual(step({ holder: { name: "web" } }), { kind: "takeDomain", service: "site", id: "svc_site", domain: DOMAIN, from: "web" });
  assert.deepEqual(step({}), { kind: "takeDomain", service: "site", id: "svc_site", domain: DOMAIN });
  const record = { items: { "service.web": { kind: "service", name: "web", id: "svc_web" }, "service.site": { kind: "service", name: "site", id: "svc_site" } } };
  const things = { svc_web: { id: "svc_web", hosts: [DOMAIN] }, svc_site: { id: "svc_site", hosts: [] } };
  const thingOf = (item) => things[item.id];
  assert.equal(domainHolder(record, thingOf, DOMAIN, things.svc_site).name, "web");
  assert.equal(domainHolder(record, thingOf, DOMAIN, things.svc_web), null, "never the service itself");
  assert.equal(domainHolder({ items: { "service.site": record.items["service.site"] } }, thingOf, DOMAIN, things.svc_site), null, "a service the record doesn't hold is no holder");
});

test("the domain's other names: a Deploy adds each to the project as it adds the domain, makes the public App Service routed at the domain and each, with its DNS records, and gives that service alone APP_REDIRECT_HOSTS", async () => {
  const { standIn, adapter, run, record } = setup();
  const events = [];
  const before = standIn.requests().length;
  const first = await run({ record, commit: "c1", aliases: [WWW, OLD], report: (event) => events.push(event) });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const [web, computers] = [items["service.web"].id, items["service.computers"].id];
  const asked = requestsAfter(standIn, before);
  // Each name a domain of the project, the domain first, each added before any App Service is made.
  const domainsAdded = asked.filter((request) => request.method === "POST" && request.path === `/v1/projects/${standIn.projectId}/domains`);
  assert.deepEqual(domainsAdded.map((request) => request.body.name), [DOMAIN, WWW, OLD]);
  assert.deepEqual(first.steps.filter((step) => step === "ensureDomain").length, 3);
  const said = events.filter((event) => event.kind === "step" && event.phase === "start").map((event) => event.words);
  assert.ok(said.includes(`Adding the domain ${DOMAIN}`), said.join(" | "));
  assert.ok(said.includes(`Adding ${WWW}, which sends people to ${DOMAIN}`), said.join(" | "));
  assert.ok(said.includes(`Adding ${OLD}, which sends people to ${DOMAIN}`), said.join(" | "));
  assert.ok(said.includes(`Making App Service web, public behind the load balancer at ${DOMAIN}, with ${WWW} and ${OLD}`), said.join(" | "));
  // web is made routed at all three, computers at none.
  const made = asked.find((request) => request.method === "POST" && request.path.endsWith("/services") && request.body?.name === "memobot-web");
  assert.deepEqual(made.body.routes, [{ host: DOMAIN, tls: "edge" }, { host: WWW, tls: "edge" }, { host: OLD, tls: "edge" }]);
  const hostsOf = (id) => standIn.routes().filter((route) => route.serviceId === id).map((route) => route.host).sort();
  assert.deepEqual(hostsOf(web), [DOMAIN, OLD, WWW].sort());
  assert.deepEqual(hostsOf(computers), []);
  // Each name's DNS records read as the domain's are: mobilynet's TXT while it is unverified, and its own route's CNAME.
  for (const name of [WWW, OLD]) {
    const route = standIn.routes().find((one) => one.host === name);
    const shown = await adapter.domainRecords(name);
    assert.deepEqual(shown.records.map((one) => [one.type, one.name]), [["TXT", `_mobilynet.${name}.`], ["CNAME", `${name}.`]], name);
    assert.equal(shown.records[1].data, `${route.target}.`, name);
    assert.equal(shown.target, route.target, name);
  }
  // The public service alone is given its other names, in their order; computers is not.
  const settingsOf = (id) => standIn.services.instances(id).filter((one) => !one.removedReason).map((one) => one.settings.APP_REDIRECT_HOSTS);
  assert.deepEqual([...new Set(settingsOf(web))], [`${WWW},${OLD}`]);
  assert.deepEqual([...new Set(settingsOf(computers))], [undefined]);
  assert.equal(standIn.services.instances(web)[0].settings.APP_PUBLIC_URL, `https://${DOMAIN}`);
});

test("a name added to the domain's other names is routed to the running public App Service with its settings, the domain kept and no release; with none left the setting goes and the routes stay until moveDomain", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1", aliases: [WWW] });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const [domainRoute, wwwRoute] = [DOMAIN, WWW].map((host) => standIn.routes().find((route) => route.host === host));
  const at = standIn.requests().length;
  const events = [];
  const second = await run({ record: first.record, commit: "c1", aliases: [WWW, OLD], report: (event) => events.push(event) });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(second.steps.filter((step) => !step.startsWith("wait")),
    ["ensureDomain", "ensureDomain", "ensureDomain", "keepRelease computers", "keepRelease web", "putSettings web", "checkRefresh web", "takeDomain web"]);
  assert.deepEqual(writesAfter(standIn, at), [
    ["POST", `/v1/projects/${standIn.projectId}/domains`], ["PUT", `/v1/services/${web}/settings`], ["PATCH", `/v1/services/${web}`]
  ]);
  const patch = requestsAfter(standIn, at).find((request) => request.method === "PATCH" && request.path === `/v1/services/${web}`);
  // The whole list, as mobilynet replaces it: the names web has kept, the new one added, none taken from anyone.
  assert.deepEqual(patch.body, { routes: [{ host: DOMAIN, tls: "edge" }, { host: WWW, tls: "edge" }, { host: OLD, tls: "edge" }] });
  assert.ok(events.some((event) => event.kind === "step" && event.words === `Routing ${DOMAIN}, ${WWW} and ${OLD} to App Service web`));
  // The domain and www keep their routes, and so their DNS targets.
  assert.deepEqual([DOMAIN, WWW].map((host) => standIn.routes().find((route) => route.host === host)).map((one) => [one.id, one.serviceId, one.target]),
    [[domainRoute.id, web, domainRoute.target], [wwwRoute.id, web, wwwRoute.target]]);
  const serving = () => standIn.services.instances(web).filter((one) => !one.removedReason);
  assert.ok(serving().every((one) => one.settings.APP_REDIRECT_HOSTS === `${WWW},${OLD}`));

  // None left: web's settings lose APP_REDIRECT_HOSTS; the Deploy routes nothing (the owner's change of the names moves
  // them at once, through moveDomain).
  settle(standIn);
  const later = standIn.requests().length;
  const third = await run({ record: second.record, commit: "c1", aliases: [] });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(writesAfter(standIn, later), [["PUT", `/v1/services/${web}/settings`]]);
  assert.ok(serving().every((one) => !Object.hasOwn(one.settings, "APP_REDIRECT_HOSTS")));
  // A release from before other names (none given) is the same as none: nothing to change.
  settle(standIn);
  const last = standIn.requests().length;
  const fourth = await run({ record: third.record, commit: "c1" });
  assert.equal(fourth.outcome, "live", fourth.message);
  assert.deepEqual(writesAfter(standIn, last), []);
});

test("a provider that can't route other names refuses a Deploy with them before it asks anything; without them it deploys as before", async () => {
  const { standIn, adapter, run, record } = setup();
  const unroutable = { ...adapter, title: "a provider" };
  delete unroutable.takeDomain;
  const at = standIn.requests().length;
  await assert.rejects(run({ record, commit: "c1", aliases: [WWW], using: unroutable }), {
    code: "production_deploy_aliases_unsupported",
    status: 409,
    message: `a provider can't answer at other names than the domain (${WWW}): remove them, then deploy to production.`
  });
  assert.deepEqual(requestsAfter(standIn, at).filter(isWrite), [], "nothing made, and no lease taken");
  // Names an app's server would refuse to start with (APP_REDIRECT_HOSTS) are refused by any provider, and by moveDomain.
  const refusals = [
    [[DOMAIN], `${DOMAIN} is the domain itself`],
    [[WWW, OLD, WWW], `${WWW} is named twice`],
    [["https://www.memobot.example.com"], '"https://www.memobot.example.com" is no lowercase host name, such as www.example.com'],
    [["WWW.memobot.example.com"], '"WWW.memobot.example.com" is no lowercase host name, such as www.example.com'],
    [["10.0.0.1"], '"10.0.0.1" is no lowercase host name, such as www.example.com'],
    [["*.memobot.example.com"], '"*.memobot.example.com" is no lowercase host name, such as www.example.com']
  ];
  for (const [aliases, why] of refusals) {
    const refused = { code: "production_deploy_aliases_invalid", status: 422, message: `The domain's other names are refused: ${why}.` };
    await assert.rejects(run({ record, commit: "c1", aliases }), refused, JSON.stringify(aliases));
  }
  assert.deepEqual(requestsAfter(standIn, at).filter(isWrite), [], "nothing made, and no lease taken");
  const plain = await run({ record, commit: "c1", aliases: [], using: unroutable });
  assert.equal(plain.outcome, "live", plain.message);
});

test("a renamed public service with other names is made with no route and, once healthy, takes the domain and each name the old one has, and is routed at a new name too", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1", aliases: [WWW] });
  assert.equal(first.outcome, "live", first.message);
  const kept = standIn.routes().map((one) => [one.host, one.id, one.target]).sort();
  const renamed = stackOf((lines) => lines.map((line) => line.replace("### Service `web`", "### Service `site`")));
  const records = ENV_RECORDS.map((one) => ({ ...one, services: (one.services ?? ["web"]).map((name) => (name === "web" ? "site" : name)) }));
  const before = standIn.requests().length;
  const events = [];
  const second = await run({ stack: renamed, record: first.record, commit: "c1", records, aliases: [WWW, OLD], report: (event) => events.push(event) });
  assert.equal(second.outcome, "live", second.message);
  const site = second.record.items["service.site"].id;
  const asked = requestsAfter(standIn, before);
  const made = asked.find((request) => request.method === "POST" && request.path.endsWith("/services") && request.body?.name === "memobot-site");
  assert.deepEqual(made.body.routes, [], "made with no route while web holds the domain and www");
  const take = asked.find((request) => request.method === "PATCH" && request.path === `/v1/services/${site}`);
  assert.deepEqual(take.body, { routes: [{ host: DOMAIN, tls: "edge", take: true }, { host: WWW, tls: "edge", take: true }, { host: OLD, tls: "edge" }] });
  assert.ok(events.some((event) => event.kind === "step"
    && event.words === `Moving ${DOMAIN} and ${WWW} from App Service web to site, at the same DNS targets, and routing ${OLD} to it`), "its words");
  assert.ok(events.some((event) => event.kind === "step"
    && event.words === `Making App Service site, public behind the load balancer: it takes ${DOMAIN} from web once healthy, with ${WWW} and ${OLD}`), "its words");
  assert.deepEqual(standIn.routes().filter((one) => one.host !== OLD).map((one) => [one.host, one.id, one.target]).sort(), kept);
  assert.deepEqual(standIn.routes().map((one) => one.serviceId), [site, site, site]);
});

test("the domain step routes each other name the public service lacks with the domain, the whole list each time, moving only a name a service the record holds has", () => {
  const service = { id: "site" };
  const thing = { id: "svc_site", hosts: [DOMAIN] };
  const step = (more) => domainStep({ service, thing, domain: DOMAIN, holder: null, serving: true, failure: null, ...more });
  const plain = (host) => ({ host, holder: null });
  assert.equal(step({ thing: { ...thing, hosts: [DOMAIN, WWW] }, aliases: [plain(WWW)] }), null, "it has every name");
  assert.equal(step({ thing: { ...thing, hosts: [DOMAIN, WWW, OLD] }, aliases: [plain(WWW)] }), null, "a Deploy routes no name away");
  assert.deepEqual(step({ aliases: [plain(WWW)] }), { kind: "takeDomain", service: "site", id: "svc_site", domain: DOMAIN, aliases: [{ host: WWW, take: false }] });
  assert.deepEqual(step({ thing: { ...thing, hosts: [DOMAIN, WWW] }, aliases: [plain(WWW), plain(OLD)] }),
    { kind: "takeDomain", service: "site", id: "svc_site", domain: DOMAIN, aliases: [{ host: WWW, take: false }, { host: OLD, take: false }] });
  assert.deepEqual(step({ serving: false, aliases: [plain(WWW)] }), { kind: "wait", words: `Waiting for site to be healthy before it takes ${WWW}` });
  assert.deepEqual(step({ thing: { ...thing, hosts: [] }, serving: false, aliases: [plain(WWW)] }),
    { kind: "wait", words: `Waiting for site to be healthy before it takes ${DOMAIN} and ${WWW}` });
  assert.deepEqual(step({ thing: { ...thing, hosts: [] }, holder: { name: "web" }, aliases: [{ host: WWW, holder: { name: "web" } }, plain(OLD)] }),
    { kind: "takeDomain", service: "site", id: "svc_site", domain: DOMAIN, from: "web", aliases: [{ host: WWW, take: true }, { host: OLD, take: false }] });
});

test("moveDomain routes the running public App Service at the domain and its other names, each added where none covers it; a name no longer asked for keeps its route, sending to nothing", async () => {
  const parts = setup();
  const { standIn, adapter, run, record } = parts;
  const stack = stackOf();
  const first = await run({ stack, record, commit: "c1", aliases: [WWW] });
  assert.equal(first.outcome, "live", first.message);
  settle(standIn);
  const web = first.record.items["service.web"].id;
  const hosts = () => standIn.routes().filter((route) => route.serviceId === web).map((route) => route.host).sort();
  const at = standIn.requests().length;
  assert.deepEqual(await moveDomain(adapter, first.record, stack.needs, { domain: DOMAIN, aliases: [WWW, OLD] }), { service: "web", domain: DOMAIN });
  assert.deepEqual(writesAfter(standIn, at), [["POST", `/v1/projects/${standIn.projectId}/domains`], ["PATCH", `/v1/services/${web}`]]);
  assert.deepEqual(requestsAfter(standIn, at).find((request) => request.method === "POST").body.name, OLD);
  assert.deepEqual(requestsAfter(standIn, at).find((request) => request.method === "PATCH").body,
    { routes: [{ host: DOMAIN, tls: "edge" }, { host: WWW, tls: "edge" }, { host: OLD, tls: "edge" }] });
  assert.deepEqual(hosts(), [DOMAIN, OLD, WWW].sort());
  assert.deepEqual(standIn.services.refreshes(web).map((one) => one.kind), ["create"], "no release, no refresh");
  const asked = standIn.requests().length;
  await assert.rejects(moveDomain(adapter, first.record, stack.needs, { domain: DOMAIN, aliases: [WWW, DOMAIN] }),
    { code: "production_deploy_aliases_invalid", status: 422, message: `The domain's other names are refused: ${DOMAIN} is the domain itself.` });
  assert.deepEqual(writesAfter(standIn, asked), []);

  // The domain with no other names: web answers there alone; www and the other keep their routes, sending to nothing.
  const next = standIn.requests().length;
  const wwwRoute = standIn.routes().find((route) => route.host === WWW);
  await moveDomain(adapter, first.record, stack.needs, { domain: DOMAIN, aliases: [] });
  assert.deepEqual(requestsAfter(standIn, next).find((request) => request.method === "PATCH").body, { routes: [{ host: DOMAIN, tls: "edge" }] });
  assert.deepEqual(hosts(), [DOMAIN]);
  assert.deepEqual(standIn.routes().filter((route) => route.host === WWW).map((one) => [one.id, one.serviceId, one.target]), [[wwwRoute.id, null, wwwRoute.target]]);
});

test("a Deploy that goes live reports the address's DNS target once: the first names it, one with the same target says nothing, a record kept before any was reported hears it once, and a changed one is named with the one before", async () => {
  const { standIn, run, record } = setup();
  const said = [];
  const report = (event) => {
    if (event.kind === "address") said.push({ host: event.host, target: event.target, previous: event.previous, words: event.words });
  };
  const first = await run({ record, commit: "c1", report });
  assert.equal(first.outcome, "live", first.message);
  const [route] = standIn.routes();
  const stays = "stays the same through Take offline, every Deploy and a replaced App Service";
  assert.deepEqual(first.record.address, { host: DOMAIN, target: route.target });
  assert.deepEqual(said, [{ host: DOMAIN, target: route.target, previous: null,
    words: `${DOMAIN}'s DNS target is ${route.target}, which ${stays}. If its CNAME (or ALIAS) names anything else, such as an App Service's own name, change it once.` }]);
  const second = await run({ record: first.record, commit: "c1", report });
  assert.deepEqual([second.outcome, said.length], ["live", 1]);
  const { address, ...older } = second.record;
  const third = await run({ record: older, commit: "c1", report });
  assert.deepEqual([third.outcome, said.length, third.record.address], ["live", 2, address]);
  const moved = await run({ record: { ...third.record, address: { host: DOMAIN, target: "svc-old.us.mobilynet.standin" } }, commit: "c1", report });
  assert.deepEqual([moved.outcome, moved.record.address], ["live", address]);
  assert.deepEqual(said.at(-1), { host: DOMAIN, target: route.target, previous: "svc-old.us.mobilynet.standin",
    words: `${DOMAIN}'s DNS target is now ${route.target}, no longer svc-old.us.mobilynet.standin: change its CNAME (or ALIAS) to it once. It ${stays}.` });
});

/** Every value of the release's Env (but a count, which any time holds), which no report of a Deploy may carry. */
const ENV_VALUES = Object.values(ENV).filter((value) => value.length > 4);

test("a Deploy reports each step as it starts and ends in the engine's words, each wait once, each retry and its end, with no setting's value; a report that throws never stops it", async () => {
  const { run, record } = setup();
  const events = [];
  const first = await run({ record, commit: "c1", report: (event) => events.push(event) });
  assert.equal(first.outcome, "live", first.message);
  for (const event of events) assert.ok(Number.isFinite(Date.parse(event.at)), `${JSON.stringify(event)} has its time`);
  const text = JSON.stringify(events);
  for (const value of ENV_VALUES) assert.equal(text.includes(value), false, `no report carries ${value}`);

  const said = events.filter((event) => event.kind === "step").map((event) => `${event.phase} ${event.words}`);
  for (const words of [
    "Making the hosted service for database",
    "Making the hosted service for files",
    `Adding the domain ${DOMAIN}`,
    "Uploading the release of computers",
    "Making App Service computers, internal: only the app's other services reach it, which first runs the migrations once",
    "Linking computers to database",
    "web takes the release uploaded for computers: one build of one source, built once",
    `Making App Service web, public behind the load balancer at ${DOMAIN}`,
    "Reading how the update of computers ended"
  ]) {
    const start = said.indexOf(`start ${words}`);
    assert.ok(start >= 0, `${words} starts: ${said.join(" | ")}`);
    assert.ok(said.indexOf(`done ${words}`) > start, `${words} ends after it starts`);
  }
  // In the order the steps run: the resources, the domain, the internal service, then the public one.
  const order = ["start Making the hosted service for database", `start Adding the domain ${DOMAIN}`, "start Uploading the release of computers",
    "start web takes the release uploaded for computers: one build of one source, built once"].map((line) => said.indexOf(line));
  assert.equal(said.includes("start Uploading the release of web"), false, "one upload of the two services' one build");
  assert.deepEqual([...order].sort((one, other) => one - other), order);
  // A step that starts a refresh names it, so its caller can follow what the provider does; reading how it ended too.
  const made = events.find((event) => event.kind === "step" && event.phase === "done" && event.step === "createService" && event.service === "web");
  assert.deepEqual(Object.keys(made.refresh ?? {}).sort(), ["refreshId", "serviceId"]);
  assert.equal(made.refresh.serviceId, first.record.items["service.web"].id);
  const read = events.find((event) => event.step === "checkRefresh" && event.phase === "done" && event.service === "web");
  assert.equal(read.refresh.refreshId, made.refresh.refreshId);
  // A wait is said when its words change, never again at each step it lasts.
  const waits = events.filter((event) => event.kind === "wait").map((event) => event.words);
  assert.ok(waits.length > 0);
  assert.ok(waits.every((words, index) => index === 0 || words !== waits[index - 1]), waits.join(" | "));
  assert.deepEqual(events.at(-1), { at: events.at(-1).at, kind: "end", outcome: "live", migrations: "ran" });

  // A report that throws, or rejects, is the caller's problem alone.
  const again = await run({ record: first.record, commit: "c2", report: () => {
    throw new Error("the report broke");
  } });
  assert.equal(again.outcome, "live", again.message);
  const third = await run({ record: again.record, commit: "c3", report: () => Promise.reject(new Error("the report broke")) });
  assert.equal(third.outcome, "live", third.message);
});

test("a provider read that fails while a Deploy waits (no answer, a 5xx, its rate limit) is tried again at the next step, said as a retry, and the Deploy goes live", async () => {
  const { standIn, record } = setup();
  // mobilynet answers nothing at the inventory after the first two waits, then a 503, then its rate limit, as it may
  // while it builds; the Deploy carries on.
  const originalFetch = standIn.fetch;
  let pauses = 0;
  let failing = [];
  const fetchOf = (url, init) => {
    const next = failing.shift();
    if (next === "down") return Promise.reject(new TypeError("fetch failed"));
    if (next) {
      return Promise.resolve(new Response(JSON.stringify({ error: { code: next === 503 ? "internal_error" : "rate_limited", message: `mobilynet answered ${next}` } }),
        { status: next, headers: { "content-type": "application/json" } }));
    }
    return originalFetch(url, init);
  };
  const client = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: fetchOf });
  const adapter = createMobilynetAdapter({ client, project: standIn.projectId, leases: false });
  const stack = stackOf();
  const plan = planOf({ needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer() });
  const events = [];
  const result = await deploy({
    adapter, needs: stack.needs, record, planHash: plan.hash, release: releaseOf("c1", stack), holder: HOLDER,
    report: (event) => events.push(event),
    pause: () => {
      pauses += 1;
      // The next request after this pause is the inventory of the next step: each kind of failure once.
      if (pauses === 3) failing = ["down"];
      if (pauses === 4) failing = [503];
      if (pauses === 5) failing = [429];
      standIn.advance();
    }
  });
  assert.equal(result.outcome, "live", result.message);
  const retries = events.filter((event) => event.kind === "retry");
  assert.deepEqual(retries.map((event) => event.words), ["Reading mobilynet again", "Reading mobilynet again", "Reading mobilynet again"]);
  assert.match(retries[0].message, /mobilynet did not answer: fetch failed/u);
  assert.deepEqual(retries.slice(1).map((event) => event.message), ["mobilynet answered 503", "mobilynet answered 429"]);
});

test("reads of the provider that keep failing while a Deploy waits are tried again further apart, one pause, then two, four and at most six", async () => {
  const { standIn, record } = setup();
  const originalFetch = standIn.fetch;
  // mobilynet answers no read of the project's App Services while `down` counts: each inventory reads them once.
  let down = 0;
  const servicesAt = `/v1/projects/${standIn.projectId}/services`;
  const client = createMobilynetClient({
    baseUrl: standIn.baseUrl, credential: standIn.key,
    fetch: (url, init) => (down > 0 && new URL(url).pathname === servicesAt && (down -= 1, true)
      ? Promise.reject(new TypeError("fetch failed")) : originalFetch(url, init))
  });
  const adapter = createMobilynetAdapter({ client, project: standIn.projectId, leases: false });
  const stack = stackOf();
  const plan = planOf({ needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer() });
  const said = [];
  let pauses = 0;
  const result = await deploy({
    adapter, needs: stack.needs, record, planHash: plan.hash, release: releaseOf("c1", stack), holder: HOLDER,
    report: (event) => said.push({ ...event, pauses }),
    pause: () => {
      pauses += 1;
      // Once the computers' build runs, mobilynet answers none of its next six inventories.
      if (pauses === 4) down = 6;
      standIn.advance();
    }
  });
  assert.equal(result.outcome, "live", result.message);
  const retries = said.filter((event) => event.kind === "retry");
  assert.deepEqual(retries.map((event) => event.attempt), [1, 2, 3, 4, 5, 6]);
  const gaps = retries.slice(1).map((event, index) => event.pauses - retries[index].pauses);
  assert.deepEqual(gaps, [1, 2, 4, 6, 6]);
});

/**
 * A Deploy with a key that needs approval for every request but a read (mobilynet's held keys, heldKeyFetch), each
 * approval read answering `decide`'s states: the result, its events, what reached the gate and what reached mobilynet.
 * @param {(request: { method: string, path: string }) => string[]} [decide]
 */
async function heldKeyDeploy(decide) {
  const { standIn, record } = setup();
  const held = heldKeyFetch(standIn.fetch, decide ? { decide } : {});
  const client = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: held.fetch });
  const adapter = createMobilynetAdapter({ client, project: standIn.projectId, leases: false });
  const stack = stackOf();
  const plan = planOf({ needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer() });
  const events = [];
  const result = await deploy({
    adapter, needs: stack.needs, record, planHash: plan.hash, release: releaseOf("c1", stack), holder: HOLDER,
    report: (event) => events.push(event), pause: () => standIn.advance(), maxSteps: 500
  });
  return { result, events, held, standIn };
}

test("a Deploy with a key that needs approval waits for each request's approval as its wait, sends each again as it was with its approval, once, and goes live", async () => {
  const { result, events, held, standIn } = await heldKeyDeploy();
  assert.equal(result.outcome, "live", result.message);
  const approvals = [...held.approvals.values()];
  assert.ok(approvals.length >= 6, "the hosted services, the domain, the upload, the App Services and their links each asked");
  const waits = events.filter((event) => event.kind === "wait" && event.for === "approval");
  assert.deepEqual(waits.map((event) => event.approval.id), approvals.map((one) => one.id), "each approval the Deploy's wait, once");
  for (const [index, wait] of waits.entries()) {
    assert.equal(wait.words, "Waiting for approval: run mn approve on your computer (or ask an owner or admin of the mobilynet organisation to run it on theirs), "
      + `and approve this request: ${approvals[index].summary}.`);
  }
  // Each request sent as it was, then again with its approval: the same method, path, query, Idempotency-Key and bytes.
  const writes = held.sent.filter((one) => one.method !== "GET");
  assert.equal(writes.length, approvals.length * 2);
  for (const approval of approvals) {
    const [first, sent] = [held.sent[approval.sentAt], writes.find((one) => one.approval === approval.id)];
    assert.deepEqual([sent.method, sent.path, sent.search, sent.idempotencyKey], [first.method, first.path, first.search, first.idempotencyKey]);
    assert.equal(first.approval, null);
    assert.ok(first.bytes === null ? sent.bytes === null : first.bytes.equals(sent.bytes), `${first.method} ${first.path}: the same body`);
  }
  assert.equal(standIn.requests().filter(isWrite).length, approvals.length, "mobilynet ran each write once, with its approval");
  assert.deepEqual(events.filter((event) => event.kind === "retry"), [], "nothing tried again");
});

test("a Deploy whose request the approver refuses stops at that step, saying why and what to do: the request is never sent again", async () => {
  const hostedCreate = ({ method, path: at }) => method === "POST" && at.endsWith("/hosted-services");
  const { result, events, held, standIn } = await heldKeyDeploy((request) => (hostedCreate(request) ? ["refused"] : ["approved"]));
  const words = "This key needs approval for each request, and the approver refused it: ask the approver why before trying again.";
  assert.deepEqual([result.outcome, result.message], ["failed", `Making the hosted service for database failed: ${words}`]);
  assert.equal(held.sent.filter(hostedCreate).length, 1, "the refused request, sent once");
  assert.equal(held.sent.filter((one) => one.path.startsWith("/v1/approvals/")).length, 1, "its approval read once");
  assert.equal(standIn.requests().filter(isWrite).length, 0, "nothing reached mobilynet");
  assert.deepEqual(events.filter((event) => event.kind === "retry"), [], "never tried again");
  const stopped = events.find((event) => event.kind === "step" && event.phase === "refused");
  assert.deepEqual([stopped.step, stopped.message], ["createResource", words]);
});

test("a Deploy's first reads (the offer, the inventory) that get no answer are tried again as its later reads are, and when they keep failing it stops before changing anything, in words without the transport's error", async () => {
  const { standIn, run, record } = setup();
  // Which requests of the Deploy's own client mobilynet doesn't answer; the test's own reads of the plan always are.
  let unanswered = () => false;
  const client = createMobilynetClient({
    baseUrl: standIn.baseUrl, credential: standIn.key,
    fetch: (url, init) => (unanswered(new URL(String(url)).pathname) ? Promise.reject(new TypeError("fetch failed")) : standIn.fetch(url, init))
  });
  const flaky = createMobilynetAdapter({ client, project: standIn.projectId, leases: true });
  // No read is answered until the first pause, then the hosted catalogue (of the offer) not until the next: the offer and
  // the inventory are read again each time.
  const events = [];
  let pauses = 0;
  unanswered = () => true;
  const live = await run({
    record, commit: "c1", using: flaky, report: (event) => events.push(event),
    pause: () => {
      pauses += 1;
      unanswered = pauses === 1 ? (pathname) => pathname === "/v1/hosted-services/catalogue" : () => false;
      standIn.advance();
    }
  });
  assert.equal(live.outcome, "live", live.message);
  const retries = events.filter((event) => event.kind === "retry");
  assert.deepEqual(retries.map((event) => [event.words, event.attempt]), [["Reading mobilynet again", 1], ["Reading mobilynet again", 2]]);
  assert.ok(retries.every((event) => /^mobilynet did not answer: fetch failed/u.test(event.message)), "each retry keeps mobilynet's own words");

  // mobilynet answers none of them: five reads, one pause after the first, then two, four and six, and the Deploy
  // stops having asked mobilynet nothing else and kept no record.
  const before = standIn.requests().length;
  unanswered = () => true;
  pauses = 0;
  let saved = 0;
  const stopped = await run({
    record: live.record, commit: "c2", using: flaky,
    save: (one) => {
      saved += 1;
      return one;
    },
    pause: () => {
      pauses += 1;
      standIn.advance();
    }
  }).catch((error) => error);
  assert.deepEqual([stopped.code, stopped.status, stopped.message],
    ["production_deploy_unanswered", 503, "mobilynet didn't answer, so the Deploy stopped before changing anything. Deploy again."]);
  assert.deepEqual([pauses, saved], [1 + 2 + 4 + 6, 0]);
  assert.deepEqual(requestsAfter(standIn, before).filter(isWrite), []);
});

test("a step the provider refuses fails the Deploy in that step's own words, as its log said them, never in the step's kind", async () => {
  const { adapter, run, record } = setup();
  const quota = "This project's quota of hosted services is used up.";
  const refusing = {
    ...adapter,
    createResource: () => Promise.reject(Object.assign(new Error(quota), { code: "quota_exceeded", retryable: false }))
  };
  const events = [];
  const failed = await run({ record, commit: "c1", using: refusing, report: (event) => events.push(event) });
  const refused = events.find((event) => event.kind === "step" && event.phase === "refused");
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.message, `${refused.words} failed: ${quota}`);
  assert.match(failed.message, /^Making the hosted service for \w+ failed: /u);
  assert.equal(failed.record.run.failure, failed.message);
});

test("a Deploy that stopped while its build ran, the build then failing, is resumed by the next: it reads how that refresh ended, names its reason, lets go of the links made against it and makes them again", async () => {
  const { standIn, run, record } = setup();
  const tooLarge = "The output is 4440 MiB; it may be at most 4096 MiB.";
  // computers' build will fail, naming why. The editor's run stops once it kept computers' link to the database while
  // its build runs (a read it could not try again, or the editor stopping): its record says deploying, computers made,
  // its link made ahead.
  standIn.faults.releaseBuildFails = { code: "output_too_large", message: tooLarge };
  let kept = null;
  const stopped = await run({
    record, commit: "c1",
    save: (one) => {
      kept = structuredClone(one);
      if (kept.items["resource.database"]?.links?.computers) throw new Error("the editor stopped");
      return one;
    }
  }).catch((error) => error);
  assert.equal(stopped.message, "the editor stopped");
  assert.equal(kept.run.state, "deploying");
  assert.deepEqual(kept.run.services.computers.linkedAhead, ["database"]);
  // mobilynet then fails the refresh, and the link made against it ends with it.
  settle(standIn);
  standIn.faults.releaseBuildFails = false;
  const computersId = kept.items["service.computers"].id;
  assert.equal(standIn.services.refreshes(computersId).at(-1).error.message, tooLarge);

  const events = [];
  const resumed = await run({ record: kept, commit: "c2", report: (event) => events.push(event) });
  assert.equal(resumed.outcome, "live", resumed.message);
  const settled = events.filter((event) => event.step === "settleRefresh");
  assert.deepEqual(settled.map((event) => [event.phase, event.service]), [["start", "computers"], ["done", "computers"]]);
  assert.equal(settled[1].message, `It failed: ${tooLarge} This Deploy hands computers its release again.`);
  assert.equal(resumed.record.items["service.computers"].id, computersId, "computers is the App Service made before, not made twice");
  for (const item of ["resource.database", "resource.files"]) {
    const held = standIn.hosted.service(resumed.record.items[item].id).links.filter((link) => ["issuing", "active"].includes(link.state));
    assert.deepEqual(held.map((link) => link.consumer.id).sort(), [computersId, resumed.record.items["service.web"].id].sort());
    assert.deepEqual(Object.values(resumed.record.items[item].links).sort(), held.map((link) => link.id).sort());
  }
});

/** Whether an instance has both resources' settings. @param {any} instance */
const withResources = (instance) => namesOf(instance, "V64_DATABASE.").length > 0 && namesOf(instance, "V64_FILES.").length > 0;

/**
 * That each resource holds a link to each service and the record keeps the ids mobilynet holds, and that computers'
 * instances serving now run this Deploy's release with both resources' settings.
 * @param {any} standIn @param {any} kept the record the Deploy answered
 */
function assertLinkedAndServing(standIn, kept) {
  const { items } = kept;
  const computersId = items["service.computers"].id;
  for (const item of ["resource.database", "resource.files"]) {
    const held = standIn.hosted.service(items[item].id).links.filter((link) => ["issuing", "active"].includes(link.state));
    assert.deepEqual(held.map((link) => link.consumer.id).sort(), [computersId, items["service.web"].id].sort(), `${item} holds a link to each service`);
    assert.deepEqual(Object.values(items[item].links).sort(), held.map((link) => link.id).sort(), `the record keeps the links of ${item} that mobilynet holds`);
  }
  const serving = standIn.services.instances(computersId).filter((one) => !one.removedReason);
  assert.ok(serving.length > 0 && serving.every((one) => one.version === kept.run.services.computers.version && withResources(one)),
    "computers' instances serve this Deploy's release with the database's and the files' settings");
}

test("a link mobilynet ended while the record still holds it is made again by the next Deploy, and the service serves with that resource", async () => {
  const { standIn, client, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  // mobilynet ends computers' two links (removed by hand, or with a refresh that failed): the record still holds them.
  for (const item of ["resource.database", "resource.files"]) await client.unlinkHostedService(items[item].id, items[item].links.computers);
  settle(standIn);
  for (const item of ["resource.database", "resource.files"]) {
    assert.equal(standIn.hosted.service(items[item].id).links.find((link) => link.id === items[item].links.computers).state, "revoked");
  }

  // Linked again before its new release: the release it runs names both needs, so mobilynet takes each link against it,
  // and the release's refresh, queued behind the links' settings refresh, starts every instance with them.
  const second = await run({ record: first.record, commit: "c2" });
  assert.equal(second.outcome, "live", second.message);
  assertLinkedAndServing(standIn, second.record);
});

test("a service that runs a release is linked to a resource it lost before it is handed its next release, so even a build mobilynet reuses at once starts no instance without it", async () => {
  const { standIn, client, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const computersId = items["service.computers"].id;
  const databaseId = items["resource.database"].id;
  // computers' database link ends (removed by hand) while computers runs c1, whose release names the database.
  await client.unlinkHostedService(databaseId, items["resource.database"].links.computers);
  settle(standIn);
  // A refresh whose build is done starts its instances in the step it starts, as mobilynet's reconcile does with a
  // reused build: no step ever shows it building (a production Deploy, 18 Nov 23:42:10).
  standIn.faults.instantBuilds = true;
  const before = standIn.requests().length;
  const second = await run({ record: first.record, commit: "c2" });
  standIn.faults.instantBuilds = false;
  assert.equal(second.outcome, "live", second.message);
  const rolled = standIn.services.refreshes(computersId).find((one) => one.kind === "release" && one.toVersion === second.record.run.services.computers.version);
  assert.equal(rolled.state, "succeeded");
  const started = standIn.services.instances(computersId).filter((one) => one.refreshId === rolled.id);
  assert.ok(started.length >= 2, "c2's refresh started computers' instances");
  assert.deepEqual(started.filter((one) => !withResources(one)).map((one) => one.id), [], "no instance of c2 started without its database");
  assert.deepEqual(started.filter((one) => one.removedReason === "link_changed").map((one) => one.id), [], "none was replaced for a late link");
  assertLinkedAndServing(standIn, second.record);

  // The link was asked for before computers' release, so mobilynet checked it against the release computers runs and
  // the release's refresh started from settings that already had it.
  const asked = requestsAfter(standIn, before).filter(isWrite);
  const linkAt = asked.findIndex((request) => request.path === `/v1/hosted-services/${databaseId}/links` && request.body?.consumer?.service === computersId);
  const releaseAt = asked.findIndex((request) => request.path === `/v1/services/${computersId}/releases`);
  assert.ok(linkAt >= 0 && releaseAt > linkAt, "computers is linked to its database before it is handed c2");
  assert.equal(asked[linkAt].status, 202);
  // A link made against the release computers runs is no link made ahead: a failed refresh never ends it.
  assert.deepEqual(second.record.run.services.computers.linkedAhead ?? [], []);
});

/** The write requests asked since `before`, in their order. */
const writesSince = (standIn, before) => requestsAfter(standIn, before).filter(isWrite);

test("a new App Service's first refresh is held until it is linked to every resource, then started: even with a build mobilynet reuses at once, no instance starts without a resource's settings (a production Deploy, 1 Dec: a new web's first instances started before its bucket link and failed to start for 8 minutes)", async () => {
  const { standIn, run, record } = setup();
  // A refresh whose build is done starts its instances in the step it starts, as mobilynet's reconcile does with a
  // reused build (web takes computers' build, built once).
  standIn.faults.instantBuilds = true;
  const before = standIn.requests().length;
  const first = await run({ record, commit: "c1" });
  standIn.faults.instantBuilds = false;
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const asked = writesSince(standIn, before);
  for (const service of ["computers", "web"]) {
    const id = items[`service.${service}`].id;
    const [create, ...others] = standIn.services.refreshes(id);
    assert.deepEqual([create.kind, create.state, others], ["create", "succeeded", []]);
    const started = standIn.services.instances(id);
    assert.ok(started.length >= 2, `${service}'s first refresh started its instances`);
    assert.deepEqual(started.filter((one) => !withResources(one) || one.removedReason).map((one) => [one.id, one.removedReason]), [],
      `every instance of ${service} started with both resources, none replaced for a late link`);
    // Made held, linked to both resources while its refresh waited with its build passed, then started.
    const made = asked.findIndex((request) => request.path === `/v1/projects/${standIn.projectId}/services` && request.body?.name === standIn.services.service(id).name);
    assert.equal(asked[made].body.hold, true, `${service} is made held`);
    const links = asked.flatMap((request, at) => (request.path.endsWith("/links") && request.body?.consumer?.service === id && request.status === 202 ? [at] : []));
    const startedAt = asked.findIndex((request) => request.path === `/v1/services/${id}/refreshes/${create.id}/actions/start`);
    assert.equal(links.length, 2);
    assert.ok(made < Math.min(...links) && Math.max(...links) < startedAt, `${service} is made, linked to both resources, then started`);
    // Nothing, its migrations' task (computers runs them) or an instance, started before it was started.
    assert.deepEqual(create.steps.slice(0, 4).map((one) => one.step), ["build_started", "build_passed", "held", "started"]);
  }
  assert.equal(first.steps.filter((step) => step.startsWith("startRefresh")).length, 2, "each service's held refresh started once");
});

test("a service whose first release failed is handed its next release held, linked while that refresh waits and started once linked: even with a build mobilynet reuses at once, no instance starts without both resources", async () => {
  const { standIn, run, record } = setup();
  standIn.faults.releaseBuildFails = true;
  const failed = await run({ record, commit: "c1" });
  standIn.faults.releaseBuildFails = false;
  assert.equal(failed.outcome, "failed");
  const computersId = failed.record.items["service.computers"].id;
  // computers runs no release, so mobilynet takes a link of it only ahead of a refresh under way (engine-support M14):
  // with a build done at once, that refresh would start its instances in the step it started; held, it waits for them.
  standIn.faults.instantBuilds = true;
  const second = await run({ record: failed.record, commit: "c2" });
  standIn.faults.instantBuilds = false;
  assert.equal(second.outcome, "live", second.message);
  assertLinkedAndServing(standIn, second.record);
  const handed = second.steps.indexOf("releaseService computers");
  assert.deepEqual(second.steps.slice(handed).filter((step) => !step.startsWith("wait")).slice(0, 4),
    ["releaseService computers", "link computers", "link computers", "startRefresh computers"]);
  const rolled = standIn.services.refreshes(computersId).find((one) => one.kind === "release" && one.toVersion === second.record.run.services.computers.version);
  const started = standIn.services.instances(computersId).filter((one) => one.refreshId === rolled.id);
  assert.ok(started.length >= 2, "c2's refresh started computers' instances");
  assert.deepEqual(started.filter((one) => !withResources(one) || one.removedReason === "link_changed").map((one) => one.id), [],
    "none started without both resources, none replaced for a late link");
});

test("a Deploy cut short while a refresh it held waits for its links leaves nothing waiting: the step after waits for a link still issuing, and the next Deploy ends that refresh, which started no instance, and hands its release again", async () => {
  const { standIn, adapter, run, record } = setup();
  const stack = stackOf();
  const plan = planOf({ needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer() });
  // The first Deploy makes computers held and links it to both resources, one step after the other, then stops before
  // mobilynet moves on, as one that met a read it could not try again does: its record still deploying, both links
  // still issuing.
  let kept = null;
  const stopped = await run({
    record, commit: "c1",
    save: (one) => {
      kept = structuredClone(one);
      return one;
    },
    pause: () => {
      if (kept?.items["resource.files"]?.links?.computers) throw new TypeError("mobilynet did not answer: fetch failed");
      standIn.advance();
    }
  }).catch((error) => error);
  assert.equal(stopped.message, "mobilynet did not answer: fetch failed");
  const state = kept.run.services.computers;
  assert.deepEqual([kept.run.state, state.held, state.linkedAhead], ["deploying", true, ["database", "files"]]);
  const computersId = kept.items["service.computers"].id;
  // Its refresh starts only once each of computers' links is in place: while one is issuing, the next step waits.
  const made = releaseOf("c1", stack);
  const digests = Object.fromEntries(stack.needs.services.map((service) => [service.id,
    releaseDigest(adapter.serviceUpload(made.archive, made.declarations[service.id]), made.declarations[service.id])]));
  const release = { ...made, digests, port: adapter.servicePort, holds: true };
  const next = async () => nextStep({ plan, needs: stack.needs, record: kept, observed: await adapter.inventory({ fresh: true }), release });
  assert.deepEqual(await next(), { kind: "wait", words: "Waiting for the link of computers to database" });
  settle(standIn);
  assert.deepEqual(await next(), { kind: "startRefresh", service: "computers", id: computersId, refreshId: state.refreshId });
  // Never started, it waits at mobilynet with its build passed and no instance, holding computers' next refreshes.
  const waiting = () => standIn.services.refreshes(computersId).find((one) => one.id === state.refreshId);
  assert.deepEqual([waiting().state, waiting().held], ["building", true]);
  assert.deepEqual(standIn.services.instances(computersId), []);

  const events = [];
  const resumed = await run({ record: kept, commit: "c1", report: (event) => events.push(event) });
  assert.equal(resumed.outcome, "live", resumed.message);
  const settled = events.filter((event) => event.step === "settleRefresh" && event.phase === "done");
  assert.deepEqual(settled.map((event) => [event.service, event.message]),
    [["computers", "It was held for its links and never started, so it was ended. This Deploy hands computers its release again."]]);
  assert.equal(waiting().state, "aborted");
  assert.equal(resumed.record.items["service.computers"].id, computersId, "computers is the App Service made before");
  assertLinkedAndServing(standIn, resumed.record);
  assert.ok(standIn.services.instances(computersId).every((one) => withResources(one) && one.removedReason !== "link_changed"),
    "no instance of computers ever started without both resources");
});

test("a Deploy asked to stop while a refresh it held waits stops it: past its build but held, it started nothing", async () => {
  const { standIn, run, record } = setup();
  let kept = null;
  // Asked once computers' first refresh passed its build: held, it started no task and no instance.
  const passed = () => {
    const id = kept?.items["service.computers"]?.id;
    return Boolean(id) && standIn.services.refreshes(id).at(-1).steps.some((one) => one.step === "build_passed");
  };
  let asked = false;
  const result = await run({
    record, commit: "c1",
    save: (one) => {
      kept = structuredClone(one);
      return one;
    },
    stopAsked: () => {
      if (asked || !passed()) return false;
      asked = true;
      return true;
    }
  });
  assert.equal(result.outcome, "stopped", `the Deploy ended ${result.outcome}: ${result.message ?? "no stop"}`);
  const computersId = result.record.items["service.computers"].id;
  settle(standIn);
  assert.deepEqual(standIn.services.refreshes(computersId).map((one) => [one.kind, one.state]), [["create", "aborted"]]);
  assert.deepEqual(standIn.services.instances(computersId), [], "no instance of computers started");
  assert.deepEqual(standIn.services.taskInstances(computersId), [], "nor its migrations' task");
});

test("a link that fails while its service's refresh is held stops the Deploy, naming the resource and mobilynet's error: each refresh it held ends with nothing started, the failed link is removed, and the next Deploy links it again", async () => {
  const { standIn, run, record } = setup();
  // The files' credential sync fails for each link issued while the fault is on (mobilynet's credentials_failed).
  standIn.faults.linksFail = (link) => link.interface === "s3";
  const first = await run({ record, commit: "c1" });
  standIn.faults.linksFail = false;
  assert.equal(first.outcome, "failed", `the Deploy ended ${first.outcome}: ${first.message ?? "no failure"}`);
  const named = /^(web|computers) was not started/u.exec(first.message)?.[1];
  assert.equal(first.message, `${named} was not started: its link to files failed at mobilynet (The credential sync failed.). `
    + `Its update, held for its links, was ended with nothing of it started, and the link removed: the next Deploy links ${named} to files again.`);
  const { items } = first.record;
  const filesId = items["resource.files"].id;
  const namedId = items[`service.${named}`].id;
  settle(standIn);
  const made = ["computers", "web"].filter((service) => items[`service.${service}`]);
  for (const service of made) {
    const id = items[`service.${service}`].id;
    assert.deepEqual(standIn.services.refreshes(id).map((one) => one.state), ["aborted"], `${service}'s held refresh was ended`);
    assert.deepEqual([standIn.services.instances(id), standIn.services.taskInstances(id)], [[], []], `nothing of ${service} started`);
  }
  const failed = standIn.hosted.service(filesId).links.filter((link) => link.consumer.id === namedId);
  assert.deepEqual(failed.map((link) => [link.state, link.error?.code]), [["revoked", "credentials_failed"]], "the failed link was removed");
  assert.equal(items["resource.files"].links?.[named], undefined, "the record holds no link of files to it");

  const second = await run({ record: first.record, commit: "c1" });
  assert.equal(second.outcome, "live", second.message);
  assertLinkedAndServing(standIn, second.record);
  assert.notEqual(second.record.items["resource.files"].links[named], failed[0].id, "files is linked to it again, by a new link");
  for (const service of ["computers", "web"]) {
    const id = second.record.items[`service.${service}`].id;
    assert.ok(standIn.services.instances(id).every((one) => withResources(one) && one.removedReason !== "link_changed"),
      `every instance of ${service} started with both resources`);
  }
});

test("a record made again from labels, which holds no links, takes up the links mobilynet holds", async () => {
  const { standIn, adapter, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const [rebuilt] = await rebuildFromLabels(adapter, standIn.projectId, { app: "memobot", environment: "production" });
  assert.equal(rebuilt.items["resource.database"].links, undefined);

  const again = await run({ record: rebuilt, commit: "c2" });
  assert.equal(again.outcome, "live", again.message);
  assertLinkedAndServing(standIn, again.record);
  for (const item of ["resource.database", "resource.files"]) {
    assert.deepEqual(again.record.items[item].links, first.record.items[item].links, `${item}'s links are those the first Deploy made, none made twice`);
  }
});

test("the mobilynet inventory lists the links mobilynet holds of each hosted service Vibe64 made, one being removed left out, and reads no other's", async () => {
  const { standIn, client, adapter, run, record, projectId } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const { items } = first.record;
  const { hostedService: byHand } = await client.project(projectId).createHostedService({ app: "valkey-9", name: "by-hand", tags: { team: "ops" } }, { idempotencyKey: "hosted-by-hand" });
  settle(standIn);
  await client.unlinkHostedService(items["resource.files"].id, items["resource.files"].links.computers);
  const at = standIn.requests().length;
  const things = new Map((await adapter.inventory()).map((thing) => [thing.id, thing]));
  const linksOf = (item) => things.get(items[item].id).links.map((link) => [link.id, link.service, link.need]).sort();
  assert.deepEqual(linksOf("resource.database"), [
    [items["resource.database"].links.computers, items["service.computers"].id, "V64_DATABASE"], [items["resource.database"].links.web, items["service.web"].id, "V64_DATABASE"]
  ].sort());
  assert.deepEqual(linksOf("resource.files"), [[items["resource.files"].links.web, items["service.web"].id, "V64_FILES"]], "a link being removed is not held");
  assert.equal(things.get(byHand.id).links, null);
  assert.deepEqual(requestsAfter(standIn, at).filter((request) => request.path.includes(byHand.id)), [], "a hosted service Vibe64 didn't make is only listed");
});

test("a build that fails naming why fails the Deploy with mobilynet's own words", async () => {
  const { standIn, run, record } = setup();
  standIn.faults.releaseBuildFails = { code: "output_too_large", message: "The output is 4440 MiB; it may be at most 4096 MiB." };
  const failed = await run({ record, commit: "c1" });
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.message, "computers: the release did not go live: The output is 4440 MiB; it may be at most 4096 MiB.");
});

test("take offline reports each App Service deleted, the wait while the provider removes them and each one gone, and tries a failed read again", async () => {
  const { standIn, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const adapter = setupAdapterOf(standIn);
  const events = [];
  let reads = 0;
  const kept = await takeOffline(adapter, first.record, {
    report: (event) => events.push(event),
    pause: () => {
      reads += 1;
      if (reads === 1) standIn.faults.down = true;
      else standIn.faults.down = false;
      standIn.advance();
    }
  });
  assert.deepEqual(Object.keys(kept.items).sort(), ["resource.database", "resource.files"]);
  const said = events.map((event) => [event.kind, event.phase, event.words].filter(Boolean).join(" "));
  assert.deepEqual(said.filter((line) => line.startsWith("step")), [
    "step start Deleting App Service web", "step done Deleting App Service web",
    "step start Deleting App Service computers", "step done Deleting App Service computers"
  ]);
  assert.ok(said.includes("wait Waiting for mobilynet to remove web and computers"), said.join(" | "));
  assert.ok(said.includes("retry Reading mobilynet again"), said.join(" | "));
  assert.deepEqual(events.at(-1).kind, "end");
  assert.equal(events.at(-1).outcome, "offline");
});

test("the owner stops a Deploy whose build waits at mobilynet: its update and build end there, the version before keeps serving, and the next Deploy hands the same release again", async () => {
  const { standIn, client, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const computersId = first.record.items["service.computers"].id;
  const webId = first.record.items["service.web"].id;
  const before = standIn.services.service(computersId).version;
  // Its project's other build goes first, as mobilynet says: computers' new release waits for its build.
  standIn.faults.buildsWait = true;
  let ask = "no";
  const events = [];
  const stopped = await run({
    record: first.record, commit: "c2", report: (event) => events.push(event),
    pause: () => {
      standIn.advance();
      const refresh = standIn.services.refreshes(computersId).at(-1);
      if (ask === "no" && refresh.kind === "release" && refresh.state === "building") ask = "asked";
    },
    stopAsked: () => {
      if (ask !== "asked") return false;
      ask = "taken";
      return true;
    }
  });
  const refresh = standIn.services.refreshes(computersId).at(-1);
  assert.equal(stopped.outcome, "stopped", stopped.message);
  assert.equal(stopped.message, `Ended the update of computers, and its build ${refresh.buildId}. Production keeps serving the version it served `
    + "before this Deploy; deploy again whenever you're ready.");
  assert.deepEqual([stopped.record.run.state, stopped.record.run.failure, stopped.record.run.services.computers.refreshId], ["stopped", null, refresh.id]);
  assert.deepEqual(events.filter((event) => event.step === "stop" || event.kind === "end").map((event) => [event.kind, event.phase ?? event.outcome]),
    [["step", "start"], ["step", "done"], ["end", "stopped"]]);
  // At mobilynet: the build ended at once, the refresh aborting, then aborted; computers on its version, web untouched.
  assert.deepEqual([(await client.readBuild(refresh.buildId)).state, (await client.readBuild(refresh.buildId)).error.code], ["failed", "cancelled"]);
  assert.equal(refresh.state, "aborting");
  standIn.advance();
  assert.equal(standIn.services.refreshes(computersId).at(-1).state, "aborted");
  assert.deepEqual([standIn.services.service(computersId).version, standIn.services.service(computersId).state], [before, "running"]);
  assert.ok(standIn.services.instances(computersId).filter((one) => !one.removedReason).every((one) => one.version === before));
  assert.deepEqual(standIn.services.refreshes(webId).map((one) => one.kind), ["create"]);
  assert.ok(standIn.requests().some((request) => request.method === "DELETE" && request.path.startsWith("/v1/leases/")), "its lease is given up");

  // The next Deploy of the same commit, nothing holding builds now: it reads how the stopped update ended and hands
  // computers the same release, which mobilynet builds again.
  standIn.faults.buildsWait = false;
  const again = [];
  const resumed = await run({ record: stopped.record, commit: "c2", report: (event) => again.push(event) });
  assert.equal(resumed.outcome, "live", resumed.message);
  assert.deepEqual(again.filter((event) => event.step === "settleRefresh" && event.phase === "done").map((event) => event.message),
    ["It was stopped with the last Deploy. This Deploy hands computers its release again."]);
  assert.equal(standIn.services.service(computersId).version, stopped.record.run.services.computers.version);
  assert.notEqual(standIn.services.refreshes(computersId).at(-1).buildId, refresh.buildId);
});

test("a stop asked once the Deploy is past where it may stop is refused, saying why, and the Deploy goes on to Live; a run that isn't deploying stops with nothing to end", async () => {
  const { standIn, adapter, run, record } = setup();
  const first = await run({ record, commit: "c1" });
  const computersId = first.record.items["service.computers"].id;
  let kept = null;
  let ask = false;
  const asked = [];
  const events = [];
  const second = await run({
    record: first.record, commit: "c2", report: (event) => events.push(event),
    save: (one) => {
      kept = structuredClone(one);
      return one;
    },
    pause: () => {
      standIn.advance();
      const computers = kept?.run.services.computers;
      const refresh = standIn.services.refreshes(computersId).at(-1);
      // Once computers' new release is past its build; then once computers runs it.
      if (asked.length === 0 && refresh.kind === "release" && refresh.steps.some((one) => one.step === "build_passed")) asked.push("past its build");
      else if (asked.length === 1 && computers?.handed && !computers.refreshId) asked.push("runs it");
      else return;
      ask = true;
    },
    stopAsked: () => {
      const now = ask;
      ask = false;
      return now;
    }
  });
  assert.equal(second.outcome, "live", second.message);
  assert.deepEqual(asked, ["past its build", "runs it"]);
  const goesOn = " It goes on and ends by itself: Live, or Failed with its reason.";
  assert.deepEqual(events.filter((event) => event.step === "stop" && event.phase === "refused").map((event) => event.message), [
    `This Deploy can't be stopped now. The new release of computers is past its build: its migrations or its new instances have started.${goesOn}`,
    `This Deploy can't be stopped now. The service computers already runs its new release, and stopping now would leave Production partly on it.${goesOn}`
  ]);
  assert.equal(events.filter((event) => event.step === "stop" && event.phase === "start").length, 2);
  // Nothing was aborted or ended at mobilynet.
  assert.equal(standIn.requests().filter((request) => /\/actions\/(?:abort|end)$/u.test(request.path)).length, 0);
  assert.deepEqual(await deployStopOf(adapter, second.record), { allowed: true, refreshes: [] });
});

// The proxies a service believes: mobilynet tells each app the addresses its edge reaches it from (MOBILYNET_EDGE_ADDRESSES),
// which JSKIT believes while TRUSTED_PROXIES is unset, and a value the app holds would win over them. A release that
// declares TRUSTED_PROXIES and an adapter that names the region's edge addresses give each service one, as an engine
// that named them did.
const EDGE_PROXIES = "loopback,203.0.113.40,203.0.113.41";
/** The release with TRUSTED_PROXIES declared, required, by every service, as Production's own: given, never the Env's. */
function declaringProxies(release) {
  const declare = (settings) => ({ ...settings, TRUSTED_PROXIES: { type: "string", secret: false, required: true } });
  return {
    ...release,
    declarations: Object.fromEntries(Object.entries(release.declarations).map(([id, declaration]) =>
      [id, { ...declaration, settings: declare(declaration.settings) }])),
    settings: Object.fromEntries(Object.entries(release.settings).map(([id, settings]) =>
      [id, { ...settings, TRUSTED_PROXIES: { secret: false, required: false } }]))
  };
}

test("a Deploy takes off the TRUSTED_PROXIES an earlier Deploy gave each service, with its new release, and its record names and hashes what the service then holds", async () => {
  const { standIn, run, record, adapter } = setup();
  const first = await run({ record, commit: "c1", made: declaringProxies, using: { ...adapter, trustedProxies: async () => EDGE_PROXIES } });
  assert.equal(first.outcome, "live", first.message);
  const ids = { web: first.record.items["service.web"].id, computers: first.record.items["service.computers"].id };
  const serving = (id) => standIn.services.instances(id).filter((one) => !one.removedReason);
  for (const [service, id] of Object.entries(ids)) {
    assert.equal(standIn.services.service(id).settings.TRUSTED_PROXIES, EDGE_PROXIES, service);
    assert.ok(first.record.items[`service.${service}`].settingNames.includes("TRUSTED_PROXIES"), service);
  }

  // The same commit, packed as the engine packs it: no service declares or is given TRUSTED_PROXIES, so each takes the
  // new release, which names it to remove.
  settle(standIn);
  let at = standIn.requests().length;
  const second = await run({ record: first.record, commit: "c1" });
  assert.equal(second.outcome, "live", second.message);
  const handedAt = requestsAfter(standIn, at).filter((request) => request.method === "POST" && /^\/v1\/services\/[^/]+\/releases$/u.test(request.path));
  assert.deepEqual(handedAt.map((request) => [request.path, request.body.remove]).sort(),
    Object.values(ids).map((id) => [`/v1/services/${id}/releases`, ["TRUSTED_PROXIES"]]).sort());
  for (const [service, id] of Object.entries(ids)) {
    assert.equal(Object.hasOwn(standIn.services.service(id).settings, "TRUSTED_PROXIES"), false, service);
    assert.ok(serving(id).length > 0 && serving(id).every((one) => !Object.hasOwn(one.settings, "TRUSTED_PROXIES")), service);
    assert.equal(second.record.items[`service.${service}`].settingNames.includes("TRUSTED_PROXIES"), false, service);
  }
  // The record's hash is that of the settings each service holds: a Deploy of the same commit changes nothing.
  settle(standIn);
  at = standIn.requests().length;
  const third = await run({ record: second.record, commit: "c1" });
  assert.equal(third.outcome, "live", third.message);
  assert.deepEqual(writesAfter(standIn, at), [], "no write but the lease");
  assert.deepEqual(Object.keys(ids).map((service) => third.record.items[`service.${service}`].settingsHash),
    Object.keys(ids).map((service) => second.record.items[`service.${service}`].settingsHash));

  // A record that names no settings it gave: the new release keeps the names it doesn't know of, and the settings
  // replace after it takes TRUSTED_PROXIES off.
  const fresh = setup();
  const given = await fresh.run({ record: fresh.record, commit: "c1", made: declaringProxies,
    using: { ...fresh.adapter, trustedProxies: async () => EDGE_PROXIES } });
  assert.equal(given.outcome, "live", given.message);
  settle(fresh.standIn);
  const unnamed = structuredClone(given.record);
  for (const service of Object.keys(ids)) {
    delete unnamed.items[`service.${service}`].settingNames;
    delete unnamed.items[`service.${service}`].settingsHash;
  }
  at = fresh.standIn.requests().length;
  const replaced = await fresh.run({ record: unnamed, commit: "c1" });
  assert.equal(replaced.outcome, "live", replaced.message);
  const puts = writesAfter(fresh.standIn, at).filter(([method]) => method === "PUT").map(([, path]) => path).sort();
  assert.deepEqual(puts, Object.keys(ids).map((service) => `/v1/services/${replaced.record.items[`service.${service}`].id}/settings`).sort());
  for (const service of Object.keys(ids)) {
    const id = replaced.record.items[`service.${service}`].id;
    assert.equal(Object.hasOwn(fresh.standIn.services.service(id).settings, "TRUSTED_PROXIES"), false, service);
  }
});
