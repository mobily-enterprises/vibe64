// The stand-in's shares of hosted services (mobilynet's machines package, hostedShares.js; its OpenAPI document's
// openApiHosted.js): an owner shares a hosted service with another project (`POST /v1/hosted-services/{id}/shares`,
// `201 { share }`, or `200` with the share it has; its own project, or one that is no open project, refused at the
// field), lists them (`GET …/shares`), and a project it is shared with lists what is shared with it (`GET
// /v1/hosted-services/shared`), each as that project may use it. Such a project links its consumers through the hosted
// service's public route alone (hostedLinks.js make: `409 no_public_route` without one), and no app of the stand-in's
// catalogue takes a public route, as mobilynet's PostgreSQL, MariaDB, Valkey, Garage and OpenBao take none (only an app
// whose provided port answers a health path does), so its `public` is null and its links are refused. Its own read stays
// its owner's (`404` to the project it is shared with).
import { catalogueApp, isRecord, pageOf } from "./catalogue.js";

/**
 * @param {any} world the stand-in's world
 * @param {{ hostedOf: (id: string) => any, linksOf: (id: string) => any[], held: ReadonlyArray<string> }} parts
 */
function createStandInShares(world, { hostedOf, linksOf, held }) {
  const { failure, answer, once, nextId, at } = world;
  /** @type {Map<string, any>} each share, by id, in the order made */
  const shares = new Map();
  const invalid = (fieldErrors) => failure(422, "validation_failed", `Check ${Object.keys(fieldErrors).join(", ")}.`, { fieldErrors });
  const projectNameOf = (id) => world.projectNamed(id)?.name ?? null;

  /** A share as its owner's list shows it. @param {any} entry */
  const shareView = (entry) => ({
    id: entry.id,
    project: { id: entry.sharedProjectId, name: projectNameOf(entry.sharedProjectId) },
    clients: linksOf(entry.hostedServiceId).filter((link) => link.projectId === entry.sharedProjectId && held.includes(link.state)).length,
    createdAt: entry.createdAt
  });

  /** `POST …/shares` (createHostedShare). @param {any} one @param {unknown} body @param {string | undefined} idempotencyKey */
  function share(one, body, idempotencyKey) {
    const make = () => {
      const project = isRecord(body) ? body.project : undefined;
      if (typeof project !== "string" || !project || project.length > 40) return invalid({ project: "The id of the project to share it with (prj_…)." });
      if (project === one.projectId) return invalid({ project: "This is the hosted service's own project, which uses it already." });
      if (!world.projectNamed(project)) return invalid({ project: "No open project has this id." });
      const kept = [...shares.values()].find((entry) => entry.hostedServiceId === one.id && entry.sharedProjectId === project);
      if (kept) return answer(200, { share: shareView(kept) });
      const made = { id: nextId("shr"), hostedServiceId: one.id, projectId: one.projectId, sharedProjectId: project, createdAt: at() };
      shares.set(made.id, made);
      world.emitIn(one.projectId, "hosted.shared", { kind: "hosted", id: one.id }, { share: made.id, project });
      return answer(201, { share: shareView(made) });
    };
    return idempotencyKey ? once(idempotencyKey, `${one.id} share ${JSON.stringify(body)}`, make) : make();
  }

  return Object.freeze({
    /** A request about a hosted service's shares, its owner's. */
    request(one, { method, params, body, idempotencyKey }) {
      if (method === "POST") return share(one, body, idempotencyKey);
      if (method === "GET") return answer(200, pageOf([...shares.values()].filter((entry) => entry.hostedServiceId === one.id).map(shareView), params));
      return null;
    },
    /** `GET /v1/hosted-services/shared` (listSharedHostedServices): others' shared with the caller's projects, oldest first. */
    listed(params, caller) {
      const project = params.get("project");
      if (project && !world.reaches(caller, project)) return world.notFound("project");
      const items = [...shares.values()]
        .filter((entry) => world.reaches(caller, entry.sharedProjectId) && (!project || entry.sharedProjectId === project) && !hostedOf(entry.hostedServiceId)?.deletedAt)
        .map((entry) => {
          const one = hostedOf(entry.hostedServiceId);
          const { title, provides } = catalogueApp(one.app);
          return {
            hostedService: {
              id: one.id, name: one.name, app: one.app, title, interface: one.interface, version: provides.version, region: one.region, state: one.state,
              health: { state: one.health.state }, public: null, owner: { organisation: { name: world.organisationName } }
            },
            share: { id: entry.id, project: { id: entry.sharedProjectId, name: projectNameOf(entry.sharedProjectId) }, createdAt: entry.createdAt }
          };
        });
      return answer(200, pageOf(items, params));
    },
    /** Whether the hosted service is shared with a project the caller reaches. */
    reachedBy: (one, caller) => [...shares.values()].some((entry) => entry.hostedServiceId === one.id && world.reaches(caller, entry.sharedProjectId)),
    /** A link asked from a project it is shared with: `409 no_public_route`, as mobilynet's noPublicRoute words it. */
    linkRefused: (one) => failure(409, "no_public_route", `Hosted service ${one.id} has no public route, the only way a client outside its project reaches it: `
      + "add one (POST /v1/projects/{projectId}/routes with its hostedServiceId) first.", { hostedServiceId: one.id })
  });
}

export { createStandInShares };
