import { createHash } from "node:crypto";

// mobilynet's project overview in the stand-in (`GET /v1/projects/{p}/overview`, its docs/stages/project-overview.md and
// openApiProjectOverview.js at 0cf8b7b9d): what the lists of a project's App Services, its app secrets' names, its
// hosted services and their links, its domains, its routes and its quotas answer, in one read, each part made from that
// list's own answer to the same key, so the two never differ: `services` as `GET …/services` lists them; `appSecrets`
// each app's `GET …/apps/{app}/secrets` items with their `app`, by app and name; `hostedServices` as `GET
// …/hosted-services` lists them, each one's `backups` adding `bases` and `disk` (`{ count, newestAt }`, counted from its
// backups' read: its base backups, and its disk backups still restorable); `links` the links each of those hosted
// services' `GET /v1/hosted-services/{id}/links` lists, oldest first; `domains`; `routes`; and `quotas` as `GET
// …/quotas` answers them. A part whose list's scope the key lacks is null (`services:read` for the App Services and app
// secrets, `hosted:read` for the hosted services and links, `network:read` for the domains and routes), and a key with
// none of the three is `403 scope_missing` naming `services:read`; another project is `404`. `tag` keeps the App
// Services and hosted services it selects and those hosted services' links, and `filter` echoes it; the app secrets,
// domains, routes and quotas stay whole. Past OVERVIEW_MOST of any part it is `409 overview_too_large` naming the part,
// never answered in part. `version` is the first 32 hex digits of the rest's SHA-256.
// `since` a version and `wait` seconds (0 to WAIT_MOST, else `400 invalid_request`) hold a read whose version is that
// one until it is another (mobilynet's "Waiting for a change"): the stand-in holds it (standIn.js), `waitOf` saying for
// how long.
// Faults (the stand-in's `faults`): `noOverview`, a mobilynet before its overview, whose route answers `404` as any
// route it has none of; `overviewTooLarge`, a project past the overview's most of its App Services.
// STAND-IN ONLY: a held read looks at its answer again each second, where mobilynet looks at the project's newest
// event; no `untagged`.

const OVERVIEW_MOST = 1000;
// The longest `wait` mobilynet holds an overview read for, in seconds.
const WAIT_MOST = 25;
// The lists' read scopes: a key holding none of them reads no overview.
const READ_SCOPES = Object.freeze(["services:read", "hosted:read", "network:read"]);
const OVERVIEW_PATH = /^\/v1\/projects\/([^/]+)\/overview$/u;
// Each part's words and the list that pages it, as mobilynet's overviewTooLarge names them.
const PARTS = Object.freeze({
  services: Object.freeze({ words: "App Services", list: "GET /v1/projects/{projectId}/services" }),
  appSecrets: Object.freeze({ words: "app secrets", list: "GET /v1/projects/{projectId}/apps/{app}/secrets" }),
  hosted: Object.freeze({ words: "hosted services", list: "GET /v1/projects/{projectId}/hosted-services" }),
  links: Object.freeze({ words: "links", list: "GET /v1/hosted-services/{hostedServiceId}/links" }),
  domains: Object.freeze({ words: "domains", list: "GET /v1/projects/{projectId}/domains" }),
  routes: Object.freeze({ words: "routes", list: "GET /v1/projects/{projectId}/routes" })
});

/** The newest of some times, or null with none. @param {Array<string | null | undefined>} times */
const newestOf = (times) => times.filter(Boolean).sort().at(-1) ?? null;

/**
 * @param {any} world
 * @param {object} parts
 * @param {(request: { method: string, path: string, params: URLSearchParams, caller: any }) => { status: number, body: any }} parts.route
 *   a request answered as the stand-in answers it once its key is checked, neither logged nor moving anything on
 * @param {(projectId: string) => string[]} parts.appsOf the apps of a project that hold secrets (secrets.js)
 * @param {(projectId: string) => string} parts.projectName
 */
function createStandInOverview(world, { route, appsOf, projectName }) {
  const { answer, failure } = world;

  /**
   * A project's overview for a key that reaches it and holds one of the lists' read scopes.
   * @param {any} caller @param {string} projectId @param {string[]} tag
   */
  function overviewOf(caller, projectId, tag) {
    const projectAt = `/v1/projects/${encodeURIComponent(projectId)}`;
    let refusal = null;
    /** Every item a list answers the key, page after page; null when the key lacks its scope or it refused. */
    const everyItem = (scope, path, tags = []) => {
      if (refusal || !caller.scopes.has(scope)) return null;
      const items = [];
      let after = null;
      do {
        const params = new URLSearchParams([...tags.map((one) => ["tag", one]), ["limit", "100"], ...(after ? [["after", after]] : [])]);
        const answered = route({ method: "GET", path, params, caller });
        if (answered.status >= 400) {
          refusal = answered;
          return null;
        }
        items.push(...answered.body.items);
        after = answered.body.next ?? null;
      } while (after);
      return items;
    };
    const services = everyItem("services:read", `${projectAt}/services`, tag);
    const appSecrets = caller.scopes.has("services:read")
      ? appsOf(projectId).flatMap((app) => (everyItem("services:read", `${projectAt}/apps/${encodeURIComponent(app)}/secrets`) ?? []).map((one) => ({ app, ...one })))
      : null;
    const hostedListed = everyItem("hosted:read", `${projectAt}/hosted-services`, tag);
    const links = hostedListed && hostedListed.flatMap((one) => everyItem("hosted:read", `/v1/hosted-services/${encodeURIComponent(one.id)}/links`) ?? [])
      .sort((one, other) => one.createdAt.localeCompare(other.createdAt) || one.id.localeCompare(other.id));
    const domains = everyItem("network:read", `${projectAt}/domains`);
    const routes = everyItem("network:read", `${projectAt}/routes`);
    if (refusal) return refusal;
    const hostedServices = hostedListed && hostedListed.map((one) => {
      const { backups } = route({ method: "GET", path: `/v1/hosted-services/${encodeURIComponent(one.id)}/backups`, params: new URLSearchParams(), caller }).body;
      const restorable = (backups.disk?.backups ?? []).filter((disk) => !disk.restorableUntil || Date.parse(disk.restorableUntil) > world.now().getTime());
      return {
        ...one,
        backups: {
          ...one.backups,
          bases: { count: (backups.bases ?? []).length, newestAt: newestOf((backups.bases ?? []).map((base) => base.at)) },
          disk: { count: restorable.length, newestAt: newestOf(restorable.map((disk) => disk.at)) }
        }
      };
    });
    const sized = { services, appSecrets, hosted: hostedServices, links, domains, routes };
    const over = world.faults.overviewTooLarge ? "services" : Object.keys(sized).find((part) => (sized[part]?.length ?? 0) > OVERVIEW_MOST);
    if (over) {
      const { words, list } = PARTS[over];
      return failure(409, "overview_too_large", `This project has more than ${OVERVIEW_MOST} ${words}, more than its overview answers whole: list them with ${list}.`, {
        part: over, limit: OVERVIEW_MOST
      });
    }
    const parts = {
      project: { id: projectId, name: projectName(projectId) },
      filter: tag.length > 0 ? { tag, untagged: null } : null,
      services,
      appSecrets,
      hostedServices,
      links,
      domains,
      routes,
      quotas: route({ method: "GET", path: `${projectAt}/quotas`, params: new URLSearchParams(), caller }).body.quotas
    };
    return answer(200, { version: createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32), ...parts });
  }

  /**
   * Answers a project's overview, or null when the request is none.
   * @param {{ method: string, path: string, params: URLSearchParams, caller: any }} request
   */
  function request({ method, path, params, caller }) {
    const asked = method === "GET" ? OVERVIEW_PATH.exec(path) : null;
    if (!asked) return null;
    if (world.faults.noOverview) return world.unknownEndpoint(method, path);
    const projectId = decodeURIComponent(asked[1]);
    if (!world.reaches(caller, projectId)) return world.notFound("project");
    if (!READ_SCOPES.some((scope) => caller.scopes.has(scope))) return world.scopeRefusal(caller, READ_SCOPES[0]);
    const wait = params.get("wait");
    if (wait !== null && !(/^\d+$/u.test(wait) && Number(wait) <= WAIT_MOST)) {
      return failure(400, "invalid_request", `wait is a whole number of seconds from 0 to ${WAIT_MOST}.`, { field: "wait" });
    }
    return overviewOf(caller, projectId, params.getAll("tag"));
  }

  /**
   * How many seconds a read answered so is held for a change: its `wait` where it asked `since` the version it answers,
   * else none.
   * @param {{ method: string, path: string, params: URLSearchParams }} asked @param {{ status: number, body: any }} answered
   */
  function waitOf({ method, path, params }, answered) {
    if (method !== "GET" || !OVERVIEW_PATH.test(path) || answered.status !== 200 || params.get("since") !== answered.body.version) return 0;
    return Number(params.get("wait") ?? 0);
  }

  return Object.freeze({ request, waitOf });
}

export { OVERVIEW_MOST, WAIT_MOST, createStandInOverview };
