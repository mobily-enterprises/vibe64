// What a Deploy gives each App Service besides its release (steps.js): its settings, with each Reaches setting the
// address of the service it reaches, what the record keeps of them, and its connections to the services it reaches.
// Where the provider holds Production's secrets (secrets.js; a Deploy's `secretRefs`, the list it read), a service is
// given its plain settings alone, none under a listed name, and references to its own of the listed secrets (the
// Deploy's `secretRefsByService`, deploySecrets.js), never a value: what the record keeps is its plain settings' names
// and a hash of them and of its secrets' names, and a service is given its values again when that hash differs or the
// revisions it runs of its own (`secretRevisions`) differ from the list, once per Deploy (valuesDue).
import { createHash } from "node:crypto";

import { SERVICE_SETTING, sharesBuild } from "./builds.js";
import { settingValues } from "./package.js";

/** A service the given one reaches that the provider doesn't run yet (none made, or gone). */
const unmadeReach = (service, record, byId) => service.reaches.find((reach) => !byId.get(record.items[`service.${reach.service}`]?.id));

/**
 * A service's declared settings but those a Deploy's `secretRefs` give: each declared secret and each name listed.
 * @param {Record<string, { secret: boolean }>} declared @param {ReadonlyArray<{ name: string }>} refs
 */
const plainOf = (declared, refs) => Object.fromEntries(Object.entries(declared)
  .filter(([name, { secret }]) => !secret && !refs.some((ref) => ref.name === name)));

/**
 * The values a service is given, with each of its Reaches settings the reached service's private address: its own
 * (`internalUrl`) where the provider reports one, else `http://<internalName>:<port>`; null while one has no address.
 * A service that shares its build (builds.js) is given its id as V64_SERVICE, which its release's service script reads,
 * and its `- Setting` lines, which a release built for one service fixes but a shared one can't, as they differ by
 * service. Where the release names `secretRefs` (Production's secrets at the provider), the values are the plain ones
 * alone (plainOf), with the service's own references (`secretRefsByService`), the whole list's hash (`secretsHash`), and
 * a `hash` that covers its references' names too, so a name taken out of its scope reaches it (valuesDue).
 * @param {any} service the need's service @param {any} context the run's context (`needs` its needs)
 * @param {Map<string, any>} byId
 */
function valuesOf(service, { record, release, needs }, byId) {
  const reached = {};
  for (const reach of service.reaches) {
    const thing = byId.get(record.items[`service.${reach.service}`]?.id);
    const address = thing?.internalUrl ?? (thing?.internalName ? `http://${thing.internalName}:${release.port}` : null);
    if (!address) return null;
    reached[reach.setting] = address;
  }
  const listed = release.secretRefs;
  const values = settingValues({
    declared: listed ? plainOf(release.settings[service.id], listed) : release.settings[service.id], env: release.env, domain: release.domain, aliases: service.exposure === "public" ? release.aliases ?? [] : [],
    trustedProxies: release.trustedProxies, port: release.port, reached,
    ...(needs && sharesBuild(needs, service.id) ? { own: { ...service.settings, [SERVICE_SETTING]: service.id } } : {})
  });
  if (!listed) return values;
  const refs = release.secretRefsByService[service.id];
  const hash = `sha256:${createHash("sha256").update(JSON.stringify([values.hash, refs.map((ref) => ref.name)])).digest("hex")}`;
  return { ...values, hash, secretRefs: refs, secretsHash: release.secretsHash };
}

/**
 * Whether a service is to be given its values: they differ from those it was given (their hash: where Production's
 * secrets are at the provider, of its secrets' names too), or the revisions it runs of its own secrets differ from the
 * list this Deploy read, which it wasn't given yet in this Deploy (a secret set while a Deploy runs reaches a service as
 * its refresh starts: given once, it is not given again). A revision it reports of a name not its own is not looked at.
 * @param {any} values valuesOf's @param {any} item the service's record @param {any} thing its App Service now
 * @param {{ secretsGiven?: string }} state the service's run state
 */
function valuesDue(values, item, thing, state) {
  if (values.hash !== item?.settingsHash) return true;
  if (!values.secretRefs || state.secretsGiven === values.secretsHash) return false;
  const running = thing?.secretRevisions ?? {};
  return values.secretRefs.some((ref) => `${running[ref.name]}` !== ref.revision);
}

/** What the record keeps of the settings a service was given: their hash and names. @param {any} values settingValues' */
const givenOf = (values) => ({ settingsHash: values.hash, settingNames: Object.keys({ ...values.settings, ...values.secrets }).sort() });

/**
 * What a release brings of a service's settings (steps.js's header, 4): `remove`, the names it was given before and no
 * longer, and `given`, what the record keeps once its refresh succeeded. A record that never kept the names it gave
 * (one from before them) keeps no hash then, so 6 replaces them once, dropping the names no longer given.
 * @param {any} values settingValues' @param {any} item the service's record
 */
function broughtOf(values, item) {
  const given = givenOf(values);
  const before = item?.settingNames ?? null;
  return {
    remove: before ? before.filter((name) => !given.settingNames.includes(name)) : [],
    given: before ? given : { ...given, settingsHash: null }
  };
}

/** The connections a service opens: one to each service it reaches, on the port services listen on, in Stack order. */
function connectionsOf(service, record, port) {
  return service.reaches.map((reach) => ({ to: record.items[`service.${reach.service}`]?.id ?? null, port }));
}

/**
 * The connections a service holds with those of connectionsOf it lacks added, never one taken away, or null when it
 * lacks none: what it needs before a release or settings that reach a service it doesn't reach yet (a service made
 * again in another's place, or new). The steps' 6 then leaves it exactly connectionsOf.
 * @param {any} service a need's service @param {{ connections?: any[] }} thing its App Service @param {any} record @param {number} port
 */
function connectionsAhead(service, thing, record, port) {
  const held = thing.connections ?? [];
  const lacking = connectionsOf(service, record, port).filter((one) => one.to && !held.some((other) => other.to === one.to && other.port === one.port));
  return lacking.length > 0 ? [...held, ...lacking] : null;
}

export { broughtOf, connectionsAhead, connectionsOf, givenOf, unmadeReach, valuesDue, valuesOf };
