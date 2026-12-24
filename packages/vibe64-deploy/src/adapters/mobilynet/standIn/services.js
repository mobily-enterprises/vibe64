import { INSTANCE_SIZES, isRecord, pageOf, projectLabel, tagsMatch, tagsOf, thingName } from "./catalogue.js";
import { appSecretsOnReleaseNames, environmentOf, isLinkKey, ownOnReleaseNames, releaseNameProblem } from "./environment.js";
import {
  APP_NAME, broughtOf, createStandInServiceEngine, fieldsOf, ownOnAppSecrets, secretsAppOf, settingsMissing, settingsMissingWords, specOf, takenBy,
  tooManySettings, valueErrors, valuesOf, withBrought
} from "./serviceEngine.js";
import { createStandInServiceLogs } from "./serviceLogs.js";
import { TASK_NAME } from "./releases.js";

// mobilynet's App Services as its stand-in answers them (openApiServices.js, and its machines package's services.js,
// serviceViews.js, serviceEngine.js and serviceLinks.js): a service is one app on a count of instances of an `a-` size,
// made from a release its mobilynet project has (`app: { name, version }`, releases.js), public behind the load
// balancer (the routes sending to it, network.js) or internal (no routes, reached inside its project as
// `<name>.<project label>.internal`, each instance as `<instance>.<that>`). `connections` open a port of another
// service of the project to its instances. Every change of what its instances run is a refresh, one at a time per
// service, in order, which moves one step each time the stand-in moves on (serviceEngine.js). A count change places or
// drains instances at once, outside any refresh; a delete is `deleting`, then `deleted` at the next step, its instances
// gone and its routes kept, sending to nothing. A service's `routes` ask for names: each name's route is made or taken
// (one kept sending to nothing), one another service's route sends to is refused `409 name_taken` naming the route
// unless the entry says `take: true`, which moves it, and a name no longer asked for keeps its route, sending to
// nothing. Its view lists the routes sending to it, read from the routes, which the service row keeps no copy of. A
// link of a hosted service gives a service its fields, held under its need (`DB.host`), through a settings refresh,
// which only the link sets or takes out (hosted.js); its view lists only the service's own names, and its instances'
// processes get the names composed for the release they run (environment.js, design C). Tags are set at create and replaced whole by a PATCH, which starts no
// refresh; a list filters by them (`tag=name:value`). A create, a count raised or a size made larger is admitted by the
// project's spending cap and its vCPU and memory quotas, instances times size (M12, M13).
// A create or a release may ask its refresh for a release task its release declares (`task`), which runs once after its
// build passed and before any instance starts, on an instance of its own that is none of the service's instances
// (serviceEngine.js runTask). A create or a release by version may ask its refresh held (`hold: true`, mobilynet's M-B,
// its docs/stages/held-refresh.md): it builds, then waits with its build passed and nothing started (its release task
// neither) until `POST .../refreshes/{rid}/actions/start`, so a link made while it waits is in its first instances; one
// not held, or ended, can't be started (`409 refresh_not_held`).
// Faults: `instancesUnhealthy` (a refresh's new instances never get healthy, every one or those its function picks: it
// fails `instance_never_healthy`), `noCapacity` (a count raise answers `409 no_capacity`), `releaseBuildFails` and
// `releaseTaskFails`.
// A replace takes a name the release the service runs doesn't declare as a plain setting or a secret, text of up to
// 4096 characters, but never one mobilynet's runtime sets, a link's field, or a name a release gives a link or fixes
// (releaseNameProblem); a value for a name it declares is of its type, in settings or secrets as declared, keeping its
// format (valueErrors); and it leaves its instances at most as many names as its region says (world.settingsMax),
// composed for the release.
// A refresh's values are checked again against its release once it built (serviceEngine.js releaseRefusal).
// A service takes the secrets of its `secretsApp` (its own app unless named) as each refresh starts (secrets.js), of
// them those it names (`appSecretNames`) when it names some: only a name it takes counts against its own values, its
// release's and its links' names, at its refreshes and at an app secret's set. A PATCH naming either refuses one it
// would take that shares a name with one its release fixes or a link of its fills, nothing changed (mobilynet's
// services.js refuseTakingClashes); one sharing a name with a value of the service's own is refused at its next release
// or settings refresh instead, until a release removes it (`remove`), as only a release can.
// STAND-IN ONLY: ids are the stand-in's own (`svc_s000123`), a connection makes no allow rule (`ruleId` null), no
// value is held to mobilynet's bytes for all of a service's settings, and unlinking a link made ahead of a service that
// runs a release queues a settings refresh rather than changing its refresh ahead (one with no release yet has its
// first refresh changed, as none can queue behind it).

const OPEN_REFRESH = Object.freeze(["queued", "building", "rolling", "aborting"]);
const RUNNING_REFRESH = Object.freeze(["building", "rolling", "aborting"]);
// The refreshes that move a service to another release; the others (settings, size) keep the one it runs.
const MOVING_KINDS = Object.freeze(["create", "release", "rollback"]);
const COVER_WORDS = "No domain of this project covers this name: add the domain first.";

/**
 * A create or PATCH naming `appSecretNames` to mobilynet before 2f1140f8f (the stand-in's noAppSecretNames fault):
 * refused `422` under it, as a field it doesn't know; null otherwise.
 * @param {Record<string, any>} faults @param {(fieldErrors: Record<string, string>) => any} invalid @param {Record<string, unknown>} input
 */
const unknownAppSecretNames = (faults, invalid, input) => (faults.noAppSecretNames && input.appSecretNames !== undefined
  ? { refusal: invalid({ appSecretNames: "Unknown field." }) } : null);

/**
 * The release task a create or a release asks its refresh to run once, before any instance starts (machines'
 * services.js refreshAsked): its name, or none; a malformed name is `422`, one the release doesn't declare fails the
 * refresh once it built.
 * @param {(fieldErrors: Record<string, string>) => any} invalid @param {unknown} name
 */
function taskOf(invalid, name) {
  if (name === undefined || name === null || name === "") return { task: null };
  if (typeof name !== "string" || !TASK_NAME.test(name)) {
    return { refusal: invalid({ task: "A release task's name as its release declares it: a lowercase letter, then up to 39 lowercase letters, digits and hyphens." }) };
  }
  return { task: name };
}

/**
 * A release of a service's app the project has, by its version: `404` for none, `409 invalid_state` for a retired one.
 * @param {{ releases: any, notFound: (what: string) => any, invalidState: (state: string) => any }} parts @param {any} service @param {unknown} version
 */
function releaseByVersion({ releases, notFound, invalidState }, service, version) {
  const found = typeof version === "string" ? releases.named(service.projectId, service.app, version) : null;
  if (!found) return { refusal: notFound("release") };
  return found.state === "retired" ? { refusal: invalidState("retired") } : { release: found, started: false };
}

/**
 * What a test reads of the stand-in's App Services (`controls`): each service and instance with the values it holds or
 * started with, its refreshes with their targets, and whether one service reaches another.
 * @param {object} parts the services stand-in's own
 */
function standInControls({ services, instances, refreshesOf, logs, view, instanceView, refreshView, declarationAt }) {
  /**
   * An instance with what it started with, for tests: its values, its `_mobilynet`, and the environment its processes
   * get (environment.js environmentOf), composed for the release it runs. @param {string} id its service's @param {any} instance
   */
  const heldInstance = (id, instance) => ({
    ...instanceView(services.get(id), instance), settings: { ...instance.settings }, secrets: { ...instance.secrets }, mobilynet: structuredClone(instance.mobilynet),
    environment: environmentOf(instance, declarationAt(services.get(id), instance.version), instance.mobilynet), refreshId: instance.refreshId
  });

  /** A service with its settings' and secrets' values, as its instances read them, for tests. @param {any} service */
  const heldView = (service) => ({ ...view(service), settings: { ...service.settings }, secrets: { ...service.secrets }, deletedAt: service.deletedAt });

  return Object.freeze({
    /** Every service, deleted ones too, with its settings' and secrets' values. */
    all: () => [...services.values()].map(heldView),
    /** One service with its values, or null. @param {string} id */
    service: (id) => (services.has(id) ? heldView(services.get(id)) : null),
    /**
     * A service's instances, gone ones too, each with the settings and secrets it started with and its own
     * `_mobilynet` (`mobilynet`), as its app reads them; `taskInstances(id)`, its release tasks' instances alike, each
     * with its task. @param {string} id
     */
    instances: (id) => [...instances.values()].filter((one) => one.serviceId === id && !one.task).map((one) => heldInstance(id, one)),
    taskInstances: (id) => [...instances.values()].filter((one) => one.serviceId === id && one.task).map((one) => ({ ...heldInstance(id, one), task: one.task })),
    /**
     * Sets what an instance's logs say (`GET /v1/services/{id}/logs`), its service's secrets then masked as mobilynet
     * masks them. @param {string} instanceId @param {string} text
     */
    setLogs: (instanceId, text) => logs.set(instanceId, text),
    /** A service's refreshes, oldest first, each with its target. @param {string} id */
    refreshes: (id) => refreshesOf(id).map((one) => ({ ...refreshView(one), target: structuredClone(one.target) })),
    /** Whether one service's instances reach another's on a port: a connection of the first to the second. */
    reaches: (fromId, toId, port) => {
      const from = services.get(fromId);
      const to = services.get(toId);
      return Boolean(from && to && ![from.state, to.state].some((state) => ["deleting", "deleted"].includes(state))
        && from.connections.some((connection) => connection.to === toId && connection.port === port));
    }
  });
}

/** A refresh as mobilynet shows it. @param {any} refresh */
const refreshView = (refresh) => (refresh ? {
  id: refresh.id,
  serviceId: refresh.serviceId,
  kind: refresh.kind,
  state: refresh.state,
  fromVersion: refresh.fromVersion,
  toVersion: refresh.toVersion,
  buildId: refresh.buildId,
  held: refresh.held === true,
  task: refresh.task ?? null,
  steps: structuredClone(refresh.steps),
  error: refresh.error ? structuredClone(refresh.error) : null,
  createdAt: refresh.createdAt,
  startedAt: refresh.startedAt,
  finishedAt: refresh.finishedAt
} : null);

/** A service's or a thing's internal name, `<name>.<project label>.internal`. @param {{ name: string, projectId: string }} named */
const internalName = (named) => `${named.name}.${projectLabel(named.projectId)}.internal`;
/** A public service's own name, the thing's (not a DNS target); null for an internal one. @param {any} service */
const targetOf = (service) => (service.exposure === "public" ? thingName(service) : null);

/**
 * `POST /v1/services/{id}/refreshes/{rid}/actions/start` (machines' serviceRefreshCalls.js start): a held refresh,
 * queued or building, no longer held, its step `started` recorded; it rolls once its build passed, its settings (a
 * link's made while it waited among them) checked then. One not held, or ended, `409 refresh_not_held`.
 * @param {any} world the stand-in's world @param {any} refresh @param {any} started its `started` step
 */
function startHeld({ failure, answer }, refresh, started) {
  if (!refresh.held || !["queued", "building"].includes(refresh.state)) {
    const why = refresh.held ? `it is ${refresh.state}` : "it isn't held";
    return failure(409, "refresh_not_held", `This refresh can't be started: ${why}. Only a held refresh, queued or building, starts.`, { state: refresh.state, held: refresh.held === true });
  }
  refresh.held = false;
  refresh.steps.push(started);
  return answer(202, { refresh: refreshView(refresh) });
}

/**
 * The settings a service's links give it or take out (mobilynet's serviceLinks.js): into its refresh ahead, a
 * settings refresh, or its first refresh; checked first, so a link it can't take or let go is refused.
 * @param {object} parts the services stand-in's own
 */
function standInLinkSettings({ refreshesOf, queuedSettings, settingsAhead, changeRefusal, changeOrRefresh, engine }) {
  /**
   * A link made ahead (M14, serviceLinks.js intoRefreshAhead): its settings and secrets join its refresh ahead's
   * target and each change of settings queued behind it, so none runs without them; the instances that refresh started
   * already are drained (`link_changed`), and its roll starts them again with them.
   * @param {any} service @param {any} ahead the refresh ahead @param {{ settings: Record<string, string>, secrets: Record<string, string> }} values
   */
  function linkSettingsAhead(service, ahead, { settings, secrets }) {
    for (const refresh of [ahead, ...queuedSettings(service.id)]) {
      refresh.target = {
        ...refresh.target,
        settings: { ...(refresh.target.settings ?? service.settings), ...settings },
        secrets: { ...(refresh.target.secrets ?? service.secrets), ...secrets }
      };
    }
    engine.restartFresh(service, ahead, "link_changed");
  }

  /** Takes ended links' settings out of each change of settings still queued (M14, serviceLinks.js dropLinkSettings). */
  function dropLinkSettings(service, names) {
    const kept = (values) => Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)));
    for (const refresh of queuedSettings(service.id)) refresh.target = { ...refresh.target, settings: kept(refresh.target.settings), secrets: kept(refresh.target.secrets) };
  }

  /** The settings refresh a link's settings given to or taken out of a service asks for, from those it runs with ahead. */
  function linkTarget(service, { settings = {}, secrets = {}, remove: names = [] }) {
    const ahead = settingsAhead(service);
    const kept = (values) => Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)));
    return { kind: "settings", target: { settings: { ...kept(ahead.settings), ...settings }, secrets: { ...kept(ahead.secrets), ...secrets } } };
  }

  /**
   * Why a link's settings can't be given to or taken out of a service that runs a release now, or null
   * (changeRefusal): asked before the link is kept or ended, so a link a service can't take, or let go, is refused
   * with nothing changed. One with no release yet takes them at once or in its first refresh (linkSettings).
   */
  const linkSettingsRefusal = (service, values) => (["deleting", "deleted"].includes(service.state) || !service.version
    ? null : changeRefusal(service, linkTarget(service, values)));

  /**
   * A link's fields taken out of the first refresh of a service with no release yet (a link made ahead of it, M14),
   * as no settings refresh queues behind that refresh: the instances it started with them drained (`link_changed`),
   * its roll starting them again without. @param {any} service @param {string[]} names
   */
  function unlinkFirst(service, names) {
    const first = refreshesOf(service.id).find((one) => OPEN_REFRESH.includes(one.state));
    if (!first) return;
    const kept = (values) => Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)));
    first.target = { ...first.target, settings: kept(first.target.settings ?? service.settings), secrets: kept(first.target.secrets ?? service.secrets) };
    engine.restartFresh(service, first, "link_changed");
  }

  /**
   * A link's settings given to or taken out of a service (serviceLinks.js linkSettings): a settings refresh; taken
   * out of its first refresh while that is still under way (unlinkFirst).
   */
  function linkSettings(service, values) {
    if (["deleting", "deleted"].includes(service.state)) return { refresh: null };
    if (!service.version && service.state !== "failed") {
      unlinkFirst(service, values.remove ?? []);
      return { refresh: null };
    }
    return changeOrRefresh(service, linkTarget(service, values));
  }

  return { linkSettingsAhead, dropLinkSettings, linkSettingsRefusal, linkSettings };
}

/**
 * @param {any} world the stand-in's world
 * @param {object} parts
 * @param {ReturnType<typeof import("./releases.js").createStandInReleases>} parts.releases a project's releases
 * @param {ReturnType<typeof import("./network.js").createStandInNetwork>} parts.network the routes, which services ask names of
 */
function createStandInServices(world, { releases, network }) {
  const { routes, faults, failure, answer, once, nextId, at, now } = world;
  /** @type {Map<string, any>} */
  const services = new Map();
  /** @type {Map<string, any>} each refresh, by id, in the order made */
  const refreshes = new Map();
  /** @type {Map<string, any>} each instance, by id, in the order started */
  const instances = new Map();
  const logs = createStandInServiceLogs(world, instances, (instance) => {
    const service = services.get(instance.serviceId);
    return service ? releaseOf(service, instance.version)?.declaration ?? null : null;
  });
  /** What else holds a name in a mobilynet project (its hosted services), and what a deleted service's links do. */
  const hooks = { nameTaken: () => false, consumerGone: () => {}, refreshFailed: () => {}, appSecretsOf: () => ({}) };

  const { invalid } = releases;
  const { notFound } = world;
  const invalidState = (state) => failure(409, "invalid_state", `This can't be done while it is ${state.replaceAll("_", " ")}.`, { state });
  const stepOf = (step, instanceId = null, detail = null) => ({ at: at(), step, ...(instanceId ? { instanceId } : {}), ...(detail ? { detail } : {}) });
  /** What `instances` of a size take of the project's quotas. @param {number} count @param {string} size */
  const taking = (count, size) => ({ vcpus: count * INSTANCE_SIZES[size].vcpus, memoryGib: count * INSTANCE_SIZES[size].memoryGib });

  /** A service's refreshes, oldest first. @param {string} serviceId */
  const refreshesOf = (serviceId) => [...refreshes.values()].filter((one) => one.serviceId === serviceId);
  /** The refresh under way, or the next queued. @param {string} serviceId */
  function currentRefresh(serviceId) {
    const open = refreshesOf(serviceId).filter((one) => OPEN_REFRESH.includes(one.state));
    return open.find((one) => RUNNING_REFRESH.includes(one.state)) ?? open[0] ?? null;
  }
  /** A service's instances not gone, oldest first. @param {string} serviceId */
  // A service's live instances: pending, in rotation or draining; a release task's (rotation `task`) is none of them.
  const liveOf = (serviceId) => [...instances.values()].filter((one) => one.serviceId === serviceId && one.rotation !== "gone" && one.rotation !== "task");
  /** The release a service's refresh moves to, or the one it runs. @param {any} service @param {string | null} version */
  const releaseOf = (service, version) => (version ? releases.named(service.projectId, service.app, version) : null);
  /** The declaration of the release a service runs, or null before its first. @param {any} service */
  const declarationOf = (service) => releaseOf(service, service.version)?.declaration ?? null;
  /** A service's own values under its app's secrets' names, as field errors, or null. @param {any} service @param {any} own */
  const clashOf = (service, own) => ownOnAppSecrets(own, Object.keys(takenBy(hooks.appSecretsOf, service)));
  /** The settings a declaration requires that neither a service's values nor its app's secrets now give. */
  const lacking = (declaration, service, { settings, secrets }) => settingsMissing(declaration, { settings, secrets: { ...takenBy(hooks.appSecretsOf, service), ...secrets } });
  /** The routes sending to a service. @param {any} service */
  const routesTo = (service) => routes.filter((route) => route.serviceId === service.id);

  /** A service's routes as its view shows them: each sending to it, with its id, its own name and whether it is live. */
  function routesView(service) {
    return routesTo(service).map((route) => {
      const { host, tls, id, target, live } = network.routeView(route);
      return { host, tls, id, target, live };
    });
  }

  /** A service as mobilynet's API shows it (serviceViews.js): its settings and secrets by name. @param {any} service */
  function view(service) {
    const serving = liveOf(service.id).filter((one) => one.rotation !== "draining");
    const current = currentRefresh(service.id);
    return {
      id: service.id,
      projectId: service.projectId,
      name: service.name,
      region: service.region,
      exposure: service.exposure,
      size: service.size,
      state: service.state,
      instances: {
        wanted: service.instances,
        running: serving.filter((one) => one.state === "running").length,
        inRotation: serving.filter((one) => one.rotation === "in").length,
        healthy: serving.filter((one) => one.health === "healthy").length
      },
      app: service.app,
      version: service.version,
      previousVersion: service.previousVersion,
      refresh: current ? { id: current.id, kind: current.kind, state: current.state, toVersion: current.toVersion } : null,
      healthCheck: { ...service.healthCheck },
      drainSeconds: service.drainSeconds,
      port: service.port,
      healthPath: service.healthPath,
      settings: Object.keys(service.settings).filter((name) => !isLinkKey(name)).sort(),
      secrets: Object.keys(service.secrets).filter((name) => !isLinkKey(name)).sort(),
      target: targetOf(service),
      routes: routesView(service),
      connections: service.connections.map((connection) => ({ ...connection, ruleId: null })),
      internalName: internalName(service),
      tags: { ...service.tags },
      secretsApp: secretsAppOf(service),
      ...(faults.noAppSecretNames ? {} : { appSecretNames: service.appSecretNames ?? null }),
      appSecrets: Object.entries(service.appSecretsTaken ?? {}).map(([name, one]) => ({ name, revision: one.revision })).sort((one, other) => (one.name < other.name ? -1 : 1)),
      lastError: service.lastError ? structuredClone(service.lastError) : null,
      createdAt: service.createdAt,
      changedAt: service.changedAt
    };
  }

  /** An instance as mobilynet shows it. @param {any} service @param {any} instance */
  const instanceView = (service, instance) => ({
    id: instance.id,
    name: instance.name,
    privateAddress: instance.privateAddress,
    state: instance.state,
    version: instance.version,
    size: instance.size,
    rotation: instance.rotation,
    health: instance.health,
    healthChangedAt: instance.healthChangedAt,
    healthyAt: instance.healthyAt,
    startedAt: instance.startedAt,
    internalName: `${instance.name}.${internalName(service)}`,
    removedReason: instance.removedReason,
    removedAt: instance.removedAt,
    logsUntil: instance.logsUntil
  });

  /** An event of the service's mobilynet project. */
  const event = (service, type, details) => world.emitIn(service.projectId, type, { kind: "service", id: service.id }, details);

  /** @param {any} service @param {Record<string, unknown>} changes */
  function patch(service, changes) {
    Object.assign(service, changes, { changedAt: at() });
    return service;
  }

  /** Connections only to another live service of the project. @param {string} projectId @param {string | null} serviceId @param {any[]} connections */
  function connectableRefusal(projectId, serviceId, connections) {
    const errors = {};
    for (const [index, { to }] of connections.entries()) {
      const other = services.get(to);
      if (!other || other.id === serviceId || other.projectId !== projectId || ["deleting", "deleted"].includes(other.state)) {
        errors[`connections.${index}.to`] = "No machine or other service of this project has this id.";
      }
    }
    return Object.keys(errors).length > 0 ? invalid(errors) : null;
  }

  /**
   * A service's routes checked as asked: each covered by a domain of its project, and its route, where it has one,
   * sending to this service or to nothing, or moved with `take`.
   */
  function routesRefusal(projectId, serviceId, asked) {
    for (const [index, { host, take }] of asked.entries()) {
      if (!network.coveringDomain(projectId, host)) return invalid({ [`routes.${index}.host`]: COVER_WORDS });
      const held = network.routeOfHost(projectId, host);
      if (held?.serviceId && held.serviceId !== serviceId && !take) return network.nameTaken(host, held);
    }
    return null;
  }

  /**
   * The names a service asks for sent to it, each route made or taken; a route sending to it whose name it no longer
   * asks for is kept, sending to nothing. @param {any} service @param {Array<{ host: string }>} asked
   */
  function askRoutes(service, asked) {
    for (const route of routesTo(service).filter((one) => !asked.some(({ host }) => host === one.host))) network.sendNowhere(route);
    for (const { host } of asked) network.sendNameTo(service.projectId, host, service);
  }

  /**
   * The routes sending to a service follow it (serviceNetwork.js syncRoutes): its port and health path once it has
   * them; deleted, they are kept, sending to nothing. @param {any} service
   */
  function syncRoutes(service) {
    for (const route of routesTo(service)) {
      if (service.state === "deleted") network.sendNowhere(route);
      else Object.assign(route, { port: service.port, healthPath: service.healthPath });
    }
  }

  /** A service's changes of settings still queued, oldest first. @param {string} serviceId */
  const queuedSettings = (serviceId) => refreshesOf(serviceId).filter((one) => one.state === "queued" && one.kind === "settings");

  /** The settings and secrets a service runs with once its open refreshes ran (serviceLinks.js settingsAhead). */
  function settingsAhead(service) {
    const open = refreshesOf(service.id);
    const queued = open.filter((one) => one.state === "queued" && one.kind === "settings").at(-1);
    const running = open.find((one) => RUNNING_REFRESH.includes(one.state));
    const target = queued?.target ?? running?.target ?? {};
    return { settings: { ...(target.settings ?? service.settings) }, secrets: { ...(target.secrets ?? service.secrets) } };
  }

  /** Queues a refresh of a service (design 9.4); it runs once those before it ended. */
  function queueRefresh(service, { kind, toVersion, target = {}, task = null, brought = null, held = false }) {
    const refresh = {
      id: nextId("rfr"),
      serviceId: service.id,
      kind,
      task,
      brought,
      held,
      state: "queued",
      fromVersion: service.version,
      toVersion,
      buildId: null,
      target,
      steps: [],
      error: null,
      createdAt: at(),
      startedAt: null,
      finishedAt: null
    };
    refreshes.set(refresh.id, refresh);
    return refresh;
  }

  /**
   * Why a change of settings or size can't be taken now (changeOrRefresh), or null: a service whose first release is
   * still under way refuses it, and one that runs a release refuses settings that lack one it requires. Asked before
   * anything else of the call changes, so a refusal changes nothing.
   */
  function changeRefusal(service, { kind, target }) {
    if (!service.version) return service.state === "failed" ? null : invalidState(service.state);
    if (kind !== "settings") return null;
    const missing = lacking(declarationOf(service), service, target);
    return missing.length > 0 ? failure(422, "settings_missing", settingsMissingWords(missing), { settings: missing }) : null;
  }

  /**
   * A change of settings or size (services.js changeOrRefresh): a refresh of a service that runs a release, its
   * settings checked against that release now; a service whose first release failed takes it at once; one whose first
   * release is still under way refuses it. @returns {{ refusal: any } | { refresh: any }}
   */
  function changeOrRefresh(service, { kind, target }) {
    const refusal = changeRefusal(service, { kind, target });
    if (refusal) return { refusal };
    if (!service.version) {
      patch(service, { ...(target.settings ? { settings: target.settings } : {}), ...(target.secrets ? { secrets: target.secrets } : {}), ...(target.size ? { size: target.size } : {}) });
      return { refresh: null };
    }
    return { refresh: queueRefresh(service, { kind, toVersion: service.version, target }) };
  }

  /** Refuses a change to a service being deleted. @param {any} service */
  const unchangeable = (service) => (["deleting", "deleted"].includes(service.state) ? invalidState(service.state) : null);

  const engine = createStandInServiceEngine(world, {
    services, instances, releases, logs, hooks, liveOf, currentRefresh, releaseOf, stepOf, patch, event, syncRoutes
  });

  /** `POST /v1/projects/{p}/services` (createService). @param {string} projectId @param {any} body */
  function create(projectId, body) {
    const input = isRecord(body) ? body : {};
    const checked = unknownAppSecretNames(faults, invalid, input) ?? fieldsOf(invalid, input);
    if (checked.refusal) return checked.refusal;
    const { fields } = checked;
    if (!isRecord(input.app)) return invalid({ app: "The service's app: { git: { url, commit, path }, deployKey? }, or { version } of a release the project has." });
    const app = input.app.name ?? fields.name;
    if (typeof app !== "string" || !APP_NAME.test(app)) return invalid({ "app.name": "An app's name: a lowercase letter, then up to 40 lowercase letters, digits and hyphens." });
    if (input.app.version === undefined) return invalid({ app: "The stand-in makes a service from { name, version } of a release the project has only." });
    if (typeof input.app.version !== "string" || input.app.version.length === 0 || input.app.version.length > 64) return invalid({ "app.version": "A version of the app's releases." });
    const values = valuesOf(invalid, input);
    if (values.refusal) return values.refusal;
    const tagged = tagsOf(input.tags ?? {});
    if (tagged.errors) return invalid(tagged.errors);
    const release = releases.named(projectId, app, input.app.version);
    if (!release) return notFound("release");
    if (release.state === "retired") return failure(409, "invalid_state", "This can't be done while it is retired.", { state: "retired", version: release.version });
    if (nameTaken(projectId, fields.name) || hooks.nameTaken(projectId, fields.name)) return failure(409, "name_taken", `The name "${fields.name}" is already taken here.`, { name: fields.name });
    const refused = connectableRefusal(projectId, null, fields.connections) ?? routesRefusal(projectId, null, fields.routes)
      ?? world.admit(projectId, taking(fields.instances, fields.size));
    if (refused) return refused;
    const clash = clashOf({ projectId, app, secretsApp: fields.secretsApp, appSecretNames: fields.appSecretNames }, values.values);
    if (clash) return invalid(clash);
    const { routes: asked, ...kept } = fields;
    const service = {
      id: nextId("svc"),
      projectId,
      ...kept,
      app,
      version: null,
      previousVersion: null,
      port: null,
      healthPath: null,
      ...values.values,
      tags: tagged.tags,
      appSecretsTaken: {},
      state: "creating",
      lastError: null,
      createdAt: at(),
      changedAt: at(),
      deletedAt: null
    };
    const task = taskOf(invalid, input.task);
    if (task.refusal) return task.refusal;
    services.set(service.id, service);
    askRoutes(service, asked);
    const refresh = queueRefresh(service, { kind: "create", toVersion: release.version, task: task.task, held: input.hold === true });
    event(service, "service.created", { name: service.name, exposure: service.exposure, instances: service.instances, version: release.version });
    return answer(202, { service: view(service), refresh: refreshView(refresh) });
  }

  /** `PATCH /v1/services/{id}` (changeService): its count, size, health check, drain, routes, connections, tags, secretsApp or appSecretNames. */
  function change(service, body) {
    const input = isRecord(body) ? body : {};
    const checked = unknownAppSecretNames(faults, invalid, input) ?? fieldsOf(invalid, input, service);
    if (checked.refusal) return checked.refusal;
    const { fields } = checked;
    const tagged = input.tags === undefined ? null : tagsOf(input.tags);
    if (tagged?.errors) return invalid(tagged.errors);
    const raising = fields.instances !== undefined && fields.instances > service.instances;
    const growing = fields.size !== undefined && INSTANCE_SIZES[fields.size].vcpus + INSTANCE_SIZES[fields.size].memoryGib
      > INSTANCE_SIZES[service.size].vcpus + INSTANCE_SIZES[service.size].memoryGib;
    const count = fields.instances ?? service.instances;
    const before = taking(service.instances, service.size);
    const after = taking(count, fields.size ?? service.size);
    const resizing = fields.size !== undefined && fields.size !== service.size;
    const refused = unchangeable(service)
      ?? (resizing ? changeRefusal(service, { kind: "size", target: { size: fields.size } }) : null)
      ?? (fields.connections ? connectableRefusal(service.projectId, service.id, fields.connections) : null)
      ?? (fields.routes ? routesRefusal(service.projectId, service.id, fields.routes) : null)
      ?? (raising && faults.noCapacity ? failure(409, "no_capacity", "The region has no room for that many instances now; the count stays as it was.") : null)
      ?? (raising || growing ? world.admit(service.projectId, { vcpus: after.vcpus - before.vcpus, memoryGib: after.memoryGib - before.memoryGib }) : null);
    if (refused) return refused;
    const takesOthers = fields.secretsApp !== undefined || fields.appSecretNames !== undefined;
    const onReleaseNames = takesOthers ? appSecretsOnReleaseNames(declarationOf(service), Object.keys(takenBy(hooks.appSecretsOf, { ...service, ...fields }))) : null;
    if (onReleaseNames) return invalid(onReleaseNames);
    if (fields.instances !== undefined && fields.instances !== service.instances) {
      if (raising && service.version && !currentRefresh(service.id)) {
        const serving = liveOf(service.id).filter((one) => one.rotation !== "draining").length;
        for (let made = serving; made < fields.instances; made += 1) engine.startInstance(service, specOf(service), null);
      }
      event(service, "service.instances_changed", { from: service.instances, to: fields.instances });
    }
    const { size, routes: asked, ...rest } = fields;
    patch(service, { ...rest, ...(tagged ? { tags: tagged.tags } : {}) });
    const named = [...(tagged ? ["tags"] : []), ...["secretsApp", "appSecretNames"].filter((field) => rest[field] !== undefined)];
    if (named.length > 0) event(service, "service.changed", { fields: named });
    if (asked) askRoutes(service, asked);
    // Its refusal asked before anything changed (changeRefusal), the size change is taken now.
    const { refresh } = resizing ? changeOrRefresh(service, { kind: "size", target: { size } }) : { refresh: null };
    return answer(refresh ? 202 : 200, { service: view(service), refresh: refreshView(refresh) });
  }

  /**
   * `PUT /v1/services/{id}/settings` (replaceServiceSettings, serviceLinks.js withLinkSettings): a link's fields are its
   * link's alone, and kept, a link made ahead's too (M14); a name the release it runs or the one ahead gives a link or
   * fixes is refused; the whole set is checked against the release it runs (serviceFields.js checkSettings), which takes
   * a name it doesn't declare as a plain setting or a secret.
   */
  function putSettings(service, body) {
    const refused = unchangeable(service);
    if (refused) return refused;
    const values = valuesOf(invalid, isRecord(body) ? body : {});
    if (values.refusal) return values.refusal;
    const declaration = declarationOf(service);
    const named = releaseNamesRefused([...Object.keys(values.values.settings), ...Object.keys(values.values.secrets)], [declaration, refreshAhead(service)?.declaration]);
    if (named) return invalid(named);
    const ahead = settingsAhead(service);
    const picked = (from) => Object.fromEntries(Object.entries(from).filter(([name]) => isLinkKey(name)));
    const target = { settings: { ...values.values.settings, ...picked(ahead.settings) }, secrets: { ...values.values.secrets, ...picked(ahead.secrets) } };
    const clash = clashOf(service, values.values);
    if (clash) return invalid(clash);
    const crowded = tooManySettings(target, world.settingsMax(service.region), declaration);
    if (crowded) return invalid(crowded);
    if (service.version) {
      const errors = valueErrors(declaration, target);
      if (errors) return invalid(errors);
    }
    const changed = changeOrRefresh(service, { kind: "settings", target });
    if (changed.refusal) return changed.refusal;
    return answer(changed.refresh ? 202 : 200, { service: view(service), refresh: refreshView(changed.refresh) });
  }

  /**
   * `POST /v1/services/{id}/releases` (createServiceRelease): an upload, built, then a refresh onto it; or, with a JSON
   * body, the release of its app the project has by `version`, with the settings it brings (broughtOf; mobilynet main
   * c3575399), which its refresh starts from the service's with and the service takes only once it succeeded.
   */
  function release(service, body, contentSha256, taskName) {
    const refused = unchangeable(service);
    if (refused) return refused;
    const asked = Buffer.isBuffer(body) ? { task: taskName } : (isRecord(body) ? body : {});
    const task = taskOf(invalid, asked.task);
    if (task.refusal) return task.refusal;
    const made = Buffer.isBuffer(body) ? releases.upload(service.projectId, service.app, body, contentSha256)
      : releaseByVersion({ releases, notFound, invalidState }, service, asked.version);
    if (made.refusal) return made.refusal;
    const brought = Buffer.isBuffer(body) ? { brought: null } : checkBrought(service, made.release, broughtOf(invalid, asked));
    if (brought.refusal) return brought.refusal;
    const refresh = queueRefresh(service, { kind: "release", toVersion: made.release.version, task: task.task, brought: brought.brought, held: asked.hold === true });
    return answer(202, {
      release: releases.view(made.release),
      build: made.started ? { id: made.release.buildId, state: "queued" } : null,
      service: view(service),
      refresh: refreshView(refresh)
    });
  }

  /**
   * What a release brings, checked (serviceLinks.js checkReleaseValues): a name the release gives a link or fixes is
   * refused, given, and a link's field always, given or removed (`remove` may name the others, to drop the service's
   * own value of it); and while no other refresh of the service is open, the service's settings with these must fit
   * the release it moves to (`422 validation_failed` for a name it doesn't declare that isn't text or is MobilyNet's
   * own, a value that doesn't fit the setting the release declares, a value of the service's own on a name the release
   * gives a link or fixes, past the region's limit, or `settings_missing`). Behind an open one it is checked as its build passed, as every refresh is (releaseRefusal).
   */
  function checkBrought(service, release, read) {
    if (read.refusal || !read.brought) return read;
    const { settings, secrets, remove } = read.brought;
    const named = releaseNamesRefused([...Object.keys(settings), ...Object.keys(secrets)], [release.declaration]) ?? releaseNamesRefused(remove, []);
    if (named) return { refusal: invalid(named) };
    if (refreshesOf(service.id).some((one) => OPEN_REFRESH.includes(one.state))) return read;
    const values = withBrought(service, read.brought);
    const refused = clashOf(service, values) ?? tooManySettings(values, world.settingsMax(service.region), release.declaration) ?? ownOnReleaseNames(release.declaration, values)
      ?? valueErrors(release.declaration, values);
    if (refused) return { refusal: invalid(refused) };
    const missing = lacking(release.declaration, service, values);
    return missing.length > 0 ? { refusal: failure(422, "settings_missing", settingsMissingWords(missing), { settings: missing }) } : read;
  }

  /**
   * The names given that no service sets, by name in mobilynet's words (environment.js releaseNameProblem): a link's
   * field, or a name one of these releases gives a link or fixes; null when none. @param {string[]} names @param {any[]} declarations
   */
  function releaseNamesRefused(names, declarations) {
    const refused = Object.fromEntries(names.map((name) => [name, releaseNameProblem(name, declarations.filter(Boolean))]).filter(([, why]) => why));
    return Object.keys(refused).length > 0 ? refused : null;
  }

  /** `POST /v1/services/{id}/actions/rollback` (rollBackService). */
  function rollBack(service) {
    const refused = unchangeable(service);
    if (refused) return refused;
    if (!service.previousVersion) return failure(409, "no_previous_version", "This service has no previous version to roll back to.");
    const refresh = queueRefresh(service, { kind: "rollback", toVersion: service.previousVersion });
    return answer(202, { service: view(service), refresh: refreshView(refresh) });
  }

  /** `DELETE /v1/services/{id}` (deleteService): its refreshes stop, then it drains and goes. */
  function remove(service) {
    if (service.state !== "deleting") {
      for (const refresh of refreshesOf(service.id).filter((one) => OPEN_REFRESH.includes(one.state))) {
        if (refresh.state !== "queued") refresh.steps.push(stepOf("aborted", null, "The service was deleted."));
        Object.assign(refresh, { state: "aborted", finishedAt: at() });
      }
      patch(service, { state: "deleting" });
    }
    return answer(202, { service: view(service) });
  }

  /** A change whose Idempotency-Key is optional: kept with its answer when given. */
  const idempotent = (key, fingerprint, make) => (key ? once(key, fingerprint, make) : make());

  /** `POST /v1/projects/{p}/apps/{app}/releases` (addProjectRelease): 202 `{ release }`, building. */
  function projectRelease(projectId, app, body, contentSha256) {
    if (!APP_NAME.test(app)) return invalid({ app: "An app's name: a lowercase letter, then up to 40 lowercase letters, digits and hyphens." });
    const made = releases.upload(projectId, app, body, contentSha256);
    return made.refusal ?? answer(202, { release: releases.view(made.release) });
  }

  /**
   * Answers a request about App Services, or null when it is none of them.
   * @param {{ method: string, path: string, params: URLSearchParams, body: any, idempotencyKey?: string, contentSha256?: string, caller: any }} request
   */
  function request({ method, path, params, body, idempotencyKey, contentSha256, caller }) {
    const inProject = /^\/v1\/projects\/([^/]+)\/(services|apps\/([^/]+)\/releases)$/u.exec(path);
    if (inProject) {
      const projectId = decodeURIComponent(inProject[1]);
      if (!world.reaches(caller, projectId)) return notFound("project");
      if (inProject[2] === "services" && method === "POST") return once(idempotencyKey, `${projectId} service ${JSON.stringify(body)}`, () => create(projectId, body));
      if (inProject[2] === "services" && method === "GET") {
        const listed = [...services.values()].filter((one) => one.projectId === projectId && one.state !== "deleted" && tagsMatch(one.tags, params));
        return answer(200, pageOf(listed.reverse().map(view), params));
      }
      if (inProject[3] !== undefined && method === "POST") return projectRelease(projectId, decodeURIComponent(inProject[3]), body, contentSha256);
      return null;
    }
    const servicePath = /^\/v1\/services\/([^/]+)(\/.*)?$/u.exec(path);
    if (!servicePath) return null;
    const service = services.get(decodeURIComponent(servicePath[1]));
    if (!service || service.state === "deleted" || !world.reaches(caller, service.projectId)) return notFound("service");
    const rest = servicePath[2] ?? "";
    const route = `${method} ${rest}`;
    if (route === "GET ") return answer(200, { service: view(service) });
    if (route === "PATCH ") return idempotent(idempotencyKey, `${service.id} change ${JSON.stringify(body)}`, () => change(service, body));
    if (route === "DELETE ") return remove(service);
    if (route === "PUT /settings") return idempotent(idempotencyKey, `${service.id} settings ${JSON.stringify(body)}`, () => putSettings(service, body));
    if (route === "POST /releases" && Buffer.isBuffer(body)) return release(service, body, contentSha256, params.get("task"));
    if (route === "POST /releases") return idempotent(idempotencyKey, `${service.id} release ${JSON.stringify(body)}`, () => release(service, body));
    if (route === "POST /actions/rollback") return idempotent(idempotencyKey, `${service.id} rollback`, () => rollBack(service));
    if (route === "GET /instances") {
      const withRemoved = params.get("removed") === "true";
      const listed = [...instances.values()].filter((one) => one.serviceId === service.id && ((one.rotation !== "gone" && one.rotation !== "task")
        || (withRemoved && one.rotation === "gone" && Date.parse(one.logsUntil) > now().getTime())));
      return answer(200, pageOf(listed.map((one) => instanceView(service, one)), params));
    }
    if (route === "GET /refreshes") return answer(200, pageOf(refreshesOf(service.id).reverse().map(refreshView), params));
    if (route === "GET /logs") return logs.read(service, params);
    const refreshPath = /^\/refreshes\/([^/]+)(\/actions\/(abort|start))?$/u.exec(rest);
    if (refreshPath && method === (refreshPath[2] ? "POST" : "GET")) {
      const refresh = refreshes.get(decodeURIComponent(refreshPath[1]));
      if (!refresh || refresh.serviceId !== service.id) return notFound("refresh");
      if (!refreshPath[2]) return answer(200, { refresh: refreshView(refresh) });
      if (refreshPath[3] === "start") return startHeld(world, refresh, stepOf("started"));
      if (!engine.abort(service, refresh)) return failure(409, "refresh_not_running", `This refresh is ${refresh.state}: only a refresh queued, building or rolling can be aborted.`, { state: refresh.state });
      return answer(202, { refresh: refreshView(refresh) });
    }
    return null;
  }

  /**
   * A service's refresh ahead (engine-support M14, serviceLinks.js refreshAhead): the refresh in progress (`building`
   * or `rolling`; one runs at a time) when it moves the service to another release than the one it runs (its first, a
   * release, a rollback), with that release's declaration (an upload's, read at its intake). Every refresh still
   * queued runs after it, and an aborting one moves the service nowhere. Null without one.
   * @param {any} service @returns {{ refresh: any, declaration: any } | null}
   */
  function refreshAhead(service) {
    const refresh = refreshesOf(service.id).find((one) => ["building", "rolling"].includes(one.state));
    if (!refresh || !MOVING_KINDS.includes(refresh.kind) || refresh.toVersion === service.version) return null;
    return { refresh, declaration: releaseOf(service, refresh.toVersion)?.declaration ?? null };
  }

  /**
   * A service as a link reaches it (serviceLinks.js linkConsumer): of the hosted service's project and not being
   * deleted, with the declaration of the release it runs (null before its first), its refresh ahead, and `pending`
   * while a move can't be checked yet: that refresh hasn't read its release, or a refresh moving the service is still
   * queued.
   * @param {string} serviceId @param {string} projectId
   */
  function linkConsumer(serviceId, projectId) {
    const service = services.get(serviceId);
    if (!service || service.projectId !== projectId || ["deleting", "deleted"].includes(service.state)) return { refusal: notFound("service") };
    const ahead = refreshAhead(service);
    const queued = refreshesOf(service.id).some((one) => one.state === "queued" && MOVING_KINDS.includes(one.kind));
    return { service, declaration: declarationOf(service), ahead, pending: Boolean((ahead && !ahead.declaration) || queued) };
  }

  const { linkSettingsAhead, dropLinkSettings, linkSettingsRefusal, linkSettings } = standInLinkSettings({
    refreshesOf, queuedSettings, settingsAhead, changeRefusal, changeOrRefresh, engine
  });

  /** Whether a mobilynet project has a live service by that name. */
  function nameTaken(projectId, name) {
    return [...services.values()].some((one) => one.projectId === projectId && one.name === name && one.state !== "deleted");
  }

  /** What a project's live services take of its quotas: their instances asked for, times their sizes. @param {string} projectId */
  function usage(projectId) {
    const used = { vcpus: 0, memoryGib: 0 };
    for (const one of services.values()) {
      if (one.projectId !== projectId || ["deleting", "deleted"].includes(one.state)) continue;
      const took = taking(one.instances, one.size);
      used.vcpus += took.vcpus;
      used.memoryGib += took.memoryGib;
    }
    return used;
  }

  /** The instances a service's routes send to: those in rotation. @param {string} serviceId */
  const serving = (serviceId) => liveOf(serviceId).filter((one) => one.rotation === "in").map((one) => one.id);

  /** A public App Service of the project, not being deleted, which a route may send to; or null. */
  function routable(projectId, serviceId) {
    const service = typeof serviceId === "string" ? services.get(serviceId) : null;
    return service?.projectId === projectId && service.exposure === "public" && !["deleting", "deleted"].includes(service.state) ? service : null;
  }

  return Object.freeze({
    request,
    advance: () => {
      logs.advance();
      engine.advance();
    },
    linkConsumer,
    linkSettings,
    linkSettingsRefusal,
    /** The releases the live App Services taking an app's secret of a name run or move to: their names are theirs (secrets.js). */
    declarationsTaking: (projectId, app, name) => [...services.values()]
      .filter((one) => one.projectId === projectId && secretsAppOf(one) === app && (one.appSecretNames ?? [name]).includes(name) && !["deleting", "deleted"].includes(one.state))
      .flatMap((one) => [declarationOf(one), refreshAhead(one)?.declaration]).filter(Boolean),
    linkSettingsAhead,
    dropLinkSettings,
    nameTaken,
    usage,
    serving,
    routable,
    useHooks: (given) => Object.assign(hooks, given),
    controls: standInControls({
      services, instances, refreshesOf, logs, view, instanceView, refreshView, declarationAt: (service, version) => releaseOf(service, version)?.declaration ?? null
    })
  });
}

export { createStandInServices };
