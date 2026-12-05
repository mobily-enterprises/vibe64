// The mobilynet adapter: what the engine's plan and steps ask of a provider, in mobilynet's calls (client.js), for one
// mobilynet project and region. Each service is an App Service and each resource a hosted service of mobilynet's
// catalogue (its interface the resource's kind: mysql, postgresql, redis, s3 for a bucket, secrets), linked to every service
// under the resource's need (V64_<ID>). Its offer is mobilynet's App Service instance sizes with their list prices, the
// load balancer's and each hosted app's sizes, and the project's quotas with their use; its inventory every App Service
// and hosted service of the project with its mobilynet tags as the engine's labels (what the steps make carries the
// engine's labels, record.js labelsFor, as its tags), the only things the steps act on being those the record holds,
// each hosted service Vibe64 made with the links mobilynet holds of it, which the steps believe over the record's.
// Every App Service it makes drains for mobilynet's shortest time (DRAIN_SECONDS).
//
// A held refresh (mobilynet's M-B, its docs/stages/held-refresh.md): an App Service made, or handed a release, with
// `hold` builds its refresh, then waits with its build passed and nothing started (no release task, no instance) until
// startRefresh, so the links made while it waits (against the release it moves to, M14) are in its first instances
// however soon mobilynet would start them (a reused build starts them as the refresh starts). Its `startRefresh` is
// what tells the engine that mobilynet holds a refresh (steps.js).
//
// The domain: a public App Service asks for the domain's name, and each of the domain's other names, in its `routes`,
// and mobilynet sends each name's route to it, making the route or taking the one the name has (kept, sending to
// nothing, after Take offline; or moved with `take` from the public service it replaces: takeDomain). The route is the name's: its `target`, the CNAME the owner
// adds once, is its own name (`rte-…`), which stays through Take offline, every Deploy and a replaced App Service
// (domainRecords). A mobilynet whose service routes still answer the service's own name (`svc-…`) gives no target.
//
// Leases: mobilynet has none yet. The lease calls (client.js takeLease, renewLease, releaseLease) exist in the shape
// the engine asks mobilynet for, and its stand-in answers them; until mobilynet builds them, an adapter made without
// `leases: true` takes none, which is safe only while one editor deploys a project's environment (Managed today:
// the workspace's own editor is the only writer).
//
// A signed release (prebuilt.js): one signed prebuilt release of an app a machine of the project runs, the machines'
// apps and the project's release keys, which a Production of a signed release asks for, and nothing of the above.
//
// Production's secrets (secrets.js): the deployment's app's secrets at mobilynet, which every App Service of the
// deployment takes as its next release or settings refresh starts. Each build runs an app of its own (`<app>-<lead>`,
// builds.js), so every App Service the adapter makes names the deployment's app (its `vibe64-app` label) as the app it
// takes secrets from (`secretsApp`), and one made before names it once, before its next release or settings refresh.
// Of them it takes only those the engine's `secretRefs` for it name (`appSecretNames`, sorted), named the same way, in
// the one PATCH beside the app, whenever they differ. mobilynet takes their values as they are then, and each service
// reports the revisions it took (`appSecrets`, the inventory's `secretRevisions`). A mobilynet before it named them
// (APP_SECRET_NAMES_SINCE) shows no `appSecretNames` and refuses the field: the adapter refuses first, naming it.
import { LABEL } from "../../record.js";
import { LINK_NEEDS_RELEASE } from "../../steps.js";
import { MOBILYNET_INTERFACES, SERVICE_SETTINGS_FALLBACK, needAs, serviceUpload } from "./declaration.js";
import { createPrebuiltCalls } from "./prebuilt.js";
import { PROBE_LINE, probeLinesOf } from "./probeTask.js";
import { mobilynetSecretsOf } from "./secrets.js";

/** The app secrets' names a service takes (`appSecretNames`): its `secretRefs`' names, sorted. @param {ReadonlyArray<{ name: string }>} refs */
const appSecretNamesOf = (refs) => [...new Set(refs.map((ref) => ref.name))].sort();
// The mobilynet from which an App Service names the app secrets it takes, and shows them (`appSecretNames`).
const APP_SECRET_NAMES_SINCE = "mobilynet 2f1140f8f";

/** The refusal of a mobilynet before APP_SECRET_NAMES_SINCE, which a Deploy giving each service its own secrets needs. */
function appSecretNamesMissing(cause = null) {
  return Object.assign(new Error(`mobilynet here doesn't yet take the app secrets each App Service takes (appSecretNames), which a Deploy giving each `
    + `service its own Production secrets needs: it needs ${APP_SECRET_NAMES_SINCE} or later. Deploy to production again once mobilynet is updated.`),
  { code: "mobilynet_app_secret_names_missing", retryable: false, status: 409, ...(cause ? { cause } : {}) });
}

/** Whether mobilynet showed an App Service as one before APP_SECRET_NAMES_SINCE does: without `appSecretNames`. @param {any} service */
const showsNoAppSecretNames = (service) => !Object.hasOwn(service ?? {}, "appSecretNames");

const RESOURCE_KIND_OF = Object.freeze(Object.fromEntries(Object.entries(MOBILYNET_INTERFACES).map(([kind, name]) => [name, kind])));
// mobilynet's names for an App Service and a hosted service: 1 to 64 lowercase letters, digits and hyphens.
const HOSTED_NAME_MAX = 40;
// How mobilynet counts against its project's quotas (engine-support M12): an App Service's instances, each its size's
// vCPUs and memory; a hosted service's machine, with its vCPUs, memory and data disk.
const QUOTA_COUNTS = Object.freeze({ service: Object.freeze(["vcpus", "memoryGib"]), resource: Object.freeze(["machines", "vcpus", "memoryGib", "diskGib"]) });
// An instance leaving (a count lowered, a refresh replacing it, its service deleted) leaves the load balancer and gets
// this long to finish the requests it has, then a stop signal and as long again: mobilynet's shortest drain, which
// genesis/stack.md has no line to change.
const DRAIN_SECONDS = 30;
// A route's own name, which stays while the route does, where a service's own name (`svc-…`) changes with the service.
const ROUTE_NAME = /^rte-/u;
// The states in which mobilynet holds a link (hostedLinks.js HELD): its consumer has or is being given its need's
// settings, and a second link of that need is refused (`need_linked`). One `revoking` or `revoked` has ended: removed,
// or ended with a refresh of its consumer that failed or was aborted, which ends every link the release the consumer
// still runs doesn't name (engine-support M14), whichever Deploy made it.
const HELD_LINK_STATES = Object.freeze(["issuing", "active", "failed"]);
// A refresh past its build (refreshProgress): rolling or aborting, or with a step from its build's pass on (its release
// task's, its new instances').
const PAST_BUILD_STATES = Object.freeze(["rolling", "aborting", "succeeded"]);
const PAST_BUILD_STEP = /^(?:build_passed|task_|instance_)/u;

/** A refresh or build that ended already (`409`) or is gone (`404`) needs no stop; anything else is thrown on. */
function endedAlready(error) {
  if (error?.status === 409 || error?.status === 404) return null;
  throw error;
}

/**
 * A link mobilynet takes only with the service's new release under way, as the engine's own refusal
 * (LINK_NEEDS_RELEASE): mobilynet checks a link of an App Service against the release it runs, else against the one
 * its refresh in progress moves it to (engine-support M14), so it refuses `422 validation_failed` one the release it
 * runs doesn't name (`need`: "declares no need"), one of a service that runs no release yet, and one asked while that
 * refresh is queued or hasn't read its release (`consumer`: "no release built yet", "isn't read yet", which the client
 * marks to be tried again). Any other refusal is mobilynet's, as it gave it.
 * @param {any} error
 */
function linkRefusal(error) {
  const fields = error?.code === "validation_failed" ? error.details?.fieldErrors ?? {} : {};
  const waits = /declares no need/u.test(fields.need ?? "") || /release/u.test(fields.consumer ?? "");
  if (!waits) return error;
  return Object.assign(new Error(error.message), { code: LINK_NEEDS_RELEASE, retryable: error.retryable, details: error.details, cause: error });
}

/**
 * A refresh's task as its steps and error say (mobilynet's release tasks: the refresh names its task, steps
 * `task_started` with the task's instance, then `task_succeeded`, or `task_failed` with the refresh failed
 * `release_task_failed`, whose details name the instance and the outcome: `failed`, `timeout` or `machine_failed`):
 * `{ name, state, instanceId, outcome }`, `state` `asked` (not started), `running`, `succeeded` or `failed`. A task
 * mobilynet gives no exit code or output for: its output is its instance's logs.
 * @param {{ task: string, steps?: Array<{ step: string, instanceId?: string }>, error?: any }} refresh
 */
function taskOfRefresh({ task, steps = [], error }) {
  const started = steps.find((step) => step.step === "task_started");
  const instanceId = started?.instanceId ?? error?.details?.instanceId ?? null;
  if (steps.some((step) => step.step === "task_succeeded")) return { name: task, state: "succeeded", instanceId, outcome: null };
  if (steps.some((step) => step.step === "task_failed")) {
    return { name: task, state: "failed", instanceId, outcome: error?.details?.outcome ?? error?.code ?? null };
  }
  return { name: task, state: started ? "running" : "asked", instanceId, outcome: null };
}

/**
 * @param {object} options
 * @param {ReturnType<typeof import("./client.js").createMobilynetClient>} options.client
 * @param {string} options.project the mobilynet project's id
 * @param {string} [options.region]
 * @param {boolean} [options.leases] whether mobilynet takes leases (its stand-in does; mobilynet not yet)
 */
function createMobilynetAdapter({ client, project, region = "us", leases = false }) {
  const calls = client.project(project);

  /** The adapter's region as mobilynet lists it now, or null when it lists none of that id. */
  async function regionRead() {
    return (await client.listRegions()).find((one) => one.id === region) ?? null;
  }

  /** Each resource kind's hosted app of the catalogue, its default size and its sizes. */
  async function resourcesOffered() {
    const catalogue = await client.readHostedCatalogue();
    const resources = {};
    for (const entry of catalogue.items) {
      const kind = RESOURCE_KIND_OF[entry.interface.id];
      if (!kind || resources[kind]) continue;
      resources[kind] = {
        app: entry.app,
        defaultSize: entry.defaultSize,
        sizes: entry.sizes.map((size) => ({ name: size.name, vcpus: size.vcpus, memoryGib: size.memoryGib, dataDiskGib: size.dataDiskGib, monthlyNano: size.monthlyNano }))
      };
    }
    return resources;
  }

  /**
   * The offer: App Service sizes by price, the load balancer's price, each resource kind's hosted app and sizes, and
   * the project's quotas with their use, which the Plan counts what a Deploy adds against.
   */
  async function offer() {
    const [prices, resources, quotas] = await Promise.all([client.readPrices(), resourcesOffered(), calls.readQuotas()]);
    const sizes = prices.sizes.filter((size) => size.kind === "instance" && size.price)
      .map((size) => ({ name: size.name, vcpus: size.vcpus, memoryGib: size.memoryGib, monthlyNano: String(size.price.monthlyNano) }));
    const balancer = prices.inForce.prices.find((row) => row.kind === "load_balancer");
    const counted = new Set(Object.values(QUOTA_COUNTS).flat());
    return {
      title: "mobilynet",
      currency: prices.inForce.currency,
      sizes,
      balancer: balancer ? { monthlyNano: balancer.monthlyNano } : null,
      resources,
      quota: {
        quotas: quotas.filter((line) => counted.has(line.quota)).map(({ quota, unit, limit, used }) => ({ quota, unit, limit, used })),
        counts: QUOTA_COUNTS
      }
    };
  }

  /**
   * The links mobilynet holds of a hosted service Vibe64 made, `[{ id, service, need, state, error }]` (`service` the
   * consuming App Service's id, `state` `issuing` until its credential is in place, then `active`, or `failed`, its
   * credential sync's `error` `{ code, message }`); null for one Vibe64 didn't make, which no step links, or one gone
   * since it was listed.
   * @param {{ listHostedLinks: (hostedServiceId: string) => Promise<any[]> }} picture the moment of the project's picture
   *   it was listed in (client.js picture) @param {any} one the hosted service as mobilynet lists it
   */
  async function linksHeld(picture, one, also) {
    if (!one.tags?.[LABEL.deployment] && !also.has(one.id)) return null;
    let listed;
    try {
      listed = await picture.listHostedLinks(one.id);
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
    return listed.filter((link) => HELD_LINK_STATES.includes(link.state))
      .map((link) => ({ id: link.id, service: link.consumer?.kind === "service" ? link.consumer.id : null, need: link.need ?? null, state: link.state, error: link.error ?? null }));
  }

  /**
   * Every App Service and hosted service of the project, as the plan, the steps and the record read them: `{ id, name,
   * kind, labels, size, instances, ... }` (`labels` its mobilynet tags), a service with its exposure, the app it runs
   * (fixed at its create: a service of another app is made again, steps.js 4), its version, refresh,
   * healthy count, internal name, connections, last error and the names its routes send it (`hosts`), a resource with
   * its kind, state and the links mobilynet holds of it (`links`, null for a hosted service Vibe64 didn't make). Read
   * once for every part of a page that asks at once (the client keeps it a moment); `fresh` asks mobilynet again, as a
   * Deploy does between its steps, and `wait` with it asks once something changed since its reader's read before (the
   * reads with the same `signal`, or with none), mobilynet holding the read up to 20 seconds until it has, `signal`
   * ending it early (as no answer). Its lists are one moment of the project's picture (client.js picture), which
   * mobilynet's overview answers in one read.
   * A hosted service a deployment connects to and didn't make has its links listed too when named in `linksOf`.
   * @param {{ fresh?: boolean, wait?: boolean, signal?: AbortSignal | null, linksOf?: string[] }} [asked]
   */
  async function inventory({ fresh = false, wait = false, signal, linksOf = [] } = {}) {
    const picture = calls.picture({ fresh, wait, signal });
    // A read that waits for a change is answered first, on its own: the moment's other lists then take its answer.
    const waited = wait ? await picture.listServices() : null;
    const [services, listed] = await Promise.all([waited ?? picture.listServices(), picture.listHostedServices()]);
    const hosted = listed.filter((one) => one.state !== "deleted");
    const also = new Set(linksOf);
    const links = await Promise.all(hosted.map((one) => linksHeld(picture, one, also)));
    return [
      ...services.filter((one) => one.state !== "deleted").map((one) => ({
        id: one.id,
        name: one.name,
        kind: "service",
        labels: one.tags ?? {},
        size: one.size,
        instances: one.instances?.wanted ?? null,
        exposure: one.exposure,
        state: one.state,
        app: one.app ?? null,
        version: one.version,
        refresh: one.refresh ?? null,
        healthy: one.instances?.healthy ?? 0,
        internalName: one.internalName ?? null,
        connections: (one.connections ?? []).map(({ to, port }) => ({ to, port })),
        lastError: one.lastError ?? null,
        hosts: (one.routes ?? []).map((route) => route.host),
        secretRevisions: Object.fromEntries((one.appSecrets ?? []).map(({ name, revision }) => [name, revision]))
      })),
      ...hosted.map((one, index) => ({
        id: one.id,
        name: one.name,
        kind: "resource",
        labels: one.tags ?? {},
        size: one.size,
        resourceKind: RESOURCE_KIND_OF[one.interface] ?? null,
        app: one.app ?? null,
        title: one.title ?? null,
        state: one.state,
        lastError: one.lastError ?? null,
        links: links[index]
      }))
    ];
  }

  /**
   * Has an App Service take the secrets of the deployment's app (its `vibe64-app` label) from its next refresh on, of
   * them those its `secretRefs` name when given, in one PATCH where either differs: one made before the adapter named
   * them, or one whose names changed. Without `secretRefs` its names stay as they are.
   * @param {string} id @param {string} idempotencyKey the refresh's
   * @param {ReadonlyArray<{ name: string }> | null | undefined} secretRefs
   */
  async function takeDeploymentSecrets(id, idempotencyKey, secretRefs) {
    const service = await client.readService(id);
    const app = service?.tags?.[LABEL.app];
    if (!app) return;
    const names = secretRefs ? appSecretNamesOf(secretRefs) : null;
    if (names && showsNoAppSecretNames(service)) throw appSecretNamesMissing();
    const change = {
      ...(service.secretsApp === app ? {} : { secretsApp: app }),
      ...(names && JSON.stringify(service.appSecretNames ?? null) !== JSON.stringify(names) ? { appSecretNames: names } : {})
    };
    if (Object.keys(change).length > 0) await client.changeService(id, change, { idempotencyKey: `${idempotencyKey}-secrets-app` });
  }

  return Object.freeze({
    provider: "mobilynet",
    title: "mobilynet",
    project,
    offer,
    inventory,
    /**
     * Production's secrets (secrets.js): `{ app }` the deployment's app's, which its App Services take at their next
     * release or settings refresh; `{ vps, app }` a machine's app's, which it takes at once.
     * @param {{ app: string, vps?: string, deploymentId?: string }} where
     */
    secretsOf: (where) => mobilynetSecretsOf({ client, calls }, where),
    ...createPrebuiltCalls({ client, calls }),
    /**
     * How many names an App Service's instances of the region get now, composed for the release they run, which a
     * service's settings are counted against (declaration.js servicePackagesProblem): the region's `serviceSettingsMax`, 199
     * where every host of the region runs agent 2.9.0 or later and 49 while one runs an earlier agent; where mobilynet
     * doesn't say, SERVICE_SETTINGS_FALLBACK, what such a host holds.
     */
    async serviceSettingsMax() {
      const held = (await regionRead())?.serviceSettingsMax;
      return Number.isSafeInteger(held) && held > 0 ? held : SERVICE_SETTINGS_FALLBACK;
    },
    /** A resource's hosted service's name, made once: the app's and the resource's. */
    hostedName: (app, resource) => `${app}-${resource}`.toLowerCase().replace(/[^a-z0-9-]/gu, "-").slice(0, HOSTED_NAME_MAX).replace(/-+$/u, ""),
    /** The need a resource's link fills in every service. */
    needOf: (resource) => needAs(resource),
    /** Makes a resource's hosted service, its labels its tags. */
    createResource: async ({ name, kind, size, labels }, { idempotencyKey }) => {
      const { app } = (await resourcesOffered())[kind];
      return (await calls.createHostedService({ app, name, size, region, tags: labels }, { idempotencyKey })).hostedService;
    },
    resizeResource: (id, size, { idempotencyKey }) => client.changeHostedService(id, { size }, { idempotencyKey }),
    linkResource: async (id, serviceId, need, { idempotencyKey }) => {
      try {
        return (await client.linkHostedService(id, { consumer: { service: serviceId }, need }, { idempotencyKey })).link;
      } catch (error) {
        throw linkRefusal(error);
      }
    },
    listLinks: (id) => calls.listHostedLinks(id),
    /**
     * A resource's backups as an owner reads them (`hosted:read`): its point-in-time window (`from`, and `to`, null
     * while it reaches the newest point, `latest`), the reason they fail while they do, and its machine's disk backups
     * (how often, the newest first, each with when it was taken and until when it can be restored).
     * @param {string} id the hosted service's id
     */
    backupsOf: async (id) => {
      const backups = await client.readHostedBackups(id);
      // A hosted service runs one app, whose backups are its data's.
      const app = backups.apps?.[0] ?? null;
      const disk = backups.disk ?? null;
      return {
        enabled: backups.enabled === true,
        pointInTime: app?.restorable ? { from: app.restorable.from, to: app.restorable.to ?? null, latest: app.lastLogAt ?? null } : null,
        failure: app?.failure?.message ?? null,
        disk: disk
          ? {
            made: disk.server === "making",
            everyHours: disk.everyHours ?? null,
            failure: disk.failure?.message ?? null,
            backups: (disk.backups ?? []).map((one) => ({ at: one.at, restorableUntil: one.restorableUntil }))
          }
          : null
      };
    },
    unlinkResource: (id, linkId) => client.unlinkHostedService(id, linkId),
    /**
     * The answers of the check of the services kept outside mobilynet that a release task printed (probeTask.js
     * probeLinesOf: `[{ resource, ok, reason, words }]`), from its instance's logs, or null while mobilynet is still
     * gathering them. @param {string} serviceId @param {string} instanceId
     */
    taskOutput: async (serviceId, instanceId) => {
      const page = await client.readServiceLogs(serviceId, { only: instanceId, text: PROBE_LINE.trim(), lines: 100 });
      return Array.isArray(page?.lines) ? probeLinesOf(page.lines.map((line) => String(line.text ?? ""))) : null;
    },
    /**
     * The hosted services other projects share with this project (mobilynet's Shared with: `hosted:read`), of the
     * kinds Production runs: `{ id, name, kind, app, title, region, state, reachable, organisation }`, `reachable` when it
     * has a public address, the only way an app of another project reaches it, through the same links call.
     */
    sharedResources: async () => (await calls.listSharedHostedServices().catch((error) => {
      // A mobilynet before its shares answers 404: nothing is shared.
      if (error?.status === 404) return [];
      throw error;
    }))
      .map(({ hostedService: one }) => ({
        id: one.id,
        name: one.name,
        kind: RESOURCE_KIND_OF[one.interface] ?? null,
        app: one.app ?? null,
        title: one.title ?? null,
        region: one.region ?? null,
        state: one.state ?? null,
        reachable: Boolean(one.public),
        organisation: one.owner?.organisation?.name ?? null
      }))
      .filter((one) => one.kind),
    /**
     * A hosted service the deployment made and lets go keeps its data and the tags given (its owner's own), losing
     * Vibe64's labels, so it is the project's own from then on (steps.js letGo). @param {string} id
     * @param {Record<string, string>} tags @param {{ idempotencyKey: string }} options
     */
    relabelResource: (id, tags, { idempotencyKey }) => client.changeHostedService(id, { tags }, { idempotencyKey }),
    /** Deletes a resource's hosted service and its data (deleteResource, never a Deploy), its links with it. */
    deleteResource: (id) => client.deleteHostedService(id, { revokeLinks: true }),
    /** A service's upload: the archive with its declaration at the root. */
    serviceUpload,
    /** Covers the domain with one of the project's, made when it has none. */
    async ensureDomain(name, { idempotencyKey }) {
      const domains = await calls.listDomains();
      const parent = name.split(".").slice(1).join(".");
      if (domains.some((one) => one.name === name || one.name === `*.${parent}`)) return null;
      return calls.createDomain(name, { idempotencyKey });
    },
    /**
     * What the owner adds to the domain's DNS, as the other adapters answer it: mobilynet's TXT (and a wildcard's
     * challenge CNAME) while its domain is unverified, and the CNAME of the name to its route's own name while it has a
     * route, sending to nothing (Offline) too; `target` that name, null where mobilynet answers no route's own name.
     * @param {string} name
     */
    async domainRecords(name) {
      const [domains, routes] = await Promise.all([calls.listDomains(), calls.listRoutes()]);
      const parent = name.split(".").slice(1).join(".");
      const domain = domains.find((one) => one.name === name) ?? domains.find((one) => one.name === `*.${parent}`) ?? null;
      const route = routes.find((one) => one.host === name) ?? null;
      const proving = domain && domain.state !== "verified";
      return {
        domain: name,
        certificate: route?.certificate?.state ?? null,
        live: route?.live === true,
        waitingFor: route ? route.waitingFor ?? null : proving ? "domain" : null,
        target: ROUTE_NAME.test(route?.target ?? "") ? route.target : null,
        records: [
          ...(proving ? domain.records.map((one) => ({ name: `${one.name}.`, type: one.type, data: one.type === "CNAME" ? `${one.value}.` : one.value })) : []),
          ...(route ? [{ name: `${name}.`, type: "CNAME", data: `${route.target}.` }] : [])
        ]
      };
    },
    /** A release of a service's app from its upload: `{ version }`. */
    uploadRelease: async (app, upload) => (await calls.createRelease(app, { archive: upload.bytes, sha256: upload.sha256 })).release,
    /**
     * The task a service's declaration runs once per refresh asked to, before its instances (mobilynet's release
     * tasks, declaration.js): `migrate`, or null for an app with no Migrate step.
     */
    taskOf: (declaration) => (declaration?.tasks?.migrate ? "migrate" : null),
    /**
     * Hands an App Service a new release with the settings it brings, its refresh running `task` first when given:
     * uploaded to the project as a release of its app (the same bytes answer the release they made), then handed by
     * that version with `values`, its own settings and secrets in place of those it holds, and `remove`, the names
     * given before and no longer (a need's are its links'). Its new instances and release task start with them while
     * the version it runs keeps serving with its own, and the service takes them only once that refresh succeeded
     * (mobilynet main c3575399); without `values` it keeps its settings. Given `version`, a release of its app another
     * service of its build was handed in this Deploy, it uploads nothing: mobilynet takes that release, built once
     * (`releases.existing`). With `hold`, its refresh waits, built, until startRefresh. `{ version, refreshId }`.
     */
    async releaseService(id, upload, { app, version: shared = null, task = null, values = null, remove = [], hold = false, idempotencyKey }) {
      await takeDeploymentSecrets(id, idempotencyKey, values?.secretRefs);
      const version = shared ?? (await calls.createRelease(app, { archive: upload.bytes, sha256: upload.sha256 })).release.version;
      const brought = values ? { settings: values.settings, secrets: values.secrets, remove } : {};
      const answer = await client.releaseServiceVersion(id, { version, ...brought, task, hold }, { idempotencyKey });
      return { version: answer.release.version, refreshId: answer.refresh?.id ?? null };
    },
    /**
     * Makes an App Service, its labels its tags, with mobilynet's drain: internal ones with no routes, public ones
     * routed at the domain and its other names (`aliases`; none while `domain` is null: another public service has it,
     * which takeDomain moves it from). It takes the secrets of the deployment's app (`secretsApp`), those its
     * `secretRefs` name when given (`appSecretNames`): refused first where the project's services show mobilynet
     * doesn't take them yet, or mobilynet refuses them (appSecretNamesMissing). With `hold`, its first refresh waits,
     * built, until startRefresh.
     */
    async createService({ name, exposure, size, instances, app, version, settings, secrets, secretRefs, domain, aliases = [], connections, labels, task = null, hold = false }, { idempotencyKey }) {
      if (secretRefs && (await calls.picture().listServices()).some(showsNoAppSecretNames)) throw appSecretNamesMissing();
      const { service, refresh } = await calls.createService({
        name,
        region,
        exposure,
        size,
        instances,
        drainSeconds: DRAIN_SECONDS,
        app: { name: app, version },
        settings,
        secrets,
        ...(exposure === "public" ? { routes: domain ? [domain, ...aliases].map((host) => ({ host, tls: "edge" })) : [] } : {}),
        ...(connections.length > 0 ? { connections } : {}),
        tags: labels,
        ...(labels?.[LABEL.app] ? { secretsApp: labels[LABEL.app] } : {}),
        ...(secretRefs ? { appSecretNames: appSecretNamesOf(secretRefs) } : {}),
        ...(task ? { task } : {}),
        ...(hold ? { hold: true } : {})
      }, { idempotencyKey }).catch((error) => {
        // A project with no service to show it: mobilynet refuses the field it doesn't know.
        if (secretRefs && error?.code === "validation_failed" && Object.hasOwn(error.details?.fieldErrors ?? {}, "appSecretNames")) throw appSecretNamesMissing(error);
        throw error;
      });
      return { id: service.id, refreshId: refresh?.id ?? null };
    },
    /**
     * Starts a held refresh (createService's or releaseService's `hold`): it rolls once its build passed, its first
     * instances and release task starting with the settings of every link made while it waited. One mobilynet no
     * longer holds (started already, by this call asked again, or ended) is left as it is: `409 refresh_not_held`,
     * which the next step's read of the refresh answers.
     * @param {string} id the App Service's id @param {string} refreshId
     */
    async startRefresh(id, refreshId) {
      try {
        await client.startServiceRefresh(id, refreshId);
      } catch (error) {
        if (error?.code !== "refresh_not_held") throw error;
      }
    },
    /**
     * How a refresh went, as mobilynet answers it, and where it was asked for a task, how that went as its steps say
     * (taskOfRefresh): `task: { name, state, instanceId, outcome }`.
     */
    readRefresh: async (id, refreshId) => {
      const refresh = await client.readServiceRefresh(id, refreshId);
      return refresh && refresh.task ? { ...refresh, task: taskOfRefresh(refresh) } : refresh;
    },
    /**
     * Where a refresh of a service stands, for a Deploy deciding whether it may stop (stop.js): `{ state, started,
     * buildId }`, `started` once it went past its build (its build passed, its release task or a new instance
     * started, or it rolls or aborts), never while it is held (its build passed, nothing started), `buildId` its
     * build's while it runs, null before it has one (queued behind another refresh) or once it passed.
     * @param {string} id @param {string} refreshId
     */
    async refreshProgress(id, refreshId) {
      const refresh = await client.readServiceRefresh(id, refreshId);
      const steps = refresh.steps ?? [];
      const started = refresh.held !== true && (PAST_BUILD_STATES.includes(refresh.state) || steps.some((one) => PAST_BUILD_STEP.test(one.step)));
      const built = steps.some((one) => one.step === "build_passed");
      return { state: refresh.state, started, buildId: built ? null : refresh.buildId ?? null };
    },
    /**
     * Stops a refresh that has not gone past its build, leaving the service on the version it runs: the refresh
     * aborted (a queued one at once, a building one at mobilynet's next pass), then its build ended, so the build no
     * longer holds its project's queue (mobilynet builds a project's builds one at a time). A refresh or a build that
     * ended already is left as it is. Answers whether its build ended, and why not when mobilynet refused to end it
     * (the refresh is aborted all the same, and the build ends by itself).
     * @param {string} id the App Service's id @param {string} refreshId @param {string | null} buildId
     * @returns {Promise<{ buildEnded: boolean, buildRefusal: string | null }>}
     */
    async stopRefresh(id, refreshId, buildId) {
      await client.abortServiceRefresh(id, refreshId).catch(endedAlready);
      if (!buildId) return { buildEnded: false, buildRefusal: null };
      try {
        await client.endBuild(buildId).catch(endedAlready);
        return { buildEnded: true, buildRefusal: null };
      } catch (error) {
        if (error?.retryable !== false) throw error;
        return { buildEnded: false, buildRefusal: error.message };
      }
    },
    /**
     * Replaces an App Service's own settings and secrets, on the release it runs (one keeping its release; one handed a
     * release brings them with it): its refresh's id, null when mobilynet took them at once.
     */
    putSettings: async (id, { settings, secrets, secretRefs }, { idempotencyKey }) => {
      await takeDeploymentSecrets(id, idempotencyKey, secretRefs);
      return (await client.putServiceSettings(id, { settings, secrets }, { idempotencyKey })).refresh?.id ?? null;
    },
    changeService: async (id, change, { idempotencyKey }) => (await client.changeService(id, change, { idempotencyKey })).refresh?.id ?? null,
    /**
     * Routes the domain and its other names (`aliases`, each `{ host, take }`) to a public App Service: each name's route
     * made or taken, and with `take` moved from the service that has it, in one call that replaces the service's names
     * (one it no longer asks for keeps its route, sending to nothing); mobilynet refuses a name a machine, a group or
     * another service has, without `take`, `409 name_taken`.
     */
    takeDomain: async (id, domain, { take, aliases = [], idempotencyKey }) => {
      const routes = [{ host: domain, take }, ...aliases].map((one) => ({ host: one.host, tls: "edge", ...(one.take ? { take: true } : {}) }));
      await client.changeService(id, { routes }, { idempotencyKey });
    },
    deleteService: (id) => client.deleteService(id),
    /** The port a service reaches another on: every service listens on 3000. */
    servicePort: 3000,
    lease: leases
      ? Object.freeze({
        take: async (name, holder, seconds) => (await client.takeLease({ name, holder, seconds })).lease,
        renew: async (id, seconds) => (await client.renewLease(id, { seconds })).lease,
        release: (id) => client.releaseLease(id)
      })
      : null
  });
}

export { DRAIN_SECONDS, createMobilynetAdapter };
