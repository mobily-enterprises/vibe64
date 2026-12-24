import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { servicePackages } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { probeLinesOf, withProbeTask } from "../../packages/vibe64-deploy/src/adapters/mobilynet/probeTask.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { deleteResource } from "../../packages/vibe64-deploy/src/offline.js";
import { settingsPerService, withRootFile } from "../../packages/vibe64-deploy/src/package.js";
import { planOf } from "../../packages/vibe64-deploy/src/plan.js";
import { newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { missingSecrets, secretServices } from "../../packages/vibe64-deploy/src/secrets.js";
import { needsWithSources, outsideResources } from "../../packages/vibe64-deploy/src/sources.js";
import { deploy } from "../../packages/vibe64-deploy/src/steps.js";
import { MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { settle, world } from "./vibe64DeployStandInHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// Every outbound connection of this process is refused and kept from here on: a client or adapter path that ignores the
// stand-in it was given fails, and the file ends by proving it tried none.
const network = refuseNetwork();
test.after(() => {
  network.restore();
  assert.deepEqual(network.attempts, [], "nothing reached for the network");
});

// Where each resource of Production comes from (sources.js): made new, connected to a hosted service mobilynet runs
// already (the project's own, or one another project shares with it), or kept outside mobilynet, checked from where
// the app runs before the app uses it. The two-service app of deploySteps, against mobilynet's stand-in.
const DOMAIN = "memobot.example.com";
const HOLDER = "Vibe64 on laptop";
const DATABASE_NAMES = Object.freeze(["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"]);
// The outside database's settings, as the person enters them; its password must never be shown.
const PASSWORD = "outside-pw-7Qz9";
const OUTSIDE_ENV = Object.freeze({ DB_HOST: "db.example.net", DB_PORT: "5432", DB_NAME: "memobot", DB_USER: "memobot", DB_PASSWORD: PASSWORD });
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

/** The Stack's inspection and needs, with each resource's source applied (needsWithSources). */
function stackOf(sources = {}) {
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: MEMOBOT_RESOURCES },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  const needs = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase }).needs;
  return { deployment, needs: needsWithSources(needs, sources) };
}

/** A release of a commit, as deploySteps makes one, with the Production Env's entries and values given. */
function releaseOf(commit, { deployment, needs }, { records = ENV_RECORDS, env = ENV } = {}) {
  const settings = settingsPerService(needs, records.filter((record) => needs.services.some((one) => (record.services ?? ["web"]).includes(one.id))));
  const { declarations, scripts } = servicePackages({ app: "memobot", deployment, needs, settings });
  return { id: commit, archive: withRootFile(gzipSync(Buffer.alloc(1024)), "commit.txt", commit).bytes, declarations, scripts, settings, env, domain: DOMAIN };
}

function setup() {
  const parts = world();
  parts.standIn.setQuota(parts.projectId, { vcpus: 128, memoryGib: 256 });
  const adapter = createMobilynetAdapter({ client: parts.client, project: parts.projectId, leases: true });
  const planNow = async (stack, record, choices = {}) => planOf({
    needs: stack.needs, record, observed: await adapter.inventory(), offer: await adapter.offer(), shared: await adapter.sharedResources(), choices
  });
  const run = async ({ stack = stackOf(), record, commit, choices = {}, records, env, report }) => {
    const plan = await planNow(stack, record, choices);
    const result = await deploy({
      adapter, needs: stack.needs, record, choices, planHash: plan.hash, release: releaseOf(commit, stack, { records, env }), holder: HOLDER,
      pause: () => parts.standIn.advance(), ...(report ? { report } : {})
    });
    return { ...result, plan };
  };
  const record = newRecord({ app: "memobot", environment: "production", provider: { id: "mobilynet", project: parts.projectId } });
  /** A hosted service of the project made by hand, outside any Deploy. */
  const byHand = async (app, name) => {
    const { hostedService } = await parts.client.project(parts.projectId).createHostedService({ app, name }, { idempotencyKey: `by-hand-${name}` });
    settle(parts.standIn);
    return hostedService;
  };
  return { ...parts, adapter, planNow, run, record, byHand };
}

/**
 * The refreshes of the two services that asked for a release task since `since` (each service's refresh count then),
 * as `[service, refresh kind, task, how it ended]`, and each service's count now, for the next call.
 */
function tasksSince(standIn, record, since = {}) {
  const counts = {};
  const tasks = ["web", "computers"].flatMap((service) => {
    const refreshes = standIn.services.refreshes(record.items[`service.${service}`].id);
    counts[service] = refreshes.length;
    return refreshes.slice(since[service] ?? 0).filter((refresh) => refresh.task).map((refresh) => [service, refresh.kind, refresh.task,
      refresh.steps.some((step) => step.step === "task_succeeded") ? "succeeded" : refresh.steps.some((step) => step.step === "task_failed") ? "failed" : "not run"]);
  });
  return { tasks, counts };
}

const resourceOf = (plan, id) => plan.resources.find((one) => one.id === id);
const itemOf = (plan, id) => plan.items.find((one) => one.kind === "resource" && one.name === id);
const codes = (plan) => plan.problems.map((one) => one.code);

test("each resource is made new while the project has no hosted service of its kind, priced at its size", async () => {
  const { planNow, record } = setup();
  const plan = await planNow(stackOf(), record);
  assert.deepEqual(plan.problems, []);
  assert.deepEqual([resourceOf(plan, "database").source, resourceOf(plan, "database").candidates], ["new", []]);
  assert.deepEqual(plan.choices.resources.database, { size: "small" }, "a new one's choice is its size, as before sources");
  assert.equal(itemOf(plan, "database").verb, "new");
  assert.ok(plan.lines.some((line) => line.item === "resource.database"));
});

test("exactly one compatible hosted service is proposed, never priced; two are not, and an incompatible kind is refused", async () => {
  const { planNow, record, byHand } = setup();
  const db = await byHand("postgresql-18", "team-db");
  const cache = await byHand("valkey-9", "team-cache");
  const one = await planNow(stackOf(), record);
  const database = resourceOf(one, "database");
  assert.equal(database.source, "existing");
  assert.equal(database.hostedServiceId, db.id);
  assert.deepEqual(database.candidates.map((candidate) => [candidate.id, candidate.name, candidate.kind, candidate.shared]), [[db.id, "team-db", "postgresql", null]]);
  assert.equal(itemOf(one, "database").verb, "connected");
  assert.equal(one.lines.some((line) => line.item === "resource.database"), false, "a hosted service connected to is not Production's to price");
  assert.equal(resourceOf(one, "files").source, "new", "no garage in the project: files is made");
  assert.deepEqual(one.problems, []);

  const asked = await planNow(stackOf(), record, { resources: { database: { source: "existing", hostedServiceId: cache.id } } });
  assert.deepEqual(codes(asked), ["production_source_incompatible"]);
  assert.match(asked.problems[0].message, /database is a postgresql and team-cache is a redis/u);

  await byHand("postgresql-18", "other-db");
  const two = await planNow(stackOf(), record);
  assert.equal(resourceOf(two, "database").source, "new", "two candidates: nothing proposed");
  assert.equal(resourceOf(two, "database").candidates.length, 2);
});

test("a hosted service another project shares is listed by name, and refused while it has no public address to reach it at", async () => {
  const { standIn, planNow, record } = setup();
  const other = standIn.addProject("Team");
  const token = standIn.addKey({ projectId: other });
  const theirs = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: token, fetch: standIn.fetch });
  const { hostedService } = await theirs.project(other).createHostedService({ app: "postgresql-18", name: "team-shared-db" }, { idempotencyKey: "theirs" });
  settle(standIn);
  const shared = await fetchJson(standIn, token, "POST", `/v1/hosted-services/${hostedService.id}/shares`, { project: standIn.projectId });
  assert.equal(shared.status, 201);

  const plan = await planNow(stackOf(), record);
  const database = resourceOf(plan, "database");
  assert.deepEqual(database.candidates.map((one) => [one.name, one.shared?.organisation, one.reachable]), [["team-shared-db", "Stand-in organisation", false]]);
  assert.equal(database.source, "new", "one it can't reach is never proposed");
  const picked = await planNow(stackOf(), record, { resources: { database: { source: "existing", hostedServiceId: hostedService.id } } });
  assert.deepEqual(codes(picked), ["production_source_unreachable"]);
  assert.match(picked.problems[0].message, /team-shared-db is shared with this project, but it has no public address/u);
});

test("a Deploy connects the chosen hosted service instead of making one, never deletes it, and lets it go when the choice changes", async () => {
  const { standIn, run, record, byHand, adapter } = setup();
  const db = await byHand("postgresql-18", "team-db");
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const item = first.record.items["resource.database"];
  assert.deepEqual([item.origin, item.id, item.providerName], ["referenced", db.id, "team-db"]);
  assert.equal(standIn.hosted.all().filter((one) => one.app === "postgresql-18").length, 1, "no memobot-database made");
  const links = standIn.hosted.service(db.id).links.filter((link) => link.state === "active");
  assert.deepEqual(links.map((link) => link.need).sort(), ["V64_DATABASE", "V64_DATABASE"]);
  const web = standIn.services.instances(first.record.items["service.web"].id).find((one) => one.rotation === "in");
  for (const name of DATABASE_NAMES) assert.equal(typeof web.environment[name], "string", `${name} is given by the link`);
  assert.equal(first.record.choices.resources.database.source, "existing");

  await assert.rejects(deleteResource(adapter, first.record, stackOf().needs, { name: "database", typed: "database" }), { code: "production_deploy_resource_not_made" });

  // Changed to a new one: a planned change, the one connected to unlinked and kept, a new one made.
  const second = await run({ record: first.record, commit: "c2", choices: { resources: { database: { source: "new" } } } });
  assert.equal(second.outcome, "live", second.message);
  const changed = itemOf(second.plan, "database");
  assert.deepEqual([changed.verb, changed.changes], ["new", [{ field: "source", from: "existing", to: "new" }]]);
  assert.match(changed.note, /team-db is disconnected from the app, never deleted/u);
  const kept = standIn.hosted.service(db.id);
  assert.equal(kept.deletedAt, undefined, "never deleted");
  assert.deepEqual(kept.links.filter((link) => ["active", "issuing"].includes(link.state)), []);
  assert.equal(second.record.items["resource.database"].origin, "made");
  assert.notEqual(second.record.items["resource.database"].id, db.id);
});

test("a resource kept outside mobilynet is bound from its settings, checked from where the app runs first, and its old hosted service kept", async () => {
  const { standIn, run, record, adapter } = setup();
  const first = await run({ record, commit: "c1" });
  assert.equal(first.outcome, "live", first.message);
  const made = first.record.items["resource.database"].id;

  const outside = stackOf({ database: { source: "outside" } });
  assert.deepEqual(outside.needs.resources.map((one) => one.id), ["files"]);
  assert.deepEqual(outside.needs.supplied.map(({ id, kind, settings, outside: kept }) => ({ id, kind, settings, kept })), [{ id: "database", kind: "postgresql", settings: DATABASE_NAMES, kept: true }]);
  // Until a Deploy lets it go, the hosted service made for it still serves the app and genesis/stack.md still names it:
  // never deleted, whatever is typed.
  await assert.rejects(deleteResource(adapter, first.record, outside.needs, { name: "database", typed: "database" }), { code: "production_deploy_resource_in_use" });
  assert.equal(standIn.hosted.service(made).deletedAt, undefined);
  // Its settings are the person's to enter: a Deploy waits for each.
  assert.deepEqual(missingSecrets({ needs: outside.needs, envRecords: ENV_RECORDS }).map((one) => one.name), DATABASE_NAMES);
  // Held as Production secrets, each goes to every service, as every service uses every resource.
  assert.deepEqual(secretServices("DB_PASSWORD", { needs: outside.needs }), ["web", "computers"]);
  assert.deepEqual(missingSecrets({ needs: outside.needs, envRecords: ENV_RECORDS, listed: DATABASE_NAMES.map((name) => ({ name })) }), []);
  // A plain Production Env entry is given only to the services it names: kept for web alone, computers still lacks it.
  const forWeb = DATABASE_NAMES.map((key) => ({ key, secret: false, services: ["web"] }));
  assert.deepEqual(missingSecrets({ needs: outside.needs, envRecords: [...ENV_RECORDS, ...forWeb] }), DATABASE_NAMES.map((name) => ({ name, services: ["computers"] })));
  // The release names no mobilynet need for it, and checks it as its probe task, its migrate task first.
  const release = releaseOf("c2", outside);
  const declaration = release.declarations.web;
  assert.deepEqual(declaration.needs.map((need) => need.as), ["V64_FILES"]);
  assert.equal(declaration.tasks.probe.command, "bash vibe64-app/probe.sh");
  assert.match(release.scripts[declaration.tasks.migrate.command.replace(/^bash /u, "")], /bash vibe64-app\/probe\.sh\nexec bash vibe64-app\/migrate/u);
  assert.ok(declaration.requiredPackages.includes("nodejs_26"));
  assert.ok(release.scripts["vibe64-app/probe/probeRunner.js"] && release.scripts["vibe64-app/probe/probe.js"] && release.scripts["vibe64-app/probe/adapters/aws/sigv4.js"]);
  assert.match(release.scripts["vibe64-app/probe/outside.mjs"], /"DB_PASSWORD"/u);
  assert.doesNotMatch(Object.values(release.scripts).join("\n"), new RegExp(PASSWORD, "u"));

  const records = [...ENV_RECORDS, ...DATABASE_NAMES.map((key) => ({ key, secret: false, services: ["web", "computers"] }))];
  const events = [];
  const beforeSecond = tasksSince(standIn, first.record).counts;
  const second = await run({ stack: outside, record: first.record, commit: "c2", records, env: { ...ENV, ...OUTSIDE_ENV }, report: (event) => events.push(event) });
  assert.equal(second.outcome, "live", second.message);
  const item = itemOf(second.plan, "database");
  assert.deepEqual([item.verb, item.changes], ["outside", [{ field: "source", from: "new", to: "outside" }]]);
  assert.match(item.note, /kept running with its data at mobilynet, never deleted/u);
  assert.equal(second.record.items["resource.database"], undefined);
  assert.equal(second.record.choices.resources.database.source, "outside");
  // Its old hosted service: unlinked, kept with its data, no longer labelled as the deployment's.
  const old = standIn.hosted.service(made);
  assert.equal(old.deletedAt, undefined);
  assert.deepEqual(old.links.filter((link) => ["active", "issuing"].includes(link.state)), []);
  assert.deepEqual(old.tags, {});
  // The check ran once, in the first release's task: its migrate task, as the new commit's migrations are due, which
  // runs the check first; no other service ran a task. The app has the outside settings under the same names.
  const secondTasks = tasksSince(standIn, second.record, beforeSecond);
  assert.equal(second.record.run.probe.state, "passed");
  assert.deepEqual(secondTasks.tasks, [[second.record.run.probe.service, "release", "migrate", "succeeded"]]);
  const web = standIn.services.instances(second.record.items["service.web"].id).find((one) => one.rotation === "in");
  assert.deepEqual(DATABASE_NAMES.map((name) => web.environment[name]), DATABASE_NAMES.map((name) => OUTSIDE_ENV[name]));
  assert.doesNotMatch(JSON.stringify(events), new RegExp(PASSWORD, "u"), "the outside password is never in the Deploy's report");

  // The next Deploy with nothing changed checks it again, the first service handed its release once more, with its
  // probe task alone, as its migrations ran: one task in all.
  const third = await run({ stack: outside, record: second.record, commit: "c2", records, env: { ...ENV, ...OUTSIDE_ENV } });
  assert.equal(third.outcome, "live", third.message);
  assert.equal(third.record.run.probe.state, "passed");
  assert.deepEqual(tasksSince(standIn, third.record, secondTasks.counts).tasks, [[third.record.run.probe.service, "release", "probe", "succeeded"]]);
  assert.equal(itemOf(third.plan, "database").verb, "kept");
});

test("a failing check blocks the Deploy with its reason, nothing goes live, and no credential is shown", async () => {
  const { standIn, run, record } = setup();
  const outside = stackOf({ database: { source: "outside" } });
  const records = [...ENV_RECORDS, ...DATABASE_NAMES.map((key) => ({ key, secret: false, services: ["web", "computers"] }))];
  const words = "db.example.net:5432 refused the username and password it was given.";
  standIn.faults.releaseTaskFails = {
    outcome: "failed",
    output: ["Checking", `vibe64-probe ${JSON.stringify({ resource: "database", ok: false, reason: "refused", words })}`]
  };
  const events = [];
  const failed = await run({ stack: outside, record, commit: "c1", records, env: { ...ENV, ...OUTSIDE_ENV }, report: (event) => events.push(event) });
  assert.equal(failed.outcome, "failed");
  assert.match(failed.message, /Vibe64 checked the services kept outside mobilynet from where the app runs, before the app used them: database: db\.example\.net:5432 refused/u);
  assert.match(failed.message, /Nothing of this release went live/u);
  assert.deepEqual(failed.record.run.probe.failed, [{ resource: "database", reason: "refused" }]);
  for (const id of ["web", "computers"]) {
    const item = failed.record.items[`service.${id}`];
    if (item) assert.equal(standIn.services.instances(item.id).filter((one) => one.rotation === "in").length, 0, `${id} serves nothing of it`);
  }
  assert.doesNotMatch(JSON.stringify(events) + failed.message, new RegExp(PASSWORD, "u"));
});

test("the release's own check refuses an outside database at an internal address, from its settings, and prints no credential", async (t) => {
  const outside = stackOf({ database: { source: "outside" } });
  const release = releaseOf("c1", outside);
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-outside-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(release.scripts).filter(([file]) => file.startsWith("vibe64-app/probe"))) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  // The task runs as the app would, with the outside database's settings under the names genesis/stack.md binds.
  const ran = spawnSync(process.execPath, ["vibe64-app/probe/outside.mjs"], {
    cwd: root, encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH, ...OUTSIDE_ENV, DB_HOST: "10.20.30.40" }
  });
  assert.equal(ran.status, 1, ran.stderr);
  assert.deepEqual(probeLinesOf(ran.stdout.split("\n")).map(({ resource, ok, reason }) => ({ resource, ok, reason })), [{ resource: "database", ok: false, reason: "internal" }]);
  assert.match(ran.stdout, /10\.20\.30\.40 is a private network address: an outside service must be reached at a public address/u);
  assert.doesNotMatch(ran.stdout + ran.stderr, new RegExp(PASSWORD, "u"));
});

test("a release that can't check its outside service from where the app runs is refused before anything is asked of the provider", async () => {
  const { adapter, planNow, record } = setup();
  const outside = stackOf({ database: { source: "outside" } });
  const release = releaseOf("c1", outside);
  for (const declaration of Object.values(release.declarations)) delete declaration.tasks.probe;
  const plan = await planNow(outside, record);
  await assert.rejects(deploy({ adapter, needs: outside.needs, record, choices: {}, planHash: plan.hash, release, holder: HOLDER }), (error) => {
    assert.equal(error.code, "production_outside_unchecked");
    assert.equal(error.message, "mobilynet can't check a service kept outside it from where the app runs yet, so database can't be used there: "
      + "choose a new or an existing one for it, then deploy to production.");
    return true;
  });
});

test("an outside secrets store's seven settings, its transit key's two among them, are the person's under the names the Stack binds, and its check reads all seven", async (t) => {
  const bindings = {
    url: "VAULT_URL", mount: "VAULT_MOUNT", path: "VAULT_PATH", roleId: "VAULT_ROLE_ID", secretId: "VAULT_SECRET_ID",
    transitMount: "VAULT_TRANSIT_MOUNT", transitKey: "VAULT_TRANSIT_KEY"
  };
  const { needs: base } = stackOf();
  const needs = needsWithSources({ ...base, resources: [...base.resources, { id: "vault", kind: "secrets", bindings }] }, { vault: { source: "outside" } });
  const [vault] = outsideResources(needs);
  assert.deepEqual([vault.id, vault.settings], ["vault", Object.values(bindings)]);
  assert.deepEqual(needs.resources.map((one) => one.id), ["database", "files"], "no hosted service, no link");
  for (const name of Object.values(bindings)) assert.deepEqual(secretServices(name, { needs }), ["web", "computers"], name);
  assert.deepEqual(missingSecrets({ needs, envRecords: ENV_RECORDS, listed: [] }).filter((one) => one.name.startsWith("VAULT_")).map((one) => one.name), Object.values(bindings));

  const { scripts } = withProbeTask({ tasks: {} }, [vault], "vibe64-app/migrate-checked.sh");
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-outside-vault-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(scripts)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  const SECRET_ID = "vault-secret-id-never-shown-3Kq";
  const env = { VAULT_URL: "https://10.9.8.7:8200", VAULT_MOUNT: "kv", VAULT_PATH: "memobot", VAULT_ROLE_ID: "role-memobot", VAULT_SECRET_ID: SECRET_ID,
    VAULT_TRANSIT_MOUNT: "transit", VAULT_TRANSIT_KEY: "memobot" };
  const check = (given) => spawnSync(process.execPath, ["vibe64-app/probe/outside.mjs"], { cwd: root, encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH, ...given } });
  // Without its transit key's settings the check refuses, naming them; with all seven it goes on (here, to the
  // address it refuses before connecting).
  const withoutTransit = check({ ...env, VAULT_TRANSIT_KEY: undefined });
  assert.equal(withoutTransit.status, 1);
  assert.deepEqual(probeLinesOf(withoutTransit.stdout.split("\n")).map(({ reason, words }) => [reason, words]), [
    ["invalid", "A secrets store needs its url, mount, path, role id, secret id, transit mount and transit key."]
  ]);
  const all = check(env);
  assert.deepEqual(probeLinesOf(all.stdout.split("\n")).map(({ resource, reason }) => [resource, reason]), [["vault", "internal"]]);
  assert.doesNotMatch(withoutTransit.stdout + withoutTransit.stderr + all.stdout + all.stderr, new RegExp(SECRET_ID, "u"));
});

test("the check's lines are read back by resource, other lines left out", () => {
  assert.deepEqual(probeLinesOf([
    "starting",
    `2026-12-05 vibe64-probe ${JSON.stringify({ resource: "database", ok: true, reason: null, words: "answered" })}`,
    "vibe64-probe not json",
    `vibe64-probe ${JSON.stringify({ resource: "files", ok: false, reason: "no_tls", words: "has no TLS" })}`
  ]), [
    { resource: "database", ok: true, reason: null, words: "answered" },
    { resource: "files", ok: false, reason: "no_tls", words: "has no TLS" }
  ]);
});

/** One request to the stand-in with a key, its status and JSON body. */
async function fetchJson(standIn, token, method, path, body) {
  const answer = await standIn.fetch(`${standIn.baseUrl}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `k-${path}` }, body: JSON.stringify(body)
  });
  return { status: answer.status, body: await answer.json() };
}
