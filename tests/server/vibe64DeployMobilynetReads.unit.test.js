import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import * as mobilynetClient from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { servicePackages } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { createMobilynetStandIn } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { settingsPerService, withRootFile } from "../../packages/vibe64-deploy/src/package.js";
import { planOf } from "../../packages/vibe64-deploy/src/plan.js";
import { LABEL, newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { deploy } from "../../packages/vibe64-deploy/src/steps.js";
import { MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { AT, SHOP, needOf, settle, upload } from "./vibe64DeployStandInHelpers.js";

// What one load of the Deploy page asks mobilynet, counted at mobilynet's stand-in. On 1 Dec one workspace sent 149
// requests in a minute as the page loaded (32 lists of one hosted service's links, 10 each of the prices and the
// catalogue): every part of the page (the card's state, the plan, the resources, the secrets) read the whole picture on
// its own, and each card the links of every project's hosted services. The project's picture is now read once and
// shared by every part of the page, and the prices, the catalogue and the regions are kept for minutes.

const { createMobilynetClient } = mobilynetClient;
// The reads every client keeps when it connects itself; a client over the stand-in keeps them when told.
const KEPT = mobilynetClient.KEPT_READS ?? { sharedMs: 5 * 60_000, pictureMs: 10_000 };

/** A shop's declaration: one web service, a PostgreSQL and a bucket. @param {string} app */
const declarationOf = (app) => ({ ...SHOP, name: app, needs: [needOf("postgresql", "DB"), needOf("s3", "FILES")] });

/**
 * The stand-in with `count` projects' Productions in Vibe64's one mobilynet project, as the Managed key holds them: each
 * a public App Service at its own domain, a PostgreSQL and a bucket linked to it, all labelled as the engine labels
 * them. Answers the stand-in, its project and, by app, each Production's resources.
 * @param {number} count
 */
async function productions(count) {
  const standIn = createMobilynetStandIn({ now: () => AT });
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
 * One load of a project's Deploy page, as the editor's Production card reads it (Online's productionEngine read and
 * snapshot, productionDomain readDomainAt, productionResources, productionService settingsOf), all at once.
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
 * @param {any} standIn @param {object} [keep]
 */
function editorOf(standIn, keep = KEPT) {
  const client = createMobilynetClient({ baseUrl: standIn.baseUrl, credential: standIn.key, fetch: standIn.fetch, keep });
  return { client, adapter: createMobilynetAdapter({ client, project: standIn.projectId }), calls: client.project(standIn.projectId) };
}

// The reads a page shares, which the whole page sends once: never one per project or per part of the page.
const SHARED = ["GET /v1/prices", "GET /v1/hosted-services/catalogue", "GET /v1/regions", "GET /v1/projects/{prj}/quotas",
  "GET /v1/projects/{prj}/services", "GET /v1/projects/{prj}/hosted-services", "GET /v1/projects/{prj}/domains", "GET /v1/projects/{prj}/routes"];

test("one load of a project's Deploy page (1 App Service, 2 hosted services, 1 domain) reads its picture once: each read once, a second load within moments none", async (t) => {
  const { standIn, shown: [shop] } = await productions(1);
  const editor = editorOf(standIn);
  const before = standIn.requests().length;
  await pageLoad(editor, shop);
  const first = standIn.requests().slice(before);
  t.diagnostic(`a page load: ${first.length} requests ${JSON.stringify(shapes(first))}`);
  assert.deepEqual(shapes(first), {
    "GET /v1/hosted-services/catalogue": 1,
    "GET /v1/hosted-services/{hs}/backups": 2,
    "GET /v1/hosted-services/{hs}/links": 2,
    "GET /v1/prices": 1,
    "GET /v1/projects/{prj}/apps/{shop0}/secrets": 1,
    "GET /v1/projects/{prj}/domains": 1,
    "GET /v1/projects/{prj}/hosted-services": 1,
    "GET /v1/projects/{prj}/quotas": 1,
    "GET /v1/projects/{prj}/routes": 1,
    "GET /v1/projects/{prj}/services": 1,
    "GET /v1/regions": 1
  });
  // The page again at once (another tab, a part read again): nothing more.
  const again = standIn.requests().length;
  await pageLoad(editor, shop);
  assert.equal(standIn.requests().length - again, 0);
});

for (const count of [2, 12]) {
  test(`the Deploy pages of ${count} projects at once in one mobilynet project read its picture once: what grows is each project's own links, backups and secrets`, async (t) => {
    const { standIn, shown } = await productions(count);
    const editor = editorOf(standIn);
    const before = standIn.requests().length;
    await Promise.all(shown.map((one) => pageLoad(editor, one)));
    const asked = standIn.requests().slice(before);
    const counted = shapes(asked);
    t.diagnostic(`${count} projects' pages: ${asked.length} requests ${JSON.stringify(counted)}`);
    for (const shape of SHARED) assert.equal(counted[shape], 1, `${shape} once`);
    // Each hosted service's links and backups once (2 a project), each app's secrets' names once.
    assert.equal(counted["GET /v1/hosted-services/{hs}/links"], 2 * count);
    assert.equal(counted["GET /v1/hosted-services/{hs}/backups"], 2 * count);
    assert.equal(asked.filter((request) => /\/apps\/[^/]+\/secrets$/u.test(request.path)).length, count);
    assert.equal(asked.length, SHARED.length + 5 * count);
  });
}

test("a change sent through the client reads the picture again; the prices, catalogue and regions are kept for minutes", async () => {
  let now = AT.getTime();
  const clock = () => now;
  const { standIn, shown: [shop] } = await productions(1);
  const editor = editorOf(standIn, { ...KEPT, now: clock });
  const { client, adapter } = editor;
  await pageLoad(editor, shop);
  const count = (shape) => shapes(standIn.requests())[shape] ?? 0;
  const listed = count("GET /v1/projects/{prj}/services");
  // A change: the next read of the picture is mobilynet's again.
  const [web] = (await adapter.inventory()).filter((thing) => thing.kind === "service");
  await client.changeService(web.id, { instances: 2 }, { idempotencyKey: "scale" });
  const [scaled] = (await adapter.inventory()).filter((thing) => thing.kind === "service");
  assert.equal(scaled.instances, 2, "what the change made is read");
  assert.equal(count("GET /v1/projects/{prj}/services"), listed + 1);
  // Past the picture's moment, it is read again; the prices are kept until their minutes pass.
  const prices = count("GET /v1/prices");
  now += KEPT.pictureMs + 1;
  await pageLoad(editor, shop);
  assert.equal(count("GET /v1/projects/{prj}/services"), listed + 2);
  assert.equal(count("GET /v1/prices"), prices);
  now += KEPT.sharedMs;
  await adapter.offer();
  assert.equal(count("GET /v1/prices"), prices + 1);
  // A read asked fresh (a Deploy's own, between its steps) is always mobilynet's.
  await adapter.inventory({ fresh: true });
  await adapter.inventory({ fresh: true });
  assert.equal(count("GET /v1/projects/{prj}/services"), listed + 4);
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
 * reads (`keep`) or not: its plan read as the card's is, then the Deploy until it is live. Answers what mobilynet was asked.
 * @param {object | null} keep
 */
async function deployPress(keep) {
  const standIn = createMobilynetStandIn({ now: () => AT });
  standIn.setQuota(standIn.projectId, { vcpus: 96, memoryGib: 192 });
  const { adapter } = editorOf(standIn, keep);
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: MEMOBOT_RESOURCES },
    section: { status: "ready", stackHash: "sha256:stack", lines: [...MEMOBOT_DEPLOYMENT_LINES], components: [], source: "project" }
  });
  const { needs } = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase });
  const settings = settingsPerService(needs, ENV_RECORDS.filter((record) => needs.services.some((one) => (record.services ?? ["web"]).includes(one.id))));
  const { declarations } = servicePackages({ app: "memobot", deployment, needs, settings });
  const release = { id: "c1", archive: withRootFile(gzipSync(Buffer.alloc(1024)), "commit.txt", "c1").bytes, declarations, settings, env: ENV, domain: DOMAIN };
  const record = newRecord({ app: "memobot", environment: "production", provider: { id: "mobilynet", project: standIn.projectId } });
  const before = standIn.requests().length;
  const [offer, observed] = await Promise.all([adapter.offer(), adapter.inventory()]);
  const plan = planOf({ needs, record, observed, offer });
  const result = await deploy({ adapter, needs, record, planHash: plan.hash, release, holder: "Vibe64 on laptop", pause: () => standIn.advance() });
  assert.equal(result.outcome, "live", result.message);
  return standIn.requests().slice(before);
}

test("a Deploy press reads the rarely changing reads once and goes on from the card's picture; each step's own read is mobilynet's", async (t) => {
  const unkept = await deployPress(null);
  const asked = await deployPress(KEPT);
  const writes = asked.filter((request) => request.method !== "GET");
  t.diagnostic(`a Deploy press, reads not kept: ${unkept.length} requests (${unkept.filter((request) => request.method !== "GET").length} writes) ${JSON.stringify(shapes(unkept))}`);
  t.diagnostic(`a Deploy press, reads kept: ${asked.length} requests (${writes.length} writes) ${JSON.stringify(shapes(asked))}`);
  const counted = shapes(asked);
  for (const shape of ["GET /v1/prices", "GET /v1/hosted-services/catalogue", "GET /v1/projects/{prj}/quotas"]) assert.equal(counted[shape], 1, `${shape} once`);
  assert.ok((counted["GET /v1/regions"] ?? 0) <= 1);
  assert.equal(writes.length, unkept.filter((request) => request.method !== "GET").length, "the same writes");
  assert.ok(asked.length < unkept.length, `fewer requests (${asked.length} against ${unkept.length})`);
});
