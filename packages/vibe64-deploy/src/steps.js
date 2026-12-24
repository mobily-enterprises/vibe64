// The steps of a Deploy, one at a time, each call to the provider idempotent (by its key) so a step tried again, or a
// Deploy left half done and resumed from its record, repeats nothing: `nextStep` reads the plan, the needs, the record
// and what the provider reports now and names the one thing to do next (or that the deployment is live, or failed);
// `applyStep` does it through the adapter and answers the record as it then stands. In order:
//
//   1. a service whose exposure changed is deleted first (it holds no data), to be made again;
//   2. each resource's hosted service is made (labelled) or resized, and waited for;
//   3. the public service's domain is added to the provider project when none covers it, then each of the domain's
//      other names (the release's `aliases`, such as its www name): a release with them is refused before anything is
//      asked by a provider that can't route a running service (no takeDomain), and one naming the domain itself, a
//      name twice or something that is no host name, which the app's server would refuse to start with;
//   4. each service after the services it reaches (else internal ones first), in two passes. First, every service that runs a release and is to
//      be handed a new one is linked to each resource it isn't linked to at the provider, every one before this Deploy
//      hands any release, so the instances its next release starts have them however soon the provider starts them
//      (one that reuses a build starts them as the refresh starts: a production Deploy, 18 Nov). Its settings go with
//      its release, never ahead of it: where they differ from those it was given, the release brings them, in place
//      of those, the names it was given before and no longer taken out. The provider's refresh starts its new
//      instances and its release task with them while the version before keeps serving with its own, and the service
//      takes them only once that refresh succeeded; one that fails or is aborted leaves the service's settings as
//      they were (mobilynet main c3575399). So no instance of the version before starts for this Deploy's settings,
//      before or after its migrations ran (production Deploys of 23 Nov: settings given ahead of a release restarted
//      web's version before, once computers' release had migrated the database, and knex refused it), and a value
//      changed after a release failed for it reaches that release (a production Deploy, 19 Nov). A release declares
//      only what the Stack names (a Production Env entry is no part of it), so a provider must take a name the
//      release doesn't declare, as mobilynet does (decided 19 Nov). A setting a service requires that the Production
//      Env has no value for fails the Deploy before any change, naming it. A service whose settings name one this
//      Deploy still makes (a Reaches of a new service) is handed its release without them, and given them in 6.
//      Services that reach each other, none made yet, fail the Deploy, saying to deploy without one Reaches line first.
//      Then, each service in turn: its release is uploaded, once per build (a service built with one already handed
//      it in this Deploy takes that one's version: builds.js), then its service made (internal: no routes; public: routed
//      at the domain and its other names, with a connection to each service it reaches; without any while another
//      service the record holds has one: address.js), with the count the plan chose for a service it makes, or handed the release, which rolls to the count the service runs (a provider's refresh rolls to the count the service has as
//      it rolls, as mobilynet's does); then each resource it is still not linked to is linked the moment that refresh
//      is open, and the refresh waited for. Where the provider holds a refresh (the adapter's `startRefresh`:
//      mobilynet's M-B), a service made, or handed a release, while a resource is not linked to it has that refresh
//      held: built, then waiting with nothing started (no release task, no instance) while it is linked to each
//      resource, then started once each of its links is in place (`active`), so its first instance and its release
//      task start with every resource's settings and credential however soon the provider would start them. A new web
//      whose build was reused started its first instances before its bucket's link and crash-looped without its
//      settings for 8 minutes (a production Deploy, 1 Dec). A refresh held by a Deploy that stopped before starting it
//      is ended by the next one, since it holds the service's later refreshes behind it: from its record (lastRun.js),
//      or, cut short before its record kept it, read as the service's open update before its release is handed. A link
//      the provider failed while the refresh is held (its credential never made) counts as none: the Deploy removes it,
//      ends each refresh it holds and fails naming the link's error, and the next Deploy links the service again.
//      A service still running the release it was last handed, made from the same upload (the archive and its
//      declaration: releaseDigest), keeps it and is handed none, so none of its instances is replaced for nothing (a
//      provider refreshes onto every release it is handed, even the one it runs). A provider may take a link only
//      with the service's new release under way (the release the service runs doesn't name the resource, it runs none
//      yet, or the refresh moving it hasn't read its release): its adapter refuses it LINK_NEEDS_RELEASE, and a link
//      asked before the release is then made once its refresh is open. A provider may take such a link against the
//      release the refresh moves to, putting its settings in that refresh and replacing any instance it started
//      without them (mobilynet does, its engine-support M14); a link taken against the release the service runs gives
//      the refresh's instances its settings as the refresh starts, which is why the engine links first. A refresh
//      that fails may end the links made against the release it moved to (mobilynet's do), which the record lets go so
//      the next Deploy makes them again, and fails the deployment with that service's reason; the services not yet
//      moved keep serving their version. Where the adapter runs a release's task, the first release a Deploy hands
//      carries the migrations, once, unless the database ran that code's (the record's `migrated`), on a temporary
//      machine of that service's size (the provider's: mobilynet takes no size for a release task). An App Service
//      whose app is not its build's (made when each service was its own app) can't take the build's release: a new one
//      is made beside it (`<name>-2`, or its own name again once one an earlier Deploy deleted under it is gone),
//      connected ahead to what it reaches, while the old one serves on;
//   5. a resource the Stack no longer names is unlinked from every service that stays, now that none runs a release
//      naming it, and kept running with its data;
//   6. each service's settings (package.js settingValues, the public one's with the other names as APP_REDIRECT_HOSTS,
//      which its server sends on to the domain) when they differ from those it was given (one that kept its
//      release gets them here, so a change of the Production Env alone is a settings refresh of the release it runs;
//      one handed a release got them with it, in 4), the services it reaches, then its size as the plan's choices say:
//      after every move ended, since a provider may refuse a settings replace while a link made ahead of a refresh is
//      open (mobilynet does). A size change alone is only that, and the record's choices follow it, so the next plan
//      starts from what runs. The record counts settings as given (their hash and names) once the refresh that brought
//      them succeeded: one that failed left the service with those it had, which the next Deploy gives again;
//   7. the domain and its other names, where the public service lacks any, are routed to it once it serves its
//      release (address.js);
//   8. an App Service made in another's place (4) has the old one deleted once it serves and the services reaching it
//      reach it (6); a service the Stack no longer names is deleted (its links end with it);
//   9. live, once every service runs its release with as many healthy instances as it runs at the provider and its
//      last refresh did not fail; the address's DNS target is told once (address.js).
//
// A service's count is a running setting, never part of a Deploy: the Deploy makes a service with the count the plan
// chose for it and never sets, puts back or keeps a count after that. The provider holds it, set by `setInstances` (the
// owner's scale action, instances.js: at once, within the Stack's `- Instances:` range), the provider's own controls or
// an app scaling its own service with its key, and the record keeps no copy (a count an older record holds is ignored).
//
// The record names each link the engine made, and a link counts only while the provider holds it: where the adapter
// lists a resource's links (mobilynet's inventory does), one the provider ended is none, so the next step makes it
// again, whichever run made it and however it ended. A provider may end, when a refresh fails or is aborted (mobilynet
// does), every link the release its service still runs doesn't name, even when no Deploy reads that refresh (the run
// that made the links stopped first, and the next began while it was still open), and an owner may remove a link by
// hand. An adapter that lists none is taken at the record's word.
//
// What the record does not hold is never touched: every call names a thing the engine made and labelled (record.js
// labelsFor). A Deploy never deletes or makes again a thing that holds data; deleting a disconnected resource is
// `deleteResource`, and taking the services down `takeOffline` (both offline.js), which returns once they are gone. A
// Deploy holds the lease `deploy:<deployment id>` while it runs, renewed at each step, where the adapter takes leases.
//
// A Deploy and a Take offline say what they do as they do it, through the caller's `report` (report.js): each step as
// it starts and ends, in the engine's own words (`stepWords`), each wait when its words change, each call tried again
// (a step's, or a read of the provider that got no answer, a 5xx or its rate limit, which a Deploy waiting for a long
// build may meet) and the end. A report names the step, the service or resource and the refresh it started, never a
// setting's value, and one that throws or rejects never stops the run. A read of the provider that may answer later is
// tried again, waiting one pause, then two, four and at most six, so a Deploy waiting for a build lives until it is
// live or fails. A Deploy pauses (the caller's `pause`) only while it polls something the provider has not done yet:
// after a wait step, after a call tried again, and before a step it did already in this run, which it decides again
// from a read after that pause (the provider doesn't show yet what that step did, or takes it only once something
// else ended, as a link asked before the refresh that takes it is open). It never pauses after a step that finished,
// so steps the provider answers at once follow each other at once: a Production Deploy of 1 Dec paused 5 seconds
// after each of six such steps, about 30 seconds of its 7 minutes. A Deploy first reads how the refreshes a Deploy
// before it started and never read ended (that one stopped in its wait), letting go of a failed one's links and
// release as that Deploy would have, and counting the settings a succeeded one brought as given (lastRun.js).
//
// A Deploy the owner asks to stop (`stopAsked`) stops at its next step's boundary while nothing it did has reached what
// Production serves, and otherwise says why not and goes on (stop.js).
//
// Where the host gives `secrets`, the provider holds Production's secrets (deploySecrets.js): each service is given
// references to those of the list the Deploy read that go to it (`secretRefs`: each the Stack declares secret on it and
// each the host's scope names for it, else the public service's), never a value, and its values again where the names
// it is given change or the revisions it runs of its own differ from that list (serviceValues.js valuesDue); the record
// keeps its plain settings' names, and a hash of them and of its secrets' names.
//
// Each call's idempotency key names this Deploy's run, so a call tried again within it gets the first answer, and a
// later Deploy asking the same again (a count put back, a service made again after it was taken offline) is not
// answered with an old one (mobilynet keeps a key's first answer for 7 days). A Deploy cut short between a create and
// keeping its record is made whole by the labels: the next one finds the thing labelled as that item and adopts it.
import { createHash, randomBytes } from "node:crypto";

import { addressChange, addressWords, aliasesProblem, domainHolder, domainStep } from "./address.js";
import { replacementName, sharedVersionOf } from "./builds.js";
import { secretsBeforeDeploy, secretsDeployed, secretsUnderLease } from "./deploySecrets.js";
import { backoffPauses, deployError, firstRead, retryable } from "./failures.js";
import { settleLastRun } from "./lastRun.js";
import { LEASE_SECONDS, takeDeployLease } from "./lease.js";
import { MIGRATED_NOTE, migrationDue, migrationsOf, noteHandOver, noteTask } from "./migrations.js";
import { planOf, stableJson } from "./plan.js";
import { LABEL, keptChoices, labelsFor } from "./record.js";
import { reporterOf, stepEvent, stepWords, tellingWaits } from "./report.js";
import { requiredWithoutValue } from "./package.js";
import { maskingReport } from "./secrets.js";
import { broughtOf, connectionsAhead, connectionsOf, givenOf, unmadeReach, valuesDue, valuesOf } from "./serviceValues.js";
import { PROBE_TASK, outsideResources, sourceOf } from "./sources.js";
import { STOP_WORDS, stopAtBoundary } from "./stop.js";

// An adapter's refusal of a link its provider takes only with the service's new release under way: the release the
// service runs doesn't name the resource, it runs none yet, or the refresh moving it hasn't read its release yet.
const LINK_NEEDS_RELEASE = "link_needs_release";

/**
 * The order a Deploy moves services in: each after the services it reaches, so it starts with their addresses once
 * they serve; else, and among services that reach each other, internal ones first.
 */
function servicesInOrder(needs) {
  const left = [...needs.services.filter((one) => one.exposure !== "public"), ...needs.services.filter((one) => one.exposure === "public")];
  const ordered = [];
  while (left.length > 0) {
    const next = left.findIndex((one) => one.reaches.every((reach) => !left.some((other) => other.id === reach.service)));
    ordered.push(...left.splice(Math.max(next, 0), 1));
  }
  return ordered;
}

/**
 * An idempotency key for one call of this Deploy's run: the deployment, the run, the call, the item and a digest of
 * what it asks, at most 100 printable characters (mobilynet takes 128).
 * @param {any} record @param {string} call @param {string} item an item's name (at most 40 characters) @param {unknown} [asked]
 */
function keyOf(record, call, item, asked = null) {
  return [record.deploymentId, record.run.id, call, item, createHash("sha256").update(stableJson(asked)).digest("hex").slice(0, 16)].join("-");
}

/**
 * What a service's release is made of: its upload's SHA-256 (the archive with what the provider adds for the service)
 * and its declaration. The record keeps it with the version the service was handed (`release`), so a Deploy of the
 * same commit, Stack and engine hands no service a release again.
 * @param {{ sha256: string }} upload @param {unknown} declaration
 */
function releaseDigest(upload, declaration) {
  return `sha256:${createHash("sha256").update(stableJson({ upload: upload.sha256, declaration })).digest("hex")}`;
}

/** A step as the Deploy knows it was asked before in its run: a digest of all it asks. @param {any} step */
const stepDigest = (step) => createHash("sha256").update(stableJson(step)).digest("hex");

/** What a call's idempotency key names of the secrets' list it gives (valuesOf's `secretsHash`), and what the run keeps. */
const secretsAsked = (values) => (values?.secretsHash ? { secrets: values.secretsHash } : {});
const secretsGiven = (values) => (values?.secretsHash ? { secretsGiven: values.secretsHash } : {});
/** What a create or a release asks of the provider when its step holds its refresh, and what the run keeps of it. */
const heldAsked = (step) => (step.hold ? { hold: true } : {});
const heldOf = (step) => (step.hold ? { held: true } : {});
/** The App Service a service's new one is made in place of, for its record (the steps' 8 deletes it). */
const replacesOf = (step) => (step.replaces ? { replaces: step.replaces } : {});
/**
 * The record lets go of the links it names for a service made again in another's place: they are the old App
 * Service's, which end with it, and the new one is linked as any new service is, once its refresh is open.
 */
function unlinkReplaced(record, service) {
  for (const item of Object.values(record.items)) if (item.kind === "resource") delete item.links?.[service];
}

// How many times a Deploy reads a failed check's output while mobilynet gathers it.
const PROBE_READS = 10;

/**
 * Notes in the record's run that this hand-over's release task checks the resources kept outside the provider (its
 * probe task, or its migrate task, which runs the check first), once per Deploy.
 * @param {any} record @param {any} needs @param {{ service: string, task?: string }} step @param {string} serviceId
 */
function noteProbe(record, needs, step, serviceId) {
  if (!step.task || record.run.probe || outsideResources(needs).length === 0) return;
  record.run.probe = { service: step.service, serviceId, state: "asked" };
}

/**
 * How the check of the outside resources went, once the refresh whose task ran it is read: passed with the task, or
 * failed with it (its instance named, whose output the next step reads). Answers the report's words, or null.
 * @param {any} record @param {{ service: string }} step @param {any} refresh
 */
function probeTaskEnded(record, step, refresh) {
  const probe = record.run.probe;
  if (probe?.service !== step.service || probe.state !== "asked" || !refresh?.task) return null;
  const task = refresh.task;
  if (task.state === "succeeded") {
    probe.state = "passed";
    return "Each service kept outside the provider answered from where the app runs.";
  }
  if (task.state === "failed" || refresh.state === "failed" || refresh.state === "aborted") {
    Object.assign(probe, { state: "failed", instanceId: task.instanceId ?? null });
    return null;
  }
  return null;
}

/**
 * The hosted services the record connects to and didn't make (`referenced`), whose links the adapter lists too (it lists
 * those of what the deployment made by its labels).
 * @param {any} record
 */
const connectedIds = (record) => Object.values(record?.items ?? {}).filter((item) => item.origin === "referenced" && item.id).map((item) => item.id);

/** The thing of the provider labelled as this deployment's item, made by a Deploy cut short before its record kept it. */
function labelledAs(observed, record, kind, name) {
  return observed.find((thing) => thing.kind === kind && thing.state !== "deleting" && thing.labels?.[LABEL.deployment] === record.deploymentId
    && thing.labels?.[LABEL.item] === `${kind}.${name}`);
}

/**
 * The next step of a Deploy, or `{ kind: "live" }`, or `{ kind: "failed", message }`, or `{ kind: "wait", words }`
 * when the provider is still at work on the last one.
 * @param {object} context
 * @param {any} context.plan planOf's plan, read when the Deploy began
 * @param {any} context.needs needsOfStack's needs
 * @param {any} context.record the record, its `run` this Deploy's
 * @param {any[]} context.observed the adapter's inventory now
 * @param {{ id: string, declarations: Record<string, any>, digests: Record<string, string>, settings: Record<string, any>, env: Record<string, string>, domain: string, aliases?: string[], trustedProxies?: string, port: number, holds?: boolean }} context.release
 *   `digests` each service's releaseDigest, `aliases` the domain's other names, `holds` whether the provider holds a
 *   refresh until it is started (the header's 4)
 */
function nextStep({ plan, needs, record, observed, release }) {
  const run = record.run;
  // A release task whose check of the services kept outside the provider failed: what the check said is read from
  // the task's output first, so the Deploy fails with its words.
  if (run.probe?.state === "failed" && !run.probe.read) {
    return { kind: "probeOutcome", service: run.probe.service, id: run.probe.serviceId, instanceId: run.probe.instanceId };
  }
  if (run.failure) return { kind: "failed", message: run.failure };
  const byId = new Map(observed.map((thing) => [thing.id, thing]));
  const itemOf = (kind, name) => record.items[`${kind}.${name}`];
  const thingOf = (item) => (item?.id ? byId.get(item.id) : undefined);
  // The migrations run once, with the first release this Deploy hands, when the database hasn't run this code's. While
  // a resource is kept outside the provider, that first release's task checks it from where the app runs (the
  // adapter's probe task, which its migrate task runs first): the release task alone runs with the settings the app
  // will have, so the first service runs its release again for it when nothing else changed.
  const probeDue = outsideResources(needs).length > 0 && !run.probe;
  const migrateTask = (serviceId) => (migrationDue(release.migrations, record, serviceId) ? { task: "migrate" }
    : probeDue && release.declarations?.[serviceId]?.tasks?.[PROBE_TASK] ? { task: PROBE_TASK } : {});
  // A service is linked to a resource while the provider holds the link the record names: where the adapter lists the
  // links a resource's thing holds (`links`), one it ended counts as none, so it is made again whichever run made it.
  const linked = (resourceId, serviceId) => {
    const item = itemOf("resource", resourceId);
    const linkId = item?.links?.[serviceId];
    const held = thingOf(item)?.links;
    return Boolean(linkId) && (!Array.isArray(held) || held.some((link) => link.id === linkId));
  };
  // The link the record names as the provider lists it, with its state (`issuing` while its credential is made, then
  // `active`, or `failed` with its `error`), where the adapter lists links; null otherwise.
  const linkOf = (resourceId, serviceId) => {
    const item = itemOf("resource", resourceId);
    const linkId = item?.links?.[serviceId];
    return (linkId && (thingOf(item)?.links ?? []).find((link) => link.id === linkId)) || null;
  };
  // Where the provider holds a refresh, one this Deploy asks while a resource is not linked to the service is held
  // until it is (the header's 4).
  const holdOf = (service) => (release.holds === true && needs.resources.some((resource) => !linked(resource.id, service.id)) ? { hold: true } : {});

  // A service whose last refresh failed, naming why, or null; and whether it runs this Deploy's release with as many
  // healthy instances as the provider runs now, whatever set that count.
  const failureOf = (service, thing) => (!thing.refresh && thing.lastError ? `${service.id}: ${thing.lastError.message ?? thing.lastError}` : null);
  const serves = (service, thing) => thing.version === run.services[service.id].version && !thing.refresh
    && thing.healthy >= (Number.isInteger(thing.instances) ? thing.instances : 1);

  // A service keeps its release only while the provider runs it with no error: one that failed since is handed it again.
  const keeps = (service, item, thing) => Boolean(thing) && item?.release?.digest === release.digests[service.id]
    && thing.version === item.release.version && !thing.lastError && !(probeDue && release.declarations?.[service.id]?.tasks?.[PROBE_TASK]);

  // A setting a service requires that neither the Production Env nor its own of the provider's secrets give (a generated
  // secret it doesn't hold) would fail the release or the App Service requiring it, so the Deploy says so before it
  // changes anything.
  const heldBy = (service) => ({
    ...release.env, ...Object.fromEntries((release.secretRefsByService?.[service.id] ?? release.secretRefs ?? []).map((ref) => [ref.name, ""]))
  });
  for (const service of needs.services) {
    const missing = requiredWithoutValue(release.settings[service.id], heldBy(service), service.reaches.map((reach) => reach.setting));
    if (missing.length > 0) {
      return { kind: "failed", message: `${service.id} requires ${missing.join(", ")}, which the Production Env has no value for: `
        + `give ${missing.length === 1 ? "it a value" : "each a value"} in the Production Env, then deploy to production.` };
    }
  }

  // 1. A service whose exposure changed goes first, to be made again.
  for (const service of needs.services) {
    const thing = thingOf(itemOf("service", service.id));
    if (thing && thing.exposure !== service.exposure) return { kind: "deleteService", service: service.id, id: thing.id, replaced: true };
  }

  // 2. The resources' hosted services, each from its source (sources.js). First, what the record holds of a resource
  // whose source changed: unlinked from every service, then let go, never deleted (one it made is kept with its data,
  // no longer labelled as this deployment's; one it connected was never its own). Then each made one made, resized and
  // running, and each it connects to recorded as it is (`referenced`), running; one kept outside has none.
  const choiceOf = (resource) => plan.choices.resources[resource.id] ?? {};
  for (const resource of [...needs.resources, ...outsideResources(needs)]) {
    const item = itemOf("resource", resource.id);
    const choice = choiceOf(resource);
    const source = sourceOf(choice);
    if (!item?.id || (source === "existing" ? item.origin === "referenced" && item.id === choice.hostedServiceId
      : source === "new" && item.origin !== "referenced")) continue;
    const [service, linkId] = Object.entries(item.links ?? {})[0] ?? [];
    if (linkId) return { kind: "unlink", resource: resource.id, id: item.id, service, linkId, moved: true };
    return { kind: "letGo", resource: resource.id, id: item.id, labels: thingOf(item)?.labels ?? null };
  }
  let starting = null;
  for (const resource of needs.resources) {
    const item = itemOf("resource", resource.id);
    const choice = choiceOf(resource);
    if (sourceOf(choice) === "existing") {
      const chosen = byId.get(choice.hostedServiceId);
      if (!chosen && !item) {
        return { kind: "failed", message: `${resource.id}: the hosted service it connects to, ${choice.hostedServiceId}, is gone at its provider; nothing was connected.` };
      }
      if (!item) return { kind: "useResource", resource: resource.id, thing: chosen };
      const thing = thingOf(item);
      if (!thing) return { kind: "failed", message: `${resource.id}: ${item.providerName}, which it connects to, is gone at its provider.` };
      if (thing.state !== "running") starting ??= resource.id;
      continue;
    }
    if (!item?.id) {
      const made = labelledAs(observed, record, "resource", resource.id);
      return made ? { kind: "adopt", item: "resource", name: resource.id, thing: made } : { kind: "createResource", resource: resource.id };
    }
    const thing = thingOf(item);
    if (!thing) return { kind: "failed", message: `${resource.id} is gone at its provider (deleted outside Vibe64); nothing was made in its place.` };
    if (thing.state === "failed") return { kind: "failed", message: `${resource.id} did not start: ${thing.lastError?.message ?? "its provider gave no reason"}` };
    const size = choice.size;
    if (thing.state === "running" && thing.size !== size) return { kind: "resizeResource", resource: resource.id, id: thing.id, size };
    if (thing.state !== "running") starting ??= resource.id;
  }
  if (starting) return { kind: "wait", words: `Starting ${starting}` };

  // 3. The domain the public service is routed at, then each of its other names.
  const aliases = release.aliases ?? [];
  if (!run.domain) return { kind: "ensureDomain", domain: release.domain };
  const unadded = aliases.find((alias) => !(run.aliases ?? []).includes(alias));
  if (unadded) return { kind: "ensureDomain", domain: unadded, alias: true };

  // 4. Each service: readied on the version it runs, every one before any release; then its release, its App
  // Service, its refresh, its links.
  const partsOf = (service) => {
    const item = itemOf("service", service.id);
    return { item, state: run.services[service.id] ?? {}, thing: thingOf(item) };
  };
  // A service that runs a version, readied on it before this Deploy hands any release (the header's 4): each resource
  // linked but one taken only with the release (LINK_NEEDS_RELEASE). Null once readied. Its settings go with its
  // release, or, where it keeps its release, in 6.
  const readyOf = (service, { state, thing }) => {
    if (state.version || !thing?.version) return null;
    const first = needs.resources.find((resource) => !linked(resource.id, service.id) && !(state.afterRelease ?? []).includes(resource.id));
    return first ? { kind: "link", resource: first.id, id: itemOf("resource", first.id).id, service: service.id, serviceId: thing.id, beforeRelease: true } : null;
  };
  for (const service of servicesInOrder(needs)) {
    const parts = partsOf(service);
    if (!parts.thing) {
      const made = labelledAs(observed, record, "service", service.id);
      if (made && !parts.item) return { kind: "adopt", item: "service", name: service.id, thing: made };
    }
    const ready = readyOf(service, parts);
    if (ready) return ready;
  }
  for (const service of servicesInOrder(needs)) {
    const parts = partsOf(service);
    const { item, state, thing } = parts;
    const unlinked = (resource) => !linked(resource.id, service.id);
    // An App Service that runs another app than its build's (made when each service was its own app, or before its
    // build's services changed) can't be handed this release: a new one is made beside it, which the record then
    // names, and the old one serves until the new one does and every service reaching it was moved to it (8).
    const replacing = thing && typeof thing.app === "string" && thing.app !== release.declarations[service.id].name ? thing : null;
    // One a Deploy cut short made before its record kept it, labelled as the item, is adopted in its place.
    const remade = replacing && observed.find((one) => one.id !== replacing.id && one.app === release.declarations[service.id].name
      && labelledAs([one], record, "service", service.id));
    if (remade) return { kind: "adopt", item: "service", name: service.id, thing: remade, replaces: { id: replacing.id, providerName: replacing.name } };
    if (!state.version) {
      // An update of the service open at the provider that this Deploy didn't ask may be one a Deploy cut short held
      // and never started (made, or handed a release, before its record kept it), which would hold every later update
      // behind it: read once before its release is handed.
      const open = release.holds === true ? thing?.refresh : null;
      if (open && ["queued", "building"].includes(open.state) && open.id !== state.refreshId && open.id !== state.looked) {
        return { kind: "settleOpenRefresh", service: service.id, id: thing.id, refreshId: open.id };
      }
      const ready = replacing ? null : readyOf(service, parts);
      if (ready) return ready;
      if (!replacing && keeps(service, item, thing)) return { kind: "keepRelease", service: service.id };
      // A release of the app another service of its build already has in this Deploy is that one's version: uploaded
      // and built once.
      const shared = sharedVersionOf(service, { needs, release, run });
      if (!thing || replacing) {
        return shared ? { kind: "shareRelease", service: service.id, version: shared.version, from: shared.service } : { kind: "uploadRelease", service: service.id, id: null };
      }
      // A service it reaches that is new since its last release gets its connection before the release that reaches it.
      const ahead = connectionsAhead(service, thing, record, release.port);
      if (ahead) return { kind: "changeService", service: service.id, id: thing.id, change: { connections: ahead } };
      // Its settings go with its release where they differ from those it was given; where they name a service this
      // Deploy still makes, they follow in 6, on that release.
      const values = valuesOf(service, { record, release, needs }, byId);
      const brought = values && valuesDue(values, item, thing, state) ? { values } : {};
      return {
        kind: "releaseService", service: service.id, id: thing.id, ...(shared ? { version: shared.version } : {}), ...migrateTask(service.id), ...brought, ...holdOf(service)
      };
    }
    if (!thing || replacing) {
      const name = replacementName(service, { record, release }, replacing);
      // One made in another's place takes the name an App Service an earlier Deploy deleted may still hold while
      // mobilynet drains it (8: a service moved apart from its build, then back): it waits for that one to go too.
      const leaving = observed.find((one) => one.name === name && (!replacing || one.state === "deleting"));
      if (leaving) return { kind: "wait", words: `Waiting for the old ${service.id} to go` };
      // Made after the services it reaches, so one not made yet reaches it back: none can start without another's
      // address, which a provider gives only once it is made (mobilynet refuses a release without a declared setting).
      const unmade = unmadeReach(service, record, byId);
      if (unmade) {
        return { kind: "failed", message: `${service.id} reaches ${unmade.service}, which can't start before ${service.id} does, and neither `
          + "runs yet: take one of their Reaches lines out of genesis/stack.md until both run, then deploy to production." };
      }
      const values = valuesOf(service, { record, release, needs }, byId);
      if (!values) return { kind: "wait", words: `Waiting for the services ${service.id} reaches` };
      const held = service.exposure === "public" ? [release.domain, ...aliases].map((host) => domainHolder(record, thingOf, host)).find(Boolean) : null;
      return {
        kind: "createService", service: service.id, name, values, ...(replacing ? { replaces: { id: replacing.id, providerName: replacing.name } } : {}),
        ...(held ? { withoutDomain: held.name } : {}), ...migrateTask(service.id), ...holdOf(service)
      };
    }
    // A service runs one refresh at a time, the rest queued behind it, and shows the one under way, else the next: this
    // Deploy's has ended once none is. A resource it is still not linked to (a new service, one that runs no release,
    // a release naming a new resource) is linked the moment that refresh is open (against the release it moves to),
    // or once none of its is open.
    const late = needs.resources.find(unlinked);
    const ours = state.refreshId && thing.refresh?.id === state.refreshId ? thing.refresh.state : null;
    // A link the provider failed while the refresh is held counts as none, and nothing starts on it: the Deploy stops.
    const broken = state.held && ["queued", "building"].includes(ours) ? needs.resources.find((resource) => linkOf(resource.id, service.id)?.state === "failed") : null;
    if (broken) {
      const link = linkOf(broken.id, service.id);
      return { kind: "linkFailed", service: service.id, resource: broken.id, id: itemOf("resource", broken.id).id, linkId: link.id, error: link.error ?? null };
    }
    if (late && (["building", "rolling"].includes(ours) || !state.refreshId)) {
      return { kind: "link", resource: late.id, id: itemOf("resource", late.id).id, service: service.id, serviceId: thing.id };
    }
    // A refresh this Deploy holds starts once the service is linked to each resource and each link is in place.
    if (state.held && !late && ["queued", "building"].includes(ours)) {
      const waiting = needs.resources.find((resource) => linkOf(resource.id, service.id)?.state === "issuing");
      if (waiting) return { kind: "wait", words: `Waiting for the link of ${service.id} to ${waiting.id}` };
      return { kind: "startRefresh", service: service.id, id: thing.id, refreshId: state.refreshId };
    }
    if (state.refreshId) {
      if (thing.refresh) return { kind: "wait", words: late && (!ours || ours === "queued") ? `Waiting for ${service.id} to start building` : `Updating ${service.id}` };
      return { kind: "checkRefresh", service: service.id, id: thing.id, refreshId: state.refreshId };
    }
  }

  // 5. A resource the Stack no longer names: unlinked from the services that stay, kept with its data; one it connected
  // to (`referenced`), once unlinked, let go: never deleted, it isn't this deployment's.
  for (const [key, item] of Object.entries(record.items)) {
    if (item.kind !== "resource" || needs.resources.some((one) => `resource.${one.id}` === key)) continue;
    const [service, linkId] = Object.entries(item.links ?? {}).find(([name]) => needs.services.some((one) => one.id === name)) ?? [];
    if (linkId) return { kind: "unlink", resource: item.name, id: item.id, service, linkId };
    if (item.origin === "referenced" && !outsideResources(needs).some((one) => `resource.${one.id}` === key)) return { kind: "letGo", resource: item.name, id: item.id, labels: null };
  }

  // 6. Settings, the services each reaches, then size, as chosen: a connection the settings need first.
  for (const service of servicesInOrder(needs)) {
    const item = itemOf("service", service.id);
    const thing = thingOf(item);
    const values = valuesOf(service, { record, release, needs }, byId);
    const due = valuesDue(values, item, thing, run.services[service.id] ?? {});
    const ahead = due ? connectionsAhead(service, thing, record, release.port) : null;
    if (ahead) return { kind: "changeService", service: service.id, id: thing.id, change: { connections: ahead } };
    if (due) return { kind: "putSettings", service: service.id, id: thing.id, values };
    const connections = connectionsOf(service, record, release.port);
    if (stableJson(connections) !== stableJson(thing.connections ?? [])) return { kind: "changeService", service: service.id, id: thing.id, change: { connections } };
    const choice = plan.choices.services[service.id];
    if (thing.size !== choice.size) return { kind: "changeService", service: service.id, id: thing.id, change: { size: choice.size } };
  }

  // 7. The domain, where the public service lacks it.
  const routed = needs.services.find((one) => one.exposure === "public");
  const front = routed ? thingOf(itemOf("service", routed.id)) : null;
  const routing = front && domainStep({
    service: routed, thing: front, domain: release.domain, holder: domainHolder(record, thingOf, release.domain, front),
    aliases: aliases.map((host) => ({ host, holder: domainHolder(record, thingOf, host, front) })), serving: serves(routed, front), failure: failureOf(routed, front)
  });
  if (routing) return routing;

  // 8. An App Service made again (4) goes once the one in its place serves its release and every service reaching it
  // was moved to the new one (4 and 6); then a service the Stack no longer names.
  for (const service of servicesInOrder(needs)) {
    const item = itemOf("service", service.id);
    const thing = thingOf(item);
    if (!item?.replaces || !thing || !serves(service, thing)) continue;
    const old = byId.get(item.replaces.id);
    return { kind: "deleteReplaced", service: service.id, id: old && old.state !== "deleting" ? old.id : null, providerName: item.replaces.providerName };
  }
  for (const item of Object.values(record.items)) {
    if (item.kind === "service" && !needs.services.some((one) => one.id === item.name) && thingOf(item)) {
      return { kind: "deleteService", service: item.name, id: item.id, replaced: false };
    }
  }

  // 9. Live once every service runs its release, healthy, its last refresh (a link's or a change's) not failed: a
  // provider clears a service's last error when a refresh succeeds, and this Deploy's release refresh did. It waits
  // for as many healthy instances as the provider runs now, whatever set that count.
  for (const service of servicesInOrder(needs)) {
    const thing = thingOf(itemOf("service", service.id));
    const failure = failureOf(service, thing);
    if (failure) return { kind: "failed", message: failure };
    if (serves(service, thing)) continue;
    return { kind: "wait", words: `Waiting for ${service.id}'s instances` };
  }
  return { kind: "live" };
}

/**
 * Does one step through the adapter and answers the record as it then stands (a copy; the one given is unchanged).
 * @param {any} adapter the provider's adapter (adapters/<provider>/index.js)
 * @param {any} step nextStep's step
 * @param {{ record: any, needs: any, plan: any, release: any }} context `release.archive` the packed archive's bytes
 * @returns {Promise<{ record: any }>}
 */
async function applyStep(adapter, step, { record: given, needs, plan, release }) {
  const record = structuredClone(given);
  const run = record.run;
  // What the step's report says beside its words.
  let message = null;
  const serviceOf = (id) => needs.services.find((one) => one.id === id);
  const stateOf = (id) => {
    run.services[id] ??= {};
    return run.services[id];
  };
  const upload = (service) => adapter.serviceUpload(release.archive, release.declarations[service]);
  switch (step.kind) {
    case "createResource": {
      const resource = needs.resources.find((one) => one.id === step.resource);
      const name = adapter.hostedName(record.app, resource.id);
      const made = await adapter.createResource({
        name, kind: resource.kind, size: plan.choices.resources[resource.id].size, labels: labelsFor(record, { kind: "resource", name: resource.id })
      }, { idempotencyKey: keyOf(record, "resource", resource.id, name) });
      record.items[`resource.${resource.id}`] = {
        kind: "resource", name: resource.id, id: made.id, providerName: made.name, origin: "made", size: made.size, resourceKind: resource.kind, links: {}
      };
      break;
    }
    case "resizeResource":
      await adapter.resizeResource(step.id, step.size, { idempotencyKey: keyOf(record, "resize", step.resource, step.size) });
      record.items[`resource.${step.resource}`].size = step.size;
      break;
    case "probeOutcome": {
      // What the check said, from its task's output; mobilynet may still be gathering it, in which case the step is
      // asked again after a pause, at most PROBE_READS times, then the Deploy fails with the task's own words.
      const answers = typeof adapter.taskOutput === "function" && step.instanceId ? await adapter.taskOutput(step.id, step.instanceId) : [];
      run.probe.reads = (run.probe.reads ?? 0) + 1;
      if (answers === null && run.probe.reads < PROBE_READS) break;
      run.probe.read = true;
      const failed = (answers ?? []).filter((answer) => !answer.ok);
      if (failed.length > 0) {
        run.probe.failed = failed.map(({ resource, reason }) => ({ resource, reason }));
        run.failure = `Vibe64 checked the services kept outside ${adapter.title} from where the app runs, before the app used them: `
          + `${failed.map((answer) => `${answer.resource}: ${answer.words}`).join(" ")} Nothing of this release went live; the version before `
          + "still serves. Fix the service or its settings (the Production secrets it was given), then deploy to production.";
      }
      break;
    }
    case "unlink":
      await adapter.unlinkResource(step.id, step.linkId);
      delete record.items[`resource.${step.resource}`].links[step.service];
      break;
    case "useResource": {
      // A hosted service the provider runs already, connected as it is: never labelled, resized or deleted by a Deploy.
      const { thing } = step;
      record.items[`resource.${step.resource}`] = {
        kind: "resource", name: step.resource, id: thing.id, providerName: thing.name, origin: "referenced", size: thing.size ?? null, resourceKind: thing.resourceKind, links: {}
      };
      message = `It connects to ${thing.name}, which the provider runs already.`;
      break;
    }
    case "letGo": {
      const item = record.items[`resource.${step.resource}`];
      // One it made keeps its data and no longer carries this deployment's labels, so it is the provider project's own,
      // which a Plan lists and may connect again.
      if (item.origin !== "referenced" && step.labels && typeof adapter.relabelResource === "function") {
        const own = Object.fromEntries(Object.entries(step.labels).filter(([name]) => !Object.values(LABEL).includes(name)));
        await adapter.relabelResource(step.id, own, { idempotencyKey: keyOf(record, "let-go", step.resource, step.id) });
      }
      delete record.items[`resource.${step.resource}`];
      message = item.origin === "referenced" ? `${item.providerName} was disconnected, never deleted.`
        : `${item.providerName} was disconnected and kept with its data, never deleted.`;
      break;
    }
    case "ensureDomain":
      await adapter.ensureDomain(step.domain, { idempotencyKey: keyOf(record, "domain", "public", step.domain) });
      if (step.alias) run.aliases = [...(run.aliases ?? []), step.domain];
      else run.domain = step.domain;
      break;
    case "uploadRelease":
      stateOf(step.service).version = (await adapter.uploadRelease(release.declarations[step.service].name, upload(step.service))).version;
      break;
    case "shareRelease":
      stateOf(step.service).version = step.version;
      break;
    case "keepRelease":
      stateOf(step.service).version = record.items[`service.${step.service}`].release.version;
      break;
    case "releaseService": {
      const item = record.items[`service.${step.service}`];
      const brought = step.values ? broughtOf(step.values, item) : null;
      const answer = await adapter.releaseService(step.id, upload(step.service), {
        app: release.declarations[step.service].name,
        ...(step.version ? { version: step.version } : {}),
        task: step.task ?? null,
        values: step.values ?? null,
        remove: brought?.remove ?? [],
        ...heldAsked(step),
        idempotencyKey: keyOf(record, "release", step.service, { digest: release.digests[step.service], settings: step.values?.hash ?? null, ...secretsAsked(step.values), ...heldAsked(step) })
      });
      Object.assign(stateOf(step.service), { version: answer.version, refreshId: answer.refreshId, handed: true, bringing: brought?.given ?? null }, secretsGiven(step.values), heldOf(step));
      item.release = { digest: release.digests[step.service], version: answer.version };
      message = noteHandOver(record, release.migrations, step);
      noteProbe(record, needs, step, step.id);
      break;
    }
    case "createService": {
      const service = serviceOf(step.service);
      const choice = plan.choices.services[service.id];
      const { values } = step;
      const connections = connectionsOf(service, record, release.port);
      const name = step.name ?? release.declarations[service.id].name;
      const app = release.declarations[service.id].name;
      const state = stateOf(service.id);
      // A public service is routed at the other names with the domain; an adapter that can't route them never gets one.
      const aliases = service.exposure === "public" && !step.withoutDomain ? release.aliases ?? [] : [];
      const made = await adapter.createService({
        name, exposure: service.exposure, size: choice.size, instances: choice.instances, app, version: state.version,
        settings: values.settings, secrets: values.secrets, ...(values.secretRefs ? { secretRefs: values.secretRefs } : {}), domain: step.withoutDomain ? null : release.domain, connections, labels: labelsFor(record, { kind: "service", name: service.id }),
        ...(aliases.length > 0 ? { aliases } : {}), ...(step.task ? { task: step.task } : {}), ...heldAsked(step)
      }, { idempotencyKey: keyOf(record, "service", service.id, name) });
      record.items[`service.${service.id}`] = {
        kind: "service", name: service.id, id: made.id, providerName: name, origin: "made", size: choice.size,
        exposure: service.exposure, ...givenOf(values), release: { digest: release.digests[service.id], version: state.version }, ...replacesOf(step)
      };
      if (step.replaces) unlinkReplaced(record, service.id);
      Object.assign(state, { refreshId: made.refreshId, handed: true }, secretsGiven(values), heldOf(step));
      message = noteHandOver(record, release.migrations, step);
      noteProbe(record, needs, step, made.id);
      break;
    }
    case "link": {
      const state = stateOf(step.service);
      let linkId;
      try {
        linkId = (await adapter.linkResource(step.id, step.serviceId, adapter.needOf(step.resource), { idempotencyKey: keyOf(record, "link", step.resource, step.service) })).id;
      } catch (error) {
        // Taken only with the service's new release under way: asked before its release, it is linked once that
        // release's refresh is open; asked while this Deploy's refresh is open (not yet under way, or ended first),
        // the next step links again in a moment, or reads how it ended and links after it.
        if (error?.code === LINK_NEEDS_RELEASE && step.beforeRelease) {
          state.afterRelease = [...(state.afterRelease ?? []), step.resource];
          break;
        }
        if (error?.code === LINK_NEEDS_RELEASE && state.refreshId) break;
        // Linked by a Deploy cut short before its record kept the link, or known only to the provider (a record made
        // again from labels holds no links): the link stands, and is kept now.
        if (error?.code !== "need_linked" || !error.details?.linkId) throw error;
        linkId = error.details.linkId;
      }
      (record.items[`resource.${step.resource}`].links ??= {})[step.service] = linkId;
      if (state.refreshId) state.linkedAhead = [...(state.linkedAhead ?? []), step.resource];
      break;
    }
    case "adopt": {
      const { thing } = step;
      record.items[`${step.item}.${step.name}`] = step.item === "service"
        ? { kind: "service", name: step.name, id: thing.id, providerName: thing.name, origin: "made", size: thing.size, exposure: thing.exposure, ...replacesOf(step) }
        : { kind: "resource", name: step.name, id: thing.id, providerName: thing.name, origin: "made", size: thing.size, resourceKind: thing.resourceKind, links: {} };
      // A service adopted is handed this Deploy's release like any other; one made in another's place is linked anew.
      if (step.item === "service") delete run.services[step.name];
      if (step.replaces) unlinkReplaced(record, step.name);
      break;
    }
    case "startRefresh":
      await adapter.startRefresh(step.id, step.refreshId);
      delete stateOf(step.service).held;
      break;
    case "linkFailed": {
      // The failed link is removed, so the next Deploy makes a new one (one the provider still holds would be taken up
      // as it is: need_linked), and each refresh this Deploy holds is ended, nothing of it started, its release handed
      // again by the next Deploy; this one fails, naming the link's error.
      await adapter.unlinkResource(step.id, step.linkId);
      delete record.items[`resource.${step.resource}`].links[step.service];
      for (const [name, state] of Object.entries(run.services)) {
        const item = record.items[`service.${name}`];
        if (!state?.held || !state.refreshId || !item) continue;
        await adapter.stopRefresh(item.id, state.refreshId, null);
        for (const resource of state.linkedAhead ?? []) delete record.items[`resource.${resource}`]?.links?.[name];
        delete item.release;
        Object.assign(state, { refreshId: null, linkedAhead: [], bringing: null });
        delete state.held;
      }
      const why = step.error?.message ?? step.error?.code ?? "it gave no reason";
      run.failure = `${step.service} was not started: its link to ${step.resource} failed at ${adapter.title} (${why}). Its update, held for its links, `
        + `was ended with nothing of it started, and the link removed: the next Deploy links ${step.service} to ${step.resource} again.`;
      break;
    }
    case "settleOpenRefresh": {
      const refresh = await adapter.readRefresh(step.id, step.refreshId);
      if (refresh?.held === true && ["queued", "building"].includes(refresh.state)) {
        await adapter.stopRefresh(step.id, step.refreshId, null);
        message = "It was held by a Deploy cut short before it started it, and started nothing: it was ended.";
      }
      stateOf(step.service).looked = step.refreshId;
      break;
    }
    case "checkRefresh": {
      const refresh = await adapter.readRefresh(step.id, step.refreshId);
      const state = stateOf(step.service);
      const { task, message: said } = noteTask(record, state, refresh);
      if (task) message = said;
      const checked = probeTaskEnded(record, step, refresh);
      if (checked) message = message ? `${message} ${checked}` : checked;
      if (refresh && (refresh.state === "failed" || refresh.state === "aborted")) {
        // The links made against it ended with it, and the release it moved to may not run: the next Deploy makes them
        // and hands it that release again.
        for (const resource of state.linkedAhead ?? []) delete record.items[`resource.${resource}`]?.links?.[step.service];
        const item = record.items[`service.${step.service}`];
        if (item) delete item.release;
        const why = refresh.error?.message ?? `its refresh ${refresh.state}`;
        const what = task?.state === "failed" ? "the migrations failed, so no instance of the new release started"
          : ["create", "release"].includes(refresh.kind) ? "the release did not go live" : `its ${refresh.kind} change did not go live`;
        // The settings it brought didn't go live either: the service keeps those it had, which the record still names.
        run.failure = `${step.service}: ${what}: ${why}`
          + (refresh.fromVersion ? ` The version before (${refresh.fromVersion}) still serves${state.bringing ? ", with its settings as they were" : ""}.` : "")
          + (run.migration?.state === "ran" ? MIGRATED_NOTE : "");
      }
      // The settings it brought are the service's once it succeeded.
      if (refresh?.state === "succeeded" && state.bringing) Object.assign(record.items[`service.${step.service}`], state.bringing);
      Object.assign(state, { refreshId: null, linkedAhead: [], bringing: null });
      delete state.held;
      break;
    }
    case "putSettings": {
      const asked = step.values.secretRefs ? { hash: step.values.hash, ...secretsAsked(step.values) } : step.values.hash;
      const refreshId = await adapter.putSettings(step.id, step.values, { idempotencyKey: keyOf(record, "settings", step.service, asked) });
      Object.assign(stateOf(step.service), secretsGiven(step.values));
      // Given once its refresh succeeded; a provider that takes them at once (a service whose first release failed)
      // starts none.
      if (refreshId) Object.assign(stateOf(step.service), { refreshId, bringing: givenOf(step.values) });
      else Object.assign(record.items[`service.${step.service}`], givenOf(step.values));
      break;
    }
    case "changeService": {
      const refreshId = await adapter.changeService(step.id, step.change, { idempotencyKey: keyOf(record, "change", step.service, step.change) });
      const item = Object.assign(record.items[`service.${step.service}`], step.change);
      // The next plan starts from what the service runs now: a Deploy that fails after this keeps the size it set.
      if (step.change.size) record.choices = { ...record.choices, services: { ...record.choices?.services, [step.service]: { size: item.size } } };
      if (refreshId) stateOf(step.service).refreshId = refreshId;
      break;
    }
    case "takeDomain":
      await adapter.takeDomain(step.id, step.domain, {
        take: Boolean(step.from), ...(step.aliases ? { aliases: step.aliases } : {}),
        idempotencyKey: keyOf(record, "takeDomain", step.service, step.aliases ? { domain: step.domain, aliases: step.aliases } : step.domain)
      });
      break;
    case "deleteReplaced":
      if (step.id) await adapter.deleteService(step.id);
      delete record.items[`service.${step.service}`].replaces;
      break;
    case "deleteService":
      await adapter.deleteService(step.id);
      delete record.items[`service.${step.service}`];
      delete run.services[step.service];
      for (const item of Object.values(record.items)) if (item.kind === "resource") delete item.links?.[step.service];
      break;
    default:
      throw new TypeError(`No step ${step.kind}.`);
  }
  return { record, ...(message ? { message } : {}) };
}

/**
 * A whole Deploy through the engine: the plan read again and its hash compared with the one the owner confirmed, the
 * lease taken, then one step at a time until live or failed, the record kept after each (`save`), the lease renewed
 * at each step, waits included, and given up at the end, however the Deploy ended.
 * @param {object} options
 * @param {any} options.adapter
 * @param {any} options.needs
 * @param {any} options.record the environment's record (record.js newRecord before the first deploy)
 * @param {object} [options.choices] @param {object} [options.decisions]
 * @param {string} options.planHash the hash of the plan the owner confirmed
 * @param {any} options.release `{ id, archive, declarations, settings, env, domain, aliases? }` (archive: packArchive's
 *   bytes; aliases: the domain's other names, none when left out)
 * @param {string} options.holder who holds the lease, such as "Vibe64 on my-workstation"
 * @param {(record: any) => Promise<any> | any} [options.save] keeps the record after each step, answering it as kept
 * @param {() => Promise<void> | void} [options.pause] between steps, while the provider works
 * @param {AbortSignal} [options.signal] the owner's Stop: it ends a read waiting for the provider to change (an
 *   adapter's `inventory({ wait })`, asked after a wait, since this Deploy's read before: its reads carry it), so the
 *   stop comes at once
 * @param {(event: any) => unknown} [options.report] told each step as it starts and ends (`{ at, kind: "step", phase:
 *   "start" | "done" | "refused", step, words, service?, resource?, refresh?, message? }`), each wait when its words
 *   change (`{ kind: "wait", words }`), each call the provider holds for a person (`{ kind: "wait", for: "approval",
 *   words, approval }`: mobilynet's approval of a request of a key that needs one, which its approver gives with `mn
 *   approve`), each call tried again (`{ kind: "retry", words, message }`), a lease the provider wouldn't give up at
 *   the end (`{ kind: "lease", words, message }`, which ends by itself) and the end (`{ kind: "end", outcome,
 *   message?, migrations? }`, `migrations` "ran", "failed", "asked" or "skipped" where the provider runs them once as a
 *   release's task). A step that hands the migrations, or reads how they went, says so in its `message`, which names the
 *   instance whose logs hold their output.
 * @param {() => boolean} [options.stopAsked] whether the owner asked to stop this Deploy since it was last called (each
 *   ask is answered once): at the next step's boundary the Deploy stops where stop.js allows it, its updates under way
 *   stopped at the provider and its run kept `stopped` (`{ kind: "step", step: "stop", phase: "start" | "done" |
 *   "refused" }`, then `{ kind: "end", outcome: "stopped" }`), or says why it can't and goes on
 * @param {{ hash?: string, makers?: Record<string, () => string>, scope?: Record<string, string[]> }} [options.secrets] where
 *   the provider holds Production's secrets: `hash` the list the owner saw, `makers` the host's (the setup code's, on a
 *   first Deploy), `scope` the services the host's record says each secret goes to (secrets.js secretServices); deploySecrets.js
 * @param {number} [options.maxSteps]
 * @returns {Promise<{ outcome: "live" | "failed" | "stopped", message?: string, record: any, steps: string[] }>}
 */
async function deploy(options) {
  const masking = maskingReport(options.report ?? (() => {}));
  const tell = reporterOf(masking.report);
  // A provider's call that waits for a person (an approval) is this Deploy's wait, said as it starts (report.js).
  return tellingWaits((wait) => tell({ kind: "wait", ...wait }), () => deploySteps(options, { masking, tell }));
}

/**
 * deploy's run, told through `tell` (its report, masked).
 * @param {Parameters<typeof deploy>[0]} options
 * @param {{ masking: ReturnType<typeof maskingReport>, tell: (event: any) => void }} told
 */
async function deploySteps({
  adapter, needs, record: start, choices = {}, decisions = {}, planHash, release, holder, save = (kept) => kept, pause = () => {},
  stopAsked = () => false, secrets = null, maxSteps = 1000, signal = null
}, { masking, tell }) {
  // The domain's other names, refused before the provider is asked anything where they can't be served.
  const aliases = release.aliases ?? [];
  const aliasesRefused = aliasesProblem(release.domain, aliases);
  if (aliasesRefused) throw deployError("production_deploy_aliases_invalid", `The domain's other names are refused: ${aliasesRefused}.`, 422);
  if (aliases.length > 0 && typeof adapter.takeDomain !== "function") {
    throw deployError("production_deploy_aliases_unsupported",
      `${adapter.title} can't answer at other names than the domain (${aliases.join(", ")}): remove them, then deploy to production.`, 409);
  }
  // A service kept outside the provider is used only once it is checked from where the app runs, which a release whose
  // adapter declares no check task (PROBE_TASK) can't do: refused before the provider is asked anything.
  const outside = outsideResources(needs);
  if (outside.length > 0 && !needs.services.some((service) => release.declarations?.[service.id]?.tasks?.[PROBE_TASK])) {
    throw deployError("production_outside_unchecked", `${adapter.title} can't check a service kept outside it from where the app runs yet, so `
      + `${outside.map((one) => one.id).join(", ")} can't be used there: choose a new or an existing one for ${outside.length > 1 ? "them" : "it"}, then deploy to production.`, 409);
  }
  const reading = { tell, pause };
  // The hosted services other projects share with the provider project, which a resource may connect to (plan.js).
  const sharedRead = () => (typeof adapter.sharedResources === "function" ? adapter.sharedResources() : []);
  const [offer, observed, shared] = await firstRead(adapter, () => Promise.all([adapter.offer(), adapter.inventory({ linksOf: connectedIds(start) }), sharedRead()]), reading);
  const plan = planOf({ needs, record: start, observed, offer, shared, choices, decisions });
  if (plan.hash !== planHash) throw deployError("production_deploy_plan_stale", "What this Deploy would do changed since the plan was read: read the plan again, then deploy to production.");
  if (plan.problems.length > 0) throw deployError("production_deploy_plan_refused", plan.problems[0].message, 422, { problems: plan.problems });
  const digests = Object.fromEntries(needs.services.map((service) => {
    const declaration = release.declarations[service.id];
    return [service.id, releaseDigest(adapter.serviceUpload(release.archive, declaration), declaration)];
  }));
  // The proxies in front of each service, where the provider names them (a provider whose edge tells each app its
  // addresses itself names none: package.js's PROXIES_SETTING).
  const trustedProxies = typeof adapter.trustedProxies === "function" ? await firstRead(adapter, () => adapter.trustedProxies(), reading) : "";
  // `holds`: the provider holds a refresh until it is started (the header's 4).
  const full = {
    ...release, digests, port: adapter.servicePort, trustedProxies, migrations: migrationsOf(adapter, needs, release), holds: typeof adapter.startRefresh === "function"
  };
  const provided = await secretsBeforeDeploy({ adapter, asked: secrets, record: start, needs, release, observed, reading });
  // Taken once the release is read, so a release refused gives up no lease it holds.
  const lease = await takeDeployLease(adapter, start, holder);
  // Renewed before each step but the first, a wait's included: a wait for a long build outlasts the lease.
  const renewLease = async () => {
    if (!lease) return;
    try {
      await adapter.lease.renew(lease.id, LEASE_SECONDS);
    } catch (error) {
      if (!retryable(error)) throw error;
      tell({ kind: "retry", words: "Renewing the Deploy's lease", message: error.message });
    }
  };
  const run = { id: `run_${randomBytes(6).toString("hex")}`, release: release.id, planHash, state: "deploying", domain: null, services: {}, failure: null };
  let record = start;
  const steps = [];
  // Each step this run did, by its digest, and the one the Deploy last paused before doing again (the header's pauses).
  const done = new Set();
  let rested = null;
  let waiting = null;
  let failedReads = 0;
  let stopping = false;
  try {
    // Its first reads and first save run under the lease, which the end gives up whatever they answer.
    record = await save({ ...(await settleLastRun(adapter, start, tell)), run });
    if (provided) {
      Object.assign(full, await secretsUnderLease(provided, {
        asked: secrets, needs, title: adapter.title, keyOf: (name) => keyOf(record, "secret", "made", name), mask: masking.mask, tell
      }));
    }
    for (let count = 0; count < maxSteps; count += 1) {
      if (count > 0) await renewLease();
      // A stop asked: tried again at the next boundary while the provider doesn't answer, and the wait said again after a
      // refusal.
      if (stopping || stopAsked()) {
        const first = !stopping;
        stopping = true;
        try {
          const stopped = await stopAtBoundary({ adapter, record, save, tell, first });
          if (stopped) return { ...stopped, steps };
          [stopping, waiting] = [false, null];
        } catch (error) {
          if (!retryable(error)) throw error;
          tell({ kind: "retry", words: STOP_WORDS, message: error.message });
          await pause();
          continue;
        }
      }
      let observed;
      // After a wait, the provider answers once something changed; the owner's Stop cuts that read short.
      const waits = waiting !== null && !signal?.aborted;
      try {
        // mobilynet's picture as it is now, never one kept for a page: each step goes on from what the last one made.
        observed = await adapter.inventory({ fresh: true, wait: waits, signal, linksOf: connectedIds(record) });
        failedReads = 0;
      } catch (error) {
        if (waits && signal?.aborted) continue;
        // The provider may answer later (a long build keeps it busy): read it again, waiting longer each time.
        if (!retryable(error)) throw error;
        failedReads += 1;
        tell({ kind: "retry", words: `Reading ${adapter.title} again`, attempt: failedReads, message: error.message });
        for (let one = 0; one < backoffPauses(failedReads); one += 1) await pause();
        continue;
      }
      const step = nextStep({ plan, needs, record, observed, release: full });
      if (step.kind === "live" || step.kind === "failed") {
        const ended = { ...structuredClone(record), run: { ...record.run, state: step.kind, failure: step.message ?? null } };
        const address = step.kind === "live" ? await addressChange(adapter, release.domain, record.address) : null;
        if (step.kind === "live") Object.assign(ended, { choices: keptChoices(plan.choices), lastPlan: { hash: plan.hash } });
        if (address) ended.address = { host: address.host, target: address.target };
        record = await save(ended);
        if (address) tell({ kind: "address", ...address, words: addressWords(address) });
        if (step.kind === "live" && provided) await secretsDeployed(provided, full.secretRefs, tell);
        // Whether this Deploy's migrations ran, failed or were skipped (no release handed, or one the database ran); none
        // where they run as each instance starts.
        const migrations = full.migrations ? (record.run.migration?.state ?? "skipped") : null;
        tell({ kind: "end", outcome: step.kind, ...(step.message ? { message: step.message } : {}), ...(migrations ? { migrations } : {}) });
        return { outcome: step.kind, ...(step.message ? { message: step.message } : {}), record, steps };
      }
      // A step this run did already is the provider not showing what it did, or not taking it yet: decided again from
      // a read after a pause, then done.
      const digest = step.kind === "wait" ? null : stepDigest(step);
      if (digest && done.has(digest) && rested !== digest) {
        [rested, waiting] = [digest, null];
        await pause();
        continue;
      }
      rested = null;
      steps.push(step.kind === "wait" ? `wait: ${step.words}` : `${step.kind}${step.service ? ` ${step.service}` : step.resource ? ` ${step.resource}` : ""}`);
      // Whether the provider is still at work on something this Deploy waits for: a wait, or a call tried again.
      let polling = step.kind === "wait";
      if (step.kind === "wait") {
        if (step.words !== waiting) tell({ kind: "wait", words: step.words });
        waiting = step.words;
      } else {
        waiting = null;
        const words = stepWords(step, { needs, release: full });
        tell({ ...stepEvent(step, words), phase: "start" });
        try {
          const applied = await applyStep(adapter, step, { record, needs, plan, release: full });
          record = await save(applied.record);
          done.add(digest);
          tell({ ...stepEvent(step, words, record), phase: "done", ...(applied.message ? { message: applied.message } : {}) });
        } catch (error) {
          // A refusal waits for a person: the Deploy fails with it, its record kept as far as it got. Anything the
          // provider may answer later (no answer, its rate limit, a thing busy) is tried again at the next step.
          if (typeof error?.retryable !== "boolean") throw error;
          if (error.retryable) {
            tell({ ...stepEvent(step, words), kind: "retry", message: error.message });
            polling = true;
          } else {
            // In the step's own words, as the log said it, never its kind ("createResource database"), then "failed:":
            // a resource named like a secret ("secrets") never sits before the reason's colon, where a log redactor
            // would blank its first word as a secret's value.
            record = await save({ ...structuredClone(record), run: { ...record.run, failure: `${words} failed: ${error.message}` } });
            tell({ ...stepEvent(step, words), phase: "refused", message: error.message });
          }
        }
      }
      // Never after a step that finished: the next one starts at once.
      if (polling) await pause();
    }
    throw deployError("production_deploy_unfinished", `The Deploy took more than ${maxSteps} steps; its record keeps where it stopped.`, 500);
  } finally {
    // A lease the provider won't give up never replaces how the Deploy went: it ends by itself.
    if (lease) {
      try {
        await adapter.lease.release(lease.id);
      } catch (error) {
        tell({ kind: "lease", words: `Giving up the Deploy's lease failed: it ends by itself within ${LEASE_SECONDS / 60} minutes`, message: error?.message ?? String(error) });
      }
    }
  }
}

// Take Production offline and Delete are offline.js's, named here too for those who import them from the steps.
export { deleteResource, takeOffline } from "./offline.js";
export {
  LEASE_SECONDS, LINK_NEEDS_RELEASE, applyStep, backoffPauses, deployError, deploy, nextStep, releaseDigest, retryable, stepWords,
  takeDeployLease
};
