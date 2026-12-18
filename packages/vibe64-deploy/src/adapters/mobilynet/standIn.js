import { HOST_REGIONS, SERVICE_SETTINGS, previousTagNames } from "./standIn/catalogue.js";
import { createStandInHosted } from "./standIn/hosted.js";
import { createStandInMachines } from "./standIn/machines.js";
import { createStandInNetwork } from "./standIn/network.js";
import { createStandInOverview } from "./standIn/overview.js";
import { prices } from "./standIn/prices.js";
import { createStandInReleases } from "./standIn/releases.js";
import { createStandInSecrets } from "./standIn/secrets.js";
import { createStandInServices } from "./standIn/services.js";
import { createStandInSignRequests } from "./standIn/signRequests.js";

// mobilynet's stand-in for the deploy engine: a `fetch` that answers the requests the engine's client makes
// (client.js), in memory, with the shapes, states, errors and idempotency of mobilynet's API (its OpenAPI document at
// mobilynet main c6af5ca3), for a mobilynet organisation's projects: App Services made from a project's releases of an
// app, public or internal, with their connections, refreshes and instances, each instance with its `_mobilynet`
// (standIn/services.js, serviceEngine.js, releases.js); hosted services of the catalogue's four apps with several links
// each, and their shares with other projects (standIn/hosted.js, standIn/shares.js); regions, domains and routes (standIn/network.js); prices
// (standIn/prices.js); and the parts mobilynet is building for the engine (its docs/stages/engine-support.md at
// 7d775240): App Service instances in the project's vCPU and memory quotas beside its hosted services' machines (M12),
// read with their use as mobilynet's readQuotas answers them, and a monthly spending cap that refuses new creates and
// scale-ups (M13); and tags on App Services and hosted services, as mobilynet has them since its tags change (its
// docs/stages/tags.md): `tags` in a create's or a change's body and in every answer, a list filtered by `tag=name:value`,
// and tags' previous name, `labels` in a body or `label=` in a query, refused `422` under that name. A project's
// overview answers what its lists answer in one read, made from those lists' answers (standIn/overview.js). A signed
// release's part too: a project's machines and their apps, its release keys, and a prebuilt release of a machine's app,
// checked at once and moved to as mobilynet does (standIn/machines.js, releases.js prebuilt), and the sign request that
// asks the release key's holder to sign its manifest on their own device (standIn/signRequests.js), whose signers and
// picks the stand-in's controls play. Nothing here reaches a network.
//
// Keys: the stand-in starts with one mobilynet project (`projectId`) and one key of it (`key`) holding the scopes the
// engine's key holds (ENGINE_SCOPES) unless made with `scopes`; `addKey` makes others, of a project or of the
// organisation (`projectId: null`, which reaches every project), and `GET /v1/whoami` names any of them as mobilynet
// does. A request without a known key answers `401 unauthenticated` (but `GET /v1/prices`, which needs none), a revoked
// one `401 key_revoked`, an expired one (or one past its `lifeSeconds`) `401 key_expired`; a route needing a scope the
// key lacks `403 scope_missing`; another project's things `404`, as if there were none. A key `addKey` makes with a
// `creator` is that person's, whose authenticator's codes (`authenticatorCode(token)`) prove its reads of a secret;
// `mintKey` mints a key no person made, as an organisation key mints one (secrets:read alone, living at most 10
// minutes). App secrets and a machine app's secrets, with the rule a read of one keeps, are standIn/secrets.js's; the
// engine's key holds no `secrets:read`.
//
// Everything moves on only when `advance()` runs (tests call it; `autoAdvance` runs it before every request): releases
// build, refreshes take a step, hosted services boot, links turn active. Faults, each a switch on `faults`:
//   down               every request fails with no answer, as fetch fails
//   noCapacity         a hosted service's create and a service's count raise answer no_capacity
//   instancesUnhealthy an App Service's new instances never get healthy: its refresh fails instance_never_healthy;
//                      `true`, every one; a function of the instance (its version, settings and secrets), those it
//                      answers true for, as an app that refuses a setting's value as it boots
//   neverBoots         new hosted services stay `creating`
//   linksFail          a link's credential sync fails as it is issued: the link is `failed`, its `error` mobilynet's
//                      `{ code: "credentials_failed", message }` (hostedLinks.js credentialsEndOf); `true`, every link
//                      issued while it is on; a function of the link's view, those it answers true for
//   releaseBuildFails  a release's build fails, and a refresh onto it fails app_build_failed: `true`, its build
//                      command exited; `{ code, message }`, that failure, the refresh naming its message too
//   buildsWait         a release's new build stays `queued` until this is off, its read's `waiting` saying why: `true`,
//                      its project's other build goes first; `{ for, words, latestAt, startsBy }`, those words (a
//                      build server that holds its base, say), as mobilynet's buildWaits.js gives them
//   instantBuilds      a refresh whose release is built already passes its build and starts its first instances in
//                      the step it starts, as mobilynet's reconcile does with a reused build (one transaction:
//                      currentRefresh, advanceBuild, roll), so it is never seen building: a production Deploy handed
//                      a service a release at 23:42:09 and its refresh's build_started, build_passed and first
//                      instance_started were all at 23:42:10 (18 Nov). A refresh asked held still waits, its build
//                      passed, until it is started (services.js)
//   releaseTaskFails   a release task a refresh runs fails, and so does the refresh, release_task_failed, before any
//                      instance starts: `true`, its command exited with an error; `{ outcome, output }`, the outcome
//                      (`failed`, `timeout`, `machine_failed`) and the lines its instance's logs then hold
//   olderHost          a host of each region with hosts runs an agent before 2.9.0, which takes 50 entries for an
//                      app: an App Service there holds 49 settings and secrets in all, as its region says, not 199
//   switchBack         a machine's app moving to a prebuilt release fails its check, and its host switches it back to
//                      the version it ran: `true`, `check_failed`; `{ code, message }`, that failure in its lastFailure
//   hostNotUpdated     a machine's server runs an older host agent: a prebuilt release answers `409 host_not_updated`
//   noOverview         mobilynet before its project overview: `GET /v1/projects/{p}/overview` answers `404`, as a route
//                      it has none of
//   overviewTooLarge   a project's overview answers `409 overview_too_large`, as one past 1,000 App Services does
//   noVpsAppsList      mobilynet before its project-wide list of its machines' apps: `GET /v1/projects/{p}/vps-apps`
//                      answers as a route it has none of (`unknownEndpoint`)
//   noAppSecretNames   mobilynet before a service names which of its app's secrets it takes (2f1140f8f): a service's
//                      view has no `appSecretNames`, and a create or PATCH naming them is refused `422
//                      validation_failed` under it, as a field it doesn't know
//
// Every request is kept in order (`requests()`: its method, path, query, Idempotency-Key, JSON body or upload's
// SHA-256, and the status and error code it got, none for a held read its asker ended), so a test can see what was
// asked and of what. A project's overview read asked `since` its version and to `wait` is held as mobilynet holds it,
// looked at again each of the stand-in's seconds (`secondMs` ms, a real one by default; `holding()` counts those held,
// and `heldSeconds()` how many of its seconds the last read asked to `wait` was held, 0 for one answered at once).
// STAND-IN ONLY: leases (`/v1/leases`) answer in the shape the engine asks mobilynet for (client.js), which mobilynet
// has not built yet; idempotency keys are kept across the organisation, not per key; at a create or
// scale-up the spending cap is asked before the quotas; there are no mobilynet machines, allow rules, webhooks or usage.

/**
 * The scopes the engine's key holds: App Services, hosted services, the network, events and usage; never a machine, project,
 * key, DNS, webhook or audit scope.
 */
const ENGINE_SCOPES = Object.freeze([
  "services:read", "services:deploy", "services:manage", "hosted:read", "hosted:manage", "network:read", "network:manage",
  "events:read", "usage:read"
]);
/** A project's quotas, as mobilynet's quotas.js gives an ordinary project. */
const DEFAULT_LIMITS = Object.freeze({ machines: 10, vcpus: 20, memoryGib: 40, diskGib: 1000 });
const QUOTAS = Object.freeze(Object.keys(DEFAULT_LIMITS));
// Each quota's unit, as mobilynet's machines.js QUOTAS name them.
const QUOTA_UNITS = Object.freeze({ machines: "machines", vcpus: "vCPU", memoryGib: "GiB of RAM", diskGib: "GiB of data disk" });
const FAULTS = Object.freeze([
  "down", "noCapacity", "instancesUnhealthy", "neverBoots", "linksFail", "releaseBuildFails", "buildsWait", "instantBuilds", "releaseTaskFails", "olderHost",
  "switchBack", "hostNotUpdated", "noOverview", "overviewTooLarge", "noVpsAppsList", "noAppSecretNames"
]);
// The bodies the stand-in reads as an upload's bytes: a release's tarball, gzip or (a prebuilt release) plain.
const UPLOAD_TYPES = Object.freeze(["application/gzip", "application/x-tar"]);
const LEASE_MAX_SECONDS = 3600;
// The longest a minted key holding secrets:read may live (mobilynet's mint rule).
const MINT_READ_SECONDS = 600;
const LEASE_TEXT = 200;
// mobilynet's Idempotency-Key: 1 to 128 printable characters (its idempotency.js).
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/u;

const ID = "[^/]+";
/** Each route's scope by method, as the OpenAPI document's `x-scopes` give them; the first pattern that matches decides. */
const ROUTES = Object.freeze([
  ["^/v1/(regions|hosted-services/catalogue)$", {}],
  [`^/v1/projects/${ID}/events$`, { GET: "events:read" }],
  [`^/v1/projects/${ID}/(domains|routes)(/${ID})?(/actions/check)?$`, { GET: "network:read", POST: "network:manage", PATCH: "network:manage", DELETE: "network:manage" }],
  [`^/v1/projects/${ID}/apps/${ID}/releases$`, { POST: "services:deploy" }],
  [`^/v1/projects/${ID}/apps/${ID}/secrets$`, { GET: "services:read" }],
  [`^/v1/projects/${ID}/apps/${ID}/secrets/${ID}$`, { GET: "secrets:read", PUT: "services:manage", DELETE: "services:manage" }],
  [`^/v1/vps/${ID}/apps/${ID}/secrets$`, { GET: "vps:read" }],
  [`^/v1/vps/${ID}/apps/${ID}/secrets/${ID}$`, { GET: "secrets:read", PUT: "vps:manage" }],
  [`^/v1/vps/${ID}/apps/${ID}/settings/${ID}$`, { DELETE: "vps:manage" }],
  [`^/v1/projects/${ID}/services$`, { GET: "services:read", POST: "services:manage" }],
  [`^/v1/projects/${ID}/hosted-services$`, { GET: "hosted:read", POST: "hosted:manage" }],
  [`^/v1/projects/${ID}/spending-cap$`, { GET: "usage:read" }],
  [`^/v1/services/${ID}$`, { GET: "services:read", DELETE: "services:manage" }],
  [`^/v1/services/${ID}/settings$`, { PUT: "services:manage" }],
  [`^/v1/services/${ID}/(releases|actions/rollback)$`, { POST: "services:deploy" }],
  [`^/v1/services/${ID}/(instances|refreshes)(/${ID})?$`, { GET: "services:read" }],
  [`^/v1/services/${ID}/refreshes/${ID}/actions/(abort|start)$`, { POST: "services:deploy" }],
  [`^/v1/services/${ID}/logs$`, { GET: "services:read" }],
  [`^/v1/builds/${ID}/log$`, { GET: "vps:read" }],
  [`^/v1/builds/${ID}$`, { GET: "services:read" }],
  [`^/v1/builds/${ID}/actions/end$`, { POST: "services:deploy" }],
  ["^/v1/hosted-services/shared$", { GET: "hosted:read" }],
  [`^/v1/hosted-services/${ID}$`, { GET: "hosted:read", PATCH: "hosted:manage", DELETE: "hosted:manage" }],
  [`^/v1/hosted-services/${ID}/shares(/${ID})?$`, { GET: "hosted:read", POST: "hosted:manage", DELETE: "hosted:manage" }],
  [`^/v1/hosted-services/${ID}/links(/${ID})?$`, { GET: "hosted:read", POST: "hosted:manage", DELETE: "hosted:manage" }],
  [`^/v1/hosted-services/${ID}/backups$`, { GET: "hosted:read" }],
  [`^/v1/projects/${ID}/(vps|vps-apps|release-keys)$`, { GET: "vps:read" }],
  [`^/v1/vps/${ID}/apps(/${ID})?$`, { GET: "vps:read" }],
  [`^/v1/vps/${ID}/apps/${ID}/releases$`, { POST: "vps:manage" }],
  [`^/v1/leases(/${ID})?$`, { POST: "services:deploy", PATCH: "services:deploy", DELETE: "services:deploy" }],
  [`^/v1/sign-requests(/${ID})?(/cancel)?$`, { GET: "signatures:request", POST: "signatures:request" }]
].map(([pattern, methods]) => Object.freeze([new RegExp(pattern, "u"), Object.freeze(methods)])));
const SERVICE_PATH = new RegExp(`^/v1/services/${ID}$`, "u");
// A secret's own path, whose body's value the request log keeps as [secret].
const SECRET_PATH = new RegExp(`^/v1/(projects|vps)/${ID}/apps/${ID}/secrets/${ID}$`, "u");
const SERVICE_RELEASE_PATH = new RegExp(`^/v1/services/${ID}/releases$`, "u");
const BUILD_LOG_PATH = new RegExp(`^/v1/builds/(${ID})/log$`, "u");
const BUILD_PATH = new RegExp(`^/v1/builds/(${ID})(/actions/end)?$`, "u");

/**
 * The scope a request needs, or null: a service's PATCH `services:manage` for any field but `instances`, which needs
 * `services:deploy` (mobilynet's services.js DEPLOY_FIELDS), and a release that brings settings, secrets or names to
 * remove `services:manage` as well as `services:deploy` (mobilynet main c3575399); the first missing one is named.
 * @param {string} method @param {string} path @param {any} body @param {Set<string>} held
 */
function missingScope(method, path, body, held) {
  if (method === "PATCH" && SERVICE_PATH.test(path)) {
    const fields = Object.keys(body && typeof body === "object" ? body : {}).filter((field) => body[field] !== undefined);
    const needed = [...(fields.some((field) => field !== "instances") ? ["services:manage"] : []), ...(fields.includes("instances") || fields.length === 0 ? ["services:deploy"] : [])];
    return needed.find((scope) => !held.has(scope)) ?? null;
  }
  const bringing = (body && typeof body === "object" && !Buffer.isBuffer(body) ? ["settings", "secrets", "remove"] : []).some((field) => body[field] !== undefined && body[field] !== null);
  if (method === "POST" && SERVICE_RELEASE_PATH.test(path) && bringing) return ["services:deploy", "services:manage"].find((scope) => !held.has(scope)) ?? null;
  // A build's log takes `packages:publish` in place of `vps:read` (mobilynet's buildModel.js buildReader).
  if (method === "GET" && BUILD_LOG_PATH.test(path) && held.has("packages:publish")) return null;
  const scope = ROUTES.find(([pattern]) => pattern.test(path))?.[1][method];
  return scope && !held.has(scope) ? scope : null;
}

/** An upload's bytes: a Buffer or typed array as it is, a stream or async iterable (a streamed body) read whole. */
async function bytesOf(body) {
  if (typeof body?.[Symbol.asyncIterator] !== "function") return Buffer.from(body);
  const parts = [];
  for await (const chunk of body) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

/**
 * @param {{ now?: () => Date, autoAdvance?: boolean, scopes?: ReadonlyArray<string>, baseUrl?: string, secondMs?: number }} [options]
 */
function createMobilynetStandIn({
  now = () => new Date(), autoAdvance = false, scopes = ENGINE_SCOPES, baseUrl = "https://api.mobilynet.standin", secondMs = 1000
} = {}) {
  const origin = new URL(baseUrl).origin;
  let counter = 0;
  const nextId = (prefix) => `${prefix}_s${String(++counter).padStart(6, "0")}`;
  const at = () => now().toISOString();
  /** @type {Map<string, any>} each mobilynet project of the organisation */
  const projects = new Map();
  /**
   * Each key, by its token: a person's (`creator`, whose fresh authenticator codes prove a secret's read) or none's,
   * and when it was made and ends (`expiresAt`, null for a key that doesn't).
   * @type {Map<string, { id: string, token: string, name: string, projectId: string | null, scopes: Set<string>, state: string, creator: any, createdAt: string, expiresAt: string | null, mintedBy: string | null }>}
   */
  const keys = new Map();
  /** @type {Map<string, any>} each lease, by id */
  const leases = new Map();
  /** @type {Map<string, { fingerprint: string, answer: any }>} */
  const idempotency = new Map();
  const events = [];
  const log = [];
  let holding = 0;
  let lastHeldSeconds = 0;

  const failure = (status, code, message, details = null) => ({ status, body: { error: { code, message, details, requestId: nextId("req") } } });
  /** mobilynet's `422 validation_failed`, `Check <fields>.` with the field errors. @param {Record<string, string>} fieldErrors */
  const invalid = (fieldErrors) => failure(422, "validation_failed", `Check ${Object.keys(fieldErrors).join(", ")}.`, { fieldErrors });
  const answer = (status, body) => ({ status, body });
  const month = () => at().slice(0, 7);

  const world = {
    now,
    at,
    nextId,
    failure,
    answer,
    faults: Object.fromEntries(FAULTS.map((name) => [name, false])),
    /** Every route (network.js makes, keeps and answers them; services.js asks names of them). */
    routes: [],
    /** How many settings and secrets an App Service of a region holds now, its links' among them. @param {string} region */
    settingsMax: (region) => (world.faults.olderHost && HOST_REGIONS.includes(region) ? SERVICE_SETTINGS.earlier : SERVICE_SETTINGS.current),
    /**
     * mobilynet's `404 not_found` for a thing it has none of, `No such <resource>.`, naming it in its details as its
     * customerErrors.js notFound does (`details: { resource }`). @param {string} resource
     */
    notFound: (resource) => failure(404, "not_found", `No such ${resource}.`, { resource }),
    /**
     * mobilynet's `404 not_found` for a route it has none of (its server.js not-found handler, a mobilynet before the
     * route): `No such endpoint: <method> <path>.`, naming no resource. @param {string} method @param {string} path
     */
    unknownEndpoint: (method, path) => failure(404, "not_found", `No such endpoint: ${method} ${path}.`, {}),
    /** Whether a caller's key reaches a mobilynet project: its own, or any with an organisation key. */
    reaches: (caller, projectId) => projects.has(projectId) && (caller.projectId === null || caller.projectId === projectId),
    /** A project of the organisation, or null: `{ id, name }`. @param {string} projectId */
    projectNamed: (projectId) => (projects.has(projectId) ? { id: projectId, name: projects.get(projectId).name } : null),
    /** The organisation's name, as whoami names it. */
    organisationName: "Stand-in organisation",
    /** mobilynet's refusal of a key without a scope, or null when it holds it. */
    scopeRefusal: (caller, scope) => (caller.scopes.has(scope) ? null : failure(403, "scope_missing", `This needs the ${scope} scope.`, { scope })),
    /** An event of a mobilynet project. */
    emitIn: (projectId, type, resource, details) => {
      events.push({ id: String(events.length + 1), type, at: at(), projectId, resource, details });
    },
    /**
     * A request's Idempotency-Key: the answer it got again for the same request, `409 idempotency_key_reused` for
     * another, `400 invalid_request` without one; mobilynet keeps an answer only when the request did something.
     * @param {string | undefined} key @param {string} fingerprint @param {() => any} make
     */
    once: (key, fingerprint, make) => {
      if (!key || !IDEMPOTENCY_KEY.test(key)) return failure(400, "invalid_request", "Send an Idempotency-Key header (up to 128 characters) with every create.", { header: "Idempotency-Key" });
      const known = idempotency.get(key);
      if (known) return known.fingerprint === fingerprint ? known.answer : failure(409, "idempotency_key_reused", "This Idempotency-Key was used with another request.");
      const made = make();
      if (made.status < 400) idempotency.set(key, { fingerprint, answer: made });
      return made;
    },
    /**
     * Whether a mobilynet project may add what a create or scale-up adds (engine-support M12, M13): refused `409
     * spending_cap_reached` once its spend this month reached its cap, then `429 quota_exceeded` naming the first quota
     * it would pass. Null when it may.
     * @param {string} projectId @param {{ machines?: number, vcpus?: number, memoryGib?: number, diskGib?: number }} adding
     */
    admit: (projectId, adding) => {
      const project = projects.get(projectId);
      if (project.capNano !== null && project.spentNano >= project.capNano) {
        return failure(409, "spending_cap_reached", `The project has reached its spending cap for ${month()}: raise the cap, or remove something.`, {
          projectId, capNano: project.capNano.toString(), spentNano: project.spentNano.toString(), month: month(), currency: prices.currency
        });
      }
      const used = usedBy(projectId);
      for (const quota of QUOTAS) {
        const limit = project.limits[quota];
        if ((adding[quota] ?? 0) > 0 && used[quota] + adding[quota] > limit) {
          return failure(429, "quota_exceeded", `The project has used its quota of ${quota} (${limit}).`, { quota, limit });
        }
      }
      return null;
    }
  };

  /** What a mobilynet project's App Services and hosted services take of its quotas now. @param {string} projectId */
  function usedBy(projectId) {
    const used = { ...services.usage(projectId), machines: 0, diskGib: 0 };
    for (const [quota, amount] of Object.entries(hosted.usage(projectId))) used[quota] += amount;
    return used;
  }

  const releases = createStandInReleases(world);
  const network = createStandInNetwork(world, {
    members: (serviceId) => services.serving(serviceId),
    routable: (projectId, serviceId) => services.routable(projectId, serviceId)
  });
  const services = createStandInServices(world, { releases, network });
  const hosted = createStandInHosted(world, { services, prices });
  services.useHooks({ nameTaken: hosted.nameTaken, consumerGone: hosted.consumerGone, refreshFailed: hosted.refreshFailed });
  const machines = createStandInMachines(world, { releases });
  const secrets = createStandInSecrets(world, { declarationsTaking: services.declarationsTaking, machineApp: machines.appOf });
  services.useHooks({ appSecretsOf: secrets.takenOf });
  const signing = createStandInSignRequests(world, { releaseKeysOf: machines.releaseKeysOf, projectName: (id) => projects.get(id)?.name ?? id });
  const overview = createStandInOverview(world, { route: (request) => routed(request), appsOf: secrets.appsOf, projectName: (id) => projects.get(id).name });

  /**
   * Moves everything one step on: releases build, services refresh, hosted services boot, links turn active, machines'
   * apps move to their prebuilt releases.
   */
  function advance() {
    services.advance();
    hosted.advance();
    machines.advance();
  }

  /** A mobilynet project of the organisation, with mobilynet's default quotas, no spending cap and nothing spent. @param {string} name */
  function addProject(name) {
    const id = nextId("prj");
    projects.set(id, { id, name, limits: { ...DEFAULT_LIMITS }, capNano: null, spentNano: 0n, changedAt: null });
    return id;
  }

  /**
   * A person's authenticator, as mobilynet's keyCreators.prove checks a code: each code it shows proves one read, and
   * then is used; after five wrong codes it is locked (this stand-in keeps it locked). @param {string} person
   */
  function authenticatorOf(person) {
    const shown = new Set();
    const used = new Set();
    let wrong = 0;
    let next = 0;
    return {
      person,
      /** The code the person's authenticator shows now. */
      code: () => {
        next += 1;
        const code = String(100000 + ((next * 7919) % 900000));
        shown.add(code);
        return code;
      },
      /** @param {string} code */
      prove: (code) => {
        if (wrong >= 5) return "locked";
        if (used.has(code)) return "used";
        if (!shown.has(code)) {
          wrong += 1;
          return "refused";
        }
        shown.delete(code);
        used.add(code);
        return "proved";
      }
    };
  }

  /**
   * A key: of a mobilynet project, or of the organisation (`projectId: null`). Answers its token. `creator` names the
   * person who made it, whose authenticator's codes (`authenticatorCode`) prove its reads of a secret; a key no person
   * made (one minted) has none. `lifeSeconds` ends it that long after it is made.
   * @param {{ projectId?: string | null, scopes?: ReadonlyArray<string>, creator?: string | null, lifeSeconds?: number | null, mintedBy?: string | null }} [key]
   */
  function addKey({ projectId = null, scopes: held = ENGINE_SCOPES, creator = null, lifeSeconds = null, mintedBy = null } = {}) {
    const id = nextId("key");
    const token = `mnk_standin_${id.slice(4)}`;
    const createdAt = at();
    const expiresAt = lifeSeconds === null ? null : new Date(now().getTime() + lifeSeconds * 1000).toISOString();
    keys.set(token, {
      id, token, name: `Stand-in key ${id.slice(5)}`, projectId, scopes: new Set(held), state: "active",
      creator: creator ? authenticatorOf(creator) : null, createdAt, expiresAt, mintedBy
    });
    return token;
  }

  /**
   * A key minted by another (an organisation's key minting one for a project, mobilynet's mint rule): `secrets:read`
   * only alone, living at most 10 minutes, and only by a key that holds it itself. Answers `{ token }`, or `{ refusal }`
   * as mobilynet's `422 validation_failed`.
   * @param {string} by the minting key's token
   * @param {{ projectId: string, scopes: string[], lifeSeconds: number }} asked
   */
  function mintKey(by, { projectId: mintedFor, scopes: asked, lifeSeconds }) {
    const minter = keyNamed(by);
    if (asked.includes("secrets:read") && (asked.length !== 1 || lifeSeconds > MINT_READ_SECONDS)) {
      return { refusal: { status: 422, code: "validation_failed", fieldErrors: { scopes: "secrets:read is minted alone, on a key that lives at most 10 minutes." } } };
    }
    const lacking = asked.find((scope) => !minter.scopes.has(scope));
    if (lacking) return { refusal: { status: 422, code: "validation_failed", fieldErrors: { scopes: `The minting key doesn't hold ${lacking}.` } } };
    return { token: addKey({ projectId: mintedFor, scopes: asked, lifeSeconds, mintedBy: minter.id }) };
  }

  const projectId = addProject("Production");
  const key = addKey({ projectId, scopes });

  /** The spending cap's view (engine-support M13). @param {any} project */
  function capView(project) {
    const { capNano, spentNano } = project;
    let state = "none";
    if (capNano !== null) state = spentNano >= capNano ? "reached" : spentNano * 10n >= capNano * 8n ? "warning" : "under";
    return {
      projectId: project.id,
      capNano: capNano === null ? null : capNano.toString(),
      month: month(),
      spentNano: spentNano.toString(),
      state,
      currency: prices.currency,
      meteredUntil: at(),
      changedAt: project.changedAt
    };
  }

  /** `POST /v1/leases`, `PATCH /v1/leases/{id}` and `DELETE /v1/leases/{id}`, in the caller's project. */
  function leaseRequest(method, path, body, caller) {
    const live = (lease) => Date.parse(lease.expiresAt) > now().getTime();
    const view = ({ id, name, holder, since, expiresAt }) => ({ id, name, holder, since, expiresAt });
    const until = (seconds) => new Date(now().getTime() + seconds * 1000).toISOString();
    const secondsWrong = (seconds) => !Number.isInteger(seconds) || seconds < 1 || seconds > LEASE_MAX_SECONDS;
    if (caller.projectId === null) return invalid({ key: "A lease is taken with a project's key." });
    if (path === "/v1/leases" && method === "POST") {
      const errors = {};
      for (const field of ["name", "holder"]) {
        if (typeof body?.[field] !== "string" || body[field].length === 0 || body[field].length > LEASE_TEXT) errors[field] = `Text of 1 to ${LEASE_TEXT} characters.`;
      }
      if (secondsWrong(body?.seconds)) errors.seconds = `A whole number of seconds from 1 to ${LEASE_MAX_SECONDS}.`;
      if (Object.keys(errors).length > 0) return invalid(errors);
      const held = [...leases.values()].find((lease) => lease.projectId === caller.projectId && lease.name === body.name && live(lease));
      if (held) {
        return failure(409, "lease_held", `${held.holder} holds ${held.name} since ${held.since}, until ${held.expiresAt}.`, {
          name: held.name, holder: held.holder, since: held.since, expiresAt: held.expiresAt
        });
      }
      for (const [id, lease] of leases) if (lease.projectId === caller.projectId && lease.name === body.name) leases.delete(id);
      const lease = { id: nextId("lse"), projectId: caller.projectId, name: body.name, holder: body.holder, since: at(), expiresAt: until(body.seconds) };
      leases.set(lease.id, lease);
      return answer(201, { lease: view(lease) });
    }
    const found = leases.get(decodeURIComponent(path.slice("/v1/leases/".length)));
    if (!found || found.projectId !== caller.projectId || !live(found)) return world.notFound("lease");
    if (method === "PATCH") {
      if (secondsWrong(body?.seconds)) return invalid({ seconds: `A whole number of seconds from 1 to ${LEASE_MAX_SECONDS}.` });
      found.expiresAt = until(body.seconds);
      return answer(200, { lease: view(found) });
    }
    if (method === "DELETE") {
      leases.delete(found.id);
      return answer(200, { removed: true });
    }
    return null;
  }

  /** The caller of a request by its bearer key, or its refusal. @param {string | null} authorization */
  function callerOf(authorization) {
    const token = /^Bearer (\S+)$/u.exec(authorization ?? "")?.[1];
    const found = token ? keys.get(token) : null;
    if (!found) return { refusal: failure(401, "unauthenticated", "Send an API key as Authorization: Bearer mnk_….") };
    if (found.state === "revoked") return { refusal: failure(401, "key_revoked", "This API key was revoked.") };
    if (found.state === "expired" || (found.expiresAt && Date.parse(found.expiresAt) <= now().getTime())) {
      return { refusal: failure(401, "key_expired", "This API key has expired.") };
    }
    return { caller: found };
  }

  /** The calling key as mobilynet's whoami names it (any key): its id, name and scopes, its project and organisation. */
  function whoamiOf(caller) {
    const project = caller.projectId ? projects.get(caller.projectId) : null;
    return {
      key: { id: caller.id, name: caller.name, scopes: [...caller.scopes].sort(), expiresAt: caller.expiresAt, provider: null },
      project: project ? { id: project.id, name: project.name, sandbox: false } : null,
      organisation: { id: "org_standin", name: world.organisationName }
    };
  }

  /** One request, answered `{ status, body }`. */
  function answerOf({ method, path, params, body, idempotencyKey, contentSha256, release, authorization, authenticatorCode }) {
    if (method === "GET" && path === "/v1/prices") return answer(200, prices.answer());
    const { caller, refusal } = callerOf(authorization);
    if (refusal) return refusal;
    if (method === "GET" && path === "/v1/whoami") return answer(200, whoamiOf(caller));
    const lacking = missingScope(method, path, body, caller.scopes);
    if (lacking) return world.scopeRefusal(caller, lacking);
    const previous = previousTagNames(body, params);
    if (previous) return invalid(previous);
    if (autoAdvance) advance();
    return routed({ method, path, params, body, idempotencyKey, contentSha256, release, caller, authenticatorCode });
  }

  /**
   * A request whose key was checked, answered `{ status, body }` by what it is about (a project's overview asks its
   * lists here too).
   * @param {{ method: string, path: string, params: URLSearchParams, body?: any, idempotencyKey?: string, contentSha256?: string, release?: string, caller: any, authenticatorCode?: string }} request
   */
  function routed(request) {
    const { method, path, params, body, caller } = request;
    const answered = secrets.request(request) ?? network.request(request) ?? services.request(request) ?? hosted.request(request)
      ?? machines.request(request) ?? signing.request(request) ?? overview.request(request);
    if (answered) return answered;
    if (/^\/v1\/leases(\/[^/]+)?$/u.test(path)) return leaseRequest(method, path, body, caller) ?? world.unknownEndpoint(method, path);
    const buildLog = method === "GET" ? BUILD_LOG_PATH.exec(path) : null;
    if (buildLog) {
      const part = releases.buildLog((id) => world.reaches(caller, id), decodeURIComponent(buildLog[1]), Number(params.get("after") || 0));
      return part ? answer(200, part) : world.notFound("build");
    }
    const buildPath = BUILD_PATH.exec(path);
    if (buildPath && method === (buildPath[2] ? "POST" : "GET")) {
      const reaches = (id) => world.reaches(caller, id);
      const id = decodeURIComponent(buildPath[1]);
      const answered = buildPath[2] ? releases.endBuild(reaches, id) : releases.readBuild(reaches, id);
      if (!answered) return world.notFound("build");
      return "status" in answered ? answered : answer(200, answered);
    }
    const projectPath = /^\/v1\/projects\/([^/]+)\/(events|spending-cap|quotas)$/u.exec(path);
    if (projectPath && method === "GET") {
      const id = decodeURIComponent(projectPath[1]);
      if (!world.reaches(caller, id)) return world.notFound("project");
      if (projectPath[2] === "spending-cap") return answer(200, { spendingCap: capView(projects.get(id)) });
      if (projectPath[2] === "quotas") {
        const used = usedBy(id);
        const quotas = QUOTAS.map((quota) => ({ quota, unit: QUOTA_UNITS[quota], limit: projects.get(id).limits[quota], used: used[quota] }));
        return answer(200, { quotas, rateLimits: { perSecond: 20, perMinute: 600 }, openRequests: [] });
      }
      const after = Number(params.get("after") || 0);
      const limit = Math.min(Number(params.get("limit") || 100), 100);
      const own = events.filter((event) => event.projectId === id && Number(event.id) > after);
      const page = own.slice(0, limit).map((event) => structuredClone(event));
      return answer(200, { items: page, next: own.length > limit ? page.at(-1).id : null });
    }
    return world.unknownEndpoint(method, path);
  }

  /**
   * mobilynet answering a request, as `fetch` does: a Response with JSON and its `Request-Id`.
   * @param {string | URL} input @param {RequestInit} [init]
   */
  async function standInFetch(input, init = {}) {
    if (world.faults.down) throw new TypeError("fetch failed (the stand-in is down)");
    const url = new URL(String(input));
    if (url.origin !== origin) throw new TypeError(`fetch failed (the stand-in answers ${origin} only)`);
    const method = String(init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers ?? {});
    const upload = UPLOAD_TYPES.includes(headers.get("content-type"));
    let body;
    let parseFailed = false;
    if (init.body !== undefined && init.body !== null) {
      if (upload) body = await bytesOf(init.body);
      else {
        try {
          body = JSON.parse(String(init.body));
        } catch {
          parseFailed = true;
        }
      }
    }
    const request = {
      method,
      path: url.pathname,
      params: url.searchParams,
      body,
      idempotencyKey: headers.get("idempotency-key") ?? undefined,
      contentSha256: headers.get("mobilynet-content-sha256") ?? undefined,
      release: headers.get("mobilynet-release") ?? undefined,
      authorization: headers.get("authorization"),
      authenticatorCode: headers.get("mobilynet-authenticator-code") ?? undefined
    };
    const logged = (answered) => log.push({
      method,
      path: url.pathname,
      query: Object.fromEntries([...new Set(url.searchParams.keys())].map((name) => [name, url.searchParams.getAll(name)])),
      idempotencyKey: request.idempotencyKey ?? null,
      body: upload ? { upload: request.contentSha256 ?? null, ...(request.release ? { release: request.release } : {}) }
        : SECRET_PATH.test(url.pathname) && body && typeof body === "object" && "value" in body ? { ...body, value: "[secret]" } : structuredClone(body ?? null),
      authenticatorCode: request.authenticatorCode ? "[code]" : null,
      status: answered?.status ?? null,
      errorCode: answered?.body?.error?.code ?? null
    });
    let answered = parseFailed ? failure(400, "invalid_request", "The body isn't JSON.") : answerOf(request);
    try {
      answered = await heldFor(request, answered, init.signal);
    } catch (error) {
      logged(null);
      throw error;
    }
    const requestId = answered.body?.error?.requestId ?? nextId("req");
    logged(answered);
    return new Response(JSON.stringify(answered.body), {
      status: answered.status, headers: { "content-type": "application/json", "request-id": requestId, ...(answered.headers ?? {}) }
    });
  }

  /**
   * A project's overview read asked `since` the version it answers and to `wait`, held as mobilynet holds it: looked at
   * again each second, answered once its version is another (or it is refused) or at its deadline whatever it is; and
   * ended, as fetch is, when its asker's `signal` aborts. Any other answer is given at once.
   * @param {any} request @param {{ status: number, body: any }} answered @param {AbortSignal | null | undefined} signal
   */
  async function heldFor(request, answered, signal) {
    const seconds = overview.waitOf(request, answered);
    if (request.params.has("wait")) lastHeldSeconds = 0;
    if (seconds === 0) return answered;
    holding += 1;
    let held = 0;
    try {
      let again = answered;
      for (let second = 0; second < seconds && again.status === 200 && again.body.version === answered.body.version; second += 1) {
        await secondOf(signal);
        held += 1;
        again = answerOf(request);
      }
      return again;
    } finally {
      holding -= 1;
      lastHeldSeconds = held;
    }
  }

  /** One of the stand-in's seconds, or its asker's abort. @param {AbortSignal | null | undefined} signal */
  const secondOf = (signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const ended = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", ended);
      resolve();
    }, secondMs);
    signal?.addEventListener("abort", ended, { once: true });
  });

  /** @param {string} id */
  const projectNamed = (id) => {
    const found = projects.get(id);
    if (!found) throw new Error(`The stand-in has no mobilynet project ${id}.`);
    return found;
  };
  /** @param {string} token */
  const keyNamed = (token) => {
    const found = keys.get(token);
    if (!found) throw new Error("The stand-in has no such key.");
    return found;
  };

  return Object.freeze({
    baseUrl: origin,
    /** The mobilynet project the stand-in starts with, and its key. */
    projectId,
    key,
    fetch: standInFetch,
    advance,
    faults: world.faults,
    addProject,
    addKey,
    mintKey,
    /** The code a key's creator's authenticator shows now, which proves one read of a secret. @param {string} token */
    authenticatorCode: (token) => {
      const { creator } = keyNamed(token);
      if (!creator) throw new Error("That key has no creator: no person made it.");
      return creator.code();
    },
    /**
     * Secrets: `app(projectId, app)` an app's with their values, `machine(vpsId, app)` a machine app's, and
     * `restore(vpsId, app, name, value)` what a restore writes; a machine app's marks are its `declaredSettings`
     * (`machines.addApp`).
     */
    secrets: secrets.controls,
    /** @param {string} token */
    revokeKey: (token) => {
      keyNamed(token).state = "revoked";
    },
    /** @param {string} token */
    expireKey: (token) => {
      keyNamed(token).state = "expired";
    },
    /** Sets some of a mobilynet project's quotas. @param {string} id @param {Partial<typeof DEFAULT_LIMITS>} limits */
    setQuota: (id, limits) => Object.assign(projectNamed(id).limits, limits),
    /** Sets a mobilynet project's monthly spending cap in nano-units, or removes it (null). @param {string} id @param {bigint | number | string | null} capNano */
    setSpendingCap: (id, capNano) => Object.assign(projectNamed(id), { capNano: capNano === null ? null : BigInt(capNano), changedAt: at() }),
    /** Adds to a mobilynet project's spend this month, as metering would. @param {string} id @param {bigint | number | string} nano */
    spend: (id, nano) => {
      projectNamed(id).spentNano += BigInt(nano);
    },
    useDns: network.useDns,
    verifyDomain: network.verifyDomain,
    domains: network.domains,
    routes: network.routes,
    /** A mobilynet project's releases of an app, with their builds and declarations. */
    releases: releases.list,
    /**
     * App Services: `all()`, `service(id)` with their values, `instances(id)` with `_mobilynet`, `taskInstances(id)`
     * (its release tasks' instances), `refreshes(id)`, `reaches(from, to, port)`, and `setLogs(instanceId, text)`, what an
     * instance's logs say.
     */
    services: services.controls,
    /** Hosted services: `all()`, `service(id)` with their links and secrets, `catalogue()`. */
    hosted: hosted.controls,
    /**
     * A mobilynet project's machines: `add(projectId, { name, region, state })` answering its id, `addApp(id, { name,
     * version, package, declaredSettings })`, an app running a version of the project's releases or a catalogue
     * package with the settings its release declares (their marks, and the `value` of each it fixes), and `app(id,
     * name)` as mobilynet answers it.
     */
    machines: machines.controls,
    /** Adds a release key to a mobilynet project, answering its fingerprint. @type {(projectId: string, key: { name: string, publicKey: string, createdBy?: string }) => string} */
    addReleaseKey: machines.addReleaseKey,
    /** Removes a mobilynet project's release key. @type {(projectId: string, fingerprint: string) => void} */
    removeReleaseKey: machines.removeReleaseKey,
    /** The organisation's signers: `add({ publicKey, name?, online? })` answering its id, `setOnline(id, online)`, `revoke(id)`. */
    signers: signing.signers,
    /**
     * Sign requests, as the key's holder's device acts on them: `all()` (each with its match code and the six codes a
     * signer shows), `subject(id)` (the bytes to sign), `choose(id, code)`, `sign(id, signature)` and `refuse(id, reason?)`.
     */
    signRequests: signing.requests,
    /** The leases held now. */
    leases: () => [...leases.values()].filter((lease) => Date.parse(lease.expiresAt) > now().getTime()).map((lease) => ({ ...lease })),
    /** The events made, across the mobilynet projects. */
    events: () => events.map((event) => structuredClone(event)),
    /** Every request asked, in order. */
    requests: () => structuredClone(log),
    /** How many overview reads are held now, each waiting for a change. */
    holding: () => holding,
    /** How many of the stand-in's seconds the last overview read asked to `wait` was held: 0 when answered at once. */
    heldSeconds: () => lastHeldSeconds
  });
}

export { ENGINE_SCOPES, createMobilynetStandIn };
