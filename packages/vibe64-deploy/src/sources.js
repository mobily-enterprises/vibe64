// Where each resource of Production comes from: the source the owner picks for it, per environment, in the host's
// Production settings and never in the Stack, which stays portable. A resource is made by the Deploy (`new`, its
// `<app>-<resource>` at the provider, as before sources), or connected to a hosted service the provider runs already
// (`existing`: one of the provider project's own, or one another project shares with it, by its id), or kept outside
// the provider altogether (`outside`): its connection settings, exactly the bindings genesis/stack.md gives it, are the
// person's, held as Production secrets the way every Production secret is (by the provider, never shown back in full),
// and the Deploy gives them to the app under the same setting names, so the app can't tell the difference.
//
// An outside resource is no resource the provider makes or links: needsWithSources moves it to the needs' `supplied`
// (the resources whose settings the person enters), marked `outside` with its kind and bindings, so a release names no
// provider need for it, the Deploy waits for each of its settings as for any supplied one (secrets.js missingSecrets)
// and the Plan still offers its picker. A bucket's driver is never asked for: its release fixes it, as for a bucket
// the provider runs (the adapter's resourceValues).

import { NEED_KINDS } from "./needs.js";

const SOURCES = Object.freeze(["new", "existing", "outside"]);
// The release task an adapter declares to check the resources kept outside its provider from where the app runs (the
// mobilynet adapter's probeTask.js), which a Deploy asks its first release to run.
const PROBE_TASK = "probe";
// The binding a person never enters for an outside resource: the release fixes it.
const FIXED_BINDINGS = Object.freeze({ bucket: Object.freeze(["driver"]) });

/**
 * A resource's source as a choice gives it: `new` (the default, and a choice from before sources, `{ size }`), `existing`
 * or `outside`.
 * @param {{ source?: string } | undefined | null} choice
 */
function sourceOf(choice) {
  return SOURCES.includes(choice?.source) ? choice.source : "new";
}

/**
 * Why a resource's choice is not a source's shape, or "": `{ source: "new", size? }`, `{ source: "existing",
 * hostedServiceId }` or `{ source: "outside" }`.
 * @param {string} id @param {unknown} choice
 */
function sourceProblem(id, choice) {
  if (choice === undefined) return "";
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) return `choices.resources.${id} is an object.`;
  const { source } = /** @type {any} */ (choice);
  if (source !== undefined && !SOURCES.includes(source)) return `choices.resources.${id}.source is one of ${SOURCES.join(", ")}.`;
  if (source === "existing" && (typeof choice.hostedServiceId !== "string" || !choice.hostedServiceId)) {
    return `choices.resources.${id}.hostedServiceId names the hosted service it connects to.`;
  }
  return "";
}

/** The settings a person enters for an outside resource: each binding's setting but those its release fixes. */
function outsideSettings(resource) {
  const fixed = FIXED_BINDINGS[resource.kind] ?? [];
  return Object.entries(resource.bindings).filter(([semantic]) => !fixed.includes(semantic)).map(([, name]) => name);
}

/** The settings an outside resource's bindings name that it is served without (NEED_KINDS `mayStayUnset`). */
function mayStayUnsetSettings(resource) {
  const unset = NEED_KINDS[resource.kind]?.mayStayUnset ?? [];
  return Object.entries(resource.bindings).filter(([semantic]) => unset.includes(semantic)).map(([, name]) => name);
}

/**
 * The needs with each resource the sources keep outside the provider moved to `supplied`: `{ id, kind, settings,
 * allowEmpty, outside: true, bindings }`, its settings those the person enters (outsideSettings), `allowEmpty` those of
 * them the resource is served without (a secrets store's CA, which a public CA's TLS has none of). The rest stay
 * resources, made or connected. Needs already moved are answered as they are.
 * @param {any} needs needsOfStack's needs
 * @param {Record<string, { source?: string }> | null | undefined} sources each resource's choice, by its id
 */
function needsWithSources(needs, sources) {
  const outside = new Set(needs.resources.filter((resource) => sourceOf(sources?.[resource.id]) === "outside").map((resource) => resource.id));
  if (outside.size === 0) return needs;
  return {
    ...needs,
    resources: needs.resources.filter((resource) => !outside.has(resource.id)),
    supplied: [
      ...needs.supplied,
      ...needs.resources.filter((resource) => outside.has(resource.id)).map((resource) => ({
        id: resource.id, kind: resource.kind, settings: outsideSettings(resource), allowEmpty: mayStayUnsetSettings(resource), outside: true,
        bindings: { ...resource.bindings }
      }))
    ]
  };
}

/** The resources the needs keep outside the provider (needsWithSources), each `{ id, kind, settings, bindings }`. @param {any} needs */
function outsideResources(needs) {
  return (needs.supplied ?? []).filter((resource) => resource.outside === true && Object.hasOwn(NEED_KINDS, resource.kind));
}

export { PROBE_TASK, SOURCES, needsWithSources, outsideResources, outsideSettings, sourceOf, sourceProblem };
