import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import * as mobilynetClient from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { servicePackages } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { createMobilynetStandIn } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { takeOffline } from "../../packages/vibe64-deploy/src/offline.js";
import { settingsPerService, withRootFile } from "../../packages/vibe64-deploy/src/package.js";
import { planOf } from "../../packages/vibe64-deploy/src/plan.js";
import { LABEL, newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { deploy } from "../../packages/vibe64-deploy/src/steps.js";
import { MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { AT, SHOP, needOf, refused, settle, upload } from "./vibe64DeployStandInHelpers.js";

// What one load of the Production page asks mobilynet, counted at mobilynet's stand-in. On 1 Dec one workspace sent 149
// requests in a minute as the page loaded (32 lists of one hosted service's links, 10 each of the prices and the
// catalogue): every part of the page (the card's state, the plan, the resources, the secrets) read the whole picture on
// its own, and each card the links of every project's hosted services. The project's picture is now read once and
// shared by every part of the page, and the prices, the catalogue and the regions are kept for minutes. Where mobilynet
// answers a project's overview (`GET /v1/projects/{p}/overview`), that one read is the whole picture but the backups,
// for a page and for each step of a Deploy; an older mobilynet, which has none, is asked for each list as before.

const { createMobilynetClient } = mobilynetClient;
// The reads every client keeps when it connects itself; a client over the stand-in keeps them when told.
const KEPT = mobilynetClient.KEPT_READS ?? { sharedMs: 5 * 60_000, pictureMs: 10_000 };
const OVERVIEW = "GET /v1/projects/{prj}/overview";
// The two mobilynets a client meets: one answering a project's overview, and one before it.
const MOBILYNETS = Object.freeze([Object.freeze({ overview: true, words: "mobilynet" }), Object.freeze({ overview: false, words: "an older mobilynet (before its overview)" })]);

/** A shop's declaration: one web service, a PostgreSQL and a bucket. @param {string} app */
const declarationOf = (app) => ({ ...SHOP, name: app, needs: [needOf("postgresql", "DB"), needOf("s3", "FILES")] });

/**
 * The stand-in with `count` projects' Productions in Vibe64's one mobilynet project, as the Managed key holds them: each
 * a public App Service at its own domain, a PostgreSQL and a bucket linked to it, all labelled as the engine labels
 * them; answering its project's overview unless `overview` is false (a mobilynet before it). Answers the stand-in, its
 * project and, by app, each Production's resources.
 * @param {number} count @param {{ overview?: boolean }} [mobilynet]
 */
async function productions(count, { overview = true } = {}) {
  const standIn = createMobilynetStandIn({ now: () => AT });
  standIn.faults.noOverview = !overview;
  standIn.setQuota(standIn.projectId, { machines: 1000, vcpus: 4000, memoryGib: 8000, diskGib: 100_000 });
  const maker = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: standIn.fetch });
  const production = maker.project(standIn.projectId);
  const shown = [];
  for (let index = 0; index < count; index += 1) {
    const app = `shop${index}`;
    const labels = (item) => ({ [LABEL.deployment]: `dep_${app}`, [LABEL.app]: app, [LABEL.environment]: "production", [LABEL.item]: item });
    const host = `${app}.example.com`;
    await production.createDomain(host, { idempotencyKey: `domain-${app}` });
    standIn.verifyDomain(host, standIn.projectId);
    const { release } = await production.createRelease(app, upload(declarationOf(app), "1"));
    const { service } = await production.createService({
      name: `${app}-web`, region: "us", exposure: "public", size: "a-2", instances: 1, app: { name: app, version: release.version },
      settings: { mode: "web" }, routes: [{ host, tls: "edge" }], tags: labels("service.web")
    }, { idempotencyKey: `service-${app}` });
    settle(standIn);
    const resources = [];
    for (const [hostedApp, item, need] of [["postgresql-18", "database", "DB"], ["garage-2", "files", "FILES"]]) {
      const { hostedService } = await production.createHostedService({
        app: hostedApp, name: `${app}-${item}`, region: "us", tags: labels(`resource.${item}`), links: [{ consumer: { service: service.id }, need }]
      }, { idempotencyKey: `hosted-${app}-${item}` });
      resources.push(hostedService.id);
    }
    settle(standIn);
    shown.push({ app, resources });
  }
  return { standIn, shown };
}

/**
 * One load of a project's Production page, as a host's Production card reads it (its engine's read and snapshot, the
 * domain, the resources and the service settings), all at once.
 * @param {{ adapter: any, calls: any }} editor @param {{ app: string, resources: string[] }} shown
 */
function pageLoad({ adapter, calls }, { app, resources }) {
  return Promise.all([
    // The card's state: the offer and what the project has.
    Promise.all([adapter.offer(), adapter.inventory()]),
    // The plan: the same, and Production's domain.
    Promise.all([adapter.offer(), adapter.inventory(), calls.listDomains(), calls.listRoutes()]),
    // The resources: each one's links and backups.
    ...resources.map((id) => Promise.all([adapter.listLinks(id), adapter.backupsOf(id)])),
    // The release's settings: the secrets' names and the region's settings and secrets an App Service holds.
    adapter.secretsOf({ app }).list(),
    adapter.serviceSettingsMax(),
    // The secrets panel.
    adapter.secretsOf({ app }).list()
  ]);
}

/** Each request's shape, its ids taken out, and how many times it was sent. @param {any[]} requests */
function shapes(requests) {
  const counted = new Map();
  for (const request of requests) {
    const shape = `${request.method} ${request.path.replace(/\/(prj|svc|hs|shop\d+)[A-Za-z0-9_-]*/gu, "/{$1}")}`;
    counted.set(shape, (counted.get(shape) ?? 0) + 1);
  }
  return Object.fromEntries([...counted].sort(([one], [other]) => one.localeCompare(other)));
}

/**
 * A client of the Managed key as the editor keeps it, over the stand-in, with its adapter and its project's calls.
 * @param {any} standIn @param {object} [keep] @param {string} [key]
 */
function editorOf(standIn, keep = KEPT, key = standIn.key) {
  const client = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: key, fetch: standIn.fetch, keep });
  return { client, adapter: createMobilynetAdapter({ client, project: standIn.projectId }), calls: client.project(standIn.projectId) };
}

// The reads a page shares, which the whole page sends once: never one per project or per part of the page.
const SHARED = ["GET /v1/prices", "GET /v1/hosted-services/catalogue", "GET /v1/regions", "GET /v1/projects/{prj}/quotas",
  "GET /v1/projects/{prj}/services", "GET /v1/projects/{prj}/hosted-services", "GET /v1/projects/{prj}/domains", "GET /v1/projects/{prj}/routes"];
// What a page sends beside the project's picture: the prices, the catalogue and the regions, kept for minutes.
const RARE = { "GET /v1/hosted-services/catalogue": 1, "GET /v1/prices": 1, "GET /v1/regions": 1 };

for (const { overview, words } of MOBILYNETS) {
  test(`one load of a project's Production page (1 App Service, 2 hosted services, 1 domain) at ${words} reads its picture once: a second load within moments reads nothing`, async (t) => {
    const { standIn, shown: [shop] } = await productions(1, { overview });
    const editor = editorOf(standIn);
    const before = standIn.requests().length;
    await pageLoad(editor, shop);
    const first = standIn.requests().slice(before);
    t.diagnostic(`a page load: ${first.length} requests ${JSON.stringify(shapes(first))}`);
    assert.deepEqual(shapes(first), overview
      // The overview, and each hosted service's backups, which it only counts.
      ? { ...RARE, [OVERVIEW]: 1, "GET /v1/hosted-services/{hs}/backups": 2 }
      // Each list once, as before the overview, and the overview asked once, which this mobilynet doesn't answer.
      : {
        ...RARE,
        [OVERVIEW]: 1,
        "GET /v1/hosted-services/{hs}/backups": 2,
        "GET /v1/hosted-services/{hs}/links": 2,
        "GET /v1/projects/{prj}/apps/{shop0}/secrets": 1,
        "GET /v1/projects/{prj}/domains": 1,
        "GET /v1/projects/{prj}/hosted-services": 1,
        "GET /v1/projects/{prj}/quotas": 1,
        "GET /v1/projects/{prj}/routes": 1,
        "GET /v1/projects/{prj}/services": 1
      });
    // The page again at once (another tab, a part read again): nothing more.
    const again = standIn.requests().length;
    await pageLoad(editor, shop);
    assert.equal(standIn.requests().length - again, 0);
  });

  for (const count of [2, 12]) {
    test(`the Production pages of ${count} projects at once in one mobilynet project at ${words} read its picture once: what grows is each project's own backups (and, before the overview, links and secrets)`, async (t) => {
      const { standIn, shown } = await productions(count, { overview });
      const editor = editorOf(standIn);
      const before = standIn.requests().length;
      await Promise.all(shown.map((one) => pageLoad(editor, one)));
      const asked = standIn.requests().slice(before);
      const counted = shapes(asked);
      t.diagnostic(`${count} projects' pages: ${asked.length} requests ${JSON.stringify(counted)}`);
      assert.equal(counted[OVERVIEW], 1, "the overview asked once");
      assert.equal(counted["GET /v1/hosted-services/{hs}/backups"], 2 * count);
      if (overview) {
        assert.deepEqual(counted, { ...RARE, [OVERVIEW]: 1, "GET /v1/hosted-services/{hs}/backups": 2 * count });
        return;
      }
      for (const shape of SHARED) assert.equal(counted[shape], 1, `${shape} once`);
      // Each hosted service's links once (2 a project), each app's secrets' names once.
      assert.equal(counted["GET /v1/hosted-services/{hs}/links"], 2 * count);
      assert.equal(asked.filter((request) => /\/apps\/[^/]+\/secrets$/u.test(request.path)).length, count);
      assert.equal(asked.length, SHARED.length + 1 + 5 * count);
    });
  }

  test(`at ${words}, a change sent through the client reads the picture again; the prices, catalogue and regions are kept for minutes`, async () => {
    let now = AT.getTime();
    const clock = () => now;
    const { standIn, shown: [shop] } = await productions(1, { overview });
    const editor = editorOf(standIn, { ...KEPT, now: clock });
    const { client, adapter } = editor;
    await pageLoad(editor, shop);
    const count = (shape) => shapes(standIn.requests())[shape] ?? 0;
    // What reads the picture: the overview, or before it the App Services' list.
    const picture = overview ? OVERVIEW : "GET /v1/projects/{prj}/services";
    const listed = count(picture);
    // A change: the next read of the picture is mobilynet's again.
    const [web] = (await adapter.inventory()).filter((thing) => thing.kind === "service");
    await client.changeService(web.id, { instances: 2 }, { idempotencyKey: "scale" });
    const [scaled] = (await adapter.inventory()).filter((thing) => thing.kind === "service");
    assert.equal(scaled.instances, 2, "what the change made is read");
    assert.equal(count(picture), listed + 1);
    // Each caller has its own copy of what it read.
    scaled.labels.changed = "by a caller";
    const [again] = (await adapter.inventory()).filter((thing) => thing.kind === "service");
    assert.equal(again.labels.changed, undefined);
    assert.equal(count(picture), listed + 1);
    // Past the picture's moment, it is read again; the prices are kept until their minutes pass.
    const prices = count("GET /v1/prices");
    now += KEPT.pictureMs + 1;
    await pageLoad(editor, shop);
    assert.equal(count(picture), listed + 2);
    assert.equal(count("GET /v1/prices"), prices);
    now += KEPT.sharedMs;
    await adapter.offer();
    assert.equal(count("GET /v1/prices"), prices + 1);
    // The offer's quotas: the overview's, past the picture's moment; before the overview, the quotas' own read.
    assert.equal(count(picture), listed + (overview ? 3 : 2));
    // A read asked fresh (a Deploy's own, between its steps) is always mobilynet's.
    await adapter.inventory({ fresh: true });
    await adapter.inventory({ fresh: true });
    assert.equal(count(picture), listed + (overview ? 5 : 4));
    // An older mobilynet is asked for the overview once, then again only once its minutes have passed: at the offer.
    if (!overview) assert.equal(count(OVERVIEW), 2);
  });
}

test("the overview answers each list as the list does, each caller its own copy, a hosted service it doesn't list from its own list", async () => {
  const { standIn, shown } = await productions(2);
  const plain = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: standIn.fetch });
  const listing = plain.project(standIn.projectId);
  await listing.putAppSecret("shop1", "API_TOKEN", "token-1", { idempotencyKey: "secret-1" });
  await listing.putAppSecret("shop1", "MAIL_KEY", "mail-1", { idempotencyKey: "secret-2" });
  standIn.hosted.setBackups(shown[0].resources[0], {
    bases: [{ at: "2026-11-19T04:00:00.000Z" }],
    disk: { enabled: true, available: true, server: "making", everyHours: 24, failure: null, held: null, newest: null, storedBytes: 1, backups: [{ label: "d1", at: "2026-11-19T03:00:00.000Z", restorableUntil: "2026-12-19T03:00:00.000Z" }] }
  });
  const { calls } = editorOf(standIn);
  const tags = { [LABEL.deployment]: "dep_shop1" };
  const before = standIn.requests().length;
  const [services, tagged, hosted, domains, routes, quotas, secrets, none, links] = await Promise.all([
    calls.listServices(), calls.listServices({ tags }), calls.listHostedServices(), calls.listDomains(), calls.listRoutes(), calls.readQuotas(),
    calls.listAppSecrets("shop1"), calls.listAppSecrets("shop0"), Promise.all(shown.flatMap((one) => one.resources).map((id) => calls.listHostedLinks(id)))
  ]);
  assert.deepEqual(shapes(standIn.requests().slice(before)), { [OVERVIEW]: 2 }, "the overview, and the overview of the tagged ones");
  assert.deepEqual(standIn.requests().filter((request) => request.path.endsWith("/overview")).map((request) => request.query.tag ?? []), [[], ["vibe64-deployment:dep_shop1"]]);
  const since = standIn.requests().length;
  assert.deepEqual(services, await listing.listServices());
  assert.deepEqual(tagged, await listing.listServices({ tags }));
  assert.deepEqual(hosted, await listing.listHostedServices());
  assert.deepEqual(domains, await listing.listDomains());
  assert.deepEqual(routes, await listing.listRoutes());
  assert.deepEqual(quotas, await listing.readQuotas());
  assert.deepEqual(secrets.map((one) => one.name), ["API_TOKEN", "MAIL_KEY"]);
  assert.deepEqual(secrets, await listing.listAppSecrets("shop1"));
  assert.deepEqual(none, await listing.listAppSecrets("shop0"));
  assert.deepEqual(links, await Promise.all(shown.flatMap((one) => one.resources).map((id) => plain.listHostedLinks(id))));
  assert.ok(links.every((held) => held.length === 1));
  // The overview counts the backups the hosted service's own read holds.
  const overview = await (await standIn.fetch(`${standIn.baseUrl}/v1/projects/${standIn.projectId}/overview`, { headers: { authorization: `Bearer ${standIn.key}` } })).json();
  assert.deepEqual(overview.hostedServices.find((one) => one.id === shown[0].resources[0]).backups, {
    enabled: true, latestPoint: null, lastFailure: null, bases: { count: 1, newestAt: "2026-11-19T04:00:00.000Z" }, disk: { count: 1, newestAt: "2026-11-19T03:00:00.000Z" }
  });
  assert.deepEqual([overview.project, overview.filter, overview.version.length], [{ id: standIn.projectId, name: "Production" }, null, 32]);
  const asked = standIn.requests().length;
  // Each caller its own copy.
  hosted[0].name = "changed by a caller";
  links[0][0].state = "changed by a caller";
  assert.notEqual((await calls.listHostedServices())[0].name, "changed by a caller");
  assert.notEqual((await calls.listHostedLinks(shown[0].resources[0]))[0].state, "changed by a caller");
  assert.equal(standIn.requests().length, asked);
  // A hosted service the overview doesn't list (none such, or another project's) is its own list's: refused as it is.
  assert.equal((await refused(calls.listHostedLinks("hs_none"))).status, 404);
  assert.ok(standIn.requests().slice(since).some((request) => request.path === "/v1/hosted-services/hs_none/links"));
  // So is an app's name that mobilynet's list of an app's secrets refuses, which the overview can't say.
  await calls.listAppSecrets("Shop");
  assert.ok(standIn.requests().slice(since).some((request) => request.path.endsWith("/apps/Shop/secrets")));
});

test("a part the key can't read is read from its own list, which refuses it as before; a key holding none of the lists' scopes reads its quotas as before and isn't asked for the overview again for minutes", async () => {
  const { standIn } = await productions(1);
  const projectId = standIn.projectId;
  const services = editorOf(standIn, KEPT, standIn.addKey({ projectId, scopes: ["services:read", "network:read"] }));
  const before = standIn.requests().length;
  const [listed, hosted] = await Promise.all([services.calls.listServices(), refused(services.calls.listHostedServices())]);
  assert.equal(listed.length, 1);
  assert.deepEqual([hosted.status, hosted.code], [403, "scope_missing"]);
  assert.deepEqual(shapes(standIn.requests().slice(before)), { [OVERVIEW]: 1, "GET /v1/projects/{prj}/hosted-services": 1 });
  const blind = editorOf(standIn, KEPT, standIn.addKey({ projectId, scopes: ["usage:read"] }));
  const since = standIn.requests().length;
  assert.equal((await blind.calls.readQuotas()).length, 4);
  assert.equal((await refused(blind.calls.listServices())).code, "scope_missing");
  assert.deepEqual(shapes(standIn.requests().slice(since)), { [OVERVIEW]: 1, "GET /v1/projects/{prj}/quotas": 1, "GET /v1/projects/{prj}/services": 1 });
});

test("a project past the overview's most is read from its lists, and the overview isn't asked again for minutes", async () => {
  let now = AT.getTime();
  const { standIn, shown: [shop] } = await productions(1);
  standIn.faults.overviewTooLarge = true;
  const editor = editorOf(standIn, { ...KEPT, now: () => now });
  const before = standIn.requests().length;
  const observed = await editor.adapter.inventory();
  assert.equal(observed.length, 3);
  assert.deepEqual(shapes(standIn.requests().slice(before)), {
    [OVERVIEW]: 1, "GET /v1/hosted-services/{hs}/links": 2, "GET /v1/projects/{prj}/hosted-services": 1, "GET /v1/projects/{prj}/services": 1
  });
  now += KEPT.pictureMs + 1;
  await pageLoad(editor, shop);
  now += KEPT.sharedMs;
  await editor.adapter.inventory();
  assert.equal(shapes(standIn.requests().slice(before))[OVERVIEW], 2, "asked again once its minutes passed");
});

// A Deploy of the two-service Stack (deploySteps' memobot: 2 App Services, a PostgreSQL and a bucket, 1 domain).
const DOMAIN = "memobot.example.com";
const ENV_RECORDS = [{ key: "STRIPE_SECRET_KEY", secret: true, services: ["web"] }, { key: "MEMOBOT_OWNERS", secret: false }, { key: "MEMOBOT_MAX_COMPUTERS", secret: false, services: ["computers"] }];
const ENV = {
  AUTH_LOCAL_SESSION_SECRET: "session-1", MEMOBOT_VAULT_KEY: "vault-1", AUTH_LOCAL_SECOND_FACTOR_KEY: "second-1",
  MEMOBOT_FILES_PASSPHRASE: "files-1", MEMOBOT_COMPUTERS_SECRET: "computers-1", AUTH_LOCAL_SETUP_CODE: "setup-1",
  STRIPE_SECRET_KEY: "sk_test_1", MEMOBOT_OWNERS: "owner@example.com", MEMOBOT_MAX_COMPUTERS: "4"
};

/**
 * The owner's Deploy press of the two-service Stack on a mobilynet with nothing of it yet, through a client keeping its
 * reads (`keep`) or not, at a mobilynet answering its overview or not: its plan read as the card's is, then the Deploy
 * until it is live. Answers what mobilynet was asked and how many times the Deploy read the picture.
 * @param {object | null} keep @param {{ overview?: boolean }} [mobilynet]
 */
async function deployPress(keep, { overview = true } = {}) {
  // Its world moves on at each pause alone: a read held for a change between them waits its 20 seconds, of 5 ms each.
  const standIn = createMobilynetStandIn({ now: () => AT, secondMs: 5 });
  standIn.faults.noOverview = !overview;
  standIn.setQuota(standIn.projectId, { vcpus: 96, memoryGib: 192 });
  const { adapter: plain } = editorOf(standIn, keep);
  let inventories = 0;
  const adapter = Object.freeze({
    ...plain,
    inventory: (asked) => {
      inventories += 1;
      return plain.inventory(asked);
    }
  });
  const before = standIn.requests().length;
  const { result } = memobotDeploy(adapter, standIn, { pause: () => standIn.advance() });
  const { outcome, message } = await result;
  assert.equal(outcome, "live", message);
  return { asked: standIn.requests().slice(before), inventories };
}

/**
 * The owner's Deploy of the two-service Stack on a mobilynet with nothing of it yet: its plan read as the card's is, then
 * the Deploy with `options` (its pause, report, stop and signal). Answers the Deploy's result.
 * @param {any} adapter @param {any} standIn @param {object} options
 */
function memobotDeploy(adapter, standIn, options) {
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: MEMOBOT_RESOURCES },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  const { needs } = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase });
  const settings = settingsPerService(needs, ENV_RECORDS.filter((record) => needs.services.some((one) => (record.services ?? ["web"]).includes(one.id))));
  const { declarations } = servicePackages({ app: "memobot", deployment, needs, settings });
  const release = { id: "c1", archive: withRootFile(gzipSync(Buffer.alloc(1024)), "commit.txt", "c1").bytes, declarations, settings, env: ENV, domain: DOMAIN };
  const record = newRecord({ app: "memobot", environment: "production", provider: { id: "mobilynet", project: standIn.projectId } });
  const result = Promise.all([adapter.offer(), adapter.inventory()]).then(([offer, observed]) => {
    const plan = planOf({ needs, record, observed, offer });
    return deploy({ adapter, needs, record, planHash: plan.hash, release, holder: "Vibe64 on laptop", ...options });
  });
  return { result };
}

test("a Deploy press reads the rarely changing reads once and goes on from the card's picture; each step's own read is mobilynet's, one read of its overview", async (t) => {
  const { asked: unkept } = await deployPress(null);
  const { asked: older } = await deployPress(KEPT, { overview: false });
  const { asked, inventories } = await deployPress(KEPT);
  const writes = (requests) => requests.filter((request) => request.method !== "GET");
  for (const [words, requests] of [["reads not kept", unkept], ["reads kept, an older mobilynet", older], ["reads kept, mobilynet's overview", asked]]) {
    t.diagnostic(`a Deploy press, ${words}: ${requests.length} requests (${writes(requests).length} writes) ${JSON.stringify(shapes(requests))}`);
  }
  for (const [requests, shared] of [[older, ["GET /v1/projects/{prj}/quotas"]], [asked, [OVERVIEW]]]) {
    const counted = shapes(requests);
    for (const shape of ["GET /v1/prices", "GET /v1/hosted-services/catalogue"]) assert.equal(counted[shape], 1, `${shape} once`);
    for (const shape of shared) assert.ok(counted[shape] >= 1, `${shape} read`);
    assert.ok((counted["GET /v1/regions"] ?? 0) <= 1);
    assert.equal(writes(requests).length, writes(unkept).length, "the same writes");
  }
  assert.ok(older.length < unkept.length, `fewer requests kept (${older.length} against ${unkept.length})`);
  assert.ok(asked.length < older.length, `fewer requests on the overview (${asked.length} against ${older.length})`);
  // On the overview, the picture's lists are never read, and each read of the picture (the card's, then each step's) is
  // one read of the overview, or none.
  const counted = shapes(asked);
  for (const shape of ["GET /v1/projects/{prj}/services", "GET /v1/projects/{prj}/hosted-services", "GET /v1/hosted-services/{hs}/links", "GET /v1/projects/{prj}/quotas"]) {
    assert.equal(counted[shape], undefined, `no ${shape}`);
  }
  t.diagnostic(`${inventories} reads of the picture, ${counted[OVERVIEW]} reads of the overview`);
  assert.ok(counted[OVERVIEW] <= inventories, `${counted[OVERVIEW]} reads of the overview for ${inventories} reads of the picture`);
});

// A Deploy waiting for mobilynet (a build queued, a resource booting) reads its overview again only once it changed:
// the read after a wait asks `since` the version it read last and to `wait` (mobilynet's docs/stages/project-overview.md,
// "Waiting for a change"), and mobilynet holds it until something changes, 20 seconds at most. A Stop cuts such a read
// short. Before, it read the overview again after every pause (the host's 5 seconds), changed or not.

/**
 * The two-service Stack's Deploy at a mobilynet where nothing changes (nothing advances and its builds wait), whose
 * seconds take `secondMs` (a held read's), its pauses `pauseMs`: reads of the overview as sent (`reads`, each at which
 * of the stand-in's seconds and whether it waits), the stand-in's seconds gone by (`seconds()`: its pauses' and its
 * held reads', counted, never timed, so a loaded machine changes no count), the first wait (`waiting`), `stop()` (the
 * owner's Stop: its signal aborted, then asked at the next step) and the Deploy's `result`. `dropWait` asks every read
 * as before, never to wait.
 * @param {{ secondMs: number, pauseMs: number, dropWait?: boolean }} options
 */
function waitingDeploy({ secondMs, pauseMs, dropWait = false }) {
  const standIn = createMobilynetStandIn({ now: () => AT, secondMs });
  standIn.faults.buildsWait = true;
  standIn.setQuota(standIn.projectId, { vcpus: 96, memoryGib: 192 });
  const reads = [];
  let seconds = 0;
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    const overview = url.pathname.endsWith("/overview");
    if (overview) reads.push({ second: seconds, waits: url.searchParams.has("wait") });
    const answer = await standIn.fetch(input, init);
    // The Deploy's one read at a time: the stand-in's seconds this read was held.
    if (overview && url.searchParams.has("wait")) seconds += standIn.heldSeconds();
    return answer;
  };
  const client = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch, keep: KEPT });
  const plain = createMobilynetAdapter({ client, project: standIn.projectId });
  const adapter = dropWait ? Object.freeze({ ...plain, inventory: (asked = {}) => plain.inventory({ ...asked, wait: false }) }) : plain;
  const controller = new AbortController();
  let asked = false;
  let stopping = false;
  let waited;
  const waiting = new Promise((resolve) => { waited = resolve; });
  const { result } = memobotDeploy(adapter, standIn, {
    signal: controller.signal,
    report: (event) => { if (event.kind === "wait") waited(); },
    stopAsked: () => {
      if (!asked) return false;
      asked = false;
      return true;
    },
    // A pause after the Stop takes no time: the Deploy's end is timed from the Stop.
    pause: async () => {
      if (stopping) return;
      await sleep(pauseMs);
      seconds += pauseMs / secondMs;
    }
  });
  const stop = () => {
    stopping = true;
    asked = true;
    controller.abort();
  };
  return { standIn, reads, seconds: () => seconds, waiting, stop, result };
}

test("mobilynet's stand-in holds an overview read asked since its version until it changes, answers it at its deadline whatever it is, ends it when its asker does, and refuses a wait past 25 seconds", async () => {
  const standIn = createMobilynetStandIn({ now: () => AT, secondMs: 20 });
  const read = (query, init) => standIn.fetch(`${standIn.baseUrl}/v1/projects/${standIn.projectId}/overview?${new URLSearchParams(query)}`, {
    headers: { authorization: `Bearer ${standIn.key}` }, ...init
  });
  const { version } = await (await read({})).json();
  assert.equal((await (await read({ since: "another", wait: "20" })).json()).version, version, "a version that differs is answered at once");
  assert.equal(standIn.heldSeconds(), 0, "a version that differs is answered at once");

  assert.equal((await (await read({ since: version, wait: "2" })).json()).version, version, "nothing changed: answered at its deadline");
  assert.equal(standIn.heldSeconds(), 2, "held for its two seconds");

  const held = read({ since: version, wait: "20" });
  await until(() => standIn.holding() === 1);
  await createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: standIn.fetch }).project(standIn.projectId)
    .createDomain("held.example.com", { idempotencyKey: "change" });
  const changed = await (await held).json();
  assert.notEqual(changed.version, version, "a change ends the wait");
  assert.equal(standIn.holding(), 0);

  const asker = new AbortController();
  const cut = read({ since: changed.version, wait: "20" }, { signal: asker.signal });
  await until(() => standIn.holding() === 1);
  asker.abort();
  assert.equal((await cut.then(() => null, (error) => error))?.name, "AbortError");
  assert.equal(standIn.holding(), 0);

  for (const wait of ["26", "soon"]) {
    const refused = await read({ since: version, wait });
    assert.deepEqual([refused.status, (await refused.json()).error.code], [400, "invalid_request"], wait);
  }
});

test("a Stop while the Deploy's read waits at mobilynet for a change ends the Deploy at once, the read cut short", async (t) => {
  // Each second of the stand-in a real one: a read held now waits 20 of them unless something ends it, so a Deploy
  // that ended only when its read did would run past the test's own 10 seconds.
  const run = waitingDeploy({ secondMs: 1000, pauseMs: 50 });
  try {
    await until(() => run.standIn.holding() === 1, 5000);
  } catch (error) {
    run.stop();
    await run.result.catch(() => {});
    throw new Error(`no read of the Deploy waited at mobilynet: ${run.reads.length} reads, none held (${error.message})`);
  }
  const asked = Date.now();
  run.stop();
  const result = await run.result;
  const took = Date.now() - asked;
  t.diagnostic(`the Deploy ended ${took} ms after the Stop`);
  assert.equal(result.outcome, "stopped", result.message);
  assert.equal(run.standIn.holding(), 0, "no read is held");
});

test("while nothing changes, a Deploy that waits reads mobilynet's overview a few times a minute where it read it after every 5-second pause", async (t) => {
  // A stand-in second takes 20 ms: the host's 5-second pause 100 ms, mobilynet's 20-second wait 400 ms. The minute is
  // the stand-in's, counted in its pauses and held seconds (waitingDeploy's seconds()), never in real time, so a slow
  // machine changes no count.
  const secondMs = 20;
  const minute = async (dropWait) => {
    const run = waitingDeploy({ secondMs, pauseMs: 5 * secondMs, dropWait });
    await run.waiting;
    const from = run.reads.length;
    const start = run.seconds();
    try {
      await until(() => run.seconds() >= start + 60, 4000);
    } finally {
      run.stop();
    }
    assert.equal((await run.result).outcome, "stopped");
    return run.reads.slice(from).filter((read) => read.second < start + 60);
  };
  const before = await minute(true);
  const after = await minute(false);
  t.diagnostic(`reads of the overview in a minute while nothing changes: ${before.length} reading after every pause, ${after.length} waiting for a change`);
  assert.ok(before.length >= 8, `${before.length} reads after every pause`);
  assert.ok(after.length <= 4, `${after.length} reads waiting for a change`);
  assert.ok(after.every((read) => read.waits), "each read in the wait waited for a change");
});

test("a read that waits asks since the version its own reader read last: another Deploy's read in between, or a page's, never makes it miss a change", async () => {
  const standIn = createMobilynetStandIn({ now: () => AT });
  const { adapter, calls } = editorOf(standIn);
  const versionNow = async () => (await (await standIn.fetch(`${standIn.baseUrl}/v1/projects/${standIn.projectId}/overview`, {
    headers: { authorization: `Bearer ${standIn.key}` }
  })).json()).version;
  const [one, other] = [new AbortController().signal, new AbortController().signal];
  await adapter.inventory({ fresh: true, signal: one });
  const read = await versionNow();
  // The project changes; another Deploy reads it, and a page.
  await calls.createDomain("later.example.com", { idempotencyKey: "later" });
  await adapter.inventory({ fresh: true, signal: other });
  await adapter.inventory();
  const before = standIn.requests().length;
  await adapter.inventory({ fresh: true, wait: true, signal: one });
  const asked = standIn.requests().slice(before).filter((request) => request.path.endsWith("/overview"));
  assert.deepEqual(asked.map((request) => [request.query.since, request.query.wait]), [[[read], ["20"]]], "since its own read");
  assert.notEqual(await versionNow(), read);
});

test("Take offline reads mobilynet's overview again only once it changed: each read after its first waits for a change", async () => {
  const standIn = createMobilynetStandIn({ now: () => AT, secondMs: 5 });
  standIn.setQuota(standIn.projectId, { vcpus: 96, memoryGib: 192 });
  const { adapter } = editorOf(standIn);
  const { result } = memobotDeploy(adapter, standIn, { pause: () => standIn.advance() });
  const { outcome, record, message } = await result;
  assert.equal(outcome, "live", message);
  const before = standIn.requests().length;
  await takeOffline(adapter, record, { pause: () => standIn.advance() });
  const reads = standIn.requests().slice(before).filter((request) => request.method === "GET" && request.path.endsWith("/overview"));
  assert.ok(reads.length >= 2, `${reads.length} reads of the overview`);
  assert.deepEqual(reads.map((request) => Boolean(request.query.wait)), [false, ...reads.slice(1).map(() => true)]);
});

/** Waits until `holds` answers true, a few ms at a time, at most `ms`. @param {() => boolean} holds @param {number} [ms] */
async function until(holds, ms = 2000) {
  const end = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > end) throw new Error(`not so after ${ms} ms`);
    await sleep(5);
  }
}
